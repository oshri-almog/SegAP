/*
 * One job (GET /jobs/:id): what it changes, each unit's step (its role, wave or lane, state, the key paths it gets, its
 * revert timer, the tunnel it is reached through, what happened), and the job's log. Operators cancel a running job:
 * no unit starts after that, and the changes not confirmed yet go back by themselves (the units' revert timers).
 */
import { Alert, Anchor, Badge, Button, Group, Paper, Stack, Table, Text, Tooltip } from "@mantine/core";
import { modals } from "@mantine/modals";
import { IconAlertTriangle, IconPlayerStop } from "@tabler/icons-react";
import type { JobDetail, JobUnit } from "@segap/shared";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Link, useParams } from "react-router";
import { api, seg } from "../../api/client";
import { notifySuccess, sentence } from "../../api/errors";
import { qk } from "../../api/hooks";
import { jobActive, useJob } from "../../api/jobs";
import { useRole } from "../../auth/roles";
import { DataTable } from "../../components/DataTable";
import { KeyValue, PageHeader, QueryView, RelativeTime, SectionCard, useNow } from "../../components/common";
import { DASH, formatDateTime, formatDuration } from "../../lib/format";
import { jobKindLabel, meshRoleOf, secondsUntil, setJobOf, setJobText, unitFinal } from "../../lib/jobs";
import { JobProgress, JobStateBadge, KindBadge, RelayText, UnitStateBadge } from "./parts";

const ROLE_LABEL: Record<JobUnit["role"], string> = { ap: "access point", station: "station", unit: "unit" };

/** A unit's role: a mesh job's Gateway or Point (`data.meshRole`), else its role in the job. */
function roleText(u: JobUnit): string {
  const mesh = meshRoleOf(u);
  return mesh === "gateway" ? "Gateway" : mesh === "point" ? "Point" : ROLE_LABEL[u.role];
}

/** A mesh job (the gateways in the AP's place, the points as its stations). */
const isMesh = (job: JobDetail) => (job.kind as string) === "mesh";

/** Where a unit is in its job: a network or mesh job's order, a wave, or a firmware lane. */
function placeOf(job: JobDetail, u: JobUnit, lanes: Map<string, string>): string {
  if (job.kind === "network" || isMesh(job)) return u.role === "ap" ? "last" : `#${u.seq + 1}`;
  if (job.kind === "firmware") return `${lanes.get(u.lane ?? "") ?? "lane"} · #${u.wave + 1}`;
  return `wave ${u.wave + 1}`;
}

function UnitsTable({ job }: { job: JobDetail }) {
  const now = useNow(1000);
  const names = new Map(job.units.map((u) => [u.nodeId, u.name]));
  const lanes = new Map(job.units.filter((u) => u.lane).map((u) => [u.lane!, `${names.get(u.lane!) ?? "lane"}`]));
  return (
    <DataTable<JobUnit>
      data={job.units}
      rowKey={(u) => u.nodeId}
      minWidth={1000}
      columns={[
        {
          key: "name",
          header: "Unit",
          render: (u) => (
            <Stack gap={0}>
              <Anchor component={Link} to={`/nodes/${u.nodeId}`} size="sm" fw={600}>
                {u.name}
              </Anchor>
              <RelayText relay={u.relay} />
            </Stack>
          ),
          sort: (u) => u.name,
        },
        { key: "role", header: "Role", render: (u) => <Text size="sm">{roleText(u)}</Text>, sort: (u) => roleText(u) },
        { key: "place", header: job.kind === "firmware" ? "Lane" : job.kind === "network" || isMesh(job) ? "Order" : "Wave", render: (u) => <Text size="sm">{placeOf(job, u, lanes)}</Text>, sort: (u) => u.wave * 1000 + u.seq },
        { key: "state", header: "State", render: (u) => <UnitStateBadge state={u.state} />, sort: (u) => u.state },
        {
          key: "what",
          header: job.kind === "firmware" ? "Firmware" : "Changes",
          render: (u) =>
            job.kind === "firmware" ? (
              <Text size="sm">{u.fwBefore ?? "?"} → {u.fwAfter ?? job.version ?? "?"}</Text>
            ) : u.paths.length ? (
              <Group gap={4}>
                {u.paths.map((p) => (
                  <Badge key={p} variant="light" color="gray" ff="monospace" tt="none" size="sm">
                    {p}
                  </Badge>
                ))}
              </Group>
            ) : (
              <Text size="sm" c="dimmed">no change</Text>
            ),
        },
        {
          key: "timer",
          header: "Timer",
          render: (u) => {
            if (u.confirmS === null) return <Text size="sm" c="dimmed">{DASH}</Text>;
            const left = !unitFinal(u.state) ? secondsUntil(u.deadline, now) : null;
            return (
              <Tooltip label={u.deadline ? `Goes back by itself at ${formatDateTime(u.deadline)} unless confirmed` : "Its revert timer"} withArrow>
                <Text size="sm">
                  {formatDuration(u.confirmS)}
                  {left !== null ? ` · ${formatDuration(left)} left` : ""}
                </Text>
              </Tooltip>
            );
          },
        },
        { key: "message", header: "What happened", render: (u) => <Text size="sm" lineClamp={2}>{u.message ? sentence(u.message) : DASH}</Text> },
        { key: "at", header: "Done", render: (u) => <RelativeTime value={u.finishedAt} />, sort: (u) => u.finishedAt, wide: true },
      ]}
    />
  );
}

function JobLog({ job }: { job: JobDetail }) {
  const names = new Map(job.units.map((u) => [u.nodeId, u.name]));
  if (!job.log.length) return <Text size="sm" c="dimmed">Nothing yet.</Text>;
  return (
    <Table.ScrollContainer minWidth={600}>
      <Table verticalSpacing={4} fz="sm">
        <Table.Tbody>
          {job.log.map((e, i) => (
            <Table.Tr key={i}>
              <Table.Td w={120}>
                <RelativeTime value={e.at} />
              </Table.Td>
              <Table.Td w={140}>{e.nodeId ? names.get(e.nodeId) ?? e.nodeId.slice(0, 8) : <Text size="sm" c="dimmed">job</Text>}</Table.Td>
              <Table.Td>
                <Text size="sm" c={e.level === "error" ? "red" : e.level === "warn" ? "orange" : undefined}>
                  {sentence(e.message)}
                </Text>
              </Table.Td>
            </Table.Tr>
          ))}
        </Table.Tbody>
      </Table>
    </Table.ScrollContainer>
  );
}

/** What the job's request was, in words (never a secret: the server stores a made password as "generated"). */
function paramItems(job: JobDetail): [string, string][] {
  const p = job.params;
  const out: [string, string][] = [];
  const add = (k: string, v: unknown) => {
    if (v === undefined || v === null || v === "") return;
    out.push([k, typeof v === "string" || typeof v === "number" || typeof v === "boolean" ? String(v) : JSON.stringify(v)]);
  };
  if (job.kind === "network") {
    add("Change", p["change"]);
    add("AP revert timer (s)", p["confirmS"]);
    add("Stations' revert timer (s)", p["stationConfirmS"]);
  }
  if (isMesh(job)) {
    add("Gateways' revert timer (s)", p["confirmS"]);
    add("Points' revert timer (s)", p["pointConfirmS"] ?? p["stationConfirmS"]);
  }
  const set = setJobOf(job);
  if (set) {
    add("Config set", setJobText(set));
    add("Started", set.manual ? "with Sync now" : "by the system");
  }
  if (job.kind === "template" || job.kind === "rotate") {
    add("Units per wave", job.waveSize);
    add("Revert timer (s)", p["confirmS"]);
    if (job.kind === "rotate") add("Secrets", Array.isArray(p["secrets"]) ? (p["secrets"] as unknown[]).join(", ") : p["secrets"]);
  }
  if (job.kind === "firmware") {
    add("Version", job.version);
    add("Verify timer (s)", p["confirmS"]);
  }
  add("Comment", p["comment"]);
  return out;
}

export function JobPage() {
  const { id = "" } = useParams();
  const job = useJob(id);
  const { isOperator } = useRole();
  const qc = useQueryClient();
  const cancel = useMutation({
    mutationFn: () => api.post<{ job: JobDetail }>(`/jobs/${seg(id)}/cancel`, {}),
    onSuccess: () => {
      notifySuccess("Cancelled: no unit starts after this. Changes not confirmed yet go back by themselves.");
      void qc.invalidateQueries({ queryKey: qk.jobsAll });
    },
  });
  const askCancel = (j: JobDetail) =>
    modals.openConfirmModal({
      title: `Cancel job #${j.id}?`,
      children: (
        <Text size="sm">
          No unit starts after this, and the server confirms nothing more: units that took a change and were not confirmed yet go back
          to their configuration before it by themselves (their revert timers){j.kind === "firmware" ? ", and a firmware not kept yet rolls back" : ""}.
          {j.kind === "network" ? " A network change is all or nothing: the AP and its stations go back together." : ""}
          {isMesh(j) ? " A mesh change is all or nothing: the gateways and the points go back together." : ""}
        </Text>
      ),
      labels: { confirm: "Cancel the job", cancel: "Keep it running" },
      confirmProps: { color: "orange" },
      onConfirm: () => cancel.mutate(),
    });
  return (
    <QueryView query={job} loadingLabel="Loading the job…">
      {(j) => (
        <>
          <PageHeader
            back={{ to: "/jobs", label: "Jobs" }}
            title={`#${j.id} ${j.title}`}
            badges={
              <Group gap={6}>
                <KindBadge kind={j.kind} />
                <JobStateBadge job={j} />
              </Group>
            }
            subtitle={[setJobOf(j) ? setJobText(setJobOf(j)!) : jobKindLabel(j.kind), j.user ? `by ${j.user.username}` : setJobOf(j) ? "started by the system" : null,
              `created ${formatDateTime(j.createdAt)}`, j.finishedAt ? `ended ${formatDateTime(j.finishedAt)}` : null].filter(Boolean).join(" · ")}
            actions={
              isOperator && j.state === "running" ? (
                <Button color="orange" variant="light" leftSection={<IconPlayerStop size={16} />} loading={cancel.isPending} onClick={() => askCancel(j)}>
                  Cancel job
                </Button>
              ) : undefined
            }
          />
          <Stack gap="md">
            {j.message && (
              <Alert
                color={j.state === "failed" ? "red" : j.state === "cancelled" ? "gray" : j.state === "done" ? "teal" : "blue"}
                variant="light"
                icon={j.state === "failed" ? <IconAlertTriangle size={18} /> : undefined}
                title={j.state === "failed" ? "The job stopped" : j.state === "cancelled" ? "Cancelled" : j.state === "done" ? "Done" : "Under way"}
              >
                <Text size="sm">{sentence(j.message)}</Text>
              </Alert>
            )}
            {j.state !== "running" && !j.settled && (
              <Alert color="orange" variant="light" title="The units it changed are going back">
                <Text size="sm">
                  The server stopped confirming. Each unit that took a change and was not confirmed goes back to its configuration before it by
                  itself; this page shows each one's outcome as the server reads it.
                </Text>
              </Alert>
            )}
            <Paper withBorder radius="md" p="md">
              <Group justify="space-between" align="flex-start" wrap="wrap" gap="lg">
                <KeyValue items={paramItems(j)} labelWidth={180} />
                <JobProgress counts={j.counts} />
              </Group>
            </Paper>
            <SectionCard title={`Units (${j.units.length})`}>
              <UnitsTable job={j} />
            </SectionCard>
            <SectionCard title="Log">
              <JobLog job={j} />
            </SectionCard>
            {jobActive(j) && <Text size="xs" c="dimmed">This page follows the job as it moves.</Text>}
          </Stack>
        </>
      )}
    </QueryView>
  );
}
