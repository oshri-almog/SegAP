/* The time-series charts of the Statistics tabs (recharts: loaded with those tabs only). */
import { LineChart } from "@mantine/charts";
import { Stack, Text } from "@mantine/core";
import { useMemo } from "react";
import { useSeries } from "../api/hooks";
import { formatDateTime } from "../lib/format";
import { type TimeRange, axisTimeFormatter, resolveRange } from "../lib/timeRange";

export { TimeRangePicker } from "./TimeRangePicker";
import { ErrorAlert, Loading, SectionCard } from "./common";

export interface ChartSeriesDef {
  name: string;
  label: string;
  color: string;
  /** Other field names the server may use for this value. */
  aliases?: string[];
}

function pick(p: Record<string, unknown>, s: ChartSeriesDef): number | null {
  for (const k of [s.name, ...(s.aliases ?? [])]) {
    const v = p[k];
    if (typeof v === "number" && Number.isFinite(v)) return v;
    if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) return Number(v);
  }
  return null;
}

export function MetricChart({
  kind,
  id,
  metric,
  title,
  series,
  range,
  valueFormatter,
  unit,
  height = 220,
  emptyText = "No data in this period.",
}: {
  kind: "devices" | "nodes";
  id: string;
  metric: string;
  title: string;
  series: ChartSeriesDef[];
  range: TimeRange;
  valueFormatter?: (v: number) => string;
  unit?: string;
  height?: number;
  emptyText?: string;
}) {
  // Re-resolve presets once per minute so "last hour" moves forward without refetching on every render.
  const minute = Math.floor(Date.now() / 60_000);
  const r = useMemo(() => resolveRange(range, minute * 60_000), [range, minute]);
  const q = useSeries(kind, id, metric, r.from, r.to, r.bucket);
  const data = useMemo(
    () =>
      (q.data ?? [])
        .map((p) => {
          const t = typeof p.t === "number" ? p.t : Date.parse(p.t);
          const row: Record<string, number | null> = { t };
          for (const s of series) row[s.name] = pick(p, s);
          return row;
        })
        .filter((row) => Number.isFinite(row["t"] as number) && series.some((s) => row[s.name] !== null))
        .sort((x, y) => (x["t"] as number) - (y["t"] as number)),
    [q.data, series],
  );
  const tick = axisTimeFormatter(r.to - r.from);

  return (
    <SectionCard title={title}>
      {q.isPending ? (
        <Loading />
      ) : q.isError ? (
        <ErrorAlert error={q.error} onRetry={() => void q.refetch()} />
      ) : data.length === 0 ? (
        <Stack h={height} justify="center" align="center">
          <Text size="sm" c="dimmed">
            {emptyText}
          </Text>
        </Stack>
      ) : (
        <LineChart
          h={height}
          data={data}
          dataKey="t"
          series={series.map((s) => ({ name: s.name, label: s.label, color: s.color }))}
          curveType="monotone"
          withDots={data.length < 60}
          connectNulls={false}
          withLegend={series.length > 1}
          legendProps={{ verticalAlign: "bottom", height: 30 }}
          valueFormatter={valueFormatter}
          unit={unit}
          strokeWidth={1.6}
          xAxisProps={{
            type: "number",
            scale: "time",
            domain: [r.from, r.to],
            tickFormatter: (v: number) => tick(v),
            minTickGap: 40,
          }}
          tooltipProps={{ labelFormatter: (v: unknown) => formatDateTime(typeof v === "number" ? v : String(v)) }}
          gridAxis="xy"
        />
      )}
    </SectionCard>
  );
}
