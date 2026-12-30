/*
 * Actions on a unit (POST /nodes/:id/action): restart, ping from the unit, HaLow scans (blocking or in the background),
 * Wi-Fi scan, system log (and clearing it), firmware (check, install a version, reinstall or downgrade with force, a
 * verify timer, keep the new firmware; or install a firmware image the server keeps, POST /nodes/:id/install-image, a
 * signed upload through the phone: HaLowRouter 1.10), uplink / mesh gateway / BASE choices, GPS, display, LoRa, and the factory reset
 * (admins, the unit's name typed). Answers are the board's own JSON (HaLowRouter /api/...), shown as the firmware's web
 * UI does. Every action goes only through a phone approved for the unit (else 403 node_unapproved, shown as the server
 * words it). A USB flash mode is never offered remotely.
 */
import { Badge, Button, Group, Modal, NumberInput, Progress, Select, SimpleGrid, Stack, Switch, Text, TextInput } from "@mantine/core";
import { modals } from "@mantine/modals";
import { IconCloudDownload, IconCpu, IconDownload, IconEraser, IconFileText, IconPower, IconRadar, IconRotate2, IconTrash, IconWifi } from "@tabler/icons-react";
import { CONFIRM_S_DEFAULT, CONFIRM_S_MAX, CONFIRM_S_MIN, type NodeAction, type NodeInstallImageResult, type NodeSummary } from "@segap/shared";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "react-router";
import { api, seg } from "../../api/client";
import { notifyError, notifySuccess } from "../../api/errors";
import { useFirmwareImages } from "../../api/firmware";
import { useNodes } from "../../api/hooks";
import { boardLabel, imageInstallProblem } from "../../lib/firmware";
import { useRole } from "../../auth/roles";
import { DataTable } from "../../components/DataTable";
import { CopyIcon, ErrorAlert, InfoAlert, JsonBlock, KeyValue, SectionCard, TextBlock, downloadText } from "../../components/common";
import { DASH, formatDuration, formatMs } from "../../lib/format";
import { arr, bool, isObj, num, str } from "../../lib/json";
import { useState } from "react";
import { ReadOnlyExplanation } from "./NodesPage";
import { unapprovedReason } from "./NodeTrust";

type Action = NodeAction;

function useAction(nodeId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { action: Action; args?: Record<string, string | number | boolean>; confirm?: string }) => api.post<unknown>(`/nodes/${seg(nodeId)}/action`, v),
    meta: { silent: true },
    onSuccess: (_r, v) => {
      if (v.action.startsWith("fwup") || v.action === "factory-reset") void qc.invalidateQueries({ queryKey: ["nodes"] });
    },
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
          <Button variant="default" leftSection={<IconRotate2 size={16} />} disabled={disabled}
            onClick={() => scan.mutate({ action: "scan-start" }, { onSuccess: () => notifySuccess("Scanning in the background: fetch the results in a few seconds.") })}>
            Scan in the background
          </Button>
          <Button variant="subtle" disabled={disabled} onClick={() => scan.mutate({ action: "scan-results" })}>
            Results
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
  const clear = useAction(node.id);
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
        <Group gap="sm">
          <Button w="fit-content" leftSection={<IconFileText size={16} />} onClick={() => log.mutate({ action: "log" })} loading={log.isPending} disabled={disabled}>
            Fetch log
          </Button>
          <Button variant="subtle" color="gray" leftSection={<IconEraser size={16} />} disabled={disabled} loading={clear.isPending}
            onClick={() => modals.openConfirmModal({
              title: "Clear the unit's log?", children: <Text size="sm">The unit forgets its log so far.</Text>, labels: { confirm: "Clear", cancel: "Cancel" },
              onConfirm: () => clear.mutate({ action: "log-clear" }, { onSuccess: () => notifySuccess("The log was cleared.") }),
            })}>
            Clear log
          </Button>
        </Group>
        {log.error && <ErrorAlert error={log.error} />}
        {log.data !== undefined && (text !== null ? <TextBlock text={text} maxHeight={480} /> : <JsonBlock value={log.data} />)}
      </Stack>
    </SectionCard>
  );
}

function FirmwareCard({ node, disabled }: { node: NodeSummary; disabled: boolean }) {
  const check = useAction(node.id);
  const install = useAction(node.id);
  const status = useAction(node.id);
  const keep = useAction(node.id);
  const signed = node.manage?.path === "signed";
  const [version, setVersion] = useState("");
  const [force, setForce] = useState(false);
  const [verify, setVerify] = useState(false);
  const [verifyS, setVerifyS] = useState<number>(CONFIRM_S_DEFAULT);
  const f = status.data ?? install.data ?? check.data;
  const live = node.mgmt?.fwup ?? null;
  const latest = str(f, "latest") ?? live?.latest ?? null;
  const newer = bool(f, "newer") === true || live?.newer === true;
  const state = str(f, "state") ?? live?.state ?? null;
  const done = num(f, "done") ?? live?.done ?? null;
  const total = num(f, "total") ?? live?.total ?? null;
  const pending = node.mgmt?.pending && node.mgmt.pending.kind === "firmware" ? node.mgmt.pending : null;
  const waiting = (pending && !pending.finishedAt) || live?.pendingVerify === true || bool(f, "pending_verify") === true;
  const target = version.trim() || latest || "";
  const confirmInstall = () => {
    if (!target) return;
    modals.openConfirmModal({
      title: `Install firmware ${target}?`,
      children: (
        <Stack gap="xs">
          <Text size="sm">
            The unit downloads the release from GitHub, writes it and restarts: its links and everything behind it drop for a minute
            or two. A unit without internet can't download it.
          </Text>
          {signed && (
            <Text size="sm">
              HaLowRouter 1.9 keeps the new firmware only once it has run healthy for a minute{verify ? `, and once it is confirmed within ${verifyS} s (the server confirms it when it reads the new version back)` : ""};
              otherwise it goes back to the version it runs now.
            </Text>
          )}
        </Stack>
      ),
      labels: { confirm: "Install and restart", cancel: "Cancel" },
      confirmProps: { color: "orange" },
      onConfirm: () =>
        install.mutate(
          { action: "fwup-install", args: { ...(target ? { version: target } : {}), ...(force ? { force: true } : {}), ...(signed && verify ? { confirm_s: verifyS } : {}) } },
          { onSuccess: () => notifySuccess(`Installing ${target}: the unit restarts when it's done.`) },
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
          <Button variant="subtle" onClick={() => status.mutate({ action: "fwup-status" })} loading={status.isPending} disabled={disabled}>
            Refresh state
          </Button>
        </Group>
        {waiting && (
          <InfoAlert color="orange" title={`The new firmware${pending?.fwVersion ? ` ${pending.fwVersion}` : ""} is waiting for its verify`}>
            <Stack gap="xs">
              <Text size="sm">
                {pending?.message ? `${pending.message}. ` : ""}It rolls back to {pending?.fwBefore ?? "the previous version"} by itself unless it is kept
                {pending?.autoConfirm ? " (the server keeps it once it reads the new version back)" : ""}. No configuration change meanwhile.
              </Text>
              {signed && (
                <Group>
                  <Button size="xs" color="teal" loading={keep.isPending} disabled={disabled}
                    onClick={() => keep.mutate({ action: "fwup-confirm" }, { onSuccess: () => notifySuccess("The unit keeps the new firmware.") })}>
                    Keep this firmware
                  </Button>
                </Group>
              )}
            </Stack>
          </InfoAlert>
        )}
        {pending?.finishedAt && pending.state !== "confirmed" && (
          <Text size="sm" c="orange">The last install {pending.state === "reverted" ? "was rolled back" : pending.state}: {pending.message}</Text>
        )}
        <Group align="flex-end" gap="sm" wrap="wrap">
          <TextInput label="Version" placeholder={latest ?? "e.g. 1.9.1"} value={version} onChange={(e) => setVersion(e.currentTarget.value)} w={140} />
          {signed && (
            <Switch label="Reinstall or downgrade (force)" checked={force} onChange={(e) => setForce(e.currentTarget.checked)} mb={6} />
          )}
          {signed && <Switch label="Verify timer" checked={verify} onChange={(e) => setVerify(e.currentTarget.checked)} mb={6} />}
          {signed && verify && (
            <NumberInput label="Seconds" value={verifyS} onChange={(v) => setVerifyS(typeof v === "number" ? v : CONFIRM_S_DEFAULT)} min={CONFIRM_S_MIN} max={CONFIRM_S_MAX} w={100} allowDecimal={false} />
          )}
          <Button color="orange" onClick={confirmInstall} loading={install.isPending} disabled={disabled || !!waiting || (!target && !newer)}>
            Install {target || "latest"}
          </Button>
        </Group>
        {!signed && <Text size="xs" c="dimmed">Reinstalling, downgrading and a verify timer need signed management (HaLowRouter 1.9, paired).</Text>}
        {signed && <ServerImageInstall node={node} disabled={disabled || !!waiting} />}
        {(check.error || install.error || status.error || keep.error) && <ErrorAlert error={check.error ?? install.error ?? status.error ?? keep.error} />}
        {state && state !== "idle" && total ? <Progress value={Math.round(((done ?? 0) / total) * 100)} animated /> : null}
        {(f !== undefined || live) && (
          <KeyValue
            items={[
              ["Latest stable", latest ?? DASH],
              ["Update", latest ? (newer ? <Badge key="n" color="orange" variant="light">newer available</Badge> : "up to date") : DASH],
              state ? ["State", state] : null,
              total ? ["Progress", `${Math.round(((done ?? 0) / (total ?? 1)) * 100)} %`] : null,
              num(f, "checked_s") !== null ? ["Checked", `${formatDuration(num(f, "checked_s"))} ago`] : null,
              str(f, "error") || live?.error ? ["Error", <Text key="e" size="sm" c="red">{str(f, "error") ?? live?.error}</Text>] : null,
            ]}
          />
        )}
      </Stack>
    </SectionCard>
  );
}

/**
 * Installs a firmware image the server keeps (POST /nodes/:id/install-image): the server hands it to the phone (or
 * router), which uploads it to the unit as a signed upload; the unit checks its length and SHA-256, writes it and boots
 * it on trial; the server keeps it once it reads the unit back healthy. HaLowRouter 1.10 and a SegAP that holds images.
 */
function ServerImageInstall({ node, disabled }: { node: NodeSummary; disabled: boolean }) {
  const qc = useQueryClient();
  const images = useFirmwareImages();
  const [imageId, setImageId] = useState<string | null>(null);
  const [verifyS, setVerifyS] = useState<number>(300);
  const install = useMutation({
    mutationFn: (b: { imageId: string; confirmS: number }) => api.post<NodeInstallImageResult>(`/nodes/${seg(node.id)}/install-image`, b),
    meta: { silent: true },
    onSuccess: (r) => {
      notifySuccess(r.message, "Image installed");
      setImageId(null);
      void qc.invalidateQueries({ queryKey: ["nodes"] });
    },
    onError: (e) => notifyError(e, "Not installed"),
  });
  const unfit = imageInstallProblem(node);
  const list = images.data ?? [];
  const img = list.find((i) => i.id === imageId) ?? null;
  const options = list.map((i) => {
    const p = imageInstallProblem(node, i);
    return { value: i.id, label: `${i.version} · ${boardLabel(i.board)} · ${i.filename}${p ? ` (${p})` : ""}`, disabled: !!p };
  });
  const confirm = () => {
    if (!img) return;
    modals.openConfirmModal({
      title: `Install ${img.filename} on ${node.name}?`,
      children: (
        <Stack gap="xs">
          <Text size="sm">
            The server hands the image ({formatBytesShort(img.size)}) to {node.via?.deviceName ?? "the phone"}, which uploads it to the unit, signed. The unit
            checks its length and SHA-256 before it switches, then restarts into firmware {img.version}: its links and everything behind it drop for a minute
            or two.
          </Text>
          <Text size="sm">
            It keeps the new firmware once the server reads it back healthy within {verifyS} s; otherwise it goes back to {node.fw ?? "the version it runs now"}{" "}
            by itself.
          </Text>
        </Stack>
      ),
      labels: { confirm: "Install and restart", cancel: "Cancel" },
      confirmProps: { color: "orange" },
      onConfirm: () => install.mutate({ imageId: img.id, confirmS: verifyS }),
    });
  };
  return (
    <Stack gap={6} mt="xs">
      <Text size="sm" fw={600}>Install a server image</Text>
      {unfit ? (
        <Text size="xs" c="dimmed">Not for this unit now: {unfit}.</Text>
      ) : (
        <>
          <Group align="flex-end" gap="sm" wrap="wrap">
            <Select label="Image" placeholder={images.isPending ? "Loading…" : list.length ? "Pick an image" : "No images on the server"} data={options}
              value={imageId} onChange={setImageId} w={380} searchable leftSection={<IconCpu size={16} />} nothingFoundMessage="No images" />
            <NumberInput label="Verify timer (s)" value={verifyS} onChange={(v) => setVerifyS(typeof v === "number" ? v : 300)} min={CONFIRM_S_MIN} max={CONFIRM_S_MAX}
              w={130} allowDecimal={false} />
            <Button color="orange" variant="light" onClick={confirm} loading={install.isPending} disabled={disabled || !img}>
              Install image
            </Button>
          </Group>
          <Text size="xs" c="dimmed">
            Images are on the <Link to="/firmware">Firmware images</Link> page; the server reaches a unit without internet this way too.
          </Text>
        </>
      )}
      {install.error && <ErrorAlert error={install.error} />}
    </Stack>
  );
}

const formatBytesShort = (n: number) => `${(n / 1024 / 1024).toFixed(1)} MiB`;

/** One action with a choice and a button; the board's answer shown below. */
function ChoiceAction({ node, disabled, action, argName, label, button, data, initial }: {
  node: NodeSummary; disabled: boolean; action: Action; argName: string; label: string; button: string; data: { value: string; label: string }[]; initial: string;
}) {
  const a = useAction(node.id);
  const [v, setV] = useState(initial);
  return (
    <Stack gap={6}>
      <Group align="flex-end" gap="sm">
        <Select label={label} data={data} value={v} onChange={(x) => x && setV(x)} allowDeselect={false} w={200} searchable />
        <Button variant="default" onClick={() => a.mutate({ action, args: { [argName]: v } }, { onSuccess: () => notifySuccess(`${button}: done.`) })} loading={a.isPending} disabled={disabled}>
          {button}
        </Button>
      </Group>
      {a.error && <ErrorAlert error={a.error} />}
      {a.data !== undefined && <JsonBlock value={a.data} maxHeight={120} />}
    </Stack>
  );
}

function UplinksCard({ node, disabled }: { node: NodeSummary; disabled: boolean }) {
  return (
    <SectionCard title="Uplinks and HaLow now">
      <Stack gap="md">
        <Text size="xs" c="dimmed">Each choice lasts until the unit restarts, or until it is set back to automatic.</Text>
        <ChoiceAction node={node} disabled={disabled} action="uplink-use" argName="iface" label="Use this uplink" button="Use uplink" initial="auto"
          data={[{ value: "auto", label: "Automatic" }, { value: "eth", label: "Ethernet" }, { value: "halow", label: "HaLow" }, { value: "wifi", label: "Wi-Fi" }, { value: "usb", label: "USB" }]} />
        {(node.halowMode === "sta" || node.halowMode === "mesh_point" || node.halowMode === "mesh") && (
          <ChoiceAction node={node} disabled={disabled} action={node.halowMode === "sta" ? "halow-switch" : "mesh-use"} argName={node.halowMode === "sta" ? "to" : "gw"}
            label={node.halowMode === "sta" ? "Move to a BASE" : "Use a mesh gateway"} button={node.halowMode === "sta" ? "Move" : "Use gateway"} initial={node.halowMode === "sta" ? "next" : "auto"}
            data={node.halowMode === "sta"
              ? [{ value: "auto", label: "Automatic" }, { value: "next", label: "The next BASE" }, ...[1, 2, 3, 4].map((i) => ({ value: String(i), label: `BASE ${i}` }))]
              : [{ value: "auto", label: "Automatic" }, ...[1, 2, 3, 4].map((i) => ({ value: String(i), label: `Gateway ${i}` }))]} />
        )}
      </Stack>
    </SectionCard>
  );
}

function PeripheralsCard({ node, disabled }: { node: NodeSummary; disabled: boolean }) {
  const gps = useAction(node.id);
  const advert = useAction(node.id);
  const ping = useAction(node.id);
  const cmd = useAction(node.id);
  const [peer, setPeer] = useState("");
  const [command, setCommand] = useState("reboot");
  return (
    <SectionCard title="GPS, display, LoRa">
      <Stack gap="md">
        <Group gap="sm">
          <Button variant="default" onClick={() => gps.mutate({ action: "gps-probe" }, { onSuccess: () => notifySuccess("The unit looks for its GPS receiver.") })} loading={gps.isPending} disabled={disabled}>
            Look for the GPS receiver
          </Button>
          <Button variant="default" onClick={() => advert.mutate({ action: "lora-advert" }, { onSuccess: () => notifySuccess("MeshCore advert sent.") })} loading={advert.isPending} disabled={disabled}>
            Send the MeshCore advert
          </Button>
          <Button variant="default" onClick={() => ping.mutate({ action: "lora-ping", args: { count: 3 } })} loading={ping.isPending} disabled={disabled}>
            LoRa ping
          </Button>
        </Group>
        {(gps.error || advert.error || ping.error) && <ErrorAlert error={gps.error ?? advert.error ?? ping.error} />}
        {ping.data !== undefined && <JsonBlock value={ping.data} maxHeight={120} />}
        <ChoiceAction node={node} disabled={disabled} action="display" argName="cmd" label="Display" button="Send" initial="next"
          data={[{ value: "next", label: "Next page" }, { value: "wake", label: "Wake" }, { value: "sleep", label: "Sleep" }, { value: "test", label: "Test pattern" },
            ...[1, 2, 3, 4].map((i) => ({ value: `page ${i}`, label: `Page ${i}` }))]} />
        <Group align="flex-end" gap="sm">
          <TextInput label="LoRa link: unit" placeholder="name or MAC" value={peer} onChange={(e) => setPeer(e.currentTarget.value)} w={180} />
          <Select label="Command" data={[{ value: "reboot", label: "Restart" }, { value: "reconnect", label: "Reconnect HaLow" }]} value={command} onChange={(x) => x && setCommand(x)} w={170} />
          <Button variant="default" onClick={() => cmd.mutate({ action: "lora-cmd", args: { peer: peer.trim(), cmd: command } }, { onSuccess: () => notifySuccess("Sent over the LoRa link.") })}
            loading={cmd.isPending} disabled={disabled || !peer.trim()}>
            Send over LoRa
          </Button>
        </Group>
        {cmd.error && <ErrorAlert error={cmd.error} />}
      </Stack>
    </SectionCard>
  );
}

function WifiScanCard({ node, disabled }: { node: NodeSummary; disabled: boolean }) {
  const scan = useAction(node.id);
  const rows = arr(scan.data, "results").filter(isObj);
  return (
    <SectionCard title="Wi-Fi scan">
      <Stack gap="sm">
        <Button w="fit-content" variant="default" leftSection={<IconWifi size={16} />} onClick={() => scan.mutate({ action: "wifi-scan" })} loading={scan.isPending} disabled={disabled}>
          Scan 2.4 GHz
        </Button>
        {scan.error && <ErrorAlert error={scan.error} />}
        {scan.data !== undefined && (
          <DataTable
            data={rows}
            rowKey={(x) => `${str(x, "bssid")}|${str(x, "ssid")}`}
            minWidth={420}
            initialSort={{ key: "rssi", dir: "desc" }}
            empty={<Text size="sm" c="dimmed">No networks found.</Text>}
            columns={[
              { key: "ssid", header: "SSID", render: (x) => str(x, "ssid") || DASH, sort: (x) => str(x, "ssid") },
              { key: "ch", header: "Ch", render: (x) => num(x, "channel") ?? DASH, align: "right" },
              { key: "rssi", header: "RSSI", render: (x) => (num(x, "rssi") !== null ? `${num(x, "rssi")} dBm` : DASH), sort: (x) => num(x, "rssi"), align: "right" },
            ]}
          />
        )}
      </Stack>
    </SectionCard>
  );
}

function FactoryResetDialog({ node, onClose }: { node: NodeSummary; onClose: () => void }) {
  const reset = useAction(node.id);
  const [typed, setTyped] = useState("");
  return (
    <Modal opened onClose={onClose} title={`Factory reset ${node.name}?`}>
      <Stack gap="sm">
        <Text size="sm">
          The unit erases its whole configuration (its networks, passwords and its management key) and restarts with its factory settings: it
          leaves the HaLow network it is on, and someone may have to set it up again on site. The server then has to pair it again.
        </Text>
        <TextInput label={`Type the unit's name (${node.name}) to confirm`} value={typed} onChange={(e) => setTyped(e.currentTarget.value)} data-autofocus />
        {reset.error && <ErrorAlert error={reset.error} />}
        <Group justify="flex-end">
          <Button variant="default" onClick={onClose}>Cancel</Button>
          <Button color="red" leftSection={<IconTrash size={16} />} disabled={typed.trim() !== node.name} loading={reset.isPending}
            onClick={() => reset.mutate({ action: "factory-reset", confirm: typed.trim() }, { onSuccess: () => { notifySuccess(`${node.name} is resetting to its factory settings.`); onClose(); } })}>
            Reset to factory settings
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
}

function ForgetDialog({ node, onClose }: { node: NodeSummary; onClose: () => void }) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const [typed, setTyped] = useState("");
  const forget = useMutation({
    mutationFn: () => api.del<{ ok: true }>(`/nodes/${seg(node.id)}`),
    meta: { silent: true },
    onSuccess: () => {
      notifySuccess(`${node.name} is forgotten.`, "Unit forgotten");
      void qc.invalidateQueries({ queryKey: ["nodes"] });
      onClose();
      void navigate("/nodes", { replace: true });
    },
    onError: (e) => notifyError(e, "Not forgotten"),
  });
  return (
    <Modal opened onClose={onClose} title={`Forget ${node.name}?`}>
      <Stack gap="sm">
        <Text size="sm">
          The server removes the unit's record: its configurations and their history, its readings and its links. Nothing is sent to the unit.
          If a phone or router reports it again, it comes back as a new unit.
        </Text>
        <TextInput label={`Type the unit's name (${node.name}) to confirm`} value={typed} onChange={(e) => setTyped(e.currentTarget.value)} data-autofocus />
        <Group justify="flex-end">
          <Button variant="default" onClick={onClose}>Cancel</Button>
          <Button color="red" leftSection={<IconEraser size={16} />} disabled={typed.trim() !== node.name} loading={forget.isPending} onClick={() => forget.mutate()}>
            Forget unit
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
}

/** POST /nodes/:id/join: the unit becomes a client of another unit's HaLow network; the server passes the password on. */
function JoinCard({ node, disabled }: { node: NodeSummary; disabled: boolean }) {
  const qc = useQueryClient();
  const nodes = useNodes();
  const [apId, setApId] = useState<string | null>(null);
  const aps = (nodes.data ?? []).filter((n) => n.id !== node.id && n.halowMode === "ap" && n.manageable);
  const ap = aps.find((n) => n.id === apId);
  const join = useMutation({
    mutationFn: (id: string) => api.post<{ message: string }>(`/nodes/${seg(node.id)}/join`, { apId: id }),
    meta: { silent: true },
    onSuccess: (r) => {
      notifySuccess(`${node.name}: ${r.message}.`);
      void qc.invalidateQueries({ queryKey: ["nodes"] });
    },
  });
  const confirm = () =>
    modals.openConfirmModal({
      title: `Make ${node.name} a client of ${ap!.name}?`,
      children: (
        <Text size="sm">
          {node.name} leaves its HaLow network and joins the one of {ap!.name}; the server passes the network's password on.
          {node.halowMode === "ap" ? " It is an access point now: every unit that uses it as its base loses its HaLow link." : ""} The unit restarts.
        </Text>
      ),
      labels: { confirm: "Join", cancel: "Cancel" },
      onConfirm: () => join.mutate(ap!.id),
    });
  return (
    <SectionCard title="Join a HaLow network">
      <Stack gap={6}>
        <Group align="flex-end" gap="sm">
          <Select label="The network of" placeholder={aps.length ? "Choose an access point" : "No other access point"} value={apId} onChange={setApId} w={260} searchable
            data={aps.map((n) => ({ value: n.id, label: n.online ? n.name : `${n.name} (offline)`, disabled: !n.online }))} />
          <Button variant="default" leftSection={<IconWifi size={16} />} onClick={confirm} loading={join.isPending} disabled={disabled || !ap}>
            Join
          </Button>
        </Group>
        <Text size="xs" c="dimmed">Admins only. The unit becomes a client of that access point; nobody has to know the password.</Text>
        {join.error && <ErrorAlert error={join.error} />}
      </Stack>
    </SectionCard>
  );
}

/** Forgetting a unit that is gone (admins; offline only, and unpaired: DELETE /nodes/:id). */
function ForgetCard({ node }: { node: NodeSummary }) {
  const [open, setOpen] = useState(false);
  const paired = !!node.mgmt?.paired;
  return (
    <SectionCard title="Forget this unit">
      <Group gap="sm" wrap="nowrap">
        <Button color="red" variant="outline" leftSection={<IconEraser size={16} />} onClick={() => setOpen(true)} disabled={paired}>
          Forget unit…
        </Button>
        <Text size="xs" c="dimmed">
          {paired
            ? "It is paired with this server: unpair it first (Overview tab, Management, Unpair; with \"Only forget the server's key\" when it can't be reached)."
            : "Admins only, for a unit that is gone (replaced, or a record left from older firmware): the server removes its record and history."}
        </Text>
      </Group>
      {open && <ForgetDialog node={node} onClose={() => setOpen(false)} />}
    </SectionCard>
  );
}

export function NodeActions({ node }: { node: NodeSummary }) {
  const { isOperator, isAdmin } = useRole();
  const reboot = useAction(node.id);
  const [resetting, setResetting] = useState(false);
  if (!isOperator) return <InfoAlert>Actions (reboot, ping, scan, log, firmware) are for operators and admins.</InfoAlert>;
  const forget = isAdmin && !node.online ? <ForgetCard node={node} /> : null;
  if (!node.manageable) {
    return (
      <Stack gap="md">
        <ReadOnlyExplanation node={node} />
        {forget}
      </Stack>
    );
  }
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
      <SimpleGrid cols={{ base: 1, xl: 2 }} spacing="md">
        <UplinksCard node={node} disabled={disabled} />
        <WifiScanCard node={node} disabled={disabled} />
      </SimpleGrid>
      {isAdmin && <JoinCard node={node} disabled={disabled} />}
      <PeripheralsCard node={node} disabled={disabled} />
      <LogCard node={node} disabled={disabled} />
      {isAdmin && (
        <SectionCard title="Factory reset">
          <Group gap="sm">
            <Button color="red" variant="outline" leftSection={<IconTrash size={16} />} onClick={() => setResetting(true)} disabled={disabled}>
              Factory reset…
            </Button>
            <Text size="xs" c="dimmed">Admins only. A USB flash mode is never offered from here.</Text>
          </Group>
          {resetting && <FactoryResetDialog node={node} onClose={() => setResetting(false)} />}
        </SectionCard>
      )}
      {forget}
    </Stack>
  );
}
