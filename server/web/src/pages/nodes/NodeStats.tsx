import { Group, SimpleGrid, Stack, Text } from "@mantine/core";
import type { NodeSummary } from "@segap/shared";
import { useState } from "react";
import { MetricChart, TimeRangePicker } from "../../components/charts";
import { formatDuration } from "../../lib/format";
import type { TimeRange } from "../../lib/timeRange";

export function NodeStats({ node }: { node: NodeSummary }) {
  const [range, setRange] = useState<TimeRange>({ preset: "24h" });
  return (
    <Stack gap="md">
      <Group justify="space-between" wrap="wrap">
        <Text size="sm" c="dimmed">
          From the phones' reports of this unit (every minute; every few seconds while someone watches it).
        </Text>
        <TimeRangePicker value={range} onChange={setRange} />
      </Group>
      <SimpleGrid cols={{ base: 1, lg: 2 }} spacing="md">
        <MetricChart
          kind="nodes"
          id={node.id}
          metric="link"
          title="Signal (remote / AP)"
          series={[
            { name: "upRssi", label: "Remote (unit hears its AP)", color: "violet.6" },
            { name: "apRssi", label: "AP (AP hears the unit)", color: "cyan.6" },
          ]}
          range={range}
          valueFormatter={(v) => `${Math.round(v)} dBm`}
        />
        <MetricChart
          kind="nodes"
          id={node.id}
          metric="link"
          title="Ping to its AP"
          series={[{ name: "rttMs", label: "RTT", color: "blue.6" }]}
          range={range}
          valueFormatter={(v) => `${v < 10 ? v.toFixed(1) : Math.round(v)} ms`}
        />
        <MetricChart
          kind="nodes"
          id={node.id}
          metric="link"
          title="Packet loss"
          series={[{ name: "loss", label: "Loss", color: "red.6" }]}
          range={range}
          valueFormatter={(v) => `${Math.round(v)} %`}
        />
        <MetricChart
          kind="nodes"
          id={node.id}
          metric="clients"
          title="HaLow clients"
          series={[{ name: "count", label: "Clients", color: "teal.6", aliases: ["clients", "value"] }]}
          range={range}
          valueFormatter={(v) => v.toFixed(0)}
        />
        <MetricChart
          kind="nodes"
          id={node.id}
          metric="system"
          title="Chip temperature"
          series={[{ name: "tempC", label: "Temperature", color: "orange.6" }]}
          range={range}
          valueFormatter={(v) => `${v.toFixed(1)} °C`}
        />
        <MetricChart
          kind="nodes"
          id={node.id}
          metric="system"
          title="Free heap"
          series={[{ name: "heapKb", label: "Free heap", color: "grape.6" }]}
          range={range}
          valueFormatter={(v) => `${Math.round(v)} KB`}
        />
        <MetricChart
          kind="nodes"
          id={node.id}
          metric="system"
          title="Uptime"
          series={[{ name: "uptimeS", label: "Uptime", color: "gray.6" }]}
          range={range}
          valueFormatter={(v) => formatDuration(v)}
          emptyText="No data in this period. A drop to zero is a restart."
        />
        <MetricChart
          kind="nodes"
          id={node.id}
          metric="battery"
          title="Battery"
          series={[{ name: "pct", label: "Charge", color: "green.6" }]}
          range={range}
          valueFormatter={(v) => `${Math.round(v)} %`}
          emptyText="No battery data (no battery sense pin on this unit?)."
        />
      </SimpleGrid>
    </Stack>
  );
}
