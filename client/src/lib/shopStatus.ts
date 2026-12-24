import { useQuery } from "@tanstack/react-query";
import { API_BASE } from "./queryClient";

export type PublicShopStatus = {
  closed: boolean;
  message: string | null;
  reopenAt: number | null;
  /** True when the visitor is signed in to the back office (closed shop only). */
  staff: boolean;
};

const HINT_KEY = "ccc:shop-closed";
export const SHOP_STATUS_KEY = ["/api/shop/status"] as const;

/** Was the shop closed the last time this browser looked? Avoids flashing the
 *  storefront before the closed page on repeat visits. */
export function lastKnownClosed(): boolean {
  try { return localStorage.getItem(HINT_KEY) === "1"; } catch { return false; }
}

export function useShopStatus() {
  return useQuery<PublicShopStatus>({
    queryKey: SHOP_STATUS_KEY,
    queryFn: async () => {
      const res = await fetch(`${API_BASE}/api/shop/status`, { credentials: "include", cache: "no-store" });
      if (!res.ok) throw new Error(String(res.status));
      const st = (await res.json()) as PublicShopStatus;
      try { st.closed ? localStorage.setItem(HINT_KEY, "1") : localStorage.removeItem(HINT_KEY); } catch {}
      return st;
    },
    // Open tabs notice a close / reopen within a minute, and right away on return.
    refetchInterval: 60_000,
    refetchOnWindowFocus: true,
    staleTime: 20_000,
    retry: 1,
  });
}

/** "Sat, Dec 26 at 9:00 AM" in the visitor's own time zone. */
export function formatReopen(ms: number): string {
  const d = new Date(ms);
  const day = d.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" });
  const time = d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  return `${day} at ${time}`;
}
