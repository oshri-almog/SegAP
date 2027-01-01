/*
 * A SegAP router's own parts of its device page (P5): the router (model, OS, architecture, uptime, memory, flash,
 * storage, its fixed position), its radios, its uplinks, and each network's Tailscale node (state, the login link
 * with a QR code for admins, exit node, subnet approval) with the admin actions: log in automatically with a key
 * the server creates, log in with a one-off key, log out, and the device's automatic login switch. The login links
 * come from GET /devices/:id/ts (admins only): the server never stores them, nor puts them in the telemetry.
 */
import { Alert, Anchor, Badge, Button, Checkbox, Grid, Group, Modal, Paper, PasswordInput, SimpleGrid, Stack, Switch, Text, Tooltip } from "@mantine/core";
import { modals } from "@mantine/modals";
import { IconAlertTriangle, IconExternalLink, IconLogin, IconLogout, IconWand } from "@tabler/icons-react";
import type { DeviceSummary, DeviceTailnetRemoval, TsNodeKeys, TsNodeLoginResult } from "@segap/shared";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api, seg } from "../../api/client";
import { notifySuccess } from "../../api/errors";
import { qk, useDeviceTs, useSegapMachines } from "../../api/hooks";
import { useRole } from "../../auth/roles";
import { DataTable } from "../../components/DataTable";
import { Empty, Hint, KeyValue, Mono, OnlineBadge, RelativeTime, SectionCard } from "../../components/common";
import { OneOffKeyButton } from "../../components/OneOffKey";
import { QrCode } from "../../components/QrCode";
import { DASH, formatDateTime, formatDuration, formatLatLon, formatNumber, osmLink } from "../../lib/format";
import type { DeviceTelemetry, TsNode } from "../../lib/telemetry";
import { placeFrom } from "./Esp32Overview";

const BAND_LABEL: Record<string, string> = { "2g": "2.4 GHz", "5g": "5 GHz" };

/** tailscaled's states as the page words them. */
const TS_STATE: Record<string, { label: string; color: string }> = {
  Running: { label: "running", color: "teal" },
  NeedsLogin: { label: "waiting for a login", color: "orange" },
  NeedsMachineAuth: { label: "waiting for approval", color: "yellow" },
  Starting: { label: "starting", color: "blue" },
  Stopped: { label: "stopped", color: "gray" },
  NoState: { label: "starting", color: "gray" },
};
export const tsStateView = (s: string) => TS_STATE[s] ?? { label: s, color: "gray" };

export function RouterCard({ device, tel }: { device: DeviceSummary; tel: DeviceTelemetry }) {
  const r = tel.router;
  const loc = tel.location ?? (device.location ? { lat: device.location.lat, lon: device.location.lon } : null);
  return (
    <SectionCard title={device.board ? "SegAP" : "Router"}>
      <KeyValue
        items={[
          ["Connection", <OnlineBadge key="o" online={device.online} lastSeenAt={device.lastSeenAt} />],
          device.online && device.connectedAt ? ["Connected", <RelativeTime key="c" value={device.connectedAt} />] : null,
          ["Model", device.model ?? DASH],
          ["OS", device.os ?? DASH],
          ["Architecture", <Mono key="a">{device.arch ?? DASH}</Mono>],
          ["SegAP", device.appVersion ?? DASH],
          ["Uptime", r?.uptimeS != null ? formatDuration(r.uptimeS) : DASH],
          ["Memory free", r?.memAvailMB != null ? `${formatNumber(r.memAvailMB)} MB` : DASH],
          ["Flash free", r?.flashFreeKB != null ? `${formatNumber(r.flashFreeKB)} KB` : DASH],
          // an ESP32 device's card and place have their own card below
          device.board?.storage ? null : [
            "Storage",
            r?.storage ? (
              <Text key="s" size="sm">
                <Mono>{r.storage.path}</Mono>
                {r.storage.freeMB != null ? ` · ${formatNumber(r.storage.freeMB)} MB free` : ""}
              </Text>
            ) : (
              <Text key="s" size="sm" c="dimmed">none (the router's flash)</Text>
            ),
          ],
          [
            "Location",
            loc ? (
              <Anchor key="l" href={osmLink(loc.lat, loc.lon)} target="_blank" rel="noopener noreferrer" size="sm">
                {formatLatLon(loc.lat, loc.lon)} {tel.location?.source === "gps" || tel.location?.source === "board" ? `(from ${placeFrom(tel)})` : "(fixed)"}
              </Anchor>
            ) : (
              <Text key="l" size="sm" c="dimmed">not set (Configuration → {device.board ? "Hardware" : "Router"})</Text>
            ),
          ],
          ["Enrolled", formatDateTime(device.enrolledAt)],
          ["Config rev", <Mono key="r">{device.configRev ? device.configRev.slice(0, 12) : DASH}</Mono>],
          device.notes ? ["Notes", device.notes] : null,
        ]}
      />
    </SectionCard>
  );
}

export function RadiosAndUplinks({ tel }: { tel: DeviceTelemetry }) {
  const radios = tel.router?.radios ?? [];
  const warnings = tel.router?.warnings ?? [];
  return (
    <Grid gap="md">
      {warnings.length > 0 && (
        <Grid.Col span={12}>
          <Alert color="orange" variant="light" icon={<IconAlertTriangle size={18} />} title="SegAP warns">
            <Stack gap={4}>
              {warnings.map((w) => (
                <Text key={w} size="sm">{w}</Text>
              ))}
            </Stack>
          </Alert>
        </Grid.Col>
      )}
      <Grid.Col span={{ base: 12, md: 5 }}>
        <SectionCard title={`Radios (${radios.length})`} p="xs">
          <DataTable
            data={radios}
            rowKey={(r) => r.name}
            minWidth={320}
            empty={<Empty title="No radios reported">The router reports its Wi-Fi radios with its telemetry.</Empty>}
            columns={[
              { key: "name", header: "Radio", render: (r) => <Mono>{r.name}</Mono>, sort: (r) => r.name },
              { key: "band", header: "Band", render: (r) => (r.band ? (BAND_LABEL[r.band] ?? r.band) : DASH) },
              { key: "ch", header: "Channel", render: (r) => r.channel ?? DASH, align: "right" },
              {
                key: "shared",
                header: "",
                render: (r) => (
                  <Group gap={4}>
                    {r.up === false && <Badge size="xs" color="gray" variant="light">down</Badge>}
                    {r.sharedWithUplink && (
                      <Tooltip label="It also carries a Wi-Fi uplink: its channel follows that network's." withArrow>
                        <Badge size="xs" color="indigo" variant="light">shared with uplink</Badge>
                      </Tooltip>
                    )}
                  </Group>
                ),
              },
            ]}
          />
        </SectionCard>
      </Grid.Col>
      <Grid.Col span={{ base: 12, md: 7 }}>
        <SectionCard title={`Uplinks (${tel.uplinks.length})`} p="xs">
          <DataTable
            data={tel.uplinks}
            rowKey={(u) => u.name}
            minWidth={460}
            empty={<Empty title="No uplinks reported">The router's internet connections (wan, wwan, tethering, modems) show here.</Empty>}
            columns={[
              {
                key: "name",
                header: "Uplink",
                render: (u) => (
                  <Stack gap={0}>
                    <Text size="sm" fw={500}>{u.name}</Text>
                    {u.device && <Text size="xs" c="dimmed" ff="monospace">{u.device}</Text>}
                  </Stack>
                ),
                sort: (u) => u.name,
              },
              {
                key: "state",
                header: "State",
                render: (u) => (
                  <Group gap={4}>
                    <Badge size="sm" variant="light" color={u.up ? "teal" : "gray"}>{u.up ? "up" : "down"}</Badge>
                    {u.up && u.internet === false && <Badge size="sm" variant="light" color="orange">no internet</Badge>}
                  </Group>
                ),
                sort: (u) => (u.up ? 1 : 0),
              },
              { key: "ip", header: "Address", render: (u) => <Mono>{u.ip ?? DASH}</Mono> },
              { key: "gw", header: "Gateway", render: (u) => <Mono>{u.gateway ?? DASH}</Mono> },
              { key: "metric", header: "Metric", render: (u) => u.metric ?? DASH, align: "right", sort: (u) => u.metric },
            ]}
          />
        </SectionCard>
      </Grid.Col>
    </Grid>
  );
}

/* ---------------------------------------------------------------- per-network Tailscale */

function KeyLoginModal({ device, node, onClose }: { device: DeviceSummary; node: TsNode; onClose: () => void }) {
  const qc = useQueryClient();
  const [key, setKey] = useState("");
  const valid = /^tskey-auth-[A-Za-z0-9]+-[A-Za-z0-9]+$/.test(key.trim());
  const login = useMutation({
    mutationFn: () => api.post<TsNodeLoginResult>(`/devices/${seg(device.id)}/ts/authkey`, { group: node.group, key: key.trim() }),
    onSuccess: (r) => {
      notifySuccess(`Sent: the node is ${tsStateView(r.state ?? "unknown").label}.`);
      void qc.invalidateQueries({ queryKey: qk.device(device.id) });
      void qc.invalidateQueries({ queryKey: qk.deviceTs(device.id) });
      onClose();
    },
  });
  return (
    <Modal opened onClose={onClose} title={`Log ${node.groupName ?? node.group}'s node in with a key`}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (valid) login.mutate();
        }}
      >
        <Stack gap="sm">
          <Text size="sm">
            Paste a one-off auth key (tskey-auth-…, from the admin console → Settings → Keys). It goes to the router once and is never
            stored or logged.
          </Text>
          <PasswordInput label="Auth key" value={key} onChange={(e) => setKey(e.currentTarget.value)} autoComplete="off" data-autofocus
            error={key.trim() !== "" && !valid ? "An auth key starts with tskey-auth-" : undefined} />
          <Group justify="flex-end">
            <Button variant="default" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" loading={login.isPending} disabled={!valid}>
              Log in
            </Button>
          </Group>
        </Stack>
      </form>
    </Modal>
  );
}

/** Whether a subnet it shares works. Not every device knows it: [waiting] is what the tailnet says (admins), else it is only offered. */
function RouteState({ cidr, approved, waiting }: { cidr: string; approved: boolean | null; waiting: string[] }) {
  if (approved) return <Badge size="xs" variant="light" color="teal">approved</Badge>;
  if (approved === false || waiting.includes(cidr)) return <Badge size="xs" variant="light" color="yellow">waiting for approval</Badge>;
  return (
    <Tooltip label="Offered to the tailnet. It works once it is approved: Tailscale admin console → Machines → this device → Edit route settings." withArrow multiline maw={320}>
      <Badge size="xs" variant="light" color="gray">offered</Badge>
    </Tooltip>
  );
}

function NodeCard({ device, node, nodeKeys, paused, autoLogin, authUrl, segapName, waiting: unapproved }: { device: DeviceSummary; node: TsNode; nodeKeys: TsNodeKeys | null; paused: boolean;
  autoLogin: boolean; authUrl: string | null; segapName?: string | null; waiting: string[] }) {
  const qc = useQueryClient();
  const { isAdmin } = useRole();
  const [keying, setKeying] = useState(false);
  const st = tsStateView(node.state);
  const name = node.groupName ?? node.group;
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: qk.device(device.id) });
    void qc.invalidateQueries({ queryKey: qk.deviceTs(device.id) });
    void qc.invalidateQueries({ queryKey: ["devices", "list"] });
  };
  const auto = useMutation({
    mutationFn: () => api.post<TsNodeLoginResult>(`/devices/${seg(device.id)}/ts/authkey`, { group: node.group, auto: true }),
    onSuccess: (r) => {
      notifySuccess(`Logged in with a key tagged ${r.tag ?? "?"}: the node is ${tsStateView(r.state ?? "unknown").label}.`);
      refresh();
    },
  });
  const logout = useMutation({
    mutationFn: (removeMachine: boolean) =>
      api.post<{ state: string | null; tailnet?: DeviceTailnetRemoval }>(`/devices/${seg(device.id)}/ts/logout`, { group: node.group, removeMachine }),
    onSuccess: (r) => {
      const t = r.tailnet;
      const machine = !t ? "" : t.removed.length ? ` Its machine ${t.removed.map((m) => m.name).join(", ")} was removed from the tailnet.`
        : ` Its machine was not removed from the tailnet: ${t.failed.map((f) => f.message).join("; ") || t.skipped || "not found"}.`;
      notifySuccess(`${name}'s node was logged out. Automatic login leaves it alone until it is logged in again.${machine}`);
      refresh();
    },
  });
  const confirmLogout = () => {
    let removeMachine = false;
    modals.openConfirmModal({
      title: `Log ${name}'s Tailscale node out?`,
      children: (
        <Stack gap="sm">
          <Text size="sm">
            Its exit node or shared subnet stops until it is logged in again, and it then may need approval in the admin console. Automatic login
            does not log it back in.
          </Text>
          <Checkbox
            label="Also delete its machine from the tailnet"
            description="Through the Tailscale API: the admin console then doesn't keep a logged-out machine. Logging in again later makes a new one."
            onChange={(e) => { removeMachine = e.currentTarget.checked; }}
          />
        </Stack>
      ),
      labels: { confirm: "Log out", cancel: "Cancel" },
      confirmProps: { color: "red" },
      onConfirm: () => logout.mutate(removeMachine),
    });
  };
  const offline = !device.online;
  const canMint = !!nodeKeys?.canMint;
  const waiting = node.state === "NeedsLogin";
  // logged in (or logging in, or waiting for an admin's approval): only Log out makes sense then
  const loggedIn = ["Running", "Starting", "NeedsMachineAuth"].includes(node.state);
  return (
    <Paper withBorder radius="md" p="md">
      <Group justify="space-between" mb="xs" wrap="wrap">
        <Group gap="xs">
          <Text fw={600}>{name}</Text>
          <Badge variant="light" color={st.color}>{st.label}</Badge>
          {paused && (
            <Tooltip label="An admin logged it out: automatic login leaves it alone until it is logged in again." withArrow multiline maw={260}>
              <Badge variant="outline" color="gray">automatic login paused</Badge>
            </Tooltip>
          )}
          {waiting && autoLogin && !paused && canMint && (
            <Badge variant="outline" color="teal">the server logs it in</Badge>
          )}
        </Group>
        {isAdmin && (
          <Group gap={6}>
            {!loggedIn && (
              <>
                <Tooltip label={offline ? "The router is offline" : (nodeKeys?.reason ?? "")} disabled={!offline && canMint && !nodeKeys?.reason} multiline maw={320} withArrow>
                  <Button size="xs" leftSection={<IconWand size={14} />} onClick={() => auto.mutate()} loading={auto.isPending} disabled={offline || !canMint}>
                    Log in automatically
                  </Button>
                </Tooltip>
                <Button size="xs" variant="default" leftSection={<IconLogin size={14} />} onClick={() => setKeying(true)} disabled={offline}>
                  Log in with a one-off key
                </Button>
              </>
            )}
            {node.state !== "NeedsLogin" && (
              <Button size="xs" variant="light" color="red" leftSection={<IconLogout size={14} />} onClick={confirmLogout} loading={logout.isPending} disabled={offline}>
                Log out
              </Button>
            )}
          </Group>
        )}
      </Group>
      <SimpleGrid cols={{ base: 1, md: authUrl ? 2 : 1 }} spacing="md">
        <KeyValue
          labelWidth={120}
          items={[
            ["Machine name", <Mono key="h">{node.hostname ?? DASH}</Mono>],
            segapName
              ? [
                  "SegAP's name",
                  <Group key="sn" gap={6}>
                    <Mono>{segapName}</Mono>
                    {node.hostname !== segapName && (
                      <Badge size="xs" variant="light" color="blue">
                        renamed at the next tidy
                      </Badge>
                    )}
                  </Group>,
                ]
              : null,
            ["Tailscale IP", <Mono key="i">{node.ip ?? DASH}</Mono>],
            node.exit
              ? [
                  "Exit node",
                  <Group key="e" gap={6}>
                    <Text size="sm">{node.exit.name ?? node.exit.ip ?? DASH}</Text>
                    {node.exit.online === false && <Badge size="xs" color="red" variant="light">offline</Badge>}
                    <Badge size="xs" variant="light" color={node.exit.active ? "teal" : node.exit.blocked ? "red" : "gray"}>
                      {node.exit.active ? "in use" : node.exit.blocked ? "not in use: no internet" : "not in use: normal internet"}
                    </Badge>
                  </Group>,
                ]
              : null,
            node.routes.length > 0
              ? [
                  "Shared subnets",
                  <Stack key="rt" gap={2}>
                    {node.routes.map((x) => (
                      <Group key={x.cidr} gap={6}>
                        <Mono>{x.cidr}</Mono>
                        <RouteState cidr={x.cidr} approved={x.approved} waiting={unapproved} />
                      </Group>
                    ))}
                  </Stack>,
                ]
              : node.subnet
              ? [
                  "Shared subnet",
                  <Group key="s" gap={6}>
                    <Mono>{node.subnet.cidr ?? DASH}</Mono>
                    <Badge size="xs" variant="light" color={node.subnet.approved ? "teal" : "yellow"}>
                      {node.subnet.approved ? "approved" : "waiting for approval"}
                    </Badge>
                  </Group>,
                ]
              : null,
            ["Tailscale", node.version ?? DASH],
            node.memMB != null ? ["Memory", `${formatNumber(node.memMB)} MB`] : null,
            node.error ? ["Problem", <Text key="p" size="sm" c="red">{node.error}</Text>] : null,
          ]}
        />
        {authUrl && (
          <Stack gap={6} align="flex-start">
            <Text size="sm" fw={500}>Login link</Text>
            <QrCode text={authUrl} size={150} />
            <Anchor href={authUrl} target="_blank" rel="noopener noreferrer" size="sm">
              <Group gap={4}>
                Open the login link <IconExternalLink size={14} />
              </Group>
            </Anchor>
            <Hint>Whoever logs in with it adds the node to their tailnet.</Hint>
          </Stack>
        )}
      </SimpleGrid>
      {keying && <KeyLoginModal device={device} node={node} onClose={() => setKeying(false)} />}
    </Paper>
  );
}

export function TailscaleNodesCard({ device, tel }: { device: DeviceSummary; tel: DeviceTelemetry }) {
  const qc = useQueryClient();
  const { isAdmin } = useRole();
  const info = useDeviceTs(device.id, isAdmin);
  const nodeKeys = info.data?.nodeKeys ?? null;
  // the name SegAP gives each network's machine (NODE-NAMING.md), from Admin → Tailscale's view of SegAP's machines
  const machines = useSegapMachines(isAdmin && tel.ts.length > 0);
  const segapName = (n: TsNode) =>
    machines.data?.rows.find((r) => r.deviceId === device.id && r.kind === "network" && r.network === (n.groupName ?? n.group))?.expectedName ?? null;
  const toggle = useMutation({
    mutationFn: (on: boolean) => api.patch<{ device: DeviceSummary }>(`/devices/${seg(device.id)}`, { tsAutoLogin: on }),
    onSuccess: (_r, on) => {
      notifySuccess(on ? "Automatic login is on." : "Automatic login is off.");
      void qc.invalidateQueries({ queryKey: ["devices"] });
    },
  });
  const failed = (info.data?.attempts ?? []).filter((a) => !a.ok);
  return (
    <SectionCard
      title={`Tailscale per network (${tel.ts.length})`}
      actions={isAdmin && <OneOffKeyButton nodeKeys={nodeKeys} description={`segap ${device.name}`} />}
    >
      <Stack gap="sm">
        <Group justify="space-between" wrap="wrap" gap="xs">
          <Switch
            label="Log nodes in automatically"
            description={
              nodeKeys?.canMint
                ? `When a network's node waits for a login, the server logs it in with a single-use key tagged ${nodeKeys.tag}.`
                : (nodeKeys?.reason ?? "When a network's node waits for a login, the server logs it in with a key it creates.")
            }
            checked={device.tsAutoLogin}
            onChange={(e) => toggle.mutate(e.currentTarget.checked)}
            disabled={!isAdmin || toggle.isPending}
          />
        </Group>
        {failed.map((a) => (
          <Text key={a.group} size="sm" c="orange">
            The automatic login of {tel.ts.find((n) => n.group === a.group)?.groupName ?? a.group} failed {formatDateTime(a.at)}: {a.message}
            {a.nextAt ? ` (next try ${formatDateTime(a.nextAt)})` : ""}
          </Text>
        ))}
        {tel.ts.length === 0 ? (
          <Empty title="No Tailscale nodes">
            A network gets its own Tailscale node when it uses an exit node or shares its subnet (Configuration → Networks).
          </Empty>
        ) : (
          tel.ts.map((n) => (
            <NodeCard key={n.group} device={device} node={n} nodeKeys={nodeKeys} paused={device.tsLoginPaused.includes(n.group)} autoLogin={device.tsAutoLogin}
              authUrl={n.state === "NeedsLogin" ? (info.data?.links.find((l) => l.group === n.group)?.authUrl ?? null) : null} segapName={segapName(n)}
              waiting={(n.nodeId && machines.data?.rows.find((r) => r.nodeId === n.nodeId)?.unapproved) || []} />
          ))
        )}
      </Stack>
    </SectionCard>
  );
}
