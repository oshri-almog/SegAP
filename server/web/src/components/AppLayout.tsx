/*
 * The signed-in frame: header (live state, theme, account menu), the navigation, and for admins a banner when this
 * server's Tailscale needs attention. `local`: the local console on the server's own computer, which has only Admin → Tailscale
 * (at /): no live state, no password change, no banner (the page itself is there).
 */
import {
  ActionIcon,
  Alert,
  Anchor,
  AppShell,
  Avatar,
  Badge,
  Burger,
  Button,
  Group,
  Menu,
  NavLink,
  PasswordInput,
  ScrollArea,
  Stack,
  Text,
  Tooltip,
  useComputedColorScheme,
  useMantineColorScheme,
} from "@mantine/core";
import { useDisclosure } from "@mantine/hooks";
import { modals } from "@mantine/modals";
import {
  IconAlertTriangle,
  IconBuilding,
  IconCpu,
  IconDevices,
  IconKey,
  IconLayoutDashboard,
  IconListDetails,
  IconLogout,
  IconMap2,
  IconMoon,
  IconNetwork,
  IconQrcode,
  IconRouter,
  IconSettings,
  IconShieldLock,
  IconStack2,
  IconStack3,
  IconSun,
  IconTopologyStar3,
  IconUsers,
} from "@tabler/icons-react";
import { expiryLevel, type TsStatus } from "@segap/shared";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";
import { Link, NavLink as RouterNavLink, Outlet, useLocation, useNavigate } from "react-router";
import { api } from "../api/client";
import { notifyError, notifySuccess } from "../api/errors";
import { qk, useInstall, useTailscaleStatus } from "../api/hooks";
import { useLive } from "../api/live";
import { ROLE_LABELS, useRole } from "../auth/roles";
import { formatRelative } from "../lib/format";
import { DemoBadge } from "../demo/DemoBadge";
import { DEMO } from "../demo/flag";
import { useNow } from "./common";

interface NavItem {
  to: string;
  label: string;
  icon: ReactNode;
  end?: boolean;
}

const MAIN: NavItem[] = [
  { to: "/", label: "Dashboard", icon: <IconLayoutDashboard size={18} />, end: true },
  { to: "/devices", label: "Devices", icon: <IconDevices size={18} /> },
  { to: "/nodes", label: "HaLow units", icon: <IconRouter size={18} /> },
  { to: "/jobs", label: "Jobs", icon: <IconStack2 size={18} /> },
  { to: "/firmware", label: "Firmware images", icon: <IconCpu size={18} /> },
  { to: "/policy", label: "Access policy", icon: <IconShieldLock size={18} /> },
  { to: "/config", label: "Global config", icon: <IconStack3 size={18} /> },
  { to: "/topology", label: "Topology", icon: <IconTopologyStar3 size={18} /> },
  { to: "/map", label: "Map", icon: <IconMap2 size={18} /> },
];

const ADMIN: NavItem[] = [
  { to: "/admin/users", label: "Users", icon: <IconUsers size={18} /> },
  { to: "/admin/enrollment", label: "Enrollment", icon: <IconQrcode size={18} /> },
  { to: "/admin/sites", label: "Sites", icon: <IconBuilding size={18} /> },
  { to: "/admin/tailscale", label: "Tailscale", icon: <IconNetwork size={18} /> },
  { to: "/admin/audit", label: "Audit log", icon: <IconListDetails size={18} /> },
  { to: "/admin/settings", label: "Settings", icon: <IconSettings size={18} /> },
];

/** The local console: Admin → Tailscale is its only page, at /. */
const LOCAL: NavItem[] = [{ to: "/", label: "Tailscale", icon: <IconNetwork size={18} />, end: true }];

function LiveIndicator() {
  const { status } = useLive();
  const color = status === "open" ? "teal" : status === "connecting" ? "yellow" : "red";
  const label =
    status === "open"
      ? "Live updates connected"
      : status === "connecting"
        ? "Connecting to live updates…"
        : "Live updates disconnected; retrying. Pages still refresh on their own.";
  return (
    <Tooltip label={label} withArrow>
      <Badge variant="dot" color={color} size="sm" visibleFrom="xs">
        {status === "open" ? "live" : status === "connecting" ? "connecting" : "offline"}
      </Badge>
    </Tooltip>
  );
}

function ThemeToggle() {
  const { setColorScheme } = useMantineColorScheme();
  const computed = useComputedColorScheme("light", { getInitialValueInEffect: true });
  return (
    <Tooltip label={computed === "dark" ? "Light theme" : "Dark theme"} withArrow>
      <ActionIcon variant="default" size="lg" onClick={() => setColorScheme(computed === "dark" ? "light" : "dark")} aria-label="Toggle colour scheme">
        {computed === "dark" ? <IconSun size={18} /> : <IconMoon size={18} />}
      </ActionIcon>
    </Tooltip>
  );
}

function PasswordForm({ onDone }: { onDone: () => void }) {
  const [current, setCurrent] = useState("");
  const [password, setPassword] = useState("");
  const [repeat, setRepeat] = useState("");
  const m = useMutation({
    mutationFn: () => api.post("/auth/password", { current, password }),
    meta: { silent: true },
    onSuccess: () => {
      notifySuccess("Your password was changed.");
      onDone();
    },
    onError: (e) => notifyError(e, "Password not changed"),
  });
  const tooShort = password.length > 0 && password.length < 10;
  const mismatch = repeat.length > 0 && repeat !== password;
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        if (!tooShort && !mismatch && current && password) m.mutate();
      }}
    >
      <Stack gap="sm">
        <PasswordInput label="Current password" value={current} onChange={(e) => setCurrent(e.currentTarget.value)} required data-autofocus />
        <PasswordInput
          label="New password"
          description="At least 10 characters"
          value={password}
          onChange={(e) => setPassword(e.currentTarget.value)}
          error={tooShort ? "At least 10 characters" : undefined}
          required
        />
        <PasswordInput label="Repeat new password" value={repeat} onChange={(e) => setRepeat(e.currentTarget.value)} error={mismatch ? "Doesn't match" : undefined} required />
        <Group justify="flex-end">
          <Button variant="default" onClick={onDone}>
            Cancel
          </Button>
          <Button type="submit" loading={m.isPending} disabled={!current || password.length < 10 || repeat !== password}>
            Change password
          </Button>
        </Group>
      </Stack>
    </form>
  );
}

/** `local`: no password change (the local console has no such route). */
function UserMenu({ local }: { local: boolean }) {
  const { user } = useRole();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const logout = useMutation({
    mutationFn: () => api.post("/auth/logout"),
    onSettled: () => {
      qc.setQueryData(qk.me, null);
      qc.clear();
      navigate("/login", { replace: true });
    },
    meta: { silent: true },
  });
  if (!user) return null;
  const openPassword = () => {
    const id = modals.open({
      title: "Change your password",
      children: <PasswordForm onDone={() => modals.close(id)} />,
    });
  };
  return (
    <Menu position="bottom-end" width={230} withArrow>
      <Menu.Target>
        <Button variant="subtle" color="gray" px={6} leftSection={<Avatar size={26} radius="xl" color="blue">{user.displayName.slice(0, 1).toUpperCase()}</Avatar>}>
          <Text size="sm" visibleFrom="sm">
            {user.displayName}
          </Text>
        </Button>
      </Menu.Target>
      <Menu.Dropdown>
        <Menu.Label>
          {user.username} · {ROLE_LABELS[user.role]}
        </Menu.Label>
        {!local && (
          <>
            <Menu.Item leftSection={<IconKey size={16} />} onClick={openPassword}>
              Change password
            </Menu.Item>
            <Menu.Divider />
          </>
        )}
        <Menu.Item leftSection={<IconLogout size={16} />} color="red" onClick={() => logout.mutate()}>
          Sign out
        </Menu.Item>
      </Menu.Dropdown>
    </Menu>
  );
}

function NavItems({ items, onNavigate }: { items: NavItem[]; onNavigate: () => void }) {
  const location = useLocation();
  return (
    <>
      {items.map((item) => {
        const active = item.end ? location.pathname === item.to : location.pathname === item.to || location.pathname.startsWith(`${item.to}/`);
        return (
          <NavLink
            key={item.to}
            component={RouterNavLink}
            to={item.to}
            end={item.end}
            label={item.label}
            leftSection={item.icon}
            active={active}
            onClick={onNavigate}
            variant="light"
            style={{ borderRadius: 6 }}
          />
        );
      })}
    </>
  );
}

/** The first thing about this server's Tailscale an admin should act on, or null (plan §4.5). */
function tailscaleNotice(st: TsStatus, now: number): { text: string; color: "yellow" | "red" } | null {
  if (st.state === "not_configured" || st.state === "unavailable") return null;
  const self = st.self;
  const level = self ? expiryLevel(self.keyExpiry, self.keyExpiryDisabled, now) : "none";
  if (self && (level === "soon" || level === "urgent")) {
    return { text: `Tailscale: this server's key expires ${formatRelative(self.keyExpiry, now)}.`, color: level === "urgent" ? "red" : "yellow" };
  }
  const paused = st.relogin.paused;
  if (paused) return { text: `Tailscale: automatic re-login is paused (${paused.reason.trim().replace(/\.$/, "")}).`, color: "yellow" };
  if (st.publicUrlMatches === false) return { text: "Tailscale: MGMT_PUBLIC_URL does not match this server's address.", color: "yellow" };
  return null;
}

/** For admins, on every page but Admin → Tailscale itself (which says all of it and more). */
function TailscaleBanner() {
  const { isAdmin } = useRole();
  const { pathname } = useLocation();
  if (!isAdmin || pathname === "/admin/tailscale" || pathname.startsWith("/admin/tailscale/")) return null;
  return <TailscaleNotice />;
}

/** Polls every 60 s, silently: a failed check or a server without Tailscale control shows nothing. */
function TailscaleNotice() {
  const status = useTailscaleStatus({ background: true });
  const now = useNow();
  const notice = status.data ? tailscaleNotice(status.data, now) : null;
  if (!notice) return null;
  return (
    <Alert color={notice.color} variant="light" py={8} mb="md" icon={<IconAlertTriangle size={18} />}>
      <Group gap="xs" justify="space-between" wrap="wrap">
        <Text size="sm">{notice.text}</Text>
        <Anchor component={Link} to="/admin/tailscale" size="sm" fw={500}>
          Open Tailscale settings
        </Anchor>
      </Group>
    </Alert>
  );
}

export function AppLayout({ local = false }: { local?: boolean }) {
  const { host } = useInstall();
  const [opened, { toggle, close }] = useDisclosure();
  const { isAdmin } = useRole();
  return (
    <AppShell header={{ height: 52 }} navbar={{ width: 220, breakpoint: "sm", collapsed: { mobile: !opened } }} padding="md">
      <AppShell.Header>
        <Group h="100%" px="md" justify="space-between" wrap="nowrap">
          <Group gap="sm" wrap="nowrap">
            <Burger opened={opened} onClick={toggle} hiddenFrom="sm" size="sm" aria-label="Menu" />
            <img src={`${import.meta.env.BASE_URL}favicon.svg`} width={26} height={26} alt="" />
            {local ? (
              <>
                <Text fw={700} size="md" style={{ whiteSpace: "nowrap" }}>
                  SegAP
                </Text>
                <Badge color="orange" variant="light">
                  Local console
                </Badge>
              </>
            ) : (
              <Text fw={700} size="md" style={{ whiteSpace: "nowrap" }}>
                SegAP <Text span c="dimmed" fw={500} visibleFrom="xs" inherit>management</Text>
              </Text>
            )}
            {DEMO && <DemoBadge />}
          </Group>
          <Group gap="xs" wrap="nowrap">
            {!local && <LiveIndicator />}
            <ThemeToggle />
            <UserMenu local={local} />
          </Group>
        </Group>
      </AppShell.Header>
      <AppShell.Navbar p="xs">
        <AppShell.Section grow component={ScrollArea}>
          <Stack gap={2}>
            <NavItems items={local ? LOCAL : MAIN} onNavigate={close} />
            {!local && isAdmin && (
              <>
                <Text size="xs" fw={700} c="dimmed" tt="uppercase" mt="md" mb={4} px="sm">
                  Admin
                </Text>
                <NavItems items={ADMIN} onNavigate={close} />
              </>
            )}
          </Stack>
        </AppShell.Section>
        <AppShell.Section>
          <Text size="xs" c="dimmed" px="sm" py={4}>
            {local ? `Local console on ${host}` : "SegAP management server"}
          </Text>
        </AppShell.Section>
      </AppShell.Navbar>
      <AppShell.Main>
        {!local && <TailscaleBanner />}
        <Outlet />
      </AppShell.Main>
    </AppShell>
  );
}
