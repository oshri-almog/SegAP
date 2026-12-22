import { ActionIcon, Button, Group, Modal, Paper, Stack, Text, TextInput, Textarea, Tooltip } from "@mantine/core";
import { modals } from "@mantine/modals";
import { IconBuilding, IconPencil, IconPlus, IconTrash } from "@tabler/icons-react";
import type { Site } from "@segap/shared";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api, seg } from "../../api/client";
import { notifySuccess } from "../../api/errors";
import { qk, useSites } from "../../api/hooks";
import { DataTable } from "../../components/DataTable";
import { Empty, PageHeader, QueryView } from "../../components/common";

function SiteModal({ site, onClose }: { site: Site | null; onClose: () => void }) {
  const qc = useQueryClient();
  const [name, setName] = useState(site?.name ?? "");
  const [notes, setNotes] = useState(site?.notes ?? "");
  const save = useMutation({
    mutationFn: () =>
      site ? api.patch(`/sites/${seg(site.id)}`, { name: name.trim(), notes }) : api.post("/sites", { name: name.trim(), notes: notes || undefined }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.sites });
      notifySuccess(site ? "Site updated." : "Site created.");
      onClose();
    },
  });
  return (
    <Modal opened onClose={onClose} title={site ? `Edit ${site.name}` : "New site"}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (name.trim()) save.mutate();
        }}
      >
        <Stack gap="sm">
          <TextInput label="Name" value={name} onChange={(e) => setName(e.currentTarget.value)} maxLength={80} data-autofocus required />
          <Textarea label="Notes" value={notes} onChange={(e) => setNotes(e.currentTarget.value)} autosize minRows={3} maxLength={2000} />
          <Group justify="flex-end">
            <Button variant="default" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" loading={save.isPending} disabled={!name.trim()}>
              {site ? "Save" : "Create site"}
            </Button>
          </Group>
        </Stack>
      </form>
    </Modal>
  );
}

export function SitesPage() {
  const sites = useSites();
  const qc = useQueryClient();
  const [editing, setEditing] = useState<{ site: Site | null } | null>(null);
  const remove = useMutation({
    mutationFn: (id: string) => api.del(`/sites/${seg(id)}`),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.sites });
      void qc.invalidateQueries({ queryKey: ["devices"] });
      void qc.invalidateQueries({ queryKey: ["nodes"] });
      notifySuccess("Site deleted.");
    },
  });
  const confirmDelete = (s: Site) =>
    modals.openConfirmModal({
      title: `Delete ${s.name}?`,
      children: (
        <Text size="sm">
          {s.deviceCount + s.nodeCount > 0
            ? `Its ${s.deviceCount} device(s) and ${s.nodeCount} unit(s) stay, without a site.`
            : "No device or unit is in this site."}
        </Text>
      ),
      labels: { confirm: "Delete site", cancel: "Cancel" },
      confirmProps: { color: "red" },
      onConfirm: () => remove.mutate(s.id),
    });

  return (
    <>
      <PageHeader
        title="Sites"
        subtitle="Group devices (phones and routers) and units by place or customer"
        actions={
          <Button leftSection={<IconPlus size={16} />} onClick={() => setEditing({ site: null })}>
            New site
          </Button>
        }
      />
      <Paper withBorder radius="md" p="xs">
        <QueryView query={sites}>
          {(list) => (
            <DataTable
              data={list}
              rowKey={(s) => s.id}
              minWidth={560}
              initialSort={{ key: "name", dir: "asc" }}
              empty={
                <Empty icon={<IconBuilding size={26} />} title="No sites yet">
                  Sites are optional: create one, then assign devices (Edit on a device's page) and units to it.
                </Empty>
              }
              columns={[
                { key: "name", header: "Site", render: (s) => <Text size="sm" fw={600}>{s.name}</Text>, sort: (s) => s.name },
                { key: "notes", header: "Notes", render: (s) => <Text size="sm" lineClamp={2}>{s.notes || "—"}</Text> },
                { key: "devices", header: "Devices", render: (s) => s.deviceCount, sort: (s) => s.deviceCount, align: "right" },
                { key: "nodes", header: "Units", render: (s) => s.nodeCount, sort: (s) => s.nodeCount, align: "right" },
                {
                  key: "actions",
                  header: "",
                  align: "right",
                  render: (s) => (
                    <Group gap={4} justify="flex-end" wrap="nowrap">
                      <Tooltip label="Edit" withArrow>
                        <ActionIcon variant="subtle" onClick={() => setEditing({ site: s })} aria-label="Edit">
                          <IconPencil size={16} />
                        </ActionIcon>
                      </Tooltip>
                      <Tooltip label="Delete" withArrow>
                        <ActionIcon variant="subtle" color="red" onClick={() => confirmDelete(s)} aria-label="Delete">
                          <IconTrash size={16} />
                        </ActionIcon>
                      </Tooltip>
                    </Group>
                  ),
                },
              ]}
            />
          )}
        </QueryView>
      </Paper>
      {editing && <SiteModal site={editing.site} onClose={() => setEditing(null)} />}
    </>
  );
}
