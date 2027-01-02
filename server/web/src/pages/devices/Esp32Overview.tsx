/*
 * An ESP32 device's own parts on its Overview (0.3): what went wrong at its last starts, its uplinks with "Use now", the
 * networks on its radios and ports, its place, GPS receiver and SD card, and the parts that aren't switched on, which
 * the device itself can't notice while their drivers are off.
 */
import { Alert, Anchor, Badge, Button, Grid, Group, Stack, Text } from "@mantine/core";
import { IconAlertTriangle } from "@tabler/icons-react";
import { ESP32_PORTS, type DeviceSummary } from "@segap/shared";
import { lazy, Suspense, useState } from "react";
import { Link } from "react-router";
import { useRole } from "../../auth/roles";
import { DataTable } from "../../components/DataTable";
import { Empty, KeyValue, Loading, Mono, RelativeTime, SectionCard } from "../../components/common";
import { DASH, formatBytes, formatDuration, formatLatLon, formatMs, osmLink } from "../../lib/format";
import { PORT_LABELS, noEthernet, radioLabel, readEsp32, roleOf } from "../../lib/esp32";
import type { PhoneConfig } from "../../lib/phoneConfig";
import type { DeviceTelemetry, RouterUplink } from "../../lib/telemetry";
import { EspAction } from "./EspAction";
import { portText } from "./config/Esp32Editor";

const DeviceTrack = lazy(() => import("./DeviceTrack"));

const UPLINK_STATE: Record<string, { label: string; color: string }> = {
  ACTIVE: { label: "in use", color: "teal" }, STANDBY: { label: "ready, as a backup", color: "blue" },
  CHECKING: { label: "checking the internet", color: "yellow" }, FAILED: { label: "no internet", color: "red" }, DOWN: { label: "not connected", color: "gray" }, REFUSED: { label: "not used", color: "red" },
};
export function uplinkState(u: RouterUplink): { label: string; color: string } {
  return UPLINK_STATE[(u.state ?? "").toUpperCase()] ?? (u.current ? UPLINK_STATE["ACTIVE"]! : !u.up ? UPLINK_STATE["DOWN"]! : u.internet === false ? UPLINK_STATE["FAILED"]! : { label: u.state?.toLowerCase() ?? "up", color: "teal" });
}

/** Where a device's position comes from, in words. */
export function placeFrom(tel: DeviceTelemetry): string {
  const l = tel.location;
  if (l?.source === "board") return `the GPS of ${tel.rc32.find((b) => b.serial === l.from)?.name ?? `the board ${l.from ?? ""}`}`;
  return l?.source === "gps" ? "its GPS receiver" : "a typed place";
}

export function Trouble({ device, tel }: { device: DeviceSummary; tel: DeviceTelemetry }) {
  const { isAdmin } = useRole();
  const r = tel.router;
  if (!r || (r.safeMode === 0 && !r.crash)) return null;
  return (
    <Alert color="red" variant="light" icon={<IconAlertTriangle size={18} />} title={r.safeMode > 0 ? "SegAP runs in safe mode" : "SegAP crashed"}>
      <Stack gap={4}>
        {r.safeMode > 0 && <Text size="sm">It crashed several times in a row, so it started without its optional parts (USB, ports, GPS, card).{r.safeMode > 1 && " It uses the configuration from before the last change."} Undo the last change under Configuration, History, or install another version; then restart it.</Text>}
        {r.crash && <Text size="sm">Last crash: {r.crash}</Text>}
        {r.crash && isAdmin && <Anchor component={Link} to={`/devices/${device.id}/diagnostics`} size="sm">Crash dump under Diagnostics →</Anchor>}
      </Stack>
    </Alert>
  );
}

function Uplinks({ device, tel }: { device: DeviceSummary; tel: DeviceTelemetry }) {
  const { isOperator } = useRole();
  const can = isOperator && device.board?.carriers;
  const pinned = tel.uplinks.some((u) => u.pinned);
  const name = (u: RouterUplink) => u.label ?? u.name;
  return (
    <SectionCard title={`Uplinks (${tel.uplinks.length})`} p="xs" actions={can && pinned && (
      <EspAction size="compact-xs" deviceId={device.id} online={device.online} path="/uplink" body={{ name: "auto" }} done="SegAP chooses the uplink itself again.">Back to automatic</EspAction>
    )}>
      <DataTable
        data={tel.uplinks}
        rowKey={(u) => u.name}
        minWidth={560}
        empty={<Empty title="No uplink is set up">Choose where SegAP gets its internet under Configuration → Hardware.</Empty>}
        columns={[
          { key: "name", header: "Uplink", render: (u) => <Text size="sm" fw={500}>{name(u)}</Text> },
          {
            key: "state", header: "State", render: (u) => {
              const s = uplinkState(u);
              return (
                <Group gap={4}>
                  <Badge size="sm" variant="light" color={s.color} tt="none">{s.label}</Badge>
                  {u.pinned && <Badge size="sm" variant="outline" tt="none">chosen by hand</Badge>}
                </Group>
              );
            },
          },
          { key: "rtt", header: "Round trip", align: "right", render: (u) => formatMs(u.rttMs), sort: (u) => u.rttMs },
          { key: "since", header: "For", render: (u) => (u.sinceS !== null ? formatDuration(u.sinceS) : DASH), wide: true },
          { key: "ip", header: "Address", render: (u) => <Mono>{u.ip ?? DASH}</Mono> },
          ...(can ? [{
            key: "use", header: "", align: "right" as const, render: (u: RouterUplink) => u.up && !u.current && (
              <EspAction size="compact-xs" deviceId={device.id} online={device.online} path="/uplink" body={{ name: u.name }} aria-label={`Use ${name(u)} now`}
                done={`${name(u)} is used now, as long as it works or until the next restart.`}>Use now</EspAction>
            ),
          }] : []),
        ]}
      />
    </SectionCard>
  );
}

function RadiosAndPorts({ tel, config }: { tel: DeviceTelemetry; config: PhoneConfig | null }) {
  const r = tel.router;
  const own = r?.radios.find((x) => x.name === "radio0");
  const label = (on: string) => (config ? radioLabel(config, on) : on);
  const net = (id: string) => config?.groups.find((g) => g.id === id)?.name ?? id;
  const ports = (r?.ports ?? []).filter((p) => p.role !== "lan" && (p.present || p.error || p.role === "wan"));
  return (
    <SectionCard title="Radios and ports" p="xs">
      <DataTable
        data={r?.segments ?? []}
        rowKey={(s) => `${s.on}|${s.group}`}
        minWidth={560}
        empty={<Empty title="No network is on a radio or port">Choose where under Configuration → Networks.</Empty>}
        columns={[
          { key: "on", header: "Radio or port", render: (s) => <Text size="sm" fw={500}>{label(s.on)}</Text> },
          { key: "net", header: "Network", render: (s) => <Stack gap={0}><Text size="sm">{net(s.group)}</Text>{s.ssid && <Text size="xs" c="dimmed">{s.ssid}</Text>}</Stack> },
          { key: "state", header: "State", render: (s) => s.problem ? <Text size="xs" c="red">{s.problem}</Text> : <Badge size="sm" variant="light" color={s.up ? "teal" : "gray"}>{s.up ? "on" : "off"}</Badge> },
          { key: "ch", header: "Channel", align: "right", render: (s) => s.channel ?? DASH },
          { key: "cidr", header: "Subnet", render: (s) => <Mono>{s.cidr}</Mono> },
          { key: "n", header: "Devices", align: "right", render: (s) => s.clients ?? DASH, sort: (s) => s.clients },
        ]}
      />
      <Stack gap={2} px="xs" pt="xs">
        <Text size="xs" c="dimmed">
          SegAP's own radio: {own?.chip ?? "not read yet"}{own?.bands.length ? `, ${own.bands.map((b) => (b === "5g" ? "5 GHz" : "2.4 GHz")).join(" and ")}` : ""}{own?.fw ? `, firmware ${own.fw}` : ""}
        </Text>
        {ports.map((p) => {
          const t = portText(p);
          return <Text key={p.name} size="xs" c={t.bad ? "red" : "dimmed"}>{PORT_LABELS[p.name as keyof typeof PORT_LABELS] ?? p.name}: {p.name === "usbport" && p.use === "boards" && !p.error ? "takes HaLow boards" : t.text}{p.role === "wan" ? ", WAN" : ""}</Text>;
        })}
      </Stack>
    </SectionCard>
  );
}

const GPS_STATE: Record<string, string> = { none: "no receiver found", off: "no receiver is set up", looking: "looking for a receiver", "no-fix": "no position yet: it needs a view of the sky", fix: "has a position" };
const CARD_STATE: Record<string, string> = {
  OFF: "switched off", NONE: "no card", READY: "ready", UNREADABLE: "can't be read", EXFAT: "formatted as exFAT: SegAP reads FAT32 only. Format it under Card", FULL: "full: the oldest files are deleted",
  READONLY: "can't be written any more", EJECTED: "can be taken out",
};
export const cardText = (s: { state: string | null; freeMB: number | null; totalMB: number | null; error: string | null }): string =>
  [s.error ?? CARD_STATE[(s.state ?? "").toUpperCase()] ?? s.state?.toLowerCase(), s.totalMB ? `${formatBytes((s.freeMB ?? 0) * 1048576)} of ${formatBytes(s.totalMB * 1048576)} free` : null].filter(Boolean).join(", ");

function PlaceAndCard({ device, tel, config }: { device: DeviceSummary; tel: DeviceTelemetry; config: PhoneConfig | null }) {
  const [track, setTrack] = useState(false);
  const loc = tel.location;
  const g = tel.router?.gps;
  const storage = tel.router?.storage;
  const e = config ? readEsp32(config) : null;
  return (
    <SectionCard title="Place and storage" actions={device.board?.gps && <Button size="compact-xs" variant="subtle" onClick={() => setTrack((x) => !x)}>{track ? "Hide where it was" : "Where it was"}</Button>}>
      <KeyValue
        items={[
          ["Position", loc ? (
            <Text key="p" size="sm">
              <Anchor href={osmLink(loc.lat, loc.lon)} target="_blank" rel="noopener noreferrer" size="sm">{formatLatLon(loc.lat, loc.lon)}</Anchor>
              {loc.accM !== null && loc.source !== "fixed" ? ` ±${Math.round(loc.accM)} m` : ""}, from {placeFrom(tel)}
              {loc.time !== null && loc.source !== "fixed" && loc.source !== null && <>, <RelativeTime value={loc.time} /></>}
            </Text>
          ) : <Text key="p" size="sm" c="dimmed">{e && !e.gps.share ? "not shared (Configuration → Hardware)" : "none"}</Text>],
          device.board?.gps ? ["GPS receiver", g?.error ?? (e?.gps.mode === "off" ? GPS_STATE["off"] : [GPS_STATE[(g?.state ?? "").toLowerCase()] ?? g?.state ?? DASH, g?.sats != null ? `${g.sats} satellites` : null].filter(Boolean).join(", "))] : null,
          device.board?.storage ? ["SD card", (
            <Group key="c" gap={6}>
              <Text size="sm" c={storage?.error ? "red" : undefined}>{e && !e.storage.enabled ? "switched off" : storage ? cardText(storage) : "no card"}</Text>
              {e?.storage.enabled && <Anchor component={Link} to={`/devices/${device.id}/card`} size="sm">Files →</Anchor>}
            </Group>
          )] : null,
        ]}
      />
      {track && <Suspense fallback={<Loading label="Loading the map…" />}><DeviceTrack deviceId={device.id} /></Suspense>}
    </SectionCard>
  );
}

/** Parts that the device can't notice because their drivers are off. */
export function notSwitchedOn(config: PhoneConfig, tel: DeviceTelemetry, board: NonNullable<DeviceSummary["board"]>): { name: string; text: string }[] {
  const e = readEsp32(config);
  const out: { name: string; text: string }[] = [];
  if (board.carriers) {
    if (e.usbPort.use === "console") out.push({ name: "Main USB port", text: "For a HaLow board, a computer, a phone or a router" });
    for (const p of ESP32_PORTS) {
      if (p === "usbport" || (p === "eth" ? !noEthernet(config, tel) : roleOf(config, p) !== "off")) continue;
      if (!tel.router?.ports.some((x) => x.name === p && x.present)) out.push({ name: PORT_LABELS[p], text: p === "eth" ? "A module on the header, or a connector on the device" : "An adapter on the USB port or the hub" });
    }
  }
  if (board.gps && e.gps.mode === "off") out.push({ name: "GPS receiver", text: "On the header; positions of HaLow boards work without one" });
  if (board.storage && !e.storage.enabled) out.push({ name: "SD card", text: "Logs, traffic counts, track, copies of the settings" });
  if (board.espnow && e.espnow.mode === "off") out.push({ name: "ESP-NOW", text: "Sensors, buttons and switches with an ESP32 or ESP8266" });
  return out;
}

function NotSwitchedOn({ device, tel, config }: { device: DeviceSummary; tel: DeviceTelemetry; config: PhoneConfig }) {
  const { isOperator } = useRole();
  const list = notSwitchedOn(config, tel, device.board!);
  if (list.length === 0) return null;
  return (
    <SectionCard title="Not switched on">
      <Stack gap="xs">
        <Text size="xs" c="dimmed">SegAP can't notice these parts while they are off.</Text>
        {list.map((x) => (
          <Group key={x.name} justify="space-between" wrap="nowrap">
            <Stack gap={0}><Text size="sm" fw={500}>{x.name}</Text><Text size="xs" c="dimmed">{x.text}</Text></Stack>
            {isOperator && <Button component={Link} to={`/devices/${device.id}/config?tab=hardware`} size="compact-xs" variant="default" aria-label={`Switch on: ${x.name}`}>Switch on</Button>}
          </Group>
        ))}
      </Stack>
    </SectionCard>
  );
}

export function Esp32Overview({ device, tel, config }: { device: DeviceSummary; tel: DeviceTelemetry; config: PhoneConfig | null }) {
  const warnings = tel.router?.warnings ?? [];
  return (
    <Grid gap="md">
      {warnings.length > 0 && (
        <Grid.Col span={12}>
          <Alert color="orange" variant="light" icon={<IconAlertTriangle size={18} />} title="SegAP warns">
            {warnings.map((w) => <Text key={w} size="sm">{w}</Text>)}
          </Alert>
        </Grid.Col>
      )}
      <Grid.Col span={{ base: 12, xl: 6 }}><Uplinks device={device} tel={tel} /></Grid.Col>
      <Grid.Col span={{ base: 12, xl: 6 }}><RadiosAndPorts tel={tel} config={config} /></Grid.Col>
      <Grid.Col span={{ base: 12, md: 6 }}><PlaceAndCard device={device} tel={tel} config={config} /></Grid.Col>
      {config && <Grid.Col span={{ base: 12, md: 6 }}><NotSwitchedOn device={device} tel={tel} config={config} /></Grid.Col>}
    </Grid>
  );
}
