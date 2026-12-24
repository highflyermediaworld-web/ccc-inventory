// Card payments through Stripe Checkout (hosted page). Enabled only when
// STRIPE_SECRET_KEY is set; the storefront asks /api/shop/checkout/config and
// hides the card button otherwise.
//
// Flow: Buy dialog → POST /api/shop/checkout/session → redirect to Stripe →
// Stripe sends the buyer back to /?checkout_session=cs_…#/checkout/success →
// the success page calls GET /api/shop/checkout/confirm, which verifies the
// session was paid and records the sale exactly once.
import Stripe from "stripe";
import type { Express, Request } from "express";
import { requireAuth } from "./auth";
import { storage } from "./storage";
import { broadcast } from "./realtime";
import type { Inventory } from "@shared/schema";
import { quoteForLines, parseCarrier } from "./shipping";
import { createShipmentForOrder, addressFromSession } from "./shipments";
import { SHIPPING_SERVICE, FEDEX_SERVICE, type Carrier } from "@shared/shipping";
import { notify, shortName } from "./notify";
import { blockWhenClosed } from "./shopStatus";

/**
 * Which carrier the shopper picked on the Stripe page. Both carriers are
 * offered as shipping options; the chosen rate's metadata carries the carrier,
 * and the charged amount is matched against the quotes we stored as a fallback.
 */
function carrierFromSession(session: Stripe.Checkout.Session): Carrier {
  const rate: any = session.shipping_cost?.shipping_rate;
  if (rate && typeof rate === "object") {
    if (rate.metadata?.carrier) return parseCarrier(rate.metadata.carrier);
    if (/fedex/i.test(String(rate.display_name ?? ""))) return "fedex";
  }
  const charged = session.total_details?.amount_shipping ?? session.shipping_cost?.amount_total ?? null;
  const usps = Number(session.metadata?.shipUsps);
  const fedex = Number(session.metadata?.shipFedex);
  if (charged != null && Number.isFinite(usps) && Number.isFinite(fedex) && usps !== fedex) {
    return Math.round(fedex * 100) === charged ? "fedex" : "usps";
  }
  return parseCarrier(session.metadata?.shipCarrier);
}

const SECRET = process.env.STRIPE_SECRET_KEY || "";
// California sales tax, as a percentage. Override with SALES_TAX_PERCENT.
export const SALES_TAX_PERCENT = Number(process.env.SALES_TAX_PERCENT || "8.75");
const PAYMENT_LABEL = "Card (Stripe)";

let stripe: Stripe | null = null;
export function isStripeEnabled(): boolean {
  return SECRET.startsWith("sk_") || SECRET.startsWith("rk_");
}
function client(): Stripe {
  if (!stripe) stripe = new Stripe(SECRET, { apiVersion: "2025-02-24.acacia" as any });
  return stripe;
}

function shopPrice(item: Inventory): number | null {
  if (typeof item.asking === "number" && item.asking > 0) return item.asking;
  if (typeof item.marketValue === "number" && item.marketValue > 0) return item.marketValue;
  return null;
}
function buyable(item: Inventory): boolean {
  return (item.status === "In Inventory" || item.status === "Listed") && (item.qty ?? 0) > 0;
}

function publicOrigin(req: Request): string {
  const env = process.env.PUBLIC_URL?.replace(/\/+$/, "");
  if (env) return env;
  const proto = (req.headers["x-forwarded-proto"] as string) || req.protocol || "https";
  const host = (req.headers["x-forwarded-host"] as string) || req.get("host") || "";
  return `${proto}://${host}`;
}

function absoluteImage(origin: string, url: string | null): string[] {
  if (!url) return [];
  if (/^https?:\/\//.test(url)) return [url];
  if (url.startsWith("/")) return [`${origin}${url}`];
  return [];
}

// Stripe tax rates are reusable objects; create one per percentage and
// remember its id so every checkout shares it.
async function taxRateId(): Promise<string | null> {
  if (!(SALES_TAX_PERCENT > 0)) return null;
  const key = `stripe_tax_rate_${SALES_TAX_PERCENT}`;
  const cached = await storage.getSetting(key);
  if (cached) return cached;
  // Reuse a matching rate already in the Stripe account (e.g. after a DB
  // wipe) instead of creating a duplicate.
  const existing = await client().taxRates.list({ active: true, limit: 100 });
  const match = existing.data.find(
    (r) => Number(r.percentage) === SALES_TAX_PERCENT && !r.inclusive && (r.jurisdiction ?? "") === "US - CA"
  );
  if (match) {
    await storage.setSetting(key, match.id);
    return match.id;
  }
  const rate = await client().taxRates.create({
    display_name: "Sales Tax",
    description: `California sales tax ${SALES_TAX_PERCENT}%`,
    jurisdiction: "US - CA",
    percentage: SALES_TAX_PERCENT,
    inclusive: false,
  });
  await storage.setSetting(key, rate.id);
  return rate.id;
}


export type PaidSummary = {
  ok: true;
  items: { itemId: string; itemName: string; setName: string | null; imageUrl: string | null; quantity: number; unitPrice: number | null }[];
  itemId: string;
  itemName: string;
  setName: string | null;
  imageUrl: string | null;
  quantity: number;
  subtotal: number;
  shipping: number;
  tax: number;
  total: number;
  email: string | null;
  name: string | null;
  alreadyRecorded?: boolean;
};

/**
 * Record a paid Checkout Session exactly once: lower stock (or mark Sold),
 * write a Sell transaction and an Accepted Buy request per line. Used by the
 * success page confirm and by the background sweep, so a buyer who closes the
 * Stripe tab without coming back still gets their order recorded.
 */
export async function recordPaidSession(session: Stripe.Checkout.Session): Promise<PaidSummary> {
  const sessionId = session.id;
  // Parse the manifest ("PK-001x1@389.99,OP-012x2@0.41"); fall back to the
  // legacy single-item metadata for sessions created before carts.
  type Line = { itemId: string; quantity: number; unit: number | null };
  const parsedLines: Line[] = String(session.metadata?.items ?? "")
    .split(",")
    .map((s) => /^(.+?)x(\d+)(?:@([\d.]+))?$/.exec(s.trim()))
    .filter((m): m is RegExpExecArray => !!m)
    .map((m) => ({ itemId: m[1], quantity: Math.max(1, Number(m[2]) || 1), unit: m[3] ? Number(m[3]) : null }));
  if (!parsedLines.length && session.metadata?.itemId) {
    parsedLines.push({
      itemId: session.metadata.itemId,
      quantity: Math.max(1, Number(session.metadata?.quantity ?? 1) || 1),
      unit: Number(session.metadata?.unitPrice) || null,
    });
  }
  const total = (session.amount_total ?? 0) / 100;
  const isRegister = session.metadata?.source === "register";
  // Register sessions carry tax as a separate line item (so the total matches
  // the register exactly); read it back from metadata.
  const metaTax = Number(session.metadata?.tax);
  const taxAmount = isRegister && Number.isFinite(metaTax) ? metaTax : (session.total_details?.amount_tax ?? 0) / 100;
  const subtotal = isRegister ? Math.max(0, total - taxAmount) : (session.amount_subtotal ?? 0) / 100;
  const shippingAmount = isRegister ? 0 : (session.total_details?.amount_shipping ?? session.shipping_cost?.amount_total ?? 0) / 100;
  const shipCarrier: Carrier = isRegister ? "usps" : carrierFromSession(session);
  const shipService = shipCarrier === "fedex" ? FEDEX_SERVICE : SHIPPING_SERVICE;
  const details = session.customer_details;
  const registerNotes = (session.metadata?.notes ?? "").trim();
  const counterpartyOverride = (session.metadata?.counterparty ?? "").trim();

  const resolved = await Promise.all(
    parsedLines.map(async (l) => ({ ...l, item: await storage.getInventoryItem(l.itemId) }))
  );
  const summaryItems = resolved.map((l) => ({
    itemId: l.itemId,
    itemName: l.item?.name ?? l.itemId,
    setName: l.item?.setName ?? null,
    imageUrl: l.item?.imageUrl ?? null,
    quantity: l.quantity,
    unitPrice: l.unit ?? (l.item ? shopPrice(l.item) : null),
  }));
  const first = summaryItems[0];
  const summary: PaidSummary = {
    ok: true,
    items: summaryItems,
    // Legacy single-item fields so older success pages keep working.
    itemId: first?.itemId ?? "",
    itemName: summaryItems.length > 1 ? `${summaryItems.length} items` : (first?.itemName ?? "Your order"),
    setName: summaryItems.length > 1 ? null : (first?.setName ?? null),
    imageUrl: first?.imageUrl ?? null,
    quantity: summaryItems.reduce((n, i) => n + i.quantity, 0),
    subtotal,
    shipping: shippingAmount,
    tax: taxAmount,
    total,
    email: details?.email ?? session.customer_email ?? null,
    name: details?.name ?? null,
  };

  const doneKey = `stripe_session_${sessionId}`;
  if (await storage.getSetting(doneKey)) return { ...summary, alreadyRecorded: true };
  await storage.setSetting(doneKey, String(Date.now()));

  const addr = details?.address;
  const shipTo = addr
    ? [details?.name, addr.line1, addr.line2, `${addr.city ?? ""}, ${addr.state ?? ""} ${addr.postal_code ?? ""}`.trim()]
        .filter(Boolean)
        .join(", ")
    : null;
  const orderLabel = resolved.length > 1 ? ` · ${resolved.length}-item order` : "";
  let touchedInventory = false;
  for (const l of resolved) {
    const item = l.item;
    if (!item) {
      console.warn(`[stripe] paid session ${sessionId} references unknown item ${l.itemId}`);
      continue;
    }
    const unit = l.unit ?? shopPrice(item) ?? 0;
    const lineSubtotal = Math.round(unit * l.quantity * 100) / 100;
    // Tax is split across lines in proportion to their subtotal.
    const lineTax = subtotal > 0 ? Math.round((taxAmount * lineSubtotal / subtotal) * 100) / 100 : 0;
    const remaining = (item.qty ?? 0) - l.quantity;
    const soldOut = remaining <= 0;
    const updated = await storage.updateInventory(item.id, soldOut
      ? ({ status: "Sold", soldPrice: lineSubtotal, qty: 0 } as any)
      : ({ qty: remaining } as any));
    const costShare = soldOut ? (item.totalCost ?? 0) : ((item.costPerUnit ?? 0) * l.quantity);
    await storage.createTransaction({
      type: "Sell",
      itemId: item.id,
      itemName: `${item.setName} \u2014 ${item.name}${l.quantity > 1 ? ` \u00d7${l.quantity}` : ""}`,
      counterparty: counterpartyOverride || details?.name || details?.email || (isRegister ? "Walk-up customer" : "Online order"),
      price: lineSubtotal,
      pnl: Math.round((lineSubtotal - costShare) * 100) / 100,
      notes: `Paid via ${PAYMENT_LABEL}${isRegister ? " at register" : ""}${orderLabel} \u00b7 tax ${lineTax.toFixed(2)}${shippingAmount > 0 && l === resolved[0] ? ` \u00b7 shipping ${shippingAmount.toFixed(2)} (${shipService})` : ""} \u00b7 order total ${total.toFixed(2)} \u00b7 ${sessionId}${shipTo ? ` \u00b7 ship to ${shipTo}` : ""}${registerNotes ? ` \u00b7 ${registerNotes}` : ""}`,
    } as any);
    // Online orders also land in Requests so Chris sees the ship-to details;
    // register sales are already in hand.
    if (!isRegister) await storage.createCustomerRequest({
      type: "Buy",
      itemId: item.id,
      customerName: details?.name || "Online buyer",
      customerEmail: details?.email || session.customer_email || "unknown@stripe",
      customerPhone: details?.phone ?? null,
      preferredContact: "Email",
      quantity: l.quantity,
      offerPrice: unit,
      paymentMethod: PAYMENT_LABEL,
      message: `PAID online${orderLabel} \u2014 ${total.toFixed(2)} order total (${shippingAmount > 0 ? `${shippingAmount.toFixed(2)} shipping, ` : shippingAmount === 0 && !isRegister ? "free shipping, " : ""}${taxAmount.toFixed(2)} tax).${shipTo ? ` Ship to: ${shipTo}.` : ""} Stripe ${sessionId}`,
      status: "Accepted",
    } as any);
    if (updated) broadcast({ type: "inventory:update", payload: updated });
    if (!isRegister) broadcast({ type: "customerRequest:new", payload: { itemId: item.id } });
    touchedInventory = true;
    console.log(`[stripe] recorded sale ${item.id} \u00d7${l.quantity} line ${lineSubtotal.toFixed(2)} (${sessionId})`);
  }
  if (touchedInventory) broadcast({ type: "transactions:update", payload: {} });
  // Online orders get a ready-to-print shipping label in Admin → Shipping.
  if (!isRegister) {
    const address = addressFromSession(session);
    if (address) {
      await createShipmentForOrder({
        orderRef: sessionId,
        address,
        email: summary.email,
        phone: details?.phone ?? null,
        items: resolved.map((l) => ({
          itemId: l.itemId,
          name: l.item?.name ?? l.itemId,
          setName: l.item?.setName ?? null,
          quantity: l.quantity,
          category: l.item?.category ?? "Raw",
          unitPrice: l.unit ?? (l.item ? shopPrice(l.item) : null),
        })),
        shippingCharged: shippingAmount,
        orderTotal: total,
        carrier: shipCarrier,
      }).then((row) => { if (row) broadcast({ type: "shipments:update", payload: { id: row.id } }); })
        .catch((err: any) => console.warn(`[ship] couldn't create shipment for ${sessionId}:`, err?.message ?? err));
    } else {
      console.warn(`[ship] paid session ${sessionId} has no shipping address; add the label by hand`);
    }
  }
  // Tell the team (phone push / Discord) about online orders. Register sales
  // are rung up by the person holding the phone, so they stay quiet.
  if (!isRegister && touchedInventory) {
    const names = summaryItems.map((i) => `${i.quantity > 1 ? `${i.quantity}× ` : ""}${i.itemName}`);
    const where = addr?.city ? `${addr.city}${addr.state ? `, ${addr.state}` : ""}` : null;
    notify({
      kind: "order",
      title: `New order · $${total.toFixed(2)}`,
      lines: [
        ...names.slice(0, 6),
        ...(names.length > 6 ? [`+ ${names.length - 6} more`] : []),
        `Paid by card · ${shortName(details?.name)}${where ? ` · ships ${shipCarrier === "fedex" ? "FedEx" : "USPS"} to ${where}` : ""}`,
      ],
      path: "/#/admin/shipping",
    });
  }
  await sendReceipt(session, summary.email).catch((err: any) =>
    console.warn(`[stripe] receipt email failed for ${sessionId}:`, err?.message ?? err)
  );
  return summary;
}

/**
 * Cancel every open storefront checkout (not register charges). Called when
 * the shop is closed so nobody can pay for a card mid-recount. Returns how
 * many were cancelled.
 */
export async function expireOpenOnlineSessions(): Promise<number> {
  if (!isStripeEnabled()) return 0;
  let expired = 0;
  const since = Math.floor(Date.now() / 1000) - 24 * 3600; // sessions live at most 24h
  for await (const session of client().checkout.sessions.list({ status: "open", created: { gte: since }, limit: 100 })) {
    if (session.metadata?.source === "register") continue;
    // Only this storefront's checkouts carry an item manifest; leave anything
    // else on the Stripe account (payment links, invoices) alone.
    if (!session.metadata?.items) continue;
    try {
      await client().checkout.sessions.expire(session.id);
      expired += 1;
    } catch (err: any) {
      console.warn(`[stripe] couldn't expire ${session.id}:`, err?.message ?? err);
    }
  }
  if (expired) console.log(`[stripe] shop closed: cancelled ${expired} open checkout${expired === 1 ? "" : "s"}`);
  return expired;
}

/**
 * Ask Stripe to email the buyer a receipt. Stripe only auto-sends receipts
 * when "Email customers about successful payments" is on in the account
 * settings; setting receipt_email on the charge sends one regardless.
 */
async function sendReceipt(session: Stripe.Checkout.Session, email: string | null): Promise<void> {
  if (!email || !/\S+@\S+\.\S+/.test(email)) return;
  const piId = typeof session.payment_intent === "string" ? session.payment_intent : session.payment_intent?.id;
  if (!piId) return;
  const pi = await client().paymentIntents.retrieve(piId);
  const chargeId = typeof pi.latest_charge === "string" ? pi.latest_charge : pi.latest_charge?.id;
  if (!chargeId) return;
  const charge = await client().charges.retrieve(chargeId);
  if (charge.receipt_email) return; // already sent
  await client().charges.update(chargeId, { receipt_email: email });
  console.log(`[stripe] receipt emailed to ${email} (${session.id})`);
}


// ---- safety net: paid sessions the browser never confirmed ----
// Stripe only redirects to our success page if the buyer clicks through. If
// they close the tab (or the redirect fails), the sale would otherwise never
// hit inventory. Sweep recent paid sessions and record any we haven't seen.
const SWEEP_LOOKBACK_SEC = 7 * 24 * 3600;
let sweeping = false;
export async function sweepPaidSessions(): Promise<{ checked: number; recorded: number }> {
  if (!isStripeEnabled() || sweeping) return { checked: 0, recorded: 0 };
  sweeping = true;
  let checked = 0;
  let recorded = 0;
  try {
    const since = Math.floor(Date.now() / 1000) - SWEEP_LOOKBACK_SEC;
    for await (const session of client().checkout.sessions.list({
      status: "complete",
      created: { gte: since },
      limit: 100,
      expand: ["data.customer_details", "data.shipping_cost.shipping_rate"],
    })) {
      checked += 1;
      if (session.payment_status !== "paid") continue;
      if (await storage.getSetting(`stripe_session_${session.id}`)) continue;
      try {
        const summary = await recordPaidSession(session);
        if (!summary.alreadyRecorded) {
          recorded += 1;
          console.log(`[stripe] sweep recorded missed order ${session.id} (${summary.total.toFixed(2)}, ${summary.items.length} line${summary.items.length === 1 ? "" : "s"})`);
        }
      } catch (err: any) {
        console.error(`[stripe] sweep failed for ${session.id}:`, err?.message ?? err);
      }
    }
  } catch (err: any) {
    console.error("[stripe] sweep error:", err?.message ?? err);
  } finally {
    sweeping = false;
  }
  return { checked, recorded };
}

let sweepTimer: NodeJS.Timeout | null = null;
export function startPaidSessionSweep(intervalMin = 10): void {
  if (!isStripeEnabled() || sweepTimer) return;
  // First pass shortly after boot, then on an interval.
  setTimeout(() => void sweepPaidSessions(), 20_000);
  sweepTimer = setInterval(() => void sweepPaidSessions(), intervalMin * 60_000);
  sweepTimer.unref?.();
  console.log(`[stripe] paid-order sweep every ${intervalMin} min`);
}

// Stripe refuses checkouts under $0.50 — the storefront steers tiny items
// into the cart so they can be combined.
const CARD_MINIMUM_CENTS = 50;

export function registerStripeCheckoutRoutes(app: Express) {
  startPaidSessionSweep();

  // ---- Register: take a card payment for an in-person sale ----
  // Creates a Checkout Session priced at the register (per-item sold price,
  // discount spread across lines, manual tax as its own line) and returns the
  // URL so the customer can scan a QR or tap on the counter device. Recording
  // happens when the session is paid (poll below, success page, or sweep).
  app.post("/api/payments/card-session", requireAuth, async (req, res) => {
    try {
      if (!isStripeEnabled()) return res.status(503).json({ message: "Card payments aren't switched on yet." });
      const rawItems: any[] = Array.isArray(req.body?.items) ? req.body.items : [];
      if (!rawItems.length) return res.status(400).json({ message: "Add at least one item." });
      const discount = Math.max(0, Number(req.body?.discount) || 0);
      const tax = Math.max(0, Math.round((Number(req.body?.tax) || 0) * 100));
      const counterparty = typeof req.body?.counterparty === "string" ? req.body.counterparty.trim().slice(0, 120) : "";
      const notes = typeof req.body?.notes === "string" ? req.body.notes.trim().slice(0, 200) : "";
      const email = typeof req.body?.customerEmail === "string" && /\S+@\S+\.\S+/.test(req.body.customerEmail)
        ? req.body.customerEmail.trim()
        : undefined;

      const lines: { item: Inventory; cents: number }[] = [];
      for (const r of rawItems) {
        const item = await storage.getInventoryItem(String(r?.itemId ?? ""));
        if (!item) return res.status(404).json({ message: `${r?.itemId} isn't in inventory.` });
        if (!buyable(item)) return res.status(409).json({ message: `${item.name} is already sold.` });
        const price = Number(r?.soldPrice);
        if (!Number.isFinite(price) || price < 0) return res.status(400).json({ message: `Bad price for ${item.name}.` });
        lines.push({ item, cents: Math.round(price * 100) });
      }
      // Spread the discount across lines in proportion to price (Stripe has no
      // negative line items); any rounding remainder lands on the last line.
      const gross = lines.reduce((n, l) => n + l.cents, 0);
      let discountCents = Math.min(gross, Math.round(discount * 100));
      if (discountCents > 0 && gross > 0) {
        let applied = 0;
        lines.forEach((l, i) => {
          const share = i === lines.length - 1 ? discountCents - applied : Math.round((discountCents * l.cents) / gross);
          l.cents = Math.max(0, l.cents - share);
          applied += share;
        });
      }
      const totalCents = lines.reduce((n, l) => n + l.cents, 0) + tax;
      if (totalCents < CARD_MINIMUM_CENTS) return res.status(409).json({ message: "Card payments need a $0.50 minimum." });

      const origin = publicOrigin(req);
      const manifest = lines.map((l) => `${l.item.id}x1@${(l.cents / 100).toFixed(2)}`).join(",");
      const line_items: Stripe.Checkout.SessionCreateParams.LineItem[] = lines
        .filter((l) => l.cents > 0)
        .map((l) => ({
          quantity: 1,
          price_data: {
            currency: "usd",
            unit_amount: l.cents,
            product_data: {
              name: l.item.name,
              description: [l.item.setName, l.item.condition].filter(Boolean).join(" \u00b7 ") || undefined,
              images: absoluteImage(origin, l.item.imageUrl),
              metadata: { itemId: l.item.id },
            },
          },
        }));
      if (tax > 0) {
        line_items.push({
          quantity: 1,
          price_data: { currency: "usd", unit_amount: tax, product_data: { name: "Sales tax" } },
        });
      }
      const session = await client().checkout.sessions.create({
        mode: "payment",
        customer_email: email,
        line_items,
        metadata: {
          source: "register",
          items: manifest.slice(0, 500),
          lineCount: String(lines.length),
          tax: (tax / 100).toFixed(2),
          discount: (discountCents / 100).toFixed(2),
          counterparty: counterparty.slice(0, 200),
          notes: notes.slice(0, 200),
        },
        // 30 minutes is plenty for a counter sale; keeps stale QR codes from lingering.
        expires_at: Math.floor(Date.now() / 1000) + 30 * 60,
        success_url: `${origin}/?checkout_session={CHECKOUT_SESSION_ID}#/checkout/success`,
        cancel_url: `${origin}/#/`,
      });
      res.json({ id: session.id, url: session.url, total: totalCents / 100, expiresAt: session.expires_at });
    } catch (err: any) {
      console.error("[stripe] register session error:", err?.message ?? err);
      res.status(500).json({ message: err?.message || "Couldn't start the card payment." });
    }
  });

  // Register polls this until the customer has paid; recording is idempotent.
  app.get("/api/payments/card-session/:id", requireAuth, async (req, res) => {
    try {
      if (!isStripeEnabled()) return res.status(503).json({ message: "Card payments aren't switched on yet." });
      const session = await client().checkout.sessions.retrieve(String(req.params.id));
      if (session.payment_status === "paid") {
        const summary = await recordPaidSession(session);
        return res.json({ status: "paid", summary });
      }
      res.json({ status: session.status === "expired" ? "expired" : "pending" });
    } catch (err: any) {
      res.status(500).json({ message: err?.message || "Couldn't check the payment." });
    }
  });

  // Register cancelled before the customer paid: kill the link.
  app.post("/api/payments/card-session/:id/cancel", requireAuth, async (req, res) => {
    try {
      if (!isStripeEnabled()) return res.status(503).json({ message: "Card payments aren't switched on yet." });
      const session = await client().checkout.sessions.retrieve(String(req.params.id));
      if (session.payment_status === "paid") return res.status(409).json({ message: "Already paid." });
      if (session.status === "open") await client().checkout.sessions.expire(session.id);
      res.json({ ok: true });
    } catch (err: any) {
      res.status(500).json({ message: err?.message || "Couldn't cancel." });
    }
  });

  // Admin: run the missed-order sweep on demand.
  app.post("/api/shop/checkout/sweep", requireAuth, async (_req, res) => {
    try {
      res.json(await sweepPaidSessions());
    } catch (err: any) {
      res.status(500).json({ message: err?.message || "Sweep failed" });
    }
  });

  app.get("/api/shop/checkout/config", (_req, res) => {
    res.json({ enabled: isStripeEnabled(), taxPercent: SALES_TAX_PERCENT, label: PAYMENT_LABEL });
  });

  // Body: { items: [{ itemId, quantity }], customerEmail? } — or the older
  // single-item shape { itemId, quantity }.
  app.post("/api/shop/checkout/session", blockWhenClosed, async (req, res) => {
    try {
      if (!isStripeEnabled()) return res.status(503).json({ message: "Card payments aren't switched on yet." });
      const rawItems: any[] = Array.isArray(req.body?.items)
        ? req.body.items
        : req.body?.itemId
          ? [{ itemId: req.body.itemId, quantity: req.body.quantity ?? 1 }]
          : [];
      const wanted = new Map<string, number>();
      for (const r of rawItems) {
        const id = String(r?.itemId ?? "").trim();
        if (!id) continue;
        const q = Math.max(1, Math.min(99, Math.floor(Number(r?.quantity ?? 1)) || 1));
        wanted.set(id, (wanted.get(id) ?? 0) + q);
      }
      if (!wanted.size) return res.status(400).json({ message: "Your cart is empty." });
      if (wanted.size > 40) return res.status(400).json({ message: "That's too many different items for one checkout — split it into two orders." });
      const email = typeof req.body?.customerEmail === "string" && /\S+@\S+\.\S+/.test(req.body.customerEmail)
        ? req.body.customerEmail.trim()
        : undefined;

      const origin = publicOrigin(req);
      const lines: { item: Inventory; quantity: number; unit: number }[] = [];
      for (const [itemId, quantity] of wanted) {
        const item = await storage.getInventoryItem(itemId);
        if (!item) return res.status(404).json({ message: `${itemId} is no longer listed. Remove it from your cart and try again.` });
        if (!buyable(item)) return res.status(409).json({ message: `Sorry, ${item.name} just sold out. Remove it from your cart and try again.` });
        if ((item.qty ?? 0) < quantity) return res.status(409).json({ message: `Only ${item.qty} of ${item.name} left.` });
        const unit = shopPrice(item);
        if (!unit) return res.status(409).json({ message: `${item.name} isn't priced for online checkout yet.` });
        lines.push({ item, quantity, unit });
      }
      const subtotalCents = lines.reduce((n, l) => n + Math.round(l.unit * 100) * l.quantity, 0);
      if (subtotalCents < CARD_MINIMUM_CENTS) {
        return res.status(409).json({
          code: "below_minimum",
          message: "Card payments need a $0.50 minimum. Add another item to your cart to check out.",
        });
      }

      // Shipping: USPS Ground Advantage by zone + weight, quoted server-side
      // from the destination ZIP the shopper typed in the cart. Charged before
      // tax and untaxed (separately stated carrier charge).
      // Pages loaded before shipping existed never send shipZip at all (the
      // current client always sends a string, even when empty). Tell those
      // shoppers to refresh instead of asking for a field they can't see.
      if (req.body?.shipZip === undefined) {
        return res.status(409).json({
          code: "stale_client",
          message: "This page is out of date. Refresh the page, then enter your ZIP code in the cart to see shipping and check out.",
        });
      }
      const shipZip = String(req.body?.shipZip ?? "").trim();
      const wantCarrier = parseCarrier(req.body?.shipCarrier);
      const uspsQuote = await quoteForLines(lines, shipZip, "usps");
      if (!uspsQuote.ok) return res.status(400).json({ code: "ship_zip", message: uspsQuote.reason });
      const fedexQuote = await quoteForLines(lines, shipZip, "fedex");
      const quote = wantCarrier === "fedex" && fedexQuote.ok ? fedexQuote : uspsQuote;
      const rateFor = (q: typeof uspsQuote & { ok: true }) => ({
        shipping_rate_data: {
          type: "fixed_amount" as const,
          fixed_amount: { amount: Math.round(q.amount * 100), currency: "usd" },
          display_name: q.carrier === "fedex"
            ? `${FEDEX_SERVICE}${q.packaging ? ` (${q.packaging})` : ""}`
            : q.free ? `${SHIPPING_SERVICE} — free` : SHIPPING_SERVICE,
          delivery_estimate: q.carrier === "fedex"
            ? { minimum: { unit: "business_day" as const, value: 2 }, maximum: { unit: "business_day" as const, value: 2 } }
            : { minimum: { unit: "business_day" as const, value: 2 }, maximum: { unit: "business_day" as const, value: 5 } },
          tax_behavior: "exclusive" as const,
          metadata: { carrier: q.carrier },
        },
      });
      // Chosen carrier first (Stripe preselects the first option); the other
      // stays available so the shopper can still switch on the Stripe page.
      const shippingOptions = [rateFor(quote as any)];
      if (fedexQuote.ok && quote.carrier !== "fedex") shippingOptions.push(rateFor(fedexQuote as any));
      if (quote.carrier === "fedex") shippingOptions.push(rateFor(uspsQuote as any));

      const tax = await taxRateId();
      // Compact "ID×qty" list so the confirm step can record every line even
      // if an item is renamed later. Stripe metadata values max out at 500 chars.
      const manifest = lines.map((l) => `${l.item.id}x${l.quantity}@${l.unit}`).join(",");
      const session = await client().checkout.sessions.create({
        mode: "payment",
        customer_email: email,
        shipping_options: shippingOptions,
        line_items: lines.map((l) => ({
          quantity: l.quantity,
          ...(tax ? { tax_rates: [tax] } : {}),
          price_data: {
            currency: "usd",
            unit_amount: Math.round(l.unit * 100),
            product_data: {
              name: l.item.name,
              description: [l.item.setName, l.item.condition, l.item.rarity].filter(Boolean).join(" · ") || undefined,
              images: absoluteImage(origin, l.item.imageUrl),
              metadata: { itemId: l.item.id },
            },
          },
        })),
        shipping_address_collection: { allowed_countries: ["US"] },
        phone_number_collection: { enabled: true },
        metadata: {
          items: manifest.slice(0, 500),
          lineCount: String(lines.length),
          shipZip: quote.destZip,
          shipping: quote.amount.toFixed(2),
          shipCarrier: quote.carrier,
          shipUsps: uspsQuote.amount.toFixed(2),
          shipFedex: fedexQuote.ok ? fedexQuote.amount.toFixed(2) : "",
          shipZone: String(quote.zone),
          shipOunces: String(quote.ounces),
          // Legacy single-item fields, kept for the first line.
          itemId: lines[0].item.id,
          quantity: String(lines[0].quantity),
          unitPrice: String(lines[0].unit),
        },
        success_url: `${origin}/?checkout_session={CHECKOUT_SESSION_ID}#/checkout/success`,
        cancel_url: `${origin}/#/`,
      });
      res.json({ url: session.url });
    } catch (err: any) {
      console.error("[stripe] session error:", err?.message ?? err);
      res.status(500).json({ message: "Couldn't start checkout. Try again in a moment." });
    }
  });

  // Verify a returned session and record the sale once. Safe to call again:
  // the session id is remembered in settings.
  app.get("/api/shop/checkout/confirm", async (req, res) => {
    try {
      if (!isStripeEnabled()) return res.status(503).json({ message: "Card payments aren't switched on yet." });
      const sessionId = String(req.query.session_id ?? "");
      if (!/^cs_/.test(sessionId)) return res.status(400).json({ message: "Missing session." });

      const session = await client().checkout.sessions.retrieve(sessionId, {
        expand: ["payment_intent", "customer_details", "shipping_cost.shipping_rate"],
      });
      if (session.payment_status !== "paid") {
        return res.status(402).json({ ok: false, status: session.payment_status, message: "Payment not completed." });
      }

      const summary = await recordPaidSession(session);
      res.json(summary);
    } catch (err: any) {
      console.error("[stripe] confirm error:", err?.message ?? err);
      res.status(500).json({ message: "Couldn't verify the payment. Your card was not charged twice; Chris will follow up by email." });
    }
  });
}
