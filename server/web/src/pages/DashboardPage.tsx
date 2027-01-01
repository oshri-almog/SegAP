import { Anchor, Badge, Button, Grid, Group, Paper, Progress, SimpleGrid, Stack, Text, ThemeIcon } from "@mantine/core";
import { IconDeviceLaptop, IconDevices, IconQrcode, IconRouter } from "@tabler/icons-react";
import type { Overview } from "@segap/shared";
import type { ReactNode } from "react";
import { Link, useNavigate } from "react-router";
import { DeviceTypeIcon } from "../components/deviceType";
import { useDevices, useOverview } from "../api/hooks";
import { useRole } from "../auth/roles";
import { DataTable } from "../components/DataTable";
import { hotspotColumns } from "../components/hotspotActions";
import { EngineBadge, Empty, LinkText, OnlineBadge, PageHeader, QueryView, RelativeTime, SectionCard } from "../components/common";
import { LoginRequests } from "../components/LoginRequests";
import { linkQuality, qualityColor } from "../lib/linkQuality";

function Kpi({ icon, label, value, total, color, to }: { icon: ReactNode; label: string; value: number; total?: number; color: string; to?: string }) {
  const pct = total ? Math.round((value / total) * 100) : null;
  const body = (
    <Paper withBorder p="md" radius="md" style={{ height: "100%" }}>
      <Group justify="space-between" align="flex-start" wrap="nowrap">
        <Stack gap={2}>
          <Text size="xs" tt="uppercase" fw={700} c="dimmed">
            {label}
          </Text>
          <Group gap={6} align="baseline">
            <Text fz={30} fw={700} lh={1.1}>
              {value}
            </Text>
            {total !== undefined && (
              <Text c="dimmed" size="lg">
                / {total}
              </Text>
            )}
          </Group>
        </Stack>
        <ThemeIcon variant="light" color={color} size={42} radius="md">
          {icon}
        </ThemeIcon>
      </Group>
      {pct !== null && (
        <Stack gap={4} mt="sm">
          <Progress value={pct} color={color} size="sm" />
          <Text size="xs" c="dimmed">
            {pct} % online
          </Text>
        </Stack>
      )}
    </Paper>
  );
  return to ? (
    <Anchor component={Link} to={to} underline="never" c="inherit">
      {body}
    </Anchor>
  ) : (
    body
  );
}

const QUALITY_ORDER = { poor: 0, fair: 1, unknown: 2, good: 3 } as const;

function WeakLinks({ links }: { links: Overview["weakLinks"] }) {
  const navigate = useNavigate();
  return (
    <DataTable
      data={links}
      rowKey={(l) => l.nodeId}
      minWidth={420}
      onRowClick={(l) => navigate(`/nodes/${l.nodeId}`)}
      initialSort={{ key: "quality", dir: "asc" }}
      empty={<Empty title="No weak links">Every HaLow link with recent data has a good signal and ping.</Empty>}
      columns={[
        {
          key: "name",
          header: "Unit",
          render: (l) => (
            <Anchor component={Link} to={`/nodes/${l.nodeId}`} size="sm" onClick={(e) => e.stopPropagation()}>
              {l.name}
            </Anchor>
          ),
          sort: (l) => l.name,
        },
        { key: "link", header: "Link (remote/AP · ping)", render: (l) => <LinkText link={l} /> },
        {
          key: "quality",
          header: "Quality",
          render: (l) => {
            const q = linkQuality(l);
            return (
              <Badge color={qualityColor(q)} variant="light" size="sm">
                {q}
              </Badge>
            );
          },
          sort: (l) => QUALITY_ORDER[linkQuality(l)],
        },
      ]}
    />
  );
}

function RecentEvents({ events, isAdmin }: { events: Overview["recentEvents"]; isAdmin: boolean }) {
  if (events.length === 0) return <Empty title="No events yet">Changes, sign-ins and enrollments show up here.</Empty>;
  return (
    <Stack gap={6}>
      {events.slice(0, 12).map((e) => (
        <Group key={e.id} gap="xs" wrap="nowrap" align="flex-start">
          <Text size="xs" c="dimmed" w={78} style={{ flexShrink: 0 }}>
            <RelativeTime value={e.at} />
          </Text>
          <Stack gap={0} style={{ minWidth: 0 }}>
            <Text size="sm" lineClamp={2}>
              {e.summary || e.action}
            </Text>
            <Text size="xs" c="dimmed">
              {e.user?.username ?? "system"} · {e.action}
            </Text>
          </Stack>
        </Group>
      ))}
      {isAdmin && (
        <Anchor component={Link} to="/admin/audit" size="sm">
          Open the audit log →
        </Anchor>
      )}
    </Stack>
  );
}

function DevicesCard() {
  const devices = useDevices();
  const navigate = useNavigate();
  const { isOperator } = useRole();
  return (
    <SectionCard
      title="Devices"
      actions={
        <Anchor component={Link} to="/devices" size="sm">
          All devices →
        </Anchor>
      }
      p="xs"
    >
      <QueryView query={devices}>
        {(list) => (
          <DataTable
            data={list}
            rowKey={(d) => d.id}
            minWidth={780}
            onRowClick={(d) => navigate(`/devices/${d.id}`)}
            initialSort={{ key: "online", dir: "desc" }}
            columns={[
              {
                key: "name",
                header: "Device",
                render: (d) => (
                  <Group gap={6} wrap="nowrap">
                    <DeviceTypeIcon platform={d.platform} size={16} />
                    <Text size="sm" fw={500}>{d.name}</Text>
                  </Group>
                ),
                sort: (d) => d.name,
              },
              { key: "online", header: "State", render: (d) => <OnlineBadge online={d.online} lastSeenAt={d.lastSeenAt} />, sort: (d) => d.online },
              { key: "engine", header: "Hotspot", render: (d) => <EngineBadge state={d.engine?.state} />, sort: (d) => d.engine?.state },
              ...hotspotColumns(isOperator),
              { key: "clients", header: "Clients", render: (d) => d.clientCount, sort: (d) => d.clientCount, align: "right" },
              { key: "rc32", header: "RC32", render: (d) => d.rc32Count, sort: (d) => d.rc32Count, align: "right" },
            ]}
          />
        )}
      </QueryView>
    </SectionCard>
  );
}

export function DashboardPage() {
  const overview = useOverview();
  const devices = useDevices();
  const { isAdmin } = useRole();
  return (
    <>
      <PageHeader title="Dashboard" subtitle="Your phones, routers, HaLow units and their links at a glance" />
      <QueryView query={overview} loadingLabel="Loading the overview…">
        {(o) =>
          o.devices.total === 0 ? (
            <Paper withBorder radius="md">
              <Empty
                icon={<IconDevices size={26} />}
                title="No devices yet"
                action={
                  isAdmin && (
                    <Button component={Link} to="/admin/enrollment" leftSection={<IconQrcode size={16} />} mt="sm">
                      Create an enrollment code
                    </Button>
                  )
                }
              >
                Create an enrollment code in Admin → Enrollment and open it on the phone (scan the QR code, or type the server
                address and code in SegAP under Management server), or enter it on a router in LuCI → SegAP → Management.
              </Empty>
            </Paper>
          ) : (
            <Stack gap="md">
              <LoginRequests devices={devices.data ?? []} />
              <SimpleGrid cols={{ base: 1, xs: 3 }} spacing="md">
                <Kpi icon={<IconDevices size={22} />} label="Devices online" value={o.devices.online} total={o.devices.total} color="blue" to="/devices" />
                <Kpi icon={<IconRouter size={22} />} label="HaLow units online" value={o.nodes.online} total={o.nodes.total} color="grape" to="/nodes" />
                <Kpi icon={<IconDeviceLaptop size={22} />} label="Wi-Fi clients" value={o.clients} color="teal" />
              </SimpleGrid>
              <Grid gap="md">
                <Grid.Col span={{ base: 12, lg: 7 }}>
                  <Stack gap="md">
                    <SectionCard title="Weak links" p="xs">
                      <WeakLinks links={o.weakLinks} />
                    </SectionCard>
                    <DevicesCard />
                  </Stack>
                </Grid.Col>
                <Grid.Col span={{ base: 12, lg: 5 }}>
                  <SectionCard title="Recent events">
                    <RecentEvents events={o.recentEvents} isAdmin={isAdmin} />
                  </SectionCard>
                </Grid.Col>
              </Grid>
            </Stack>
          )
        }
      </QueryView>
    </>
  );
}
