/* Building blocks of the job pages: state badges, progress, the unit picker, the guard acknowledgement. */
import { Alert, Anchor, Badge, Checkbox, Group, MultiSelect, Progress, Stack, Text, Tooltip } from "@mantine/core";
import { IconAlertTriangle, IconRoute } from "@tabler/icons-react";
import {
  JOB_KIND_LABELS, type GuardHit, type JobCounts, type JobKind, type JobSummary, type JobUnitState, type NodeSummary,
} from "@segap/shared";
import { Link } from "react-router";
import { JOB_PHASE_LABEL, JOB_STATE_COLOR, UNIT_STATE_COLOR, UNIT_STATE_HELP, progressParts } from "../../lib/jobs";

export function JobStateBadge({ job, size = "sm" }: { job: Pick<JobSummary, "state" | "phase" | "settled">; size?: string }) {
  const label = job.state === "running" ? JOB_PHASE_LABEL[job.phase] ?? job.phase : job.state;
  return (
    <Group gap={4} wrap="nowrap">
      <Badge color={JOB_STATE_COLOR[job.state]} variant={job.state === "running" ? "filled" : "light"} size={size}>
        {label}
      </Badge>
      {job.state !== "running" && !job.settled && (
        <Tooltip label="The job stopped; the server still follows the units it changed until each one's outcome is known." withArrow multiline w={260}>
          <Badge color="orange" variant="outline" size={size}>
            units going back
          </Badge>
        </Tooltip>
      )}
    </Group>
  );
}

export function KindBadge({ kind }: { kind: JobKind }) {
  return (
    <Badge variant="light" color="gray" size="sm" tt="none">
      {JOB_KIND_LABELS[kind]}
    </Badge>
  );
}

export function UnitStateBadge({ state }: { state: JobUnitState }) {
  return (
    <Tooltip label={UNIT_STATE_HELP[state]} withArrow multiline w={240}>
      <Badge color={UNIT_STATE_COLOR[state]} variant={state === "confirmed" || state === "failed" ? "filled" : "light"} size="sm">
        {state}
      </Badge>
    </Tooltip>
  );
}

export function JobProgress({ counts, size = "md" }: { counts: JobCounts; size?: string }) {
  const p = progressParts(counts);
  return (
    <Stack gap={2} miw={140}>
      <Progress.Root size={size}>
        <Progress.Section value={p.ok} color="teal" />
        <Progress.Section value={p.active} color="blue" animated />
        <Progress.Section value={p.failed} color="red" />
      </Progress.Root>
      <Text size="xs" c="dimmed">
        {counts.ok}/{counts.total} done{counts.failed ? ` · ${counts.failed} failed` : ""}{counts.active ? ` · ${counts.active} under way` : ""}
        {counts.cancelled ? ` · ${counts.cancelled} not started` : ""}
      </Text>
    </Stack>
  );
}

/** "through <unit>": the server reaches the unit through another unit's tunnel. */
export function RelayText({ relay }: { relay: { nodeId: string; name: string } | null | undefined }) {
  if (!relay) return null;
  return (
    <Tooltip label="The server reaches this unit through a tunnel on that unit (its board on the phone's USB)." withArrow multiline w={260}>
      <Group gap={2} wrap="nowrap">
        <IconRoute size={12} />
        <Text size="xs" c="dimmed">
          through{" "}
          <Anchor component={Link} to={`/nodes/${relay.nodeId}`} inherit onClick={(e) => e.stopPropagation()}>
            {relay.name}
          </Anchor>
        </Text>
      </Group>
    </Tooltip>
  );
}

/** Units for a job: every unit, labelled with its name and what it is; [disabledReason] greys out the ones that can't be in it. */
export function UnitPicker({ nodes, value, onChange, label, description, disabledReason }: {
  nodes: NodeSummary[];
  value: string[];
  onChange: (ids: string[]) => void;
  label: string;
  description?: string;
  disabledReason?: (n: NodeSummary) => string | null;
}) {
  const data = nodes
    .slice()
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((n) => {
      const why = disabledReason?.(n) ?? null;
      const what = [n.halowMode, n.fw ? `fw ${n.fw}` : null, why].filter(Boolean).join(" · ");
      return { value: n.id, label: what ? `${n.name} (${what})` : n.name, disabled: !!why && !value.includes(n.id) };
    });
  return <MultiSelect label={label} description={description} data={data} value={value} onChange={onChange} searchable clearable hidePickedOptions={false} maxDropdownHeight={320} />;
}

/** Why a unit can't take a signed change with a revert timer now, or null (the server decides; this only greys it out). */
export function signedChangeProblem(n: NodeSummary): string | null {
  if (!n.online) return "offline";
  if (n.manage.path !== "signed") return n.mgmt.capable ? "not paired" : "needs 1.9";
  if (!n.mgmt.caps?.confirm) return "no revert timer";
  if (n.job && n.job.state === "running") return `in job #${n.job.id}`;
  if (n.mgmt.pending && !n.mgmt.pending.finishedAt) return "a change waits";
  return null;
}

/** The guard rules a job's change hits, each to acknowledge (the words of the configuration's save dialog). */
export function GuardChecklist({ guard, acked, onChange }: { guard: GuardHit[]; acked: Set<string>; onChange: (s: Set<string>) => void }) {
  if (!guard.length) return null;
  return (
    <Alert color="orange" variant="light" icon={<IconAlertTriangle size={18} />} title="This change can cut units off: acknowledge each">
      <Stack gap="xs">
        {guard.map((g) => (
          <Checkbox
            key={g.rule}
            label={`It ${g.reason} (${g.paths.join(", ")})`}
            checked={acked.has(g.rule)}
            onChange={(e) => {
              const next = new Set(acked);
              if (e.currentTarget.checked) next.add(g.rule);
              else next.delete(g.rule);
              onChange(next);
            }}
          />
        ))}
      </Stack>
    </Alert>
  );
}

/** Problems a job refusal names per unit (409 job_refused `details.problems`). */
export function unitProblemsOf(details: unknown): { nodeId: string; name: string; problems: string[] }[] {
  const d = details && typeof details === "object" ? (details as { problems?: unknown }).problems : undefined;
  if (!Array.isArray(d)) return [];
  return d
    .filter((x): x is { nodeId: string; name: string; problems: string[] } => !!x && typeof x === "object" && Array.isArray((x as { problems?: unknown }).problems))
    .map((x) => ({ nodeId: String(x.nodeId), name: String(x.name ?? x.nodeId), problems: x.problems.map(String) }));
}

export function UnitProblems({ items }: { items: { nodeId: string; name: string; problems: string[] }[] }) {
  if (!items.length) return null;
  return (
    <Alert color="red" variant="light" icon={<IconAlertTriangle size={18} />} title="Not every unit can be in this job">
      <Stack gap={4}>
        {items.map((u) => (
          <Text key={u.nodeId} size="sm">
            <b>{u.name}</b>: {u.problems.join("; ")}
          </Text>
        ))}
      </Stack>
    </Alert>
  );
}
