import { Anchor, Badge, Button, Code, Group, Modal, Paper, Select, Stack, Text, TextInput } from "@mantine/core";
import { IconListDetails } from "@tabler/icons-react";
import type { AuditEntry } from "@segap/shared";
import { useInfiniteQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { Link } from "react-router";
import { type AuditFilters, fetchAudit, useUsers } from "../../api/hooks";
import { DataTable } from "../../components/DataTable";
import { Empty, ErrorAlert, JsonBlock, KeyValue, Loading, PageHeader, RelativeTime } from "../../components/common";
import { DASH, formatDateTime } from "../../lib/format";

const TARGET_TYPES = ["device", "node", "user", "site", "enrollment", "settings", "session"];

function targetLink(e: AuditEntry) {
  if (!e.targetType) return <Text size="sm" c="dimmed">{DASH}</Text>;
  const id = e.targetId ?? "";
  const short = id.length > 12 ? `${id.slice(0, 8)}…` : id;
  const to = e.targetType === "device" ? `/devices/${id}` : e.targetType === "node" ? `/nodes/${id}` : null;
  return (
    <Group gap={4} wrap="nowrap">
      <Badge size="xs" variant="light" color="gray">
        {e.targetType}
      </Badge>
      {to && id ? (
        <Anchor component={Link} to={to} size="xs" ff="monospace" onClick={(ev) => ev.stopPropagation()}>
          {short}
        </Anchor>
      ) : (
        <Text size="xs" ff="monospace">
          {short}
        </Text>
      )}
    </Group>
  );
}

export function AuditPage() {
  const users = useUsers();
  const [userId, setUserId] = useState<string | null>(null);
  const [targetType, setTargetType] = useState<string | null>(null);
  const [targetId, setTargetId] = useState("");
  const [limit, setLimit] = useState("100");
  const [open, setOpen] = useState<AuditEntry | null>(null);

  const filters: AuditFilters = useMemo(
    () => ({ limit: Number(limit), userId: userId ?? undefined, targetType: targetType ?? undefined, targetId: targetId.trim() || undefined }),
    [limit, userId, targetType, targetId],
  );

  const q = useInfiniteQuery({
    queryKey: ["audit", filters],
    queryFn: ({ pageParam }) => fetchAudit({ ...filters, before: pageParam }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => (last.entries.length >= (filters.limit ?? 100) ? last.entries[last.entries.length - 1]?.id : undefined),
  });
  const entries = useMemo(() => q.data?.pages.flatMap((p) => p.entries) ?? [], [q.data]);

  return (
    <>
      <PageHeader title="Audit log" subtitle="Every change, sign-in and action, newest first" />
      <Paper withBorder radius="md" p="sm">
        <Stack gap="sm">
          <Group gap="sm" wrap="wrap" align="flex-end">
            <Select
              label="User"
              placeholder="Anyone"
              clearable
              searchable
              value={userId}
              onChange={setUserId}
              data={(users.data ?? []).map((u) => ({ value: u.id, label: u.username }))}
              w={180}
            />
            <Select label="Target" placeholder="Any" clearable value={targetType} onChange={setTargetType} data={TARGET_TYPES} w={150} />
            <TextInput label="Target id" placeholder="Any" value={targetId} onChange={(e) => setTargetId(e.currentTarget.value)} w={260} />
            <Select label="Per page" value={limit} onChange={(v) => setLimit(v ?? "100")} data={["50", "100", "200", "500"]} allowDeselect={false} w={100} />
          </Group>
          {q.isPending ? (
            <Loading />
          ) : q.isError ? (
            <ErrorAlert error={q.error} onRetry={() => void q.refetch()} />
          ) : (
            <>
              <DataTable
                data={entries}
                rowKey={(e) => e.id}
                minWidth={820}
                onRowClick={setOpen}
                empty={<Empty icon={<IconListDetails size={26} />} title="No entries">Nothing matches these filters.</Empty>}
                columns={[
                  { key: "at", header: "When", render: (e) => <RelativeTime value={e.at} />, width: 110 },
                  { key: "user", header: "User", render: (e) => e.user?.username ?? <Text size="sm" c="dimmed">system</Text>, width: 120 },
                  { key: "action", header: "Action", render: (e) => <Text size="sm" ff="monospace">{e.action}</Text> },
                  { key: "target", header: "Target", render: targetLink },
                  { key: "summary", header: "Summary", render: (e) => <Text size="sm" lineClamp={2}>{e.summary}</Text> },
                ]}
              />
              <Group justify="center">
                {q.hasNextPage ? (
                  <Button variant="default" onClick={() => void q.fetchNextPage()} loading={q.isFetchingNextPage}>
                    Load older entries
                  </Button>
                ) : (
                  entries.length > 0 && (
                    <Text size="xs" c="dimmed">
                      {entries.length} entr{entries.length === 1 ? "y" : "ies"}, the oldest shown.
                    </Text>
                  )
                )}
              </Group>
            </>
          )}
        </Stack>
      </Paper>
      <Modal opened={open !== null} onClose={() => setOpen(null)} title="Audit entry" size="lg">
        {open && (
          <Stack gap="sm">
            <KeyValue
              items={[
                ["When", formatDateTime(open.at)],
                ["User", open.user?.username ?? "system"],
                ["Action", <Code key="a">{open.action}</Code>],
                ["Target", open.targetType ? `${open.targetType} ${open.targetId ?? ""}` : DASH],
                ["Summary", open.summary],
              ]}
            />
            {open.details !== null && open.details !== undefined && <JsonBlock value={open.details} maxHeight={400} />}
          </Stack>
        )}
      </Modal>
    </>
  );
}
