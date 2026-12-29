import { Anchor, Badge, Button, Grid, Group, Paper, Select, SimpleGrid, Stack, Switch, Text, Tooltip } from "@mantine/core";
import { modals } from "@mantine/modals";
import { IconAlertTriangle, IconExternalLink, IconPlayerPlay, IconPlayerStop, IconUsb } from "@tabler/icons-react";
import type { DeviceDetail, DeviceSummary } from "@segap/shared";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { lazy, Suspense, useMemo } from "react";
import { Link } from "react-router";
import { api, seg } from "../../api/client";
import { notifySuccess } from "../../api/errors";
import { qk, useDeviceConfig } from "../../api/hooks";
import { useRole } from "../../auth/roles";
import { DataTable } from "../../components/DataTable";
import { EngineBadge, Empty, InfoAlert, KeyValue, Mono, OnlineBadge, RelativeTime, SectionCard, SignalText } from "../../components/common";
import { boardSummary, halowStateText, ifaceName } from "../../lib/halowStatus";
import {
  DASH,
  formatBytes,
  formatDateTime,
  formatDbm,
  formatDuration,
  formatKbps,
  formatLatLon,
  formatPct,
  formatRate,
  formatTemp,
  formatVolts,
  osmLink,
} from "../../lib/format";
import { networkCidr } from "../../lib/ipv4";
import { type PhoneConfig, readPhoneConfig, syncedProfiles } from "../../lib/phoneConfig";
import { type DeviceTelemetry, type HotspotClient, type Rc32Link, USB_MODE_LABELS, parseDeviceTelemetry } from "../../lib/telemetry";
import { BatteryText } from "./DevicesPage";
import { AccessBadges } from "./config/shared";
import { deviceNoun, isRouter } from "../../components/deviceType";
import { RadiosAndUplinks, RouterCard, TailscaleNodesCard } from "./RouterOverview";
import { RouterSoftwareCard } from "./RouterSoftware";
import { DeviceAclCard } from "./DeviceAclCard";
import { LinuxPasswordsCard, type SetLinuxPassword } from "./LinuxPasswords";
import { AddressPlanLine } from "../addressing/AddressPlanLine";
import { ROUTER_USB_MODE_LABELS } from "../../lib/telemetry";

// Global config's card (and its helpers) loads with the overview, not with the app.
const DeviceSetCard = lazy(() => import("./DeviceSetCard").then((m) => ({ default: m.DeviceSetCard })));

function offlineTip(online: boolean, noun: "phone" | "router" = "phone"): string | undefined {
  return online ? undefined : `The ${noun} is offline: actions need it connected to the server.`;
}

function HotspotCard({ device, tel, config }: { device: DeviceSummary; tel: DeviceTelemetry; config: PhoneConfig | null }) {
  const qc = useQueryClient();
  const { isOperator } = useRole();
  const engine = tel.engine;
  const state = engine?.state ?? device.engine?.state ?? null;
  const running = state === "RUNNING" || state === "STARTING";
  const profiles = config ? syncedProfiles(config).profiles : [];
  const activeId = engine?.profileId ?? device.engine?.profileId ?? config?.activeProfile ?? null;
  const noun = deviceNoun(device);

  const refresh = () => {
    void qc.invalidateQueries({ queryKey: qk.device(device.id) });
    void qc.invalidateQueries({ queryKey: qk.deviceConfigAll(device.id) });
    void qc.invalidateQueries({ queryKey: qk.deviceHistory(device.id) });
  };

  const hotspot = useMutation({
    mutationFn: (action: "start" | "stop") => api.post<{ state: string }>(`/devices/${seg(device.id)}/hotspot`, { action }),
    onSuccess: (r, action) => {
      notifySuccess(`Hotspot ${action === "start" ? "started" : "stopped"}: ${r.state.toLowerCase()}.`);
      refresh();
    },
  });
  const profile = useMutation({
    mutationFn: (profileId: string) => api.post(`/devices/${seg(device.id)}/profile`, { profileId }),
    onSuccess: () => {
      notifySuccess(running ? "Profile changed: the hotspot restarts with its settings." : "Profile changed: it is used at the next start.");
      refresh();
    },
  });

  const chooseProfile = (id: string | null) => {
    if (!id || id === activeId) return;
    const p = profiles.find((x) => x.id === id);
    modals.openConfirmModal({
      title: `Use profile "${p?.name ?? id}"?`,
      children: (
        <Text size="sm">
          {running
            ? "The hotspot is running: it restarts with this profile's Wi-Fi name, channel and radio settings. Connected devices drop off briefly."
            : "The hotspot uses this profile at its next start."}
        </Text>
      ),
      labels: { confirm: "Use this profile", cancel: "Cancel" },
      onConfirm: () => profile.mutate(id),
    });
  };

  const stop = () =>
    modals.openConfirmModal({
      title: "Stop the hotspot?",
      children: <Text size="sm">Every device on the {noun}'s networks loses its connection until the hotspot is started again.</Text>,
      labels: { confirm: "Stop hotspot", cancel: "Cancel" },
      confirmProps: { color: "red" },
      onConfirm: () => hotspot.mutate("stop"),
    });

  return (
    <SectionCard
      title={noun === "router" ? "SegAP Wi-Fi" : "Hotspot"}
      actions={
        isOperator && (
          <Tooltip label={offlineTip(device.online, noun)} disabled={device.online} withArrow>
            <Group gap={6}>
              {running ? (
                <Button size="xs" color="red" variant="light" leftSection={<IconPlayerStop size={14} />} onClick={stop} loading={hotspot.isPending} disabled={!device.online}>
                  Stop
                </Button>
              ) : (
                <Button size="xs" leftSection={<IconPlayerPlay size={14} />} onClick={() => hotspot.mutate("start")} loading={hotspot.isPending} disabled={!device.online}>
                  Start
                </Button>
              )}
            </Group>
          </Tooltip>
        )
      }
    >
      <Stack gap="sm">
        <KeyValue
          items={[
            ["State", <EngineBadge key="s" state={state} />],
            engine?.reason && state === "FAILED" ? ["Reason", <Text key="r" size="sm" c="red">{engine.reason}</Text>] : null,
            ["Engine", engine?.backend ?? device.engine?.backend ?? DASH],
            ["Wi-Fi name", engine?.ssid ?? device.engine?.ssid ?? DASH],
            [
              "Channel",
              (engine?.channel ?? device.engine?.channel)
                ? `${engine?.channel ?? device.engine?.channel}${engine?.frequencyMhz ? ` · ${engine.frequencyMhz} MHz` : ""}`
                : DASH,
            ],
            engine?.iface ? ["Interface", `${engine.iface}${engine.upstream ? ` → ${engine.upstream}` : ""}`] : null,
          ]}
        />
        <Select
          label="Profile in use"
          description={isOperator ? "The hotspot settings it runs; edit profiles under Configuration." : undefined}
          data={profiles.map((p) => ({ value: p.id, label: p.name }))}
          value={activeId}
          onChange={chooseProfile}
          disabled={!isOperator || !device.online || profiles.length === 0 || profile.isPending}
          placeholder={config ? "No profiles" : "Loading…"}
          allowDeselect={false}
        />
      </Stack>
    </SectionCard>
  );
}

function NetworksCard({ device, config, clients }: { device: DeviceSummary; config: PhoneConfig | null; clients: HotspotClient[] }) {
  const qc = useQueryClient();
  const router = isRouter(device);
  const { isOperator } = useRole();
  const toggle = useMutation({
    mutationFn: (v: { groupId: string; on: boolean }) => api.post(`/devices/${seg(device.id)}/network`, v),
    onSuccess: (_r, v) => {
      notifySuccess(`Network ${v.on ? "switched on" : "switched off"}.`);
      void qc.invalidateQueries({ queryKey: qk.deviceConfigAll(device.id) });
      void qc.invalidateQueries({ queryKey: qk.deviceHistory(device.id) });
      void qc.invalidateQueries({ queryKey: qk.device(device.id) });
    },
  });
  if (!config) return <SectionCard title="Networks"><Text size="sm" c="dimmed">Loading the configuration…</Text></SectionCard>;
  const counts = new Map<string, number>();
  for (const c of clients) if (c.groupId) counts.set(c.groupId, (counts.get(c.groupId) ?? 0) + 1);
  return (
    <SectionCard title="Networks" p="xs">
      <DataTable
        data={config.groups}
        rowKey={(g) => g.id}
        minWidth={420}
        empty={<Empty title="No networks">Add one under Configuration → Networks.</Empty>}
        columns={[
          {
            key: "on",
            header: "On",
            render: (g) => (
              <Tooltip label={offlineTip(device.online, deviceNoun(device)) ?? (g.enabled ? "Switch off: its password stops working" : "Switch on")} withArrow>
                <span>
                  <Switch
                    size="sm"
                    checked={g.enabled}
                    disabled={!isOperator || !device.online || toggle.isPending}
                    onChange={(e) => toggle.mutate({ groupId: g.id, on: e.currentTarget.checked })}
                    aria-label={`Network ${g.name}`}
                  />
                </span>
              </Tooltip>
            ),
          },
          { key: "name", header: "Network", render: (g) => <Text size="sm" fw={500}>{g.name}</Text>, sort: (g) => g.name },
          { key: "subnet", header: "Subnet", render: (g) => <Mono>{networkCidr(g.gateway, g.prefix) || DASH}</Mono> },
          {
            key: "access",
            header: "Access",
            render: (g) => <AccessBadges g={g} full router={router} />,
            width: 200,
          },
          { key: "clients", header: "Clients", render: (g) => counts.get(g.id) ?? 0, align: "right", sort: (g) => counts.get(g.id) ?? 0 },
        ]}
      />
    </SectionCard>
  );
}

function ClientsCard({ clients, noun }: { clients: HotspotClient[]; noun: "phone" | "router" }) {
  return (
    <SectionCard title={`${noun === "router" ? "Wi-Fi" : "Hotspot"} clients (${clients.length})`} p="xs">
      <DataTable
        data={clients}
        rowKey={(c) => c.mac}
        minWidth={980}
        initialSort={{ key: "name", dir: "asc" }}
        empty={<Empty title="No devices connected">Devices that join the {noun}'s {noun === "router" ? "Wi-Fi" : "hotspot"} show up here with their signal and usage.</Empty>}
        columns={[
          {
            key: "name",
            header: "Device",
            render: (c) => (
              <Stack gap={0}>
                <Text size="sm" fw={500}>
                  {c.hostname ?? c.ip ?? c.mac}
                </Text>
                <Text size="xs" c="dimmed" ff="monospace">
                  {c.mac}
                </Text>
              </Stack>
            ),
            sort: (c) => c.hostname ?? c.ip ?? c.mac,
          },
          { key: "ip", header: "IP", render: (c) => <Mono>{c.ip ?? DASH}</Mono>, sort: (c) => c.ip },
          { key: "net", header: "Network", render: (c) => c.groupName ?? c.groupId ?? DASH, sort: (c) => c.groupName ?? c.groupId },
          { key: "rssi", header: "Signal", render: (c) => <SignalText rssi={c.rssi} />, sort: (c) => c.rssi },
          {
            key: "phy",
            header: "PHY rate ↓/↑",
            render: (c) => (
              <Text size="sm">
                {formatKbps(c.linkDownKbps)} / {formatKbps(c.linkUpKbps)}
              </Text>
            ),
            sort: (c) => c.linkDownKbps,
            wide: true,
          },
          {
            key: "rate",
            header: "Traffic ↓/↑",
            render: (c) => (
              <Text size="sm">
                {formatRate(c.downloadRate)} / {formatRate(c.uploadRate)}
              </Text>
            ),
            sort: (c) => (c.downloadRate ?? 0) + (c.uploadRate ?? 0),
          },
          {
            key: "usage",
            header: "Usage ↓/↑",
            render: (c) => (
              <Text size="sm">
                {formatBytes(c.downloadBytes)} / {formatBytes(c.uploadBytes)}
              </Text>
            ),
            sort: (c) => (c.downloadBytes ?? 0) + (c.uploadBytes ?? 0),
          },
          {
            key: "since",
            header: "Connected",
            render: (c) => (c.connectedSince ? <Text size="sm">{formatDuration((Date.now() - c.connectedSince) / 1000)}</Text> : DASH),
            sort: (c) => (c.connectedSince ? -c.connectedSince : null),
            wide: true,
          },
        ]}
      />
    </SectionCard>
  );
}

function Rc32Card({ link, router }: { link: Rc32Link; router: boolean }) {
  const s = link.status;
  const h = s?.halow ?? null;
  return (
    <Paper withBorder radius="md" p="md">
      <Group justify="space-between" mb="xs" wrap="nowrap">
        <Group gap="xs" wrap="nowrap">
          <IconUsb size={18} />
          <Text fw={600}>{link.name ?? link.serial ?? link.linkId}</Text>
          <Badge size="sm" variant="light" color={link.up ? "teal" : "gray"}>
            {link.up ? "link up" : "link down"}
          </Badge>
        </Group>
        {link.nodeId && (
          <Anchor component={Link} to={`/nodes/${link.nodeId}`} size="sm">
            <Group gap={4}>
              Unit page <IconExternalLink size={14} />
            </Group>
          </Anchor>
        )}
      </Group>
      {link.error && (
        <InfoAlert color="red" title="USB link problem">
          {link.error}
        </InfoAlert>
      )}
      <Text size="xs" c="dimmed" mb="xs">
        {boardSummary(s)}
      </Text>
      <SimpleGrid cols={{ base: 1, md: 2 }} spacing="md">
        <KeyValue
          labelWidth={110}
          items={[
            ["Serial", <Mono key="s">{link.serial ?? DASH}</Mono>],
            ["Direction", link.mode ? ((router ? ROUTER_USB_MODE_LABELS : USB_MODE_LABELS)[link.mode] ?? link.mode) : DASH],
            ["Board address", link.ip ?? DASH],
            [router ? "Router side" : "Phone side", `${link.iface ?? DASH}${link.phoneIp ? ` · ${link.phoneIp}` : ""}`],
            ["Hostname", s?.hostname ?? DASH],
            ["Firmware", s?.fw ? `${s.fw}${s.board ? ` (${s.board.toUpperCase()})` : ""}` : DASH],
            ["Uptime", formatDuration(s?.uptimeS)],
            ["Status age", <RelativeTime key="a" value={link.statusAt} />],
          ]}
        />
        <KeyValue
          labelWidth={110}
          items={[
            ["HaLow", h ? `${h.mode ?? "?"} · ${halowStateText(h)}` : DASH],
            h?.ssid ? [h.mode?.startsWith("mesh") ? "Mesh ID" : "SSID", h.ssid] : null,
            h?.channel ? ["Channel", `ch ${h.channel}${h.bwMhz ? ` / ${h.bwMhz} MHz` : ""}${h.freqKhz ? ` @ ${(h.freqKhz / 1000).toFixed(1)} MHz` : ""}`] : null,
            h && h.rssi !== null ? ["Signal", `${formatDbm(h.rssi)}${h.noise !== null ? ` (noise ${h.noise})` : ""}`] : null,
            s?.wan ? ["Uplink", `${ifaceName(s.wan.iface)} · ${s.wan.up ? "up" : "down"}${s.wan.ip ? ` · ${s.wan.ip}` : ""}`] : null,
            s?.battery?.enabled
              ? ["Battery", `${s.battery.state ?? ""}${s.battery.pct !== null ? ` · ${formatPct(s.battery.pct)}` : ""}${s.battery.voltage !== null ? ` · ${formatVolts(s.battery.voltage)}` : ""}`]
              : null,
            s?.gps?.enabled
              ? [
                  "GPS",
                  s.gps.lat !== null && s.gps.lon !== null ? (
                    <Anchor key="g" href={osmLink(s.gps.lat, s.gps.lon)} target="_blank" rel="noopener noreferrer" size="sm">
                      {s.gps.fix ? `${(s.gps.fixType ?? "").toUpperCase()} fix` : "no fix"} · {formatLatLon(s.gps.lat, s.gps.lon)}
                    </Anchor>
                  ) : (
                    s.gps.state ?? "no fix"
                  ),
                ]
              : null,
            s?.tempC !== null && s?.tempC !== undefined ? ["Chip temp", formatTemp(s.tempC)] : null,
          ]}
        />
      </SimpleGrid>
      {s?.configWarning && (
        <Group gap={6} mt="xs">
          <IconAlertTriangle size={16} color="var(--mantine-color-orange-6)" />
          <Text size="sm" c="orange">
            {s.configWarning}
          </Text>
        </Group>
      )}
    </Paper>
  );
}

export function DeviceOverview({ detail, onSetLinuxPassword }: { detail: DeviceDetail; onSetLinuxPassword: SetLinuxPassword }) {
  const device = detail.device;
  const tel = useMemo(() => parseDeviceTelemetry(detail.telemetry), [detail.telemetry]);
  const cfg = useDeviceConfig(device.id, false);
  const config = useMemo(() => (cfg.data ? readPhoneConfig(cfg.data.config) : null), [cfg.data]);
  const battery = tel.battery ?? device.battery;
  const loc = tel.location ?? (device.location ? { ...device.location, altM: null, time: Date.parse(device.location.at) } : null);
  const router = isRouter(device);
  const noun = deviceNoun(device);

  return (
    <Stack gap="md">
      {!device.online && (
        <InfoAlert color="gray" title={`This ${noun} is offline`}>
          It was last connected <RelativeTime value={device.lastSeenAt} />. What you see is its last report; actions are
          available again once it reconnects.
        </InfoAlert>
      )}
      <AddressPlanLine deviceId={device.id} config={config} />
      <Grid gap="md">
        <Grid.Col span={{ base: 12, md: 6 }}>
          {router ? (
            <RouterCard device={device} tel={tel} />
          ) : (
          <SectionCard title="Phone">
            <KeyValue
              items={[
                ["Connection", <OnlineBadge key="o" online={device.online} lastSeenAt={device.lastSeenAt} />],
                device.online && device.connectedAt ? ["Connected", <RelativeTime key="c" value={device.connectedAt} />] : null,
                ["Model", device.model ?? DASH],
                ["Android", device.android ?? DASH],
                ["Root", device.root === null ? DASH : device.root ? "yes" : "no"],
                ["SegAP", device.appVersion ?? DASH],
                ["Battery", <BatteryText key="b" battery={battery} />],
                battery?.tempC !== null && battery?.tempC !== undefined ? ["Temperature", formatTemp(battery.tempC)] : null,
                [
                  "Location",
                  loc ? (
                    <Anchor key="l" href={osmLink(loc.lat, loc.lon)} target="_blank" rel="noopener noreferrer" size="sm">
                      {formatLatLon(loc.lat, loc.lon)}
                      {loc.accM !== null ? ` ±${Math.round(loc.accM)} m` : ""}
                    </Anchor>
                  ) : (
                    <Text key="l" size="sm" c="dimmed">not shared</Text>
                  ),
                ],
                ["Enrolled", formatDateTime(device.enrolledAt)],
                ["Config rev", <Mono key="r">{device.configRev ? device.configRev.slice(0, 12) : DASH}</Mono>],
                device.notes ? ["Notes", device.notes] : null,
              ]}
            />
          </SectionCard>
          )}
        </Grid.Col>
        <Grid.Col span={{ base: 12, md: 6 }}>
          <HotspotCard device={device} tel={tel} config={config} />
        </Grid.Col>
        <Grid.Col span={12}>
          <NetworksCard device={device} config={config} clients={tel.clients} />
        </Grid.Col>
      </Grid>
      {router && <RadiosAndUplinks tel={tel} />}
      {router && <TailscaleNodesCard device={device} tel={tel} />}
      {router && <RouterSoftwareCard device={device} />}
      {router && <LinuxPasswordsCard device={device} onSet={onSetLinuxPassword} />}
      <ClientsCard clients={tel.clients} noun={noun} />
      <DeviceAclCard deviceId={device.id} noun={noun} config={config} />
      <Suspense fallback={null}>
        <DeviceSetCard deviceId={device.id} noun={noun} />
      </Suspense>
      <Stack gap="sm">
        <Text fw={600} size="sm" tt="uppercase" c="dimmed">
          RC32 boards on USB ({tel.rc32.length})
        </Text>
        {tel.rc32.length === 0 ? (
          <Paper withBorder radius="md">
            <Empty title="No RC32 on USB">
              An RC32 (HaLowRouter) board plugged into the {noun}'s USB port shows up here, with its HaLow link, battery and GPS.
            </Empty>
          </Paper>
        ) : (
          <SimpleGrid cols={{ base: 1, lg: 2 }} spacing="md">
            {tel.rc32.map((l) => (
              <Rc32Card key={l.linkId} link={l} router={router} />
            ))}
          </SimpleGrid>
        )}
      </Stack>
      {detail.telemetryAt && (
        <Text size="xs" c="dimmed">
          Telemetry from <RelativeTime value={detail.telemetryAt} />.
        </Text>
      )}
    </Stack>
  );
}
