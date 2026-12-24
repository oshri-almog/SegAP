/*
 * Shows what changed between two configs: a list of changed paths and a unified or side-by-side line diff.
 * TextDiffView does the line diff alone, for text that isn't JSON (the tailnet policy file's SegAP block).
 */
import { Badge, Box, Group, ScrollArea, SegmentedControl, Stack, Switch, Text, Tooltip } from "@mantine/core";
import { useMemo, useState } from "react";
import {
  type DiffLine,
  type DiffRow,
  configLineDiff,
  diffPaths,
  diffStats,
  foldContext,
  lineDiff,
  sideBySide,
} from "../lib/configDiff";

const BG: Record<DiffLine["type"], string | undefined> = {
  add: "var(--mantine-color-teal-light)",
  del: "var(--mantine-color-red-light)",
  ctx: undefined,
};
const SIGN: Record<DiffLine["type"], string> = { add: "+", del: "-", ctx: " " };

function short(v: unknown): string {
  if (v === undefined) return "";
  const s = JSON.stringify(v);
  return s.length > 80 ? `${s.slice(0, 77)}…` : s;
}

function LineNo({ n }: { n: number | null }) {
  return (
    <Box component="span" c="dimmed" style={{ display: "inline-block", width: 38, textAlign: "right", paddingRight: 8, userSelect: "none" }}>
      {n ?? ""}
    </Box>
  );
}

function Fold({ count }: { count: number }) {
  return (
    <Box px="xs" py={2} c="dimmed" style={{ background: "var(--mantine-color-default-hover)", fontStyle: "italic" }}>
      ⋯ {count} unchanged line{count === 1 ? "" : "s"}
    </Box>
  );
}

function Unified({ rows }: { rows: DiffRow[] }) {
  return (
    <Box>
      {rows.map((r, i) =>
        r.type === "fold" ? (
          <Fold key={i} count={r.count} />
        ) : (
          <Box key={i} style={{ background: BG[r.type], whiteSpace: "pre" }}>
            <LineNo n={r.oldNo} />
            <LineNo n={r.newNo} />
            <Box component="span" c={r.type === "ctx" ? "dimmed" : undefined} style={{ paddingRight: 6 }}>
              {SIGN[r.type]}
            </Box>
            {r.text}
          </Box>
        ),
      )}
    </Box>
  );
}

function Split({ rows }: { rows: DiffRow[] }) {
  const pairs = useMemo(() => sideBySide(rows), [rows]);
  const cell = (l: DiffLine | null, side: "left" | "right") => (
    <Box
      style={{
        background: l ? BG[l.type] : "var(--mantine-color-default-hover)",
        whiteSpace: "pre",
        overflow: "hidden",
        textOverflow: "ellipsis",
        minWidth: 0,
      }}
    >
      <LineNo n={l ? (side === "left" ? l.oldNo : l.newNo) : null} />
      {l?.text ?? ""}
    </Box>
  );
  return (
    <Box style={{ display: "grid", gridTemplateColumns: "1fr 1fr", columnGap: 4 }}>
      {pairs.map((p, i) =>
        "count" in p ? (
          <Box key={i} style={{ gridColumn: "1 / span 2" }}>
            <Fold count={p.count} />
          </Box>
        ) : (
          <Box key={i} style={{ display: "contents" }}>
            {cell(p.left, "left")}
            {cell(p.right, "right")}
          </Box>
        ),
      )}
    </Box>
  );
}

export function DiffView({
  before,
  after,
  beforeLabel = "before",
  afterLabel = "after",
}: {
  before: unknown;
  after: unknown;
  beforeLabel?: string;
  afterLabel?: string;
}) {
  const [mode, setMode] = useState<"unified" | "split">("unified");
  const [all, setAll] = useState(false);
  const changes = useMemo(() => diffPaths(before, after), [before, after]);
  const lines = useMemo(() => configLineDiff(before, after), [before, after]);
  const rows = useMemo(() => (all ? (lines as DiffRow[]) : foldContext(lines, 3)), [lines, all]);
  const stats = diffStats(lines);

  if (changes.length === 0) {
    return (
      <Text size="sm" c="dimmed">
        No differences between {beforeLabel} and {afterLabel}.
      </Text>
    );
  }

  return (
    <Stack gap="sm">
      <Group justify="space-between" wrap="wrap">
        <Group gap="xs">
          <Text size="sm">
            {beforeLabel} → {afterLabel}:
          </Text>
          <Badge color="teal" variant="light">
            +{stats.added}
          </Badge>
          <Badge color="red" variant="light">
            −{stats.removed}
          </Badge>
        </Group>
        <Group gap="sm">
          <Switch size="xs" label="All lines" checked={all} onChange={(e) => setAll(e.currentTarget.checked)} />
          <SegmentedControl
            size="xs"
            value={mode}
            onChange={(v) => setMode(v)}
            data={[
              { value: "unified", label: "Unified" },
              { value: "split", label: "Side by side" },
            ]}
          />
        </Group>
      </Group>

      <Box>
        {changes.slice(0, 40).map((c, i) => (
          <Group key={i} gap={6} wrap="nowrap" align="flex-start">
            <Badge size="xs" variant="light" color={c.kind === "added" ? "teal" : c.kind === "removed" ? "red" : "blue"} w={64} style={{ flexShrink: 0 }}>
              {c.kind}
            </Badge>
            <Text size="xs" ff="monospace" style={{ wordBreak: "break-all" }}>
              {c.path}
              {c.kind === "changed" && (
                <Tooltip label={`${short(c.before)} → ${short(c.after)}`} withArrow multiline maw={500}>
                  <Text span size="xs" c="dimmed">
                    {" "}
                    {short(c.before)} → {short(c.after)}
                  </Text>
                </Tooltip>
              )}
            </Text>
          </Group>
        ))}
        {changes.length > 40 && (
          <Text size="xs" c="dimmed">
            and {changes.length - 40} more…
          </Text>
        )}
      </Box>

      <ScrollArea.Autosize mah={520} type="auto" style={{ border: "1px solid var(--mantine-color-default-border)", borderRadius: 6 }}>
        <Box ff="monospace" fz={12} lh={1.55} style={{ minWidth: mode === "split" ? 900 : 500 }}>
          {mode === "unified" ? <Unified rows={rows} /> : <Split rows={rows} />}
        </Box>
      </ScrollArea.Autosize>
    </Stack>
  );
}

/** A line diff of two texts, unified or side by side (as DiffView shows a config's lines). */
export function TextDiffView({
  before,
  after,
  beforeLabel = "before",
  afterLabel = "after",
}: {
  before: string;
  after: string;
  beforeLabel?: string;
  afterLabel?: string;
}) {
  const [mode, setMode] = useState<"unified" | "split">("unified");
  const lines = useMemo(() => lineDiff(before, after), [before, after]);
  const stats = diffStats(lines);
  if (stats.added === 0 && stats.removed === 0) {
    return (
      <Text size="sm" c="dimmed">
        No differences between {beforeLabel} and {afterLabel}.
      </Text>
    );
  }
  return (
    <Stack gap="sm">
      <Group justify="space-between" wrap="wrap">
        <Group gap="xs">
          <Text size="sm">
            {beforeLabel} → {afterLabel}:
          </Text>
          <Badge color="teal" variant="light">
            +{stats.added}
          </Badge>
          <Badge color="red" variant="light">
            −{stats.removed}
          </Badge>
        </Group>
        <SegmentedControl
          size="xs"
          value={mode}
          onChange={(v) => setMode(v as "unified" | "split")}
          data={[
            { value: "unified", label: "Unified" },
            { value: "split", label: "Side by side" },
          ]}
        />
      </Group>
      <ScrollArea.Autosize mah={420} type="auto" style={{ border: "1px solid var(--mantine-color-default-border)", borderRadius: 6 }}>
        <Box ff="monospace" fz={12} lh={1.55} style={{ minWidth: mode === "split" ? 900 : 500 }}>
          {mode === "unified" ? <Unified rows={lines} /> : <Split rows={lines} />}
        </Box>
      </ScrollArea.Autosize>
    </Stack>
  );
}
