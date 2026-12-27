/*
 * A set's schedules (CONFIG-SETS.md section 3): the hotspot, one network or a profile on by weekday and time, in a
 * time zone (the browser's by default); an end before the start runs past midnight. The server checks every minute:
 * each saved schedule's window now (open or closed, the next change) comes from GET /config-sets/:id/schedules.
 */
import { ActionIcon, Alert, Badge, Button, Chip, Group, Modal, SegmentedControl, Select, Stack, Switch, Text, TextInput, Tooltip } from "@mantine/core";
import { IconAlertTriangle, IconMoon, IconPencil, IconPlus, IconTrash } from "@tabler/icons-react";
import { scheduleSchema, type ScheduleState } from "@segap/shared";
import { useMemo, useState } from "react";
import { useScheduleStates } from "../../../api/configSets";
import { DataTable } from "../../../components/DataTable";
import { Empty, Hint, useNow } from "../../../components/common";
import {
  DAY_SHORT, WEEK_ORDER, type DraftSchedule, browserTimeZone, daysText, newSchedule, pastMidnight, scheduleStateText, scheduleTargetText, timeZones,
} from "../../../lib/configSets";
import type { SetTabProps } from "./types";

const TARGET_HELP: Record<DraftSchedule["target"]["kind"], string> = {
  hotspot: "Starts the hotspot when the window opens and stops it when it closes, only at those moments: someone may still start or stop it in between.",
  network: "The network is on inside the window and off outside it. A device that comes back gets the current state.",
  profile: "The profile is in use inside the window; afterwards the set's profile in use (or the one used before).",
};

function ScheduleModal({ draft, initial, isNew, onClose, onSave }: { draft: SetTabProps["draft"]; initial: DraftSchedule; isNew: boolean; onClose: () => void; onSave: (s: DraftSchedule) => void }) {
  const [s, setS] = useState<DraftSchedule>(initial);
  const zones = useMemo(() => timeZones(), []);
  const set = (patch: Partial<DraftSchedule>) => setS((x) => ({ ...x, ...patch }));
  const parsed = scheduleSchema.safeParse({ ...s, name: s.name.trim() });
  const taken = draft.schedules.some((x) => x.id !== s.id && x.name.trim().toLowerCase() === s.name.trim().toLowerCase());
  const problems = [
    ...(parsed.success ? [] : parsed.error.issues.map((i) => `${i.path.join(".") || "schedule"}: ${i.message}`)),
    ...(taken ? ["There is already a schedule with that name"] : []),
    ...(s.start === s.end ? ["Start and end are the same time"] : []),
  ];
  const kind = s.target.kind;
  return (
    <Modal opened onClose={onClose} title={isNew ? "New schedule" : `Edit ${initial.name}`} size="lg">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (!problems.length) onSave({ ...s, name: s.name.trim() });
        }}
      >
        <Stack gap="sm">
          <TextInput label="Name" placeholder="Guests in the daytime" value={s.name} onChange={(e) => set({ name: e.currentTarget.value })} maxLength={60} data-autofocus />
          <Stack gap={4}>
            <Text size="sm" fw={500}>
              What it switches
            </Text>
            <SegmentedControl
              value={kind}
              onChange={(v) =>
                set({
                  target:
                    v === "network"
                      ? { kind: "network", network: draft.networks[0]?.id ?? "" }
                      : v === "profile"
                        ? { kind: "profile", profile: draft.profiles[0]?.id ?? "" }
                        : { kind: "hotspot" },
                })
              }
              data={[
                { value: "hotspot", label: "The hotspot" },
                { value: "network", label: "A network", disabled: draft.networks.length === 0 },
                { value: "profile", label: "A profile", disabled: draft.profiles.length === 0 },
              ]}
              w="fit-content"
            />
            <Text size="xs" c="dimmed">
              {TARGET_HELP[kind]}
            </Text>
          </Stack>
          {s.target.kind === "network" && (
            <Select label="Network" data={draft.networks.map((n) => ({ value: n.id!, label: n.name }))} value={s.target.network} onChange={(v) => set({ target: { kind: "network", network: v ?? "" } })} allowDeselect={false} />
          )}
          {s.target.kind === "profile" && (
            <Select label="Profile" data={draft.profiles.map((p) => ({ value: p.id!, label: p.name }))} value={s.target.profile} onChange={(v) => set({ target: { kind: "profile", profile: v ?? "" } })} allowDeselect={false} />
          )}
          <Stack gap={4}>
            <Text size="sm" fw={500}>
              Days the window opens
            </Text>
            <Chip.Group multiple value={s.days.map(String)} onChange={(v) => set({ days: v.map(Number).sort((a, b) => a - b) })}>
              <Group gap={4}>
                {WEEK_ORDER.map((d) => (
                  <Chip key={d} value={String(d)} size="sm">
                    {DAY_SHORT[d]}
                  </Chip>
                ))}
              </Group>
            </Chip.Group>
          </Stack>
          <Group gap="md" align="flex-end">
            <TextInput label="Start" type="time" value={s.start} onChange={(e) => set({ start: e.currentTarget.value })} w={140} />
            <TextInput label="End" type="time" value={s.end} onChange={(e) => set({ end: e.currentTarget.value })} w={140} />
            <Select label="Time zone" data={zones} value={s.timezone} onChange={(v) => set({ timezone: v ?? browserTimeZone() })} searchable allowDeselect={false} w={240} />
          </Group>
          {pastMidnight(s.start, s.end) && (
            <Group gap={6}>
              <IconMoon size={14} />
              <Text size="xs" c="dimmed">
                The end is before the start: the window runs past midnight and closes at {s.end} the next day.
              </Text>
            </Group>
          )}
          <Switch label="Enabled" checked={s.enabled} onChange={(e) => set({ enabled: e.currentTarget.checked })} />
          {problems.length > 0 && (
            <Alert color="red" variant="light" icon={<IconAlertTriangle size={18} />}>
              {problems.map((p) => (
                <Text key={p} size="sm">
                  {p}
                </Text>
              ))}
            </Alert>
          )}
          <Group justify="flex-end">
            <Button variant="default" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={problems.length > 0}>
              {isNew ? "Add schedule" : "Apply"}
            </Button>
          </Group>
        </Stack>
      </form>
    </Modal>
  );
}

function StateCell({ state, saved }: { state: ScheduleState | undefined; saved: boolean }) {
  const now = useNow();
  if (!saved) return <Text size="xs" c="dimmed">not saved yet</Text>;
  if (!state) return <Text size="xs" c="dimmed">—</Text>;
  const t = scheduleStateText(state, now);
  return (
    <Stack gap={0}>
      <Badge size="sm" variant="light" color={t.color} tt="none">
        {t.text}
      </Badge>
      {(state.reached > 0 || state.waiting > 0) && (
        <Text size="xs" c="dimmed">
          last change reached {state.reached}
          {state.waiting ? `, ${state.waiting} waiting (offline)` : ""}
        </Text>
      )}
    </Stack>
  );
}

export function SchedulesTab({ draft, onChange, canEdit, view }: SetTabProps) {
  const states = useScheduleStates(view.id);
  const [editing, setEditing] = useState<{ schedule: DraftSchedule; isNew: boolean } | null>(null);
  const byId = new Map((states.data ?? []).map((s) => [s.scheduleId, s]));
  const savedIds = new Set(view.doc.schedules.map((s) => s.id));
  return (
    <Stack gap="sm">
      <Group justify="space-between">
        <Text size="sm" c="dimmed">
          The server switches the hotspot, a network or a profile on every device of the set by weekday and time. A device that was offline gets the change when
          it comes back.
        </Text>
        {canEdit && (
          <Button size="xs" leftSection={<IconPlus size={14} />} disabled={draft.schedules.length >= 32} onClick={() => setEditing({ schedule: newSchedule(draft, browserTimeZone()), isNew: true })}>
            Add schedule
          </Button>
        )}
      </Group>
      <DataTable
        data={draft.schedules}
        rowKey={(s) => s.id!}
        minWidth={860}
        onRowClick={canEdit ? (s) => setEditing({ schedule: s, isNew: false }) : undefined}
        empty={<Empty title="No schedules">For example: the guest network on in the daytime only, or the hotspot on during opening hours.</Empty>}
        columns={[
          {
            key: "on",
            header: "On",
            render: (s) => (
              <Switch
                size="sm"
                checked={s.enabled}
                disabled={!canEdit}
                onClick={(e) => e.stopPropagation()}
                onChange={(e) => onChange({ ...draft, schedules: draft.schedules.map((x) => (x.id === s.id ? { ...x, enabled: e.currentTarget.checked } : x)) })}
                aria-label={`Switch ${s.name}`}
              />
            ),
          },
          { key: "name", header: "Schedule", sort: (s) => s.name.toLowerCase(), render: (s) => <Text size="sm" fw={500}>{s.name}</Text> },
          { key: "what", header: "What", render: (s) => <Text size="sm">{scheduleTargetText(s, draft)}</Text> },
          {
            key: "when",
            header: "When",
            render: (s) => (
              <Group gap={4} wrap="nowrap">
                <Text size="sm">
                  {daysText(s.days)} {s.start}–{s.end}
                </Text>
                {pastMidnight(s.start, s.end) && (
                  <Tooltip label="Runs past midnight: closes the next day" withArrow>
                    <IconMoon size={14} />
                  </Tooltip>
                )}
              </Group>
            ),
          },
          { key: "tz", header: "Time zone", wide: true, render: (s) => <Text size="sm" c="dimmed">{s.timezone}</Text> },
          { key: "state", header: "Now", render: (s) => <StateCell state={byId.get(s.id!)} saved={savedIds.has(s.id!)} /> },
          {
            key: "actions",
            header: "",
            align: "right",
            render: (s) =>
              canEdit && (
                <Group gap={4} justify="flex-end" wrap="nowrap" onClick={(e) => e.stopPropagation()}>
                  <ActionIcon variant="subtle" onClick={() => setEditing({ schedule: s, isNew: false })} aria-label={`Edit ${s.name}`}>
                    <IconPencil size={16} />
                  </ActionIcon>
                  <ActionIcon variant="subtle" color="red" onClick={() => onChange({ ...draft, schedules: draft.schedules.filter((x) => x.id !== s.id) })} aria-label={`Delete ${s.name}`}>
                    <IconTrash size={16} />
                  </ActionIcon>
                </Group>
              ),
          },
        ]}
      />
      {states.isError && <Hint>The schedules' state now didn't load.</Hint>}
      {editing && (
        <ScheduleModal
          draft={draft}
          initial={editing.schedule}
          isNew={editing.isNew}
          onClose={() => setEditing(null)}
          onSave={(s) => {
            onChange({ ...draft, schedules: editing.isNew ? [...draft.schedules, s] : draft.schedules.map((x) => (x.id === s.id ? s : x)) });
            setEditing(null);
          }}
        />
      )}
    </Stack>
  );
}
