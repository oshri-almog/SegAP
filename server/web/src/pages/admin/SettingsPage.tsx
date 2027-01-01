import { Button, Group, NumberInput, Paper, SimpleGrid, Stack, Text } from "@mantine/core";
import { IconDeviceFloppy } from "@tabler/icons-react";
import { type Settings, settingsSchema } from "@segap/shared";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { api } from "../../api/client";
import { notifySuccess } from "../../api/errors";
import { qk, useSettings } from "../../api/hooks";
import { Hint, PageHeader, QueryView, SectionCard } from "../../components/common";
import { jsonEqual } from "../../lib/json";
import { AddressPlanPanel } from "../addressing/AddressPlanPanel";
import { SwitchRow } from "../devices/config/shared";

function num(v: string | number): number {
  return typeof v === "number" ? v : Number(v);
}

function SettingsForm({ initial }: { initial: Settings }) {
  const qc = useQueryClient();
  const [s, setS] = useState<Settings>(initial);
  useEffect(() => setS(initial), [initial]);
  const parsed = settingsSchema.safeParse(s);
  const issue = (path: string) => (parsed.success ? undefined : parsed.error.issues.find((i) => i.path.join(".") === path)?.message);
  const dirty = !jsonEqual(s, initial);
  const save = useMutation({
    mutationFn: () => api.put<Settings>("/settings", s),
    onSuccess: (r) => {
      qc.setQueryData(qk.settings, r);
      notifySuccess("Settings saved. Devices get the new telemetry intervals when they next connect or at once if connected.");
    },
  });
  const ret = (k: keyof Settings["retention"], v: string | number) => setS({ ...s, retention: { ...s.retention, [k]: num(v) } });
  const tel = (k: "intervalS" | "watchIntervalS", v: string | number) => setS({ ...s, telemetry: { ...s.telemetry, [k]: num(v) } });

  return (
    <Stack gap="md">
      <SimpleGrid cols={{ base: 1, md: 2 }} spacing="md">
        <SectionCard title="Telemetry">
          <Stack gap="sm">
            <NumberInput label="Interval (seconds)" description="How often phones and routers report (10-3600)" value={s.telemetry.intervalS} onChange={(v) => tel("intervalS", v)} min={10} max={3600} allowDecimal={false} error={issue("telemetry.intervalS")} />
            <NumberInput
              label="Watch interval (seconds)"
              description="While someone has a device's or unit's page open (2-60)"
              value={s.telemetry.watchIntervalS}
              onChange={(v) => tel("watchIntervalS", v)}
              min={2}
              max={60}
              allowDecimal={false}
              error={issue("telemetry.watchIntervalS")}
            />
            <SwitchRow
              label="Phone location"
              description="Ask phones for their position (each phone also needs the user's permission in the app). Used for signal-by-location analysis. Routers always report the fixed position set in their configuration."
              checked={s.telemetry.location}
              onChange={(v) => setS({ ...s, telemetry: { ...s.telemetry, location: v } })}
            />
          </Stack>
        </SectionCard>
        <SectionCard title="HaLow boards">
          <SwitchRow
            label="Give devices the logins of boards"
            description="A device with a HaLow board on its USB can get the login this server keeps: after your click, or by itself when you marked the device on its page. Off: nobody gets one, and it has to be typed on the device."
            checked={s.boards?.giveLogins !== false}
            onChange={(v) => setS({ ...s, boards: { giveLogins: v } })}
          />
        </SectionCard>
        <SectionCard title="Retention">
          <Stack gap="sm">
            <NumberInput label="Raw samples (days)" value={s.retention.rawDays} onChange={(v) => ret("rawDays", v)} min={1} max={3650} allowDecimal={false} error={issue("retention.rawDays")} />
            <NumberInput label="5-minute aggregates (days)" value={s.retention.fiveMinDays} onChange={(v) => ret("fiveMinDays", v)} min={1} max={3650} allowDecimal={false} error={issue("retention.fiveMinDays")} />
            <NumberInput label="1-hour aggregates (days)" value={s.retention.hourDays} onChange={(v) => ret("hourDays", v)} min={1} max={36500} allowDecimal={false} error={issue("retention.hourDays")} />
            <Hint>Older samples are deleted. Raw samples are compressed after two days. Longer periods use more disk.</Hint>
          </Stack>
        </SectionCard>
      </SimpleGrid>
      <Paper withBorder radius="md" p="sm">
        <Group justify="space-between">
          <Text size="sm" c={dirty ? undefined : "dimmed"}>
            {dirty ? "Unsaved changes" : "No changes"}
          </Text>
          <Group gap="xs">
            <Button variant="default" disabled={!dirty} onClick={() => setS(initial)}>
              Discard
            </Button>
            <Button leftSection={<IconDeviceFloppy size={16} />} disabled={!dirty || !parsed.success} loading={save.isPending} onClick={() => save.mutate()}>
              Save settings
            </Button>
          </Group>
        </Group>
      </Paper>
    </Stack>
  );
}

export function SettingsPage() {
  const settings = useSettings();
  return (
    <>
      <PageHeader title="Settings" subtitle="Server-wide telemetry, logins of boards, data retention and the address plan" />
      <Stack gap="xl">
        <QueryView query={settings}>{(s) => <SettingsForm initial={s} />}</QueryView>
        <AddressPlanPanel />
      </Stack>
    </>
  );
}
