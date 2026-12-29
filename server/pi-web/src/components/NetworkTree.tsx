/* The map as a tree: the Pi, its networks with their devices, and each HaLow board with the units and devices it sees. */
import { Text } from "@mantine/core";
import type { ReactNode } from "react";
import type { DeviceRow } from "../lib/devices";
import { modeName } from "../lib/boards";
import type { HalowUnit, LinkStatus, Status } from "../types";

function Item({ name, note, children }: { name: string; note?: string; children?: ReactNode }) {
  return (
    <li>
      <Text span size="sm" fw={children ? 600 : 400}>
        {name}
      </Text>
      {note && (
        <Text span size="xs" c="dimmed">
          {"  "}
          {note}
        </Text>
      )}
      {children && <ul>{children}</ul>}
    </li>
  );
}

const note = (...parts: (string | false | null | undefined)[]) => parts.filter(Boolean).join(" · ");
const Device = ({ r }: { r: DeviceRow }) => <Item name={r.name || "No name"} note={note(r.ip || r.mac, r.rssi !== null && `${r.rssi} dBm`, !r.active && "not active")} />;

/** The units below their parent; one whose parent is not in the list is at the top. Each is drawn once. */
function unitTree(link: LinkStatus, devices: readonly DeviceRow[]): ReactNode[] {
  const units = link.board?.units ?? [];
  const names = new Set(units.map((u) => u.name));
  const drawn = new Set<string>();
  const draw = (u: HalowUnit): ReactNode => {
    drawn.add(u.name);
    const below = units.filter((x) => x.parent === u.name && !drawn.has(x.name));
    const own = devices.filter((d) => d.kind === "halow" && d.networkId === link.id && d.unit === u.name);
    return (
      <Item key={u.name} name={`${u.name}${u.self ? " (this board)" : ""}`} note={note(u.ip, u.upRssi !== undefined && `${u.upRssi} dBm`, u.upRttMs !== undefined && `${u.upRttMs} ms`)}>
        {below.length + own.length > 0 && [...below.filter((x) => !drawn.has(x.name)).map(draw), ...own.map((r) => <Device key={r.key} r={r} />)]}
      </Item>
    );
  };
  const top = units.filter((u) => !u.parent || !names.has(u.parent) || u.parent === u.name).map(draw);
  return [...top, ...units.filter((u) => !drawn.has(u.name)).map(draw)];
}

export function NetworkTree({ status, rows }: { status: Status; rows: readonly DeviceRow[] }) {
  const wifi = rows.filter((r) => r.kind === "wifi");
  const links = status.usb?.links ?? [];
  return (
    <div className="segap-tree">
      <ul>
        <Item name="This Pi">
          {status.groups.map((g) => {
            const own = wifi.filter((r) => r.networkId === g.id);
            return (
              <Item key={g.id} name={g.name} note={note("network", g.subnet, !g.up && "down", own.length === 0 && "no devices")}>
                {own.length > 0 && own.map((r) => <Device key={r.key} r={r} />)}
              </Item>
            );
          })}
          {links.map((l) => {
            const units = unitTree(l, rows);
            return (
              <Item key={l.id} name={l.name || l.id} note={note("HaLow board", modeName(l.mode), l.state !== "up" && "not connected")}>
                {units.length > 0 && units}
              </Item>
            );
          })}
          {status.groups.length + links.length === 0 && (
            <li>
              <Text size="sm" c="dimmed">
                {status.state === "running" ? "No networks." : "SegAP is stopped."}
              </Text>
            </li>
          )}
        </Item>
      </ul>
    </div>
  );
}
