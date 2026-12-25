/*
 * Who follows a set: each device and HaLow unit, why (chosen for it, its site's set, the default), online, its sync
 * state with the message and problems, the revision it has. Operators and admins sync all of them or the chosen ones
 * now (POST /config-sets/:id/sync), which also retries a failed one.
 */
import { Anchor, Badge, Button, Checkbox, Group, List, Stack, Text, Tooltip } from "@mantine/core";
import { IconRefresh } from "@tabler/icons-react";
import type { ConfigSetSyncResult, ConfigSetView, SetDeviceState, SetUnitState } from "@segap/shared";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { Link } from "react-router";
import { api, seg } from "../../../api/client";
import { useRole } from "../../../auth/roles";
import { DataTable } from "../../../components/DataTable";
import { Empty, OnlineBadge, RelativeTime, SectionCard } from "../../../components/common";
import { SET_STATUS_LABELS, VIA_LABELS } from "../../../lib/configSets";
import { SetStatusBadge } from "../parts";

function StateCell({ m }: { m: { status: SetDeviceState["status"]; message: string | null; problems?: string[] } }) {
  return (
    <Stack gap={2}>
      <SetStatusBadge status={m.status} />
      {m.message && (
        <Text size="xs" c={m.status === "failed" ? "red" : "dimmed"}>
          {m.message}
        </Text>
      )}
      {m.problems && m.problems.length > 0 && (
        <List size="xs" c="red" spacing={0}>
          {m.problems.map((p, i) => (
            <List.Item key={i}>{p}</List.Item>
          ))}
        </List>
      )}
    </Stack>
  );
}

function RevCell({ rev, current, at }: { rev: number | null; current: number; at: string | null }) {
  if (rev === null) return <Text size="sm" c="dimmed">none yet</Text>;
  return (
    <Stack gap={0}>
      <Text size="sm" c={rev === current ? undefined : "orange"}>
        rev {rev}
        {rev !== current ? ` (newest ${current})` : ""}
      </Text>
      {at && (
        <Text size="xs" c="dimmed">
          <RelativeTime value={at} />
        </Text>
      )}
    </Stack>
  );
}

const viaText = (via: SetDeviceState["via"], site: string | null) => (via === "site" && site ? `site ${site}` : VIA_LABELS[via]);

export function MembersTab({ view, onSynced }: { view: ConfigSetView; onSynced: (r: ConfigSetSyncResult) => void }) {
  const { isOperator } = useRole();
  const [devices, setDevices] = useState<string[]>([]);
  const [units, setUnits] = useState<string[]>([]);
  const sync = useMutation({
    mutationFn: (body: { deviceIds?: string[]; nodeIds?: string[] }) => api.post<ConfigSetSyncResult>(`/config-sets/${seg(view.id)}/sync`, body),
    onSuccess: (r) => {
      setDevices([]);
      setUnits([]);
      onSynced(r);
    },
  });
  const chosen = devices.length + units.length;
  const toggle = (list: string[], id: string, on: boolean) => (on ? [...list, id] : list.filter((x) => x !== id));
  const d = view.members.devices;
  const u = view.members.units;

  return (
    <Stack gap="md">
      <Group justify="space-between" wrap="wrap">
        <Text size="sm" c="dimmed">
          A device or unit follows the set chosen on its page, else its site's set, else the default set.
          {view.members.sites.length > 0 && (
            <>
              {" "}Sites that name this set:{" "}
              {view.members.sites.map((s, i) => (
                <span key={s.id}>
                  {i > 0 ? ", " : ""}
                  <Anchor component={Link} to="/admin/sites" size="sm">
                    {s.name}
                  </Anchor>
                </span>
              ))}
              .
            </>
          )}
        </Text>
        {isOperator && (
          <Group gap="xs">
            <Tooltip label="Send the set to the chosen devices and units now (also retries a failed one)" withArrow disabled={chosen === 0}>
              <Button variant="default" leftSection={<IconRefresh size={16} />} disabled={chosen === 0} loading={sync.isPending && chosen > 0} onClick={() => sync.mutate({ deviceIds: devices, nodeIds: units })}>
                Sync selected ({chosen})
              </Button>
            </Tooltip>
            <Button leftSection={<IconRefresh size={16} />} loading={sync.isPending && chosen === 0} disabled={d.length + u.length === 0} onClick={() => sync.mutate({})}>
              Sync now
            </Button>
          </Group>
        )}
      </Group>

      <SectionCard title={`Devices (${d.length})`} p="xs">
        <DataTable<SetDeviceState>
          data={d}
          rowKey={(m) => m.deviceId}
          itemsName="devices"
          minWidth={900}
          initialSort={{ key: "name", dir: "asc" }}
          empty={<Empty title="No device follows this set">Choose it for a site (Admin → Sites) or on a device's page.</Empty>}
          columns={[
            ...(isOperator
              ? [{
                  key: "pick",
                  header: "",
                  width: 36,
                  render: (m: SetDeviceState) => (
                    <Checkbox size="xs" aria-label={`Choose ${m.name}`} checked={devices.includes(m.deviceId)} onChange={(e) => setDevices(toggle(devices, m.deviceId, e.currentTarget.checked))} />
                  ),
                }]
              : []),
            {
              key: "name",
              header: "Device",
              sort: (m) => m.name.toLowerCase(),
              render: (m) => (
                <Stack gap={0}>
                  <Anchor component={Link} to={`/devices/${m.deviceId}`} size="sm" fw={500}>
                    {m.name}
                  </Anchor>
                  <Text size="xs" c="dimmed">
                    {m.platform === "openwrt" ? "router" : "phone"}
                  </Text>
                </Stack>
              ),
            },
            { key: "via", header: "Follows it as", sort: (m) => m.via, render: (m) => <Text size="sm">{viaText(m.via, m.siteName)}</Text>, filter: (m) => viaText(m.via, m.siteName) },
            { key: "online", header: "Online", sort: (m) => (m.online ? 0 : 1), render: (m) => <OnlineBadge online={m.online} />, filter: (m) => (m.online ? "online" : "offline") },
            { key: "status", header: "Status", sort: (m) => m.status, render: (m) => <StateCell m={m} />, filter: (m) => SET_STATUS_LABELS[m.status] },
            { key: "rev", header: "Has", sort: (m) => m.appliedRev ?? -1, render: (m) => <RevCell rev={m.appliedRev} current={view.rev} at={m.syncedAt} /> },
          ]}
        />
      </SectionCard>

      <SectionCard title={`HaLow units (${u.length})`} p="xs">
        <DataTable<SetUnitState>
          data={u}
          rowKey={(m) => m.nodeId}
          itemsName="units"
          minWidth={900}
          initialSort={{ key: "name", dir: "asc" }}
          empty={<Empty title="No HaLow unit follows this set">Units follow their site's set or the default set, or the set chosen on the unit's page.</Empty>}
          columns={[
            ...(isOperator
              ? [{
                  key: "pick",
                  header: "",
                  width: 36,
                  render: (m: SetUnitState) => (
                    <Checkbox size="xs" aria-label={`Choose ${m.name}`} checked={units.includes(m.nodeId)} onChange={(e) => setUnits(toggle(units, m.nodeId, e.currentTarget.checked))} />
                  ),
                }]
              : []),
            {
              key: "name",
              header: "Unit",
              sort: (m) => m.name.toLowerCase(),
              render: (m) => (
                <Stack gap={0}>
                  <Anchor component={Link} to={`/nodes/${m.nodeId}`} size="sm" fw={500}>
                    {m.name}
                  </Anchor>
                  {m.board && (
                    <Text size="xs" c="dimmed">
                      {m.board.toUpperCase()}
                    </Text>
                  )}
                </Stack>
              ),
            },
            { key: "via", header: "Follows it as", sort: (m) => m.via, render: (m) => <Text size="sm">{viaText(m.via, m.siteName)}</Text>, filter: (m) => viaText(m.via, m.siteName) },
            { key: "online", header: "Online", sort: (m) => (m.online ? 0 : 1), render: (m) => <OnlineBadge online={m.online} />, filter: (m) => (m.online ? "online" : "offline") },
            {
              key: "status",
              header: "Status",
              sort: (m) => m.status,
              render: (m) => (
                <Stack gap={2}>
                  <StateCell m={m} />
                  {m.jobId && (
                    <Badge component={Link} to={`/jobs/${m.jobId}`} size="xs" variant="outline" tt="none" style={{ cursor: "pointer" }}>
                      job #{m.jobId}
                    </Badge>
                  )}
                </Stack>
              ),
              filter: (m) => SET_STATUS_LABELS[m.status],
            },
            { key: "rev", header: "Has", sort: (m) => m.appliedRev ?? -1, render: (m) => <RevCell rev={m.appliedRev} current={view.rev} at={m.syncedAt} /> },
          ]}
        />
      </SectionCard>
      {!isOperator && (
        <Text size="xs" c="dimmed">
          Operators and admins sync devices and units with the set (Sync now).
        </Text>
      )}
    </Stack>
  );
}
