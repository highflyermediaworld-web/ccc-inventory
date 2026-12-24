// Shop open / closed switch ("maintenance mode").
//
// Closing the shop swaps the public storefront for a "back soon" page and
// makes the server refuse new checkouts and buy / trade requests, so nothing
// can sell while inventory is being recounted after a show. The back office
// (inventory, register, imports) keeps working, and signed-in staff can still
// preview the storefront. An optional reopen time flips it back automatically.
import type { Express, Request, Response, NextFunction } from "express";
import { z } from "zod";
import { requireAuth, SESSION_COOKIE } from "./auth";
import { storage } from "./storage";
import { broadcast } from "./realtime";

const KEY = "shop_status";
export const DEFAULT_CLOSED_MESSAGE = "We're updating inventory after a show. The shop will be back shortly.";

export type ShopStatus = {
  closed: boolean;
  message: string;
  /** Epoch ms to reopen automatically, or null to stay closed until reopened by hand. */
  reopenAt: number | null;
  closedAt: number | null;
  closedBy: string | null;
};

const DEFAULTS: ShopStatus = { closed: false, message: DEFAULT_CLOSED_MESSAGE, reopenAt: null, closedAt: null, closedBy: null };

let cache: ShopStatus | null = null;

async function save(next: ShopStatus): Promise<ShopStatus> {
  cache = next;
  await storage.setSetting(KEY, JSON.stringify(next));
  return next;
}

export async function getShopStatus(): Promise<ShopStatus> {
  if (!cache) {
    let parsed: Partial<ShopStatus> = {};
    try {
      const raw = await storage.getSetting(KEY);
      if (raw) parsed = JSON.parse(raw);
    } catch {}
    cache = { ...DEFAULTS, ...parsed };
    if (!cache.message?.trim()) cache.message = DEFAULT_CLOSED_MESSAGE;
  }
  // Scheduled reopen: the first read after the time passes opens the shop.
  if (cache.closed && cache.reopenAt && cache.reopenAt <= Date.now()) {
    console.log("[shop] scheduled reopen time reached; shop is open again");
    await save({ ...cache, closed: false, reopenAt: null, closedAt: null, closedBy: null });
    broadcast({ type: "shop:status", payload: {} });
  }
  return cache!;
}

export async function isShopClosed(): Promise<boolean> {
  return (await getShopStatus()).closed;
}

/** Guard for public write endpoints: 503 while the shop is closed. */
export async function blockWhenClosed(_req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const st = await getShopStatus();
    if (st.closed) {
      res.status(503).json({
        code: "shop_closed",
        message: "The shop is closed for an inventory update right now. Check back soon.",
      });
      return;
    }
  } catch (err: any) {
    // If the status can't be read, fail open rather than take the shop down.
    console.warn("[shop] status check failed:", err?.message ?? err);
  }
  next();
}

async function isStaff(req: Request): Promise<boolean> {
  try {
    const token = req.cookies?.[SESSION_COOKIE];
    if (!token) return false;
    const session = await storage.getSession(token);
    return !!session && session.expiresAt >= Math.floor(Date.now() / 1000);
  } catch {
    return false;
  }
}

export function registerShopStatusRoutes(app: Express, hooks: { onClose?: () => Promise<number> } = {}): void {
  // Public: the storefront asks this before showing the shop.
  app.get("/api/shop/status", async (req, res) => {
    try {
      const st = await getShopStatus();
      res.setHeader("Cache-Control", "no-store");
      res.json({
        closed: st.closed,
        message: st.closed ? st.message : null,
        reopenAt: st.closed ? st.reopenAt : null,
        staff: st.closed ? await isStaff(req) : false,
      });
    } catch (err: any) {
      // Never let a status hiccup close the shop.
      res.json({ closed: false, message: null, reopenAt: null, staff: false });
    }
  });

  app.get("/api/admin/shop/status", requireAuth, async (_req, res) => {
    try { res.json(await getShopStatus()); }
    catch (err: any) { res.status(500).json({ message: err?.message || "Failed to load shop status" }); }
  });

  app.put("/api/admin/shop/status", requireAuth, async (req, res) => {
    try {
      const body = z.object({
        closed: z.boolean().optional(),
        message: z.string().trim().max(400).optional(),
        reopenAt: z.number().int().positive().nullable().optional(),
      }).parse(req.body ?? {});
      const cur = await getShopStatus();
      const next: ShopStatus = { ...cur };
      if (body.message !== undefined) next.message = body.message || DEFAULT_CLOSED_MESSAGE;
      if (body.reopenAt !== undefined) next.reopenAt = body.reopenAt;
      if (body.closed !== undefined) next.closed = body.closed;
      if (next.closed && next.reopenAt && next.reopenAt <= Date.now()) {
        return res.status(400).json({ message: "The reopen time has already passed. Pick a later time or leave it blank." });
      }
      const closing = next.closed && !cur.closed;
      if (closing) {
        next.closedAt = Date.now();
        next.closedBy = (req as any).user?.username ?? null;
      }
      if (!next.closed) {
        next.reopenAt = null;
        next.closedAt = null;
        next.closedBy = null;
      }
      await save(next);
      broadcast({ type: "shop:status", payload: {} });
      console.log(`[shop] ${next.closed ? "CLOSED" : "open"} by ${(req as any).user?.username ?? "?"}${next.closed && next.reopenAt ? ` until ${new Date(next.reopenAt).toISOString()}` : ""}`);
      // Anyone already sitting on a Stripe checkout page could still pay for a
      // card that's being recounted — cancel those open checkouts.
      let cancelledCheckouts = 0;
      if (closing && hooks.onClose) {
        cancelledCheckouts = await hooks.onClose().catch((err: any) => {
          console.warn("[shop] couldn't cancel open checkouts:", err?.message ?? err);
          return 0;
        });
      }
      res.json({ ...next, cancelledCheckouts });
    } catch (err: any) {
      if (err?.issues) return res.status(400).json({ message: err.issues[0]?.message || "Invalid input" });
      res.status(400).json({ message: err?.message || "Failed to update shop status" });
    }
  });
}
