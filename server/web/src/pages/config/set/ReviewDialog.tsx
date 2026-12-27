/*
 * Review changes (POST /config-sets/:id/check): what saving the draft would do on each device and HaLow unit, the
 * set's own problems (nothing is saved while there is one) and warnings, and the difference from the saved revision.
 * Then Save and apply (PUT with the revision the edit started from): every device and unit following the set gets it.
 */
import { Alert, Anchor, Badge, Button, Group, List, Modal, Stack, Tabs, Text, TextInput } from "@mantine/core";
import { IconAlertTriangle, IconDeviceFloppy } from "@tabler/icons-react";
import type { ConfigSetCheckResult, ConfigSetDocInput } from "@segap/shared";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Link } from "react-router";
import { api, seg } from "../../../api/client";
import { DataTable } from "../../../components/DataTable";
import { DiffView } from "../../../components/DiffView";
import { ErrorAlert, Loading } from "../../../components/common";
import { ProblemList } from "../parts";

const CHANGE_WORDS: Record<ConfigSetCheckResult["devices"][number]["change"], { text: string; color: string }> = {
  none: { text: "no change", color: "gray" },
  change: { text: "changes", color: "blue" },
  problem: { text: "can't take it", color: "red" },
  pending: { text: "offline: later", color: "yellow" },
};

function ChangeBadge({ change }: { change: keyof typeof CHANGE_WORDS }) {
  const w = CHANGE_WORDS[change];
  return (
    <Badge size="sm" variant="light" color={w.color} tt="none">
      {w.text}
    </Badge>
  );
}

export function CheckResultView({ result }: { result: ConfigSetCheckResult }) {
  const changing = result.devices.filter((d) => d.change === "change").length + result.units.filter((u) => u.change === "change").length;
  const problems = result.devices.filter((d) => d.change === "problem").length + result.units.filter((u) => u.change === "problem").length;
  return (
    <Stack gap="sm">
      {result.problems.length > 0 && (
        <Alert color="red" variant="light" icon={<IconAlertTriangle size={18} />} title="Fix these before saving">
          <ProblemList items={result.problems} />
        </Alert>
      )}
      {result.warnings.length > 0 && (
        <Alert color="orange" variant="light" icon={<IconAlertTriangle size={18} />} title="Warnings">
          <ProblemList items={result.warnings} color="orange" />
        </Alert>
      )}
      <Text size="sm">
        {changing} device{changing === 1 ? "" : "s"} and unit{changing === 1 ? "" : "s"} change
        {problems ? `; ${problems} can't take the set and keep${problems === 1 ? "s" : ""} what it has (its state shows why)` : ""}.
      </Text>
      <Tabs defaultValue="devices" keepMounted={false}>
        <Tabs.List mb="xs">
          <Tabs.Tab value="devices">Devices ({result.devices.length})</Tabs.Tab>
          <Tabs.Tab value="units">HaLow units ({result.units.length})</Tabs.Tab>
        </Tabs.List>
        <Tabs.Panel value="devices">
          <DataTable
            data={result.devices}
            rowKey={(d) => d.deviceId}
            itemsName="devices"
            minWidth={640}
            initialSort={{ key: "change", dir: "asc" }}
            empty={<Text size="sm" c="dimmed" p="sm">No phone or router follows this set.</Text>}
            columns={[
              { key: "name", header: "Device", sort: (d) => d.name.toLowerCase(), render: (d) => <Anchor component={Link} to={`/devices/${d.deviceId}`} size="sm">{d.name}</Anchor> },
              { key: "change", header: "Result", sort: (d) => ["problem", "change", "pending", "none"].indexOf(d.change), render: (d) => <ChangeBadge change={d.change} />, filter: (d) => CHANGE_WORDS[d.change].text },
              {
                key: "what",
                header: "What changes",
                render: (d) =>
                  d.summary.length || d.problems.length ? (
                    <Stack gap={2}>
                      {d.summary.length > 0 && (
                        <List size="sm" spacing={0}>
                          {d.summary.map((s, i) => <List.Item key={i}>{s}</List.Item>)}
                        </List>
                      )}
                      <ProblemList items={d.problems} />
                    </Stack>
                  ) : (
                    <Text size="sm" c="dimmed">—</Text>
                  ),
              },
            ]}
          />
        </Tabs.Panel>
        <Tabs.Panel value="units">
          <DataTable
            data={result.units}
            rowKey={(u) => u.nodeId}
            itemsName="units"
            minWidth={640}
            initialSort={{ key: "change", dir: "asc" }}
            empty={<Text size="sm" c="dimmed" p="sm">No HaLow unit follows this set.</Text>}
            columns={[
              { key: "name", header: "Unit", sort: (u) => u.name.toLowerCase(), render: (u) => <Anchor component={Link} to={`/nodes/${u.nodeId}`} size="sm">{u.name}</Anchor> },
              { key: "change", header: "Result", sort: (u) => ["problem", "change", "pending", "none"].indexOf(u.change), render: (u) => <ChangeBadge change={u.change} /> },
              {
                key: "paths",
                header: "Settings that change",
                render: (u) => (
                  <Stack gap={2}>
                    {u.paths.length > 0 ? (
                      <Group gap={4}>
                        {u.paths.map((p) => (
                          <Badge key={p} size="sm" variant="light" color="gray" ff="monospace" tt="none">
                            {p}
                          </Badge>
                        ))}
                      </Group>
                    ) : (
                      <Text size="sm" c="dimmed">—</Text>
                    )}
                    <ProblemList items={u.problems} />
                  </Stack>
                ),
              },
            ]}
          />
        </Tabs.Panel>
      </Tabs>
    </Stack>
  );
}

export function ReviewDialog({
  setId,
  rev,
  before,
  after,
  saving,
  canSave,
  onClose,
  onSave,
}: {
  setId: string;
  rev: number;
  before: unknown;
  after: ConfigSetDocInput;
  saving: boolean;
  canSave: boolean;
  onClose: () => void;
  onSave: (comment: string) => void;
}) {
  const [comment, setComment] = useState("");
  const check = useQuery({
    queryKey: ["config-sets", "check", setId, JSON.stringify(after)],
    queryFn: () => api.post<ConfigSetCheckResult>(`/config-sets/${seg(setId)}/check`, { doc: after }),
    staleTime: 0,
    gcTime: 0,
    retry: false,
  });
  const blocked = !!check.data && check.data.problems.length > 0;
  return (
    <Modal opened onClose={onClose} title="Review changes" size="80rem">
      <Stack gap="md">
        {check.isPending ? (
          <Loading label="Checking what saving would do…" />
        ) : check.isError ? (
          <ErrorAlert error={check.error} title="The check failed" onRetry={() => void check.refetch()} />
        ) : (
          <CheckResultView result={check.data} />
        )}
        <Stack gap={4}>
          <Text size="sm" fw={600}>
            Changes to the set
          </Text>
          <DiffView before={before} after={after} beforeLabel={`revision ${rev}`} afterLabel="your draft" />
        </Stack>
        <TextInput label="Comment (optional)" placeholder="What and why: Guests off at night" value={comment} onChange={(e) => setComment(e.currentTarget.value)} maxLength={500} />
        <Text size="xs" c="dimmed">
          Saving stores revision {rev + 1} and sends it to every device and unit that follows the set: online ones now, the others when they come back.
        </Text>
        <Group justify="flex-end">
          <Button variant="default" onClick={onClose}>
            Cancel
          </Button>
          {canSave && (
            <Button leftSection={<IconDeviceFloppy size={16} />} loading={saving} disabled={!check.data || blocked} onClick={() => onSave(comment.trim())}>
              Save and apply
            </Button>
          )}
        </Group>
      </Stack>
    </Modal>
  );
}
