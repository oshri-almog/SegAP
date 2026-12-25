import { ActionIcon, Anchor, Button, Group, Modal, Paper, Select, Stack, Text, TextInput, Textarea, Tooltip } from "@mantine/core";
import { modals } from "@mantine/modals";
import { IconBuilding, IconPencil, IconPlus, IconTrash } from "@tabler/icons-react";
import type { Site } from "@segap/shared";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { Link } from "react-router";
import { api, seg } from "../../api/client";
import { notifySuccess } from "../../api/errors";
import { qk, useSites } from "../../api/hooks";
import { DataTable } from "../../components/DataTable";
import { Empty, PageHeader, QueryView } from "../../components/common";
import { cfgKeys, useConfigSetViews, useConfigSets } from "../../api/configSets";

/**
 * Each site's config set, from the sets' views (a set lists the sites that name it); a site without one follows the
 * default set. Absent from the map: the default.
 */
function useSiteSets(sites: readonly Site[] | undefined): { sets: { id: string; name: string; isDefault: boolean }[] | null; bySite: Map<string, string> } {
  const sets = useConfigSets();
  // the server names each site's set (Site.configSetId); an older one doesn't: then from the sets' views
  const named = !!sites?.length && sites.every((s) => s.configSetId !== undefined);
  const views = useConfigSetViews(named ? [] : (sets.data ?? []).map((s) => s.id));
  const bySite = useMemo(() => {
    const m = new Map<string, string>();
    if (named) {
      for (const s of sites!) if (s.configSetId) m.set(s.id, s.configSetId);
      return m;
    }
    for (const q of views) for (const site of q.data?.set.members.sites ?? []) m.set(site.id, q.data!.set.id);
    return m;
  }, [named, sites, views]);
  return { sets: sets.data ?? null, bySite };
}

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
  const siteSets = useSiteSets(sites.data);
  const setSite = useMutation({
    mutationFn: (v: { site: Site; setId: string | null }) => api.put(`/sites/${seg(v.site.id)}/config-set`, { setId: v.setId }),
    onSuccess: (_r, v) => {
      void qc.invalidateQueries({ queryKey: cfgKeys.all });
      void qc.invalidateQueries({ queryKey: qk.sites });
      void qc.invalidateQueries({ queryKey: ["devices", "config-set"] });
      void qc.invalidateQueries({ queryKey: ["nodes", "config-set"] });
      const name = v.setId ? siteSets.sets?.find((x) => x.id === v.setId)?.name : null;
      notifySuccess(name ? `${v.site.name} follows the set ${name} now.` : `${v.site.name} follows the default set now.`, "Site's config set changed");
    },
  });
  const chooseSet = (s: Site, value: string | null) => {
    const setId = value || null;
    if (setId === (siteSets.bySite.get(s.id) ?? null)) return;
    const name = setId ? siteSets.sets?.find((x) => x.id === setId)?.name ?? "the set" : "the default set";
    modals.openConfirmModal({
      title: `${s.name}: follow ${name}?`,
      children: (
        <Text size="sm">
          Its {s.deviceCount} device(s) and {s.nodeCount} unit(s) that follow their site's set get {name} at once, and lose the items of the set they followed.
          Devices and units with a set of their own keep it.
        </Text>
      ),
      labels: { confirm: "Change", cancel: "Cancel" },
      onConfirm: () => setSite.mutate({ site: s, setId }),
    });
  };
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
                ...(siteSets.sets
                  ? [{
                      key: "set",
                      header: "Config set",
                      render: (s: Site) => (
                        <Select
                          size="xs"
                          aria-label={`Config set of ${s.name}`}
                          data={[{ value: "", label: "Default set" }, ...siteSets.sets!.map((x) => ({ value: x.id, label: x.name }))]}
                          value={siteSets.bySite.get(s.id) ?? ""}
                          onChange={(v) => chooseSet(s, v)}
                          allowDeselect={false}
                          w={200}
                        />
                      ),
                    }]
                  : []),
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
      {siteSets.sets && (
        <Text size="xs" c="dimmed" mt="sm">
          A site's config set is followed by its devices and units that have no set of their own; "Default set" follows the default.{" "}
          <Anchor component={Link} to="/config" size="xs">
            Global config
          </Anchor>
        </Text>
      )}
      {editing && <SiteModal site={editing.site} onClose={() => setEditing(null)} />}
    </>
  );
}
