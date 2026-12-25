/*
 * Apply a saved mesh (POST /meshes/:id/apply): one job like a network job, the points first with the longer revert
 * timer and the gateways last with the shorter one; the server confirms only once every unit is back with the change,
 * else every unit goes back by itself. The guard rules the plan names (`plan.guard`) are acknowledged here, and any a
 * 409 guard_unacknowledged adds; the timers start at the plan's defaults (`plan.timers`). Then a link to the job, or
 * "nothing to change" when the server answers `{ jobId: null }` (the members already run the plan).
 */
import { Alert, Anchor, Button, Group, Modal, NumberInput, Stack, Text, TextInput } from "@mantine/core";
import { IconAlertTriangle, IconCircleCheck, IconPlayerPlay } from "@tabler/icons-react";
import { CONFIRM_S_MAX, CONFIRM_S_MIN, type GuardHit, type MeshPlan } from "@segap/shared";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { Link } from "react-router";
import { ApiError, api, seg } from "../../../api/client";
import { notifyError } from "../../../api/errors";
import { GuardChecklist } from "../../jobs/parts";

/** A plan's optional parts: the guard rules Apply must acknowledge, and the default revert timers. */
export interface MeshPlanExtras {
  guard?: GuardHit[];
  timers?: { confirmS: number; pointConfirmS: number };
}

export const DEFAULT_TIMERS = { confirmS: 180, pointConfirmS: 360 };

export function MeshApplyDialog({ meshId, rev, plan, onClose, onDone }: {
  meshId: string;
  rev: number;
  plan: MeshPlan;
  onClose: () => void;
  /** The job that started, or null when nothing needed changing (the mesh is marked applied). */
  onDone: (jobId: string | null) => void;
}) {
  const extras = plan as MeshPlan & MeshPlanExtras;
  const timers = extras.timers ?? DEFAULT_TIMERS;
  const [confirmS, setConfirmS] = useState(timers.confirmS);
  const [pointConfirmS, setPointConfirmS] = useState(timers.pointConfirmS);
  const [guard, setGuard] = useState<GuardHit[]>(extras.guard ?? []);
  const [acked, setAcked] = useState<Set<string>>(new Set());
  const [comment, setComment] = useState("");
  const [done, setDone] = useState<{ jobId: string | null } | null>(null);
  const changing = plan.units.filter((u) => u.changes.length > 0);
  const timersBad = confirmS < CONFIRM_S_MIN || confirmS > 600 || pointConfirmS < confirmS + 120 || pointConfirmS > CONFIRM_S_MAX;
  const allAcked = guard.every((g) => acked.has(g.rule));
  const apply = useMutation({
    mutationFn: () =>
      api.post<{ jobId: string | null }>(`/meshes/${seg(meshId)}/apply`, {
        confirmS,
        pointConfirmS,
        ...(acked.size ? { acknowledge: [...acked] } : {}),
        ...(comment.trim() ? { comment: comment.trim() } : {}),
      }),
    meta: { silent: true },
    onSuccess: (r) => {
      setDone({ jobId: r.jobId ?? null });
      onDone(r.jobId ?? null);
    },
    onError: (e) => {
      if (e instanceof ApiError && e.code === "guard_unacknowledged") {
        const d = e.details && typeof e.details === "object" ? (e.details as { guard?: GuardHit[] }).guard : undefined;
        if (Array.isArray(d) && d.length) setGuard([...guard, ...d.filter((x) => !guard.some((g) => g.rule === x.rule))]);
        else notifyError(e, "The mesh was not applied");
      } else notifyError(e, "The mesh was not applied");
    },
  });
  return (
    <Modal opened onClose={onClose} title={`Apply revision ${rev} of the mesh`} size="lg">
      {done ? (
        <Stack gap="sm">
          {done.jobId ? (
            <Text size="sm">
              The job started. Follow each unit on{" "}
              <Anchor component={Link} to={`/jobs/${done.jobId}`}>
                job #{done.jobId}
              </Anchor>
              : the points change first, then the gateways; if any unit fails, every unit goes back by itself.
            </Text>
          ) : (
            <Alert color="teal" variant="light" icon={<IconCircleCheck size={18} />} title="Nothing to change: the mesh is applied">
              Every member already runs revision {rev}.
            </Alert>
          )}
          <Group justify="flex-end">
            <Button variant="default" onClick={onClose}>
              Close
            </Button>
            {done.jobId && (
              <Button component={Link} to={`/jobs/${done.jobId}`}>
                Open job #{done.jobId}
              </Button>
            )}
          </Group>
        </Stack>
      ) : (
        <Stack gap="sm">
          <Text size="sm">
            {changing.length} unit{changing.length === 1 ? "" : "s"} change: {changing.map((u) => u.name).join(", ") || "none"}. Points go first with the longer revert timer,
            gateways last with the shorter one. The server confirms only once every unit is back with the change; otherwise they all go back by themselves.
          </Text>
          <Group grow align="flex-start">
            <NumberInput
              label="Gateways' revert timer (s)"
              description={`60-600; the plan suggests ${timers.confirmS}`}
              min={CONFIRM_S_MIN}
              max={600}
              allowDecimal={false}
              value={confirmS}
              onChange={(v) => setConfirmS(typeof v === "number" ? v : CONFIRM_S_MIN)}
            />
            <NumberInput
              label="Points' revert timer (s)"
              description={`At least the gateways' + 120, at most ${CONFIRM_S_MAX}; the plan suggests ${timers.pointConfirmS}`}
              min={CONFIRM_S_MIN + 120}
              max={CONFIRM_S_MAX}
              allowDecimal={false}
              value={pointConfirmS}
              onChange={(v) => setPointConfirmS(typeof v === "number" ? v : CONFIRM_S_MIN + 120)}
            />
          </Group>
          {timersBad && (
            <Text size="sm" c="red">
              The points' timer must be at least the gateways' + 120 s, and at most {CONFIRM_S_MAX} s; the gateways' 60-600 s.
            </Text>
          )}
          <GuardChecklist guard={guard} acked={acked} onChange={setAcked} />
          <TextInput label="Comment (optional)" value={comment} onChange={(e) => setComment(e.currentTarget.value)} maxLength={500} />
          {plan.problems.length > 0 && (
            <Alert color="red" variant="light" icon={<IconAlertTriangle size={18} />} title="The plan has problems">
              Fix them on the Plan tab first.
            </Alert>
          )}
          <Group justify="flex-end">
            <Button variant="default" onClick={onClose}>
              Cancel
            </Button>
            <Button color="teal" leftSection={<IconPlayerPlay size={16} />} loading={apply.isPending} disabled={timersBad || !allAcked || plan.problems.length > 0} onClick={() => apply.mutate()}>
              Start the job
            </Button>
          </Group>
        </Stack>
      )}
    </Modal>
  );
}
