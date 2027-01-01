import { Badge, Button, Group, NumberInput, SegmentedControl, SimpleGrid, Stack, Text, TextInput } from "@mantine/core";
import { IconDownload, IconFileText, IconRadar } from "@tabler/icons-react";
import { pingBodySchema, type DeviceSummary, type PingResult } from "@segap/shared";
import { useMutation } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { api, seg } from "../../api/client";
import { useDevice } from "../../api/hooks";
import { useRole } from "../../auth/roles";
import { CopyIcon, ErrorAlert, InfoAlert, KeyValue, SectionCard, TextBlock, downloadText } from "../../components/common";
import { deviceNoun, isRouter } from "../../components/deviceType";
import { formatMs, formatPct } from "../../lib/format";
import { parseDeviceTelemetry } from "../../lib/telemetry";
import { RemoteCards } from "./RemoteCards";
import { UplinkTest } from "./UplinkTest";

export function PingSummary({ r }: { r: PingResult }) {
  const color = r.received === 0 ? "red" : r.lossPct > 0 ? "yellow" : "teal";
  return (
    <Stack gap="xs">
      <Group gap="xs">
        <Badge color={color} variant="light" size="lg" radius="sm">
          {r.received}/{r.sent} replies
        </Badge>
        <Text size="sm">loss {formatPct(r.lossPct)}</Text>
      </Group>
      <KeyValue
        cols={3}
        labelWidth={40}
        items={[
          ["min", formatMs(r.rttMinMs)],
          ["avg", formatMs(r.rttAvgMs)],
          ["max", formatMs(r.rttMaxMs)],
        ]}
      />
      {r.output && <TextBlock text={r.output} maxHeight={240} />}
    </Stack>
  );
}

function PingCard({ device }: { device: DeviceSummary }) {
  const [target, setTarget] = useState("1.1.1.1");
  const [count, setCount] = useState<number>(4);
  const detail = useDevice(device.id);
  const rc32 = useMemo(() => parseDeviceTelemetry(detail.data?.telemetry).rc32, [detail.data?.telemetry]);
  const valid = pingBodySchema.safeParse({ target: target.trim(), count }).success;
  const ping = useMutation({
    mutationFn: () => api.post<PingResult>(`/devices/${seg(device.id)}/ping`, { target: target.trim(), count }),
    meta: { silent: true },
  });
  const quick = [
    { label: "1.1.1.1", value: "1.1.1.1" },
    { label: "8.8.8.8", value: "8.8.8.8" },
    // The RC32 boards on USB, at their address on the link.
    ...rc32.filter((l) => l.ip).map((l) => ({ label: l.name ?? l.serial ?? l.linkId, value: l.ip ?? "" })),
  ].filter((q) => q.value);

  return (
    <SectionCard title={`Ping from the ${deviceNoun(device)}`}>
      <Stack gap="sm">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (valid) ping.mutate();
          }}
        >
          <Group align="flex-end" gap="sm">
            <TextInput label="Address or host" value={target} onChange={(e) => setTarget(e.currentTarget.value)} error={target && !valid ? "Letters, digits, dots, colons, dashes" : undefined} w={240} />
            <NumberInput label="Count" value={count} onChange={(v) => setCount(typeof v === "number" ? v : 4)} min={1} max={10} allowDecimal={false} w={90} clampBehavior="strict" />
            <Button type="submit" leftSection={<IconRadar size={16} />} loading={ping.isPending} disabled={!valid || !device.online}>
              Ping
            </Button>
          </Group>
        </form>
        <Group gap={6}>
          {quick.map((q) => (
            <Button key={q.label + q.value} size="compact-xs" variant="default" onClick={() => setTarget(q.value)}>
              {q.label}
            </Button>
          ))}
        </Group>
        {ping.error && <ErrorAlert error={ping.error} />}
        {ping.data && <PingSummary r={ping.data} />}
      </Stack>
    </SectionCard>
  );
}

function LogsCard({ device }: { device: DeviceSummary }) {
  const [kind, setKind] = useState("app");
  const [lines, setLines] = useState<number>(300);
  const [filter, setFilter] = useState("");
  const logs = useMutation({
    mutationFn: () => api.get<{ text: string }>(`/devices/${seg(device.id)}/logs`, { kind, lines }),
    meta: { silent: true },
  });
  const text = logs.data?.text ?? "";
  const shown = useMemo(() => {
    const f = filter.trim().toLowerCase();
    if (!f) return text;
    return text
      .split("\n")
      .filter((l) => l.toLowerCase().includes(f))
      .join("\n");
  }, [text, filter]);

  return (
    <SectionCard
      title="Logs"
      actions={
        logs.data && (
          <>
            <CopyIcon value={text} />
            <Button size="compact-xs" variant="subtle" leftSection={<IconDownload size={14} />} onClick={() => downloadText(`${device.name}-${kind}.log`, text)}>
              Download
            </Button>
          </>
        )
      }
    >
      <Stack gap="sm">
        <Group align="flex-end" gap="sm" wrap="wrap">
          <Stack gap={4}>
            <Text size="sm" fw={500}>
              Log
            </Text>
            <SegmentedControl
              value={kind}
              onChange={setKind}
              data={[
                { value: "app", label: isRouter(device) ? "SegAP" : "App" },
                { value: "radio", label: "Radio" },
                { value: "usb", label: "USB" },
              ]}
            />
          </Stack>
          <NumberInput label="Lines" value={lines} onChange={(v) => setLines(typeof v === "number" ? v : 300)} min={10} max={2000} step={100} allowDecimal={false} w={110} clampBehavior="strict" />
          <Button leftSection={<IconFileText size={16} />} onClick={() => logs.mutate()} loading={logs.isPending} disabled={!device.online}>
            Fetch
          </Button>
          {logs.data && <TextInput label="Filter" placeholder="Show lines containing…" value={filter} onChange={(e) => setFilter(e.currentTarget.value)} w={220} />}
        </Group>
        {logs.error && <ErrorAlert error={logs.error} />}
        {logs.data && <TextBlock text={shown} maxHeight={560} />}
      </Stack>
    </SectionCard>
  );
}

export function DeviceDiagnostics({ device }: { device: DeviceSummary }) {
  const { isOperator, isAdmin } = useRole();
  if (!isOperator) return <InfoAlert>Diagnostics (ping and logs) are for operators and admins.</InfoAlert>;
  return (
    <Stack gap="md">
      {!device.online && (
        <InfoAlert color="gray" title={`The ${deviceNoun(device)} is offline`}>
          Ping and logs need the {deviceNoun(device)} connected to the server.
        </InfoAlert>
      )}
      <SimpleGrid cols={{ base: 1, xl: 2 }} spacing="md">
        <PingCard device={device} />
        <LogsCard device={device} />
      </SimpleGrid>
      {isAdmin && device.remote.length > 0 && <RemoteCards device={device} />}
      {isAdmin && device.board?.carriers && <UplinkTest device={device} />}
    </Stack>
  );
}
