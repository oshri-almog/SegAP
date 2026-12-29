/*
 * SegAP's web page on a Raspberry Pi: the frame, the menu and the pages. The addresses are in the fragment
 * (/#/networks), because segapd serves one page only. A page without a component is still to be built.
 */
import { ActionIcon, AppShell, Burger, Group, MantineProvider, NavLink, Stack, Text, Title, UnstyledButton, useComputedColorScheme, useMantineColorScheme } from "@mantine/core";
import { useDisclosure } from "@mantine/hooks";
import { ModalsProvider } from "@mantine/modals";
import {
  IconAccessPoint,
  IconAdjustments,
  IconAntenna,
  IconDevices,
  IconFileText,
  IconGauge,
  IconMenu2,
  IconMoon,
  IconNetwork,
  IconPin,
  IconServer,
  IconSettings,
  IconSun,
  IconUsersGroup,
  IconWifi,
} from "@tabler/icons-react";
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import type { ComponentType } from "react";
import { HashRouter, Link, Navigate, Route, Routes, useLocation } from "react-router";
import { InfoAlert, Loading } from "@web/components/basics";
import { theme } from "@web/theme";
import { getSession } from "./api";
import { DraftProvider } from "./draft";
import { NetworksPage } from "./pages/NetworksPage";
import { SaveBar } from "./SaveBar";

interface Page {
  path: string;
  label: string;
  /** In the bottom bar, where the label is too long. */
  short?: string;
  icon: ComponentType<{ size?: number }>;
  component?: ComponentType;
}

/** The menu; a phone's bottom bar has the first four and "More". */
const PAGES: Page[] = [
  { path: "/status", label: "Status", icon: IconGauge },
  { path: "/devices", label: "Devices", icon: IconDevices },
  { path: "/networks", label: "Networks", icon: IconUsersGroup, component: NetworksPage },
  { path: "/boards", label: "HaLow boards", short: "HaLow", icon: IconAntenna },
  { path: "/wifi", label: "Wi-Fi", icon: IconWifi },
  { path: "/profiles", label: "Profiles", icon: IconAdjustments },
  { path: "/fixed", label: "Fixed IPs", icon: IconPin },
  { path: "/tailscale", label: "Tailscale", icon: IconNetwork },
  { path: "/management", label: "Management", icon: IconServer },
  { path: "/system", label: "System", icon: IconSettings },
  { path: "/logs", label: "Logs", icon: IconFileText },
];

function NotBuilt({ label }: { label: string }) {
  return (
    <>
      <Title order={2} fz={{ base: "h3", sm: "h2" }}>
        {label}
      </Title>
      <InfoAlert>This page is not built yet.</InfoAlert>
    </>
  );
}

function SchemeButton() {
  const { setColorScheme } = useMantineColorScheme();
  const dark = useComputedColorScheme("light") === "dark";
  return (
    <ActionIcon variant="default" size="lg" onClick={() => setColorScheme(dark ? "light" : "dark")} aria-label={dark ? "Light colours" : "Dark colours"}>
      {dark ? <IconSun size={18} /> : <IconMoon size={18} />}
    </ActionIcon>
  );
}

function BarItem({ label, icon: Icon, active }: { label: string; icon: Page["icon"]; active?: boolean }) {
  return (
    <Stack gap={2} align="center" c={active ? "blue" : "dimmed"}>
      <Icon size={20} />
      <Text size="xs">{label}</Text>
    </Stack>
  );
}

function Shell({ hostname }: { hostname: string | undefined }) {
  const [menu, { toggle, close }] = useDisclosure(false);
  const { pathname } = useLocation();
  return (
    <AppShell
      header={{ height: 52 }}
      navbar={{ width: 210, breakpoint: "sm", collapsed: { mobile: !menu } }}
      footer={{ height: { base: 56, sm: 0 } }}
      padding="md"
    >
      <AppShell.Header px="md">
        <Group h="100%" justify="space-between" wrap="nowrap">
          <Group gap="xs" wrap="nowrap">
            <Burger opened={menu} onClick={toggle} hiddenFrom="sm" size="sm" aria-label="Menu" />
            <IconAccessPoint size={22} color="var(--mantine-color-blue-6)" />
            <Text fw={700}>SegAP</Text>
            {hostname && (
              <Text size="sm" c="dimmed" truncate>
                {hostname}
              </Text>
            )}
          </Group>
          <SchemeButton />
        </Group>
      </AppShell.Header>
      <AppShell.Navbar p="xs" style={{ overflowY: "auto" }}>
        {PAGES.map((p) => (
          <NavLink key={p.path} component={Link} to={p.path} label={p.label} leftSection={<p.icon size={18} />} active={pathname === p.path} onClick={close} />
        ))}
      </AppShell.Navbar>
      <AppShell.Main>
        <Stack gap="md">
          <Routes>
            {PAGES.map((p) => (
              <Route key={p.path} path={p.path} element={p.component ? <p.component /> : <NotBuilt label={p.label} />} />
            ))}
            <Route path="*" element={<Navigate to="/networks" replace />} />
          </Routes>
          <SaveBar />
        </Stack>
      </AppShell.Main>
      <AppShell.Footer hiddenFrom="sm" px="xs">
        <Group h="100%" grow gap={0} wrap="nowrap">
          {PAGES.slice(0, 4).map((p) => (
            <UnstyledButton key={p.path} component={Link} to={p.path} onClick={close}>
              <BarItem label={p.short ?? p.label} icon={p.icon} active={pathname === p.path} />
            </UnstyledButton>
          ))}
          <UnstyledButton onClick={toggle}>
            <BarItem label="More" icon={IconMenu2} />
          </UnstyledButton>
        </Group>
      </AppShell.Footer>
    </AppShell>
  );
}

function Gate() {
  const session = useQuery({ queryKey: ["session"], queryFn: getSession });
  if (session.isPending) return <Loading />;
  if (session.isError) {
    return (
      <InfoAlert color="red" title="No connection">
        {session.error.message}
      </InfoAlert>
    );
  }
  // the Setup and Login pages come here
  if (session.data.state !== "ok") return <NotBuilt label={session.data.state === "setup" ? "Set up" : "Log in"} />;
  return (
    <DraftProvider>
      <Shell hostname={session.data.hostname} />
    </DraftProvider>
  );
}

export function App() {
  return (
    <MantineProvider theme={theme} defaultColorScheme="auto">
      <QueryClientProvider client={queryClient}>
        <ModalsProvider>
          <HashRouter>
            <Gate />
          </HashRouter>
        </ModalsProvider>
      </QueryClientProvider>
    </MantineProvider>
  );
}

const queryClient = new QueryClient({ defaultOptions: { queries: { retry: 1, refetchOnWindowFocus: false } } });
