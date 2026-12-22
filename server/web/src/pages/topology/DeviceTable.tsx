/*
 * Topology → the full list under the map: every phone, HaLow unit and device the map shows (the same site and
 * phone filters), with the columns chosen in Columns (kept in this browser) and an Excel-like filter on each:
 * on the text a cell shows, or on groups for numbers and times (battery, signal, ping, uptime, last seen).
 */
import { Badge, Group, Stack, Text, TextInput, useComputedColorScheme } from "@mantine/core";
import { IconBolt, IconDeviceLaptop, IconDeviceMobile, IconRouter, IconSearch } from "@tabler/icons-react";
import type { Topology, TopologyEdge, TopologyNode, UnitDetails } from "@segap/shared";
import { useMemo, useState } from "react";
import { useNavigate } from "react-router";
import { ColumnChooser, useColumnChoice } from "../../components/ColumnChooser";
import { type Column, DataTable, columnLabel } from "../../components/DataTable";
import { Empty, Mono, RelativeTime, SectionCard, useNow } from "../../components/common";
import { useSiteNames } from "../../components/filters";
import { DASH } from "../../lib/format";
import { isNoReply } from "../../lib/linkQuality";
import {
  BATTERY_ORDER,
  GPS_ORDER,
  HALOW_MODE_ORDER,
  KIND_ORDER,
  NETMAP_COLORS,
  PING_ORDER,
  SEEN_ORDER,
  SIGNAL_ORDER,
  STATUS_ORDER,
  UPTIME_ORDER,
  WEAK_DBM,
  type Scheme,
  batteryBucket,
  batteryLevel,
  chipText,
  nodeKindLabel,
  edgeText,
  formatUptime,
  gpsGroup,
  gpsLevel,
  gpsText,
  halowModeText,
  levelColor,
  linkColor,
  linkTypeLabel,
  parentEdges,
  pingBucket,
  seenBucket,
  signalBucket,
  statusText,
  uptimeBucket,
  uptimeNow,
  weakerSignal,
} from "../../lib/netmap";
import { matchesQuery } from "../../lib/sort";
import { IfaceChip } from "./cards";

/** A row of the table: a node of the topology and what the table shows of it. */
export interface TopoRow {
  n: TopologyNode;
  kind: string;
  status: ReturnType<typeof statusText>;
  edge: TopologyEdge | null;
  connection: string | null;
  connectedTo: string | null;
  phone: string | null;
  /** The signal as the map labels it ("-61/-58 dBm", one value for a device). */
  signalText: string;
  /** The value the Signal column sorts and groups by: a device's router's reading, else the weaker side. */
  signal: number | null;
  ping: string;
  role: string | null;
  details: UnitDetails | null;
  battery: number | null;
  charging: boolean;
  uptime: number | null;
  fw: string | null;
  board: string | null;
}

/** The table's rows: every node but the internet, in the topology's order. */
export function topologyRows(topo: Topology, now = Date.now()): TopoRow[] {
  const parents = parentEdges(topo);
  return topo.nodes
    .filter((n) => n.kind !== "internet")
    .map((n) => {
      const p = parents.get(n.id);
      const edge = p?.edge ?? null;
      const fromPhone = p?.from?.kind === "phone";
      const device = n.kind === "device";
      const text = edge ? edgeText(edge, { device, fromPhone }) : null;
      const details = n.unit?.details ?? null;
      const signal = edge ? (device ? (edge.apRssi ?? edge.upRssi ?? null) : weakerSignal(edge)) : null;
      return {
        n,
        kind: nodeKindLabel(n),
        status: statusText(n),
        edge,
        connection: edge ? linkTypeLabel(edge.kind, fromPhone, device) : null,
        connectedTo: p?.from?.label ?? null,
        phone: n.kind === "phone" ? n.label : n.viaPhone,
        signalText: text?.signal ?? "",
        signal,
        ping: text && edge && edge.kind !== "uplink" ? text.line2 : "",
        role: n.unit ? halowModeText(n.unit.halowMode ?? details?.ifs.find((i) => i.iface === "halow")?.role) : null,
        details,
        battery: n.unit ? (n.unit.batteryPct ?? details?.batteryPct ?? null) : (n.phone?.batteryPct ?? null),
        charging: !!n.phone?.charging,
        uptime: uptimeNow(details, n.online, now),
        fw: n.unit?.fw ?? (n.phone?.appVersion ? `${n.phone.platform === "openwrt" ? "SegAP" : "app"} ${n.phone.appVersion}` : null),
        board: n.unit?.board ?? n.phone?.model ?? null,
      };
    });
}

const KIND_ICON = { phone: IconDeviceMobile, unit: IconRouter, device: IconDeviceLaptop, internet: IconRouter } as const;

const dim = (text: string | null | undefined) =>
  text ? (
    <Text size="sm">{text}</Text>
  ) : (
    <Text size="sm" c="dimmed">
      {DASH}
    </Text>
  );

const STATUS_COLOR: Record<string, string> = { Online: "teal", Offline: "gray", Inactive: "gray" };

/** Where this browser keeps the table's columns (ColumnChooser). */
export const COLUMNS_KEY = "segap.topology.table.columns";
export const DEFAULT_COLUMNS = ["name", "kind", "status", "ip", "connection", "parent", "phone", "signal", "ping"];

function topoColumns(scheme: Scheme, siteName: (id: string | null) => string | null, now: number): Column<TopoRow>[] {
  const p = NETMAP_COLORS[scheme];
  return [
    {
      key: "name",
      header: "Name",
      render: (r) => {
        const Icon = r.n.kind === "phone" && r.n.phone?.platform === "openwrt" ? IconRouter : KIND_ICON[r.n.kind];
        return (
          <Group gap={6} wrap="nowrap">
            <Icon size={15} color={p.muted} style={{ flexShrink: 0 }} />
            <Text size="sm" fw={600} style={{ whiteSpace: "nowrap" }}>
              {r.n.label}
            </Text>
          </Group>
        );
      },
      sort: (r) => r.n.label,
      filter: (r) => r.n.label,
    },
    { key: "kind", header: "Kind", render: (r) => <Text size="sm">{r.kind}</Text>, sort: (r) => KIND_ORDER.indexOf(r.kind as (typeof KIND_ORDER)[number]), filter: (r) => r.kind, filterOrder: KIND_ORDER },
    {
      key: "status",
      header: "Status",
      render: (r) =>
        r.status ? (
          <Badge size="sm" variant="light" color={STATUS_COLOR[r.status]}>
            {r.status}
          </Badge>
        ) : (
          dim(null)
        ),
      sort: (r) => (r.status ? STATUS_ORDER.indexOf(r.status) : null),
      filter: (r) => r.status,
      filterOrder: STATUS_ORDER,
    },
    { key: "ip", header: "IP", render: (r) => (r.n.ip ? <Mono>{r.n.ip}</Mono> : dim(null)), sort: (r) => ipKey(r.n.ip), filter: (r) => r.n.ip },
    {
      key: "connection",
      header: "Connection",
      render: (r) =>
        r.connection && r.edge ? (
          <Group gap={6} wrap="nowrap">
            <span style={{ width: 12, height: 3, borderRadius: 2, background: linkColor(r.edge.kind, scheme), flexShrink: 0 }} />
            <Text size="sm" c={linkColor(r.edge.kind, scheme)} fw={600} style={{ whiteSpace: "nowrap" }}>
              {r.connection}
            </Text>
          </Group>
        ) : (
          dim(null)
        ),
      sort: (r) => r.connection,
      filter: (r) => r.connection,
    },
    { key: "parent", header: "Connected to", render: (r) => dim(r.connectedTo), sort: (r) => r.connectedTo, filter: (r) => r.connectedTo },
    { key: "phone", header: "Phone or router", render: (r) => dim(r.phone), sort: (r) => r.phone, filter: (r) => r.phone },
    {
      key: "signal",
      header: "Signal",
      render: (r) =>
        r.signalText ? (
          <Text size="sm" c={r.signal !== null && r.signal < WEAK_DBM ? p.warn : undefined} style={{ whiteSpace: "nowrap" }}>
            {r.signalText}
          </Text>
        ) : (
          dim(null)
        ),
      sort: (r) => r.signal,
      filter: (r) => signalBucket(r.signal),
      filterOrder: SIGNAL_ORDER,
    },
    {
      key: "ping",
      header: "Ping",
      render: (r) => {
        if (!r.ping || !r.edge) return dim(null);
        const t = edgeText(r.edge);
        return (
          <Text size="sm" c={levelColor(t.pingLevel, scheme)} style={{ whiteSpace: "nowrap" }}>
            {r.ping}
          </Text>
        );
      },
      sort: (r) => (!r.edge || !r.ping ? null : isNoReply(r.edge.loss) ? Number.MAX_SAFE_INTEGER : (r.edge.rttMs ?? null)),
      filter: (r) => (r.ping && r.edge ? pingBucket(r.edge) : null),
      filterOrder: PING_ORDER,
    },
    { key: "role", header: "HaLow role", render: (r) => dim(r.role), sort: (r) => r.role, filter: (r) => r.role, filterOrder: HALOW_MODE_ORDER },
    {
      key: "ifs",
      header: "Interfaces",
      render: (r) =>
        r.details && r.details.ifs.length > 0 ? (
          <Group gap={3} wrap="nowrap">
            {r.details.ifs.map((i) => (
              <IfaceChip key={`${i.iface}:${i.role}`} i={i} scheme={scheme} />
            ))}
          </Group>
        ) : (
          dim(null)
        ),
      sort: (r) => r.details?.ifs.map(chipText).join(", ") || null,
      filter: (r) => r.details?.ifs.map(chipText) ?? null,
    },
    {
      key: "battery",
      header: "Battery",
      render: (r) =>
        r.battery !== null ? (
          <Group gap={2} wrap="nowrap">
            <Text size="sm" c={levelColor(batteryLevel(r.battery), scheme)}>
              {Math.round(r.battery)}%
            </Text>
            {r.charging && <IconBolt size={13} aria-label="charging" />}
          </Group>
        ) : (
          dim(null)
        ),
      sort: (r) => r.battery,
      filter: (r) => batteryBucket(r.battery),
      filterOrder: BATTERY_ORDER,
    },
    {
      key: "gps",
      header: "GPS",
      render: (r) => {
        const gps = r.details?.gps ?? null;
        const t = gpsText(gps);
        return gps && t ? (
          <Text size="sm" c={levelColor(gpsLevel(gps), scheme)}>
            {t}
          </Text>
        ) : (
          dim(null)
        );
      },
      sort: (r) => gpsText(r.details?.gps ?? null),
      filter: (r) => gpsGroup(r.details?.gps),
      filterOrder: GPS_ORDER,
    },
    {
      key: "uptime",
      header: "Uptime",
      render: (r) => dim(r.uptime !== null ? formatUptime(r.uptime) : null),
      sort: (r) => r.uptime,
      filter: (r) => uptimeBucket(r.uptime),
      filterOrder: UPTIME_ORDER,
    },
    { key: "fw", header: "Firmware", render: (r) => dim(r.fw), sort: (r) => r.fw, filter: (r) => r.fw },
    { key: "board", header: "Board", render: (r) => dim(r.board), sort: (r) => r.board, filter: (r) => r.board },
    { key: "mac", header: "MAC", render: (r) => (r.n.mac ? <Mono>{r.n.mac}</Mono> : dim(null)), sort: (r) => r.n.mac, filter: (r) => r.n.mac },
    { key: "site", header: "Site", render: (r) => dim(siteName(r.n.siteId)), sort: (r) => siteName(r.n.siteId), filter: (r) => siteName(r.n.siteId) },
    {
      key: "lastSeen",
      header: "Last seen",
      render: (r) => (r.n.lastSeenAt ? <Text size="sm"><RelativeTime value={r.n.lastSeenAt} /></Text> : dim(null)),
      sort: (r) => (r.n.lastSeenAt ? Date.parse(r.n.lastSeenAt) : null),
      filter: (r) => seenBucket(r.n.lastSeenAt, now),
      filterOrder: SEEN_ORDER,
    },
  ];
}

/** An IPv4 address as a sortable key (numeric order), else the text. */
function ipKey(ip: string | null): string | null {
  if (!ip) return null;
  const m = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(ip);
  return m ? m.slice(1).map((x) => x.padStart(3, "0")).join(".") : ip;
}

export function TopologyTable({ topo }: { topo: Topology }) {
  const navigate = useNavigate();
  const scheme = useComputedColorScheme("light");
  const siteName = useSiteNames();
  const now = useNow(60_000);
  const [query, setQuery] = useState("");
  const all = useMemo(() => topologyRows(topo, now), [topo, now]);
  const rows = useMemo(
    () => all.filter((r) => matchesQuery(query, r.n.label, r.n.ip, r.n.mac, r.phone, r.connectedTo, r.kind)),
    [all, query],
  );
  const columns = topoColumns(scheme, siteName, now);
  const choice = useColumnChoice(COLUMNS_KEY, columns.map((c) => c.key), DEFAULT_COLUMNS);
  const shown = columns.filter((c) => choice.visible.includes(c.key));
  const open = (r: TopoRow) => {
    if (!r.n.refId) return;
    if (r.n.kind === "phone") navigate(`/devices/${r.n.refId}`);
    else if (r.n.kind === "unit") navigate(`/nodes/${r.n.refId}`);
  };
  const clickable = (r: TopoRow) => !!r.n.refId && (r.n.kind === "phone" || r.n.kind === "unit");

  return (
    <SectionCard
      title={
        <Group gap="xs">
          <Text fw={600} size="sm" tt="uppercase" c="dimmed" style={{ letterSpacing: 0.4 }}>
            On the map
          </Text>
          <Badge variant="light" color="gray">
            {all.length}
          </Badge>
        </Group>
      }
      actions={
        <Group gap="xs" wrap="wrap" justify="flex-end">
          <TextInput
            size="xs"
            w={{ base: 170, xs: 220 }}
            placeholder="Name, IP, MAC, phone or router"
            aria-label="Search name, IP, MAC, phone or router"
            leftSection={<IconSearch size={14} />}
            value={query}
            onChange={(e) => setQuery(e.currentTarget.value)}
          />
          <ColumnChooser columns={columns.map((c) => ({ key: c.key, label: columnLabel(c) }))} visible={choice.visible} onChange={choice.save} onReset={choice.reset} />
        </Group>
      }
    >
      <Stack gap="xs">
        <DataTable
          data={rows}
          rowKey={(r) => r.n.id}
          columns={shown}
          onRowClick={open}
          rowStyle={(r) => (clickable(r) ? undefined : { cursor: "default" })}
          minWidth={Math.max(900, shown.length * 120)}
          itemsName="rows"
          empty={<Empty title={all.length === 0 ? "Nothing to list" : "Nothing matches"}>{all.length === 0 ? "The list fills in with the map." : "Change the search."}</Empty>}
        />
      </Stack>
    </SectionCard>
  );
}
