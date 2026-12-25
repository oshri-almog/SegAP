/*
 * A set's saved revisions (GET /config-sets/:id/revisions): who saved which and why; one revision with its
 * difference from the newest; and, for admins, Roll back (POST /config-sets/:id/rollback with the newest revision as
 * the base), which saves the old document as a new revision and sends it to every member at once.
 */
import { Badge, Button, Group, Modal, Stack, Text, Tooltip } from "@mantine/core";
import { IconArrowBackUp, IconEye } from "@tabler/icons-react";
import type { ConfigSetRevision, ConfigSetSyncResult, ConfigSetView } from "@segap/shared";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { ApiError, api, seg } from "../../../api/client";
import { notifyError, notifySuccess } from "../../../api/errors";
import { useConfigSetRevision, useConfigSetRevisions } from "../../../api/configSets";
import { DataTable } from "../../../components/DataTable";
import { DiffView } from "../../../components/DiffView";
import { QueryView, RelativeTime } from "../../../components/common";
import { formatDateTime } from "../../../lib/format";
import { docToDraft, draftToDoc, setsText, docCounts } from "../../../lib/configSets";

function RevisionView({ setId, rev, newest }: { setId: string; rev: number; newest: { rev: number; doc: unknown } }) {
  const q = useConfigSetRevision(setId, rev);
  return (
    <QueryView query={q} loadingLabel={`Loading revision ${rev}…`}>
      {(r) => {
        const doc = draftToDoc(docToDraft(r.doc));
        return (
          <Stack gap="sm">
            <Text size="sm" c="dimmed">
              Saved {formatDateTime(r.createdAt)}
              {r.user ? ` by ${r.user.username}` : ""}
              {r.comment ? `: ${r.comment}` : ""}. It sets {setsText(docCounts(docToDraft(r.doc))).join(", ") || "nothing"}.
            </Text>
            {rev === newest.rev ? (
              <Text size="sm">This is the newest revision.</Text>
            ) : (
              <DiffView before={doc} after={newest.doc} beforeLabel={`revision ${rev}`} afterLabel={`revision ${newest.rev} (newest)`} />
            )}
          </Stack>
        );
      }}
    </QueryView>
  );
}

export function HistoryTab({
  view,
  current,
  canRollback,
  rollbackBlocked,
  onRolledBack,
}: {
  view: ConfigSetView;
  /** The newest revision's document (as saved). */
  current: unknown;
  canRollback: boolean;
  rollbackBlocked: string | null;
  onRolledBack: (set: ConfigSetView, sync: ConfigSetSyncResult) => void;
}) {
  const list = useConfigSetRevisions(view.id);
  const [viewing, setViewing] = useState<number | null>(null);
  const [rollingBack, setRollingBack] = useState<ConfigSetRevision | null>(null);
  const rollback = useMutation({
    mutationFn: (rev: number) => api.post<{ set: ConfigSetView; sync: ConfigSetSyncResult }>(`/config-sets/${seg(view.id)}/rollback`, { rev, baseRev: view.rev }),
    meta: { silent: true },
    onSuccess: (r, rev) => {
      setRollingBack(null);
      notifySuccess(`Revision ${rev} is saved again as revision ${r.set.rev} and sent to the set's devices and units.`, "Rolled back");
      onRolledBack(r.set, r.sync);
    },
    onError: (e) => {
      setRollingBack(null);
      notifyError(e, e instanceof ApiError && e.status === 409 ? "Someone saved the set meanwhile: reload and try again" : "Not rolled back");
    },
  });

  return (
    <Stack gap="sm">
      <QueryView query={list} loadingLabel="Loading the history…">
        {(revs) => (
          <DataTable<ConfigSetRevision>
            data={revs}
            rowKey={(r) => String(r.rev)}
            itemsName="revisions"
            minWidth={720}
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
                  </Group>
                ),
              },
              { key: "name", header: "Name", render: (r) => <Text size="sm">{r.name}</Text> },
              { key: "saved", header: "Saved", sort: (r) => r.createdAt, render: (r) => <Text size="sm"><RelativeTime value={r.createdAt} /></Text> },
              { key: "by", header: "By", render: (r) => <Text size="sm">{r.user?.username ?? "the server"}</Text> },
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
      </QueryView>
      {viewing !== null && (
        <Modal opened onClose={() => setViewing(null)} title={`Revision ${viewing}`} size="80rem">
          <RevisionView setId={view.id} rev={viewing} newest={{ rev: view.rev, doc: current }} />
        </Modal>
      )}
      {rollingBack && (
        <Modal opened onClose={() => setRollingBack(null)} title={`Roll back to revision ${rollingBack.rev}?`}>
          <Stack gap="sm">
            <Text size="sm">
              Revision {rollingBack.rev} (saved {formatDateTime(rollingBack.createdAt)}) is saved again as revision {view.rev + 1} and sent at once to the{" "}
              {view.devices} device{view.devices === 1 ? "" : "s"} and {view.units} unit{view.units === 1 ? "" : "s"} that follow the set.
            </Text>
            <Group justify="flex-end">
              <Button variant="default" onClick={() => setRollingBack(null)}>
                Cancel
              </Button>
              <Button color="orange" leftSection={<IconArrowBackUp size={16} />} loading={rollback.isPending} onClick={() => rollback.mutate(rollingBack.rev)}>
                Roll back to revision {rollingBack.rev}
              </Button>
            </Group>
          </Stack>
        </Modal>
      )}
    </Stack>
  );
}
