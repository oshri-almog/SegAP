/*
 * A mesh as its members report it now (GET /meshes/:id/live, every 5 s while open): each unit's mode, the gateway it
 * uses and whether that was chosen by hand, the gateways it hears (internet, priority), conflicts the firmware
 * reports, its signal and when it was read. On a point, operators pick a gateway by hand (Use gateway k) or give the
 * choice back (Auto) until the unit restarts: POST /meshes/:id/units/:nodeId/use. Lasting changes are mesh edits.
 */
import { Anchor, Badge, Button, Group, Stack, Switch, Text, Tooltip } from "@mantine/core";
import type { MeshLiveUnit } from "@segap/shared";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Link } from "react-router";
import { api, seg } from "../../../api/client";
import { notifySuccess } from "../../../api/errors";
import { cfgKeys, useMeshLive } from "../../../api/configSets";
import { useRole } from "../../../auth/roles";
import { DataTable } from "../../../components/DataTable";
import { OnlineBadge, QueryView, RelativeTime, SignalText } from "../../../components/common";
import { reportedModeText } from "../../../lib/meshes";

export function MeshLiveView({ meshId }: { meshId: string }) {
  const { isOperator } = useRole();
  const qc = useQueryClient();
  const [auto, setAuto] = useState(true);
  const live = useMeshLive(meshId, auto ? 5_000 : false);
  const use = useMutation({
    mutationFn: (v: { nodeId: string; gw: "auto" | "1" | "2" | "3" | "4"; name: string }) => api.post(`/meshes/${seg(meshId)}/units/${seg(v.nodeId)}/use`, { gw: v.gw }),
    onSuccess: (_r, v) => {
      notifySuccess(v.gw === "auto" ? `${v.name} chooses its gateway by itself again.` : `${v.name} uses gateway ${v.gw} until it restarts.`);
      void qc.invalidateQueries({ queryKey: cfgKeys.meshLive(meshId) });
    },
  });
  return (
    <Stack gap="sm">
      <Group justify="space-between" wrap="wrap">
        <Text size="sm" c="dimmed">
          What each member reports now. Use gateway and Auto last until the unit restarts; for a lasting choice change the point's gateway choice and Apply.
        </Text>
        <Group gap="sm">
          {live.data && (
            <Text size="xs" c="dimmed">
              Read <RelativeTime value={live.data.readAt} />
            </Text>
          )}
          <Switch size="sm" label="Refresh every 5 s" checked={auto} onChange={(e) => setAuto(e.currentTarget.checked)} />
        </Group>
      </Group>
      <QueryView query={live} loadingLabel="Asking the members…">
        {(l) => (
          <DataTable<MeshLiveUnit>
            data={l.units}
            rowKey={(u) => u.nodeId}
            itemsName="units"
            minWidth={1000}
            initialSort={{ key: "role", dir: "asc" }}
            empty={<Text size="sm" c="dimmed" p="sm">No members yet.</Text>}
            columns={[
              {
                key: "name",
                header: "Unit",
                sort: (u) => u.name.toLowerCase(),
                render: (u) => (
                  <Stack gap={2}>
                    <Anchor component={Link} to={`/nodes/${u.nodeId}`} size="sm" fw={500}>
                      {u.name}
                    </Anchor>
                    <OnlineBadge online={u.online} size="xs" />
                  </Stack>
                ),
              },
              {
                key: "role",
                header: "Mode",
                sort: (u) => (u.role === "gateway" ? 0 : 1),
                render: (u) => {
                  const expected = u.role === "gateway" ? "mesh_gw" : "mesh_point";
                  const wrong = u.reportedMode !== null && u.reportedMode !== expected;
                  return (
                    <Stack gap={0}>
                      <Text size="sm" c={wrong ? "orange" : undefined}>
                        {reportedModeText(u.reportedMode)}
                      </Text>
                      {wrong && (
                        <Text size="xs" c="orange">
                          the plan says {u.role}: Apply the mesh
                        </Text>
                      )}
                    </Stack>
                  );
                },
              },
              {
                key: "uses",
                header: "Uses gateway",
                render: (u) =>
                  u.role === "point" ? (
                    <Group gap={4} wrap="nowrap">
                      <Text size="sm">{u.selectedGw ?? "—"}</Text>
                      {u.manual && (
                        <Tooltip label="Chosen by hand (Use gateway), until the unit restarts" withArrow>
                          <Badge size="xs" variant="light" color="orange" tt="none">
                            by hand
                          </Badge>
                        </Tooltip>
                      )}
                    </Group>
                  ) : (
                    <Text size="sm" c="dimmed">—</Text>
                  ),
              },
              {
                key: "heard",
                header: "Gateways heard",
                render: (u) =>
                  u.heard.length === 0 ? (
                    <Text size="sm" c="dimmed">none</Text>
                  ) : (
                    <Group gap={4}>
                      {u.heard.map((g) => (
                        <Tooltip key={g.gw} label={`${g.ip ?? "address unknown"} · ${g.internet === null ? "internet unknown" : g.internet ? "has internet" : "no internet"} · priority ${g.prio ?? "?"}`} withArrow>
                          <Badge size="sm" variant="light" color={g.internet === false ? "red" : g.internet ? "teal" : "gray"} tt="none">
                            {g.gw}
                            {g.prio !== null ? ` · p${g.prio}` : ""}
                            {g.internet === false ? " · no internet" : ""}
                          </Badge>
                        </Tooltip>
                      ))}
                    </Group>
                  ),
              },
              {
                key: "conflicts",
                header: "Conflicts",
                render: (u) =>
                  u.conflicts.length ? (
                    <Stack gap={0}>
                      {u.conflicts.map((c) => (
                        <Text key={c} size="xs" c="red">
                          {c}
                        </Text>
                      ))}
                    </Stack>
                  ) : (
                    <Text size="sm" c="dimmed">—</Text>
                  ),
              },
              { key: "rssi", header: "Signal", sort: (u) => u.rssi, render: (u) => <SignalText rssi={u.rssi} /> },
              { key: "age", header: "Read", sort: (u) => u.statusAt, render: (u) => <Text size="sm"><RelativeTime value={u.statusAt} /></Text> },
              ...(isOperator
                ? [{
                    key: "use",
                    header: "",
                    align: "right" as const,
                    render: (u: MeshLiveUnit) =>
                      u.role === "point" && u.online ? (
                        <Group gap={4} justify="flex-end" wrap="wrap">
                          {u.heard.map((g) => (
                            <Button
                              key={g.gw}
                              size="compact-xs"
                              variant={u.selectedGw === g.gw && u.manual ? "filled" : "light"}
                              loading={use.isPending && use.variables?.nodeId === u.nodeId && use.variables.gw === String(g.gw)}
                              onClick={() => use.mutate({ nodeId: u.nodeId, gw: String(g.gw) as "1" | "2" | "3" | "4", name: u.name })}
                            >
                              Use gateway {g.gw}
                            </Button>
                          ))}
                          <Button
                            size="compact-xs"
                            variant="default"
                            disabled={!u.manual}
                            loading={use.isPending && use.variables?.nodeId === u.nodeId && use.variables.gw === "auto"}
                            onClick={() => use.mutate({ nodeId: u.nodeId, gw: "auto", name: u.name })}
                          >
                            Auto
                          </Button>
                        </Group>
                      ) : null,
                  }]
                : []),
            ]}
          />
        )}
      </QueryView>
    </Stack>
  );
}
