/*
 * An ESP32 device's radios and ports, each with the one network it carries: the place where radios are shared out. What
 * can't carry a network now is listed with its reason. A radio that takes a network leaves the one it had.
 */
import { Anchor, Badge, Group, Paper, Select, Stack, Table, Text } from "@mantine/core";
import { useState } from "react";
import { Hint } from "../../../components/common";
import { type CarrierChoice, type EspContext, carrierChoices, channelWarnings, enableConflict, networkOn, setCarrier } from "../../../lib/esp32";
import type { PhoneConfig } from "../../../lib/phoneConfig";
import type { Segment } from "../../../lib/telemetry";
import type { EditorProps } from "./shared";

/** What the device reports of a network on a radio: its channel, its subnet there, how many devices, or what is wrong. */
export function SegmentLine({ s }: { s: Segment | undefined }) {
  if (!s) return <Text size="xs" c="dimmed">not reported yet</Text>;
  const parts = [s.problem, s.up === false && !s.problem ? "off" : null, s.channel ? `channel ${s.channel}` : null, s.cidr + (s.first ? "" : " (chosen by SegAP)"),
    s.clients !== null ? `${s.clients} device${s.clients === 1 ? "" : "s"}` : null];
  return <Text size="xs" c={s.problem ? "red" : "dimmed"}>{parts.filter(Boolean).join(" · ")}</Text>;
}

export function RadioTable({ config, onChange, readOnly, esp }: EditorProps & { esp: EspContext }) {
  const [all, setAll] = useState(false);
  const several = esp.board.multinet;
  const rows = carrierChoices(config, esp);
  const cant = rows.filter((r) => r.why && !networkOn(config, r.name));
  const put = (r: CarrierChoice, net: string) => {
    let next: PhoneConfig = setCarrier(config, r.name, net);
    const g = next.groups.find((x) => x.id === net);
    // choosing a network that is switched off means: on the air, please
    if (g && !g.enabled && !enableConflict(next, g, several)) next = { ...next, groups: next.groups.map((x) => (x.id === net ? { ...x, enabled: true } : x)) };
    onChange(next);
  };
  const warnings = channelWarnings(config, esp.tel);
  return (
    <Paper withBorder radius="md" p="sm" component="section" aria-label="Radios and ports">
      <Stack gap="xs">
        <Text size="sm" fw={600}>Radios and ports</Text>
        <Hint>
          One network per radio or port. A network on several of them has one name and password everywhere; each further radio gets addresses of its own. A HaLow board whose
          network changes restarts, about 15 seconds.
        </Hint>
        <Table verticalSpacing={6} withRowBorders={false}>
          <Table.Tbody>
            {rows.filter((r) => !cant.includes(r)).map((r) => {
              const now = networkOn(config, r.name);
              const seg = esp.tel.router?.segments.find((s) => s.on === r.name);
              const many = r.name === "radio0" && several ? config.groups.filter((g) => g.enabled && (g.on ?? ["radio0"]).includes("radio0")) : null;
              return (
                <Table.Tr key={r.name} data-carrier={r.name}>
                  <Table.Td>
                    <Text size="sm" fw={500}>{r.label}</Text>
                    {r.why ? <Text size="xs" c="orange">{r.why}</Text> : now && <SegmentLine s={seg} />}
                  </Table.Td>
                  <Table.Td w={240}>
                    {many ? (
                      <Group gap={4}>
                        {many.map((g) => <Badge key={g.id} variant="light" tt="none">{g.name}</Badge>)}
                        <Hint>Several networks, a password each: choose them in the networks below.</Hint>
                      </Group>
                    ) : (
                      <Select size="xs" aria-label={`Network on ${r.label}`} readOnly={readOnly} allowDeselect={false} value={now?.id ?? ""}
                        data={[{ value: "", label: "none" }, ...config.groups.map((g) => ({ value: g.id, label: g.enabled ? g.name : `${g.name} (switched off)` }))]} onChange={(v) => v !== null && put(r, v)} />
                    )}
                  </Table.Td>
                </Table.Tr>
              );
            })}
          </Table.Tbody>
        </Table>
        {warnings.map((w) => <Text key={w} size="xs" c="orange">{w}</Text>)}
        {cant.length > 0 && (
          <>
            <Anchor component="button" type="button" size="xs" w="fit-content" aria-expanded={all} onClick={() => setAll((x) => !x)}>Not possible now ({cant.length})</Anchor>
            {all && cant.map((r) => <Text key={r.name} size="xs" c="dimmed">{r.label}: {r.why}</Text>)}
          </>
        )}
      </Stack>
    </Paper>
  );
}
