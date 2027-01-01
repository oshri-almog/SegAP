/*
 * A router's SegAP software: the installed version and edition, the releases it can upgrade to (the router asks
 * GitHub), an upgrade to a newer one (admins), and the upgrade's progress. segapd fetches the release's files,
 * checks each against its SHA256SUMS and upgrades detached; the router's connection drops while SegAP restarts, so
 * the progress is asked every 3 s until the upgrade is over (errors in between are expected).
 */
import { Badge, Button, Code, Group, Stack, Table, Text } from "@mantine/core";
import { modals } from "@mantine/modals";
import { IconRefresh } from "@tabler/icons-react";
import type { DeviceSummary } from "@segap/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { api, seg } from "../../api/client";
import { notifyError, notifySuccess } from "../../api/errors";
import { useRole } from "../../auth/roles";
import { Hint, KeyValue, SectionCard } from "../../components/common";
import { DASH } from "../../lib/format";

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
}

const EDITION: Record<string, string> = { full: "full", launcher: "full, from storage", lite: "lite" };

/** a newer than b: numbers compared part by part (0.6.0-1 > 0.5.0-12). */
export function newerVersion(a: string, b: string): boolean {
  const pa = a.split(/[.-]/).map(Number), pb = b.split(/[.-]/).map(Number);
  for (let i = 0; i < Math.min(pa.length, pb.length); i++) if (pa[i] !== pb[i]) return (pa[i] ?? 0) > (pb[i] ?? 0);
  return pa.length > pb.length;
}

export function RouterSoftwareCard({ device }: { device: DeviceSummary }) {
  const qc = useQueryClient();
  const { isAdmin } = useRole();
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
      notifySuccess(`${device.name} is upgrading to ${version}: it fetches the release, then restarts SegAP.`);
      qc.setQueryData<Software>(key, (old) => (old ? { ...old, status: { ...(old.status ?? {}), running: true } } : old));
    },
    onError: (e) => notifyError(e, "The upgrade did not start"),
  });
  const ask = (to: string) =>
    modals.openConfirmModal({
      title: `Upgrade SegAP on ${device.name}`,
      children: (
        <Text size="sm">
          Upgrade from {st?.current ?? sw.data?.version ?? "?"} to {to}? The router fetches the release, checks every file against its
          SHA256SUMS and replaces SegAP: it restarts, and this server loses the router for about a minute. If the new version doesn't
          install or start, the old one is put back. The router's settings stay.
        </Text>
      ),
      labels: { confirm: `Upgrade to ${to}`, cancel: "Cancel" },
      onConfirm: () => upgrade.mutate(to),
    });

  const data = sw.data;
  const current = st?.current ?? data?.version ?? device.appVersion ?? null;
  const rel = data?.releases?.releases ?? [];
  const f = st?.fetch, res = st?.result;
  return (
    <SectionCard
      title="SegAP software"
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
          items={[
            ["Installed", current ?? DASH],
            ["Edition", st?.edition ? (EDITION[st.edition] ?? st.edition) : DASH],
            res?.to && !running ? ["Last upgrade", <Text key="r" size="sm" c={res.ok ? undefined : "red"}>{res.message ?? (res.ok ? "done" : "failed")}</Text>] : null,
            !res?.to && f?.phase === "failed" && !running ? ["Last upgrade", <Text key="f" size="sm" c="red">to {f.version}: {f.message}</Text>] : null,
          ]}
        />
        {!device.online && <Hint>The router is offline: its software can be checked once it reconnects.</Hint>}
        {sw.error && <Text size="sm" c="red">{sw.error instanceof Error ? sw.error.message : String(sw.error)}</Text>}
        {data && !data.supported && (
          <Hint>{device.board ? "SegAP can't fetch releases on this device: send it an image under Diagnostics, with \"Remote access for tests\" on at its own setup page." : "This router's SegAP can't upgrade itself from a release yet: install SegAP 0.6.0 or newer on it once with the installer."}</Hint>
        )}
        {running && (
          <Stack gap={4}>
            <Text size="sm">
              {f?.phase === "fetching"
                ? `Fetching the release ${f.version}: ${f.done ?? 0} of ${(f.files ?? []).length} files…`
                : "Installing… SegAP restarts; the router reconnects within about a minute."}
            </Text>
            {(st?.log ?? []).length > 0 && <Code block style={{ maxHeight: 160, overflow: "auto", fontSize: 11 }}>{(st?.log ?? []).slice(-8).join("\n")}</Code>}
          </Stack>
        )}
        {data?.releasesError && <Text size="sm" c="orange">The router couldn't list the releases: {data.releasesError}</Text>}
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
                    </Group>
                  </Table.Td>
                  <Table.Td>{r.published ? r.published.slice(0, 10) : DASH}</Table.Td>
                  <Table.Td>
                    {isAdmin && current && newerVersion(r.version, current) && (
                      <Button size="compact-xs" onClick={() => ask(r.version)} loading={upgrade.isPending}>Upgrade to {r.version}</Button>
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
