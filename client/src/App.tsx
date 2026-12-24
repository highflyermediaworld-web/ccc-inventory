import { lazy, Suspense, useEffect } from "react";
import { Switch, Route, Router, useLocation } from "wouter";
import { useHashLocation } from "wouter/use-hash-location";
import { queryClient } from "./lib/queryClient";
import { QueryClientProvider } from "@tanstack/react-query";
import { Toaster } from "@/components/ui/toaster";
import { TooltipProvider } from "@/components/ui/tooltip";
import { ThemeProvider } from "@/components/ThemeProvider";
import { AuthProvider } from "@/lib/auth";
import Shop from "@/pages/Shop";
import { FaqPage, AboutPage } from "@/pages/Info";
import { PoliciesPage } from "@/pages/Policies";
import { CheckoutSuccessPage } from "@/pages/CheckoutSuccess";
import { ShopClosedPage } from "@/pages/ShopClosed";
import { useShopStatus, lastKnownClosed } from "@/lib/shopStatus";

// Admin, login and signup are split into their own chunks so the public
// storefront only downloads what it needs.
const AdminShell = lazy(() => import("./AdminApp"));
const Login = lazy(() => import("@/pages/Login"));
const Signup = lazy(() => import("@/pages/Signup"));

function RouteFallback() {
  return (
    <div className="flex min-h-[60vh] items-center justify-center text-sm text-muted-foreground" aria-busy="true">
      Loading…
    </div>
  );
}
import NotFound from "@/pages/not-found";

// Redirects legacy /#/shop to the new home page at /#/.
function ShopRedirect() {
  const [, setLocation] = useLocation();
  useEffect(() => {
    setLocation("/");
  }, [setLocation]);
  return null;
}


// The storefront home, or the "back soon" page while the shop is closed for
// an inventory update. Signed-in staff still get the shop, with a notice.
function ShopGate() {
  const { data: status, isLoading } = useShopStatus();
  // Only hold the page back when this browser last saw the shop closed, so
  // normal visits render immediately.
  if (isLoading && lastKnownClosed()) return <RouteFallback />;
  if (status?.closed && !status.staff) {
    return <ShopClosedPage message={status.message} reopenAt={status.reopenAt} />;
  }
  return (
    <>
      {status?.closed && status.staff && (
        <div className="bg-[#f5a524] text-[#111114] text-sm font-semibold px-4 py-2 text-center" role="status" data-testid="strip-shop-closed-staff">
          The shop is closed to customers. You can see it because you're signed in; checkout is off.{" "}
          <a href="#/admin/shop-settings" className="underline whitespace-nowrap">Reopen in Shop settings</a>
        </div>
      )}
      <Shop />
    </>
  );
}

// Staff preview of the closed page without closing the shop.
function ClosedPreview() {
  const { data: status } = useShopStatus();
  const params = new URLSearchParams(window.location.hash.split("?")[1] ?? "");
  const reopen = Number(params.get("reopen"));
  return (
    <ShopClosedPage
      preview
      message={params.get("message") ?? status?.message}
      reopenAt={Number.isFinite(reopen) && reopen > 0 ? reopen : status?.reopenAt}
    />
  );
}

function AppRouter() {
  const [location] = useLocation();

  // Auth pages render standalone (no sidebar)
  if (location.startsWith("/login")) return <Login />;
  if (location.startsWith("/signup")) return <Signup />;

  // Admin section — sidebar + protected
  if (location.startsWith("/admin")) return <AdminShell />;

  // Closed-page preview carries its text in the hash query, so match by prefix.
  if (location.startsWith("/closed-preview")) return <ClosedPreview />;

  // /shop → / (legacy)
  if (location.startsWith("/shop")) return <ShopRedirect />;

  // Home / catch-all: customer storefront
  return (
    <Switch>
      <Route path="/" component={ShopGate} />
      <Route path="/faq" component={FaqPage} />
      <Route path="/about" component={AboutPage} />
      <Route path="/policies" component={PoliciesPage} />
      <Route path="/policies/:slug" component={PoliciesPage} />
      <Route path="/checkout/success" component={CheckoutSuccessPage} />
      <Route component={NotFound} />
    </Switch>
  );
}

function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <ThemeProvider>
        <AuthProvider>
          <TooltipProvider>
            <Toaster />
            <Router hook={useHashLocation}>
              <Suspense fallback={<RouteFallback />}>
                <AppRouter />
              </Suspense>
            </Router>
          </TooltipProvider>
        </AuthProvider>
      </ThemeProvider>
    </QueryClientProvider>
  );
}

export default App;
