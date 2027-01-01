/* Shared pieces of the device (phone or router) configuration editors. */
import { ActionIcon, Alert, Badge, Box, Group, PasswordInput, Stack, Switch, Text, Tooltip } from "@mantine/core";
import { SECRET_MASK } from "@segap/shared";
import { IconAlertTriangle, IconRefresh } from "@tabler/icons-react";
import type { ReactNode } from "react";
import type { DeviceSetState } from "@segap/shared";
import { generatePassword, normalizeMac } from "../../../lib/ipv4";
import type { EspContext } from "../../../lib/esp32";
import type { PhoneConfig, PhoneGroup } from "../../../lib/phoneConfig";
import type { RouterUplink } from "../../../lib/telemetry";

export interface EditorProps {
  config: PhoneConfig;
  onChange: (c: PhoneConfig) => void;
  readOnly: boolean;
  /** A SegAP router (P5): its router fields show, the Android-only ones are hidden. */
  router?: boolean;
  /** What the texts call the device; default "router" or "phone". The Raspberry Pi's own page says "Pi". */
  noun?: string;
  /**
   * Router: the device can keep a network away from the home network behind it (segapd on Linux), so each network gets
   * the switch for it (`uplinkLan`). Not for OpenWrt routers, whose networks always reach it.
   */
  homeNetwork?: boolean;
  /**
   * The device's own page (a Raspberry Pi's), not the server's app: nothing points to the app, LuCI or the server's
   * pages, and on a narrow screen the lists are cards.
   */
  ownPage?: boolean;
  /** The button that sends the draft, as the page names it; default "Save to <noun>". */
  saveLabel?: string;
  /** The own page: the subnets the device itself is in (the home network), which no network may overlap. */
  ownSubnets?: string[];
  /** Router: its uplinks from its last telemetry (the networks' uplink choices). */
  uplinks?: RouterUplink[];
  /** The items a config set put on the device: shown locked, changed only in the set. */
  managed?: ManagedItems | null;
  /** An ESP32 device: what it can do and its latest report. */
  esp?: EspContext | null;
}

/** The device's name in the editors' texts. */
export const nounOf = ({ noun, router }: Pick<EditorProps, "noun" | "router">): string => noun ?? (router ? "router" : "phone");

/** What a config set manages on a device (GET /devices/:id/config-set `managed`), for the editors' locks. */
export interface ManagedItems {
  setId: string | null;
  setName: string;
  profiles: ReadonlySet<string>;
  networks: ReadonlySet<string>;
  /** Normalized MACs (aa:bb:cc:dd:ee:ff). */
  blocked: ReadonlySet<string>;
  fixed: ReadonlySet<string>;
}

/** The set's items on a device, or null when it follows no set or the set put nothing there. */
export function managedItems(state: DeviceSetState | null | undefined): ManagedItems | null {
  if (!state) return null;
  const m = state.managed;
  const macs = (list: string[]) => new Set(list.map((x) => normalizeMac(x) ?? x.toLowerCase()));
  const items: ManagedItems = {
    setId: state.set?.id ?? null,
    setName: state.set?.name ?? "a config set",
    profiles: new Set(m.profiles),
    networks: new Set(m.networks),
    blocked: macs(m.blocked),
    fixed: macs(m.fixed),
  };
  return items.profiles.size + items.networks.size + items.blocked.size + items.fixed.size > 0 ? items : null;
}

/** Whether MAC [mac] is in [set] (normalized). */
export function hasMac(set: ReadonlySet<string> | undefined, mac: string): boolean {
  return !!set && set.has(normalizeMac(mac) ?? mac.toLowerCase());
}

export function Problems({ title = "Please fix", problems }: { title?: string; problems: string[] }) {
  if (problems.length === 0) return null;
  return (
    <Alert color="red" variant="light" icon={<IconAlertTriangle size={18} />} title={title}>
      <Box component="ul" m={0} pl="md">
        {problems.map((p, i) => (
          <li key={i}>
            <Text size="sm">{p}</Text>
          </li>
        ))}
      </Box>
    </Alert>
  );
}

export function SwitchRow({
  label,
  description,
  checked,
  onChange,
  disabled,
}: {
  label: string;
  description?: ReactNode;
  checked: boolean;
  onChange: (v: boolean) => void;
  disabled?: boolean;
}) {
  return (
    <Group justify="space-between" wrap="nowrap" align="flex-start" gap="md">
      <Stack gap={0} style={{ flex: 1 }}>
        <Text size="sm" fw={500}>
          {label}
        </Text>
        {description && (
          <Text size="xs" c="dimmed">
            {description}
          </Text>
        )}
      </Stack>
      <Switch checked={checked} onChange={(e) => onChange(e.currentTarget.checked)} disabled={disabled} aria-label={label} />
    </Group>
  );
}

export function SectionLabel({ children }: { children: ReactNode }) {
  return (
    <Text size="sm" fw={700} c="blue" mt="sm">
      {children}
    </Text>
  );
}

/**
 * A secret field: a masked value from the server ("••••••", sent back unchanged) shows as empty with a note;
 * typing replaces it, clearing it keeps the stored one.
 */
export function SecretInput({
  label,
  description,
  value,
  onChange,
  readOnly,
  error,
  withGenerate,
}: {
  label: string;
  description?: string;
  value: string;
  onChange: (v: string) => void;
  readOnly: boolean;
  error?: string | null;
  withGenerate?: boolean;
}) {
  const masked = value === SECRET_MASK;
  return (
    <Group gap={6} align="flex-end" wrap="nowrap">
      <PasswordInput
        style={{ flex: 1 }}
        label={label}
        description={masked ? "Hidden: the current password is kept unless you type a new one." : description}
        placeholder={masked ? "•••••• (unchanged)" : undefined}
        value={masked ? "" : value}
        onChange={(e) => {
          const v = e.currentTarget.value;
          // Emptying a field that held a hidden secret keeps the stored one.
          onChange(v === "" && masked ? SECRET_MASK : v);
        }}
        readOnly={readOnly}
        error={error ?? undefined}
        autoComplete="new-password"
      />
      {withGenerate && !readOnly && (
        <Tooltip label="Generate a password" withArrow>
          <ActionIcon variant="default" size={36} onClick={() => onChange(generatePassword())} aria-label="Generate a password" mb={error ? 22 : 0}>
            <IconRefresh size={16} />
          </ActionIcon>
        </Tooltip>
      )}
    </Group>
  );
}

function AccessBadge({ label, tip, color }: { label: string; tip: string; color: string }) {
  return (
    <Tooltip label={tip} withArrow multiline maw={280}>
      {/* Never shrink: a cramped cell wraps the badges instead of cutting them to "INT…". */}
      <Badge size="xs" variant="light" color={color} tt="none" style={{ flexShrink: 0, overflow: "visible" }} styles={{ label: { overflow: "visible" } }}>
        {label}
      </Badge>
    </Tooltip>
  );
}

/** A network's access rules as short badges, each with a tooltip. */
export function AccessBadges({ g, full = false, router = false, homeNetwork = false, ownPage = false, via, ...p }: { g: PhoneGroup; full?: boolean; /** The uplink's name for people. */ via?: string } & Pick<EditorProps, "router" | "noun" | "homeNetwork" | "ownPage">) {
  const noun = nounOf({ router, ...p });
  const uplink = router && g.internet && g.uplink && g.uplink !== "auto" ? g.uplink : null;
  return (
    <Group gap={4} wrap="wrap" style={{ minWidth: 120 }}>
      {g.internet ? (
        <AccessBadge label="internet" tip="Devices in this network reach the internet." color="blue" />
      ) : (
        <AccessBadge label={ownPage ? "no internet" : "LAN only"} tip={`No internet: devices only reach the ${noun}.`} color="gray" />
      )}
      {full && !g.devicesSeeEachOther && <AccessBadge label={ownPage ? "devices kept apart" : "isolated"} tip="Devices in this network can't reach each other." color="gray" />}
      {uplink && (
        <AccessBadge
          label={`via ${via ?? uplink}`}
          tip={`Internet only through the uplink ${uplink}${g.uplinkStrict ? "; none while it is down" : `; the ${noun}'s main route while it is down`}.`}
          color="indigo"
        />
      )}
      {homeNetwork && g.internet && g.uplinkLan !== false && (
        <AccessBadge label="home network" tip={`Devices in this network also reach the home network behind the ${noun}.`} color="pink" />
      )}
      {g.tailscale && <AccessBadge label={ownPage ? "Tailscale" : "tailnet"} tip={`Devices reach the Tailscale network through the ${noun}.`} color="grape" />}
      {g.exitNodeIp && (
        <AccessBadge label="exit node" tip={`Internet goes out through the Tailscale exit node ${g.exitNodeName || g.exitNodeIp}.`} color="orange" />
      )}
      {full && g.shareSubnet && <AccessBadge label="shared" tip="This network is shared with the tailnet as a subnet route." color="cyan" />}
      {full && g.canReach.length > 0 && (
        <AccessBadge label={`reaches ${g.canReach.length}`} tip="Devices here may open connections to that many other networks." color="teal" />
      )}
    </Group>
  );
}
