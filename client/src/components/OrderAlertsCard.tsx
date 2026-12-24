import { useEffect, useState } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import QRCode from "qrcode";
import { BellRing, Copy, Send, Smartphone, AlertTriangle, RefreshCw, Trash2, ExternalLink } from "lucide-react";
import { SiDiscord } from "react-icons/si";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Checkbox } from "@/components/ui/checkbox";
import { useToast } from "@/hooks/use-toast";

type Alerts = {
  ntfyEnabled: boolean;
  ntfyTopic: string;
  ntfyUrl: string;
  discordConfigured: boolean;
  discordHint: string | null;
  events: { orders: boolean; requests: boolean };
  lastSentAt: number | null;
  lastTitle: string | null;
  lastError: string | null;
  active: boolean;
  results?: { channel: "push" | "discord"; ok: boolean; error?: string }[];
};

const KEY = ["/api/admin/notifications"] as const;

function cleanErr(err: any) {
  const m = String(err?.message ?? err ?? "");
  return m.replace(/^\d{3}:\s*/, "").replace(/^\{.*"message":"([^"]+)".*\}$/, "$1");
}
const ago = (sec: number | null) => {
  if (!sec) return "never";
  const d = Math.max(0, Math.floor(Date.now() / 1000) - sec);
  if (d < 90) return "just now";
  if (d < 3600) return `${Math.round(d / 60)} min ago`;
  if (d < 86400) return `${Math.round(d / 3600)} h ago`;
  return `${Math.round(d / 86400)} d ago`;
};

export function OrderAlertsCard() {
  const { toast } = useToast();
  const q = useQuery<Alerts>({
    queryKey: KEY,
    queryFn: async () => (await apiRequest("GET", "/api/admin/notifications")).json(),
  });
  const st = q.data;
  const [webhook, setWebhook] = useState("");
  const [qr, setQr] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    if (!st?.ntfyUrl) { setQr(null); return; }
    QRCode.toDataURL(st.ntfyUrl, { margin: 1, width: 320, errorCorrectionLevel: "M" })
      .then((url) => { if (!cancelled) setQr(url); })
      .catch(() => { if (!cancelled) setQr(null); });
    return () => { cancelled = true; };
  }, [st?.ntfyUrl]);

  const apply = (next: Alerts) => queryClient.setQueryData(KEY, next);
  const onError = (title: string) => (err: any) => toast({ title, description: cleanErr(err), variant: "destructive" });

  const update = useMutation({
    mutationFn: async (patch: Record<string, unknown>) => (await apiRequest("PUT", "/api/admin/notifications", patch)).json() as Promise<Alerts>,
    onSuccess: apply,
    onError: onError("Couldn't save alerts"),
  });
  const saveWebhook = useMutation({
    mutationFn: async (url: string) => (await apiRequest("PUT", "/api/admin/notifications", { discordWebhook: url })).json() as Promise<Alerts>,
    onSuccess: (next) => {
      apply(next); setWebhook("");
      toast({ title: next.discordConfigured ? "Discord connected" : "Discord removed", description: next.discordConfigured ? "Send a test to see it land in your channel." : undefined });
    },
    onError: onError("Couldn't save the webhook"),
  });
  const newTopic = useMutation({
    mutationFn: async () => (await apiRequest("POST", "/api/admin/notifications/new-topic")).json() as Promise<Alerts>,
    onSuccess: (next) => { apply(next); toast({ title: "New private topic", description: "Everyone needs to subscribe again with the new name." }); },
    onError: onError("Couldn't change the topic"),
  });
  const test = useMutation({
    mutationFn: async () => (await apiRequest("POST", "/api/admin/notifications/test")).json() as Promise<Alerts>,
    onSuccess: (next) => {
      apply(next);
      const failed = (next.results ?? []).filter((r) => !r.ok);
      const okCount = (next.results ?? []).length - failed.length;
      toast(failed.length
        ? { title: okCount ? "Test sent, with a problem" : "Test didn't go through", description: next.lastError ?? "Check the settings and try again.", variant: "destructive" as const }
        : { title: "Test sent", description: "It should show up in a few seconds." });
    },
    onError: onError("Test failed"),
  });

  async function copyTopic() {
    if (!st?.ntfyTopic) return;
    try { await navigator.clipboard.writeText(st.ntfyTopic); toast({ title: "Topic name copied" }); }
    catch { toast({ title: "Couldn't copy", description: "Press and hold the topic name to copy it.", variant: "destructive" }); }
  }

  const busy = update.isPending || q.isLoading;

  return (
    <Card data-testid="card-order-alerts">
      <CardHeader className="pb-3 flex flex-row items-center justify-between gap-3 space-y-0">
        <CardTitle className="text-lg flex items-center gap-2"><BellRing className="size-5 text-gold" /> Order alerts</CardTitle>
        <span
          className={"text-[11px] font-bold uppercase tracking-wider px-2.5 py-1 " + (st?.active ? "bg-emerald-600 text-white" : "bg-muted text-foreground")}
          data-testid="text-alerts-state"
        >
          {q.isLoading ? "…" : st?.active ? "On" : "Off"}
        </span>
      </CardHeader>
      <CardContent className="space-y-5">
        <p className="text-sm text-muted-foreground max-w-3xl">
          Get a ping the moment an online order is paid or a customer sends a buy or trade request. Alerts show what sold, the total and the buyer's first name. Emails, phone numbers and street addresses stay in the back office.
        </p>

        <div className="grid gap-4 lg:grid-cols-2">
          {/* Phone push */}
          <div className="border border-border p-4 space-y-3" data-testid="box-alerts-push">
            <div className="flex items-center justify-between gap-3">
              <Label htmlFor="alerts-push" className="flex items-center gap-2 text-sm font-semibold text-foreground"><Smartphone className="size-4" /> Phone notifications</Label>
              <Switch
                id="alerts-push"
                checked={!!st?.ntfyEnabled}
                disabled={busy}
                onCheckedChange={(v) => update.mutate({ ntfyEnabled: v })}
                data-testid="switch-alerts-push"
              />
            </div>
            {!st?.ntfyEnabled ? (
              <p className="text-sm text-muted-foreground">Turn this on for push notifications on any iPhone or Android through the free ntfy app. No account needed.</p>
            ) : (
              <>
                <ol className="text-sm text-muted-foreground space-y-1.5 list-decimal pl-5">
                  <li>
                    Install <b className="text-foreground">ntfy</b>:{" "}
                    <a className="text-primary font-semibold hover:underline" href="https://apps.apple.com/us/app/ntfy/id1625396347" target="_blank" rel="noopener noreferrer">iPhone</a>{" · "}
                    <a className="text-primary font-semibold hover:underline" href="https://play.google.com/store/apps/details?id=io.heckel.ntfy" target="_blank" rel="noopener noreferrer">Android</a>
                  </li>
                  <li>In the app tap <b className="text-foreground">+</b> and paste this topic name, then Subscribe.</li>
                  <li>Send a test below. Repeat on every phone that should get alerts.</li>
                </ol>
                <div className="flex items-stretch gap-2">
                  <code className="flex-1 min-w-0 border border-border bg-muted/40 px-3 py-2 text-xs text-foreground break-all select-all" data-testid="text-alerts-topic">{st.ntfyTopic}</code>
                  <Button variant="outline" size="sm" className="h-auto shrink-0" onClick={copyTopic} data-testid="button-alerts-copy-topic"><Copy className="size-3.5 mr-1.5" /> Copy</Button>
                </div>
                <div className="flex items-start gap-3">
                  {qr && <img src={qr} alt="QR code that opens the alert topic" width={104} height={104} className="h-[104px] w-[104px] shrink-0 bg-white p-1" data-testid="img-alerts-qr" />}
                  <div className="text-xs text-muted-foreground space-y-2">
                    <p>Or scan this with the phone's camera to open the topic.</p>
                    <a className="inline-flex items-center gap-1 text-primary font-semibold hover:underline" href={st.ntfyUrl} target="_blank" rel="noopener noreferrer" data-testid="link-alerts-open-topic">Open topic <ExternalLink className="size-3" /></a>
                    <p>Treat the topic name like a password: anyone who has it can see the alerts.</p>
                    <button type="button" className="inline-flex items-center gap-1 font-semibold text-foreground hover:underline" onClick={() => newTopic.mutate()} disabled={newTopic.isPending} data-testid="button-alerts-new-topic">
                      <RefreshCw className="size-3" /> Make a new topic name
                    </button>
                  </div>
                </div>
              </>
            )}
          </div>

          {/* Discord */}
          <div className="border border-border p-4 space-y-3" data-testid="box-alerts-discord">
            <div className="flex items-center justify-between gap-3">
              <span className="flex items-center gap-2 text-sm font-semibold text-foreground"><SiDiscord className="size-4" /> Discord channel</span>
              <span className="text-xs text-muted-foreground" data-testid="text-alerts-discord-state">{st?.discordConfigured ? `Connected ${st.discordHint ?? ""}` : "Not connected"}</span>
            </div>
            <p className="text-sm text-muted-foreground">
              Post every order into a Discord channel. In Discord: channel settings → <b className="text-foreground">Integrations</b> → <b className="text-foreground">Webhooks</b> → New Webhook → Copy Webhook URL, then paste it here.
            </p>
            <div className="space-y-1">
              <Label htmlFor="alerts-discord" className="text-xs text-muted-foreground">Webhook URL</Label>
              <Input
                id="alerts-discord"
                type="password"
                autoComplete="off"
                value={webhook}
                onChange={(e) => setWebhook(e.target.value)}
                placeholder="https://discord.com/api/webhooks/…"
                data-testid="input-alerts-discord"
              />
            </div>
            <div className="flex flex-wrap gap-2">
              <Button size="sm" onClick={() => saveWebhook.mutate(webhook.trim())} disabled={saveWebhook.isPending || webhook.trim().length < 20} data-testid="button-alerts-save-discord">
                {saveWebhook.isPending ? "Saving…" : st?.discordConfigured ? "Replace webhook" : "Connect Discord"}
              </Button>
              {st?.discordConfigured && (
                <Button size="sm" variant="ghost" onClick={() => saveWebhook.mutate("")} disabled={saveWebhook.isPending} data-testid="button-alerts-remove-discord">
                  <Trash2 className="size-3.5 mr-1.5" /> Remove
                </Button>
              )}
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-x-6 gap-y-3">
          <label className="flex items-center gap-2 text-sm text-foreground">
            <Checkbox checked={!!st?.events.orders} disabled={busy} onCheckedChange={(v) => update.mutate({ events: { orders: v === true } })} data-testid="checkbox-alerts-orders" />
            Paid online orders
          </label>
          <label className="flex items-center gap-2 text-sm text-foreground">
            <Checkbox checked={!!st?.events.requests} disabled={busy} onCheckedChange={(v) => update.mutate({ events: { requests: v === true } })} data-testid="checkbox-alerts-requests" />
            Buy and trade requests
          </label>
        </div>

        {st?.lastError && (
          <div className="flex items-start gap-2 border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-foreground" data-testid="text-alerts-error">
            <AlertTriangle className="size-3.5 mt-0.5 shrink-0 text-destructive" /> <span>Last alert had a problem. {st.lastError}</span>
          </div>
        )}

        <div className="flex flex-wrap items-center gap-3">
          <Button variant="outline" onClick={() => test.mutate()} disabled={test.isPending || !st?.active} data-testid="button-alerts-test">
            <Send className="size-4 mr-2" /> {test.isPending ? "Sending…" : "Send a test alert"}
          </Button>
          <span className="text-xs text-muted-foreground" data-testid="text-alerts-last">
            Last alert: {ago(st?.lastSentAt ?? null)}{st?.lastTitle ? ` · ${st.lastTitle}` : ""}
          </span>
        </div>
      </CardContent>
    </Card>
  );
}
