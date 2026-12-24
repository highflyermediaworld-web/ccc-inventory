import { useEffect, useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { SiTiktok, SiInstagram } from "react-icons/si";
import { CalendarClock, MapPin } from "lucide-react";
import { API_BASE } from "@/lib/queryClient";
import { BRAND_HANDLE, TIKTOK_URL, INSTAGRAM_URL } from "@/components/SocialLinks";
import { splitShows, showDateParts, type CardShow } from "@/data/shows";
import { formatReopen } from "@/lib/shopStatus";
import "@/shop.css";

const FALLBACK_MESSAGE = "We're updating inventory after a show. The shop will be back shortly.";

/** What customers see while the shop is closed for an inventory update. */
export function ShopClosedPage({ message, reopenAt, preview = false }: { message?: string | null; reopenAt?: number | null; preview?: boolean }) {
  useEffect(() => {
    const prev = document.title;
    document.title = "Back soon · Chris Collects Co";
    return () => { document.title = prev; };
  }, []);

  const { data: remoteShows } = useQuery<CardShow[] | null>({
    queryKey: ["/api/shop/shows", "shop"],
    queryFn: async () => {
      try {
        const res = await fetch(`${API_BASE}/api/shop/shows`, { credentials: "omit" });
        if (!res.ok) return null;
        const j = await res.json();
        return Array.isArray(j?.shows) ? (j.shows as CardShow[]) : null;
      } catch {
        return null;
      }
    },
    staleTime: 5 * 60_000,
  });
  const nextShows = useMemo(() => splitShows(undefined, remoteShows ?? undefined).upcoming.slice(0, 2), [remoteShows]);

  return (
    <div className="pc min-h-screen flex flex-col" data-testid="page-shop-closed">
      {preview && (
        <div className="bg-[#f5a524] text-[#111114] text-sm font-semibold px-4 py-2 text-center" data-testid="strip-closed-preview">
          Preview only. Customers see this page when the shop is closed. <a href="#/admin/shop-settings" className="underline">Back to Shop settings</a>
        </div>
      )}
      <div className="pc-dark flex-1 flex flex-col">
        <header className="border-b border-white/10">
          <div className="pc-container h-[72px] flex items-center justify-between gap-3">
            <div className="flex items-center gap-3">
              <img src="/logo-96.png" alt="" width={44} height={44} className="h-11 w-11 rounded-lg object-cover ring-1 ring-white/15" />
              <span className="pc-wordmark">Chris Collects<small>Co</small></span>
            </div>
            <div className="flex items-center gap-1">
              <a href={TIKTOK_URL} target="_blank" rel="noopener noreferrer" aria-label={`${BRAND_HANDLE} on TikTok`} className="pc-icon-btn"><SiTiktok className="h-4 w-4" /></a>
              <a href={INSTAGRAM_URL} target="_blank" rel="noopener noreferrer" aria-label={`${BRAND_HANDLE} on Instagram`} className="pc-icon-btn"><SiInstagram className="h-4 w-4" /></a>
            </div>
          </div>
        </header>

        <main className="flex-1 flex items-center">
          <div className="pc-container w-full py-14 md:py-20">
            <div className="max-w-2xl">
              <span className="pc-kicker">Shop closed for now</span>
              <h1 className="pc-info-title mt-2">Restocking the <em>vault.</em></h1>
              <p className="pc-info-intro mt-4" data-testid="text-closed-message">{message?.trim() || FALLBACK_MESSAGE}</p>

              {reopenAt ? (
                <div className="mt-6 inline-flex items-center gap-2.5 border border-white/20 bg-white/5 px-4 py-3 text-[15px] text-white" data-testid="text-closed-reopen">
                  <CalendarClock className="h-4 w-4 text-[#f5a524] shrink-0" />
                  <span>Back <b className="font-semibold">{formatReopen(reopenAt)}</b></span>
                </div>
              ) : null}

              <div className="mt-8 flex flex-wrap gap-3">
                <a href={INSTAGRAM_URL} target="_blank" rel="noopener noreferrer" className="pc-btn pc-btn-red" data-testid="closed-link-instagram">
                  <SiInstagram className="h-4 w-4" /> Follow {BRAND_HANDLE}
                </a>
                <a href={TIKTOK_URL} target="_blank" rel="noopener noreferrer" className="pc-btn pc-btn-ghost-dark" data-testid="closed-link-tiktok">
                  <SiTiktok className="h-4 w-4" /> Watch on TikTok
                </a>
              </div>

              {nextShows.length > 0 && (
                <div className="mt-12" data-testid="closed-shows">
                  <div className="text-[11px] uppercase tracking-[0.18em] font-semibold text-[#f5a524]">Catch us in person</div>
                  <ul className="mt-3 divide-y divide-white/10 border-y border-white/10">
                    {nextShows.map((s) => {
                      const d = showDateParts(s);
                      return (
                        <li key={`${s.name}-${s.start}`} className="py-3 flex items-start gap-4">
                          <span className="w-24 shrink-0 text-sm font-semibold text-white tabular-nums">{d.label}</span>
                          <span className="min-w-0">
                            <span className="block text-[15px] font-semibold text-white">{s.name}</span>
                            <span className="mt-0.5 flex items-center gap-1.5 text-sm text-white/70">
                              <MapPin className="h-3.5 w-3.5 shrink-0" /> {[s.venue, s.city].filter(Boolean).join(", ")}
                            </span>
                          </span>
                        </li>
                      );
                    })}
                  </ul>
                </div>
              )}
            </div>
          </div>
        </main>

        <footer className="border-t border-white/10">
          <div className="pc-container py-5 flex flex-wrap items-center justify-between gap-x-6 gap-y-2 text-sm text-white/70">
            <nav className="flex flex-wrap gap-x-5 gap-y-1" aria-label="Site">
              <a href="#/about" className="hover:text-white">About</a>
              <a href="#/faq" className="hover:text-white">FAQ</a>
              <a href="#/policies" className="hover:text-white">Policies</a>
              <a href="#/policies/contact" className="hover:text-white">Contact</a>
            </nav>
            <a href="#/login" className="hover:text-white" data-testid="closed-link-staff">Staff sign in</a>
          </div>
        </footer>
      </div>
    </div>
  );
}

export default ShopClosedPage;
