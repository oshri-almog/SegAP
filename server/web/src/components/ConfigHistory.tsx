/*
 * Revision history of a phone's or a unit's configuration: the list, a diff between any two revisions (or a
 * revision and the current config), and rollback. Rows are named by their `id` (one stored row): a `rev` names
 * content and repeats (a rollback stores the old content again), so it can't key a row, load one or roll back to it.
 */
import { Badge, Button, Group, Select, Stack, Text, TextInput, Tooltip } from "@mantine/core";
import { modals } from "@mantine/modals";
import { IconArrowBackUp, IconArrowsDiff } from "@tabler/icons-react";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { formatDateTime } from "../lib/format";
import { DataTable } from "./DataTable";
import { DiffView } from "./DiffView";
import { Empty, ErrorAlert, Loading, RelativeTime, SectionCard } from "./common";

export interface HistoryRevision {
  /** The stored row: what history/:key and rollback take. */
  id: string;
  /** The content (repeats after a rollback). */
  rev: string;
  source: string;
  createdAt: string;
  user: { id: string; username: string } | null;
  comment: string | null;
  summary?: string;
}

export interface ConfigHistoryProps {
  /** Prefix for query keys of loaded revisions (e.g. ["devices", "revision", id]). */
  keyPrefix: readonly unknown[];
  revisions: HistoryRevision[] | undefined;
  loading: boolean;
  error: unknown;
  /** Loads one revision by its row `id`. */
  loadRevision: (id: string) => Promise<{ config: Record<string, unknown> }>;
  /** The configuration in use; `id` when known (its row), else the newest row with its `rev` is the current one. */
  current: { id?: string; rev: string; config: Record<string, unknown> } | null;
  canRollback: boolean;
  rollbackHint?: string;
  /** Rolls back to row [r] (send `r.id`, and the comment as rollbackComment words it); errors are the caller's to show. */
  onRollback: (r: HistoryRevision, comment: string) => void;
  /** Words for the sources ("device" → "phone"). */
  sourceLabel?: (source: string) => string;
}

export function shortRev(rev: string): string {
  return rev.length > 10 ? rev.slice(0, 8) : rev;
}

const CURRENT = "__current__";

/** The longest revision comment the server takes (400 beyond it). */
export const COMMENT_MAX = 500;

const rollbackPrefix = (rev: string) => `Rollback to ${shortRev(rev)}`;

/** How long the user's own words in a rollback to [rev] may be: the comment sent starts with what it rolled back to. */
export const rollbackCommentMax = (rev: string) => COMMENT_MAX - `${rollbackPrefix(rev)}: `.length;

/**
 * The comment sent with a rollback to content [rev]: "Rollback to <rev>", then the user's [comment]. Never longer
 * than COMMENT_MAX (the dialog's field already stops at rollbackCommentMax), and never cut inside a character.
 */
export function rollbackComment(rev: string, comment: string): string {
  const full = comment ? `${rollbackPrefix(rev)}: ${comment}` : rollbackPrefix(rev);
  return full.length <= COMMENT_MAX ? full : full.slice(0, COMMENT_MAX).replace(/[\uD800-\uDBFF]$/, "");
}

/** The comment field of the rollback dialog (the dialog keeps the text in a variable it reads on confirm). */
function RollbackComment({ maxLength, onChange }: { maxLength: number; onChange: (comment: string) => void }) {
  return (
    <TextInput label="Comment (optional)" placeholder="Why roll back?" maxLength={maxLength} onChange={(e) => onChange(e.currentTarget.value)} data-autofocus />
  );
}

export function ConfigHistory(p: ConfigHistoryProps) {
  const revisions = p.revisions ?? [];
  const [from, setFrom] = useState<string | null>(null);
  const [to, setTo] = useState<string | null>(null);

  // By default compare the newest revision with the one before it.
  useEffect(() => {
    if (from === null && to === null && revisions.length >= 2) {
      setFrom(revisions[1]!.id);
      setTo(revisions[0]!.id);
    }
  }, [revisions, from, to]);

  const byId = useMemo(() => new Map(revisions.map((r) => [r.id, r])), [revisions]);
  // The row in use: the one named by the current config, else the newest row with its content.
  const currentId = useMemo(() => {
    if (!p.current) return null;
    if (p.current.id && byId.has(p.current.id)) return p.current.id;
    return revisions.find((r) => r.rev === p.current!.rev)?.id ?? null;
  }, [p.current, revisions, byId]);

  const load = (id: string | null) => ({
    queryKey: [...p.keyPrefix, id],
    queryFn: () => p.loadRevision(id!),
    enabled: id !== null && id !== CURRENT,
    staleTime: Infinity,
  });
  const a = useQuery(load(from));
  const b = useQuery(load(to));

  const resolve = (id: string | null, q: typeof a) =>
    id === CURRENT ? (p.current?.config ?? null) : id === null ? null : (q.data?.config ?? null);
  const before = resolve(from, a);
  const after = resolve(to, b);

  const options = useMemo(
    () => [
      ...(p.current ? [{ value: CURRENT, label: `Current (${shortRev(p.current.rev)})` }] : []),
      ...revisions.map((r) => ({ value: r.id, label: `${shortRev(r.rev)} · ${formatDateTime(r.createdAt)}` })),
    ],
    [revisions, p.current],
  );

  const label = (id: string | null) => {
    if (id === CURRENT) return "current";
    const r = id ? byId.get(id) : undefined;
    return r ? shortRev(r.rev) : "?";
  };
  const sourceLabel = p.sourceLabel ?? ((s: string) => s);

  const rollback = (r: HistoryRevision) => {
    let comment = "";
    modals.openConfirmModal({
      title: `Roll back to ${shortRev(r.rev)}?`,
      children: (
        <Stack gap="sm">
          <Text size="sm">
            The configuration of revision {shortRev(r.rev)} ({formatDateTime(r.createdAt)}) is sent again and becomes a new
            revision. {p.rollbackHint ?? ""}
          </Text>
          <RollbackComment maxLength={rollbackCommentMax(r.rev)} onChange={(c) => (comment = c)} />
        </Stack>
      ),
      labels: { confirm: "Roll back", cancel: "Cancel" },
      confirmProps: { color: "orange" },
      onConfirm: () => p.onRollback(r, comment.trim()),
    });
  };

  if (p.loading) return <Loading label="Loading history…" />;
  if (p.error) return <ErrorAlert error={p.error} />;
  if (revisions.length === 0) {
    return <Empty title="No revisions yet">The first revision is recorded when the configuration is first read or changed.</Empty>;
  }

  return (
    <Stack gap="md">
      <SectionCard title="Revisions" p="xs">
        <DataTable
          data={revisions}
          rowKey={(r) => r.id}
          minWidth={720}
          columns={[
            {
              key: "rev",
              header: "Revision",
              render: (r) => (
                <Group gap={6} wrap="nowrap">
                  <Text ff="monospace" size="sm">
                    {shortRev(r.rev)}
                  </Text>
                  {currentId === r.id && (
                    <Badge size="xs" variant="light">
                      current
                    </Badge>
                  )}
                </Group>
              ),
            },
            { key: "at", header: "When", render: (r) => <RelativeTime value={r.createdAt} />, sort: (r) => r.createdAt },
            {
              key: "source",
              header: "Source",
              render: (r) => (
                <Badge size="sm" variant="light" color={r.source === "server" ? "blue" : "grape"}>
                  {sourceLabel(r.source)}
                </Badge>
              ),
            },
            { key: "user", header: "By", render: (r) => r.user?.username ?? <Text c="dimmed" size="sm">—</Text> },
            {
              key: "what",
              header: "Change",
              render: (r) => (
                <Stack gap={0}>
                  {r.comment && <Text size="sm">{r.comment}</Text>}
                  {r.summary && (
                    <Text size="xs" c="dimmed" lineClamp={2}>
                      {r.summary}
                    </Text>
                  )}
                </Stack>
              ),
            },
            {
              key: "actions",
              header: "",
              align: "right",
              render: (r) => {
                const i = revisions.findIndex((x) => x.id === r.id);
                const prev = revisions[i + 1];
                // same content as the configuration in use: nothing to compare or roll back to
                const sameAsCurrent = p.current?.rev === r.rev;
                return (
                  <Group gap={4} justify="flex-end" wrap="nowrap">
                    <Tooltip label={prev ? `Compare with the revision before (${shortRev(prev.rev)})` : "The first revision"} withArrow>
                      <Button
                        size="compact-xs"
                        variant="subtle"
                        leftSection={<IconArrowsDiff size={14} />}
                        disabled={!prev}
                        onClick={() => {
                          setFrom(prev?.id ?? null);
                          setTo(r.id);
                        }}
                      >
                        Diff
                      </Button>
                    </Tooltip>
                    {p.current && !sameAsCurrent && (
                      <Button
                        size="compact-xs"
                        variant="subtle"
                        onClick={() => {
                          setFrom(r.id);
                          setTo(CURRENT);
                        }}
                      >
                        vs current
                      </Button>
                    )}
                    {p.canRollback && !sameAsCurrent && (
                      <Button size="compact-xs" variant="light" color="orange" leftSection={<IconArrowBackUp size={14} />} onClick={() => rollback(r)}>
                        Roll back
                      </Button>
                    )}
                  </Group>
                );
              },
            },
          ]}
        />
      </SectionCard>

      <SectionCard title="Compare">
        <Stack gap="sm">
          <Group grow align="flex-end">
            <Select label="From" data={options} value={from} onChange={setFrom} searchable allowDeselect={false} />
            <Select label="To" data={options} value={to} onChange={setTo} searchable allowDeselect={false} />
          </Group>
          {(a.isFetching || b.isFetching) && <Loading label="Loading revisions…" />}
          {(a.error || b.error) && <ErrorAlert error={a.error ?? b.error} />}
          {before && after && <DiffView before={before} after={after} beforeLabel={label(from)} afterLabel={label(to)} />}
          {!(before && after) && !a.isFetching && !b.isFetching && (
            <Text size="sm" c="dimmed">
              Choose two revisions to compare.
            </Text>
          )}
        </Stack>
      </SectionCard>
    </Stack>
  );
}
