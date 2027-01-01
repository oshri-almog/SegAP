/*
 * The SD card of an ESP32 device (the tab "Card"): its state, its files by folder (download; admins delete), remove
 * safely, look for it again, format. What is stored on it is chosen under Configuration, Hardware.
 */
import { ActionIcon, Anchor, Button, Group, Modal, Select, Stack, Text, TextInput, Tooltip } from "@mantine/core";
import { modals } from "@mantine/modals";
import { IconDownload, IconTrash } from "@tabler/icons-react";
import type { DeviceSummary, StorageList } from "@segap/shared";
import { useInfiniteQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { Link } from "react-router";
import { api, buildUrl, seg } from "../../api/client";
import { notifySuccess } from "../../api/errors";
import { qk } from "../../api/hooks";
import { useRole } from "../../auth/roles";
import { DataTable } from "../../components/DataTable";
import { Empty, ErrorAlert, Hint, InfoAlert, Mono, SectionCard } from "../../components/common";
import { DASH, formatBytes, formatDateTime } from "../../lib/format";
import { parseDeviceTelemetry } from "../../lib/telemetry";
import { EspAction } from "./EspAction";
import { cardText } from "./Esp32Overview";

/** The card's folders; the track says where the device was: admins only. */
const FOLDERS: { value: string; label: string; admin?: boolean }[] = [
  { value: "logs", label: "Logs" }, { value: "traffic", label: "Traffic" }, { value: "track", label: "Track", admin: true }, { value: "config", label: "Settings (without passwords)" },
  { value: "reports", label: "Reports for this server" }, { value: "images", label: "Firmware for HaLow boards" }, { value: "crash", label: "Crash reports" },
];

function FormatModal({ device, onClose, onDone }: { device: DeviceSummary; onClose: () => void; onDone: () => void }) {
  const [word, setWord] = useState("");
  const format = useMutation({
    mutationFn: () => api.post(`/devices/${seg(device.id)}/storage/format`, { confirm: "format" }),
    onSuccess: () => {
      notifySuccess("The card is formatted.");
      onDone();
      onClose();
    },
  });
  return (
    <Modal opened onClose={onClose} title={`Format the card in ${device.name}`}>
      <Stack gap="sm">
        <Text size="sm">This deletes everything on the card, also what isn't SegAP's, and makes it a FAT32 card. It can't be undone and takes up to a minute.</Text>
        <TextInput label="Type FORMAT to confirm" value={word} onChange={(e) => setWord(e.currentTarget.value)} autoComplete="off" data-autofocus />
        <Group justify="flex-end">
          <Button variant="default" onClick={onClose}>Cancel</Button>
          <Button color="red" disabled={word.trim().toLowerCase() !== "format"} loading={format.isPending} onClick={() => format.mutate()}>Format the card</Button>
        </Group>
      </Stack>
    </Modal>
  );
}

export function DeviceStorage({ device, telemetry }: { device: DeviceSummary; telemetry: unknown }) {
  const { isOperator, isAdmin } = useRole();
  const qc = useQueryClient();
  const [dir, setDir] = useState("logs");
  const [formatting, setFormatting] = useState(false);
  const storage = useMemo(() => parseDeviceTelemetry(telemetry).router?.storage ?? null, [telemetry]);
  const state = (storage?.state ?? "").toUpperCase();
  const readable = ["READY", "FULL", "READONLY"].includes(state);
  const key = ["devices", "storage", device.id, dir] as const;
  const list = useInfiniteQuery({
    queryKey: key,
    queryFn: ({ pageParam }) => api.get<StorageList>(`/devices/${seg(device.id)}/storage`, { dir, from: pageParam || undefined }),
    initialPageParam: 0,
    getNextPageParam: (last, pages) => (last.more ? pages.reduce((n, p) => n + p.files.length, 0) : undefined),
    enabled: isOperator && device.online && readable, retry: false, meta: { silent: true },
  });
  const folders = FOLDERS.filter((f) => isAdmin || !f.admin).map(({ value, label }) => ({ value, label }));
  if (!folders.some((f) => f.value === dir)) folders.push({ value: dir, label: dir });
  const files = list.data?.pages.flatMap((p) => p.files) ?? [];
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ["devices", "storage", device.id] });
    void qc.invalidateQueries({ queryKey: qk.device(device.id) });
  };
  const remove = useMutation({
    mutationFn: (name: string) => api.del(`/devices/${seg(device.id)}/storage/file`, { query: { path: `${dir}/${name}` } }),
    onSuccess: (_r, name) => notifySuccess(`${name} is deleted.`),
    onSettled: refresh,
  });
  const ask = (name: string) => modals.openConfirmModal({
    title: `Delete ${name}?`, children: <Text size="sm">It is deleted from the card. This can't be undone.</Text>, labels: { confirm: "Delete", cancel: "Cancel" }, confirmProps: { color: "red" },
    onConfirm: () => remove.mutate(name),
  });
  if (!isOperator) return <InfoAlert>The files on the card are for operators and admins.</InfoAlert>;
  return (
    <Stack gap="md">
      {!device.online && <InfoAlert color="gray" title="SegAP is offline">The card can be read while SegAP is connected to this server.</InfoAlert>}
      <SectionCard title="SD card">
        <Stack gap="sm">
          <Text size="sm" c={storage?.error ? "red" : undefined}>{storage ? cardText(storage) : "No card, or the card is switched off."}</Text>
          <Group gap="xs">
            {isAdmin && readable && <EspAction deviceId={device.id} online={device.online} path="/storage/eject" done="The card can be taken out." onDone={refresh}>Remove safely</EspAction>}
            {isAdmin && !readable && <EspAction deviceId={device.id} online={device.online} path="/storage/mount" done="SegAP looks for the card." onDone={refresh}>Look for the card</EspAction>}
            {isAdmin && !["", "OFF", "NONE"].includes(state) && <Button size="compact-sm" variant="light" color="red" disabled={!device.online} onClick={() => setFormatting(true)}>Format…</Button>}
          </Group>
          <Hint>
            What is stored on it, and whether the card is used at all: <Anchor component={Link} to={`/devices/${device.id}/config?tab=hardware`} size="xs">Configuration → Hardware → SD card</Anchor>. Passwords are never on it.
          </Hint>
        </Stack>
      </SectionCard>
      {readable && (
        <SectionCard title="Files" p="xs">
          <Stack gap="sm">
            <Select label="Folder" w={280} px="xs" allowDeselect={false} value={dir} onChange={(v) => v && setDir(v)} data={folders} />
            {list.error && <ErrorAlert error={list.error} onRetry={() => void list.refetch()} />}
            <DataTable
              data={files}
              rowKey={(f) => f.name}
              minWidth={480}
              empty={list.isFetching ? <Text size="sm" c="dimmed" p="md">Loading…</Text> : <Empty title="No files">This folder is empty.</Empty>}
              columns={[
                { key: "name", header: "File", sort: (f) => f.name,
                  // a folder's name ends with "/"
                  render: (f) => (f.name.endsWith("/") ? <Anchor component="button" type="button" size="sm" onClick={() => setDir(`${dir}/${f.name.slice(0, -1)}`)}>{f.name}</Anchor> : <Mono>{f.name}</Mono>) },
                { key: "size", header: "Size", align: "right", render: (f) => (f.name.endsWith("/") ? "" : formatBytes(f.size)), sort: (f) => f.size },
                { key: "time", header: "Changed", render: (f) => (f.time ? formatDateTime(f.time * 1000) : DASH), sort: (f) => f.time },
                {
                  key: "actions", header: "", align: "right",
                  render: (f) => !f.name.endsWith("/") && (
                    <Group gap={4} justify="flex-end" wrap="nowrap">
                      <Tooltip label="Download" withArrow>
                        <ActionIcon variant="subtle" component="a" href={buildUrl(`/devices/${seg(device.id)}/storage/file`, { path: `${dir}/${f.name}` })} download={f.name} aria-label={`Download ${f.name}`}><IconDownload size={16} /></ActionIcon>
                      </Tooltip>
                      {isAdmin && <Tooltip label="Delete" withArrow><ActionIcon variant="subtle" color="red" aria-label={`Delete ${f.name}`} onClick={() => ask(f.name)}><IconTrash size={16} /></ActionIcon></Tooltip>}
                    </Group>
                  ),
                },
              ]}
            />
            {list.hasNextPage && <Button size="xs" variant="default" w="fit-content" mx="xs" loading={list.isFetchingNextPage} onClick={() => void list.fetchNextPage()}>More files</Button>}
          </Stack>
        </SectionCard>
      )}
      {formatting && <FormatModal device={device} onClose={() => setFormatting(false)} onDone={refresh} />}
    </Stack>
  );
}
