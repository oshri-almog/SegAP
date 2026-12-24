/*
 * The access policy's saved revisions (GET /policy/revisions): who saved which and why, which one is applied; one
 * revision read-only with its difference from the newest; and, for admins, saving an older one as the newest
 * (POST /policy/rollback), which still needs Apply.
 */
import { Badge, Button, Group, Modal, Stack, Tabs, Text, TextInput, Tooltip } from "@mantine/core";
import { IconArrowBackUp, IconEye } from "@tabler/icons-react";
import type { Policy, PolicyRevisionSummary, PolicyTargetOption, PolicyView } from "@segap/shared";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { api } from "../../api/client";
import { notifySuccess } from "../../api/errors";
import { usePolicyRevision, usePolicyRevisions } from "../../api/hooks";
import { DataTable } from "../../components/DataTable";
import { DiffView } from "../../components/DiffView";
import { ErrorAlert, Loading, QueryView, RelativeTime } from "../../components/common";
import { formatDateTime } from "../../lib/format";
import { RulesTable } from "./RulesCard";
import { TargetList } from "./TargetPicker";

function RevisionView({ rev, newest, optionsByValue }: { rev: number; newest: { rev: number | null; policy: Policy }; optionsByValue: Map<string, PolicyTargetOption> }) {
  const q = usePolicyRevision(rev);
  return (
    <QueryView query={q} loadingLabel={`Loading revision ${rev}…`}>
      {(r) => (
        <Stack gap="sm">
          <Text size="sm" c="dimmed">
            Saved {formatDateTime(r.savedAt)}
            {r.savedBy ? ` by ${r.savedBy}` : ""}
            {r.comment ? `: ${r.comment}` : ""}
          </Text>
          <Tabs defaultValue="rules" keepMounted={false}>
            <Tabs.List mb="sm">
              <Tabs.Tab value="rules">Rules ({r.policy.rules.length})</Tabs.Tab>
              <Tabs.Tab value="sets">Sets ({Object.keys(r.policy.sets).length})</Tabs.Tab>
              {newest.rev !== null && newest.rev !== rev && <Tabs.Tab value="diff">Compared with revision {newest.rev}</Tabs.Tab>}
            </Tabs.List>
            <Tabs.Panel value="rules">
              {r.policy.rules.length === 0 ? <Text size="sm" c="dimmed">No rules.</Text> : <RulesTable rules={r.policy.rules} optionsByValue={optionsByValue} />}
              <Text size="sm" mt="xs" c="dimmed">
                Tailnet block: {r.policy.tailnet.manage ? "managed" : "not managed"}.
              </Text>
            </Tabs.Panel>
            <Tabs.Panel value="sets">
              <Stack gap={6}>
                {Object.keys(r.policy.sets).length === 0 && <Text size="sm" c="dimmed">No sets.</Text>}
                {Object.entries(r.policy.sets).map(([n, list]) => (
                  <Group key={n} gap="sm" align="flex-start" wrap="nowrap">
                    <Text size="sm" ff="monospace" w={140}>
                      set:{n}
                    </Text>
                    <TargetList values={list} optionsByValue={optionsByValue} empty="empty" />
                  </Group>
                ))}
              </Stack>
            </Tabs.Panel>
            <Tabs.Panel value="diff">
              <DiffView before={r.policy} after={newest.policy} beforeLabel={`revision ${rev}`} afterLabel={`revision ${newest.rev}`} />
            </Tabs.Panel>
          </Tabs>
        </Stack>
      )}
    </QueryView>
  );
}

export function HistoryDialog({
  view,
  canRollback,
  rollbackBlocked,
  optionsByValue,
  onClose,
  onRolledBack,
}: {
  view: PolicyView;
  canRollback: boolean;
  /** Why rolling back is off now (unsaved edits), or null. */
  rollbackBlocked: string | null;
  optionsByValue: Map<string, PolicyTargetOption>;
  onClose: () => void;
  onRolledBack: (v: PolicyView) => void;
}) {
  const list = usePolicyRevisions();
  const [viewing, setViewing] = useState<number | null>(null);
  const [rollingBack, setRollingBack] = useState<PolicyRevisionSummary | null>(null);
  const [comment, setComment] = useState("");
  const rollback = useMutation({
    mutationFn: (v: { rev: number; comment: string }) => api.post<PolicyView>("/policy/rollback", { rev: v.rev, comment: v.comment || undefined }),
    onSuccess: (v, vars) => {
      notifySuccess(`Revision ${vars.rev} is saved again as revision ${v.rev}. Apply it to put it in place on the devices and the tailnet.`, "Rolled back");
      setRollingBack(null);
      setComment("");
      onRolledBack(v);
    },
  });

  return (
    <Modal opened onClose={onClose} title={viewing !== null ? `Access policy revision ${viewing}` : "Access policy history"} size="80rem">
      {viewing !== null ? (
        <Stack gap="md">
          <RevisionView rev={viewing} newest={{ rev: view.rev, policy: view.policy }} optionsByValue={optionsByValue} />
          <Group justify="flex-end">
            <Button variant="default" onClick={() => setViewing(null)}>
              Back to the list
            </Button>
          </Group>
        </Stack>
      ) : rollingBack ? (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            rollback.mutate({ rev: rollingBack.rev, comment: comment.trim() });
          }}
        >
          <Stack gap="sm">
            <Text size="sm">
              Revision {rollingBack.rev} ({rollingBack.rules} rule{rollingBack.rules === 1 ? "" : "s"}, saved {formatDateTime(rollingBack.savedAt)}) is saved again as the
              newest revision. Nothing changes on the devices or the tailnet until you apply it.
            </Text>
            <TextInput label="Comment (optional)" placeholder={`back to rev ${rollingBack.rev}`} value={comment} onChange={(e) => setComment(e.currentTarget.value)} maxLength={500} data-autofocus />
            <Group justify="flex-end">
              <Button variant="default" onClick={() => setRollingBack(null)}>
                Cancel
              </Button>
              <Button type="submit" color="orange" leftSection={<IconArrowBackUp size={16} />} loading={rollback.isPending}>
                Roll back to revision {rollingBack.rev}
              </Button>
            </Group>
          </Stack>
        </form>
      ) : list.isPending ? (
        <Loading label="Loading the history…" />
      ) : list.isError ? (
        <ErrorAlert error={list.error} onRetry={() => void list.refetch()} />
      ) : (
        <DataTable
          data={list.data}
          rowKey={(r) => String(r.rev)}
          itemsName="revisions"
          minWidth={760}
          initialSort={{ key: "rev", dir: "desc" }}
          empty={<Text size="sm" c="dimmed" p="sm">Nothing saved yet.</Text>}
          columns={[
            {
              key: "rev",
              header: "Revision",
              sort: (r) => r.rev,
              render: (r) => (
                <Group gap={6} wrap="nowrap">
                  <Text size="sm" fw={500}>
                    {r.rev}
                  </Text>
                  {r.rev === view.rev && (
                    <Badge size="xs" variant="light" tt="none">
                      newest
                    </Badge>
                  )}
                  {r.applied && (
                    <Badge size="xs" variant="light" color="teal" tt="none">
                      applied
                    </Badge>
                  )}
                </Group>
              ),
            },
            { key: "saved", header: "Saved", sort: (r) => r.savedAt, render: (r) => <Text size="sm"><RelativeTime value={r.savedAt} /></Text> },
            { key: "by", header: "By", sort: (r) => r.savedBy ?? "", render: (r) => <Text size="sm">{r.savedBy ?? "—"}</Text> },
            { key: "rules", header: "Rules", align: "right", sort: (r) => r.rules, render: (r) => <Text size="sm">{r.rules}</Text> },
            { key: "comment", header: "Comment", render: (r) => <Text size="sm" c={r.comment ? undefined : "dimmed"}>{r.comment ?? ""}</Text> },
            {
              key: "actions",
              header: "",
              align: "right",
              render: (r) => (
                <Group gap={4} justify="flex-end" wrap="nowrap">
                  <Button size="compact-xs" variant="subtle" leftSection={<IconEye size={14} />} onClick={() => setViewing(r.rev)}>
                    View
                  </Button>
                  {canRollback && r.rev !== view.rev && (
                    <Tooltip label={rollbackBlocked ?? ""} disabled={!rollbackBlocked} withArrow>
                      <Button size="compact-xs" variant="subtle" color="orange" leftSection={<IconArrowBackUp size={14} />} disabled={!!rollbackBlocked} onClick={() => setRollingBack(r)}>
                        Roll back
                      </Button>
                    </Tooltip>
                  )}
                </Group>
              ),
            },
          ]}
        />
      )}
    </Modal>
  );
}
