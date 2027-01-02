/*
 * A router's SegAP software, or an ESP32 device's firmware: the installed version (and a router's edition), the releases it
 * can upgrade to (the device asks GitHub), an upgrade to a newer one (admins), and the upgrade's progress. The device fetches
 * the release's files and checks each against its SHA256SUMS; a router upgrades detached, an ESP32 device restarts onto the
 * new firmware on trial. Its connection drops while it restarts, so the progress is asked every 3 s until the upgrade is over
 * (errors in between are expected). ESP32 devices also show who installs new releases by itself (`esp32.update.auto`, set in
 * Configuration → Hardware → Updates) and this server's last automatic try.
 */
import { Badge, Button, Code, Group, Stack, Table, Text } from "@mantine/core";
import { modals } from "@mantine/modals";
import { IconRefresh } from "@tabler/icons-react";
import { newerVersion, windowText, type AutoUpgradeOutcome, type DeviceSummary, type SoftwareAuto } from "@segap/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { api, seg } from "../../api/client";
import { notifyError, notifySuccess } from "../../api/errors";
import { useRole } from "../../auth/roles";
import { Hint, KeyValue, RelativeTime, SectionCard } from "../../components/common";
import { DASH, formatDateTime } from "../../lib/format";

interface Fetch { phase?: string; version?: string; done?: number; files?: unknown[]; message?: string }
interface Result { ok?: boolean; from?: string; to?: string; message?: string; rolledBack?: boolean }
interface UpgradeStatus { running?: boolean; current?: string; edition?: string; fetch?: Fetch; result?: Result; log?: string[] }
interface Release { version: string; name?: string; prerelease?: boolean; published?: string; url?: string }
interface Software {
  supported: boolean;
  version: string | null;
  status?: UpgradeStatus;
  releases?: { current?: string; edition?: string; releases?: Release[]; newer?: string } | null;
  releasesError?: string | null;
  /** ESP32 devices. */
  auto?: SoftwareAuto;
}

const EDITION: Record<string, string> = { full: "full", launcher: "full, from storage", lite: "lite" };

export { newerVersion };

/** "from this server (02:00-05:00 UTC, pre-releases too)". */
export function autoText(a: SoftwareAuto): string {
  if (a.source === "off") return "off";
  const when = a.window ? `${windowText(a.window)} ${a.timeZone}` : "any time";
  const pre = a.pre ? ", pre-releases too" : "";
  return a.source === "github" ? `from GitHub by the device (every ${a.checkH} h, ${when}${pre})` : `from this server (${when}${pre})`;
}

const OUTCOME: Record<AutoUpgradeOutcome, string> = {
  started: "under way", ok: "runs", "rolled-back": "went back", failed: "failed", refused: "refused", unknown: "ended without saying how",
};

/** The server's last automatic try: "2027-01-02 03:00: 0.3.0-1 → 0.3.1-1 went back: …". */
export function lastTryText(t: NonNullable<SoftwareAuto["lastTry"]>): string {
  return `${formatDateTime(t.at)}: ${t.from ?? "?"} → ${t.version} ${OUTCOME[t.outcome]}${t.message ? `: ${t.message}` : ""}`;
}

export function RouterSoftwareCard({ device }: { device: DeviceSummary }) {
  const qc = useQueryClient();
  const { isAdmin } = useRole();
  const esp = !!device.board;
  const noun = esp ? "device" : "router";
  const key = ["devices", "software", device.id] as const;
  const sw = useQuery({
    queryKey: key,
    queryFn: () => api.get<Software>(`/devices/${seg(device.id)}/software`),
    enabled: device.online,
    staleTime: 5 * 60_000,
  });
  const running = sw.data?.status?.running === true;
  const progress = useQuery({
    queryKey: [...key, "status"],
    queryFn: () => api.get<UpgradeStatus>(`/devices/${seg(device.id)}/software/status`),
    enabled: running,
    refetchInterval: (q) => (q.state.data && q.state.data.running === false ? false : 3000),
    retry: false,
  });
  const st: UpgradeStatus | undefined = running ? (progress.data ?? sw.data?.status) : sw.data?.status;
  const over = running && progress.data?.running === false;
  useEffect(() => {
    if (!over) return;
    // over: the device's version, its releases and its telemetry are new
    void qc.invalidateQueries({ queryKey: ["devices"] });
  }, [over, qc]);
  const upgrade = useMutation({
    mutationFn: (version: string) => api.post(`/devices/${seg(device.id)}/software/upgrade`, { version }),
    onSuccess: (_r, version) => {
      notifySuccess(esp ? `${device.name} is upgrading to ${version}: it fetches the release, then restarts with it.` : `${device.name} is upgrading to ${version}: it fetches the release, then restarts SegAP.`);
      qc.setQueryData<Software>(key, (old) => (old ? { ...old, status: { ...(old.status ?? {}), running: true } } : old));
    },
    onError: (e) => notifyError(e, "The upgrade did not start"),
  });
  const ask = (to: string) =>
    modals.openConfirmModal({
      title: esp ? `Upgrade the firmware of ${device.name}` : `Upgrade SegAP on ${device.name}`,
      children: (
        <Text size="sm">
          {esp
            ? `Upgrade from ${st?.current ?? sw.data?.version ?? "?"} to ${to}? The device downloads the release from GitHub, checks it against the release's SHA256SUMS and restarts with it, on trial: this server loses it for about a minute. If the new firmware doesn't prove itself, the device goes back to the one before by itself. Its settings stay.`
            : `Upgrade from ${st?.current ?? sw.data?.version ?? "?"} to ${to}? The router fetches the release, checks every file against its SHA256SUMS and replaces SegAP: it restarts, and this server loses the router for about a minute. If the new version doesn't install or start, the old one is put back. The router's settings stay.`}
        </Text>
      ),
      labels: { confirm: `Upgrade to ${to}`, cancel: "Cancel" },
      onConfirm: () => upgrade.mutate(to),
    });

  const data = sw.data;
  const current = st?.current ?? data?.version ?? device.appVersion ?? null;
  const rel = data?.releases?.releases ?? [];
  const f = st?.fetch, res = st?.result;
  const auto = data?.auto;
  const byServer = auto?.source === "server";
  return (
    <SectionCard
      title={esp ? "Firmware" : "SegAP software"}
      actions={
        data?.supported && !running && (
          <Button size="xs" variant="default" leftSection={<IconRefresh size={14} />} loading={sw.isFetching} onClick={() => void sw.refetch()}>
            Check for updates
          </Button>
        )
      }
    >
      <Stack gap="sm">
        <KeyValue
          labelWidth={150}
          items={[
            ["Installed", current ?? DASH],
            esp ? null : ["Edition", st?.edition ? (EDITION[st.edition] ?? st.edition) : DASH],
            auto ? ["Automatic updates", autoText(auto)] : null,
            auto && byServer
              ? ["Last automatic try", auto.lastTry
                ? <Text key="t" size="sm" c={auto.lastTry.outcome === "ok" || auto.lastTry.outcome === "started" ? undefined : "red"}>{lastTryText(auto.lastTry)}</Text>
                : "none yet"]
              : null,
            auto && byServer && auto.checkedAt
              ? ["Last look", <Text key="c" size="sm"><RelativeTime value={auto.checkedAt} />{auto.note ? `: ${auto.note}` : ""}</Text>]
              : null,
            // the last automatic try says it already
            res?.to && !running && !(byServer && auto?.lastTry?.version === res.to) ? ["Last upgrade", <Text key="r" size="sm" c={res.ok ? undefined : "red"}>{res.message ?? (res.ok ? "done" : "failed")}</Text>] : null,
            !res?.to && f?.phase === "failed" && !running ? ["Last upgrade", <Text key="f" size="sm" c="red">to {f.version}: {f.message}</Text>] : null,
          ]}
        />
        {auto && auto.rolledBack.length > 0 && (
          <Hint>Went back here after an automatic upgrade, so this server doesn't install it by itself again: {auto.rolledBack.join(", ")}. It can still be installed by hand.</Hint>
        )}
        {!device.online && <Hint>The {noun} is offline: its software can be checked once it reconnects.</Hint>}
        {sw.error && <Text size="sm" c="red">{sw.error instanceof Error ? sw.error.message : String(sw.error)}</Text>}
        {data && !data.supported && (
          <Hint>{esp ? "This device's firmware can't fetch releases: send it an image under Diagnostics, with \"Remote access for tests\" on at its own setup page." : "This router's SegAP can't upgrade itself from a release yet: install SegAP 0.6.0 or newer on it once with the installer."}</Hint>
        )}
        {running && (
          <Stack gap={4}>
            <Text size="sm">
              {f?.phase === "fetching"
                ? `Fetching the release ${f.version}: ${f.done ?? 0} of ${(f.files ?? []).length} files…`
                : esp ? "Installing… the device restarts and reconnects within about a minute; the new firmware is on trial until it has proven itself." : "Installing… SegAP restarts; the router reconnects within about a minute."}
            </Text>
            {(st?.log ?? []).length > 0 && <Code block style={{ maxHeight: 160, overflow: "auto", fontSize: 11 }}>{(st?.log ?? []).slice(-8).join("\n")}</Code>}
          </Stack>
        )}
        {data?.releasesError && <Text size="sm" c="orange">The {noun} couldn't list the releases: {data.releasesError}</Text>}
        {data?.supported && st?.edition === "lite" && <Hint>The lite edition is upgraded with the installer (sh install.sh).</Hint>}
        {data?.supported && st?.edition !== "lite" && rel.length > 0 && !running && (
          <Table striped withTableBorder fz="sm">
            <Table.Thead>
              <Table.Tr><Table.Th>Version</Table.Th><Table.Th>Published</Table.Th><Table.Th /></Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {rel.slice(0, 6).map((r) => (
                <Table.Tr key={r.version}>
                  <Table.Td>
                    <Group gap={6}>
                      <Text size="sm" fw={600}>{r.version}</Text>
                      {r.prerelease && <Badge size="xs" color="orange" variant="light">pre-release</Badge>}
                      {r.version === current && <Badge size="xs" color="teal" variant="light">installed</Badge>}
                      {auto?.rolledBack.includes(r.version) && <Badge size="xs" color="red" variant="light">went back</Badge>}
                    </Group>
                  </Table.Td>
                  <Table.Td>{r.published ? r.published.slice(0, 10) : DASH}</Table.Td>
                  <Table.Td>
                    {isAdmin && current && newerVersion(r.version, current) && (
                      <Button size="compact-xs" onClick={() => ask(r.version)} loading={upgrade.isPending}>{esp ? "Install" : "Upgrade to"} {r.version}</Button>
                    )}
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        )}
        {data?.supported && rel.length === 0 && !data.releasesError && !running && <Text size="sm" c="dimmed">No releases published yet.</Text>}
      </Stack>
    </SectionCard>
  );
}
