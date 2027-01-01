import { Anchor, Badge, Grid, Group, Stack, Text } from "@mantine/core";
import { IconAlertTriangle } from "@tabler/icons-react";
import type { LoginHolder, NodeSummary } from "@segap/shared";
import { lazy, Suspense, useMemo } from "react";
import { Link } from "react-router";
import { type NodeDetail, useNodes } from "../../api/hooks";
import { useRole } from "../../auth/roles";
import { DataTable } from "../../components/DataTable";
import { Empty, Hint, KeyValue, LinkText, Mono, RelativeTime, SectionCard, SignalText } from "../../components/common";
import {
  DASH,
  formatBytes,
  formatDateTime,
  formatDbm,
  formatDuration,
  formatLatLon,
  formatMs,
  formatPct,
  formatTemp,
  formatVolts,
  osmLink,
} from "../../lib/format";
import { type BoardStatus, halowStateText, ifaceName, parseBoardDevice, parseBoardStatus } from "../../lib/halowStatus";
import { positionText } from "../../lib/position";
import { isNoReply } from "../../lib/linkQuality";
import { NodeBattery } from "./NodesPage";
import { NodeManagement } from "./NodeManagement";
import { ApprovalBadge } from "./NodeTrust";

// Global config's card (and its helpers) loads with the overview, not with the app.
const NodeSetCard = lazy(() => import("./NodeSetCard").then((m) => ({ default: m.NodeSetCard })));

function yesNo(v: boolean | null | undefined, yes = "yes", no = "no"): string {
  return v === null || v === undefined ? DASH : v ? yes : no;
}

function StatusCards({ s }: { s: BoardStatus }) {
  const h = s.halow;
  return (
    <>
      <Grid.Col span={{ base: 12, md: 6, xl: 4 }}>
        <SectionCard title="System">
          <KeyValue
            items={[
              ["Hostname", s.hostname ?? DASH],
              ["Firmware", s.fw ? `${s.fw}${s.board ? ` · ${s.board.toUpperCase()}` : ""}${s.backend ? ` · ${s.backend}` : ""}` : DASH],
              ["Uptime", formatDuration(s.uptimeS)],
              ["Local time", s.timeS ? formatDateTime(s.timeS * 1000) : "not synced"],
              ["Free heap", s.heapFree !== null ? `${formatBytes(s.heapFree)}${s.heapMin !== null ? ` (min ${formatBytes(s.heapMin)})` : ""}` : DASH],
              s.psramFree !== null ? ["Free PSRAM", formatBytes(s.psramFree)] : null,
              ["Chip temp", formatTemp(s.tempC)],
              ["Last reset", s.resetReason ?? DASH],
            ]}
          />
          {s.configWarning && (
            <Group gap={6} mt="xs" wrap="nowrap" align="flex-start">
              <IconAlertTriangle size={16} color="var(--mantine-color-orange-6)" style={{ flexShrink: 0 }} />
              <Text size="sm" c="orange">
                {s.configWarning}
              </Text>
            </Group>
          )}
        </SectionCard>
      </Grid.Col>
      <Grid.Col span={{ base: 12, md: 6, xl: 4 }}>
        <SectionCard title="HaLow">
          {h ? (
            <KeyValue
              items={[
                ["Mode", <Badge key="m" variant="light" size="sm">{h.mode ?? "?"}</Badge>],
                ["Status", halowStateText(h)],
                h.error ? ["Error", <Text key="e" size="sm" c="red">{h.error}</Text>] : null,
                h.ssid ? [h.mode?.startsWith("mesh") ? "Mesh ID" : "SSID", h.ssid] : null,
                h.channel ? ["Channel", `ch ${h.channel}${h.bwMhz ? ` / ${h.bwMhz} MHz` : ""}${h.freqKhz ? ` @ ${(h.freqKhz / 1000).toFixed(1)} MHz` : ""}`] : null,
                h.rssi !== null ? ["Signal", `${formatDbm(h.rssi)}${h.noise !== null ? ` (noise ${h.noise})` : ""}`] : null,
                h.bssid ? ["BSSID", <Mono key="b">{h.bssid}</Mono>] : null,
                h.ip ? ["IP", h.ip] : null,
                h.stations !== null ? ["Stations", h.stations] : null,
                h.peers !== null ? ["Mesh peers", h.peers] : null,
                h.region ? ["Region", h.region] : null,
                h.mac ? ["MAC", <Mono key="mac">{h.mac}</Mono>] : null,
              ]}
            />
          ) : (
            <Text size="sm" c="dimmed">No HaLow status.</Text>
          )}
        </SectionCard>
      </Grid.Col>
      <Grid.Col span={{ base: 12, md: 6, xl: 4 }}>
        <SectionCard title="Uplink and LANs">
          <Stack gap="sm">
            {s.wan && (
              <KeyValue
                items={[
                  ["Uplink", `${ifaceName(s.wan.iface)}${s.wan.multi ? " (several)" : ""}`],
                  ["Status", s.wan.iface === "none" ? "no uplink configured" : yesNo(s.wan.up, "connected", `down${s.wan.downS ? ` for ${formatDuration(s.wan.downS)}` : ""}`)],
                  ["Address", s.wan.ip ? `${s.wan.ip}${s.wan.mask ? ` / ${s.wan.mask}` : ""}` : DASH],
                  ["Gateway", s.wan.gw ?? DASH],
                  ["DNS", s.wan.dns.join(", ") || DASH],
                  s.wan.proto ? ["Protocol", s.wan.proto] : null,
                ]}
              />
            )}
            {s.lans.length > 0 && (
              <Stack gap={2}>
                {s.lans.map((l, i) => (
                  <Group key={i} gap={6} wrap="nowrap">
                    <Badge size="xs" variant="dot" color={l.up ? "teal" : "gray"} w={86}>
                      {ifaceName(l.iface)}
                    </Badge>
                    <Text size="sm" ff="monospace">
                      {l.ip}/{l.mask}
                    </Text>
                    <Text size="xs" c="dimmed">
                      {l.dhcp ? "DHCP" : "no DHCP"}
                      {l.nat ? " · NAT" : ""}
                    </Text>
                  </Group>
                ))}
              </Stack>
            )}
            {s.wifi && s.wifi.mode && s.wifi.mode !== "off" && (
              <Text size="sm">
                Wi-Fi {s.wifi.mode}
                {s.wifi.apSsid ? ` · AP "${s.wifi.apSsid}"` : ""}
                {s.wifi.clients !== null ? ` · ${s.wifi.clients} client${s.wifi.clients === 1 ? "" : "s"}` : ""}
                {s.wifi.staSsid ? ` · uplink "${s.wifi.staSsid}" ${yesNo(s.wifi.staConnected, "connected", "not connected")}` : ""}
              </Text>
            )}
            {s.eth && s.eth.mode && s.eth.mode !== "off" && (
              <Text size="sm">
                Ethernet {s.eth.mode} · {s.eth.present === false ? "chip not detected" : yesNo(s.eth.link, `link ${s.eth.speed ?? "?"} Mbps`, "no link")}
              </Text>
            )}
            {s.usb && s.usb.mode && s.usb.mode !== "off" && (
              <Text size="sm">
                USB {s.usb.mode} · {s.usb.error ?? (s.usb.paused ? `paused (${s.usb.paused})` : yesNo(s.usb.link, "connected", "not connected"))}
                {s.usb.ip ? ` · ${s.usb.ip}` : ""}
              </Text>
            )}
          </Stack>
        </SectionCard>
      </Grid.Col>
    </>
  );
}

function PositionCard({ node }: { node: NodeSummary }) {
  const p = node.position;
  return (
    <SectionCard
      title="Position"
      actions={
        <Anchor component={Link} to={`/nodes/${node.id}/location`} size="sm">
          Map and track →
        </Anchor>
      }
    >
      <KeyValue
        items={[
          [
            "Current",
            p ? (
              <Anchor key="p" href={osmLink(p.lat, p.lon)} target="_blank" rel="noopener noreferrer" size="sm">
                {formatLatLon(p.lat, p.lon)}
              </Anchor>
            ) : (
              <Text key="p" size="sm" c="dimmed">unknown</Text>
            ),
          ],
          p ? ["Source", positionText(p)] : null,
          p ? ["As of", <RelativeTime key="a" value={p.at} />] : null,
          ["Fixed position", node.fixedPosition ? formatLatLon(node.fixedPosition.lat, node.fixedPosition.lon) : "not set"],
        ]}
      />
      {!p && <Hint>Set a fixed position on the Location tab (click on the map), or give the unit a GPS fix.</Hint>}
    </SectionCard>
  );
}

const HOW: Record<LoginHolder["how"], string> = { click: "an admin gave it", marked: "the device gets logins by itself", approved: "an admin approved the device", prepared: "the device set it over USB",
  used: "the server reached the unit through it" };

/** Admins: which devices know the unit's login. One that has a new login since isn't a problem any more. */
function LoginHolders({ holders }: { holders: LoginHolder[] }) {
  return (
    <SectionCard title="Who knows its login">
      <Stack gap="xs">
        {holders.map((h) => (
          <Stack key={h.deviceId} gap={0}>
            <Group gap={6}>
              {h.removed ? <Text size="sm">{h.deviceName}</Text> : <Anchor component={Link} to={`/devices/${h.deviceId}`} size="sm">{h.deviceName}</Anchor>}
              {h.removed && <Badge size="xs" color={h.renewedAt ? "gray" : "red"} variant="light">removed</Badge>}
            </Group>
            <Text size="xs" c="dimmed">since <RelativeTime value={h.since} />, {HOW[h.how]}{h.renewedAt && <>; the unit has a new login since <RelativeTime value={h.renewedAt} /></>}</Text>
          </Stack>
        ))}
        {holders.some((h) => h.removed && !h.renewedAt) && <Hint>A removed device still knows the login: give the unit a new password (Actions, or its own page).</Hint>}
      </Stack>
    </SectionCard>
  );
}

export function NodeOverview({ detail }: { detail: NodeDetail }) {
  const n = detail.node;
  const { isAdmin } = useRole();
  const status = useMemo(() => parseBoardStatus(detail.status), [detail.status]);
  const devices = useMemo(() => detail.devices.map(parseBoardDevice).filter((x) => x !== null), [detail.devices]);
  const all = useNodes();
  const parent = n.parentId ? all.data?.find((x) => x.id === n.parentId) : undefined;

  return (
    <Stack gap="md">
      <Grid gap="md">
        <Grid.Col span={{ base: 12, md: 6, xl: 4 }}>
          <SectionCard title="Link">
            <KeyValue
              items={[
                ["Link", <LinkText key="l" link={n.link} empty="no link data" />],
                n.link ? ["Kind", n.link.kind] : null,
                n.link ? ["Signal remote/AP", `${formatDbm(n.link.upRssi)} / ${formatDbm(n.link.apRssi)}`] : null,
                n.link ? ["Ping", isNoReply(n.link.loss) ? "no reply" : `${formatMs(n.link.rttMs)}${n.link.loss !== null ? ` · ${formatPct(n.link.loss)} loss` : ""}`] : null,
                n.link ? ["Measured", <RelativeTime key="m" value={n.link.at} />] : null,
                [
                  "AP / parent",
                  n.parentId ? (
                    <Anchor key="p" component={Link} to={`/nodes/${n.parentId}`} size="sm">
                      {parent?.name ?? n.parentId}
                    </Anchor>
                  ) : (
                    DASH
                  ),
                ],
                [
                  "Via device",
                  n.via ? (
                    <Group key="v" gap={6} wrap="nowrap">
                      <Anchor component={Link} to={`/devices/${n.via.deviceId}`} size="sm">
                        {n.via.deviceName}
                        {n.usbAttached ? " (on its USB)" : ""}
                      </Anchor>
                      <ApprovalBadge node={n} />
                    </Group>
                  ) : (
                    DASH
                  ),
                ],
              ]}
            />
          </SectionCard>
        </Grid.Col>
        <Grid.Col span={{ base: 12, md: 6, xl: 4 }}>
          <SectionCard title="Unit">
            <KeyValue
              items={[
                ["Factory MAC", <Mono key="f">{n.factoryMac ?? DASH}</Mono>],
                ["HaLow MAC", <Mono key="h">{n.halowMac ?? DASH}</Mono>],
                ["Address", n.ip ?? DASH],
                ["Board", [n.board?.toUpperCase(), n.backend].filter(Boolean).join(" · ") || DASH],
                ["Firmware", n.fw ?? DASH],
                ["Battery", <NodeBattery key="b" battery={n.battery} />],
                ["Temperature", formatTemp(n.temperatureC)],
                ["Status as of", <RelativeTime key="s" value={detail.statusAt} />],
              ]}
            />
          </SectionCard>
        </Grid.Col>
        <Grid.Col span={{ base: 12, xl: 4 }}>
          <PositionCard node={n} />
        </Grid.Col>
        <Grid.Col span={{ base: 12, md: 6, xl: 4 }}>
          <NodeManagement node={n} />
        </Grid.Col>
        <Grid.Col span={{ base: 12, md: 6, xl: 4 }}>
          <Suspense fallback={null}>
            <NodeSetCard nodeId={n.id} />
          </Suspense>
        </Grid.Col>
        {isAdmin && !!detail.loginHolders?.length && (
          <Grid.Col span={{ base: 12, md: 6, xl: 4 }}>
            <LoginHolders holders={detail.loginHolders} />
          </Grid.Col>
        )}
        {status ? (
          <StatusCards s={status} />
        ) : (
          <Grid.Col span={12}>
            <SectionCard title="Board status">
              <Text size="sm" c="dimmed">
                {n.manageable
                  ? "No status from the board yet. It arrives with the phone's next telemetry."
                  : "A read-only unit reports no full status; its link and devices come from the network's client list."}
              </Text>
            </SectionCard>
          </Grid.Col>
        )}
        {status?.battery?.enabled && (
          <Grid.Col span={{ base: 12, md: 6 }}>
            <SectionCard title="Battery">
              <KeyValue
                items={[
                  ["State", status.battery.state ?? DASH],
                  ["Charge", status.battery.pct !== null ? `about ${formatPct(status.battery.pct)}` : DASH],
                  ["Voltage", formatVolts(status.battery.voltage)],
                ]}
              />
            </SectionCard>
          </Grid.Col>
        )}
        {status?.gps?.enabled && (
          <Grid.Col span={{ base: 12, md: 6 }}>
            <SectionCard title="GPS">
              <KeyValue
                items={[
                  ["State", status.gps.fix ? `${(status.gps.fixType ?? "").toUpperCase()} fix` : (status.gps.state ?? "no fix")],
                  status.gps.lat !== null && status.gps.lon !== null
                    ? [
                        status.gps.fix ? "Position" : "Last position",
                        <Anchor key="p" href={osmLink(status.gps.lat, status.gps.lon)} target="_blank" rel="noopener noreferrer" size="sm">
                          {formatLatLon(status.gps.lat, status.gps.lon)}
                        </Anchor>,
                      ]
                    : null,
                  status.gps.altM !== null ? ["Altitude", `${status.gps.altM.toFixed(0)} m`] : null,
                  status.gps.speedKmh !== null && status.gps.speedKmh >= 1 ? ["Moving", `${status.gps.speedKmh.toFixed(1)} km/h`] : null,
                  status.gps.satsUsed !== null ? ["Satellites", `${status.gps.satsUsed} used / ${status.gps.satsView ?? "?"} in view`] : null,
                  status.gps.fixAgeS !== null && !status.gps.fix ? ["Fix age", formatDuration(status.gps.fixAgeS)] : null,
                ]}
              />
            </SectionCard>
          </Grid.Col>
        )}
      </Grid>

      <SectionCard title={`Devices attached (${devices.length})`} p="xs">
        <DataTable
          data={devices}
          rowKey={(d) => `${d.mac}|${d.iface ?? ""}`}
          minWidth={760}
          initialSort={{ key: "host", dir: "asc" }}
          empty={<Empty title="No devices attached">Devices on this unit's LANs (HaLow, Wi-Fi, Ethernet, USB) show up here.</Empty>}
          columns={[
            {
              key: "host",
              header: "Device",
              render: (d) => (
                <Group gap={6} wrap="nowrap">
                  <Text size="sm" fw={500}>
                    {d.host ?? d.ip ?? d.mac}
                  </Text>
                  {d.kind === "router" && <Badge size="xs" variant="light">router</Badge>}
                </Group>
              ),
              sort: (d) => d.host ?? d.ip ?? d.mac,
            },
            { key: "mac", header: "MAC", render: (d) => <Mono>{d.mac}</Mono>, sort: (d) => d.mac },
            { key: "ip", header: "IP", render: (d) => <Mono>{d.ip ?? DASH}</Mono>, sort: (d) => d.ip },
            { key: "iface", header: "Connection", render: (d) => ifaceName(d.iface), sort: (d) => d.iface },
            { key: "rssi", header: "Signal", render: (d) => <SignalText rssi={d.rssi} />, sort: (d) => d.rssi },
            {
              key: "ping",
              header: "Ping",
              render: (d) =>
                isNoReply(d.loss) ? (
                  <Text size="sm" c="red">no reply</Text>
                ) : d.rttMs !== null ? (
                  <Text size="sm">
                    {formatMs(d.rttMs)}
                    {d.loss ? ` · ${formatPct(d.loss)} loss` : ""}
                  </Text>
                ) : (
                  DASH
                ),
              sort: (d) => (isNoReply(d.loss) ? 1e9 : d.rttMs),
            },
            {
              key: "seen",
              header: "Last seen",
              render: (d) => (d.lastSeenS === null ? DASH : d.lastSeenS < 5 ? "just now" : `${formatDuration(d.lastSeenS)} ago`),
              sort: (d) => d.lastSeenS,
            },
          ]}
        />
      </SectionCard>
    </Stack>
  );
}
