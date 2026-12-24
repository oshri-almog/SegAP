/*
 * Admin → Tailscale, "Tailnet devices": the tailnet's machines (from the Tailscale API, else what this server
 * sees), matched to enrolled phones, with approve, rename, key expiry and remove. Every action needs Tailscale API
 * access that can act; removing is never offered for this server, for machines shared in from another tailnet, or
 * while the server cannot tell which machine is its own.
 */
import { ActionIcon, Anchor, Badge, Group, Menu, SegmentedControl, Stack, Text, TextInput, Tooltip } from "@mantine/core";
import { IconCheck, IconClockOff, IconDots, IconPencil, IconRefresh, IconSearch, IconTrash } from "@tabler/icons-react";
import { expiryLevel, type TsDevice, type TsDevicesResponse, type TsStatus } from "@segap/shared";
import { useMutation, useQueryClient, type UseQueryResult } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { Link } from "react-router";
import { api, seg } from "../../../api/client";
import { notifySuccess } from "../../../api/errors";
import { fetchTailnetDevices, qk } from "../../../api/hooks";
import { ColumnChooser, useColumnChoice } from "../../../components/ColumnChooser";
import { type Column, DataTable, columnLabel } from "../../../components/DataTable";
import { CopyIcon, Empty, Hint, Mono, OnlineBadge, QueryView, RelativeTime, SectionCard } from "../../../components/common";
import { DASH, formatDate } from "../../../lib/format";
import { matchesQuery } from "../../../lib/sort";
import { RemoveDialog, RenameDialog, confirmApprove, confirmKeyExpiry, useKeyExpiry, useTsCache } from "./dialogs";
import {
  EXPIRY_ORDER,
  SEEN_ORDER,
  STATUS_ORDER,
  deviceOrder,
  expiryColor,
  expiryGroup,
  expiryText,
  firstIp,
  ipv6Of,
  lastSeenGroup,
  matchText,
  monthOf,
  orBlank,
  pathText,
  statusLabel,
} from "./format";

type Filter = "all" | "waiting" | "phones" | "offline";

function MachineCell({ d }: { d: TsDevice }) {
  const fqdn = d.fqdn?.replace(/\.$/, "") ?? null;
  const second = [d.hostname && d.hostname !== d.name ? d.hostname : null, fqdn].filter(Boolean).join(" · ");
  return (
    <Stack gap={2}>
      <Group gap={4} wrap="wrap">
        <Text size="sm" fw={600}>
          {d.name}
        </Text>
        {d.isSelf && (
          <Badge size="xs" color="teal" variant="light">
            This server
          </Badge>
        )}
        {d.isYou && (
          <Badge size="xs" color="blue" variant="light">
            This browser
          </Badge>
        )}
        {d.external && (
          <Badge size="xs" color="gray" variant="light">
            Shared in
          </Badge>
        )}
        {d.ephemeral && (
          <Badge size="xs" color="gray" variant="light">
            Ephemeral
          </Badge>
        )}
        {d.tags.map((t) => (
          <Badge key={t} size="xs" color="violet" variant="light" tt="none">
            {t}
          </Badge>
        ))}
      </Group>
      {second && (
        <Text size="xs" c="dimmed" style={{ wordBreak: "break-all" }}>
          {second}
        </Text>
      )}
    </Stack>
  );
}

function PhoneCell({ d, local }: { d: TsDevice; local: boolean }) {
  const m = matchText(d);
  const body =
    m.deviceId && !local ? (
      <Anchor component={Link} to={`/devices/${seg(m.deviceId)}`} size="sm">
        {m.text}
      </Anchor>
    ) : (
      <Text span size="sm" c={m.dimmed ? "dimmed" : undefined}>
        {m.text}
      </Text>
    );
  return m.tooltip ? (
    <Tooltip label={m.tooltip} withArrow>
      <span>{body}</span>
    </Tooltip>
  ) : (
    body
  );
}

function StatusCell({ d }: { d: TsDevice }) {
  if (d.authorized === false) {
    return (
      <Badge color="orange" variant="light" size="sm">
        Waiting for approval
      </Badge>
    );
  }
  if (d.expired) {
    return (
      <Badge color="red" variant="light" size="sm">
        Key expired
      </Badge>
    );
  }
  if (!d.online && !d.lastSeen) {
    return (
      <Text size="sm" c="dimmed">
        Never seen
      </Text>
    );
  }
  return <OnlineBadge online={d.online} lastSeenAt={d.lastSeen} />;
}

function IpCell({ d, ip = firstIp(d.ips) }: { d: TsDevice; ip?: string | null }) {
  if (!ip) return <Text size="sm" c="dimmed">{DASH}</Text>;
  return (
    <Group gap={4} wrap="nowrap">
      <Tooltip label={d.ips.join(", ")} withArrow>
        <span>
          <Mono>{ip}</Mono>
        </span>
      </Tooltip>
      <CopyIcon value={ip} />
    </Group>
  );
}

function ExpiryCell({ d }: { d: TsDevice }) {
  const text = expiryText(d.keyExpiry, d.keyExpiryDisabled);
  const level = expiryLevel(d.keyExpiry, d.keyExpiryDisabled);
  return (
    <Text size="sm" c={d.keyExpiryDisabled ? "dimmed" : expiryColor(level)}>
      {text}
    </Text>
  );
}

/** A machine's action menu. Without API access that can act, every item is disabled and the menu says why. */
export function DeviceActions({
  d,
  canAct,
  selfKnown,
  onApprove,
  onRename,
  onKeyExpiry,
  onRemove,
}: {
  d: TsDevice;
  canAct: boolean;
  selfKnown: boolean;
  onApprove: (d: TsDevice) => void;
  onRename: (d: TsDevice) => void;
  onKeyExpiry: (d: TsDevice) => void;
  onRemove: (d: TsDevice) => void;
}) {
  const blocked = !canAct || d.external;
  return (
    <Menu position="bottom-end" withArrow>
      <Menu.Target>
        <ActionIcon variant="subtle" aria-label={`Actions for ${d.name}`}>
          <IconDots size={16} />
        </ActionIcon>
      </Menu.Target>
      <Menu.Dropdown>
        {!canAct && <Menu.Label>Needs Tailscale API access (below)</Menu.Label>}
        {canAct && d.external && <Menu.Label>Shared in from another tailnet</Menu.Label>}
        {d.authorized === false && !d.isSelf && (
          <Menu.Item leftSection={<IconCheck size={14} />} disabled={blocked} onClick={() => onApprove(d)}>
            Approve…
          </Menu.Item>
        )}
        <Menu.Item leftSection={<IconPencil size={14} />} disabled={blocked} onClick={() => onRename(d)}>
          Rename…
        </Menu.Item>
        <Menu.Item leftSection={<IconClockOff size={14} />} disabled={blocked} onClick={() => onKeyExpiry(d)}>
          {d.keyExpiryDisabled ? "Turn key expiry back on…" : "Turn off key expiry…"}
        </Menu.Item>
        {!d.isSelf && !d.external && (
          <>
            <Menu.Divider />
            <Tooltip label="Off until this server can tell which machine is its own (Tailscale is not answering)" disabled={selfKnown} withArrow multiline w={240}>
              <div>
                <Menu.Item color="red" leftSection={<IconTrash size={14} />} disabled={!canAct || !selfKnown} onClick={() => onRemove(d)}>
                  Remove…
                </Menu.Item>
              </div>
            </Tooltip>
          </>
        )}
      </Menu.Dropdown>
    </Menu>
  );
}

function SourceLine({ r }: { r: TsDevicesResponse }) {
  return (
    <Stack gap={2}>
      {r.source === "api" && (
        <Hint>
          All machines in the tailnet, from the Tailscale API (updated <RelativeTime value={r.fetchedAt} />
          ).
        </Hint>
      )}
      {r.source === "local" && (
        <Hint>
          Only the machines this server can see: machines waiting for approval, and machines your access rules hide from it, are missing. Add Tailscale API access
          below to see them all and to approve, rename or remove machines.
        </Hint>
      )}
      {r.apiError && (
        <Text size="xs" c="red">
          The Tailscale API failed ({r.apiError.message}): showing what this server sees.
        </Text>
      )}
      {!r.selfKnown && (
        <Text size="xs" c="yellow.8">
          Removing machines is off until this server can tell which machine is its own (Tailscale is not answering).
        </Text>
      )}
    </Stack>
  );
}

/** Where this browser keeps the table's columns (ColumnChooser). */
const COLUMNS_KEY = "segap.tailscale.devices.columns";
const DEFAULT_COLUMNS = ["machine", "phone", "os", "status", "ip", "expiry", "path"];

const dimmed = (text: string | null | undefined) =>
  text ? (
    <Text size="sm">{text}</Text>
  ) : (
    <Text size="sm" c="dimmed">
      {DASH}
    </Text>
  );

/**
 * Every column the table can show (the Columns button picks them; DEFAULT_COLUMNS at first), with an Excel-like
 * filter on each: on the text the cell shows, or on groups for dates (Key expiry, Last seen, Created).
 */
function deviceColumns(local: boolean): Column<TsDevice>[] {
  return [
    { key: "machine", header: "Machine", render: (d) => <MachineCell d={d} />, sort: (d) => d.name, filter: (d) => d.name },
    { key: "hostname", header: "Hostname", render: (d) => dimmed(d.hostname), sort: (d) => d.hostname, filter: (d) => d.hostname },
    {
      key: "dns",
      header: "DNS name",
      render: (d) => dimmed(d.fqdn?.replace(/\.$/, "")),
      sort: (d) => d.fqdn,
      filter: (d) => d.fqdn?.replace(/\.$/, "") ?? null,
    },
    {
      key: "phone",
      header: "SegAP device",
      render: (d) => <PhoneCell d={d} local={local} />,
      sort: (d) => (d.phone ? d.phone.name : (d.phoneCandidates[0]?.name ?? null)),
      filter: (d) => orBlank(matchText(d).text),
    },
    {
      key: "os",
      header: "OS",
      render: (d) => (
        <Group gap={4} wrap="nowrap">
          <Text size="sm">{d.os ?? DASH}</Text>
          {d.clientVersion && (
            <Text size="xs" c="dimmed">
              {d.clientVersion}
            </Text>
          )}
          {d.updateAvailable && (
            <Badge size="xs" color="yellow" variant="light">
              update
            </Badge>
          )}
        </Group>
      ),
      sort: (d) => d.os,
      filter: (d) => d.os,
    },
    {
      key: "version",
      header: "Tailscale version",
      render: (d) => dimmed(d.clientVersion),
      sort: (d) => d.clientVersion,
      filter: (d) => d.clientVersion,
    },
    {
      key: "update",
      header: "Update",
      render: (d) =>
        d.updateAvailable ? (
          <Badge size="sm" color="yellow" variant="light">
            Update available
          </Badge>
        ) : (
          dimmed(d.updateAvailable === false ? "Up to date" : null)
        ),
      sort: (d) => (d.updateAvailable === null ? null : d.updateAvailable ? 0 : 1),
      filter: (d) => (d.updateAvailable === null ? null : d.updateAvailable ? "Update available" : "Up to date"),
      filterOrder: ["Update available", "Up to date"],
    },
    {
      key: "status",
      header: "Status",
      render: (d) => <StatusCell d={d} />,
      sort: (d) => (d.authorized === false ? 0 : d.expired ? 1 : d.online ? 2 : 3),
      filter: statusLabel,
      filterOrder: STATUS_ORDER,
    },
    { key: "ip", header: "Tailscale IP", render: (d) => <IpCell d={d} />, sort: (d) => firstIp(d.ips), filter: (d) => firstIp(d.ips) },
    { key: "ipv6", header: "IPv6", render: (d) => <IpCell d={d} ip={ipv6Of(d.ips)} />, sort: (d) => ipv6Of(d.ips), filter: (d) => ipv6Of(d.ips) },
    {
      key: "tags",
      header: "Tags",
      render: (d) =>
        d.tags.length > 0 ? (
          <Group gap={4} wrap="wrap">
            {d.tags.map((t) => (
              <Badge key={t} size="xs" color="violet" variant="light" tt="none">
                {t}
              </Badge>
            ))}
          </Group>
        ) : (
          dimmed(null)
        ),
      sort: (d) => d.tags.join(", ") || null,
      filter: (d) => d.tags,
    },
    { key: "owner", header: "Owner", render: (d) => dimmed(d.owner), sort: (d) => d.owner, filter: (d) => d.owner },
    {
      key: "lastSeen",
      header: "Last seen",
      render: (d) => (d.online ? <Text size="sm">Online now</Text> : d.lastSeen ? <RelativeTime value={d.lastSeen} /> : dimmed("Never")),
      sort: (d) => (d.online ? Number.MAX_SAFE_INTEGER : d.lastSeen ? Date.parse(d.lastSeen) : null),
      filter: (d) => lastSeenGroup(d),
      filterOrder: SEEN_ORDER,
    },
    {
      key: "created",
      header: "Created",
      render: (d) => dimmed(d.createdAt ? formatDate(d.createdAt) : null),
      sort: (d) => d.createdAt,
      filter: (d) => monthOf(d.createdAt),
    },
    {
      key: "expiry",
      header: "Key expiry",
      render: (d) => <ExpiryCell d={d} />,
      sort: (d) => (d.keyExpiryDisabled ? null : d.keyExpiry),
      filter: (d) => expiryGroup(d.keyExpiry, d.keyExpiryDisabled),
      filterOrder: EXPIRY_ORDER,
    },
    {
      key: "path",
      label: "Path",
      header: (
        <Tooltip label="This server's connection to it" withArrow>
          <span>Path</span>
        </Tooltip>
      ),
      render: (d) => pathText(d),
      wide: true,
      filter: (d) => orBlank(pathText(d)),
    },
    { key: "nodeId", header: "Node ID", render: (d) => <Mono>{d.nodeId}</Mono>, sort: (d) => d.nodeId, filter: (d) => d.nodeId },
  ];
}

function DeviceTable({ r, canAct, local }: { r: TsDevicesResponse; canAct: boolean; local: boolean }) {
  const cache = useTsCache();
  const keyExpiry = useKeyExpiry();
  const [filter, setFilter] = useState<Filter>("all");
  const [query, setQuery] = useState("");
  const [renaming, setRenaming] = useState<TsDevice | null>(null);
  const [removing, setRemoving] = useState<TsDevice | null>(null);
  const approve = useMutation({
    mutationFn: (d: TsDevice) => api.post(`/tailscale/devices/${seg(d.nodeId)}/approve`, {}),
    onSuccess: (_r, d) => {
      cache.all();
      notifySuccess(`Approved ${d.name}.`);
    },
  });
  // the server refuses anything risky on a machine that may be this one while it cannot tell
  const maybeSelf = (d: TsDevice) => d.isSelf || !r.selfKnown;

  const rows = useMemo(() => {
    const list = r.devices.filter((d) => {
      if (filter === "waiting" && d.authorized !== false) return false;
      if (filter === "phones" && !d.phone && d.phoneCandidates.length === 0) return false;
      if (filter === "offline" && d.online) return false;
      return matchesQuery(query, d.name, d.hostname, d.fqdn, d.os, ...d.ips, d.phone?.name, d.phone?.network, ...d.phoneCandidates.map((c) => c.name));
    });
    return deviceOrder(list);
  }, [r.devices, filter, query]);

  const all = deviceColumns(local);
  const choice = useColumnChoice(COLUMNS_KEY, all.map((c) => c.key), DEFAULT_COLUMNS);
  const columns: Column<TsDevice>[] = [
    ...all.filter((c) => choice.visible.includes(c.key)),
    {
      key: "actions",
      header: "",
      align: "right",
      render: (d) => (
        <DeviceActions
          d={d}
          canAct={canAct}
          selfKnown={r.selfKnown}
          onApprove={(x) => confirmApprove(x, {}, () => approve.mutate(x))}
          onRename={setRenaming}
          onKeyExpiry={(x) => confirmKeyExpiry(x, { self: maybeSelf(x) }, (body) => keyExpiry.mutate({ d: x, body }))}
          onRemove={setRemoving}
        />
      ),
    },
  ];

  return (
    <Stack gap="sm">
      <Group justify="space-between" wrap="wrap" gap="xs">
        <SegmentedControl
          size="xs"
          value={filter}
          onChange={(v) => setFilter(v as Filter)}
          data={[
            { value: "all", label: "All" },
            { value: "waiting", label: "Waiting" },
            { value: "phones", label: "SegAP devices" },
            { value: "offline", label: "Offline" },
          ]}
        />
        <Group gap="xs" wrap="wrap">
          <TextInput
            size="xs"
            w={240}
            placeholder="Search name, IP or SegAP device"
            aria-label="Search name, IP or SegAP device"
            leftSection={<IconSearch size={14} />}
            value={query}
            onChange={(e) => setQuery(e.currentTarget.value)}
          />
          <ColumnChooser
            columns={all.map((c) => ({ key: c.key, label: columnLabel(c) }))}
            visible={choice.visible}
            onChange={choice.save}
            onReset={choice.reset}
          />
        </Group>
      </Group>
      <SourceLine r={r} />
      <DataTable
        data={rows}
        rowKey={(d) => d.nodeId}
        columns={columns}
        // wider with each column added, so cells scroll sideways instead of squeezing their badges
        minWidth={Math.max(960, (columns.length - 1) * 135)}
        itemsName="machines"
        empty={<Empty title={r.devices.length === 0 ? "No machines" : "No machines match"}>{r.devices.length === 0 ? "Nothing to show yet." : "Change the filter or the search."}</Empty>}
      />
      {r.unmatchedPhones.length > 0 && (
        <Hint>
          Enrolled phones not seen in the tailnet: {r.unmatchedPhones.map((p) => p.name).join(", ")}. They have not connected since this was added, or reach the
          server another way.
        </Hint>
      )}
      {renaming && <RenameDialog device={renaming} self={maybeSelf(renaming)} onClose={() => setRenaming(null)} />}
      {removing && <RemoveDialog device={removing} onClose={() => setRemoving(null)} />}
    </Stack>
  );
}

export function DevicesCard({ query, status, local }: { query: UseQueryResult<TsDevicesResponse>; status: TsStatus | undefined; local: boolean }) {
  const qc = useQueryClient();
  const refresh = useMutation({
    mutationFn: () => fetchTailnetDevices(true),
    onSuccess: (r) => qc.setQueryData(qk.tailscaleDevices, r),
  });
  const data = query.data;
  const waiting = data?.devices.filter((d) => d.authorized === false).length ?? 0;
  const canAct = status?.api.canAct ?? false;
  return (
    <SectionCard
      title={
        <Group gap="xs">
          <Text fw={600} size="sm" tt="uppercase" c="dimmed" style={{ letterSpacing: 0.4 }}>
            Tailnet devices
          </Text>
          {data && data.source !== "none" && (
            <Badge variant="light" color="gray">
              {data.devices.length}
            </Badge>
          )}
          {waiting > 0 && (
            <Badge variant="light" color="orange">
              {waiting} waiting for approval
            </Badge>
          )}
        </Group>
      }
      actions={
        <Tooltip label="Refresh" withArrow>
          <ActionIcon variant="subtle" color="gray" aria-label="Refresh the machines" loading={refresh.isPending} onClick={() => refresh.mutate()}>
            <IconRefresh size={16} />
          </ActionIcon>
        </Tooltip>
      }
    >
      <QueryView query={query}>
        {(r) =>
          r.source === "none" ? (
            <Empty title="No tailnet information">Connect the server to Tailscale, or add Tailscale API access.</Empty>
          ) : (
            <DeviceTable r={r} canAct={canAct} local={local} />
          )
        }
      </QueryView>
    </SectionCard>
  );
}
