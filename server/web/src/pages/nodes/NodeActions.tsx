/*
 * Actions on a unit (POST /nodes/:id/action): reboot, ping from the unit, HaLow scan, system log, firmware check
 * and install. Answers are the board's own JSON (HaLowRouter /api/...), shown as the firmware's web UI does.
 * Every action goes only through a phone approved for the unit (else 403 node_unapproved, shown as the server words it).
 */
import { Badge, Button, Group, NumberInput, SimpleGrid, Stack, Text, TextInput } from "@mantine/core";
import { modals } from "@mantine/modals";
import { IconCloudDownload, IconDownload, IconFileText, IconPower, IconRadar, IconWifi } from "@tabler/icons-react";
import type { NodeSummary } from "@segap/shared";
import { useMutation } from "@tanstack/react-query";
import { api, seg } from "../../api/client";
import { notifySuccess } from "../../api/errors";
import { useRole } from "../../auth/roles";
import { DataTable } from "../../components/DataTable";
import { CopyIcon, ErrorAlert, InfoAlert, JsonBlock, KeyValue, SectionCard, TextBlock, downloadText } from "../../components/common";
import { DASH, formatDuration, formatMs } from "../../lib/format";
import { arr, bool, isObj, num, str } from "../../lib/json";
import { useState } from "react";
import { ReadOnlyExplanation } from "./NodesPage";
import { unapprovedReason } from "./NodeTrust";

type Action = "reboot" | "ping" | "scan" | "log" | "fwup-check" | "fwup-install";

function useAction(nodeId: string) {
  return useMutation({
    mutationFn: (v: { action: Action; args?: Record<string, string | number | boolean> }) => api.post<unknown>(`/nodes/${seg(nodeId)}/action`, v),
    meta: { silent: true },
  });
}

/** The log as text: a string answer, or the text inside `{ text | log | lines }`. */
function logText(r: unknown): string | null {
  if (typeof r === "string") return r;
  if (isObj(r)) {
    for (const k of ["text", "log", "body"]) if (typeof r[k] === "string") return r[k] as string;
    if (Array.isArray(r["lines"])) return (r["lines"] as unknown[]).map(String).join("\n");
  }
  return null;
}

function PingCard({ node, disabled }: { node: NodeSummary; disabled: boolean }) {
  const [host, setHost] = useState("8.8.8.8");
  const [count, setCount] = useState<number>(4);
  const ping = useAction(node.id);
  const r = ping.data;
  const sent = num(r, "sent");
  const recv = num(r, "recv") ?? num(r, "received");
  return (
    <SectionCard title="Ping from the unit">
      <Stack gap="sm">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (host.trim()) ping.mutate({ action: "ping", args: { host: host.trim(), count } });
          }}
        >
          <Group align="flex-end" gap="sm">
            <TextInput label="Address or host" value={host} onChange={(e) => setHost(e.currentTarget.value)} w={220} />
            <NumberInput label="Count" value={count} onChange={(v) => setCount(typeof v === "number" ? v : 4)} min={1} max={10} allowDecimal={false} w={90} />
            <Button type="submit" leftSection={<IconRadar size={16} />} loading={ping.isPending} disabled={disabled || !host.trim()}>
              Ping
            </Button>
          </Group>
        </form>
        {ping.error && <ErrorAlert error={ping.error} />}
        {r !== undefined &&
          (sent !== null ? (
            <Stack gap={4}>
              <Group gap="xs">
                <Badge color={!recv ? "red" : recv < sent ? "yellow" : "teal"} variant="light" size="lg" radius="sm">
                  {recv ?? 0}/{sent} replies
                </Badge>
                {str(r, "ip") && <Text size="sm">{str(r, "ip")}</Text>}
              </Group>
              {!!recv && (
                <Text size="sm">
                  min/avg/max {formatMs(num(r, "min"))} / {formatMs(num(r, "avg"))} / {formatMs(num(r, "max"))}
                </Text>
              )}
            </Stack>
          ) : (
            <JsonBlock value={r} maxHeight={200} />
          ))}
      </Stack>
    </SectionCard>
  );
}

interface ScanRow {
  ssid: string;
  bssid: string;
  channel: number | null;
  rssi: number | null;
  noise: number | null;
  security: string | null;
}

function ScanCard({ node, disabled }: { node: NodeSummary; disabled: boolean }) {
  const scan = useAction(node.id);
  const r = scan.data;
  const rows: ScanRow[] = (Array.isArray(r) ? r : arr(r, "results")).filter(isObj).map((n) => ({
    ssid: str(n, "ssid") ?? "",
    bssid: str(n, "bssid") ?? "",
    channel: num(n, "channel"),
    rssi: num(n, "rssi"),
    noise: num(n, "noise"),
    security: str(n, "security") ?? (bool(n, "open") === true ? "open" : null),
  }));
  const err = str(r, "error");
  return (
    <SectionCard title="HaLow scan">
      <Stack gap="sm">
        <Group gap="sm">
          <Button leftSection={<IconWifi size={16} />} onClick={() => scan.mutate({ action: "scan" })} loading={scan.isPending} disabled={disabled}>
            Scan
          </Button>
          <Text size="xs" c="dimmed">
            Takes up to a minute. A station scanning leaves its channel briefly.
          </Text>
        </Group>
        {scan.error && <ErrorAlert error={scan.error} />}
        {err && <Text size="sm" c="red">{err}</Text>}
        {r !== undefined && !err && (
          <Text size="sm" c="dimmed">
            The results were saved for the coverage map (Map → Coverage of an AP), at this unit's position.
          </Text>
        )}
        {r !== undefined && !err && (
          <DataTable
            data={rows}
            rowKey={(x) => `${x.bssid}|${x.ssid}`}
            minWidth={520}
            initialSort={{ key: "rssi", dir: "desc" }}
            empty={<Text size="sm" c="dimmed">No networks found.</Text>}
            columns={[
              { key: "ssid", header: "SSID", render: (x) => x.ssid || DASH, sort: (x) => x.ssid },
              { key: "bssid", header: "BSSID", render: (x) => <Text size="sm" ff="monospace">{x.bssid}</Text> },
              { key: "ch", header: "Ch", render: (x) => x.channel ?? DASH, sort: (x) => x.channel, align: "right" },
              { key: "rssi", header: "RSSI", render: (x) => (x.rssi !== null ? `${x.rssi} dBm` : DASH), sort: (x) => x.rssi, align: "right" },
              { key: "noise", header: "Noise", render: (x) => (x.noise !== null ? `${x.noise} dBm` : DASH), align: "right" },
              { key: "sec", header: "Security", render: (x) => x.security ?? DASH },
            ]}
          />
        )}
      </Stack>
    </SectionCard>
  );
}

function LogCard({ node, disabled }: { node: NodeSummary; disabled: boolean }) {
  const log = useAction(node.id);
  const text = log.data !== undefined ? logText(log.data) : null;
  return (
    <SectionCard
      title="System log"
      actions={
        text !== null && (
          <>
            <CopyIcon value={text} />
            <Button size="compact-xs" variant="subtle" leftSection={<IconDownload size={14} />} onClick={() => downloadText(`${node.name}.log`, text)}>
              Download
            </Button>
          </>
        )
      }
    >
      <Stack gap="sm">
        <Button w="fit-content" leftSection={<IconFileText size={16} />} onClick={() => log.mutate({ action: "log" })} loading={log.isPending} disabled={disabled}>
          Fetch log
        </Button>
        {log.error && <ErrorAlert error={log.error} />}
        {log.data !== undefined && (text !== null ? <TextBlock text={text} maxHeight={480} /> : <JsonBlock value={log.data} />)}
      </Stack>
    </SectionCard>
  );
}

function FirmwareCard({ node, disabled }: { node: NodeSummary; disabled: boolean }) {
  const check = useAction(node.id);
  const install = useAction(node.id);
  const f = install.data ?? check.data;
  const latest = str(f, "latest");
  const newer = bool(f, "newer") === true;
  const state = str(f, "state");
  const confirmInstall = () => {
    if (!latest) return;
    modals.openConfirmModal({
      title: `Install firmware ${latest}?`,
      children: (
        <Text size="sm">
          The unit downloads the release from GitHub, writes it and restarts: its links and everything behind it drop for a minute
          or two. A unit without internet can't download it.
        </Text>
      ),
      labels: { confirm: "Install and restart", cancel: "Cancel" },
      confirmProps: { color: "orange" },
      onConfirm: () =>
        install.mutate(
          { action: "fwup-install", args: { version: latest } },
          { onSuccess: () => notifySuccess(`Installing ${latest}: the unit restarts when it's done.`) },
        ),
    });
  };
  return (
    <SectionCard title="Firmware">
      <Stack gap="sm">
        <KeyValue items={[["Installed", node.fw ?? DASH], ["Board", node.board?.toUpperCase() ?? DASH]]} />
        <Group gap="sm">
          <Button variant="default" leftSection={<IconCloudDownload size={16} />} onClick={() => check.mutate({ action: "fwup-check" })} loading={check.isPending} disabled={disabled}>
            Check for an update
          </Button>
          {newer && latest && (
            <Button color="orange" onClick={confirmInstall} loading={install.isPending} disabled={disabled}>
              Install {latest}
            </Button>
          )}
        </Group>
        {(check.error || install.error) && <ErrorAlert error={check.error ?? install.error} />}
        {f !== undefined && (
          <KeyValue
            items={[
              ["Latest stable", latest ?? DASH],
              ["Update", latest ? (newer ? <Badge key="n" color="orange" variant="light">newer available</Badge> : "up to date") : DASH],
              state ? ["State", state] : null,
              num(f, "total") ? ["Progress", `${Math.round(((num(f, "done") ?? 0) / (num(f, "total") ?? 1)) * 100)} %`] : null,
              num(f, "checked_s") !== null ? ["Checked", `${formatDuration(num(f, "checked_s"))} ago`] : null,
              str(f, "error") ? ["Error", <Text key="e" size="sm" c="red">{str(f, "error")}</Text>] : null,
            ]}
          />
        )}
      </Stack>
    </SectionCard>
  );
}

export function NodeActions({ node }: { node: NodeSummary }) {
  const { isOperator } = useRole();
  const reboot = useAction(node.id);
  if (!isOperator) return <InfoAlert>Actions (reboot, ping, scan, log, firmware) are for operators and admins.</InfoAlert>;
  if (!node.manageable) return <ReadOnlyExplanation node={node} />;
  const unapproved = unapprovedReason(node);
  const disabled = !node.online || !!unapproved;

  const confirmReboot = () =>
    modals.openConfirmModal({
      title: `Restart ${node.name}?`,
      children: <Text size="sm">The unit restarts: its links, and every device and unit behind it, drop for about half a minute.</Text>,
      labels: { confirm: "Restart", cancel: "Cancel" },
      confirmProps: { color: "red" },
      onConfirm: () => reboot.mutate({ action: "reboot" }, { onSuccess: () => notifySuccess(`${node.name} is restarting.`) }),
    });

  return (
    <Stack gap="md">
      {!node.online ? (
        <InfoAlert color="gray" title="The unit is offline">
          Actions need the unit reachable through its phone.
        </InfoAlert>
      ) : (
        unapproved && (
          <InfoAlert color="orange" title={unapproved}>
            The server sends actions only through a phone approved for the unit. They are available again once an approved
            phone that reaches the unit reports it, or when an admin approves this phone at the top of this page or puts the
            phone and the unit in the same site.
          </InfoAlert>
        )
      )}
      <SectionCard title="Restart">
        <Group gap="sm">
          <Button color="red" variant="light" leftSection={<IconPower size={16} />} onClick={confirmReboot} loading={reboot.isPending} disabled={disabled}>
            Restart unit
          </Button>
          {reboot.error && <ErrorAlert error={reboot.error} />}
        </Group>
      </SectionCard>
      <SimpleGrid cols={{ base: 1, xl: 2 }} spacing="md">
        <PingCard node={node} disabled={disabled} />
        <FirmwareCard node={node} disabled={disabled} />
      </SimpleGrid>
      <ScanCard node={node} disabled={disabled} />
      <LogCard node={node} disabled={disabled} />
    </Stack>
  );
}
