/*
 * The pages' frame: the menu at the side, on a phone the bar at the bottom, and what concerns every page. The addresses
 * are in the fragment (/#/networks), because segapd serves one page only. Each page is loaded when it is first opened.
 */
import "@mantine/core/styles.css";
import "@web/styles.css";
import "./page.css";

import { ActionIcon, Alert, AppShell, Button, Group, Modal, NavLink, Stack, Text, UnstyledButton, useComputedColorScheme, useMantineColorScheme } from "@mantine/core";
import { useDisclosure } from "@mantine/hooks";
import { ModalsProvider, modals } from "@mantine/modals";
import {
  IconAccessPoint,
  IconAdjustments,
  IconAlertTriangle,
  IconDevices,
  IconFileText,
  IconGauge,
  IconLogout,
  IconMenu2,
  IconMoon,
  IconNetwork,
  IconPin,
  IconPlugConnectedX,
  IconServer,
  IconSettings,
  IconSun,
  IconUsb,
  IconUsersGroup,
  IconWifi,
} from "@tabler/icons-react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { type ComponentType, type LazyExoticComponent, type ReactNode, Suspense, lazy, useEffect } from "react";
import { HashRouter, Link, Navigate, Route, Routes, useLocation } from "react-router";
import { Loading } from "@web/components/basics";
import { PiError, type Session, errorText, post } from "./api";
import { DraftProvider, useDraft } from "./draft";
import { plain } from "./lib/words";
import { LoginForm } from "./login/LoginForm";
import { PendingBar } from "./PendingBar";
import { Reloadable } from "./Reloadable";
import { SaveBar } from "./SaveBar";
import { SessionContext, useSession } from "./session";
import { usePlatform, useSilent, useStatus } from "./status";

interface Page {
  path: string;
  label: string;
  icon: ComponentType<{ size?: number }>;
  component: LazyExoticComponent<ComponentType>;
}

const StartPage = lazy(() => import("./pages/StartPage"));

/** The menu; a phone's bottom bar has the first four and "More". */
export const PAGES: Page[] = [
  { path: "/status", label: "Status", icon: IconGauge, component: lazy(() => import("./pages/StatusPage")) },
  { path: "/devices", label: "Devices", icon: IconDevices, component: lazy(() => import("./pages/DevicesPage")) },
  { path: "/networks", label: "Networks", icon: IconUsersGroup, component: lazy(() => import("./pages/NetworksPage")) },
  { path: "/usb", label: "USB", icon: IconUsb, component: lazy(() => import("./pages/UsbPage")) },
  { path: "/wifi", label: "Wi-Fi", icon: IconWifi, component: lazy(() => import("./pages/WifiPage")) },
  { path: "/profiles", label: "Profiles", icon: IconAdjustments, component: lazy(() => import("./pages/ProfilesPage")) },
  { path: "/fixed", label: "Fixed IPs", icon: IconPin, component: lazy(() => import("./pages/FixedIpsPage")) },
  { path: "/tailscale", label: "Tailscale", icon: IconNetwork, component: lazy(() => import("./pages/TailscalePage")) },
  { path: "/management", label: "Management", icon: IconServer, component: lazy(() => import("./pages/ManagementPage")) },
  { path: "/system", label: "System", icon: IconSettings, component: lazy(() => import("./pages/SystemPage")) },
  { path: "/logs", label: "Logs", icon: IconFileText, component: lazy(() => import("./pages/LogsPage")) },
];

function SchemeButton() {
  const { setColorScheme } = useMantineColorScheme();
  const dark = useComputedColorScheme("light") === "dark";
  return (
    <ActionIcon variant="default" onClick={() => setColorScheme(dark ? "light" : "dark")} aria-label={dark ? "Light colours" : "Dark colours"}>
      {dark ? <IconSun size={18} /> : <IconMoon size={18} />}
    </ActionIcon>
  );
}

function BarItem({ label, icon: Icon, active }: { label: string; icon: Page["icon"]; active?: boolean }) {
  return (
    <Stack gap={2} align="center" c={active ? "var(--mantine-primary-color-light-color)" : "dimmed"} py={6}>
      <Icon size={20} />
      <Text size="xs" fw={active ? 600 : undefined}>
        {label}
      </Text>
    </Stack>
  );
}

/** What every page has to say first: no answer, no country, a start or a change that went wrong. */
function Notices() {
  const { pathname } = useLocation();
  const silent = useSilent();
  const { data: status, error: refusal } = useStatus();
  const platform = usePlatform().data;
  const first = platform?.platform.country === "" && pathname !== "/start";
  // while a change waits, its own bar names the error
  const error = status && !status.pending ? status.error : undefined;
  return (
    <>
      {silent && (
        <Alert color="orange" variant="light" icon={<IconPlugConnectedX size={18} />} role="status">
          The Pi does not answer at the moment. What you see is what it said last.
        </Alert>
      )}
      {status && refusal && !silent && !(refusal instanceof PiError && refusal.status === 401) && (
        <Alert color="orange" variant="light" icon={<IconAlertTriangle size={18} />} role="status">
          What you see may be old. The Pi says: {plain(refusal.message)}
        </Alert>
      )}
      {first && (
        <Alert color="blue" icon={<IconWifi size={18} />} title="SegAP is not set up yet">
          <Stack gap="sm" align="flex-start">
            <Text size="sm">Choose the country and the Wi-Fi first. Without them the Wi-Fi can't start.</Text>
            <Button component={Link} to="/start">
              Set it up
            </Button>
          </Stack>
        </Alert>
      )}
      {error && (
        <Alert color={status?.state === "running" ? "orange" : "red"} variant="light" icon={<IconAlertTriangle size={18} />} title={status?.state === "running" ? "The last change was undone" : "SegAP is not running"} role="alert">
          <Text size="sm">{plain(error.replace(/^The last change was undone: /, ""))}</Text>
        </Alert>
      )}
    </>
  );
}

/** Where the page begins: with the first steps as long as there is no country, else with the status. */
function Home() {
  const platform = usePlatform();
  if (platform.isPending) return <Loading />;
  return <Navigate to={platform.data?.platform.country === "" ? "/start" : "/status"} replace />;
}

function Frame() {
  const [menu, { toggle, close }] = useDisclosure(false);
  const { pathname } = useLocation();
  const { session, logout } = useSession();
  const { dirty } = useDraft();
  const leave = () => {
    if (!dirty) return void logout();
    modals.openConfirmModal({
      title: "Log out without saving?",
      children: <Text size="sm">Your unsaved changes are lost.</Text>,
      labels: { confirm: "Log out", cancel: "Cancel" },
      confirmProps: { color: "red" },
      onConfirm: () => void logout(),
    });
  };
  useEffect(() => {
    window.scrollTo?.(0, 0);
    const page = PAGES.find((p) => p.path === pathname);
    document.title = page ? `${page.label} · SegAP` : "SegAP";
  }, [pathname]);
  return (
    <AppShell
      header={{ height: 52 }}
      navbar={{ width: 210, breakpoint: "sm", collapsed: { mobile: !menu } }}
      footer={{ height: { base: 58, sm: 0 } }}
      padding={{ base: "sm", sm: "md" }}
    >
      <AppShell.Header px="md">
        <Group h="100%" justify="space-between" wrap="nowrap">
          <Group gap="xs" wrap="nowrap" style={{ minWidth: 0 }}>
            <IconAccessPoint size={22} color="var(--mantine-color-blue-6)" style={{ flexShrink: 0 }} />
            <Text fw={700} style={{ flexShrink: 0, whiteSpace: "nowrap" }}>
              SegAP
            </Text>
            {session.hostname && (
              <Text size="sm" c="dimmed" truncate title={session.hostname}>
                {session.hostname}
              </Text>
            )}
          </Group>
          <Group gap="xs" wrap="nowrap">
            <SchemeButton />
            <ActionIcon variant="default" onClick={leave} aria-label="Log out" title="Log out">
              <IconLogout size={18} />
            </ActionIcon>
          </Group>
        </Group>
      </AppShell.Header>
      <AppShell.Navbar p="xs" style={{ overflowY: "auto" }}>
        {PAGES.map((p) => (
          <NavLink key={p.path} component={Link} to={p.path} label={p.label} leftSection={<p.icon size={18} />} active={pathname === p.path} onClick={close} py={{ base: 11, sm: 8 }} style={{ borderRadius: 6 }} />
        ))}
      </AppShell.Navbar>
      <AppShell.Main>
        <Stack gap="md" maw={1280}>
          <Notices />
          <Reloadable key={pathname}>
            <Suspense fallback={<Loading />}>
              <Routes>
                <Route path="/start" element={<StartPage />} />
                {PAGES.map((p) => (
                  <Route key={p.path} path={p.path} element={<p.component />} />
                ))}
                <Route path="*" element={<Home />} />
              </Routes>
            </Suspense>
          </Reloadable>
          <Stack gap="xs" style={{ position: "sticky", bottom: "calc(var(--app-shell-footer-offset, 0px) + 8px)", zIndex: 50 }}>
            <Solid>
              <PendingBar />
            </Solid>
            <Solid>
              <SaveBar />
            </Solid>
          </Stack>
        </Stack>
      </AppShell.Main>
      <AppShell.Footer hiddenFrom="sm">
        <Group h="100%" grow gap={0} wrap="nowrap">
          {PAGES.slice(0, 4).map((p) => (
            <UnstyledButton key={p.path} component={Link} to={p.path} onClick={close} aria-current={pathname === p.path ? "page" : undefined}>
              <BarItem label={p.label} icon={p.icon} active={!menu && pathname === p.path} />
            </UnstyledButton>
          ))}
          <UnstyledButton onClick={toggle} aria-expanded={menu}>
            <BarItem label="More" icon={IconMenu2} active={menu || !PAGES.slice(0, 4).some((p) => p.path === pathname)} />
          </UnstyledButton>
        </Group>
      </AppShell.Footer>
    </AppShell>
  );
}

/** A ground for what stands over the page: Mantine's light colours let it shine through. */
function Solid({ children }: { children: ReactNode }) {
  return <div style={{ background: "var(--mantine-color-body)", borderRadius: "var(--mantine-radius-md)" }}>{children}</div>;
}

// The Pi is in the local network: what it answers doesn't depend on the browser's idea of being online.
const queryClient = new QueryClient({
  defaultOptions: { queries: { retry: 1, refetchOnWindowFocus: false, networkMode: "always" }, mutations: { networkMode: "always" } },
});

/** Over the pages when the session has ended: they stay as they are, with the unsaved changes. */
function LoginAgain({ opened, onDone }: { opened: boolean; onDone: () => void }) {
  return (
    <Modal opened={opened} onClose={() => {}} withCloseButton={false} closeOnEscape={false} closeOnClickOutside={false} zIndex={1000} centered title="Log in again" overlayProps={{ blur: 6 }}>
      <Stack gap="md">
        <Text size="sm">Your login has ended. Changes you had not saved are still here.</Text>
        <LoginForm onDone={onDone} />
      </Stack>
    </Modal>
  );
}

/** [onLogin]: somebody logged in again. */
export default function Shell({ session, onLogin, onLogout }: { session: Session; onLogin: () => void; onLogout: () => void }) {
  const logout = async () => {
    try {
      await post("/api/logout", {}, 10_000);
      onLogout();
    } catch (e) {
      // still logged in: better said than hidden
      modals.open({ title: "Not logged out", children: <Text size="sm">{errorText(e)}</Text> });
    }
  };
  return (
    <SessionContext value={{ session, logout }}>
      <QueryClientProvider client={queryClient}>
        <ModalsProvider>
          <HashRouter>
            <DraftProvider>
              <Frame />
            </DraftProvider>
          </HashRouter>
          <LoginAgain opened={session.state === "login"} onDone={onLogin} />
        </ModalsProvider>
      </QueryClientProvider>
    </SessionContext>
  );
}
