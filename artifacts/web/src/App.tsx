import { type ComponentType, type ReactNode, lazy, Suspense } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ErrorBoundary } from '@/components/error-boundary';
import { TooltipProvider } from '@/components/ui/tooltip';
import { Route, Switch, Redirect, useLocation, Router as WouterRouter } from 'wouter';

import { ThemeProvider } from '@/context/ThemeContext';
import { AuthProvider } from '@/features/auth';
import { useCrossTabBoardSync } from '@/features/boards/api';
import { ProtectedRoute } from '@/features/auth';
// Direct path, not the demo index: the index re-exports the lazily loaded DemoPage.
import { DemoEnterRedirect, guestAskPaused, guestComingSoon } from '@/features/demo/components/GuestChrome';
import { AppLayout } from '@/components/layout/AppLayout';
import { Toaster } from '@/components/ui/sonner';

// A deployment can leave an already-open tab with an old entry manifest while
// the CDN has already moved to the new hashed route chunks. In that case a
// normal React.lazy import rejects with "Failed to fetch dynamically imported
// module". Refresh once with a cache-busting query so the browser gets the
// matching index and chunk manifest. The query guard prevents an infinite loop
// if the asset is genuinely unavailable.
function lazyWithChunkRecovery<T extends ComponentType<any>>(
  importer: () => Promise<{ default: T }>,
) {
  return lazy(async () => {
    try {
      const module = await importer();
      const url = new URL(window.location.href);

      // Keep the address bar and copied links clean after a successful
      // recovery. The query was only needed to fetch a fresh document once.
      if (url.searchParams.get('chunk-recovery') === '1') {
        url.searchParams.delete('chunk-recovery');
        url.searchParams.delete('chunk-recovery-ts');
        window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);
      }

      return module;
    } catch (error) {
      const url = new URL(window.location.href);
      const recoveryAttempted = url.searchParams.get('chunk-recovery') === '1';

      if (!recoveryAttempted) {
        url.searchParams.set('chunk-recovery', '1');
        url.searchParams.set('chunk-recovery-ts', String(Date.now()));
        window.location.replace(url.toString());
        // The navigation above should unload this document. Keep the rejected
        // import pending in case a host prevents navigation for any reason.
        return await new Promise<never>(() => {});
      }

      throw error;
    }
  });
}

// ── Eagerly loaded ────────────────────────────────────────────────────────────
// Login is on the critical path before auth resolves — load it up-front so
// unauthenticated users see the form immediately, with no lazy-chunk wait.
import Login from '@/features/auth/pages/Login';
// NotFound is tiny and used as a catch-all fallback; keep it eager.
import NotFound from '@/pages/not-found';

// ── Route-level lazy loading ──────────────────────────────────────────────────
// Every page is an independent route — none is needed before the initial render.
// Vite emits a separate chunk per lazy() call, shrinking the entry bundle from
// 11.3 MB to well under 1 MB. Each chunk is fetched only when the user
// navigates to that route; subsequent visits use the browser cache.
const SalesBoard  = lazyWithChunkRecovery(() => import('@/features/analytics/pages/SalesBoard'));
const Ask           = lazyWithChunkRecovery(() => import('@/features/ask/pages/Ask'));
const DemoPage      = lazyWithChunkRecovery(() => import('@/features/demo/pages/DemoPage'));
const Digest        = lazyWithChunkRecovery(() => import('@/features/digest/pages/Digest'));
const YourPulses    = lazyWithChunkRecovery(() => import('@/features/digest/pages/YourPulses'));
const Pulse         = lazyWithChunkRecovery(() => import('@/features/pulse/pages/Pulse'));
const PulseCreateStep = lazyWithChunkRecovery(() => import('@/features/pulse/pages/PulseCreateStep'));
const Channels      = lazyWithChunkRecovery(() => import('@/features/whatsapp/pages/Channels'));
const Targets       = lazyWithChunkRecovery(() => import('@/features/analytics/pages/Targets'));
const Board         = lazyWithChunkRecovery(() => import('@/features/boards/pages/Board'));
const ActionsAcrossBoards = lazyWithChunkRecovery(() => import('@/features/actions/pages/ActionsAcrossBoards'));
const NewBoard      = lazyWithChunkRecovery(() => import('@/features/boards/pages/NewBoard'));
const Metrics       = lazyWithChunkRecovery(() => import('@/features/boards/pages/Metrics'));
const Config        = lazyWithChunkRecovery(() => import('@/features/config/pages/Config'));
const DeliveryLog   = lazyWithChunkRecovery(() => import('@/features/config/pages/DeliveryLog'));
// A visitor-demo guest sees "coming soon" for the WhatsApp screens (the API refuses them too).
const GuestChannels    = guestComingSoon(Channels, 'WhatsApp channels');
const GuestDeliveryLog = guestComingSoon(DeliveryLog, 'WhatsApp delivery log');
// A guest whose live questions are off (DEMO_ASK=off) gets the saved sample answers instead of Ask.
const GuestAsk         = guestAskPaused(Ask);

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: false,
      refetchOnWindowFocus: false,
      // Conservative staleness / GC windows to avoid remount and reconnect
      // bursts when many tiles mount at once or the user tabs away briefly.
      //
      // staleTime: queries are considered fresh for 60 s after they resolve,
      // so a tile that remounts within that window reuses its cached data
      // instead of firing a new network request. Explicit invalidations
      // (e.g. after mutations) still work as normal.
      //
      // gcTime (formerly cacheTime): inactive cache entries live for 5 min
      // before being garbage-collected, which covers a normal tab-away /
      // tab-back cycle without growing the cache indefinitely.
      staleTime: 60_000,   // 60 s
      gcTime: 5 * 60_000,  // 5 min
    },
    // Mutations must settle on the installed TanStack Query version. User
    // actions expose their own Retry controls where replay is safe instead of
    // relying on the broken truthy mutation-retry path.
    mutations: {
      retry: false,
    },
  },
});

// Versioned dashboard reads can briefly race a cold cache fill or a Data Service
// reconnect. Keep the skeleton visible for two short retries instead of showing
// a tile-level error that disappears as soon as the shared snapshot publishes.
// This is deliberately limited to v3 keys: mutations and other product areas
// retain their existing fail-fast behavior.
//
// Board v3 payloads are immutable, server-versioned snapshots. Keep them in the
// browser for a normal demo session instead of revalidating every time someone
// navigates away and back. Startup warming prepares the shared server cache;
// "Refresh now" explicitly invalidates this prefix when fresh data is requested.
//
// One merged call: TanStack Query v5 REPLACES (does not merge) the defaults
// object on a repeat setQueryDefaults() call for the same key, so a second
// call here would silently discard the retry config set by an earlier one.
queryClient.setQueryDefaults(["v3"], {
  retry: (failureCount, error) =>
    !/^(401|403|404)\b/.test(error instanceof Error ? error.message : String(error)) &&
    failureCount < 2,
  retryDelay: (attempt) => 1_000 * (attempt + 1), // 1s, then 2s
  staleTime: 30 * 60_000,
  gcTime: 60 * 60_000,
  // Keep immutable last-good snapshots visible, but revalidate when a sleeping
  // tab returns or connectivity resumes. Failed background reads never clear
  // React Query's cached dashboard data.
  // Normal remounts keep the immutable snapshot cache; a genuinely stale
  // return, browser focus, or network reconnect starts background recovery.
  refetchOnMount: true,
  refetchOnReconnect: true,
  refetchOnWindowFocus: true,
});

// Suspense fallback: a blank screen is fine here — the auth check already
// showed a "Loading…" state, so by the time a protected route mounts the
// user is authenticated and the chunk fetch is fast (< 100 ms on a CDN).
// Using null rather than a spinner avoids a flash-of-spinner for fast loads.
const PageLoader = (
  <div className="min-h-screen flex items-center justify-center bg-background">
    <div className="text-sm text-muted-foreground">Loading…</div>
  </div>
);

function Router() {
  return (
    <Switch>
      {/* Public route — eagerly loaded so it appears instantly */}
      <Route path="/login" component={Login} />
      {/* The public demo (sample workspace "GG Gifts"): no sign-in, read-only fixtures.
          Above the protected catch-all so a visitor is never sent to /login. */}
      {/* "Explore the full demo app": hands over to the API's guest entry (a server redirect in
          production; this route covers the dev server and client-side links). Before /demo/:tab. */}
      <Route path="/demo/enter" component={DemoEnterRedirect} />
      <Route path="/demo/:tab?">
        <Suspense fallback={PageLoader}><DemoPage /></Suspense>
      </Route>

      {/* All other routes are protected */}
      <Route>
        <ProtectedRoute>
          <AppLayout>
            <RoutedErrorBoundary>
              <Suspense fallback={PageLoader}>
                <Switch>
                  {/* Root goes straight to Ask Munim */}
                  <Route path="/"><Redirect to="/ask" /></Route>
                  {/* Board routes */}
                  {/* "/boards" on its own (a trimmed URL, an old link) has no page:
                      land on the cross-board view instead of a 404. */}
                  <Route path="/boards"><Redirect to="/boards/actions" /></Route>
                  <Route path="/boards/new" component={NewBoard} />
                  {/* Must precede /boards/:id — Switch takes the first match,
                      and "actions" would otherwise be read as a board slug. */}
                  <Route path="/boards/actions" component={ActionsAcrossBoards} />
                  <Route path="/boards/:id" component={Board} />
                  {/* Fixed nav routes */}
                  <Route path="/ask" component={GuestAsk} />
                  <Route path="/digest" component={Digest} />
                  <Route path="/digest/pulses" component={YourPulses} />
                  <Route path="/config" component={Config} />
                  <Route path="/config/delivery-log" component={GuestDeliveryLog} />
                  <Route path="/metrics" component={Metrics} />
                  <Route path="/targets" component={Targets} />
                  <Route path="/pulse/new" component={PulseCreateStep} />
                  <Route path="/pulse" component={Pulse} />
                  {/* Legacy Pulse URLs — redirected to the unified surface */}
                  <Route path="/pulse-preview"><Redirect to="/pulse" /></Route>
                  <Route path="/pulse-config"><Redirect to="/pulse" /></Route>
                  <Route path="/channels" component={GuestChannels} />
                  {/* v2 merges WhatsApp Setup into Channels and drops the
                      Subscriptions screen — pulses own "who receives what".
                      Both kept as redirects so existing links still land. */}
                  <Route path="/whatsapp-setup"><Redirect to="/channels" /></Route>
                  <Route path="/subscriptions"><Redirect to="/channels" /></Route>
                  {/* SalesBoard is kept in the router for direct /network access */}
                  <Route path="/network" component={SalesBoard} />
                  <Route component={NotFound} />
                </Switch>
              </Suspense>
            </RoutedErrorBoundary>
          </AppLayout>
        </ProtectedRoute>
      </Route>
    </Switch>
  );
}

function RoutedErrorBoundary({ children }: { children: ReactNode }) {
  const [location] = useLocation();
  return <ErrorBoundary resetKey={location}>{children}</ErrorBoundary>;
}

/** Same account, several tabs: a board write in one tab refetches it in the
 *  others, so nobody edits from a stale revision. */
function CrossTabBoardSync() {
  useCrossTabBoardSync();
  return null;
}

function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <ThemeProvider>
        <TooltipProvider>
          <WouterRouter base={import.meta.env.BASE_URL.replace(/\/$/, '')}>
            <AuthProvider>
              <CrossTabBoardSync />
              <Router />
              <Toaster />
            </AuthProvider>
          </WouterRouter>
        </TooltipProvider>
      </ThemeProvider>
    </QueryClientProvider>
  );
}

export default App;
