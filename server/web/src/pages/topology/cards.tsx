/*
 * The topology map's cards, drawn like HaLowRouter's own network map: a unit shows its name, IP, how it is
 * connected (in the link's colour), a chip per interface (icon and colour by interface, label by role, struck
 * through when on but not working) and a hardware row (battery, GPS, uptime); a phone its battery and app; a
 * device how it is connected and its signal and ping. Offline units and phones, and inactive devices, are dimmed.
 */
import { Tooltip, useComputedColorScheme } from "@mantine/core";
import { IconBolt, IconDeviceLaptop, IconDeviceMobile, IconRouter, IconWorld } from "@tabler/icons-react";
import type { TopologyEdge, TopologyNode, UnitDetails, UnitInterface } from "@segap/shared";
import { Handle, type Node, type NodeProps, Position } from "@xyflow/react";
import type { CSSProperties, ReactNode } from "react";
import { useNow } from "../../components/common";
import {
  NETMAP_COLORS,
  type Scheme,
  batteryLevel,
  chipLabel,
  chipStruck,
  chipsShort,
  chipsTitle,
  edgeText,
  formatUptime,
  gpsLevel,
  gpsText,
  gpsTitle,
  ifaceColor,
  ifaceKind,
  levelColor,
  linkColor,
  linkType,
  linkTypeLabel,
  uptimeNow,
} from "../../lib/netmap";
import { NetIcon } from "./icons";

export const NODE_WIDTH = 188;

export interface TopoData extends Record<string, unknown> {
  node: TopologyNode;
  /** The edge into the node, and the kind of node it comes from. */
  link: { edge: TopologyEdge; fromKind: TopologyNode["kind"] | null } | null;
}
export type TopoNode = Node<TopoData, "topo">;

const MONO = "ui-monospace, SFMono-Regular, 'Cascadia Mono', Menlo, Consolas, monospace";

function cardStyle(opts: { scheme: Scheme; clickable: boolean; dimmed: boolean; accent?: boolean }): CSSProperties {
  const p = NETMAP_COLORS[opts.scheme];
  return {
    width: NODE_WIDTH,
    boxSizing: "border-box",
    padding: "7px 9px 8px",
    borderRadius: 8,
    border: `1px solid ${opts.accent ? p.accent : "var(--mantine-color-default-border)"}`,
    background: opts.accent ? p.accentBg : "var(--mantine-color-body)",
    color: "var(--mantine-color-text)",
    boxShadow: opts.scheme === "dark" ? "0 1px 3px rgba(0,0,0,.5)" : "0 1px 3px rgba(16,24,40,.12)",
    fontSize: 11,
    lineHeight: 1.35,
    cursor: opts.clickable ? "pointer" : "default",
    opacity: opts.dimmed ? 0.5 : 1,
    display: "flex",
    flexDirection: "column",
    gap: 3,
  };
}

const row: CSSProperties = { display: "flex", alignItems: "center", gap: 5, minWidth: 0 };
const truncate: CSSProperties = { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", minWidth: 0 };

function Handles({ children }: { children: ReactNode }) {
  return (
    <>
      <Handle type="target" position={Position.Top} style={{ opacity: 0 }} isConnectable={false} />
      {children}
      <Handle type="source" position={Position.Bottom} style={{ opacity: 0 }} isConnectable={false} />
    </>
  );
}

/** Name line: kind icon, the name, and a dot for online (green) or not (grey). */
function Header({ icon, label, online, scheme }: { icon: ReactNode; label: string; online: boolean | null; scheme: Scheme }) {
  const p = NETMAP_COLORS[scheme];
  return (
    <div style={row}>
      <span style={{ display: "flex", color: p.muted, flexShrink: 0 }}>{icon}</span>
      <span style={{ ...truncate, fontWeight: 700, fontSize: 12, flex: 1 }} title={label}>
        {label}
      </span>
      {online !== null && (
        <span
          aria-label={online ? "online" : "offline"}
          style={{ width: 7, height: 7, borderRadius: 7, flexShrink: 0, background: online ? p.wifi : p.muted, opacity: online ? 1 : 0.7 }}
        />
      )}
    </div>
  );
}

function Ip({ node, scheme }: { node: TopologyNode; scheme: Scheme }) {
  const text = node.ip ?? node.mac;
  if (!text) return null;
  return <div style={{ ...truncate, fontFamily: MONO, fontSize: 10.5, color: NETMAP_COLORS[scheme].muted }}>{text}</div>;
}

/** How the node is connected: a short bar and the link type in its colour ("USB", "HaLow", "router"). */
function Connection({ data, scheme, extra }: { data: TopoData; scheme: Scheme; extra?: string | null }) {
  if (!data.link) return null;
  const kind = data.link.edge.kind;
  const color = linkColor(kind, scheme);
  const t = linkType(kind);
  const label = linkTypeLabel(kind, data.link.fromKind === "phone", data.node.kind === "device");
  return (
    <div
      style={row}
      title={t !== "unknown" ? undefined : data.node.kind === "device" ? "How it is connected is not known" : "Reached through the phone; its HaLow parent is not known"}
    >
      <span style={{ width: 12, height: 3, borderRadius: 2, background: color, flexShrink: 0 }} />
      <span style={{ ...truncate, color, fontWeight: 600, flexShrink: 0 }}>{label}</span>
      {extra && <span style={{ ...truncate, color: NETMAP_COLORS[scheme].muted }}>· {extra}</span>}
    </div>
  );
}

/** One interface: icon and label in the interface's colour, struck through and dimmed when it is down. */
export function IfaceChip({ i, scheme, short = false }: { i: UnitInterface; scheme: Scheme; short?: boolean }) {
  const color = ifaceColor(i.iface, scheme);
  const kind = ifaceKind(i.iface);
  const struck = chipStruck(i);
  return (
    <span
      data-chip={`${i.iface}:${i.role}`}
      data-struck={struck ? "true" : undefined}
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: 2,
        padding: "1px 3px",
        borderRadius: 4,
        border: `1px solid ${color}55`,
        background: `${color}1a`,
        color,
        fontSize: 9,
        fontWeight: 700,
        lineHeight: "13px",
        flexShrink: 0,
        whiteSpace: "nowrap",
        textDecoration: struck ? "line-through" : undefined,
        opacity: struck ? 0.4 : 1,
      }}
    >
      {kind && <NetIcon name={kind} color={color} />}
      {chipLabel(i, short)}
    </span>
  );
}

export function ChipRow({ ifs, scheme, budget }: { ifs: UnitInterface[]; scheme: Scheme; budget?: number }) {
  const short = chipsShort(ifs, budget);
  return (
    <Tooltip label={chipsTitle(ifs)} withArrow multiline maw={260} withinPortal>
      <div style={{ display: "flex", gap: 3, flexWrap: "nowrap", overflow: "hidden" }}>
        {ifs.length === 0 ? (
          <span style={{ color: NETMAP_COLORS[scheme].muted }}>no interface on</span>
        ) : (
          ifs.map((i) => <IfaceChip key={`${i.iface}:${i.role}`} i={i} scheme={scheme} short={short} />)
        )}
      </div>
    </Tooltip>
  );
}

function HwItem({ icon, text, title, color, scheme }: { icon: "battery" | "gps" | "clock"; text: string; title: string; color?: string; scheme: Scheme }) {
  const c = color ?? NETMAP_COLORS[scheme].muted;
  return (
    <Tooltip label={title} withArrow withinPortal>
      <span style={{ display: "inline-flex", alignItems: "center", gap: 3, color: c, whiteSpace: "nowrap", fontSize: 10.5 }}>
        <NetIcon name={icon} color={c} />
        {text}
      </span>
    </Tooltip>
  );
}

/** Battery (red under 10 %, amber under 25 %), GPS (amber without a fix; hidden when GPS is off), uptime (while online). */
export function HardwareRow({ batteryPct, details, online, scheme, now }: { batteryPct: number | null; details: UnitDetails | null; online: boolean | null; scheme: Scheme; now: number }) {
  const items: ReactNode[] = [];
  if (batteryPct !== null && batteryPct !== undefined) {
    const pct = Math.round(batteryPct);
    items.push(<HwItem key="b" icon="battery" text={`${pct}%`} title={`Battery: ${pct}%`} color={levelColor(batteryLevel(pct), scheme)} scheme={scheme} />);
  }
  const gps = details?.gps ?? null;
  const g = gpsText(gps);
  if (gps && g) items.push(<HwItem key="g" icon="gps" text={g} title={gpsTitle(gps)} color={levelColor(gpsLevel(gps), scheme)} scheme={scheme} />);
  const up = uptimeNow(details, online, now);
  if (up !== null) items.push(<HwItem key="t" icon="clock" text={formatUptime(up)} title={`Up ${formatUptime(up)}`} scheme={scheme} />);
  if (items.length === 0) return null;
  return <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "nowrap", overflow: "hidden" }}>{items}</div>;
}

function UnitCard({ data, scheme }: { data: TopoData; scheme: Scheme }) {
  const now = useNow(60_000);
  const n = data.node;
  const u = n.unit;
  const details = u?.details ?? null;
  const online = n.online;
  return (
    <div style={cardStyle({ scheme, clickable: !!n.refId, dimmed: online === false })} data-kind="unit">
      <Header icon={<IconRouter size={14} />} label={n.label} online={online} scheme={scheme} />
      <Ip node={n} scheme={scheme} />
      <Connection data={data} scheme={scheme} extra={online === false ? "offline" : null} />
      {details ? (
        <ChipRow ifs={details.ifs} scheme={scheme} />
      ) : (
        <Tooltip label="Interfaces, battery, GPS and uptime show from HaLowRouter 1.8.1" withArrow multiline maw={240} withinPortal>
          <span style={{ color: NETMAP_COLORS[scheme].muted, fontSize: 10.5 }}>{u?.fw ? `fw ${u.fw}` : "firmware < 1.8.1"}</span>
        </Tooltip>
      )}
      <HardwareRow batteryPct={u?.batteryPct ?? details?.batteryPct ?? null} details={details} online={online} scheme={scheme} now={now} />
    </div>
  );
}

/** An ESP32 device's uplink in use, and its radios and ports with a network on them (struck through: not working). */
function EspRows({ ph, scheme }: { ph: NonNullable<TopologyNode["phone"]>; scheme: Scheme }) {
  const p = NETMAP_COLORS[scheme];
  const up = ph.uplinks?.find((u) => u.current);
  const seen = new Set<string>();
  const on = (ph.segments ?? []).filter((s) => !seen.has(s.on) && seen.add(s.on));
  const short = (name: string) => (name === "radio0" ? "own radio" : name.startsWith("wifi:") ? "Wi-Fi" : name.startsWith("halow:") ? "HaLow" : name === "eth" ? "ETH" : "USB");
  const title = (ph.segments ?? []).map((s) => `${s.ssid ?? s.group} on ${short(s.on)}: ${s.cidr}${s.problem ? ` (${s.problem})` : ""}`).join("\n");
  return (
    <>
      {ph.uplinks && <div style={{ ...truncate, fontSize: 10.5, color: up ? p.wifi : p.muted }}>{up ? `internet: ${up.label ?? up.name}` : "no internet"}</div>}
      {on.length > 0 && (
        <div title={title} style={{ ...truncate, fontSize: 10.5, color: p.muted }}>
          {on.map((s, i) => <span key={s.on} style={{ textDecoration: s.up === false ? "line-through" : undefined }}>{i > 0 && " · "}{short(s.on)}</span>)}
        </div>
      )}
    </>
  );
}

function PhoneCard({ data, scheme }: { data: TopoData; scheme: Scheme }) {
  const n = data.node;
  const ph = n.phone;
  const p = NETMAP_COLORS[scheme];
  const pct = ph?.batteryPct ?? null;
  return (
    <div style={cardStyle({ scheme, clickable: !!n.refId, dimmed: n.online === false, accent: true })} data-kind="phone" data-platform={ph?.platform ?? "android"}>
      <Header icon={ph?.platform === "openwrt" ? <IconRouter size={14} /> : <IconDeviceMobile size={14} />} label={n.label} online={n.online} scheme={scheme} />
      <Ip node={n} scheme={scheme} />
      <div style={{ display: "flex", gap: 8, alignItems: "center", color: p.muted, fontSize: 10.5, whiteSpace: "nowrap" }}>
        <span style={{ color: n.online ? p.wifi : p.muted, fontWeight: 600 }}>{n.online ? "online" : "offline"}</span>
        {pct !== null && (
          <span
            title={`Battery: ${Math.round(pct)}%${ph?.charging ? ", charging" : ""}`}
            style={{ display: "inline-flex", alignItems: "center", gap: 3, color: levelColor(batteryLevel(pct), scheme) ?? p.muted }}
          >
            <NetIcon name="battery" color="currentColor" />
            {Math.round(pct)}%{ph?.charging && <IconBolt size={10} aria-label="charging" />}
          </span>
        )}
        {ph?.appVersion && (
          <span title={ph.model ?? undefined}>
            {ph.platform === "openwrt" ? "router · SegAP" : "app"} {ph.appVersion}
          </span>
        )}
      </div>
      {ph && <EspRows ph={ph} scheme={scheme} />}
    </div>
  );
}

function DeviceCard({ data, scheme }: { data: TopoData; scheme: Scheme }) {
  const n = data.node;
  const p = NETMAP_COLORS[scheme];
  const e = data.link?.edge;
  const t = e ? edgeText(e, { device: true, fromPhone: data.link?.fromKind === "phone" }) : null;
  return (
    <div style={cardStyle({ scheme, clickable: false, dimmed: n.online === false })} data-kind="device">
      <Header icon={<IconDeviceLaptop size={14} />} label={n.label} online={n.online} scheme={scheme} />
      <Ip node={n} scheme={scheme} />
      <Connection data={data} scheme={scheme} extra={n.online === false ? "inactive" : null} />
      {t && (t.signal || t.line2) && (
        <div style={{ ...truncate, fontSize: 10.5, color: p.muted }}>
          {t.signal && <span style={{ color: levelColor(t.signalLevel, scheme) }}>{t.signal}</span>}
          {t.signal && t.line2 && " · "}
          {t.line2 && <span style={{ color: levelColor(t.pingLevel, scheme) }}>{t.line2}</span>}
        </div>
      )}
    </div>
  );
}

function InternetCard({ scheme }: { scheme: Scheme }) {
  const p = NETMAP_COLORS[scheme];
  return (
    <div style={{ width: NODE_WIDTH, display: "flex", justifyContent: "center" }} data-kind="internet">
      <div
        style={{
          display: "inline-flex",
          alignItems: "center",
          gap: 6,
          padding: "5px 12px",
          borderRadius: 999,
          border: "1px solid var(--mantine-color-default-border)",
          background: "var(--mantine-color-body)",
          color: p.muted,
          fontSize: 12,
          fontWeight: 600,
        }}
      >
        <IconWorld size={14} />
        Internet
      </div>
    </div>
  );
}

export function TopoNodeView({ data }: NodeProps<TopoNode>) {
  const scheme = useComputedColorScheme("light");
  const kind = data.node.kind;
  return (
    <Handles>
      {kind === "unit" ? (
        <UnitCard data={data} scheme={scheme} />
      ) : kind === "phone" ? (
        <PhoneCard data={data} scheme={scheme} />
      ) : kind === "device" ? (
        <DeviceCard data={data} scheme={scheme} />
      ) : (
        <InternetCard scheme={scheme} />
      )}
    </Handles>
  );
}
