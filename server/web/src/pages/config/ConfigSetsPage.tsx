/*
 * Global config → Config sets (GET /config-sets): every set with what it sets, who follows it and how they are
 * doing. Admins make a set (New set, optionally a copy of another), make one the default (every device and unit
 * without a set of its own or its site's follows it) and delete one that is not the default (its devices, units and
 * sites then follow their site's set or the default).
 */
import { ActionIcon, Badge, Button, Group, Menu, Modal, Paper, Select, Stack, Text, TextInput, Textarea, Tooltip } from "@mantine/core";
import { modals } from "@mantine/modals";
import { IconDots, IconPlus, IconStack3, IconStar, IconTrash } from "@tabler/icons-react";
import { configSetCreateSchema, type ConfigSetSummary, type ConfigSetView } from "@segap/shared";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useNavigate } from "react-router";
import { api, seg } from "../../api/client";
import { notifySuccess } from "../../api/errors";
import { cfgKeys, useConfigSets } from "../../api/configSets";
import { useRole } from "../../auth/roles";
import { DataTable } from "../../components/DataTable";
import { Empty, InfoAlert, PageHeader, QueryView, RelativeTime } from "../../components/common";
import { setsText } from "../../lib/configSets";
import { GlobalConfigTabs, StatusCounts } from "./parts";

function NewSetModal({ sets, onClose }: { sets: ConfigSetSummary[]; onClose: () => void }) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [copyFrom, setCopyFrom] = useState<string | null>(null);
  const body = { name: name.trim(), description: description.trim() || undefined, copyFrom: copyFrom ?? undefined };
  const valid = configSetCreateSchema.safeParse(body).success;
  const create = useMutation({
    mutationFn: () => api.post<{ set: ConfigSetView }>("/config-sets", body),
    onSuccess: (r) => {
      void qc.invalidateQueries({ queryKey: cfgKeys.all });
      notifySuccess(copyFrom ? `"${r.set.name}" was made as a copy. Nothing follows it until you choose it for a site or a device.` : `"${r.set.name}" was made. Nothing follows it until you choose it for a site or a device.`, "Config set made");
      onClose();
      navigate(`/config/sets/${r.set.id}`);
    },
  });
  return (
    <Modal opened onClose={onClose} title="New config set">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (valid) create.mutate();
        }}
      >
        <Stack gap="sm">
          <TextInput label="Name" placeholder="Event weekend" value={name} onChange={(e) => setName(e.currentTarget.value)} maxLength={60} required data-autofocus />
          <Textarea label="Description (optional)" value={description} onChange={(e) => setDescription(e.currentTarget.value)} maxLength={500} autosize minRows={2} />
          <Select
            label="Start as a copy of (optional)"
            description="Its profiles, networks (with their passwords), clients, schedules and defaults."
            placeholder="An empty set"
            data={sets.map((s) => ({ value: s.id, label: s.name }))}
            value={copyFrom}
            onChange={setCopyFrom}
            clearable
          />
          <Group justify="flex-end">
            <Button variant="default" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" loading={create.isPending} disabled={!valid}>
              Make set
            </Button>
          </Group>
        </Stack>
      </form>
    </Modal>
  );
}

export function ConfigSetsPage() {
  const sets = useConfigSets();
  const { isAdmin } = useRole();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const [creating, setCreating] = useState(false);

  const makeDefault = useMutation({
    mutationFn: (s: ConfigSetSummary) => api.post<{ sets: ConfigSetSummary[] }>(`/config-sets/${seg(s.id)}/default`),
    onSuccess: (r, s) => {
      qc.setQueryData(cfgKeys.sets, { sets: r.sets });
      void qc.invalidateQueries({ queryKey: cfgKeys.all });
      notifySuccess(`"${s.name}" is the default set now. Devices and units without a set of their own or their site's follow it.`, "Default set changed");
    },
  });
  const remove = useMutation({
    mutationFn: (s: ConfigSetSummary) => api.del(`/config-sets/${seg(s.id)}`),
    onSuccess: (_r, s) => {
      void qc.invalidateQueries({ queryKey: cfgKeys.all });
      void qc.invalidateQueries({ queryKey: ["devices", "config-set"] });
      void qc.invalidateQueries({ queryKey: ["nodes", "config-set"] });
      notifySuccess(`"${s.name}" was deleted. What followed it follows its site's set or the default now.`, "Config set deleted");
    },
  });

  const confirmDefault = (s: ConfigSetSummary, current: ConfigSetSummary | undefined) =>
    modals.openConfirmModal({
      title: `Make "${s.name}" the default set?`,
      children: (
        <Text size="sm">
          Every device and unit that has no set of its own and whose site names none follows the default set
          {current ? ` (now "${current.name}")` : ""}. They get "{s.name}" at once, and lose the items of the old default.
        </Text>
      ),
      labels: { confirm: "Make default", cancel: "Cancel" },
      onConfirm: () => makeDefault.mutate(s),
    });
  const confirmDelete = (s: ConfigSetSummary) =>
    modals.openConfirmModal({
      title: `Delete "${s.name}"?`,
      children: (
        <Stack gap="xs">
          <Text size="sm">
            {s.devices + s.units + s.sites > 0
              ? `${s.devices} device${s.devices === 1 ? "" : "s"}, ${s.units} unit${s.units === 1 ? "" : "s"} and ${s.sites} site${s.sites === 1 ? "" : "s"} follow it. They follow their site's set or the default set instead, and get its items in place of this one's.`
              : "Nothing follows it."}
          </Text>
          <Text size="sm" c="dimmed">
            Its history goes with it.
          </Text>
        </Stack>
      ),
      labels: { confirm: "Delete set", cancel: "Cancel" },
      confirmProps: { color: "red" },
      onConfirm: () => remove.mutate(s),
    });

  return (
    <>
      <PageHeader
        title="Global config"
        subtitle="Hotspot profiles, networks, client controls, schedules and defaults for many phones, routers and HaLow units at once."
        actions={
          isAdmin ? (
            <Button leftSection={<IconPlus size={16} />} onClick={() => setCreating(true)} disabled={!sets.data}>
              New set
            </Button>
          ) : undefined
        }
      />
      <GlobalConfigTabs />
      {!isAdmin && (
        <InfoAlert>
          You can look at the config sets and who follows them; admins change them.
          {" "}Operators can still sync devices with their set (Sync now) and run bulk actions.
        </InfoAlert>
      )}
      <Paper withBorder radius="md" p="xs" mt={isAdmin ? 0 : "md"}>
        <QueryView query={sets} loadingLabel="Loading the config sets…">
          {(list) => {
            const current = list.find((s) => s.isDefault);
            return (
              <DataTable<ConfigSetSummary>
                data={list}
                rowKey={(s) => s.id}
                itemsName="sets"
                minWidth={900}
                onRowClick={(s) => navigate(`/config/sets/${s.id}`)}
                initialSort={{ key: "name", dir: "asc" }}
                empty={
                  <Empty icon={<IconStack3 size={26} />} title="No config sets yet">
                    A config set holds hotspot profiles, networks and controls that many devices follow.
                  </Empty>
                }
                columns={[
                  {
                    key: "name",
                    header: "Set",
                    sort: (s) => (s.isDefault ? "" : s.name.toLowerCase()),
                    render: (s) => (
                      <Stack gap={0}>
                        <Group gap={6} wrap="nowrap">
                          <Text size="sm" fw={600}>
                            {s.name}
                          </Text>
                          {s.isDefault && (
                            <Tooltip label="Devices and units without a set of their own or their site's follow it." withArrow multiline w={260}>
                              <Badge size="xs" variant="light" color="blue" tt="none">
                                default
                              </Badge>
                            </Tooltip>
                          )}
                        </Group>
                        {s.description && (
                          <Text size="xs" c="dimmed" lineClamp={1}>
                            {s.description}
                          </Text>
                        )}
                      </Stack>
                    ),
                  },
                  {
                    key: "follows",
                    header: "Follows it",
                    sort: (s) => s.devices + s.units,
                    render: (s) => (
                      <Text size="sm">
                        {s.devices} device{s.devices === 1 ? "" : "s"} · {s.units} unit{s.units === 1 ? "" : "s"}
                        {s.sites ? ` · ${s.sites} site${s.sites === 1 ? "" : "s"}` : ""}
                      </Text>
                    ),
                  },
                  { key: "status", header: "Sync", render: (s) => <StatusCounts counts={s.status} /> },
                  {
                    key: "sets",
                    header: "What it sets",
                    render: (s) => {
                      const parts = setsText(s.counts);
                      return parts.length ? (
                        <Group gap={4} wrap="wrap">
                          {parts.map((p) => (
                            <Badge key={p} size="sm" variant="outline" color="gray" tt="none">
                              {p}
                            </Badge>
                          ))}
                        </Group>
                      ) : (
                        <Text size="xs" c="dimmed">
                          nothing yet
                        </Text>
                      );
                    },
                  },
                  {
                    key: "changed",
                    header: "Changed",
                    wide: true,
                    sort: (s) => s.updatedAt,
                    render: (s) => (
                      <Text size="sm">
                        rev {s.rev}, <RelativeTime value={s.updatedAt} />
                        {s.updatedBy ? ` by ${s.updatedBy.username}` : ""}
                      </Text>
                    ),
                  },
                  {
                    key: "actions",
                    header: "",
                    align: "right",
                    render: (s) =>
                      isAdmin ? (
                        <Group gap={4} justify="flex-end" wrap="nowrap" onClick={(e) => e.stopPropagation()}>
                          <Menu position="bottom-end" withArrow>
                            <Menu.Target>
                              <ActionIcon variant="subtle" aria-label={`More for ${s.name}`}>
                                <IconDots size={16} />
                              </ActionIcon>
                            </Menu.Target>
                            <Menu.Dropdown>
                              <Menu.Item leftSection={<IconStar size={14} />} disabled={s.isDefault} onClick={() => confirmDefault(s, current)}>
                                Make default
                              </Menu.Item>
                              <Menu.Item leftSection={<IconTrash size={14} />} color="red" disabled={s.isDefault} onClick={() => confirmDelete(s)}>
                                {s.isDefault ? "Delete (not the default)" : "Delete"}
                              </Menu.Item>
                            </Menu.Dropdown>
                          </Menu>
                        </Group>
                      ) : null,
                  },
                ]}
              />
            );
          }}
        </QueryView>
      </Paper>
      <Text size="xs" c="dimmed" mt="sm">
        A device or unit follows the set chosen on its page, else its site's set (Admin → Sites), else the default set. It keeps its own profiles and networks;
        the set's are added, and kept as the set says.
      </Text>
      {creating && sets.data && <NewSetModal sets={sets.data} onClose={() => setCreating(false)} />}
    </>
  );
}
