/*
 * The software of an ESP32 device from 0.4 on: what it and its radio run, what its last look and update came to, whether it updates
 * itself, and the two places new firmware comes from: GitHub's releases (the device loads them itself) and this server, which it
 * takes only while its user allows that on the device's own page. Installing is for admins; viewers see what its reports say.
 */
import { Anchor, Badge, Button, Group, Progress, Stack, Table, Text } from "@mantine/core";
import { modals } from "@mantine/modals";
import { IconRefresh } from "@tabler/icons-react";
import { updateTelemetrySchema, type DeviceSummary, type UpdatesInstallBody, type UpdatesState, type UpdateSource } from "@segap/shared";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { Link } from "react-router";
import { api, seg } from "../../api/client";
import { notifySuccess } from "../../api/errors";
import { updateKeys, updateRuns, useDeviceUpdates } from "../../api/updates";
import { useRole } from "../../auth/roles";
import { ErrorAlert, Hint, InfoAlert, KeyValue, RelativeTime, SectionCard } from "../../components/common";
import { DASH, formatBytes, formatDateTime } from "../../lib/format";
import { isObj } from "../../lib/json";

const FROM: Record<string, string> = { github: "GitHub", server: "this server", file: "a file" };
const from = (source: string | null | undefined) => FROM[source ?? ""] ?? "";
const CHIPS: Record<string, string> = { esp32c5: "ESP32-C5", esp32c6: "ESP32-C6" };
const two = (n: number) => String(n).padStart(2, "0");

/** "By itself from GitHub at 04:00 (this server's time zone), test versions too". */
export function autoText(a: Pick<UpdatesState["auto"], "mode" | "hour" | "test" | "zone">): string {
  if (a.mode !== "github" && a.mode !== "server") return "Only when somebody installs it";
  const zone = a.zone === "server" ? "this server's time zone" : a.zone === "position" ? "by its position" : "UTC";
  return `By itself from ${from(a.mode)} after ${two(a.hour)}:00 (${zone})${a.test ? ", test versions too" : ", no test versions"}`;
}

function lastText(l: NonNullable<UpdatesState["last"]>): string {
  const what = `${l.what === "radio" ? "Radio, build " : ""}${l.from || "?"} → ${l.to || "?"}${l.source ? ` from ${from(l.source)}` : ""}${l.automatic ? ", by itself" : ""}`;
  return l.ok ? what : `${what}: ${l.message || "failed"}`;
}

const NOW: Record<string, string> = { CHECKING: "Looking for updates…", LOADING: "Loading", READY: "Loaded: it restarts now and is away for about a minute" };

function Progressing({ u }: { u: UpdatesState }) {
  const n = u.now;
  const what = n.what === "radio" ? "firmware for the radio" : n.version ? `SegAP ${n.version}` : "the firmware";
  const pct = n.state === "LOADING" && n.size ? Math.min(100, Math.round(((n.done ?? 0) / n.size) * 100)) : null;
  return (
    <Stack gap={4}>
      <Text size="sm">{n.state === "LOADING" ? `Loading ${what} from ${from(n.source)}${pct !== null ? `: ${pct} %` : "…"}` : NOW[n.state]}</Text>
      {pct !== null && <Progress value={pct} animated aria-label="Loading the firmware" />}
    </Stack>
  );
}

export function UpdatesCard({ device, telemetry }: { device: DeviceSummary; telemetry: unknown }) {
  const qc = useQueryClient();
  const { isOperator, isAdmin } = useRole();
  const updates = useDeviceUpdates(device, isOperator);
  const u = updates.data;
  const busy = updateRuns(u);
  const router = isObj(telemetry) && isObj(telemetry["router"]) ? telemetry["router"] : {};
  const told = updateTelemetrySchema.safeParse(router["update"]).data;
  const wasBusy = useRef(false);
  useEffect(() => {
    // the end of an update: the device's version and its reports are new
    if (wasBusy.current && !busy) void qc.invalidateQueries({ queryKey: ["devices"] });
    wasBusy.current = busy;
  }, [busy, qc]);

  const again = () => void qc.invalidateQueries({ queryKey: updateKeys.device(device.id) });
  const check = useMutation({
    mutationFn: (source: UpdateSource) => api.post(`/devices/${seg(device.id)}/updates/check`, { source }),
    onSuccess: () => setTimeout(again, 1500),
  });
  const install = useMutation({
    mutationFn: (b: UpdatesInstallBody) => api.post(`/devices/${seg(device.id)}/updates/install`, b),
    onSuccess: () => notifySuccess(`${device.name} loads the firmware, then it restarts.`),
    onSettled: again,
  });
  const ask = (b: UpdatesInstallBody, name: string, older = false) =>
    modals.openConfirmModal({
      title: `Install ${name} on ${device.name}`,
      children: (
        <Text size="sm">
          {b.what === "radio" ? "Its radio gets new firmware: SegAP restarts, and its own Wi-Fi is away for about a minute."
            : `SegAP loads it, restarts and is away for about a minute. If the new firmware doesn't reach this server, it goes back to ${device.appVersion ?? "the one before"} by itself.`}
          {older && " This version is older than the one it runs: settings that only the newer one knows wait until it is back."}
        </Text>
      ),
      labels: { confirm: "Install", cancel: "Cancel" },
      onConfirm: () => install.mutate(b),
    });
  const can = isAdmin && device.online && !busy && !u?.running.trial;
  const button = (label: string, aria: string, go: () => void) => (
    <Button size="compact-xs" aria-label={aria} disabled={!can} loading={install.isPending} onClick={go}>{label}</Button>
  );
  const look = (source: UpdateSource) => isOperator && (
    <Button size="compact-xs" variant="default" leftSection={<IconRefresh size={14} />} disabled={!device.online || busy} loading={check.isPending && check.variables === source}
      aria-label={`Look for updates: ${from(source)}`} onClick={() => check.mutate(source)}>
      Check now
    </Button>
  );

  const radio = u ? u.radio : told?.radio ? { ...told.radio, running: told.radio.build, version: null } : null;
  const last = u ? u.last : told?.last ? { ...told.last, ok: told.last.ok !== false } : null;
  const allowed = u ? u.server.allowed : told?.serverAllowed === true;
  const running = u?.running.version ?? device.appVersion;
  const s = u?.server;
  return (
    <SectionCard title="Software">
      <Stack gap="md">
        <KeyValue
          items={[
            ["SegAP", (
              <Group key="v" gap={6}>
                <Text size="sm">{running ?? DASH}</Text>
                {u?.running.trial && <Badge size="sm" color="orange" variant="light" tt="none">on trial</Badge>}
                {told?.newer && !busy && <Badge size="sm" variant="light" tt="none">{told.newer} is there</Badge>}
              </Group>
            )],
            radio ? ["Radio", `${CHIPS[radio.chip ?? ""] ?? radio.chip ?? DASH}${radio.version ? `, firmware ${radio.version}` : ""}, ${radio.running ? `build ${radio.running}` : "without SegAP's own functions"}`] : null,
            last ? ["Last update", <Text key="l" size="sm" c={last.ok ? undefined : "red"}>{lastText(last)}{last.at ? <>, <RelativeTime value={last.at} /></> : ""}</Text>] : null,
            ["New versions", (
              <Group key="a" gap={6}>
                <Text size="sm">{u ? autoText(u.auto) : told?.auto ? (told.auto === "off" ? autoText({ mode: "off", hour: 0, test: false }) : `By itself from ${from(told.auto)}`) : DASH}</Text>
                <Anchor component={Link} to={`/devices/${device.id}/config?tab=hardware`} size="sm">{isOperator ? "Change" : "Settings"}</Anchor>
              </Group>
            )],
            u?.auto.nextAt ? ["Next look", formatDateTime(u.auto.nextAt)] : null,
          ]}
        />
        {!device.online && <Hint>The device is offline: it can look for updates once it reconnects.</Hint>}
        {updates.error && <ErrorAlert error={updates.error} onRetry={() => void updates.refetch()} />}
        {(u?.auto.blocked ?? told?.blocked) && <Text size="sm" c="orange">Nothing installs itself now: {u?.auto.blocked ?? told?.blocked}</Text>}
        {radio?.needed && (
          <InfoAlert color={radio.running && !radio.problem ? "blue" : "orange"} title={radio.running ? "There is newer firmware for its radio" : "Its radio needs new firmware"}>
            <Stack gap={6}>
              <Text size="sm">{radio.running ? "Everything goes on working until it is loaded." : "Until then its Wi-Fi works as before, but sensors over ESP-NOW don't."}{radio.problem ? ` Last try: ${radio.problem}` : ""}</Text>
              {u && isAdmin && (
                <Group gap="xs">
                  {button("Load from GitHub", "Load the radio's firmware from GitHub", () => ask({ source: "github", what: "radio" }, "the radio's firmware"))}
                  {s?.radio && allowed && button("Load from this server", "Load the radio's firmware from this server", () => ask({ source: "server", what: "radio" }, "the radio's firmware"))}
                </Group>
              )}
            </Stack>
          </InfoAlert>
        )}
        {u?.now.state === "FAILED" && <Text size="sm" c="red">{u.now.message || "The last try failed."}</Text>}
        {u && busy && <Progressing u={u} />}

        {u && (
          <Stack gap="xs" component="section" aria-label="From GitHub">
            <Group justify="space-between">
              <Text size="sm" fw={600}>From GitHub</Text>
              {look("github")}
            </Group>
            {!u.github.possible && <Hint>This device runs firmware of its own project: from SegAP's releases it takes only the firmware for its radio.</Hint>}
            {u.github.error && <Text size="sm" c="orange">{u.github.error}</Text>}
            {u.github.checkedAt && <Text size="xs" c="dimmed">It looked <RelativeTime value={u.github.checkedAt} />.</Text>}
            {u.github.versions.length > 0 && (
              <Table striped withTableBorder fz="sm">
                <Table.Tbody>
                  {u.github.versions.slice(0, 6).map((v) => (
                    <Table.Tr key={v.version}>
                      <Table.Td>
                        <Group gap={6}>
                          <Text size="sm" fw={600}>{v.version}</Text>
                          {v.test && <Badge size="xs" color="orange" variant="light">test</Badge>}
                          {v.version === running && <Badge size="xs" color="teal" variant="light">installed</Badge>}
                          {v.givenUp && <Badge size="xs" color="red" variant="light" tt="none">came back from it</Badge>}
                        </Group>
                      </Table.Td>
                      <Table.Td>{v.published?.slice(0, 10) ?? DASH}</Table.Td>
                      <Table.Td>{v.url && <Anchor href={v.url} target="_blank" rel="noopener noreferrer" size="sm">What's new</Anchor>}</Table.Td>
                      <Table.Td ta="right">
                        {isAdmin && v.version !== running && button("Install", `Install ${v.version} from GitHub`, () => ask({ source: "github", what: "device", version: v.version }, `SegAP ${v.version}`, !v.newer))}
                      </Table.Td>
                    </Table.Tr>
                  ))}
                </Table.Tbody>
              </Table>
            )}
            <Hint>At present every release for the ESP32 is a test version: by itself nothing comes from GitHub unless test versions are switched on too.</Hint>
          </Stack>
        )}

        {s && (
          <Stack gap="xs" component="section" aria-label="From this server">
            <Group justify="space-between">
              <Text size="sm" fw={600}>From this server</Text>
              {look("server")}
            </Group>
            {s.error && <Text size="sm" c={s.device ? "orange" : "dimmed"}>{s.error}</Text>}
            {s.device && (
              <Group justify="space-between">
                <Group gap={6}>
                  <Text size="sm" fw={600}>SegAP {s.device.version}</Text>
                  {s.device.test && <Badge size="xs" color="orange" variant="light">test</Badge>}
                  {s.device.version === running && <Badge size="xs" color="teal" variant="light">installed</Badge>}
                  <Text size="xs" c="dimmed">{[s.device.size ? formatBytes(s.device.size) : null, s.device.notes].filter(Boolean).join(", ")}</Text>
                </Group>
                {isAdmin && allowed && s.device.version !== running && button("Install", `Install ${s.device.version} from this server`, () => ask({ source: "server", what: "device" }, `SegAP ${s.device!.version}`, !s.device!.newer))}
              </Group>
            )}
            {!s.device && !s.error && <Text size="sm" c="dimmed">This server has no firmware for it. An admin stores it under <Anchor component={Link} to="/firmware?tab=segap" size="sm">Firmware images</Anchor>.</Text>}
            {!allowed && (
              <Hint>
                This device doesn't take firmware from this server, also not by itself: switch on "Firmware from the management server" on its own page, under System, Updates.
                It can't be switched on from here, so that nobody who gets into this server can change the device's firmware.
              </Hint>
            )}
          </Stack>
        )}
      </Stack>
    </SectionCard>
  );
}
