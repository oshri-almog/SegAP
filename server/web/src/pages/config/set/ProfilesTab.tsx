/*
 * A set's hotspot profiles: the Wi-Fi name (with fill-ins {device}, {mac4}, {site} and a preview per member), the
 * channels and bands, the radio, and the phone-only choices (MAC address, own Wi-Fi, engine) as "Device's own" or a
 * forced value. Each device keeps its own radio interface and BSSID. Also the profile in use on every device: none
 * (each device keeps its choice) or one of the set's.
 */
import {
  ActionIcon, Alert, Badge, Button, Drawer, Group, NumberInput, Select, SegmentedControl, Stack, Table, Text, TextInput, Tooltip,
} from "@mantine/core";
import { modals } from "@mantine/modals";
import { IconAlertTriangle, IconPencil, IconPlus, IconTrash } from "@tabler/icons-react";
import { BOARD_WIFI_CHANNELS, SET_ENGINE_MODES, SET_MAC_MODES, SET_WIFI_MODES, fleetProfileSchema, type FleetDefaults } from "@segap/shared";
import { useMemo, useState } from "react";
import { useDevices } from "../../../api/hooks";
import { DataTable } from "../../../components/DataTable";
import { Empty, Hint, Mono } from "../../../components/common";
import { CHANNELS_24GHZ, CHANNELS_5GHZ, TX_POWERS } from "../../../lib/phoneConfig";
import {
  EXAMPLE_FILLINS, type DraftProfile, type FillIns, newProfile, ssidFillInsUsed, ssidPreview, utf8Bytes, withoutProfile,
} from "../../../lib/configSets";
import { SectionLabel, SwitchRow } from "../../devices/config/shared";
import { OWN, type SetTabProps } from "./types";

const ENGINE_LABELS: Record<string, string> = { AUTO: "Automatic", ROOT: "Root only", SHIZUKU: "Shizuku only" };
const WIFI_LABELS: Record<string, string> = { KEEP: "Keep as is", OFF: "Turn Wi-Fi off" };
const MAC_LABELS: Record<string, string> = { RANDOM: "Random", HARDWARE: "Hardware" };

const ownOr = (labels: Record<string, string>, values: readonly string[]) => [
  { value: OWN, label: "Device's own" },
  ...values.map((v) => ({ value: v, label: labels[v] ?? v })),
];

/** The fill-ins of the set's devices (mac4 shown as xxxx: each device fills in its own). */
function previewDevices(view: SetTabProps["view"]): FillIns[] {
  const list = view.members.devices.slice(0, 4).map((d) => ({ device: d.name, mac4: "xxxx", site: d.siteName ?? "" }));
  return list.length ? list : [EXAMPLE_FILLINS];
}

/** Which of the set's defaults override a profile's fields on every device. */
function forcedByDefaults(d: FleetDefaults): string[] {
  const names: Record<string, string> = {
    engineMode: "engine", wifiMode: "own Wi-Fi", macMode: "MAC address", txPower: "transmit power", bandwidth40: "2.4 GHz width", keepWidth24: "2.4 GHz width", bands: "bands",
    width5: "5 GHz width", maxClients: "max devices", strictIsolation: "isolation", hidden: "hidden network",
  };
  return Object.keys(d).filter((k) => k in names && d[k as keyof FleetDefaults] !== undefined).map((k) => names[k]!);
}

function ProfileForm({
  initial,
  isNew,
  others,
  canEdit,
  fillIns,
  boards,
  onSave,
  onCancel,
}: {
  initial: DraftProfile;
  isNew: boolean;
  others: string[];
  canEdit: boolean;
  fillIns: FillIns[];
  /** The set's ESP32 members with HaLow boards: "Workshop P4 (4)". */
  boards: string[];
  onSave: (p: DraftProfile) => void;
  onCancel: () => void;
}) {
  const [p, setP] = useState<DraftProfile>(initial);
  const set = (patch: Partial<DraftProfile>) => setP((x) => ({ ...x, ...patch }));
  const readOnly = !canEdit;
  const preview = useMemo(() => ssidPreview(p.ssid, fillIns), [p.ssid, fillIns]);
  const fill = ssidFillInsUsed(p.ssid);
  const parsed = fleetProfileSchema.safeParse({ ...p, name: p.name.trim() });
  const nameTaken = others.some((o) => o.trim().toLowerCase() === p.name.trim().toLowerCase());
  const problems = [
    ...(parsed.success ? [] : parsed.error.issues.map((i) => `${i.path.join(".") || "profile"}: ${i.message}`)),
    ...(nameTaken ? ["There is already a profile with that name"] : []),
    ...(preview.some((x) => x.tooLong) ? ["The Wi-Fi name is longer than 32 bytes on some devices once filled in"] : []),
    ...(fill.unknown.length ? [`Not a fill-in: ${fill.unknown.join(", ")} (use {device}, {mac4} or {site})`] : []),
  ];
  const bandsValue = p.bands === undefined ? OWN : p.bands.length === 2 ? "both" : p.bands[0]!;
  const insert = (token: string) => set({ ssid: `${p.ssid}${token}` });
  return (
    <Stack gap="sm">
      <TextInput label="Name" value={p.name} onChange={(e) => set({ name: e.currentTarget.value })} readOnly={readOnly} maxLength={30} data-autofocus />
      <TextInput
        label="Wi-Fi name (SSID)"
        description="May contain {device} (the device's name), {mac4} (the last 4 hex digits of its MAC) and {site} (its site's name): each device fills them in."
        value={p.ssid}
        onChange={(e) => set({ ssid: e.currentTarget.value })}
        readOnly={readOnly}
        maxLength={64}
      />
      {canEdit && (
        <Group gap={6}>
          <Text size="xs" c="dimmed">
            Add:
          </Text>
          {["{device}", "{mac4}", "{site}"].map((t) => (
            <Button key={t} size="compact-xs" variant="default" ff="monospace" onClick={() => insert(t)}>
              {t}
            </Button>
          ))}
        </Group>
      )}
      <Table withTableBorder verticalSpacing={4} fz="sm">
        <Table.Thead>
          <Table.Tr>
            <Table.Th>On device</Table.Th>
            <Table.Th>Wi-Fi name</Table.Th>
            <Table.Th ta="right">Bytes</Table.Th>
          </Table.Tr>
        </Table.Thead>
        <Table.Tbody>
          {preview.map((x) => (
            <Table.Tr key={x.device}>
              <Table.Td>{x.device}</Table.Td>
              <Table.Td>
                <Mono>{x.ssid || "(empty)"}</Mono>
              </Table.Td>
              <Table.Td ta="right">
                <Text size="sm" c={x.tooLong ? "red" : "dimmed"}>
                  {x.bytes}/32
                </Text>
              </Table.Td>
            </Table.Tr>
          ))}
        </Table.Tbody>
      </Table>
      {fill.used.includes("{mac4}") && <Hint>{"{mac4}"} shows as xxxx here: each device puts in its own 4 digits.</Hint>}
      <SwitchRow label="Hidden network" description="Don't broadcast the name; devices must type it in." checked={p.hidden} onChange={(v) => set({ hidden: v })} disabled={readOnly} />

      <SectionLabel>Band and channels</SectionLabel>
      <Stack gap={4}>
        <Text size="sm" fw={500}>
          Phones
        </Text>
        <SegmentedControl
          value={p.band5 ? "5" : "2.4"}
          onChange={(v) => set({ band5: v === "5" })}
          data={[
            { value: "2.4", label: "2.4 GHz" },
            { value: "5", label: "5 GHz (Shizuku only)" },
          ]}
          disabled={readOnly}
          w="fit-content"
        />
      </Stack>
      <Group gap="md" align="flex-end" wrap="wrap">
        <Select
          label="Bands (routers)"
          data={[
            { value: OWN, label: "As the phones (the 5 GHz choice)" },
            { value: "2g", label: "2.4 GHz" },
            { value: "5g", label: "5 GHz" },
            { value: "both", label: "Both" },
          ]}
          value={bandsValue}
          onChange={(v) => set({ bands: !v ? undefined : v === "both" ? ["2g", "5g"] : [v as "2g" | "5g"] })}
          allowDeselect={false}
          readOnly={readOnly}
          w={240}
        />
        <Select
          label="Channel width (5 GHz, routers)"
          data={[
            { value: OWN, label: "As the radio is set" },
            { value: "20", label: "20 MHz" },
            { value: "40", label: "40 MHz" },
            { value: "80", label: "80 MHz" },
          ]}
          value={p.width5 === undefined ? OWN : String(p.width5)}
          onChange={(v) => set({ width5: v ? (Number(v) as 20 | 40 | 80) : undefined })}
          allowDeselect={false}
          readOnly={readOnly}
          w={220}
        />
        <Select
          label="Channel (5 GHz)"
          data={[{ value: "0", label: "Auto" }, ...CHANNELS_5GHZ.map((c) => ({ value: String(c), label: String(c) }))]}
          value={String(p.channel5)}
          onChange={(v) => set({ channel5: Number(v ?? 0) })}
          allowDeselect={false}
          readOnly={readOnly}
          w={160}
        />
      </Group>
      <Group gap="md" align="flex-end" wrap="wrap">
        <Select
          label="Channel (2.4 GHz)"
          data={[{ value: "0", label: "Auto" }, ...CHANNELS_24GHZ.map((c) => ({ value: String(c), label: String(c) }))]}
          value={String(p.channel)}
          onChange={(v) => set({ channel: Number(v ?? 0) })}
          allowDeselect={false}
          readOnly={readOnly}
          w={240}
        />
        <Select
          label="Channel width (2.4 GHz)"
          data={[
            { value: "radio", label: "As the radio is set" },
            { value: "20", label: "20 MHz" },
            { value: "40", label: "40 MHz" },
          ]}
          value={p.keepWidth24 ? "radio" : p.bandwidth40 ? "40" : "20"}
          onChange={(v) => set({ bandwidth40: v === "40", keepWidth24: v === "radio" ? true : undefined })}
          allowDeselect={false}
          readOnly={readOnly}
          w={220}
        />
      </Group>
      <Hint>
        Auto: each device picks a quiet channel when its hotspot starts. 1, 6 and 11 don't overlap each other. As the radio is set: a router keeps its radio's width, a phone uses
        its usual 20 MHz. Devices with an older SegAP keep their current channel, and 20 MHz, until they are updated.
      </Hint>

      <SectionLabel>HaLow boards on SegAP devices (ESP32)</SectionLabel>
      <Group gap="md" align="flex-end" wrap="wrap">
        {[0, 1, 2, 3].map((i) => {
          const list = p.boardChannels ?? [];
          return (
            <Select
              key={i}
              label={`Channel of board ${i + 1}`}
              data={[{ value: OWN, label: i < list.length ? "None from here on" : "The device's own" }, ...BOARD_WIFI_CHANNELS.map((c) => ({ value: String(c), label: String(c) }))]}
              value={list[i] === undefined ? OWN : String(list[i])}
              onChange={(v) => {
                // the list has no gaps: the boards are counted in the order of the device's links
                const next = v ? [...list.slice(0, i), Number(v), ...list.slice(i + 1)] : list.slice(0, i);
                set({ boardChannels: next.length ? next : undefined });
              }}
              allowDeselect={false}
              disabled={i > list.length}
              readOnly={readOnly}
              w={170}
            />
          );
        })}
      </Group>
      <Hint>
        The 2.4 GHz channels of the boards that are access points on a SegAP device's USB, in the order of its USB links.{" "}
        {boards.length > 0 ? `Members with such boards: ${boards.join(", ")}.` : "No member of this set has such boards now."}
      </Hint>

      <SectionLabel>Radio</SectionLabel>
      <Group gap="md" align="flex-start" wrap="wrap">
        <Select
          label="Transmit power"
          data={[{ value: "0", label: "Maximum" }, ...TX_POWERS.map((x) => ({ value: String(x), label: `${x} dBm` }))]}
          value={String(p.txPower)}
          onChange={(v) => set({ txPower: Number(v ?? 0) })}
          allowDeselect={false}
          readOnly={readOnly}
          w={160}
        />
        <NumberInput
          label="Max devices"
          min={1}
          max={10}
          value={p.maxClients}
          onChange={(v) => set({ maxClients: typeof v === "number" ? v : Number(v) || 1 })}
          clampBehavior="strict"
          allowDecimal={false}
          readOnly={readOnly}
          w={130}
        />
      </Group>
      <SwitchRow
        label="Strict isolation (recommended)"
        description="On: traffic between devices passes through the firewall, so networks stay separated."
        checked={p.strictIsolation}
        onChange={(v) => set({ strictIsolation: v })}
        disabled={readOnly}
      />

      <SectionLabel>Phones</SectionLabel>
      <Group gap="md" wrap="wrap">
        <Select label="Access point MAC address" data={ownOr(MAC_LABELS, SET_MAC_MODES)} value={p.macMode ?? OWN} onChange={(v) => set({ macMode: (v || undefined) as DraftProfile["macMode"] })} allowDeselect={false} readOnly={readOnly} w={200} />
        <Select label="Phone's own Wi-Fi" data={ownOr(WIFI_LABELS, SET_WIFI_MODES)} value={p.wifiMode ?? OWN} onChange={(v) => set({ wifiMode: (v || undefined) as DraftProfile["wifiMode"] })} allowDeselect={false} readOnly={readOnly} w={200} />
        <Select label="Engine" data={ownOr(ENGINE_LABELS, SET_ENGINE_MODES)} value={p.engineMode ?? OWN} onChange={(v) => set({ engineMode: (v || undefined) as DraftProfile["engineMode"] })} allowDeselect={false} readOnly={readOnly} w={200} />
      </Group>
      <Hint>Each device keeps its own radio interface and access point address (BSSID).</Hint>

      {canEdit && problems.length > 0 && (
        <Alert color="red" variant="light" icon={<IconAlertTriangle size={18} />} title="Please fix">
          {problems.map((x) => (
            <Text key={x} size="sm">
              {x}
            </Text>
          ))}
        </Alert>
      )}
      {canEdit && (
        <Group justify="flex-end" mt="md">
          <Button variant="default" onClick={onCancel}>
            Cancel
          </Button>
          <Button disabled={problems.length > 0} onClick={() => onSave({ ...p, name: p.name.trim() })}>
            {isNew ? "Add profile" : "Apply"}
          </Button>
        </Group>
      )}
      <Hint>Changes go into the draft; Review changes, then Save and apply, sends them to the devices.</Hint>
    </Stack>
  );
}

export function ProfilesTab({ draft, onChange, canEdit, view }: SetTabProps) {
  const [editing, setEditing] = useState<{ profile: DraftProfile; isNew: boolean } | null>(null);
  const fillIns = useMemo(() => previewDevices(view), [view]);
  const devices = useDevices();
  const members = new Set(view.members.devices.map((m) => m.deviceId));
  const boards = (devices.data ?? []).filter((d) => members.has(d.id) && d.board?.carriers && d.rc32Count > 0).map((d) => `${d.name} (${d.rc32Count})`);
  const forced = forcedByDefaults(draft.defaults);
  const scheduled = (id: string) => draft.schedules.filter((s) => s.target.kind === "profile" && s.target.profile === id).length;

  const remove = (p: DraftProfile) =>
    modals.openConfirmModal({
      title: `Delete profile "${p.name}"?`,
      children: (
        <Text size="sm">
          It goes from every device that follows the set at the next save.
          {draft.activeProfile === p.id ? " It is the profile in use on every device: each device goes back to its own choice." : ""}
          {scheduled(p.id!) ? ` Its ${scheduled(p.id!)} schedule(s) go too.` : ""}
        </Text>
      ),
      labels: { confirm: "Delete profile", cancel: "Cancel" },
      confirmProps: { color: "red" },
      onConfirm: () => onChange(withoutProfile(draft, p.id!)),
    });

  return (
    <Stack gap="sm">
      <Group justify="space-between" align="flex-end" wrap="wrap">
        <Select
          label="Profile in use on every device"
          description="None: each device keeps the profile it uses (a schedule may still put one in use for a while)."
          data={[{ value: OWN, label: "None: each device's own choice" }, ...draft.profiles.map((p) => ({ value: p.id!, label: p.name }))]}
          value={draft.activeProfile ?? OWN}
          onChange={(v) => onChange({ ...draft, activeProfile: v || null })}
          allowDeselect={false}
          readOnly={!canEdit}
          w={360}
        />
        {canEdit && (
          <Button size="xs" leftSection={<IconPlus size={14} />} disabled={draft.profiles.length >= 8} onClick={() => setEditing({ profile: newProfile(draft, `Profile ${draft.profiles.length + 1}`), isNew: true })}>
            Add profile
          </Button>
        )}
      </Group>
      {forced.length > 0 && <Hint>The set's Radio & app defaults force these on every profile, its own and the device's: {forced.join(", ")}.</Hint>}
      <DataTable
        data={draft.profiles}
        rowKey={(p) => p.id!}
        minWidth={760}
        onRowClick={(p) => setEditing({ profile: p, isNew: false })}
        empty={<Empty title="No profiles">Add one to give every device the same hotspot settings. Devices keep their own profiles too.</Empty>}
        columns={[
          {
            key: "name",
            header: "Profile",
            sort: (p) => p.name.toLowerCase(),
            render: (p) => (
              <Group gap={6} wrap="nowrap">
                <Text size="sm" fw={500}>
                  {p.name}
                </Text>
                {draft.activeProfile === p.id && (
                  <Badge size="xs" variant="light" tt="none">
                    in use everywhere
                  </Badge>
                )}
              </Group>
            ),
          },
          {
            key: "ssid",
            header: "Wi-Fi name",
            render: (p) => {
              const tooLong = ssidPreview(p.ssid, fillIns).some((x) => x.tooLong);
              return (
                <Group gap={6} wrap="nowrap">
                  <Mono>{p.ssid}</Mono>
                  {tooLong && (
                    <Tooltip label="Longer than 32 bytes on some devices once filled in" withArrow>
                      <IconAlertTriangle size={14} color="var(--mantine-color-red-6)" />
                    </Tooltip>
                  )}
                  {p.hidden && (
                    <Badge size="xs" variant="outline" color="gray" tt="none">
                      hidden
                    </Badge>
                  )}
                </Group>
              );
            },
          },
          {
            key: "radio",
            header: "Radio",
            render: (p) => (
              <Text size="sm">
                {p.band5 ? `5 GHz ch ${p.channel5 || "auto"}` : `2.4 GHz ch ${p.channel || "auto"}`}
                {p.bands ? ` · routers ${p.bands.map((b) => (b === "2g" ? "2.4" : "5")).join(" + ")} GHz` : ""}
                {p.txPower ? ` · ${p.txPower} dBm` : ""}
              </Text>
            ),
          },
          { key: "max", header: "Max devices", align: "right", render: (p) => p.maxClients },
          {
            key: "length",
            header: "Name length",
            wide: true,
            align: "right",
            render: (p) => <Text size="sm" c="dimmed">{utf8Bytes(p.ssid)} bytes</Text>,
          },
          {
            key: "actions",
            header: "",
            align: "right",
            render: (p) => (
              <Group gap={4} justify="flex-end" wrap="nowrap" onClick={(e) => e.stopPropagation()}>
                <Tooltip label={canEdit ? "Edit" : "View"} withArrow>
                  <ActionIcon variant="subtle" onClick={() => setEditing({ profile: p, isNew: false })} aria-label={`Edit ${p.name}`}>
                    <IconPencil size={16} />
                  </ActionIcon>
                </Tooltip>
                {canEdit && (
                  <Tooltip label="Delete" withArrow>
                    <ActionIcon variant="subtle" color="red" onClick={() => remove(p)} aria-label={`Delete ${p.name}`}>
                      <IconTrash size={16} />
                    </ActionIcon>
                  </Tooltip>
                )}
              </Group>
            ),
          },
        ]}
      />
      <Hint>At most 8 profiles. A device keeps its own profiles; a profile of the set with the same name as one of the device's takes its place.</Hint>
      <Drawer
        opened={editing !== null}
        onClose={() => setEditing(null)}
        position="right"
        size="lg"
        title={editing ? (editing.isNew ? "New profile" : `${canEdit ? "Edit " : ""}${editing.profile.name}`) : ""}
      >
        {editing && (
          <ProfileForm
            key={editing.profile.id}
            initial={editing.profile}
            isNew={editing.isNew}
            others={draft.profiles.filter((x) => x.id !== editing.profile.id).map((x) => x.name)}
            canEdit={canEdit}
            fillIns={fillIns}
            boards={boards}
            onCancel={() => setEditing(null)}
            onSave={(p) => {
              onChange({ ...draft, profiles: editing.isNew ? [...draft.profiles, p] : draft.profiles.map((x) => (x.id === p.id ? p : x)) });
              setEditing(null);
            }}
          />
        )}
      </Drawer>
    </Stack>
  );
}
