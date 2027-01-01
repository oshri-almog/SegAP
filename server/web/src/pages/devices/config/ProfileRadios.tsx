/* A hotspot profile's settings per radio on an ESP32 device: the HaLow boards' Wi-Fi, and measuring the channels. */
import { Badge, Checkbox, Group, NumberInput, Select, Stack, Switch, Table, Text } from "@mantine/core";
import { BOARD_WIFI_CHANNELS, PROFILE_RADIO_DEFAULTS, type ProfileRadio, type SurveyResult } from "@segap/shared";
import { useState } from "react";
import { Hint } from "../../../components/common";
import { type EspContext, channelWarnings, networkOn } from "../../../lib/esp32";
import { formatDbm } from "../../../lib/format";
import { type HotspotProfile, type PhoneConfig, TX_POWERS, linkLabel } from "../../../lib/phoneConfig";
import { EspAction } from "../EspAction";
import { SectionLabel } from "./shared";

export const POWERS = [{ value: "0", label: "Maximum" }, ...TX_POWERS.map((p) => ({ value: String(p), label: `${p} dBm` }))];

export function BoardRadios({ config, profile, onChange, readOnly, esp }: { config: PhoneConfig; profile: HotspotProfile; onChange: (radios: HotspotProfile["radios"]) => void; readOnly: boolean; esp: EspContext }) {
  const radios = profile.radios ?? {};
  const links = config.usbLinks.filter((l) => l.mode === "PHONE_ROUTER" || radios[`wifi:${l.id}`]);
  const warnings = channelWarnings(config, esp.tel, profile);
  return (
    <>
      <SectionLabel>HaLow boards' 2.4 GHz Wi-Fi</SectionLabel>
      {links.length === 0 ? (
        <Hint>No board is an access point: choose that under USB links, "What is this board for?".</Hint>
      ) : (
        <Hint>Always WPA2, 20 MHz. A board whose settings change restarts, about 15 seconds.</Hint>
      )}
      {links.map((l) => {
        const name = `wifi:${l.id}`;
        const r: ProfileRadio = { ...PROFILE_RADIO_DEFAULTS, hidden: profile.hidden, maxClients: profile.maxClients, ...radios[name] };
        const set = (patch: Partial<ProfileRadio>) => onChange({ ...radios, [name]: { ...radios[name], ...patch } });
        const label = linkLabel(l);
        const net = networkOn(config, name);
        return (
          <Group key={l.id} gap="sm" align="flex-end" wrap="wrap" data-radio={name}>
            <Stack gap={2} w={170}>
              <Text size="sm" fw={500}>{label}</Text>
              <Text size="xs" c="dimmed">{net ? net.name : "no network on it"}</Text>
            </Stack>
            <Switch label="On the air" aria-label={`${label}: on the air`} checked={r.on !== false} disabled={readOnly} onChange={(e) => set({ on: e.currentTarget.checked })} mb={8} />
            <Select label="Channel" aria-label={`${label}: channel`} w={130} allowDeselect={false} readOnly={readOnly} value={String(r.channel ?? 0)} onChange={(v) => set({ channel: Number(v) })}
              data={[{ value: "0", label: "Automatic" }, ...BOARD_WIFI_CHANNELS.map((c) => ({ value: String(c), label: String(c) }))]} />
            <Select label="Power" aria-label={`${label}: power`} w={130} allowDeselect={false} readOnly={readOnly} value={String(r.txPower ?? 0)} data={POWERS} onChange={(v) => set({ txPower: Number(v) as ProfileRadio["txPower"] })} />
            <NumberInput label="Max devices" aria-label={`${label}: max devices`} w={110} min={1} max={10} allowDecimal={false} readOnly={readOnly} value={r.maxClients} onChange={(v) => set({ maxClients: Number(v) || 1 })} />
            <Checkbox label="Hidden name" aria-label={`${label}: hidden name`} checked={r.hidden === true} disabled={readOnly} onChange={(e) => set({ hidden: e.currentTarget.checked })} mb={8} />
          </Group>
        );
      })}
      {warnings.map((w) => <Text key={w} size="sm" c="orange">{w}</Text>)}
    </>
  );
}

/** How busy the channels are. Measuring interrupts the device's own hotspot for a moment, so only on request. */
export function MeasureChannels({ esp, band, readOnly }: { esp: EspContext; band: "2g" | "5g"; readOnly: boolean }) {
  const [r, setR] = useState<SurveyResult | null>(null);
  if (!esp.board.carriers) return null;
  return (
    <Stack gap="xs">
      <Group gap="xs">
        <EspAction<SurveyResult> deviceId={esp.deviceId} online={esp.online} path="/radio/survey" body={{ band }} disabled={readOnly} done={() => null} onDone={setR}>Measure channels</EspAction>
        <Hint>Counts the networks on each channel. Devices on SegAP's own hotspot pause for up to 25 seconds.</Hint>
      </Group>
      {r && r.channels.length === 0 && <Text size="sm" c="dimmed">No channel was measured.</Text>}
      {r && r.channels.length > 0 && (
        <Table withTableBorder maw={420} aria-label="Measured channels">
          <Table.Thead><Table.Tr><Table.Th>Channel</Table.Th><Table.Th>Networks</Table.Th><Table.Th>Strongest</Table.Th></Table.Tr></Table.Thead>
          <Table.Tbody>
            {r.channels.map((c) => (
              <Table.Tr key={c.channel}>
                <Table.Td>{c.channel} {c.best && <Badge size="xs" color="teal" variant="light">best</Badge>}</Table.Td>
                <Table.Td>{c.networks}</Table.Td>
                <Table.Td>{c.networks > 0 ? formatDbm(c.strongest) : ""}</Table.Td>
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
      )}
    </Stack>
  );
}
