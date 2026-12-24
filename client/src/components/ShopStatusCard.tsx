import { useEffect, useState } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { DoorClosed, DoorOpen, Eye, Save } from "lucide-react";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { useToast } from "@/hooks/use-toast";
import { formatReopen } from "@/lib/shopStatus";

export type AdminShopStatus = {
  closed: boolean;
  message: string;
  reopenAt: number | null;
  closedAt: number | null;
  closedBy: string | null;
  cancelledCheckouts?: number;
};

export const ADMIN_SHOP_STATUS_KEY = ["/api/admin/shop/status"] as const;

function cleanErr(err: any) {
  const m = String(err?.message ?? err ?? "");
  return m.replace(/^\d{3}:\s*/, "").replace(/^\{.*"message":"([^"]+)".*\}$/, "$1");
}

/** epoch ms → value for <input type="datetime-local"> in local time */
function toLocalInput(ms: number | null): string {
  if (!ms) return "";
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
function fromLocalInput(v: string): number | null {
  if (!v) return null;
  const ms = new Date(v).getTime();
  return Number.isFinite(ms) ? ms : null;
}

export function useAdminShopStatus() {
  return useQuery<AdminShopStatus>({
    queryKey: ADMIN_SHOP_STATUS_KEY,
    queryFn: async () => (await apiRequest("GET", "/api/admin/shop/status")).json(),
    refetchInterval: 60_000,
  });
}

export function ShopStatusCard() {
  const { toast } = useToast();
  const q = useAdminShopStatus();
  const st = q.data;

  const [message, setMessage] = useState("");
  const [reopen, setReopen] = useState("");
  const [dirty, setDirty] = useState(false);
  const [confirmClose, setConfirmClose] = useState(false);

  useEffect(() => {
    if (!st || dirty) return;
    setMessage(st.message ?? "");
    setReopen(toLocalInput(st.reopenAt));
  }, [st, dirty]);

  const reopenMs = fromLocalInput(reopen);
  const reopenInPast = reopenMs != null && reopenMs <= Date.now();

  const update = useMutation({
    mutationFn: async (patch: { closed?: boolean; message?: string; reopenAt?: number | null }) =>
      (await apiRequest("PUT", "/api/admin/shop/status", patch)).json() as Promise<AdminShopStatus>,
    onSuccess: (next, patch) => {
      setDirty(false);
      queryClient.setQueryData(ADMIN_SHOP_STATUS_KEY, next);
      queryClient.invalidateQueries({ queryKey: ["/api/shop/status"] });
      if (patch.closed === true) {
        const n = next.cancelledCheckouts ?? 0;
        toast({
          title: "Shop closed",
          description: `Customers now see the back-soon page.${n ? ` ${n} checkout${n === 1 ? "" : "s"} in progress ${n === 1 ? "was" : "were"} cancelled.` : ""}${next.reopenAt ? ` Reopens ${formatReopen(next.reopenAt)}.` : ""}`,
        });
      } else if (patch.closed === false) {
        toast({ title: "Shop is open", description: "Customers can browse and check out again." });
      } else {
        toast({ title: "Saved" });
      }
    },
    onError: (err) => toast({ title: "Couldn't update the shop", description: cleanErr(err), variant: "destructive" }),
  });

  const closed = !!st?.closed;
  const previewHref = `#/closed-preview?message=${encodeURIComponent(message)}${reopenMs && !reopenInPast ? `&reopen=${reopenMs}` : ""}`;

  return (
    <Card className={closed ? "border-destructive" : undefined} data-testid="card-shop-status">
      <CardHeader className="pb-3 flex flex-row items-center justify-between gap-3 space-y-0">
        <CardTitle className="text-lg flex items-center gap-2">
          {closed ? <DoorClosed className="size-5 text-destructive" /> : <DoorOpen className="size-5 text-gold" />}
          Shop status
        </CardTitle>
        <span
          className={
            "text-[11px] font-bold uppercase tracking-wider px-2.5 py-1 " +
            (closed ? "bg-destructive text-destructive-foreground" : "bg-emerald-600 text-white")
          }
          data-testid="text-shop-state"
        >
          {q.isLoading ? "…" : closed ? "Closed" : "Open"}
        </span>
      </CardHeader>
      <CardContent className="space-y-4">
        <p className="text-sm text-muted-foreground max-w-3xl">
          {closed
            ? <>The shop is closed{st?.closedBy ? <> by <b className="text-foreground">{st.closedBy}</b></> : null}{st?.closedAt ? <> since <b className="text-foreground">{formatReopen(st.closedAt)}</b></> : null}. Customers see the back-soon page and can't check out. Inventory, the register and imports all still work.</>
            : <>Close the shop while you redo inventory after a show. Customers get a back-soon page and nothing can sell online. Inventory, the register and imports keep working, and you can still see the shop while signed in.</>}
        </p>

        <div className="grid gap-4 md:grid-cols-[1fr_260px]">
          <div className="space-y-1">
            <Label htmlFor="shop-closed-message" className="text-xs text-muted-foreground">Message customers see</Label>
            <Textarea
              id="shop-closed-message"
              rows={3}
              maxLength={400}
              value={message}
              onChange={(e) => { setMessage(e.target.value); setDirty(true); }}
              placeholder="We're updating inventory after a show. The shop will be back shortly."
              data-testid="input-shop-closed-message"
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor="shop-reopen-at" className="text-xs text-muted-foreground">Reopen automatically (optional)</Label>
            <Input
              id="shop-reopen-at"
              type="datetime-local"
              value={reopen}
              onChange={(e) => { setReopen(e.target.value); setDirty(true); }}
              className="dark:[color-scheme:dark]"
              data-testid="input-shop-reopen-at"
            />
            <p className={"text-xs " + (reopenInPast ? "text-destructive" : "text-muted-foreground")}>
              {reopenInPast ? "That time has already passed." : "Leave blank to reopen by hand."}
            </p>
          </div>
        </div>

        <div className="flex flex-wrap gap-2">
          {closed ? (
            <Button onClick={() => update.mutate({ closed: false })} disabled={update.isPending} data-testid="button-reopen-shop">
              <DoorOpen className="size-4 mr-2" /> Reopen the shop
            </Button>
          ) : (
            <Button variant="destructive" onClick={() => setConfirmClose(true)} disabled={update.isPending || q.isLoading || reopenInPast} data-testid="button-close-shop">
              <DoorClosed className="size-4 mr-2" /> Close the shop
            </Button>
          )}
          <Button
            variant="outline"
            onClick={() => update.mutate({ message, reopenAt: reopenMs })}
            disabled={update.isPending || !dirty || reopenInPast}
            data-testid="button-save-shop-status"
          >
            <Save className="size-4 mr-2" /> {closed ? "Save changes" : "Save message"}
          </Button>
          <a href={previewHref} target="_blank" rel="noopener noreferrer">
            <Button variant="ghost" type="button" data-testid="button-preview-closed"><Eye className="size-4 mr-2" /> Preview the closed page</Button>
          </a>
        </div>
      </CardContent>

      <AlertDialog open={confirmClose} onOpenChange={setConfirmClose}>
        <AlertDialogContent data-testid="dialog-close-shop">
          <AlertDialogHeader>
            <AlertDialogTitle>Close the shop now?</AlertDialogTitle>
            <AlertDialogDescription>
              Customers will see the back-soon page right away, and any checkout still in progress is cancelled.
              {reopenMs ? ` It reopens on its own ${formatReopen(reopenMs)}.` : " It stays closed until you reopen it here."}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel data-testid="button-close-shop-cancel">Keep it open</AlertDialogCancel>
            <AlertDialogAction
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
              onClick={() => update.mutate({ closed: true, message, reopenAt: reopenMs })}
              data-testid="button-close-shop-confirm"
            >
              Close the shop
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Card>
  );
}
