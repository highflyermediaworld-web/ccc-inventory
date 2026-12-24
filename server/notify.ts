// Order alerts for the shop team.
//
// Two channels, both optional and configured in Admin → Shop settings:
//   • Phone push through ntfy (https://ntfy.sh): the app publishes to a
//     private, unguessable topic; anyone on the team subscribes to it in the
//     free ntfy app (iOS / Android) and gets a real push notification.
//   • Discord: a channel webhook URL pasted by an admin.
//
// Alerts never carry contact details (email, phone, street address) — just
// what sold, the total and where it ships. The full order is in the back
// office. Sending is fire-and-forget: a slow or failing channel can never hold
// up or break order recording.
import { randomBytes } from "node:crypto";
import type { Express } from "express";
import { z } from "zod";
import { requireAuth } from "./auth";
import { storage } from "./storage";
import { broadcast } from "./realtime";

const KEY = "notify_config";
const NTFY_SERVER = "https://ntfy.sh";
const SEND_TIMEOUT_MS = 8000;

export type NotifyConfig = {
  ntfyEnabled: boolean;
  ntfyTopic: string;
  discordWebhook: string;
  events: { orders: boolean; requests: boolean };
  lastSentAt: number | null;
  lastTitle: string | null;
  lastError: string | null;
};

const DEFAULTS: NotifyConfig = {
  ntfyEnabled: false,
  ntfyTopic: "",
  discordWebhook: "",
  events: { orders: true, requests: true },
  lastSentAt: null,
  lastTitle: null,
  lastError: null,
};

let cache: NotifyConfig | null = null;

async function load(): Promise<NotifyConfig> {
  if (cache) return cache;
  let parsed: Partial<NotifyConfig> = {};
  try {
    const raw = await storage.getSetting(KEY);
    if (raw) parsed = JSON.parse(raw);
  } catch {}
  cache = { ...DEFAULTS, ...parsed, events: { ...DEFAULTS.events, ...(parsed.events ?? {}) } };
  return cache;
}

async function save(next: NotifyConfig): Promise<NotifyConfig> {
  cache = next;
  await storage.setSetting(KEY, JSON.stringify(next));
  return next;
}

function newTopic(): string {
  // ~128 bits of randomness; the topic name is the only secret ntfy needs.
  return `ccc-orders-${randomBytes(16).toString("hex")}`;
}

const DISCORD_RE = /^https:\/\/(?:(?:canary|ptb)\.)?discord(?:app)?\.com\/api\/webhooks\/\d+\/[\w-]+$/;

export type Alert = {
  kind: "order" | "request" | "test";
  title: string;
  /** Short lines, most important first. */
  lines: string[];
  /** Admin page to open, e.g. "/#/admin/requests". */
  path?: string;
};

function publicUrl(): string {
  return (process.env.PUBLIC_URL || "").replace(/\/+$/, "");
}

async function post(url: string, body: unknown): Promise<void> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), SEND_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`${res.status} ${text.slice(0, 140)}`.trim());
    }
  } finally {
    clearTimeout(timer);
  }
}

type ChannelResult = { channel: "push" | "discord"; ok: boolean; error?: string };

async function deliver(cfg: NotifyConfig, alert: Alert): Promise<ChannelResult[]> {
  const link = alert.path && publicUrl() ? `${publicUrl()}${alert.path}` : undefined;
  const jobs: Promise<ChannelResult>[] = [];
  if (cfg.ntfyEnabled && cfg.ntfyTopic) {
    jobs.push(
      post(NTFY_SERVER, {
        topic: cfg.ntfyTopic,
        title: alert.title,
        message: alert.lines.join("\n"),
        tags: [alert.kind === "order" ? "moneybag" : alert.kind === "request" ? "incoming_envelope" : "white_check_mark"],
        priority: alert.kind === "order" ? 4 : 3,
        ...(link ? { click: link } : {}),
      })
        .then((): ChannelResult => ({ channel: "push", ok: true }))
        .catch((err: any): ChannelResult => ({ channel: "push", ok: false, error: err?.name === "AbortError" ? "timed out" : String(err?.message ?? err) }))
    );
  }
  if (cfg.discordWebhook) {
    jobs.push(
      post(cfg.discordWebhook, {
        username: "Chris Collects Co",
        allowed_mentions: { parse: [] },
        embeds: [{
          title: alert.title.slice(0, 250),
          description: alert.lines.join("\n").slice(0, 3900),
          color: alert.kind === "order" ? 0xf5a524 : alert.kind === "request" ? 0xdc2626 : 0x17171b,
          ...(link ? { url: link } : {}),
          timestamp: new Date().toISOString(),
        }],
      })
        .then((): ChannelResult => ({ channel: "discord", ok: true }))
        .catch((err: any): ChannelResult => ({ channel: "discord", ok: false, error: err?.name === "AbortError" ? "timed out" : String(err?.message ?? err) }))
    );
  }
  return Promise.all(jobs);
}

async function sendNow(alert: Alert): Promise<ChannelResult[]> {
  const cfg = await load();
  if (alert.kind === "order" && !cfg.events.orders) return [];
  if (alert.kind === "request" && !cfg.events.requests) return [];
  const results = await deliver(cfg, alert);
  if (!results.length) return results;
  const failed = results.filter((r) => !r.ok);
  for (const f of failed) console.warn(`[notify] ${f.channel} failed: ${f.error}`);
  const anyOk = results.some((r) => r.ok);
  await save({
    ...(await load()),
    lastSentAt: anyOk ? Math.floor(Date.now() / 1000) : (await load()).lastSentAt,
    lastTitle: anyOk ? alert.title : (await load()).lastTitle,
    lastError: failed.length ? failed.map((f) => `${f.channel === "push" ? "Phone push" : "Discord"}: ${f.error}`).join(" · ") : null,
  }).catch(() => {});
  if (anyOk) console.log(`[notify] sent "${alert.title}" via ${results.filter((r) => r.ok).map((r) => r.channel).join(", ")}`);
  return results;
}

/** Fire-and-forget: never throws, never blocks the caller. */
export function notify(alert: Alert): void {
  // Anyone with the back office open sees it straight away, whatever channels are set up.
  if (alert.kind !== "test") {
    try { broadcast({ type: "alert", payload: { kind: alert.kind, title: alert.title, line: alert.lines[0] ?? "" } }); } catch {}
  }
  void sendNow(alert).catch((err: any) => console.warn("[notify] failed:", err?.message ?? err));
}

// A cart sent as "request to buy" arrives as one request per item. Hold
// requests from the same person for a moment and send one alert for the lot.
type PendingRequest = { type: string; who: string; items: string[]; contact: string; timer: NodeJS.Timeout };
const pending = new Map<string, PendingRequest>();
const REQUEST_BATCH_MS = 4000;

export function notifyRequest(input: { type: "Buy" | "Trade"; customerName: string; customerEmail: string; itemLabel: string; preferredContact?: string | null }): void {
  const key = `${input.type}:${input.customerEmail.toLowerCase()}`;
  const flush = () => {
    const p = pending.get(key);
    if (!p) return;
    pending.delete(key);
    const count = p.items.length;
    notify({
      kind: "request",
      title: p.type === "Trade"
        ? `New trade offer from ${p.who}`
        : `New buy request from ${p.who}${count > 1 ? ` · ${count} items` : ""}`,
      lines: [...p.items.slice(0, 6), ...(count > 6 ? [`+ ${count - 6} more`] : []), `Prefers ${p.contact}. Reply from Requests.`],
      path: "/#/admin/requests",
    });
  };
  const existing = pending.get(key);
  if (existing) {
    existing.items.push(input.itemLabel);
    clearTimeout(existing.timer);
    existing.timer = setTimeout(flush, REQUEST_BATCH_MS);
    return;
  }
  pending.set(key, {
    type: input.type,
    who: shortName(input.customerName),
    items: [input.itemLabel],
    contact: (input.preferredContact || "email").toLowerCase(),
    timer: setTimeout(flush, REQUEST_BATCH_MS),
  });
}

/** "Torian Montalvo" → "Torian M." — enough to recognise a regular. */
export function shortName(name: string | null | undefined): string {
  const parts = String(name ?? "").trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return "a customer";
  if (parts.length === 1) return parts[0].slice(0, 30);
  return `${parts[0].slice(0, 30)} ${parts[parts.length - 1][0].toUpperCase()}.`;
}

function publicView(cfg: NotifyConfig) {
  return {
    ntfyEnabled: cfg.ntfyEnabled,
    ntfyTopic: cfg.ntfyEnabled ? cfg.ntfyTopic : "",
    ntfyUrl: cfg.ntfyEnabled && cfg.ntfyTopic ? `${NTFY_SERVER}/${cfg.ntfyTopic}` : "",
    discordConfigured: !!cfg.discordWebhook,
    discordHint: cfg.discordWebhook ? `…${cfg.discordWebhook.slice(-6)}` : null,
    events: cfg.events,
    lastSentAt: cfg.lastSentAt,
    lastTitle: cfg.lastTitle,
    lastError: cfg.lastError,
    active: (cfg.ntfyEnabled && !!cfg.ntfyTopic) || !!cfg.discordWebhook,
  };
}

export function registerNotifyRoutes(app: Express): void {
  app.get("/api/admin/notifications", requireAuth, async (_req, res) => {
    try { res.json(publicView(await load())); }
    catch (err: any) { res.status(500).json({ message: err?.message || "Failed to load alerts" }); }
  });

  app.put("/api/admin/notifications", requireAuth, async (req, res) => {
    try {
      const body = z.object({
        ntfyEnabled: z.boolean().optional(),
        // "" removes the webhook.
        discordWebhook: z.string().trim().max(300).optional(),
        events: z.object({ orders: z.boolean().optional(), requests: z.boolean().optional() }).optional(),
      }).parse(req.body ?? {});
      const cur = await load();
      const next: NotifyConfig = { ...cur, events: { ...cur.events } };
      if (body.ntfyEnabled !== undefined) {
        next.ntfyEnabled = body.ntfyEnabled;
        if (body.ntfyEnabled && !next.ntfyTopic) next.ntfyTopic = newTopic();
      }
      if (body.discordWebhook !== undefined) {
        if (body.discordWebhook && !DISCORD_RE.test(body.discordWebhook)) {
          return res.status(400).json({ message: "That doesn't look like a Discord webhook link. It should start with https://discord.com/api/webhooks/" });
        }
        next.discordWebhook = body.discordWebhook;
      }
      if (body.events?.orders !== undefined) next.events.orders = body.events.orders;
      if (body.events?.requests !== undefined) next.events.requests = body.events.requests;
      next.lastError = null;
      res.json(publicView(await save(next)));
    } catch (err: any) {
      if (err?.issues) return res.status(400).json({ message: err.issues[0]?.message || "Invalid input" });
      res.status(400).json({ message: err?.message || "Failed to save alerts" });
    }
  });

  // New private topic: everyone has to subscribe again. Use if the topic leaks.
  app.post("/api/admin/notifications/new-topic", requireAuth, async (_req, res) => {
    try {
      const cur = await load();
      res.json(publicView(await save({ ...cur, ntfyTopic: newTopic() })));
    } catch (err: any) { res.status(400).json({ message: err?.message || "Failed" }); }
  });

  app.post("/api/admin/notifications/test", requireAuth, async (_req, res) => {
    try {
      const cfg = await load();
      if (!((cfg.ntfyEnabled && cfg.ntfyTopic) || cfg.discordWebhook)) {
        return res.status(409).json({ message: "Turn on phone push or add a Discord webhook first." });
      }
      const results = await sendNow({
        kind: "test",
        title: "Test alert from Chris Collects Co",
        lines: ["Order alerts are working. New orders and requests will show up like this."],
        path: "/#/admin/requests",
      });
      res.json({ results, ...publicView(await load()) });
    } catch (err: any) { res.status(500).json({ message: err?.message || "Test failed" }); }
  });
}
