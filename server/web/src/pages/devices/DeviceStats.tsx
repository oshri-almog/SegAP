import { Autocomplete, Group, SimpleGrid, Stack, Text } from "@mantine/core";
import type { DeviceSummary } from "@segap/shared";
import { useMemo, useState } from "react";
import { MetricChart, TimeRangePicker } from "../../components/charts";
import { formatKbps, formatRate } from "../../lib/format";
import { parseDeviceTelemetry } from "../../lib/telemetry";
import { deviceNoun, isRouter } from "../../components/deviceType";
import type { TimeRange } from "../../lib/timeRange";

export function DeviceStats({ device, telemetry }: { device: DeviceSummary; telemetry: unknown }) {
  const [range, setRange] = useState<TimeRange>({ preset: "24h" });
  const clients = useMemo(() => parseDeviceTelemetry(telemetry).clients, [telemetry]);
  const [mac, setMac] = useState("");
  const macOptions = clients.map((c) => ({ value: c.mac, label: `${c.mac}${c.hostname ? ` (${c.hostname})` : ""}` }));
  const macValid = /^([0-9A-Fa-f]{2}[:-]){5}[0-9A-Fa-f]{2}$/.test(mac.trim());

  return (
    <Stack gap="md">
      <Group justify="space-between" wrap="wrap">
        <Text size="sm" c="dimmed">
          From the {deviceNoun(device)}'s telemetry (every minute; every few seconds while someone watches it).
        </Text>
        <TimeRangePicker value={range} onChange={setRange} />
      </Group>
      <SimpleGrid cols={{ base: 1, lg: 2 }} spacing="md">
        <MetricChart
          kind="devices"
          id={device.id}
          metric="clients"
          title="Hotspot clients"
          series={[{ name: "count", label: "Clients", color: "blue.6", aliases: ["clients", "value"] }]}
          range={range}
          valueFormatter={(v) => v.toFixed(v % 1 === 0 ? 0 : 1)}
        />
        <MetricChart
          kind="devices"
          id={device.id}
          metric="rate"
          title="Hotspot traffic"
          series={[
            { name: "rx", label: "Received", color: "teal.6" },
            { name: "tx", label: "Sent", color: "orange.6" },
          ]}
          range={range}
          valueFormatter={(v) => formatRate(v)}
        />
        {!isRouter(device) && (
        <>
        <MetricChart
          kind="devices"
          id={device.id}
          metric="battery"
          title="Battery"
          series={[{ name: "pct", label: "Charge", color: "green.6" }]}
          range={range}
          valueFormatter={(v) => `${Math.round(v)} %`}
        />
        <MetricChart
          kind="devices"
          id={device.id}
          metric="battery"
          title="Phone temperature"
          series={[{ name: "tempC", label: "Temperature", color: "red.6" }]}
          range={range}
          valueFormatter={(v) => `${v.toFixed(1)} °C`}
        />
        </>
        )}
      </SimpleGrid>

      <Stack gap="xs">
        <Group gap="sm" align="flex-end">
          <Autocomplete
            label="One hotspot client"
            description="Pick a connected device or type a MAC address"
            placeholder="AA:BB:CC:DD:EE:FF"
            data={macOptions}
            value={mac}
            onChange={setMac}
            w={340}
          />
        </Group>
        {macValid ? (
          <SimpleGrid cols={{ base: 1, lg: 2 }} spacing="md">
            <MetricChart
              kind="devices"
              id={device.id}
              metric={`client:${mac.trim()}`}
              title={`Signal of ${mac.trim()}`}
              series={[{ name: "rssi", label: "RSSI", color: "violet.6" }]}
              range={range}
              valueFormatter={(v) => `${Math.round(v)} dBm`}
              emptyText="No samples for this device in this period."
            />
            <MetricChart
              kind="devices"
              id={device.id}
              metric={`client:${mac.trim()}`}
              title={`PHY rates of ${mac.trim()}`}
              series={[
                { name: "down", label: "Down", color: "teal.6" },
                { name: "up", label: "Up", color: "orange.6" },
              ]}
              range={range}
              valueFormatter={(v) => formatKbps(v)}
              emptyText="No samples for this device in this period."
            />
          </SimpleGrid>
        ) : (
          <Text size="sm" c="dimmed">
            Choose a device to chart its signal and rates.
          </Text>
        )}
      </Stack>
    </Stack>
  );
}
