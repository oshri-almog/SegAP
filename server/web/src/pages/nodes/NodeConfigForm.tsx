/*
 * A unit's HaLowRouter configuration as fields: the schema of its firmware (shared/src/hlr/schema.ts, built from the
 * firmware's own web UI), by section, each field shown only when it applies (the mode, the board), checked as typed
 * (advice: the unit's own validator decides at Check and save). The HaLow channel is picked from the region's channel
 * list (GET /nodes/:id/channels: the unit's own list, else the firmware's table). Keys the schema does not know are
 * kept as they are (Advanced, JSON). Hardware wiring (pins, SPI clocks) shows only with "Wiring". What the ESP32
 * device sets that the unit is plugged into (`owns`) is locked: it would put it back.
 */
import { Accordion, Badge, Group, NumberInput, PasswordInput, Select, SimpleGrid, Stack, Switch, TagsInput, Text, TextInput } from "@mantine/core";
import {
  fieldShown, getPath, HLR_SECTIONS, ownsPath, schemaFor, SECRET_MASK, validateUnitConfig, type HalowChannels, type HlrField, type NodeSummary,
} from "@segap/shared";
import { useQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { api, seg } from "../../api/client";

type J = Record<string, unknown>;

/** [obj] with dotted [path] set to [value]: objects and arrays copied on the way (array steps are indexes). */
export function setIn(obj: unknown, path: string, value: unknown): J {
  const steps = path.split(".");
  const go = (cur: unknown, i: number): unknown => {
    if (i === steps.length) return value;
    const s = steps[i]!;
    if (Array.isArray(cur) && /^\d+$/.test(s)) {
      const out = [...cur];
      out[Number(s)] = go(cur[Number(s)], i + 1);
      return out;
    }
    const base = cur && typeof cur === "object" && !Array.isArray(cur) ? (cur as J) : {};
    return { ...base, [s]: go(base[s], i + 1) };
  };
  return go(obj, 0) as J;
}

/** The region's channels for the picker: the unit's own list when it can be asked, else the firmware's table. */
function useChannels(nodeId: string, region: string | null) {
  return useQuery({
    queryKey: ["nodes", "channels", nodeId, region],
    queryFn: () => api.get<HalowChannels>(`/nodes/${seg(nodeId)}/channels`, { region: region ?? "US" }),
    enabled: !!region && /^[A-Z]{2}$/.test(region),
    staleTime: 10 * 60_000,
  });
}

function ChannelPicker({ node, value, onChange, readOnly, error }: { node: NodeSummary; value: J; onChange: (v: J) => void; readOnly: boolean; error?: string }) {
  const region = getPath(value, "halow.region");
  const ch = getPath(value, "halow.channel");
  const bw = getPath(value, "halow.bw");
  const list = useChannels(node.id, typeof region === "string" ? region : null);
  const data = (list.data?.channels ?? []).map((c) => ({
    value: `${c.ch}/${c.bw}`,
    label: `ch ${c.ch}${c.freqKhz ? ` — ${(c.freqKhz / 1000).toFixed(1)} MHz` : ""}, ${c.bw} MHz${c.eirpDbm !== null ? `, ${c.eirpDbm} dBm` : ""}`,
    group: `${c.bw} MHz`,
  }));
  const groups = [...new Set(data.map((d) => d.group))].map((g) => ({ group: g, items: data.filter((d) => d.group === g).map(({ value: v, label }) => ({ value: v, label })) }));
  const cur = `${String(ch)}/${String(bw)}`;
  return (
    <Select
      label="Channel and bandwidth"
      description={list.data ? (list.data.source === "unit" ? `Region ${String(region)}: the unit's own channel list` : `Region ${String(region)}: the firmware's channel table`) : "From the region's channel list"}
      data={groups}
      value={data.some((d) => d.value === cur) ? cur : null}
      placeholder={typeof ch === "number" ? `ch ${ch}, ${String(bw)} MHz (not in the region's list)` : "pick a channel"}
      onChange={(v) => {
        if (!v) return;
        const [c, b] = v.split("/").map(Number);
        onChange(setIn(setIn(value, "halow.channel", c), "halow.bw", b));
      }}
      readOnly={readOnly}
      error={error}
      searchable
      nothingFoundMessage="No channel"
    />
  );
}

function FieldInput({ f, value, base, onChange, readOnly, error }: { f: HlrField; value: J; base: J; onChange: (v: J) => void; readOnly: boolean; error?: string }) {
  const v = getPath(value, f.path);
  const set = (x: unknown) => onChange(setIn(value, f.path, x));
  const common = { label: f.label, description: f.help, error, readOnly };
  switch (f.kind) {
    case "bool":
      return (
        <Switch
          label={f.label}
          description={f.help}
          checked={v === true}
          onChange={(e) => !readOnly && set(e.currentTarget.checked)}
          error={error}
          mt={6}
        />
      );
    case "enum": {
      const data = (f.options ?? []).map((o) => ({ value: String(o.value), label: o.label }));
      if (v !== undefined && v !== null && !data.some((d) => d.value === String(v))) data.push({ value: String(v), label: `${String(v)} (not a listed choice)` });
      return <Select {...common} data={data} value={v === undefined || v === null ? null : String(v)} allowDeselect={false}
        onChange={(x) => x !== null && set(f.numeric ? Number(x) : x)} />;
    }
    case "int":
    case "number":
      return <NumberInput {...common} value={typeof v === "number" ? v : ""} min={f.min} max={f.max} allowDecimal={f.kind === "number"}
        onChange={(x) => typeof x === "number" && set(x)} />;
    case "cidrs":
      return (
        <TagsInput
          {...common}
          value={Array.isArray(v) ? v.map(String) : []}
          maxTags={f.max}
          splitChars={[",", " "]}
          clearable
          placeholder={Array.isArray(v) && v.length ? undefined : "everywhere (e.g. 10.0.0.0/8)"}
          onChange={(x) => !readOnly && set(x.map((c) => c.trim()).filter(Boolean))}
          ff="monospace"
        />
      );
    case "secret": {
      const flag = getPath(value, `${f.path}_set`);
      const masked = v === SECRET_MASK;
      return (
        <PasswordInput
          {...common}
          value={masked ? "" : typeof v === "string" ? v : ""}
          placeholder={masked ? "•••••• unchanged" : flag === true ? "set on the unit (not known here): blank keeps it" : f.placeholder ?? "none"}
          maxLength={f.maxLen}
          autoComplete="new-password"
          onChange={(e) => {
            const x = e.currentTarget.value;
            // cleared: back to what was loaded ("unchanged"; an open network has its own switch)
            set(x === "" ? (getPath(base, f.path) ?? "") : x);
          }}
        />
      );
    }
    default:
      return <TextInput {...common} value={typeof v === "string" ? v : v === undefined || v === null ? "" : String(v)} maxLength={f.maxLen}
        onChange={(e) => set(e.currentTarget.value)} ff={f.kind === "mac" || f.kind === "ip" ? "monospace" : undefined} />;
  }
}

/** [base]: the configuration as loaded (a cleared password goes back to it: unchanged). */
export function NodeConfigForm({ node, value, base, onChange, readOnly }: { node: NodeSummary; value: J; base: J; onChange: (v: J) => void; readOnly: boolean }) {
  const [wiring, setWiring] = useState(false);
  const schema = useMemo(() => schemaFor(node.fw, node.board), [node.fw, node.board]);
  const masked = !!node.mgmt?.caps?.mask;
  const locked = (path: string) => ownsPath(node.owns?.parts ?? [], path);
  const problems = useMemo(() => {
    const m = new Map<string, string>();
    for (const p of validateUnitConfig(value, { fw: node.fw, board: node.board, masked })) {
      const i = p.indexOf(": ");
      // what the device sets is its business, and can't be changed here
      if (i > 0 && !m.has(p.slice(0, i)) && !locked(p.slice(0, i))) m.set(p.slice(0, i), p.slice(i + 2));
    }
    return m;
  }, [value, node.fw, node.board, node.owns, masked]);
  const shown = schema.fields.filter((f) => getPath(value, f.path) !== undefined && fieldShown(f, value) && (wiring || !f.advanced));
  const sections = HLR_SECTIONS.filter((s) => shown.some((f) => f.section === s.id));
  const known = new Set(schema.fields.map((f) => f.path.split(".")[0]));
  const unknown = Object.keys(value).filter((k) => !known.has(k) && k !== "port_forwards" && k !== "display");
  return (
    <Stack gap="sm">
      <Group justify="space-between" wrap="wrap">
        <Text size="sm" c="dimmed">
          The settings of HaLowRouter {schema.version}{node.board ? ` on the ${node.board.toUpperCase()}` : ""}, shown when they apply. Checked as you type; the unit
          itself decides when you check or save.
        </Text>
        <Group gap="xs">
          {problems.size > 0 && <Badge color="orange" variant="light">{problems.size} to look at</Badge>}
          <Switch size="sm" label="Wiring (pins, SPI)" checked={wiring} onChange={(e) => setWiring(e.currentTarget.checked)} />
        </Group>
      </Group>
      <Accordion multiple defaultValue={["halow"]} variant="separated" radius="md">
        {sections.map((s) => (
          <Accordion.Item key={s.id} value={s.id}>
            <Accordion.Control>
              <Group gap="xs">
                <Text fw={600} size="sm">{s.label}</Text>
                {node.owns && shown.some((f) => f.section === s.id && locked(f.path)) && <Badge size="xs" color="gray" variant="light" tt="none">set by {node.owns.deviceName}</Badge>}
                {shown.some((f) => f.section === s.id && problems.has(f.path)) && <Badge size="xs" color="orange" variant="light">check</Badge>}
              </Group>
            </Accordion.Control>
            <Accordion.Panel>
              <SimpleGrid cols={{ base: 1, md: 2 }} spacing="md" verticalSpacing="sm">
                {s.id === "halow" && getPath(value, "halow.channel") !== undefined && shown.some((f) => f.path === "halow.channel") && (
                  <ChannelPicker node={node} value={value} onChange={onChange} readOnly={readOnly || locked("halow.channel")} error={problems.get("halow.channel")} />
                )}
                {shown.filter((f) => f.section === s.id && f.path !== "halow.channel").map((f) => (
                  <FieldInput key={f.path} f={f} value={value} base={base} onChange={onChange} readOnly={readOnly || locked(f.path)} error={problems.get(f.path)} />
                ))}
              </SimpleGrid>
            </Accordion.Panel>
          </Accordion.Item>
        ))}
      </Accordion>
      {(unknown.length > 0 || getPath(value, "port_forwards") !== undefined) && (
        <Text size="xs" c="dimmed">
          Port forwards, display pages{unknown.length ? ` and ${unknown.join(", ")}` : ""} are kept as they are: edit them under Advanced (JSON).
        </Text>
      )}
    </Stack>
  );
}
