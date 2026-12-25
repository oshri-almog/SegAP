/*
 * Jobs (GET /jobs): changes to several HaLowRouter units at once — a HaLow network change (an AP and its stations), a
 * template in waves, new passwords, a firmware rollout — newest first, with their state and progress. Operators start
 * new ones from here; templates have their own page.
 */
import { Anchor, Button, Group, Menu, Paper, SegmentedControl, Select, Stack, Text } from "@mantine/core";
import { IconChevronDown, IconCpu, IconKey, IconListDetails, IconPlus, IconTemplate, IconWifi } from "@tabler/icons-react";
import { JOB_KINDS, type JobSummary } from "@segap/shared";
import { jobKindLabel } from "../../lib/jobs";
import { useState } from "react";
import { Link, useNavigate } from "react-router";
import { useJobs } from "../../api/jobs";
import { useRole } from "../../auth/roles";
import { DataTable } from "../../components/DataTable";
import { Empty, PageHeader, QueryView, RelativeTime } from "../../components/common";
import { JobProgress, JobStateBadge, KindBadge } from "./parts";

export function NewJobMenu() {
  const { isOperator, isAdmin } = useRole();
  const navigate = useNavigate();
  if (!isOperator) return null;
  return (
    <Menu position="bottom-end" withinPortal>
      <Menu.Target>
        <Button leftSection={<IconPlus size={16} />} rightSection={<IconChevronDown size={14} />}>
          New job
        </Button>
      </Menu.Target>
      <Menu.Dropdown>
        <Menu.Item leftSection={<IconWifi size={16} />} onClick={() => navigate("/jobs/new/network")}>
          Change a HaLow network (AP and stations)
        </Menu.Item>
        <Menu.Item leftSection={<IconTemplate size={16} />} onClick={() => navigate("/jobs/new/template")}>
          Apply a template in waves
        </Menu.Item>
        <Menu.Item leftSection={<IconCpu size={16} />} onClick={() => navigate("/jobs/new/firmware")}>
          Firmware rollout
        </Menu.Item>
        {isAdmin && (
          <Menu.Item leftSection={<IconKey size={16} />} onClick={() => navigate("/jobs/new/rotate")}>
            New passwords (admin, rescue AP)
          </Menu.Item>
        )}
      </Menu.Dropdown>
    </Menu>
  );
}

export function JobsPage() {
  const [kind, setKind] = useState<string | null>(null);
  const [state, setState] = useState("all");
  const jobs = useJobs({ kind, state: state === "all" ? null : state });
  const navigate = useNavigate();
  return (
    <>
      <PageHeader
        title="Jobs"
        subtitle="Changes to several HaLow units at once: a network change (an AP and every station), templates in waves, new passwords, firmware rollouts"
        actions={
          <>
            <Button component={Link} to="/templates" variant="default" leftSection={<IconTemplate size={16} />}>
              Templates
            </Button>
            <NewJobMenu />
          </>
        }
      />
      <Paper withBorder radius="md" p="sm">
        <Stack gap="sm">
          <Group gap="sm" wrap="wrap">
            <Select
              placeholder="Any kind"
              clearable
              value={kind}
              onChange={setKind}
              data={JOB_KINDS.map((k) => ({ value: k, label: jobKindLabel(k) }))}
              w={200}
              aria-label="Kind"
            />
            <SegmentedControl
              size="sm"
              value={state}
              onChange={setState}
              data={[
                { value: "all", label: "All" },
                { value: "running", label: "Running" },
                { value: "done", label: "Done" },
                { value: "failed", label: "Failed" },
                { value: "cancelled", label: "Cancelled" },
              ]}
            />
          </Group>
          <QueryView query={jobs} loadingLabel="Loading jobs…">
            {(list) => (
              <DataTable<JobSummary>
                data={list}
                rowKey={(j) => j.id}
                minWidth={900}
                onRowClick={(j) => navigate(`/jobs/${j.id}`)}
                empty={
                  <Empty icon={<IconListDetails size={26} />} title="No jobs">
                    {kind || state !== "all" ? "Nothing matches these filters." : "A job changes several HaLow units at once. Operators start one with New job."}
                  </Empty>
                }
                columns={[
                  { key: "id", header: "#", render: (j) => <Text size="sm" ff="monospace">{j.id}</Text>, sort: (j) => Number(j.id), width: 60 },
                  { key: "kind", header: "Kind", render: (j) => <KindBadge kind={j.kind} />, sort: (j) => j.kind },
                  {
                    key: "title",
                    header: "Job",
                    render: (j) => (
                      <Stack gap={0}>
                        <Anchor component={Link} to={`/jobs/${j.id}`} size="sm" fw={600} onClick={(e) => e.stopPropagation()}>
                          {j.title}
                        </Anchor>
                        {j.message && <Text size="xs" c="dimmed" lineClamp={1}>{j.message}</Text>}
                      </Stack>
                    ),
                    sort: (j) => j.title,
                  },
                  { key: "state", header: "State", render: (j) => <JobStateBadge job={j} />, sort: (j) => j.state },
                  { key: "progress", header: "Units", render: (j) => <JobProgress counts={j.counts} size="sm" />, sort: (j) => j.counts.ok / Math.max(1, j.counts.total) },
                  { key: "user", header: "By", render: (j) => j.user?.username ?? <Text size="sm" c="dimmed">system</Text>, wide: true },
                  { key: "created", header: "Started", render: (j) => <RelativeTime value={j.startedAt ?? j.createdAt} />, sort: (j) => j.createdAt },
                ]}
                initialSort={{ key: "id", dir: "desc" }}
              />
            )}
          </QueryView>
        </Stack>
      </Paper>
    </>
  );
}
