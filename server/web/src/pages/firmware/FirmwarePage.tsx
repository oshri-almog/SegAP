/*
 * Firmware images on the server (API.md "Firmware images"): HaLowRouter application images (.bin) the server keeps
 * and installs on units itself, as a signed upload through the phone or router a unit is reached through (HaLowRouter
 * 1.10), on a unit's page (Actions) or in a firmware rollout. Everyone sees the list; admins upload an image (what the
 * file is shows before it is sent: its board tag and version, read as the server will; a progress bar while it goes),
 * import a HaLowRouter release from GitHub once (for a site without internet), download, annotate and delete images.
 */
import { Anchor, Badge, Button, Checkbox, FileInput, Group, Modal, Paper, Progress, Stack, Tabs, Text, TextInput, Textarea } from "@mantine/core";
import { modals } from "@mantine/modals";
import { IconBrandGithub, IconCpu, IconDownload, IconPencil, IconPlayerPlay, IconTrash, IconUpload } from "@tabler/icons-react";
import {
  IMAGE_BOARDS, IMAGE_MAX_BYTES, IMAGE_VERSION_RE, inspectImage, releaseAssetName, type FirmwareImage, type FirmwareImportResult,
  type ImageBoard, type ImageInfo,
} from "@segap/shared";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router";
import { api, seg } from "../../api/client";
import { notifyError, notifySuccess } from "../../api/errors";
import { firmwareDownloadUrl, firmwareKeys, uploadFirmwareImage, useFirmwareImages } from "../../api/firmware";
import { useRole } from "../../auth/roles";
import { DataTable } from "../../components/DataTable";
import { CopyIcon, Empty, InfoAlert, Mono, PageHeader, QueryView, RelativeTime, SectionCard } from "../../components/common";
import { DEMO } from "../../demo/flag";
import { boardLabel } from "../../lib/firmware";
import { formatBytes } from "../../lib/format";
import { SegapFirmware } from "./SegapFirmware";

/** What [file] is, read in the browser as the server will read it (its first 8 MiB). */
async function inspectFile(file: File): Promise<ImageInfo> {
  const bytes = new Uint8Array(await file.slice(0, IMAGE_MAX_BYTES + 1).arrayBuffer());
  return inspectImage(bytes);
}

function UploadCard() {
  const qc = useQueryClient();
  const [file, setFile] = useState<File | null>(null);
  const [info, setInfo] = useState<ImageInfo | null>(null);
  const [version, setVersion] = useState("");
  const [notes, setNotes] = useState("");
  const [progress, setProgress] = useState<number | null>(null);
  const abort = useRef<AbortController | null>(null);
  useEffect(() => {
    let live = true;
    setInfo(null);
    if (file) {
      void inspectFile(file).then((i) => {
        if (!live) return;
        setInfo(i);
        if (i.version) setVersion(i.version);
      });
    }
    return () => {
      live = false;
    };
  }, [file]);
  const up = useMutation({
    mutationFn: (v: { file: File; version: string; notes: string }) => {
      abort.current = new AbortController();
      setProgress(0);
      return uploadFirmwareImage(v.file, { filename: v.file.name, version: v.version, notes: v.notes }, setProgress, abort.current.signal);
    },
    meta: { silent: true },
    onSuccess: (r) => {
      notifySuccess(`${r.image.filename}: firmware ${r.image.version} for the ${boardLabel(r.image.board)}`, "Image stored");
      setFile(null);
      setVersion("");
      setNotes("");
      void qc.invalidateQueries({ queryKey: firmwareKeys.all });
    },
    onError: (e) => {
      if (!(e instanceof DOMException && e.name === "AbortError")) notifyError(e, "Not stored");
    },
    onSettled: () => setProgress(null),
  });
  const tooBig = !!file && file.size > IMAGE_MAX_BYTES;
  const problems = [...(tooBig ? [`larger than ${IMAGE_MAX_BYTES / 1024 / 1024} MiB`] : []), ...(info?.problems ?? [])];
  const versionOk = IMAGE_VERSION_RE.test(version.trim());
  return (
    <SectionCard title="Upload an image">
      <Stack gap="sm">
        <Text size="sm" c="dimmed">
          A HaLowRouter application image: <Mono>HaLowRouter-v1.10.0.bin</Mono>, <Mono>HaLowRouter-xiao-v1.10.0.bin</Mono> or{" "}
          <Mono>HaLowRouter-xiao-elecrow-v1.10.0.bin</Mono> from a release (not the <Mono>-merged.bin</Mono>), or a build of your own. The server reads
          the board it is for from the image itself, and refuses to send it to a unit of another board.
        </Text>
        <Group align="flex-end" gap="sm" wrap="wrap">
          <FileInput label="Image (.bin)" placeholder="Pick a file" accept=".bin,application/octet-stream" value={file} onChange={setFile} clearable w={340}
            leftSection={<IconCpu size={16} />} disabled={up.isPending} />
          <TextInput label="Version" description={info?.version ? "read from the image" : "the version it runs"} placeholder="1.10.0" value={version}
            onChange={(e) => setVersion(e.currentTarget.value)} w={150} disabled={up.isPending} error={version && !versionOk ? "a version such as 1.10.0" : undefined} />
          <TextInput label="Notes (optional)" value={notes} onChange={(e) => setNotes(e.currentTarget.value)} maxLength={500} w={300} disabled={up.isPending} />
        </Group>
        {file && (
          <Group gap="xs">
            <Text size="sm">{formatBytes(file.size)}</Text>
            {info && !problems.length && info.board && <Badge variant="light">{boardLabel(info.board)}</Badge>}
            {info?.halow && <Badge variant="outline" color="gray">HaLow: {info.halow}</Badge>}
            {info?.notes.map((n) => <Text key={n} size="xs" c="orange">{n}</Text>)}
          </Group>
        )}
        {problems.length > 0 && (
          <InfoAlert color="red" title="Not a HaLowRouter application image">
            {problems.map((p) => <Text key={p} size="sm">{p}</Text>)}
          </InfoAlert>
        )}
        {progress !== null && (
          <Stack gap={4}>
            <Progress value={Math.round(progress * 100)} animated={progress < 1} aria-label="Upload progress" />
            <Text size="xs" c="dimmed">{progress < 1 ? `Uploading: ${Math.round(progress * 100)} %` : "Checking the image…"}</Text>
          </Stack>
        )}
        <Group>
          <Button leftSection={<IconUpload size={16} />} disabled={!file || !info || problems.length > 0 || !versionOk} loading={up.isPending}
            onClick={() => file && up.mutate({ file, version: version.trim(), notes: notes.trim() })}>
            Upload
          </Button>
          {up.isPending && <Button variant="subtle" color="gray" onClick={() => abort.current?.abort()}>Cancel</Button>}
        </Group>
      </Stack>
    </SectionCard>
  );
}

function ImportCard() {
  const qc = useQueryClient();
  const [version, setVersion] = useState("");
  const [boards, setBoards] = useState<ImageBoard[]>(["rc32"]);
  const imp = useMutation({
    mutationFn: (b: { version: string; boards: ImageBoard[] }) => api.post<FirmwareImportResult>("/firmware-images/import", b),
    meta: { silent: true },
    onSuccess: (r) => {
      const got = r.images.map((i) => boardLabel(i.board)).join(", ");
      notifySuccess([got ? `Stored: ${got}.` : "Nothing new.", ...r.skipped.map((s) => `${boardLabel(s.board)}: ${s.reason}.`)].join(" "), "Release imported");
      void qc.invalidateQueries({ queryKey: firmwareKeys.all });
    },
    onError: (e) => notifyError(e, "Not imported"),
  });
  const v = version.trim().replace(/^v/, "");
  return (
    <SectionCard title="Import a release from GitHub">
      <Stack gap="sm">
        <Text size="sm" c="dimmed">
          The server downloads a HaLowRouter release's images itself and checks each against the release's SHA256SUMS.txt: feed a site whose units have no
          internet once, then install from here.
        </Text>
        <Group align="flex-end" gap="md" wrap="wrap">
          <TextInput label="Release" placeholder="1.10.0" value={version} onChange={(e) => setVersion(e.currentTarget.value)} w={140}
            error={v && !IMAGE_VERSION_RE.test(v) ? "a version such as 1.10.0" : undefined} />
          <Checkbox.Group label="Boards" value={boards} onChange={(x) => setBoards(x as ImageBoard[])}>
            <Group gap="md" mt={8}>
              {IMAGE_BOARDS.map((b) => <Checkbox key={b} value={b} label={boardLabel(b)} />)}
            </Group>
          </Checkbox.Group>
          <Button variant="default" leftSection={<IconBrandGithub size={16} />} disabled={!IMAGE_VERSION_RE.test(v) || !boards.length} loading={imp.isPending}
            onClick={() => imp.mutate({ version: v, boards })}>
            Import
          </Button>
        </Group>
        {IMAGE_VERSION_RE.test(v) && boards.length > 0 && (
          <Text size="xs" c="dimmed">Files: {boards.map((b) => releaseAssetName(b, v)).join(", ")}</Text>
        )}
      </Stack>
    </SectionCard>
  );
}

function NotesDialog({ image, onClose }: { image: FirmwareImage; onClose: () => void }) {
  const qc = useQueryClient();
  const [notes, setNotes] = useState(image.notes ?? "");
  const save = useMutation({
    mutationFn: (text: string) => api.patch(`/firmware-images/${seg(image.id)}`, { notes: text.trim() || null }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: firmwareKeys.all });
      onClose();
    },
  });
  return (
    <Modal opened onClose={onClose} title={`Notes on ${image.filename}`}>
      <Stack gap="sm">
        <Textarea value={notes} onChange={(e) => setNotes(e.currentTarget.value)} maxLength={500} autosize minRows={3} data-autofocus />
        <Group justify="flex-end">
          <Button variant="default" onClick={onClose}>Cancel</Button>
          <Button onClick={() => save.mutate(notes)} loading={save.isPending}>Save</Button>
        </Group>
      </Stack>
    </Modal>
  );
}

/** The HaLow units' images, and those of SegAP's own ESP32 devices on a tab of their own. */
export function FirmwarePage() {
  const [q, setQ] = useSearchParams();
  return (
    <Tabs value={q.get("tab") === "segap" ? "segap" : "units"} onChange={(v) => setQ(v === "segap" ? { tab: "segap" } : {}, { replace: true })} keepMounted={false}>
      <Tabs.List mb="md">
        <Tabs.Tab value="units">HaLow units</Tabs.Tab>
        <Tabs.Tab value="segap">SegAP for ESP32</Tabs.Tab>
      </Tabs.List>
      <Tabs.Panel value="units"><UnitImages /></Tabs.Panel>
      <Tabs.Panel value="segap">
        <PageHeader title="Firmware for ESP32 devices" subtitle="SegAP for the ESP32-P4 and its radios: what this server keeps and offers to its devices (SegAP 0.4)" />
        <SegapFirmware />
      </Tabs.Panel>
    </Tabs>
  );
}

function UnitImages() {
  const images = useFirmwareImages();
  const { isAdmin, isOperator } = useRole();
  const qc = useQueryClient();
  const [editing, setEditing] = useState<FirmwareImage | null>(null);
  const del = useMutation({
    mutationFn: (i: FirmwareImage) => api.del(`/firmware-images/${seg(i.id)}`),
    onSuccess: () => {
      notifySuccess("Image deleted.");
      void qc.invalidateQueries({ queryKey: firmwareKeys.all });
    },
  });
  const askDelete = (i: FirmwareImage) =>
    modals.openConfirmModal({
      title: `Delete ${i.filename}?`,
      children: <Text size="sm">Units that run it keep it. Rollouts that installed it keep their history.</Text>,
      labels: { confirm: "Delete", cancel: "Cancel" },
      confirmProps: { color: "red" },
      onConfirm: () => del.mutate(i),
    });
  return (
    <>
      <PageHeader
        title="Firmware images"
        subtitle="HaLowRouter images the server keeps and installs itself: a signed upload through the phone or router each unit is reached through (HaLowRouter 1.10)"
        actions={isOperator ? (
          <Button component={Link} to="/jobs/new/firmware?source=image" variant="default" leftSection={<IconPlayerPlay size={16} />}>
            Roll out an image
          </Button>
        ) : undefined}
      />
      <Stack gap="md">
        {isAdmin && (
          <>
            <UploadCard />
            <ImportCard />
          </>
        )}
        <Paper withBorder radius="md" p="sm">
          <QueryView query={images} loadingLabel="Loading images…">
            {(list) => (
              <DataTable<FirmwareImage>
                data={list}
                rowKey={(i) => i.id}
                minWidth={900}
                initialSort={{ key: "added", dir: "desc" }}
                itemsName="images"
                empty={
                  <Empty icon={<IconCpu size={26} />} title="No images yet">
                    {isAdmin ? "Upload a HaLowRouter image, or import a release from GitHub." : "An admin uploads HaLowRouter images here."}
                  </Empty>
                }
                columns={[
                  { key: "version", header: "Version", render: (i) => <Text size="sm" fw={600}>{i.version}</Text>, sort: (i) => i.version },
                  { key: "board", header: "Board", render: (i) => (
                    <Group gap={4} wrap="nowrap">
                      <Badge variant="light" tt="none">{boardLabel(i.board)}</Badge>
                      {!i.tagged && <Badge variant="outline" color="orange" size="xs">no board tag</Badge>}
                    </Group>
                  ), sort: (i) => i.board, filter: (i) => boardLabel(i.board) },
                  { key: "file", header: "File", render: (i) => (
                    <Stack gap={0}>
                      <Text size="sm">{i.filename}</Text>
                      {i.notes && <Text size="xs" c="dimmed" lineClamp={2}>{i.notes}</Text>}
                    </Stack>
                  ), sort: (i) => i.filename },
                  { key: "size", header: "Size", render: (i) => formatBytes(i.size), sort: (i) => i.size, align: "right", wide: true },
                  { key: "sha", header: "SHA-256", render: (i) => (
                    <Group gap={2} wrap="nowrap">
                      <Mono size="xs">{i.sha256.slice(0, 12)}…</Mono>
                      <CopyIcon value={i.sha256} />
                    </Group>
                  ), wide: true },
                  { key: "source", header: "Source", render: (i) => (i.source === "github"
                    ? (i.sourceUrl ? <Anchor href={i.sourceUrl} target="_blank" rel="noreferrer" size="sm">GitHub release</Anchor> : "GitHub release")
                    : "uploaded"), filter: (i) => (i.source === "github" ? "GitHub release" : "uploaded"), wide: true },
                  { key: "added", header: "Added", render: (i) => (
                    <Stack gap={0}>
                      <RelativeTime value={i.createdAt} />
                      <Text size="xs" c="dimmed">{i.user?.username ?? "—"}</Text>
                    </Stack>
                  ), sort: (i) => i.createdAt },
                  { key: "use", header: "", render: (i) => (i.inUse ? <Badge color="orange" variant="light" size="sm">installing</Badge> : null) },
                  {
                    key: "actions",
                    header: "",
                    render: (i) => isAdmin ? (
                      <Group gap={4} justify="flex-end" wrap="nowrap">
                        {!DEMO && (
                          <Button size="xs" variant="subtle" component="a" href={firmwareDownloadUrl(i.id)} download={i.filename} leftSection={<IconDownload size={14} />}>
                            Download
                          </Button>
                        )}
                        <Button size="xs" variant="default" leftSection={<IconPencil size={14} />} onClick={() => setEditing(i)}>Notes</Button>
                        <Button size="xs" variant="subtle" color="red" aria-label={`Delete ${i.filename}`} disabled={i.inUse > 0} onClick={() => askDelete(i)}>
                          <IconTrash size={14} />
                        </Button>
                      </Group>
                    ) : null,
                  },
                ]}
              />
            )}
          </QueryView>
        </Paper>
        <Text size="xs" c="dimmed">
          Kept in the server's database (8 MiB at most each), so a database backup has them. A unit takes an image from here only with HaLowRouter 1.10 or later,
          paired, through a phone or router whose SegAP holds images for it; it checks the image's length and SHA-256 before it switches, and boots it on trial:
          the server keeps it once the unit is back healthy, else it rolls back by itself.
        </Text>
      </Stack>
      {editing && <NotesDialog image={editing} onClose={() => setEditing(null)} />}
    </>
  );
}
