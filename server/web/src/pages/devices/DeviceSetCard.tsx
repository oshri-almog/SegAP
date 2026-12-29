/*
 * A device's config set (GET /devices/:id/config-set): which set it follows (chosen for it, its site's, the default,
 * or none) and why, its sync state with the message and problems, and the revision it has. Admins choose the set
 * (PUT /devices/:id/config-set); operators and admins Sync now (POST /config-sets/:setId/sync with this device).
 */
import { Anchor, Button, Group, List, Select, Stack, Text } from "@mantine/core";
import { modals } from "@mantine/modals";
import { IconRefresh, IconStack3 } from "@tabler/icons-react";
import type { ConfigSetMode, ConfigSetSyncResult, DeviceSetState } from "@segap/shared";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router";
import { api, seg } from "../../api/client";
import { isApiError, notifySuccess } from "../../api/errors";
import { cfgKeys, useConfigSets, useDeviceSetState } from "../../api/configSets";
import { useRole } from "../../auth/roles";
import { ErrorAlert, KeyValue, Loading, RelativeTime, SectionCard } from "../../components/common";
import { VIA_LABELS } from "../../lib/configSets";
import { SetStatusBadge } from "../config/parts";

/** The assignment select's value: "inherit", "none" or "set:<id>". */
export const assignmentValue = (s: Pick<DeviceSetState, "mode" | "set">): string => (s.mode === "set" && s.set ? `set:${s.set.id}` : s.mode);

export function assignmentBody(value: string): { mode: ConfigSetMode; setId: string | null } {
  if (value.startsWith("set:")) return { mode: "set", setId: value.slice(4) };
  return { mode: value === "none" ? "none" : "inherit", setId: null };
}

/** The select's options: the site's set (or the default), no set, and every set by name. */
export function assignmentOptions(sets: { id: string; name: string; isDefault: boolean }[], inheritLabel: string) {
  return [
    { value: "inherit", label: inheritLabel },
    { value: "none", label: "No set" },
    ...sets.map((s) => ({ value: `set:${s.id}`, label: `${s.name}${s.isDefault ? " (the default)" : ""}` })),
  ];
}

export function DeviceSetCard({ deviceId, noun }: { deviceId: string; noun: "phone" | "router" }) {
  const q = useDeviceSetState(deviceId);
  const sets = useConfigSets();
  const { isAdmin, isOperator } = useRole();
  const qc = useQueryClient();

  const assign = useMutation({
    mutationFn: (value: string) => api.put<{ state: DeviceSetState }>(`/devices/${seg(deviceId)}/config-set`, assignmentBody(value)),
    onSuccess: (r) => {
      qc.setQueryData(cfgKeys.deviceSet(deviceId), { state: r.state });
      void qc.invalidateQueries({ queryKey: cfgKeys.all });
      void qc.invalidateQueries({ queryKey: ["devices", "config", deviceId] });
      notifySuccess(r.state.set ? `The ${noun} follows ${r.state.set.name} now.` : `The ${noun} follows no set now.`, "Config set changed");
    },
  });
  const sync = useMutation({
    mutationFn: (setId: string) => api.post<ConfigSetSyncResult>(`/config-sets/${seg(setId)}/sync`, { deviceIds: [deviceId] }),
    onSuccess: (r) => {
      const d = r.devices[0];
      notifySuccess(d ? `${d.name}: ${d.result === "pushed" ? "sent" : d.result === "unchanged" ? "no change needed" : d.result === "pending" ? "it gets the set when it connects" : `failed${d.message ? `: ${d.message}` : ""}`}.` : "Synced.");
      void qc.invalidateQueries({ queryKey: cfgKeys.deviceSet(deviceId) });
      void qc.invalidateQueries({ queryKey: ["devices", "config", deviceId] });
    },
  });

  // a server without global configuration answers 404: no card
  if (q.isError && isApiError(q.error, 404)) return null;

  const choose = (state: DeviceSetState, value: string | null) => {
    if (!value || value === assignmentValue(state)) return;
    const target = value === "none" ? "no set" : value === "inherit" ? "its site's set (or the default)" : `the set ${sets.data?.find((s) => `set:${s.id}` === value)?.name ?? ""}`;
    modals.openConfirmModal({
      title: `Follow ${target}?`,
      children: (
        <Text size="sm">
          {value === "none"
            ? `The ${noun} keeps the set's profiles and networks as its own (with new ids), and its blocked and fixed clients. Nothing is put back from a set any more.`
            : `The old set's items are removed from the ${noun} and the new set's added; its own profiles and networks stay.`}
        </Text>
      ),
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
                    <Anchor component={Link} to={`/config/sets/${q.data.set.id}`} size="sm">
                      {q.data.set.name}
                    </Anchor>{" "}
                    <Text span c="dimmed" inherit>
                      ({VIA_LABELS[q.data.via]}, revision {q.data.set.rev})
                    </Text>
                  </Text>
                ) : (
                  <Text key="s" size="sm" c="dimmed">
                    none: it keeps its own configuration
                  </Text>
                ),
              ],
              q.data.set
                ? [
                    "Status",
                    <Stack key="st" gap={2}>
                      <Group gap={6}>
                        <SetStatusBadge status={q.data.status} />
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
                      {q.data.problems.length > 0 && (
                        <List size="xs" c="red" spacing={0}>
                          {q.data.problems.map((p, i) => (
                            <List.Item key={i}>{p}</List.Item>
                          ))}
                        </List>
                      )}
                    </Stack>,
                  ]
                : null,
              q.data.set
                ? [
                    "From the set here",
                    <Text key="m" size="sm">
                      {q.data.managed.profiles.length} profile(s), {q.data.managed.networks.length} network(s), {q.data.managed.blocked.length} blocked, {q.data.managed.fixed.length} fixed
                      address(es)
                    </Text>,
                  ]
                : null,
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
