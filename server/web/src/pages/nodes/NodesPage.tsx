import { Alert, Anchor, Badge, Button, Group, Paper, SegmentedControl, Stack, Text, Tooltip } from "@mantine/core";
import { IconLock, IconRouter, IconUsb } from "@tabler/icons-react";
import type { DeviceSummary, NodeSummary } from "@segap/shared";
import { useMemo, useState } from "react";
import { Link, useNavigate } from "react-router";
import { useDevices, useNodes } from "../../api/hooks";
import { DataTable } from "../../components/DataTable";
import { Empty, LinkText, OnlineBadge, PageHeader, QueryView, RelativeTime } from "../../components/common";
import { ALL, SearchInput, SiteFilter, siteMatches, useSiteNames } from "../../components/filters";
import { DASH, formatPct, formatTemp, formatVolts } from "../../lib/format";
import { linkQuality } from "../../lib/linkQuality";
import { matchesQuery } from "../../lib/sort";
import { ApprovalBadge } from "./NodeTrust";

/**
 * Why a unit is read-only (`manageable` false): no phone reaches it; the phone it is reached through is not
 * connected (its route stays with a phone that dropped until a phone that reaches the unit reports it again, which
 * an approved phone does at its next report, once per telemetry interval); or it takes no admin calls (not on a
 * phone's USB, remote admin off).
 */
export type ReadOnlyReason = "no_phone" | "phone_offline" | "no_admin";

/**
 * [phoneOnline]: whether the phone [node] is reached through is connected, undefined while not known (the phones
 * list is loading, or did not load). Then the reason is not known either (null): "no admin calls" is told only
 * once that phone is known to be connected, never for a phone that may have dropped.
 */
export function readOnlyReason(node: Pick<NodeSummary, "via">, phoneOnline: boolean | undefined): ReadOnlyReason | null {
  if (!node.via) return "no_phone";
  if (phoneOnline === undefined) return null;
  return phoneOnline ? "no_admin" : "phone_offline";
}

/**
 * Whether the phone [node] is reached through is connected, from the phones list [devices]; undefined while the
 * list is not here (loading, or it failed). A phone missing from the loaded list was removed: not connected.
 */
export function viaPhoneOnline(node: Pick<NodeSummary, "via">, devices: DeviceSummary[] | undefined): boolean | undefined {
  if (!node.via || !devices) return undefined;
  return devices.find((d) => d.id === node.via!.deviceId)?.online ?? false;
}

function readOnlyLabel(node: Pick<NodeSummary, "via">, reason: ReadOnlyReason | null): string {
  switch (reason) {
    case null:
      return "Read-only now: the server can't make admin calls to it. The reason shows once the phones list has loaded (it tells whether its phone is connected).";
    case "no_phone":
      return "Read-only now: no phone reaches it, so the server can't make admin calls to it.";
    case "phone_offline":
      return `Read-only now: ${node.via!.deviceName}, the phone it is reached through, is not connected (until a connected phone that reaches it reports it).`;
    case "no_admin":
      return "Read-only: its status and links come from the USB RC32's network-wide client list. To manage it, turn on remote admin on the unit (a future HaLowRouter version will add a management path through the RC32).";
  }
}

/** [phoneOnline]: as for [readOnlyReason]; undefined while the phones list is loading or failed to load. */
export function ReadOnlyBadge({ node, phoneOnline }: { node: Pick<NodeSummary, "manageable" | "via">; phoneOnline: boolean | undefined }) {
  if (node.manageable) return null;
  return (
    <Tooltip withArrow multiline w={300} label={readOnlyLabel(node, readOnlyReason(node, phoneOnline))}>
      <Badge color="gray" variant="outline" size="sm" leftSection={<IconLock size={11} />}>
        read-only
      </Badge>
    </Tooltip>
  );
}

export function NodeBattery({ battery }: { battery: NodeSummary["battery"] }) {
  if (!battery || (battery.pct === null && battery.voltage === null)) return <Text size="sm" c="dimmed">{DASH}</Text>;
  const low = battery.pct !== null && battery.pct < 15;
  return (
    <Text size="sm" c={low ? "red" : undefined}>
      {battery.pct !== null ? formatPct(battery.pct) : ""}
      {battery.voltage !== null ? `${battery.pct !== null ? " · " : ""}${formatVolts(battery.voltage)}` : ""}
    </Text>
  );
}

/** Why [node] is read-only, on its page: the reason as [readOnlyReason] finds it. */
export function ReadOnlyExplanation({ node }: { node: Pick<NodeSummary, "via"> }) {
  // the phones list is kept fresh by live updates, so this follows the phone going on and off line
  const devices = useDevices();
  const reason = readOnlyReason(node, viaPhoneOnline(node, devices.data));
  if (reason === null) {
    // no reason until the phones list is here, rather than first the wrong one
    if (devices.isPending) return null;
    // the list did not load: say what is known, not a guess
    return (
      <Alert color="gray" variant="light" icon={<IconLock size={18} />} title="Read-only now">
        <Stack gap="xs">
          <Text size="sm">
            The server can't make admin calls to this unit now. The phones list didn't load, so this page can't tell whether{" "}
            {node.via!.deviceName}, the phone it is reached through, is connected. Once the list loads, this says why.
          </Text>
          <Group>
            <Button size="xs" variant="default" loading={devices.isFetching} onClick={() => void devices.refetch()}>
              Load the phones list again
            </Button>
          </Group>
        </Stack>
      </Alert>
    );
  }
  if (reason === "no_phone") {
    return (
      <Alert color="gray" variant="light" icon={<IconLock size={18} />} title="Read-only now: no phone reaches this unit">
        <Text size="sm">
          The server makes admin calls to a unit only through a connected phone that reaches it. Once a phone reports this
          unit again, it can be configured, restarted and updated from here.
        </Text>
      </Alert>
    );
  }
  if (reason === "phone_offline") {
    return (
      <Alert color="gray" variant="light" icon={<IconLock size={18} />} title="Read-only now: its phone is not connected">
        <Text size="sm">
          {node.via!.deviceName}, the phone this unit is reached through, is not connected, so the server can't make admin
          calls to the unit now. This lasts until a connected phone that reaches the unit takes it over at its next report
          (phones report once per telemetry interval, a minute unless an admin changed it in Settings), or until{" "}
          {node.via!.deviceName} is back. While a phone approved for the unit is connected and reaches it, only an approved
          phone takes the unit over; while none is, any phone that reaches it does, though the server makes no admin calls
          through a phone that is not approved for the unit until an admin approves it.
        </Text>
      </Alert>
    );
  }
  return (
    <Alert color="gray" variant="light" icon={<IconLock size={18} />} title="Read-only unit">
      <Text size="sm">
        This unit isn't on a phone's USB port, and it doesn't accept admin calls from its uplink side, so the server can only
        show what the USB RC32's network-wide client list says about it (status, link). To configure, reboot or update it from
        here, turn on <b>remote admin</b> on the unit (HaLowRouter web UI → System). A future HaLowRouter version will add a
        management path through the RC32.
      </Text>
    </Alert>
  );
}

const QUALITY_RANK = { poor: 0, fair: 1, good: 2, unknown: 3 } as const;

export function NodesPage() {
  const nodes = useNodes();
  const devices = useDevices();
  const navigate = useNavigate();
  const siteName = useSiteNames();
  const [query, setQuery] = useState("");
  const [site, setSite] = useState(ALL);
  const [state, setState] = useState("all");
  const [access, setAccess] = useState("all");
  const names = useMemo(() => new Map((nodes.data ?? []).map((n) => [n.id, n.name])), [nodes.data]);

  const filtered = useMemo(
    () =>
      (nodes.data ?? []).filter(
        (n) =>
          matchesQuery(query, n.name, n.factoryMac, n.halowMac, n.ip, n.fw, n.board, n.via?.deviceName, n.via?.serial) &&
          siteMatches(site, n.siteId) &&
          (state === "all" || (state === "online") === n.online) &&
          (access === "all" || (access === "manageable") === n.manageable),
      ),
    [nodes.data, query, site, state, access],
  );

  return (
    <>
      <PageHeader title="HaLow units" subtitle="HaLowRouter units seen through your phones: on a phone's USB, or elsewhere in their HaLow networks" />
      <Paper withBorder radius="md" p="sm">
        <Stack gap="sm">
          <Group gap="sm" wrap="wrap">
            <SearchInput value={query} onChange={setQuery} placeholder="Name, MAC, IP, firmware…" />
            <SiteFilter value={site} onChange={setSite} />
            <SegmentedControl
              size="sm"
              value={state}
              onChange={setState}
              data={[
                { value: "all", label: "All" },
                { value: "online", label: "Online" },
                { value: "offline", label: "Offline" },
              ]}
            />
            <SegmentedControl
              size="sm"
              value={access}
              onChange={setAccess}
              data={[
                { value: "all", label: "Any access" },
                { value: "manageable", label: "Manageable" },
                { value: "readonly", label: "Read-only" },
              ]}
            />
          </Group>
          <QueryView query={nodes} loadingLabel="Loading units…">
            {(list) =>
              list.length === 0 ? (
                <Empty icon={<IconRouter size={26} />} title="No HaLow units yet">
                  Units appear when a phone with an RC32 on its USB port reports them: the RC32 itself, and every unit of its
                  HaLow network it lists.
                </Empty>
              ) : (
                <DataTable
                  data={filtered}
                  rowKey={(n) => n.id}
                  minWidth={1080}
                  onRowClick={(n) => navigate(`/nodes/${n.id}`)}
                  initialSort={{ key: "name", dir: "asc" }}
                  empty={<Empty title="No units match the filters">Clear the search or pick another site, state or access.</Empty>}
                  columns={[
                    {
                      key: "name",
                      header: "Unit",
                      render: (n) => (
                        <Stack gap={0}>
                          <Group gap={6} wrap="nowrap">
                            <Anchor component={Link} to={`/nodes/${n.id}`} size="sm" fw={600} onClick={(e) => e.stopPropagation()}>
                              {n.name}
                            </Anchor>
                            <ReadOnlyBadge node={n} phoneOnline={viaPhoneOnline(n, devices.data)} />
                          </Group>
                          <Text size="xs" c="dimmed">
                            {[n.board?.toUpperCase(), n.fw ? `fw ${n.fw}` : null, n.ip].filter(Boolean).join(" · ") || DASH}
                          </Text>
                        </Stack>
                      ),
                      sort: (n) => n.name,
                    },
                    { key: "site", header: "Site", render: (n) => siteName(n.siteId) ?? <Text size="sm" c="dimmed">{DASH}</Text>, sort: (n) => siteName(n.siteId), wide: true },
                    { key: "online", header: "State", render: (n) => <OnlineBadge online={n.online} lastSeenAt={n.lastSeenAt} />, sort: (n) => (n.online ? 1 : 0) },
                    { key: "mode", header: "HaLow", render: (n) => (n.halowMode ? <Badge variant="light" size="sm">{n.halowMode}</Badge> : DASH), sort: (n) => n.halowMode },
                    {
                      key: "via",
                      header: "Via",
                      render: (n) =>
                        n.via ? (
                          <Group gap={4} wrap="nowrap">
                            {n.usbAttached && <IconUsb size={14} />}
                            <Anchor component={Link} to={`/devices/${n.via.deviceId}`} size="sm" onClick={(e) => e.stopPropagation()}>
                              {n.via.deviceName}
                            </Anchor>
                            {n.via.approved === false && <ApprovalBadge node={n} />}
                          </Group>
                        ) : (
                          DASH
                        ),
                      sort: (n) => n.via?.deviceName,
                    },
                    {
                      key: "parent",
                      header: "AP / parent",
                      render: (n) => (n.parentId ? names.get(n.parentId) ?? n.parentId : <Text size="sm" c="dimmed">{DASH}</Text>),
                      sort: (n) => (n.parentId ? names.get(n.parentId) : null),
                      wide: true,
                    },
                    { key: "link", header: "Link (remote/AP · ping)", render: (n) => <LinkText link={n.link} />, sort: (n) => (n.link ? QUALITY_RANK[linkQuality(n.link)] : null) },
                    { key: "battery", header: "Battery", render: (n) => <NodeBattery battery={n.battery} />, sort: (n) => n.battery?.pct },
                    { key: "temp", header: "Temp", render: (n) => formatTemp(n.temperatureC), sort: (n) => n.temperatureC, wide: true },
                    { key: "seen", header: "Last seen", render: (n) => (n.online ? <Text size="sm">now</Text> : <RelativeTime value={n.lastSeenAt} />), sort: (n) => (n.online ? "9999" : n.lastSeenAt) },
                  ]}
                />
              )
            }
          </QueryView>
        </Stack>
      </Paper>
    </>
  );
}
