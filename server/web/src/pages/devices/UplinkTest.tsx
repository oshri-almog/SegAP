/* A test for admins: the device pretends for a while that an uplink fails, to see the next one take over (uplink.fault). */
import { Group, NumberInput, Select, Stack } from "@mantine/core";
import { UPLINK_FAULTS, type DeviceSummary, type UplinkFault } from "@segap/shared";
import { useMemo, useState } from "react";
import { useDevice } from "../../api/hooks";
import { Hint, SectionCard } from "../../components/common";
import { parseDeviceTelemetry } from "../../lib/telemetry";
import { EspAction } from "./EspAction";

const LABELS: Record<UplinkFault, string> = { none: "No fault: end the test", link: "Its cable or radio link is gone", gateway: "Its gateway doesn't answer", internet: "The internet behind it is gone" };

export function UplinkTest({ device }: { device: DeviceSummary }) {
  const detail = useDevice(device.id);
  const uplinks = useMemo(() => parseDeviceTelemetry(detail.data?.telemetry).uplinks, [detail.data?.telemetry]);
  const [name, setName] = useState<string | null>(null);
  const [fault, setFault] = useState<UplinkFault>("internet");
  const [seconds, setSeconds] = useState(60);
  return (
    <SectionCard title="Test a failing uplink">
      <Stack gap="sm">
        <Group align="flex-end" gap="sm">
          <Select label="Uplink" w={180} value={name} onChange={setName} data={uplinks.map((u) => ({ value: u.name, label: u.label ?? u.name }))} placeholder="Choose" />
          <Select label="What fails" w={260} value={fault} onChange={(v) => v && setFault(v as UplinkFault)} data={UPLINK_FAULTS.map((f) => ({ value: f, label: LABELS[f] }))} allowDeselect={false} />
          <NumberInput label="Seconds" w={110} min={1} max={3600} allowDecimal={false} value={seconds} onChange={(v) => setSeconds(Number(v) || 60)} />
          <EspAction size="sm" deviceId={device.id} online={device.online} path="/uplink/fault" body={{ name, fault, seconds }} disabled={!name} done="The test runs: watch the uplinks on the Overview.">Start the test</EspAction>
        </Group>
        <Hint>SegAP only pretends, and the test ends by itself. If no other uplink works, this page loses SegAP for that time.</Hint>
      </Stack>
    </SectionCard>
  );
}
