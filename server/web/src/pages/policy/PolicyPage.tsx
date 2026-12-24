/*
 * Access policy (ACCESS-POLICY.md "The page"): one policy for the whole fleet, saying who may reach what across
 * every SegAP network, the HaLow boards, the tailnet and the internet. The rules in order, the named sets and the
 * tailnet block are edited as a draft; Check shows what it would do on each device and in the tailnet policy
 * file; Save stores a revision (409 when someone saved meanwhile); Apply puts a saved revision in place; History
 * lists the revisions and rolls back; Test access asks who reaches what.
 *
 * Everyone signed in reads the page and tests access; operators may also edit a draft to check it; admins save,
 * apply and roll back.
 */
import { Alert, Badge, Box, Button, Grid, Group, Modal, Paper, Stack, Text, TextInput, Tooltip } from "@mantine/core";
import { IconAlertTriangle, IconChecklist, IconDeviceFloppy, IconHistory, IconRocket, IconX } from "@tabler/icons-react";
import type { Policy, PolicyApplyResult, PolicyCheckResult, PolicyView } from "@segap/shared";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { ApiError, api } from "../../api/client";
import { notifyError, notifySuccess } from "../../api/errors";
import { qk, usePolicy, usePolicyTargets } from "../../api/hooks";
import { useRole } from "../../auth/roles";
import { DiffView } from "../../components/DiffView";
import { ErrorAlert, InfoAlert, Loading, PageHeader, RelativeTime, SectionCard } from "../../components/common";
import { isObj } from "../../lib/json";
import { optionMap, samePolicy } from "../../lib/policy";
import { ApplyDialog } from "./ApplyDialog";
import { CheckResultView } from "./CheckResult";
import { HistoryDialog } from "./HistoryDialog";
import { RulesCard } from "./RulesCard";
import { SetsCard } from "./SetsCard";
import { TailnetCard } from "./TailnetCard";
import { TestAccessCard } from "./TestAccessCard";

interface Base {
  rev: number | null;
  policy: Policy;
}

function SaveDialog({ base, draft, saving, onClose, onSave }: { base: Base; draft: Policy; saving: boolean; onClose: () => void; onSave: (comment: string) => void }) {
  const [comment, setComment] = useState("");
  return (
    <Modal opened onClose={onClose} title="Save the access policy" size="xl">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          onSave(comment.trim());
        }}
      >
        <Stack gap="md">
          <DiffView before={base.policy} after={draft} beforeLabel={base.rev === null ? "nothing saved" : `revision ${base.rev}`} afterLabel="your draft" />
          <TextInput label="Comment (optional)" placeholder="What and why: Kids may print" value={comment} onChange={(e) => setComment(e.currentTarget.value)} maxLength={500} data-autofocus />
          <Text size="xs" c="dimmed">
            Saving stores a new revision. The devices and the tailnet keep their current rules until it is applied.
          </Text>
          <Group justify="flex-end">
            <Button variant="default" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" leftSection={<IconDeviceFloppy size={16} />} loading={saving}>
              Save revision {(base.rev ?? 0) + 1}
            </Button>
          </Group>
        </Stack>
      </form>
    </Modal>
  );
}

/** Saved revision, who saved it, and whether it is the applied one. */
function StatusLine({ view }: { view: PolicyView }) {
  if (view.rev === null) {
    return <Text size="sm" c="dimmed">Nothing saved yet: no rules, every network works as configured on its device.</Text>;
  }
  return (
    <Group gap="xs" wrap="wrap">
      <Text size="sm" c="dimmed">
        Revision
      </Text>
      <Badge variant="light">{view.rev}</Badge>
      <Text size="sm" c="dimmed">
        saved <RelativeTime value={view.savedAt} />
        {view.savedBy ? ` by ${view.savedBy}` : ""}
        {view.comment ? ` (${view.comment})` : ""} ·
      </Text>
      {view.appliedRev === null ? (
        <Badge color="gray" variant="light" tt="none">
          never applied
        </Badge>
      ) : view.appliedRev === view.rev ? (
        <Text size="sm" c="dimmed">
          applied <RelativeTime value={view.appliedAt} />
        </Text>
      ) : (
        <Text size="sm" c="dimmed">
          revision {view.appliedRev} is applied (<RelativeTime value={view.appliedAt} />)
        </Text>
      )}
    </Group>
  );
}

export function PolicyPage() {
  const { isOperator, isAdmin } = useRole();
  const qc = useQueryClient();
  const view = usePolicy();
  const targets = usePolicyTargets();
  const options = targets.data ?? [];
  const optionsByValue = useMemo(() => optionMap(targets.data), [targets.data]);

  const [base, setBase] = useState<Base | null>(null);
  const [draft, setDraft] = useState<Policy | null>(null);
  // a newer revision arrived while the draft had edits
  const [remote, setRemote] = useState<number | null>(null);
  // a save refused because someone saved first: the revision they saved, or 0 when unknown
  const [conflict, setConflict] = useState<number | null>(null);
  const [reviewing, setReviewing] = useState(false);
  const [applying, setApplying] = useState(false);
  const [history, setHistory] = useState(false);
  const [checked, setChecked] = useState<{ result: PolicyCheckResult; policy: Policy } | null>(null);
  const [highlight, setHighlight] = useState<string | null>(null);

  const dirty = !!(base && draft && !samePolicy(base.policy, draft));
  const canEdit = isOperator;

  useEffect(() => {
    const v = view.data;
    if (!v) return;
    if (!base || !dirty || base.rev === v.rev) {
      if (!dirty) {
        setBase({ rev: v.rev, policy: v.policy });
        setDraft(v.policy);
        setRemote(null);
      }
    } else {
      setRemote(v.rev);
    }
  }, [view.data]);

  const takeView = (v: PolicyView) => {
    qc.setQueryData(qk.policy, v);
    setBase({ rev: v.rev, policy: v.policy });
    setDraft(v.policy);
    setRemote(null);
    setConflict(null);
    void qc.invalidateQueries({ queryKey: qk.policyRevisions });
  };

  const reload = async () => {
    setConflict(null);
    setRemote(null);
    const r = await view.refetch();
    if (r.data) {
      setBase({ rev: r.data.rev, policy: r.data.policy });
      setDraft(r.data.policy);
    }
  };

  const save = useMutation({
    mutationFn: (comment: string) => api.put<PolicyView>("/policy", { policy: draft, baseRev: base!.rev, comment: comment || undefined }),
    meta: { silent: true },
    onSuccess: (v) => {
      setReviewing(false);
      takeView(v);
      notifySuccess(`Saved as revision ${v.rev}. Apply it to put it in place on the devices and the tailnet.`, "Access policy saved");
    },
    onError: (e) => {
      setReviewing(false);
      if (e instanceof ApiError && e.status === 409) {
        const rev = isObj(e.details) && typeof e.details["rev"] === "number" ? e.details["rev"] : 0;
        setConflict(rev);
      } else notifyError(e, "Not saved");
    },
  });

  const check = useMutation({
    mutationFn: (p: Policy) => api.post<PolicyCheckResult>("/policy/check", { policy: p }),
    onSuccess: (result, p) => setChecked({ result, policy: p }),
  });

  const applied = (r: PolicyApplyResult) => {
    // not policyAll: the open dialog's check would run again for nothing
    void qc.invalidateQueries({ queryKey: qk.policy });
    void qc.invalidateQueries({ queryKey: qk.policyRevisions });
    void qc.invalidateQueries({ queryKey: ["devices", "acl"] });
    const failed = r.devices.filter((d) => d.result === "failed").length;
    if (failed === 0 && r.tailnet.result !== "failed") notifySuccess(`Revision ${r.rev} is applied.`, "Access policy applied");
  };

  if (view.isPending || (!base && !view.isError)) return <Loading label="Loading the access policy…" />;
  if (view.isError && !base) return <ErrorAlert error={view.error} onRetry={() => void view.refetch()} />;
  if (!base || !draft || !view.data) return <Loading />;
  const v = view.data;
  const checkStale = checked !== null && !samePolicy(checked.policy, draft);
  const sets = Object.keys(draft.sets);

  return (
    <Stack gap="md" pb={dirty ? 80 : 0}>
      <PageHeader
        title="Access policy"
        subtitle="Who may reach what across every SegAP network, the HaLow boards, the tailnet and the internet: one policy for the whole fleet."
        actions={
          <>
            <Tooltip label="Operators and admins check the policy" disabled={isOperator} withArrow>
              <Button variant="default" leftSection={<IconChecklist size={16} />} onClick={() => check.mutate(draft)} loading={check.isPending} disabled={!isOperator}>
                Check
              </Button>
            </Tooltip>
            <Tooltip label={!isAdmin ? "Admins save the access policy" : "No unsaved changes"} disabled={isAdmin && dirty} withArrow>
              <Button leftSection={<IconDeviceFloppy size={16} />} onClick={() => setReviewing(true)} disabled={!isAdmin || !dirty}>
                Save…
              </Button>
            </Tooltip>
            <Tooltip
              label={!isAdmin ? "Admins apply the access policy" : dirty ? "Save your edits first: Apply puts a saved revision in place" : "Nothing saved yet"}
              disabled={isAdmin && !dirty && v.rev !== null}
              withArrow
            >
              <Button color="teal" leftSection={<IconRocket size={16} />} onClick={() => setApplying(true)} disabled={!isAdmin || dirty || v.rev === null}>
                Apply…
              </Button>
            </Tooltip>
            <Button variant="default" leftSection={<IconHistory size={16} />} onClick={() => setHistory(true)}>
              History
            </Button>
          </>
        }
      />
      <StatusLine view={v} />

      {!isOperator && <InfoAlert>You can look at the access policy and test who reaches what; admins change it.</InfoAlert>}
      {isOperator && !isAdmin && <InfoAlert>You can try changes in a draft, check them and test access with them; only admins save and apply.</InfoAlert>}
      {conflict !== null && (
        <Alert color="orange" variant="light" icon={<IconAlertTriangle size={18} />} title="Someone saved the policy first, reload">
          <Stack gap="xs">
            <Text size="sm">
              The access policy changed{conflict ? ` (revision ${conflict})` : ""} since you opened it, so your draft was not saved. Reload to start from the
              newest revision; your edits will be lost.
            </Text>
            <Group>
              <Button size="xs" color="orange" onClick={() => void reload()}>
                Reload (discard my edits)
              </Button>
            </Group>
          </Stack>
        </Alert>
      )}
      {remote !== null && conflict === null && (
        <Alert color="yellow" variant="light" icon={<IconAlertTriangle size={18} />} title="Saved by someone else while you were editing">
          <Stack gap="xs">
            <Text size="sm">Revision {remote} arrived. Saving your draft will be refused; reload to start from it.</Text>
            <Group>
              <Button size="xs" variant="light" color="yellow" onClick={() => void reload()}>
                Reload (discard my edits)
              </Button>
            </Group>
          </Stack>
        </Alert>
      )}
      {isAdmin && !dirty && v.rev !== null && v.appliedRev !== v.rev && (
        <Alert color="blue" variant="light" icon={<IconRocket size={18} />} title={`Revision ${v.rev} isn't applied yet`}>
          <Group justify="space-between" wrap="wrap" gap="xs">
            <Text size="sm">
              {v.appliedRev === null ? "The devices and the tailnet have no rules from this policy yet." : `The devices and the tailnet still use revision ${v.appliedRev}.`}
            </Text>
            <Button size="xs" color="teal" onClick={() => setApplying(true)}>
              Apply…
            </Button>
          </Group>
        </Alert>
      )}
      {targets.isError && <ErrorAlert error={targets.error} title="The list of networks, devices and tailnet names didn't load: you can still type targets" />}

      {checked && (
        <SectionCard
          title={checkStale ? "Check (of an earlier draft)" : "Check"}
          actions={
            <Button size="xs" variant="subtle" color="gray" leftSection={<IconX size={14} />} onClick={() => setChecked(null)}>
              Close
            </Button>
          }
        >
          {checkStale && (
            <Alert color="yellow" variant="light" mb="sm" icon={<IconAlertTriangle size={18} />}>
              <Group justify="space-between" wrap="wrap" gap="xs">
                <Text size="sm">The draft changed since this check.</Text>
                <Button size="xs" variant="light" color="yellow" onClick={() => check.mutate(draft)} loading={check.isPending}>
                  Check again
                </Button>
              </Group>
            </Alert>
          )}
          <CheckResultView result={checked.result} policy={checked.policy} isAdmin={isAdmin} />
        </SectionCard>
      )}

      <RulesCard policy={draft} onChange={setDraft} canEdit={canEdit} options={options} optionsByValue={optionsByValue} highlight={highlight} />
      <Grid gap="md">
        <Grid.Col span={{ base: 12, lg: 7 }}>
          <SetsCard policy={draft} onChange={setDraft} canEdit={canEdit} options={options} optionsByValue={optionsByValue} />
        </Grid.Col>
        <Grid.Col span={{ base: 12, lg: 5 }}>
          <TailnetCard
            view={v}
            manage={draft.tailnet.manage}
            onManage={(on) => setDraft({ ...draft, tailnet: { manage: on } })}
            canEdit={canEdit}
            isAdmin={isAdmin}
            onRolledBack={() => void qc.invalidateQueries({ queryKey: qk.policy })}
          />
        </Grid.Col>
      </Grid>
      <TestAccessCard draft={draft} dirty={dirty} options={options} optionsByValue={optionsByValue} sets={sets} onRule={setHighlight} />

      {dirty && canEdit && (
        <Box style={{ position: "sticky", bottom: 0, zIndex: 50 }}>
          <Paper withBorder shadow="md" radius="md" p="sm">
            <Group justify="space-between" wrap="wrap" gap="sm">
              <Text size="sm" fw={600}>
                {isAdmin ? "Unsaved changes" : "Unsaved draft (only admins save)"}
              </Text>
              <Group gap="xs">
                <Button
                  variant="default"
                  onClick={() => {
                    setDraft(base.policy);
                    setConflict(null);
                  }}
                >
                  Discard
                </Button>
                <Button variant="default" leftSection={<IconChecklist size={16} />} onClick={() => check.mutate(draft)} loading={check.isPending}>
                  Check
                </Button>
                {isAdmin && (
                  <Button leftSection={<IconDeviceFloppy size={16} />} onClick={() => setReviewing(true)}>
                    Review and save
                  </Button>
                )}
              </Group>
            </Group>
          </Paper>
        </Box>
      )}

      {reviewing && <SaveDialog base={base} draft={draft} saving={save.isPending} onClose={() => setReviewing(false)} onSave={(c) => save.mutate(c)} />}
      {applying && v.rev !== null && <ApplyDialog rev={v.rev} policy={v.policy} onClose={() => setApplying(false)} onApplied={applied} />}
      {history && (
        <HistoryDialog
          view={v}
          canRollback={isAdmin}
          rollbackBlocked={dirty ? "Save or discard your edits first" : null}
          optionsByValue={optionsByValue}
          onClose={() => setHistory(false)}
          onRolledBack={(nv) => {
            takeView(nv);
            setHistory(false);
          }}
        />
      )}
    </Stack>
  );
}
