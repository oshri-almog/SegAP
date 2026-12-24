/*
 * The tailnet part of the policy: whether SegAP manages its block in the tailnet policy file (part of the draft),
 * whether the server's Tailscale API access can read and write that file, the last write (revision, time, error),
 * and putting the previous block back (POST /policy/tailnet/rollback).
 */
import { Alert, Anchor, Button, Stack, Switch, Text } from "@mantine/core";
import { modals } from "@mantine/modals";
import { IconAlertTriangle, IconArrowBackUp } from "@tabler/icons-react";
import type { PolicyApplyResult, PolicyView } from "@segap/shared";
import { useMutation } from "@tanstack/react-query";
import { Link } from "react-router";
import { api } from "../../api/client";
import { notifyError, notifySuccess } from "../../api/errors";
import { KeyValue, RelativeTime, SectionCard } from "../../components/common";

const yesNo = (v: boolean) => (v ? "yes" : "no");

export function TailnetCard({
  view,
  manage,
  onManage,
  canEdit,
  isAdmin,
  onRolledBack,
}: {
  view: PolicyView;
  /** The draft's setting. */
  manage: boolean;
  onManage: (on: boolean) => void;
  canEdit: boolean;
  isAdmin: boolean;
  onRolledBack: () => void;
}) {
  const t = view.tailnet;
  const rollback = useMutation({
    mutationFn: () => api.post<PolicyApplyResult["tailnet"]>("/policy/tailnet/rollback", {}),
    meta: { silent: true },
    onSuccess: (r) => {
      if (r.result === "failed") notifyError(new Error(r.message ?? "Tailscale refused it"), "The previous block wasn't put back");
      else if (r.result === "skipped") notifyError(new Error(r.message ?? "The tailnet policy file wasn't changed"), "Nothing put back");
      else notifySuccess(r.result === "unchanged" ? "The tailnet policy file already had that block." : "The previous SegAP block is back in the tailnet policy file.");
      onRolledBack();
    },
    onError: (e) => {
      notifyError(e, "The previous block wasn't put back");
      onRolledBack();
    },
  });
  const confirmRollback = () =>
    modals.openConfirmModal({
      title: "Put the previous tailnet block back?",
      children: (
        <Text size="sm">
          The SegAP block in the tailnet policy file goes back to what it was before SegAP last wrote it. Everything else in the policy file, edits made
          there since included, stays as it is. The devices keep their rules.
        </Text>
      ),
      labels: { confirm: "Put it back", cancel: "Cancel" },
      confirmProps: { color: "orange" },
      onConfirm: () => rollback.mutate(),
    });
  return (
    <SectionCard title="Tailnet">
      <Stack gap="sm">
        <Switch
          label="Manage the SegAP block in the tailnet policy file"
          description="The rules' tailnet part becomes grants between two SegAP comment lines in the policy file's grants; nothing else there changes. Tailscale's policy only grants: deny rules are enforced by the SegAP devices."
          checked={manage}
          disabled={!canEdit}
          onChange={(e) => onManage(e.currentTarget.checked)}
        />
        <KeyValue
          labelWidth={150}
          items={[
            ["Reads the policy file", yesNo(t.canRead)],
            ["Writes the policy file", yesNo(t.canWrite)],
            [
              "Last written",
              t.writtenAt ? (
                <Text size="sm">
                  {t.writtenRev !== null ? `revision ${t.writtenRev}, ` : ""}
                  <RelativeTime value={t.writtenAt} />
                </Text>
              ) : (
                "never"
              ),
            ],
          ]}
        />
        {!t.canWrite && (
          <Text size="xs" c="dimmed">
            To let the server write the block, give its Tailscale OAuth client the Policy File: Write scope
            {isAdmin ? (
              <>
                {" "}
                (<Anchor component={Link} to="/admin/tailscale" size="xs">Admin → Tailscale → API access</Anchor>)
              </>
            ) : null}
            . Until then, Check shows the block to copy into the policy file by hand.
          </Text>
        )}
        {t.lastError && (
          <Alert color="red" variant="light" icon={<IconAlertTriangle size={18} />} title="Last write">
            {t.lastError}
          </Alert>
        )}
        {isAdmin && t.canRollback && (
          <div>
            <Button variant="default" size="xs" leftSection={<IconArrowBackUp size={14} />} onClick={confirmRollback} loading={rollback.isPending} disabled={!t.canWrite}>
              Put the previous tailnet block back
            </Button>
          </div>
        )}
      </Stack>
    </SectionCard>
  );
}
