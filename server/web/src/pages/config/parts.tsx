/* Building blocks of the Global config pages: the area's tabs, sync status badges, mesh status, sync results. */
import { Anchor, Badge, Box, Group, List, Stack, Tabs, Text, Tooltip } from "@mantine/core";
import { IconBolt, IconStack3, IconTopologyRing } from "@tabler/icons-react";
import type { ConfigSetStatusCounts, ConfigSetSyncResult, ConfigSetVia, MeshStatus, SetSyncStatus } from "@segap/shared";
import type { ReactNode } from "react";
import { Link, useLocation, useNavigate } from "react-router";
import { MESH_STATUS_COLORS, MESH_STATUS_LABELS } from "../../lib/meshes";
import { SET_STATUS_COLORS, SET_STATUS_HELP, SET_STATUS_LABELS, VIA_LABELS, statusParts } from "../../lib/configSets";

/** The Global config area's own navigation: Config sets, HaLow networks and meshes, Bulk actions. */
export function GlobalConfigTabs() {
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const value = pathname.startsWith("/config/halow") || pathname.startsWith("/config/meshes") ? "halow" : pathname.startsWith("/config/bulk") ? "bulk" : "sets";
  return (
    <Tabs value={value} onChange={(v) => navigate(v === "halow" ? "/config/halow" : v === "bulk" ? "/config/bulk" : "/config")} mb="md">
      <Tabs.List>
        <Tabs.Tab value="sets" leftSection={<IconStack3 size={16} />}>
          Config sets
        </Tabs.Tab>
        <Tabs.Tab value="halow" leftSection={<IconTopologyRing size={16} />}>
          HaLow networks and meshes
        </Tabs.Tab>
        <Tabs.Tab value="bulk" leftSection={<IconBolt size={16} />}>
          Bulk actions
        </Tabs.Tab>
      </Tabs.List>
    </Tabs>
  );
}

export function SetStatusBadge({ status, size = "sm" }: { status: SetSyncStatus; size?: string }) {
  return (
    <Tooltip label={SET_STATUS_HELP[status]} withArrow multiline w={260}>
      <Badge color={SET_STATUS_COLORS[status]} variant={status === "failed" ? "filled" : "light"} size={size} tt="none">
        {SET_STATUS_LABELS[status]}
      </Badge>
    </Tooltip>
  );
}

/** "3 in sync · 1 pending" as small badges, or a dash when nothing follows the set. */
/** A badge that keeps its whole label in a narrow table column (Mantine's badge shrinks with an ellipsis). */
export const FULL_BADGE = { root: { minWidth: "max-content" }, label: { overflow: "visible" } } as const;

export function StatusCounts({ counts, empty = "nothing follows it" }: { counts: ConfigSetStatusCounts; empty?: string }) {
  const parts = statusParts(counts);
  if (parts.length === 0) return <Text size="xs" c="dimmed">{empty}</Text>;
  return (
    <Group gap={4} wrap="wrap">
      {parts.map((p) => (
        <Badge key={p.status} size="sm" variant="light" color={SET_STATUS_COLORS[p.status]} tt="none" styles={FULL_BADGE}>
          {p.count} {SET_STATUS_LABELS[p.status]}
        </Badge>
      ))}
    </Group>
  );
}

export function ViaText({ via, siteName }: { via: ConfigSetVia; siteName?: string | null }) {
  return (
    <Text size="sm" c={via === "device" || via === "unit" ? undefined : "dimmed"}>
      {via === "site" && siteName ? `site ${siteName}` : VIA_LABELS[via]}
    </Text>
  );
}

export function MeshStatusBadge({ status, size = "sm" }: { status: MeshStatus; size?: string }) {
  return (
    <Badge color={MESH_STATUS_COLORS[status]} variant={status === "applying" ? "filled" : "light"} size={size} tt="none">
      {MESH_STATUS_LABELS[status]}
    </Badge>
  );
}

const DEVICE_RESULT: Record<ConfigSetSyncResult["devices"][number]["result"], { text: string; color: string }> = {
  pushed: { text: "sent", color: "teal" },
  unchanged: { text: "no change", color: "gray" },
  pending: { text: "gets it when it connects", color: "blue" },
  running: { text: "still applying", color: "blue" },
  failed: { text: "failed", color: "red" },
};
const UNIT_RESULT: Record<ConfigSetSyncResult["units"][number]["result"], { text: string; color: string }> = {
  job: { text: "changed by a job", color: "teal" },
  unchanged: { text: "no change", color: "gray" },
  pending: { text: "changed when it can be", color: "blue" },
  failed: { text: "failed", color: "red" },
};

/** What a save, rollback or Sync now did on each device and unit. */
export function SyncResultView({ result }: { result: ConfigSetSyncResult }) {
  const rows: { key: string; name: ReactNode; text: string; color: string; message: string | null }[] = [
    ...result.devices.map((d) => ({ key: `d${d.deviceId}`, name: <Anchor component={Link} to={`/devices/${d.deviceId}`} size="sm">{d.name}</Anchor>, ...DEVICE_RESULT[d.result], message: d.message })),
    ...result.units.map((u) => ({ key: `u${u.nodeId}`, name: <Anchor component={Link} to={`/nodes/${u.nodeId}`} size="sm">{u.name}</Anchor>, ...UNIT_RESULT[u.result], message: u.message })),
  ];
  return (
    <Stack gap={6}>
      {rows.length === 0 && <Text size="sm" c="dimmed">No device or unit follows this set.</Text>}
      {rows.map((r) => (
        <Group key={r.key} gap="xs" wrap="nowrap" align="flex-start">
          <Box miw={160}>{r.name}</Box>
          <Badge size="sm" variant="light" color={r.color} tt="none">
            {r.text}
          </Badge>
          {r.message && (
            <Text size="sm" c={r.color === "red" ? "red" : "dimmed"}>
              {r.message}
            </Text>
          )}
        </Group>
      ))}
      {result.jobId && (
        <Text size="sm">
          The HaLow units are changed by{" "}
          <Anchor component={Link} to={`/jobs/${result.jobId}`}>
            job #{result.jobId}
          </Anchor>
          .
        </Text>
      )}
    </Stack>
  );
}

/** A short list of problems (red) or warnings (orange). */
export function ProblemList({ items, color = "red" }: { items: string[]; color?: string }) {
  if (!items.length) return null;
  return (
    <List size="sm" spacing={2} c={color}>
      {items.map((p, i) => (
        <List.Item key={i}>{p}</List.Item>
      ))}
    </List>
  );
}
