/*
 * Firmware for SegAP's ESP32 devices on this server (API.md "Firmware for ESP32 devices"): the files it keeps for the boards and their radios
 * (uploaded, or taken from a release on GitHub), which version it offers, and the default for automatic updates, which is written into the
 * configuration of devices that have none. Everyone sees it; admins change it.
 */
import { Anchor, Autocomplete, Badge, Button, Checkbox, FileInput, Group, Paper, Progress, Select, Stack, Switch, Text, TextInput } from "@mantine/core";
import { modals } from "@mantine/modals";
import { IconBrandGithub, IconCpu, IconTrash, IconUpload } from "@tabler/icons-react";
import {
  inspectSegapFile, segapUpdateSettingsSchema, segapVersionCmp, SEGAP_BOARDS, type SegapFileInfo, type SegapImage, type SegapImagesAnswer, type SegapImportResult,
  type SegapUpdateSettings, type UpdateAuto, type UpdateDefaultResult, type UpdateOffer,
} from "@segap/shared";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { api, seg } from "../../api/client";
import { notifySuccess } from "../../api/errors";
import { updateKeys, uploadSegapImage, useSegapImages, useSegapReleases } from "../../api/updates";
import { useRole } from "../../auth/roles";
import { DataTable } from "../../components/DataTable";
import { Empty, ErrorAlert, Hint, InfoAlert, Mono, QueryView, RelativeTime, SectionCard } from "../../components/common";
import { formatBytes } from "../../lib/format";

const CHIPS: Record<string, string> = { esp32c5: "ESP32-C5", esp32c6: "ESP32-C6" };
/** "osptek-p4c5-rev1" → "OSPTEK ESP32-P4C5, chip before v3.0". */
export function segapBoardLabel(board: string): string {
  const m = /^(.*)-rev(\d+)$/.exec(board);
  return m ? `${SEGAP_BOARDS[m[1]!] ?? m[1]!}, chip ${m[2] === "3" ? "v3.0 or newer" : "before v3.0"}` : board;
}
export const segapFileLabel = (i: Pick<SegapImage, "kind" | "board" | "chip">): string => (i.kind === "radio" ? `Radio ${CHIPS[i.chip ?? ""] ?? i.chip}` : segapBoardLabel(i.board ?? "?"));
const versionOf = (i: SegapImage) => (i.kind === "radio" ? `build ${i.build}` : i.version);

function UploadCard() {
  const qc = useQueryClient();
  const [file, setFile] = useState<File | null>(null);
  const [info, setInfo] = useState<SegapFileInfo | null>(null);
  const [notes, setNotes] = useState("");
  const [test, setTest] = useState(true);
  const [progress, setProgress] = useState<number | null>(null);
  useEffect(() => {
    setInfo(null);
    let current = true;
    void file?.arrayBuffer().then((b) => current && setInfo(inspectSegapFile(new Uint8Array(b), file.name)));
    return () => { current = false; };
  }, [file]);
  const up = useMutation({
    mutationFn: (f: File) => uploadSegapImage(f, { notes: notes.trim(), test }, setProgress),
    meta: { silent: true },
    onSuccess: (r) => {
      notifySuccess(`${segapFileLabel(r.image)}: ${versionOf(r.image)}`, "Stored");
      setFile(null);
      setNotes("");
      void qc.invalidateQueries({ queryKey: updateKeys.images });
    },
    onSettled: () => setProgress(null),
  });
  return (
    <SectionCard title="Upload a file">
      <Stack gap="sm">
        <Text size="sm" c="dimmed">
          Firmware of a board (<Mono>segap_0.4.0-1_osptek-p4c5-rev1.bin</Mono>) or of its radio (<Mono>segap-radio_1_esp32c5.bin</Mono>) from a release, or a build of your own. The server reads
          from the file what it is for, and offers it to no other board.
        </Text>
        <Group align="flex-end" gap="sm" wrap="wrap">
          <FileInput label="File (.bin)" placeholder="Pick a file" accept=".bin,application/octet-stream" value={file} onChange={setFile} clearable w={340} leftSection={<IconCpu size={16} />} disabled={up.isPending} />
          <TextInput label="Notes (optional)" value={notes} onChange={(e) => setNotes(e.currentTarget.value)} maxLength={500} w={300} disabled={up.isPending} />
          <Button leftSection={<IconUpload size={16} />} disabled={!file || !info || info.problems.length > 0} loading={up.isPending} onClick={() => file && up.mutate(file)}>Store</Button>
        </Group>
        {info?.kind !== "radio" && <Checkbox size="xs" checked={test} onChange={(e) => setTest(e.currentTarget.checked)} label="A test version: devices take it by themselves only when test versions are switched on there" />}
        {file && info && !info.problems.length && (
          <Group gap="xs">
            <Badge variant="light" tt="none">{segapFileLabel(info.kind === "radio" ? { kind: "radio", board: null, chip: info.chip } : { kind: "device", board: info.board, chip: null })}</Badge>
            <Text size="sm">{info.kind === "radio" ? `build ${info.build}` : info.version}, {formatBytes(file.size)}</Text>
          </Group>
        )}
        {info && info.problems.length > 0 && <InfoAlert color="red" title="Can't be stored">{info.problems.map((p) => <Text key={p} size="sm">{p}</Text>)}</InfoAlert>}
        {progress !== null && <Progress value={Math.round(progress * 100)} animated aria-label="Upload progress" />}
        {up.error && <ErrorAlert error={up.error} title="Not stored" />}
      </Stack>
    </SectionCard>
  );
}

function ImportCard({ known }: { known: string[] }) {
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const releases = useSegapReleases(open);
  const list = releases.data ?? [];
  const [version, setVersion] = useState<string | null>(null);
  const release = list.find((r) => r.version === version) ?? list[0];
  const [picked, setPicked] = useState<string[] | null>(null);
  // the boards this server has devices of, until somebody chooses
  const boards = (picked ?? known).filter((b) => release?.boards.includes(b));
  const take = useMutation({
    mutationFn: () => api.post<SegapImportResult>("/segap-images/import", { version: release!.version, boards }),
    onSuccess: (r) => notifySuccess([r.images.length ? `Stored: ${r.images.map(segapFileLabel).join("; ")}.` : "Nothing new.", ...r.skipped.map((s) => `${s.file}: ${s.reason}.`)].join(" ")),
    onSettled: () => void qc.invalidateQueries({ queryKey: updateKeys.images }),
  });
  return (
    <SectionCard title="Take a release from GitHub" actions={
      <Button size="compact-xs" variant="default" leftSection={<IconBrandGithub size={14} />} loading={releases.isFetching} onClick={() => (open ? void releases.refetch() : setOpen(true))}>{open ? "Look again" : "Look on GitHub"}</Button>
    }>
      <Stack gap="sm">
        <Text size="sm" c="dimmed">The server loads the files itself and checks each against the release's SHA256SUMS: for devices that reach this server but not GitHub, or to decide here what they run.</Text>
        {releases.error && <ErrorAlert error={releases.error} />}
        {open && releases.data && !release && <Text size="sm">No release for the ESP32 yet.</Text>}
        {release && (
          <>
            <Group align="flex-end" gap="sm">
              <Select label="Release" w={260} allowDeselect={false} value={release.version} data={list.map((r) => ({ value: r.version, label: `${r.version}${r.test ? " (test version)" : ""}` }))} onChange={setVersion} />
              {release.url && <Anchor href={release.url} target="_blank" rel="noopener noreferrer" size="sm" pb={8}>What's new</Anchor>}
            </Group>
            <Checkbox.Group label="Boards" description="The firmware for radios comes along." value={boards} onChange={setPicked}>
              <Stack gap={6} mt={6}>{release.boards.map((b) => <Checkbox key={b} value={b} label={segapBoardLabel(b)} />)}</Stack>
            </Checkbox.Group>
            <Button w="fit-content" disabled={!boards.length && !release.radios.length} loading={take.isPending} onClick={() => take.mutate()}>Take {release.version}</Button>
          </>
        )}
      </Stack>
    </SectionCard>
  );
}

const AUTO_LABELS: Record<UpdateAuto, string> = { off: "Off", github: "From GitHub", server: "From this server" };
const ZONES: string[] = (Intl as { supportedValuesOf?: (k: string) => string[] }).supportedValuesOf?.("timeZone") ?? [];

function SettingsCard({ data }: { data: SegapImagesAnswer }) {
  const qc = useQueryClient();
  const { isAdmin } = useRole();
  const [s, setS] = useState<SegapUpdateSettings>(data.settings);
  useEffect(() => setS(data.settings), [data.settings]);
  const dirty = JSON.stringify(s) !== JSON.stringify(data.settings);
  const problems = segapUpdateSettingsSchema.safeParse(s).error?.issues.map((i) => i.message) ?? [];
  const versions = useMemo(() => [...new Set(data.images.filter((i) => i.kind === "device").map((i) => i.version))].sort((a, b) => segapVersionCmp(b, a)), [data.images]);
  const refresh = () => void qc.invalidateQueries({ queryKey: updateKeys.images });
  const save = useMutation({ mutationFn: () => api.put("/segap-updates", s), onSuccess: () => notifySuccess("Saved. Connected devices hear of it now."), onSettled: refresh });
  const write = useMutation({
    mutationFn: () => api.post<UpdateDefaultResult>("/segap-updates/default"),
    onSuccess: (r) => notifySuccess([
      r.written.length ? `Written: ${r.written.join(", ")}.` : "Every connected device has a choice of its own.",
      r.waiting.length ? `At their next connection, once they run SegAP 0.4: ${r.waiting.join(", ")}.` : "", ...r.failed.map((f) => `${f.name}: ${f.reason}.`),
    ].filter(Boolean).join(" ")),
    onSettled: refresh,
  });
  const d = s.defaults;
  return (
    <SectionCard title="What devices get">
      <Stack gap="sm">
        <Group align="flex-end" gap="sm">
          <Select label="This server offers" w={320} allowDeselect={false} disabled={!isAdmin} value={s.offer}
            data={[{ value: "newest", label: "The newest version" }, { value: "release", label: "The newest version that is no test version" }, { value: "fixed", label: "Always this version" }]}
            onChange={(v) => setS({ ...s, offer: v as UpdateOffer, version: v === "fixed" ? (s.version ?? versions[0] ?? null) : null })} />
          {s.offer === "fixed" && <Select label="Version" w={160} disabled={!isAdmin} allowDeselect={false} value={s.version} data={[...new Set([...(s.version ? [s.version] : []), ...versions])]} onChange={(v) => setS({ ...s, version: v })} />}
          <Autocomplete label="Time zone" description="The hour of automatic updates is meant in it" w={260} disabled={!isAdmin} value={s.timezone} data={ZONES} limit={20} onChange={(v) => setS({ ...s, timezone: v })} />
        </Group>
        <Hint>A device installs by itself only what is newer than its own version. An older one is installed only by hand.</Hint>
        <Switch label="A default for automatic updates" description="Written into the configuration of every ESP32 device that enrolls and has none. Changing it here later changes no device." disabled={!isAdmin}
          checked={d !== null} onChange={(e) => setS({ ...s, defaults: e.currentTarget.checked ? { auto: "server", hour: 4, test: false } : null })} />
        {d && (
          <Group align="flex-end" gap="sm" pl="xl">
            <Select label="New versions install themselves" w={240} allowDeselect={false} disabled={!isAdmin} value={d.auto} data={Object.entries(AUTO_LABELS).map(([value, label]) => ({ value, label }))}
              onChange={(v) => setS({ ...s, defaults: { ...d, auto: v as UpdateAuto } })} />
            <Select label="After" w={110} allowDeselect={false} disabled={!isAdmin} value={String(d.hour)} data={Array.from({ length: 24 }, (_, h) => ({ value: String(h), label: `${String(h).padStart(2, "0")}:00` }))}
              onChange={(v) => setS({ ...s, defaults: { ...d, hour: Number(v) } })} />
            <Checkbox label="Also test versions" disabled={!isAdmin} checked={d.test} pb={8} onChange={(e) => setS({ ...s, defaults: { ...d, test: e.currentTarget.checked } })} />
          </Group>
        )}
        {d?.auto === "server" && <Hint>Firmware from this server is taken only by devices whose user switched on "Firmware from the management server" on the device's own page, under System, Updates.</Hint>}
        {dirty && problems.length > 0 && <InfoAlert color="red" title="Please fix">{problems.map((p) => <Text key={p} size="sm">{p}</Text>)}</InfoAlert>}
        {isAdmin && (
          <Group gap="sm">
            <Button disabled={!dirty || problems.length > 0} loading={save.isPending} onClick={() => save.mutate()}>Save</Button>
            <Button variant="default" disabled={dirty || !data.settings.defaults} loading={write.isPending} onClick={() => modals.openConfirmModal({
              title: "Write the default to every device?",
              children: <Text size="sm">Every ESP32 device that has no choice of its own for automatic updates gets this one in its configuration. Nobody's choice is changed.</Text>,
              labels: { confirm: "Write it", cancel: "Cancel" }, onConfirm: () => write.mutate(),
            })}>Write it to every device…</Button>
          </Group>
        )}
        {data.waiting.length > 0 && <Text size="sm" c="dimmed">Get it at their next connection, once they run SegAP 0.4: {data.waiting.join(", ")}.</Text>}
      </Stack>
    </SectionCard>
  );
}

export function SegapFirmware() {
  const images = useSegapImages();
  const { isAdmin } = useRole();
  const qc = useQueryClient();
  const refresh = () => void qc.invalidateQueries({ queryKey: updateKeys.images });
  const del = useMutation({ mutationFn: (i: SegapImage) => api.del(`/segap-images/${seg(i.id)}`), onSuccess: () => notifySuccess("Deleted."), onSettled: refresh });
  const mark = useMutation({ mutationFn: (i: SegapImage) => api.patch(`/segap-images/${seg(i.id)}`, { test: !i.test }), onSettled: refresh });
  return (
    <QueryView query={images} loadingLabel="Loading the files…">
      {(data) => (
        <Stack gap="md">
          <SettingsCard data={data} />
          {isAdmin && <UploadCard />}
          {isAdmin && <ImportCard known={data.boards} />}
          <Paper withBorder radius="md" p="sm">
            <DataTable<SegapImage>
              data={data.images}
              rowKey={(i) => i.id}
              minWidth={820}
              initialSort={{ key: "added", dir: "desc" }}
              itemsName="files"
              empty={<Empty icon={<IconCpu size={26} />} title="No files yet">{isAdmin ? "Upload one, or take a release from GitHub." : "An admin stores firmware for ESP32 devices here."}</Empty>}
              columns={[
                { key: "version", header: "Version", sort: versionOf, render: (i) => <Group gap={6} wrap="nowrap"><Text size="sm" fw={600}>{versionOf(i)}</Text>{i.test && <Badge size="xs" color="orange" variant="light">test</Badge>}</Group> },
                { key: "for", header: "For", sort: segapFileLabel, filter: segapFileLabel, render: (i) => <Stack gap={0}><Text size="sm">{segapFileLabel(i)}</Text>{i.project && i.project !== "segap" && <Text size="xs" c="dimmed">project {i.project}</Text>}</Stack> },
                { key: "file", header: "File", sort: (i) => i.filename, render: (i) => <Stack gap={0}><Text size="sm">{i.filename}</Text>{i.notes && <Text size="xs" c="dimmed" lineClamp={2}>{i.notes}</Text>}</Stack> },
                { key: "size", header: "Size", align: "right", wide: true, sort: (i) => i.size, render: (i) => formatBytes(i.size) },
                { key: "sha", header: "SHA-256", wide: true, render: (i) => <Mono size="xs">{i.sha256.slice(0, 12)}…</Mono> },
                { key: "added", header: "Added", sort: (i) => i.createdAt, render: (i) => <Stack gap={0}><RelativeTime value={i.createdAt} /><Text size="xs" c="dimmed">{i.source === "github" ? "from GitHub" : (i.user?.username ?? "uploaded")}</Text></Stack> },
                ...(isAdmin ? [{
                  key: "actions", header: "", render: (i: SegapImage) => (
                    <Group gap={4} justify="flex-end" wrap="nowrap">
                      {i.kind === "device" && <Button size="compact-xs" variant="default" loading={mark.isPending && mark.variables?.id === i.id} onClick={() => mark.mutate(i)}>{i.test ? "No test version" : "Test version"}</Button>}
                      <Button size="compact-xs" variant="subtle" color="red" aria-label={`Delete ${i.filename}`} onClick={() => modals.openConfirmModal({
                        title: `Delete ${i.filename}?`, children: <Text size="sm">Devices that run it keep it. It isn't offered any more.</Text>, labels: { confirm: "Delete", cancel: "Cancel" }, confirmProps: { color: "red" },
                        onConfirm: () => del.mutate(i),
                      })}><IconTrash size={14} /></Button>
                    </Group>
                  ),
                }] : []),
              ]}
            />
          </Paper>
        </Stack>
      )}
    </QueryView>
  );
}
