/*
 * A SegAP board (ESP32) from a distance, for admins, on its Diagnostics tab: a command of its console, its crash dump,
 * firmware from this server, and keeping or leaving a firmware on trial (API.md "Remote access to a board"). Each card
 * shows only when the board announces it: console and firmware while "Remote access for tests" is on at its setup page.
 */
import { Badge, Button, Checkbox, FileInput, Group, NumberInput, Progress, SimpleGrid, Stack, Text, TextInput } from "@mantine/core";
import { modals } from "@mantine/modals";
import { IconCpu, IconDownload, IconTerminal2, IconTrash, IconUpload } from "@tabler/icons-react";
import { consoleSchema, inspectSegapImage, type ConsoleResult, type CrashInfo, type DeviceSummary, type SoftwareImageResult } from "@segap/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { api, buildUrl, seg, uploadBinary } from "../../api/client";
import { notifySuccess } from "../../api/errors";
import { ErrorAlert, Hint, InfoAlert, KeyValue, Mono, SectionCard, TextBlock } from "../../components/common";
import { DEMO } from "../../demo/flag";
import { DASH, formatBytes } from "../../lib/format";

const pathOf = (d: DeviceSummary) => `/devices/${seg(d.id)}`;

function ConsoleCard({ device }: { device: DeviceSummary }) {
  const [line, setLine] = useState("");
  const [dangerous, setDangerous] = useState(false);
  const [log, setLog] = useState("");
  const body = { line, ...(dangerous ? { dangerous } : {}) };
  const valid = consoleSchema.safeParse(body).success;
  const run = useMutation({
    mutationFn: () => api.post<ConsoleResult>(`${pathOf(device)}/console`, body),
    meta: { silent: true },
    onSuccess: (r) => {
      setLog((old) => `${old}> ${line.trim()}\n${r.output.trimEnd()}${r.truncated ? "\n(cut: the answer was longer)" : ""}\n\n`.slice(-200_000));
      setLine("");
    },
  });
  return (
    <SectionCard title="Console" actions={log && <Button size="compact-xs" variant="subtle" onClick={() => setLog("")}>Clear</Button>}>
      <Stack gap="sm">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (valid && !run.isPending) run.mutate();
          }}
        >
          <Group align="flex-end" gap="sm">
            <TextInput label="Command" placeholder="status" value={line} onChange={(e) => setLine(e.currentTarget.value)} style={{ flex: 1, minWidth: 200 }}
              autoComplete="off" spellCheck={false} />
            <Button type="submit" leftSection={<IconTerminal2 size={16} />} loading={run.isPending} disabled={!valid || !device.online}>Run</Button>
          </Group>
        </form>
        <Checkbox size="xs" checked={dangerous} onChange={(e) => setDangerous(e.currentTarget.checked)} label="Allow commands that restart or disturb the board" />
        <Hint>
          For example: status, log 50, tasks, mem, net, usb, crash show, rc32 &lt;serial&gt; status. What shows or sets passwords works only at the board itself.
          Commands are kept in the audit log, answers are not.
        </Hint>
        {run.error && <ErrorAlert error={run.error} />}
        {log && <TextBlock text={log} maxHeight={420} />}
      </Stack>
    </SectionCard>
  );
}

function CrashCard({ device }: { device: DeviceSummary }) {
  const qc = useQueryClient();
  const key = ["devices", "crash", device.id] as const;
  const crash = useQuery({ queryKey: key, queryFn: () => api.get<CrashInfo>(`${pathOf(device)}/crash`), enabled: device.online, staleTime: 60_000, retry: false });
  const erase = useMutation({
    mutationFn: () => api.del(`${pathOf(device)}/crash`),
    onSuccess: () => {
      notifySuccess("The crash dump was erased.");
      void qc.invalidateQueries({ queryKey: key });
    },
  });
  const c = crash.data;
  return (
    <SectionCard title="Last crash" actions={<Button size="compact-xs" variant="subtle" loading={crash.isFetching} disabled={!device.online} onClick={() => void crash.refetch()}>Look again</Button>}>
      <Stack gap="sm">
        {crash.error && <ErrorAlert error={crash.error} />}
        {c?.size === 0 && <Text size="sm" c="dimmed">No crash dump is stored on this board.</Text>}
        {c && c.size > 0 && (
          <>
            <KeyValue
              items={[
                ["Why", c.reason ?? DASH],
                ["Task", c.task ?? DASH],
                ["Address", c.pc ? <Mono key="pc">{c.pc}</Mono> : DASH],
                ["SegAP", c.version ?? DASH],
                ["Build", c.elfSha ? <Mono key="elf">{c.elfSha.slice(0, 16)}</Mono> : DASH],
                ["Size", formatBytes(c.size)],
              ]}
            />
            <Group gap="xs">
              <Button size="xs" variant="default" component="a" href={buildUrl(`${pathOf(device)}/crash`, { data: 1 })} download leftSection={<IconDownload size={14} />}>
                Download
              </Button>
              <Button size="xs" variant="subtle" color="red" leftSection={<IconTrash size={14} />} loading={erase.isPending} onClick={() => erase.mutate()}>Erase</Button>
            </Group>
            <Hint>The file is the board's memory at the crash, passwords included: keep it private. It is read with the .elf file of this build.</Hint>
          </>
        )}
      </Stack>
    </SectionCard>
  );
}

function FirmwareCard({ device }: { device: DeviceSummary }) {
  const qc = useQueryClient();
  const install = device.remote.includes("install");
  const [file, setFile] = useState<File | null>(null);
  const [info, setInfo] = useState<{ version: string; problems: string[] } | null>(null);
  const [holdMin, setHoldMin] = useState(0);
  const [progress, setProgress] = useState<number | null>(null);
  useEffect(() => {
    setInfo(null);
    let current = true;
    void file?.arrayBuffer().then((b) => current && setInfo(inspectSegapImage(new Uint8Array(b), device.arch)));
    return () => { current = false; };
  }, [file, device.arch]);
  const send = useMutation({
    mutationFn: (f: File) => {
      setProgress(0);
      return uploadBinary<SoftwareImageResult>(`${pathOf(device)}/software/image`, f, { filename: f.name, holdMin }, setProgress, { demo: DEMO });
    },
    meta: { silent: true },
    onSuccess: (r) => {
      notifySuccess(`${device.name} restarts with SegAP ${r.version}.`);
      setFile(null);
    },
    onSettled: () => {
      setProgress(null);
      void qc.invalidateQueries({ queryKey: ["devices"] });
    },
  });
  const trial = useMutation({
    mutationFn: (what: "confirm" | "back") => api.post(`${pathOf(device)}/software/${what}`),
    onSuccess: (_r, what) => notifySuccess(what === "confirm" ? `${device.name} keeps this firmware.` : `${device.name} restarts with the firmware it had before.`),
    onSettled: () => void qc.invalidateQueries({ queryKey: ["devices"] }),
  });
  const ask = (title: string, text: string, confirm: string, go: () => void) =>
    modals.openConfirmModal({ title, children: <Text size="sm">{text}</Text>, labels: { confirm, cancel: "Cancel" }, onConfirm: go });
  const ready = !!file && !!info && info.problems.length === 0;
  return (
    <SectionCard title="Firmware from this server">
      <Stack gap="sm">
        {install ? (
          <>
            <Group align="flex-end" gap="sm" wrap="wrap">
              <FileInput label="Image (.bin)" placeholder="Pick a file" accept=".bin,application/octet-stream" value={file} onChange={setFile} clearable w={280}
                leftSection={<IconCpu size={16} />} disabled={send.isPending} />
              <NumberInput label="Hold the trial (minutes)" value={holdMin} onChange={(v) => setHoldMin(typeof v === "number" ? v : 0)} min={0} max={60} allowDecimal={false}
                clampBehavior="strict" w={170} disabled={send.isPending} />
              <Button leftSection={<IconUpload size={16} />} disabled={!ready || !device.online} loading={send.isPending}
                onClick={() => file && info && ask(`Install SegAP ${info.version} on ${device.name}`,
                  `The board checks the image, restarts with it and is away for about a minute. If the new firmware doesn't reach this server, it goes back to ${device.appVersion ?? "the one it runs now"} by itself.`,
                  "Install", () => send.mutate(file))}>
                Install
              </Button>
            </Group>
            {file && info && !info.problems.length && <Group gap="xs"><Badge variant="light">SegAP {info.version}</Badge><Text size="sm">{formatBytes(file.size)}</Text></Group>}
            {info && info.problems.length > 0 && <InfoAlert color="red" title="Not possible">{info.problems.map((p) => <Text key={p} size="sm">{p}</Text>)}</InfoAlert>}
            {progress !== null && (
              <Stack gap={4}>
                <Progress value={Math.round(progress * 100)} animated={progress < 1} aria-label="Upload progress" />
                <Text size="xs" c="dimmed">{progress < 1 ? `Uploading: ${Math.round(progress * 100)} %` : "Handing it to the board: this can take some minutes…"}</Text>
              </Stack>
            )}
            <Hint>0 minutes: the new firmware is kept once it has been connected to this server for a minute. Else only "Keep this firmware" keeps it, within that time.</Hint>
          </>
        ) : (
          <Text size="sm" c="dimmed">To install an image from here, switch on "Remote access for tests" on the board's own setup page.</Text>
        )}
        {send.error && <ErrorAlert error={send.error} />}
        {device.remote.includes("trial") && (
          <Group gap="xs">
            <Button size="xs" variant="default" disabled={!device.online} loading={trial.isPending && trial.variables === "confirm"} onClick={() => trial.mutate("confirm")}>
              Keep this firmware
            </Button>
            <Button size="xs" variant="light" color="orange" disabled={!device.online} loading={trial.isPending && trial.variables === "back"}
              onClick={() => ask(`Go back on ${device.name}`, "The board restarts with the firmware it had before this one. Its settings stay.", "Go back", () => trial.mutate("back"))}>
              Go back to the firmware before
            </Button>
          </Group>
        )}
      </Stack>
    </SectionCard>
  );
}

export function RemoteCards({ device }: { device: DeviceSummary }) {
  const has = (f: DeviceSummary["remote"][number]) => device.remote.includes(f);
  return (
    <SimpleGrid cols={{ base: 1, xl: 2 }} spacing="md">
      {has("console") && <ConsoleCard device={device} />}
      {(has("install") || has("trial")) && <FirmwareCard device={device} />}
      {has("crash") && <CrashCard device={device} />}
    </SimpleGrid>
  );
}
