/*
 * Providers and routes. The API answers 401 when the session ended: every page except /login and /setup is
 * behind RequireAuth, which also sends a fresh server (no user yet) to /setup.
 *
 * The same UI is served by the local console on the server's own computer (GET /setup/status says `console: "local"`). There
 * it has only login, setup and Admin → Tailscale (at /), and no live socket: the console serves nothing else.
 */
import { MantineProvider } from "@mantine/core";
import { ModalsProvider } from "@mantine/modals";
import { Notifications } from "@mantine/notifications";
import { MutationCache, QueryCache, QueryClient, QueryClientProvider, useQueryClient } from "@tanstack/react-query";
import { lazy, Suspense, useEffect, useState, type ReactNode } from "react";
import { BrowserRouter, Navigate, Route, Routes, useLocation, useNavigate } from "react-router";
import { ApiError, setUnauthorizedHandler } from "./api/client";
import { notifyError } from "./api/errors";
import { qk, useMe, useSetupStatus } from "./api/hooks";
import { LiveProvider } from "./api/live";
import { atLeast } from "./auth/roles";
import { AppLayout } from "./components/AppLayout";
import { Empty, ErrorAlert, Loading } from "./components/common";
import { LoginPage } from "./pages/LoginPage";
import { SetupPage } from "./pages/SetupPage";
import { DashboardPage } from "./pages/DashboardPage";
import { DevicesPage } from "./pages/devices/DevicesPage";
import { DevicePage } from "./pages/devices/DevicePage";
import { NodesPage } from "./pages/nodes/NodesPage";
import { NodePage } from "./pages/nodes/NodePage";
import { theme } from "./theme";

// Loaded when opened: the map (@xyflow/react) and the admin pages (qrcode...).
const TopologyPage = lazy(() => import("./pages/TopologyPage"));
const MapPage = lazy(() => import("./pages/map/MapPage"));
const UsersPage = lazy(() => import("./pages/admin/UsersPage").then((m) => ({ default: m.UsersPage })));
const EnrollmentPage = lazy(() => import("./pages/admin/EnrollmentPage").then((m) => ({ default: m.EnrollmentPage })));
const SitesPage = lazy(() => import("./pages/admin/SitesPage").then((m) => ({ default: m.SitesPage })));
const AuditPage = lazy(() => import("./pages/admin/AuditPage").then((m) => ({ default: m.AuditPage })));
const SettingsPage = lazy(() => import("./pages/admin/SettingsPage").then((m) => ({ default: m.SettingsPage })));
const TailscalePage = lazy(() => import("./pages/admin/TailscalePage").then((m) => ({ default: m.TailscalePage })));
// Jobs (network changes, templates in waves, rollouts): loaded when opened.
const JobsPage = lazy(() => import("./pages/jobs/JobsPage").then((m) => ({ default: m.JobsPage })));
const JobPage = lazy(() => import("./pages/jobs/JobPage").then((m) => ({ default: m.JobPage })));
const NetworkJobPage = lazy(() => import("./pages/jobs/NetworkJobPage").then((m) => ({ default: m.NetworkJobPage })));
const TemplatesPage = lazy(() => import("./pages/jobs/TemplatesPage").then((m) => ({ default: m.TemplatesPage })));
const TemplateJobPage = lazy(() => import("./pages/jobs/WaveJobPages").then((m) => ({ default: m.TemplateJobPage })));
const FirmwareJobPage = lazy(() => import("./pages/jobs/WaveJobPages").then((m) => ({ default: m.FirmwareJobPage })));
const RotateJobPage = lazy(() => import("./pages/jobs/WaveJobPages").then((m) => ({ default: m.RotateJobPage })));
// Firmware images on the server: loaded when opened.
const FirmwarePage = lazy(() => import("./pages/firmware/FirmwarePage").then((m) => ({ default: m.FirmwarePage })));
// The fleet-wide access policy: loaded when opened.
const PolicyPage = lazy(() => import("./pages/policy/PolicyPage").then((m) => ({ default: m.PolicyPage })));
// The address plan (also in Admin → Settings): loaded when opened.
const AddressPlanPage = lazy(() => import("./pages/addressing/AddressPlanPage").then((m) => ({ default: m.AddressPlanPage })));
// Global config (config sets, HaLow networks and meshes, bulk actions): loaded when opened.
const ConfigSetsPage = lazy(() => import("./pages/config/ConfigSetsPage").then((m) => ({ default: m.ConfigSetsPage })));
const ConfigSetPage = lazy(() => import("./pages/config/ConfigSetPage").then((m) => ({ default: m.ConfigSetPage })));
const HalowPage = lazy(() => import("./pages/config/HalowPage").then((m) => ({ default: m.HalowPage })));
const MeshPage = lazy(() => import("./pages/config/MeshPage").then((m) => ({ default: m.MeshPage })));
const BulkPage = lazy(() => import("./pages/config/BulkPage").then((m) => ({ default: m.BulkPage })));

/** A page loaded when opened, with the loading state while it comes. */
const later = (page: ReactNode) => <Suspense fallback={<Loading />}>{page}</Suspense>;

/** The app's path on the server: "/" (the management server), "/SegAP" for the demo on GitHub Pages. */
const ROUTER_BASENAME = import.meta.env.BASE_URL.replace(/\/+$/, "") || "/";

function noRetry(err: unknown): boolean {
  return err instanceof ApiError && [400, 401, 403, 404, 409, 423].includes(err.status);
}

/** The app's query cache (exported for tests, which clear it between renders). */
export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 10_000,
      retry: (count, err) => !noRetry(err) && count < 2,
      refetchOnWindowFocus: true,
    },
    mutations: { retry: false },
  },
  queryCache: new QueryCache({}),
  mutationCache: new MutationCache({
    onError: (error, _vars, _res, mutation) => {
      if (mutation.meta?.["silent"]) return;
      notifyError(error);
    },
  }),
});

/** On any 401: forget the user and go to /login (back here after signing in). */
function UnauthorizedRedirect() {
  const navigate = useNavigate();
  const location = useLocation();
  const qc = useQueryClient();
  useEffect(() => {
    setUnauthorizedHandler(() => {
      qc.setQueryData(qk.me, null);
      if (location.pathname !== "/login" && location.pathname !== "/setup") {
        const next = location.pathname + location.search;
        navigate(`/login?next=${encodeURIComponent(next)}`, { replace: true });
      }
    });
    return () => setUnauthorizedHandler(null);
  }, [navigate, location, qc]);
  return null;
}

function RequireAuth({ children }: { children: ReactNode }) {
  const me = useMe();
  const setup = useSetupStatus();
  const location = useLocation();
  if (me.isPending || (me.data === null && setup.isPending)) return <Loading label="Loading…" />;
  // the server away for a moment takes no open page with it (nor a dialog with a password shown once)
  if (me.isError && !me.data) return <ErrorAlert error={me.error} onRetry={() => void me.refetch()} />;
  if (!me.data) {
    if (setup.data?.needsSetup) return <Navigate to="/setup" replace />;
    const next = location.pathname + location.search;
    return <Navigate to={next === "/" ? "/login" : `/login?next=${encodeURIComponent(next)}`} replace />;
  }
  return <>{children}</>;
}

function AdminOnly({ children }: { children: ReactNode }) {
  const me = useMe();
  if (!atLeast(me.data, "admin")) {
    return <Empty title="Admins only">This page is for admins. Ask an admin if you need something changed here.</Empty>;
  }
  return <Suspense fallback={<Loading />}>{children}</Suspense>;
}

/** The live socket while signed in; never on the local console, which has none. */
function LiveWhenSignedIn({ local, children }: { local: boolean; children: ReactNode }) {
  const me = useMe();
  return <LiveProvider enabled={!!me.data && !local}>{children}</LiveProvider>;
}

function NotFound() {
  return <Empty title="Page not found">The address doesn't match any page. Use the menu to find your way.</Empty>;
}

/**
 * Whether this page is served by the local console, from GET /setup/status. Loading until the server answers; if
 * it fails, the tailnet app until an answer comes (a query without data goes back to pending when it is fetched
 * again, which must not take the app away). Once the server has said, the answer is kept for the page's life: a
 * sign-out clears the query cache.
 */
function useConsoleMode(): boolean | null {
  const setup = useSetupStatus();
  useMe(); // fetched alongside, not after
  const [known, setKnown] = useState<boolean | null>(null);
  const [failed, setFailed] = useState(false);
  const answered = setup.data ? setup.data.console === "local" : null;
  if (known === null && answered !== null) setKnown(answered);
  if (!failed && setup.isError) setFailed(true);
  if (known !== null) return known;
  if (answered !== null) return answered;
  return failed || setup.isError ? false : null;
}

function AppRoutes() {
  const local = useConsoleMode();
  if (local === null) return <Loading label="Loading…" />;
  return (
    <LiveWhenSignedIn local={local}>
      {/* Inside the router and the live context: modal contents may use links and hooks. */}
      <ModalsProvider labels={{ confirm: "OK", cancel: "Cancel" }}>{local ? <LocalConsoleRoutes /> : <TailnetRoutes />}</ModalsProvider>
    </LiveWhenSignedIn>
  );
}

/** The local console: Admin → Tailscale at /, and every other address leads there. */
function LocalConsoleRoutes() {
  return (
    <Routes>
      <Route path="/setup" element={<SetupPage local />} />
      <Route path="/login" element={<LoginPage local />} />
      <Route
        element={
          <RequireAuth>
            <AppLayout local />
          </RequireAuth>
        }
      >
        <Route index element={<AdminOnly><TailscalePage local /></AdminOnly>} />
      </Route>
      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
  );
}

function TailnetRoutes() {
  return (
    <Routes>
      <Route path="/setup" element={<SetupPage />} />
      <Route path="/login" element={<LoginPage />} />
      <Route
        element={
          <RequireAuth>
            <AppLayout />
          </RequireAuth>
        }
      >
        <Route index element={<DashboardPage />} />
        <Route path="devices" element={<DevicesPage />} />
        <Route path="devices/:id/:tab?" element={<DevicePage />} />
        <Route path="nodes" element={<NodesPage />} />
        <Route path="nodes/:id/:tab?" element={<NodePage />} />
        <Route path="jobs" element={later(<JobsPage />)} />
        <Route path="jobs/new/network" element={later(<NetworkJobPage />)} />
        <Route path="jobs/new/template" element={later(<TemplateJobPage />)} />
        <Route path="jobs/new/firmware" element={later(<FirmwareJobPage />)} />
        <Route path="jobs/new/rotate" element={later(<RotateJobPage />)} />
        <Route path="jobs/:id" element={later(<JobPage />)} />
        <Route path="templates" element={later(<TemplatesPage />)} />
        <Route path="firmware" element={later(<FirmwarePage />)} />
        <Route path="policy" element={later(<PolicyPage />)} />
        <Route path="address-plan" element={later(<AddressPlanPage />)} />
        <Route path="config" element={later(<ConfigSetsPage />)} />
        <Route path="config/sets/:id/:tab?" element={later(<ConfigSetPage />)} />
        <Route path="config/halow" element={later(<HalowPage />)} />
        <Route path="config/meshes/:id/:tab?" element={later(<MeshPage />)} />
        <Route path="config/bulk" element={later(<BulkPage />)} />
        <Route
          path="topology"
          element={
            <Suspense fallback={<Loading label="Loading the map…" />}>
              <TopologyPage />
            </Suspense>
          }
        />
        <Route
          path="map/:tab?"
          element={
            <Suspense fallback={<Loading label="Loading…" />}>
              <MapPage />
            </Suspense>
          }
        />
        <Route path="admin/users" element={<AdminOnly><UsersPage /></AdminOnly>} />
        <Route path="admin/enrollment" element={<AdminOnly><EnrollmentPage /></AdminOnly>} />
        <Route path="admin/sites" element={<AdminOnly><SitesPage /></AdminOnly>} />
        <Route path="admin/audit" element={<AdminOnly><AuditPage /></AdminOnly>} />
        <Route path="admin/settings" element={<AdminOnly><SettingsPage /></AdminOnly>} />
        <Route path="admin/tailscale" element={<AdminOnly><TailscalePage /></AdminOnly>} />
        <Route path="*" element={<NotFound />} />
      </Route>
    </Routes>
  );
}

export function App() {
  return (
    <MantineProvider theme={theme} defaultColorScheme="auto">
      <QueryClientProvider client={queryClient}>
        <Notifications position="top-right" limit={5} />
        <BrowserRouter basename={ROUTER_BASENAME}>
          <UnauthorizedRedirect />
          <AppRoutes />
        </BrowserRouter>
      </QueryClientProvider>
    </MantineProvider>
  );
}
