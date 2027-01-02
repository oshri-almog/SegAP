/*
 * Devices & sensors of an ESP32 device (0.4): what it hears over ESP-NOW, with the last values. Operators look for new ones, name them and
 * switch those that its user allowed to be switched; admins take them out. Keys and that permission belong to the device's own page.
 */
import { Alert, Anchor, Badge, Button, Group, Modal, NumberInput, Select, Stack, Switch, Text, TextInput } from "@mantine/core";
import { modals } from "@mantine/modals";
import { IconAlertTriangle, IconPlus } from "@tabler/icons-react";
import { thingsSchema, type DeviceSummary, type Thing, type ThingService, type Things } from "@segap/shared";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Link } from "react-router";
import { api, seg } from "../../api/client";
import { notifySuccess } from "../../api/errors";
import { updateKeys, useDeviceThings } from "../../api/updates";
import { useRole } from "../../auth/roles";
import { Empty, ErrorAlert, Hint, Loading, Mono, SectionCard } from "../../components/common";
import { DataTable } from "../../components/DataTable";
import { DASH, formatDuration } from "../../lib/format";
import { isObj } from "../../lib/json";

const STATE: Record<string, { label: string; color: string }> = {
  off: { label: "off", color: "gray" }, no_radio: { label: "this device has no radio", color: "gray" }, waiting: { label: "waits for the radio", color: "yellow" },
  radio_old: { label: "the radio needs new firmware", color: "orange" }, paused: { label: "paused", color: "orange" }, starting: { label: "starting", color: "yellow" },
  running: { label: "running", color: "teal" }, failed: { label: "failed", color: "red" },
};
const MODE: Record<string, string> = { gateway: "hears sensors", client: "sends this device's values" };
const PAIR_S = 60;

export const valueText = (v: NonNullable<Thing["values"]>[number]): string =>
  `${v.value === null ? DASH : typeof v.value === "boolean" ? (v.value ? "on" : "off") : typeof v.value === "number" ? String(Math.round(v.value * 1000) / 1000) : v.value}${v.unit ? ` ${v.unit}` : ""}`;

/** "0e:5e:a1:00:00:51" → "n:0e5ea1000051"; an id stays; null: neither. */
export function thingIdOf(text: string): string | null {
  const t = text.trim().toLowerCase();
  if (/^[a-z]:[0-9a-f]{12,16}$/.test(t)) return t;
  const mac = t.replace(/[:-]/g, "");
  return /^[0-9a-f]{12}$/.test(mac) ? `n:${mac}` : null;
}
const macOf = (id: string) => id.slice(2).match(/../g)?.join(":") ?? id;

function useThingAction(device: DeviceSummary, done?: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (x: { what: "pair" | "add" | "set" | "send" | "forget"; body: Record<string, unknown> }) => api.post(`/devices/${seg(device.id)}/things/${x.what}`, x.body),
    onSuccess: () => { if (done) notifySuccess(done); },
    onSettled: () => void qc.invalidateQueries({ queryKey: updateKeys.things(device.id) }),
  });
}

function Service({ device, s }: { device: DeviceSummary; s: ThingService }) {
  const { isOperator } = useRole();
  const pair = useThingAction(device);
  const st = STATE[s.state] ?? { label: s.state, color: "gray" };
  const left = s.pairingS ?? 0;
  const counts = [s.heard != null ? `${s.heard} heard` : null, s.lost ? `${s.lost} lost` : null, s.sent ? `${s.sent} sent` : null, s.failed ? `${s.failed} not delivered` : null];
  const title = s.title ?? s.via;
  return (
    <SectionCard title={title} actions={isOperator && s.mode === "gateway" && s.state === "running" && (
      <Button size="compact-xs" variant="default" disabled={!device.online} loading={pair.isPending} onClick={() => pair.mutate({ what: "pair", body: { via: s.via, seconds: left > 0 ? 0 : PAIR_S } })}>
        {left > 0 ? `Stop looking (${left} s)` : "Look for new sensors"}
      </Button>
    )}>
      <Stack gap={4}>
        <Group gap={6}>
          <Badge variant="light" color={st.color} tt="none">{st.label}</Badge>
          {s.mode && MODE[s.mode] && <Text size="sm">{MODE[s.mode]}</Text>}
          {s.channel ? <Text size="sm" c="dimmed">channel {s.channel}</Text> : null}
        </Group>
        {s.why && <Text size="sm" c="red">{s.why}</Text>}
        {s.state === "radio_old" && <Anchor component={Link} to={`/devices/${device.id}`} size="sm">Load it under Software on the Overview →</Anchor>}
        {s.state === "off" && <Anchor component={Link} to={`/devices/${device.id}/config?tab=hardware`} size="sm">Switch it on under Configuration, Hardware →</Anchor>}
        {left > 0 && <Text size="sm">Sensors that send now appear below. Switch the new one on, or press its button.</Text>}
        <Text size="xs" c="dimmed">{[...counts.filter(Boolean), s.mac ? `its address: ${s.mac}` : null].filter(Boolean).join(", ")}</Text>
      </Stack>
    </SectionCard>
  );
}

/** [thing]: the one to add or change; null: a typed address. */
function EditThing({ device, thing, formats, onClose }: { device: DeviceSummary; thing: Thing | null; formats: string[]; onClose: () => void }) {
  const [address, setAddress] = useState(thing?.id ?? "");
  const [name, setName] = useState(thing?.listed ? (thing.name ?? "") : "");
  const [format, setFormat] = useState(thing?.format ?? formats[0] ?? "raw");
  const [fields, setFields] = useState(thing?.fields ?? "");
  const [everyMin, setEveryMin] = useState(thing?.everyMin ?? 0);
  const id = thing?.id ?? thingIdOf(address);
  const qc = useQueryClient();
  const save = useMutation({
    mutationFn: async () => {
      const path = `/devices/${seg(device.id)}/things`;
      const body = { id, name: name.trim(), format, ...(format === "raw" ? { fields: fields.trim() } : {}) };
      if (!thing?.listed) await api.post(`${path}/add`, body);
      if (thing?.listed || everyMin) await api.post(`${path}/set`, thing?.listed ? { ...body, everyMin } : { id, everyMin });
    },
    meta: { silent: true },
    onSuccess: onClose,
    onSettled: () => void qc.invalidateQueries({ queryKey: updateKeys.things(device.id) }),
  });
  return (
    <Modal opened onClose={onClose} title={thing?.listed ? `Change ${thing.name ?? "the sensor"}` : "Add a sensor"}>
      <form onSubmit={(e) => { e.preventDefault(); if (id && name.trim()) save.mutate(); }}>
        <Stack gap="sm">
          {thing ? <Text size="sm">Address: <Mono>{macOf(thing.id)}</Mono></Text> : (
            <TextInput label="Its MAC address" placeholder="0e:5e:a1:00:00:51" value={address} onChange={(e) => setAddress(e.currentTarget.value)} error={address && !id ? "12 hex digits" : undefined} />
          )}
          <TextInput label="Name" value={name} maxLength={32} onChange={(e) => setName(e.currentTarget.value)} data-autofocus />
          <Select label="Format" data={[...new Set([...formats, format])]} value={format} allowDeselect={false} onChange={(v) => v && setFormat(v)}
            description={format === "segap" ? "Encrypted: type its key on the device's own page." : "Not encrypted: anybody near can send in its name, and it can't switch anything."} />
          {format === "raw" && (
            <TextInput label="Fields" placeholder="temp:f32,hum:f32,bat:u16/1000" value={fields} maxLength={160} onChange={(e) => setFields(e.currentTarget.value)}
              description="name:type[/divisor][@offset], in the order of the sensor's struct. Types: u8 i8 u16 i16 u32 i32 f32 bool." />
          )}
          <NumberInput label="Expected at least every (minutes)" description="0: no matter. Else it is shown as silent after twice that time." value={everyMin} min={0} max={65_535} allowDecimal={false}
            onChange={(v) => setEveryMin(typeof v === "number" ? v : 0)} />
          {save.error && <ErrorAlert error={save.error} />}
          <Group justify="flex-end">
            <Button variant="default" onClick={onClose}>Cancel</Button>
            <Button type="submit" loading={save.isPending} disabled={!id || !name.trim() || !device.online}>{thing?.listed ? "Save" : "Add"}</Button>
          </Group>
        </Stack>
      </form>
    </Modal>
  );
}

function Values({ device, t }: { device: DeviceSummary; t: Thing }) {
  const { isOperator } = useRole();
  const send = useThingAction(device);
  if (!t.values) return <Text size="xs" c="dimmed">shown while the device is connected</Text>;
  if (!t.values.length) return <Text size="sm" c="dimmed">{t.why ?? "none yet"}</Text>;
  return (
    <Group gap="md">
      {t.values.map((v) => (typeof v.value === "boolean" && t.send && isOperator ? (
        <Switch key={v.name} size="xs" label={v.name} aria-label={`${t.name ?? t.id}: ${v.name}`} checked={v.value} disabled={!device.online || send.isPending}
          onChange={(e) => send.mutate({ what: "send", body: { id: t.id, name: v.name, value: e.currentTarget.checked } })} />
      ) : <Text key={v.name} size="sm"><Text span c="dimmed" size="xs">{v.name}</Text> {valueText(v)}</Text>))}
    </Group>
  );
}

export function DeviceSensors({ device, telemetry }: { device: DeviceSummary; telemetry: unknown }) {
  const { isOperator, isAdmin } = useRole();
  const live = useDeviceThings(device, isOperator);
  const forget = useThingAction(device, "The sensor was taken out.");
  const [editing, setEditing] = useState<Thing | "new" | null>(null);
  const router = isObj(telemetry) && isObj(telemetry["router"]) ? telemetry["router"] : {};
  const told = thingsSchema.safeParse(router["things"]).data;
  const data: Things | undefined = (device.online ? live.data : undefined) ?? told;
  if (!data) return live.isLoading ? <Loading label="Asking the device…" /> : live.error ? <ErrorAlert error={live.error} onRetry={() => void live.refetch()} /> : <Empty title="No sensors">The device hasn't reported any yet.</Empty>;
  const silent = data.devices.filter((t) => t.silent);
  const formats = data.services.flatMap((s) => s.formats ?? []);
  const actions = (t: Thing) => (
    <Group gap={4} justify="flex-end" wrap="nowrap">
      {isOperator && <Button size="compact-xs" variant="default" disabled={!device.online} aria-label={`${t.listed ? "Change" : "Add"} ${t.name ?? macOf(t.id)}`} onClick={() => setEditing(t)}>{t.listed ? "Change" : "Add"}</Button>}
      {isAdmin && t.listed && (
        <Button size="compact-xs" variant="subtle" color="red" disabled={!device.online} aria-label={`Forget ${t.name ?? macOf(t.id)}`} onClick={() => modals.openConfirmModal({
          title: `Forget ${t.name ?? macOf(t.id)}?`, children: <Text size="sm">Its name, its settings and its key are deleted on {device.name}. To have it back, add it again and type its key on the device's own page.</Text>,
          labels: { confirm: "Forget", cancel: "Cancel" }, confirmProps: { color: "red" }, onConfirm: () => forget.mutate({ what: "forget", body: { id: t.id } }),
        })}>Forget</Button>
      )}
    </Group>
  );
  return (
    <Stack gap="md">
      {silent.length > 0 && <Alert color="orange" variant="light" icon={<IconAlertTriangle size={18} />} title={`Silent: ${silent.map((t) => t.name ?? macOf(t.id)).join(", ")}`}>Nothing was heard for twice as long as expected.</Alert>}
      {data.services.map((s) => <Service key={s.via} device={device} s={s} />)}
      <SectionCard title={`Devices (${data.devices.length}${data.more ? " and more" : ""})`} p="xs" actions={isOperator && formats.length > 0 && (
        <Button size="compact-xs" variant="default" leftSection={<IconPlus size={14} />} disabled={!device.online} onClick={() => setEditing("new")}>Add by address</Button>
      )}>
        <DataTable
          data={data.devices}
          rowKey={(t) => t.id}
          minWidth={760}
          empty={<Empty title="No sensors yet">With the gateway on, press "Look for new sensors" and switch the sensor on.</Empty>}
          columns={[
            {
              key: "name", header: "Name", sort: (t) => t.name ?? t.id, render: (t) => (
                <Stack gap={0}>
                  <Group gap={6}>
                    <Text size="sm" fw={500}>{t.name || "new"}</Text>
                    {t.silent && <Badge size="xs" color="orange" variant="light">silent</Badge>}
                    {t.secure === false && <Badge size="xs" color="gray" variant="light" tt="none">can be forged</Badge>}
                  </Group>
                  <Text size="xs" c="dimmed"><Mono size="xs">{macOf(t.id)}</Mono> {t.format}</Text>
                </Stack>
              ),
            },
            { key: "values", header: "Values", render: (t) => <Values device={device} t={t} /> },
            { key: "last", header: "Heard", sort: (t) => t.lastS, render: (t) => (t.lastS != null ? `${formatDuration(t.lastS)} ago` : DASH) },
            { key: "rssi", header: "Signal", align: "right", sort: (t) => t.rssi, render: (t) => (t.rssi ? `${t.rssi} dBm` : DASH) },
            { key: "battery", header: "Battery", align: "right", render: (t) => (t.battery != null ? `${t.battery} %` : DASH), wide: true },
            { key: "lost", header: "Lost", align: "right", render: (t) => t.lost ?? DASH, wide: true },
            ...(isOperator ? [{ key: "act", header: "", render: actions }] : []),
          ]}
        />
      </SectionCard>
      <Hint>Keys, and whether a device may be switched from here, are set only on the device's own page, under Devices & sensors. Sensors aren't part of the configuration: config sets and copies of the settings don't have them.</Hint>
      {editing && <EditThing device={device} thing={editing === "new" ? null : editing} formats={formats} onClose={() => setEditing(null)} />}
    </Stack>
  );
}
