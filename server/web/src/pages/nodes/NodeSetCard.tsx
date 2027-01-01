/*
 * A HaLow unit's config set (GET /nodes/:id/config-set): which set it follows and why, the settings the set manages
 * on it (minus its mesh's), its sync state and the job changing it, and the mesh it is a member of. Admins choose
 * the set (PUT /nodes/:id/config-set); operators and admins Sync now.
 */
import { Anchor, Badge, Button, Group, Select, Stack, Text } from "@mantine/core";
import { modals } from "@mantine/modals";
import { IconRefresh, IconStack3 } from "@tabler/icons-react";
import type { ConfigSetSyncResult, NodeSetState } from "@segap/shared";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router";
import { api, seg } from "../../api/client";
import { isApiError, notifySuccess } from "../../api/errors";
import { cfgKeys, useConfigSets, useNodeSetState } from "../../api/configSets";
import { useRole } from "../../auth/roles";
import { ErrorAlert, KeyValue, Loading, RelativeTime, SectionCard } from "../../components/common";
import { VIA_LABELS } from "../../lib/configSets";
import { SetStatusBadge } from "../config/parts";
import { assignmentBody, assignmentOptions, assignmentValue } from "../devices/DeviceSetCard";

export function NodeSetCard({ nodeId }: { nodeId: string }) {
  const q = useNodeSetState(nodeId);
  const sets = useConfigSets();
  const { isAdmin, isOperator } = useRole();
  const qc = useQueryClient();
  const assign = useMutation({
    mutationFn: (value: string) => api.put<{ state: NodeSetState }>(`/nodes/${seg(nodeId)}/config-set`, assignmentBody(value)),
    onSuccess: (r) => {
      qc.setQueryData(cfgKeys.nodeSet(nodeId), { state: r.state });
      void qc.invalidateQueries({ queryKey: cfgKeys.all });
      notifySuccess(r.state.set ? `The unit follows ${r.state.set.name} now.` : "The unit follows no set now.", "Config set changed");
    },
  });
  const sync = useMutation({
    mutationFn: (setId: string) => api.post<ConfigSetSyncResult>(`/config-sets/${seg(setId)}/sync`, { nodeIds: [nodeId] }),
    onSuccess: (r) => {
      const u = r.units[0];
      notifySuccess(
        u ? `${u.name}: ${u.result === "job" ? "a job changes it" : u.result === "unchanged" ? "no change needed" : u.result === "pending" ? "it is changed when it can be" : `failed${u.message ? `: ${u.message}` : ""}`}.` : "Synced.",
      );
      void qc.invalidateQueries({ queryKey: cfgKeys.nodeSet(nodeId) });
    },
  });

  if (q.isError && isApiError(q.error, 404)) return null;

  const choose = (state: NodeSetState, value: string | null) => {
    if (!value || value === assignmentValue(state)) return;
    modals.openConfirmModal({
      title: "Change the unit's config set?",
      children: <Text size="sm">The unit keeps its configuration either way: a set only sets values. The new set's settings are sent to it by a job.</Text>,
      labels: { confirm: "Change", cancel: "Cancel" },
      onConfirm: () => assign.mutate(value),
    });
  };

  return (
    <SectionCard
      title="Config set"
      actions={
        <Anchor component={Link} to="/config" size="sm">
          <Group gap={4} component="span">
            <IconStack3 size={14} /> Global config
          </Group>
        </Anchor>
      }
    >
      {q.isPending ? (
        <Loading />
      ) : q.isError ? (
        <ErrorAlert error={q.error} onRetry={() => void q.refetch()} />
      ) : (
        <Stack gap="sm">
          <KeyValue
            labelWidth={150}
            items={[
              [
                "Follows",
                isAdmin ? (
                  <Select
                    key="a"
                    size="xs"
                    aria-label="Config set"
                    data={assignmentOptions(sets.data ?? [], "Its site's set (or the default)")}
                    value={assignmentValue(q.data)}
                    onChange={(v) => choose(q.data, v)}
                    allowDeselect={false}
                    disabled={assign.isPending}
                    w="100%"
                    maw={300}
                  />
                ) : (
                  <Text key="a" size="sm">
                    {q.data.mode === "none" ? "no set" : q.data.mode === "inherit" ? "its site's set (or the default)" : "a set chosen for it"}
                  </Text>
                ),
              ],
              [
                "Set",
                q.data.set ? (
                  <Text key="s" size="sm">
                    <Anchor component={Link} to={`/config/sets/${q.data.set.id}/halow`} size="sm">
                      {q.data.set.name}
                    </Anchor>{" "}
                    <Text span c="dimmed" inherit>
                      ({VIA_LABELS[q.data.via]}, revision {q.data.set.rev})
                    </Text>
                  </Text>
                ) : (
                  <Text key="s" size="sm" c="dimmed">
                    none
                  </Text>
                ),
              ],
              q.data.set
                ? [
                    "Status",
                    <Stack key="st" gap={2}>
                      <Group gap={6}>
                        <SetStatusBadge status={q.data.status} />
                        {q.data.jobId && (
                          <Badge component={Link} to={`/jobs/${q.data.jobId}`} size="sm" variant="outline" tt="none" style={{ cursor: "pointer" }}>
                            job #{q.data.jobId}
                          </Badge>
                        )}
                        {q.data.appliedRev !== null && (
                          <Text size="xs" c="dimmed">
                            has revision {q.data.appliedRev}
                            {q.data.syncedAt ? <>, <RelativeTime value={q.data.syncedAt} /></> : null}
                          </Text>
                        )}
                      </Group>
                      {q.data.message && (
                        <Text size="xs" c={q.data.status === "failed" ? "red" : "dimmed"}>
                          {q.data.message}
                        </Text>
                      )}
                    </Stack>,
                  ]
                : null,
              q.data.set
                ? [
                    "Settings it manages",
                    q.data.paths.length ? (
                      <Group key="p" gap={4}>
                        {q.data.paths.map((p) => (
                          <Badge key={p} size="sm" variant="light" color="gray" ff="monospace" tt="none">
                            {p}
                          </Badge>
                        ))}
                      </Group>
                    ) : (
                      <Text key="p" size="sm" c="dimmed">
                        none: the set gives HaLow units nothing
                      </Text>
                    ),
                  ]
                : null,
              [
                "Mesh",
                q.data.mesh ? (
                  <Text key="m" size="sm">
                    <Anchor component={Link} to={`/config/meshes/${q.data.mesh.id}`} size="sm">
                      {q.data.mesh.name}
                    </Anchor>{" "}
                    <Text span c="dimmed" inherit>
                      ({q.data.mesh.role}; the mesh owns its halow.mesh_* settings)
                    </Text>
                  </Text>
                ) : (
                  <Text key="m" size="sm" c="dimmed">
                    not in a mesh
                  </Text>
                ),
              ],
            ]}
          />
          {isOperator && q.data.set && (
            <Group>
              <Button size="xs" variant="default" leftSection={<IconRefresh size={14} />} loading={sync.isPending} onClick={() => sync.mutate(q.data.set!.id)}>
                Sync now
              </Button>
            </Group>
          )}
        </Stack>
      )}
    </SectionCard>
  );
}
