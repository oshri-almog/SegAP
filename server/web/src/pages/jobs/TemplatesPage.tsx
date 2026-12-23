/*
 * Templates (GET/POST/PUT/DELETE /templates): saved partial HaLowRouter configurations, by key path, that a template
 * job applies to chosen units in waves. Edited as JSON, or a key at a time ("sys.ntp" = "pool.ntp.org"). Keys a
 * template may not set are shown before saving (shared templatePathProblem): the HaLow network's keys (only a network
 * job changes them), per-unit ones (hostname, admin and rescue AP passwords: a rotation job), and what a unit only
 * reports. Secrets it may carry (the Wi-Fi uplink's password, the LoRa link key) are kept encrypted and shown masked.
 */
import { Anchor, Badge, Button, Group, JsonInput, Modal, Paper, Stack, Text, TextInput, Textarea } from "@mantine/core";
import { modals } from "@mantine/modals";
import { IconPencil, IconPlayerPlay, IconPlus, IconTemplate, IconTrash } from "@tabler/icons-react";
import { TEMPLATE_SECRET_PATHS, leafPaths, setPath, templatePathProblem, type NodeTemplate } from "@segap/shared";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { Link, useNavigate } from "react-router";
import { ApiError, api, seg } from "../../api/client";
import { notifyError, notifySuccess, refusalProblems } from "../../api/errors";
import { qk } from "../../api/hooks";
import { useTemplates } from "../../api/jobs";
import { useRole } from "../../auth/roles";
import { DataTable } from "../../components/DataTable";
import { Empty, PageHeader, QueryView, RelativeTime } from "../../components/common";
import { parseJsonObject } from "../nodes/NodeConfigTab";

type J = Record<string, unknown>;

/** The leaves of [cfg] with what is wrong with each for a template (null: fine). */
export function templateLeaves(cfg: J): { path: string; problem: string | null; secret: boolean }[] {
  return [...leafPaths(cfg).keys()].sort().map((path) => ({
    path, problem: templatePathProblem(path), secret: (TEMPLATE_SECRET_PATHS as readonly string[]).includes(path),
  }));
}

function TemplateEditor({ template, onClose }: { template: NodeTemplate | null; onClose: () => void }) {
  const qc = useQueryClient();
  const [name, setName] = useState(template?.name ?? "");
  const [description, setDescription] = useState(template?.description ?? "");
  const [text, setText] = useState(JSON.stringify(template?.config ?? { sys: { ntp: "pool.ntp.org" } }, null, 2));
  const [keyPath, setKeyPath] = useState("");
  const [keyValue, setKeyValue] = useState("");
  const [serverProblems, setServerProblems] = useState<string[]>([]);
  const parsed = useMemo(() => parseJsonObject(text), [text]);
  const leaves = useMemo(() => (parsed.value ? templateLeaves(parsed.value) : []), [parsed.value]);
  const refused = leaves.filter((l) => l.problem);
  const save = useMutation({
    mutationFn: () => {
      const body = { name: name.trim(), description: description.trim() || null, config: parsed.value! };
      return template ? api.put<{ template: NodeTemplate }>(`/templates/${seg(template.id)}`, body) : api.post<{ template: NodeTemplate }>("/templates", body);
    },
    meta: { silent: true },
    onSuccess: () => {
      notifySuccess(template ? "Template saved." : "Template created.");
      void qc.invalidateQueries({ queryKey: ["templates"] });
      onClose();
    },
    onError: (e) => {
      if (e instanceof ApiError && e.code === "invalid") setServerProblems(refusalProblems(e));
      else notifyError(e, "Not saved");
    },
  });
  const addKey = () => {
    if (!parsed.value || !keyPath.trim()) return;
    let v: unknown = keyValue;
    try {
      v = JSON.parse(keyValue);
    } catch {
      v = keyValue; // plain text
    }
    const next = structuredClone(parsed.value);
    setPath(next, keyPath.trim(), v);
    setText(JSON.stringify(next, null, 2));
    setKeyPath("");
    setKeyValue("");
  };
  return (
    <Modal opened onClose={onClose} title={template ? `Edit ${template.name}` : "New template"} size="xl">
      <Stack gap="sm">
        <TextInput label="Name" value={name} onChange={(e) => setName(e.currentTarget.value)} maxLength={80} required data-autofocus />
        <Textarea label="Description" value={description} onChange={(e) => setDescription(e.currentTarget.value)} maxLength={500} autosize minRows={1} />
        <JsonInput
          label="Configuration (only the keys it sets)"
          description='Partial HaLowRouter configuration, e.g. {"sys": {"ntp": "pool.ntp.org"}}. Masked secrets ("••••••") keep the stored ones.'
          value={text}
          onChange={setText}
          autosize
          minRows={8}
          maxRows={24}
          error={parsed.error}
          formatOnBlur={false}
          styles={{ input: { fontFamily: "var(--mantine-font-family-monospace)", fontSize: 12 } }}
        />
        <Group gap="xs" align="flex-end">
          <TextInput label="Add a key" placeholder="sys.ntp" value={keyPath} onChange={(e) => setKeyPath(e.currentTarget.value)} w={220} />
          <TextInput label="Value (JSON or text)" placeholder='"pool.ntp.org"' value={keyValue} onChange={(e) => setKeyValue(e.currentTarget.value)} w={260} />
          <Button variant="default" onClick={addKey} disabled={!parsed.value || !keyPath.trim()}>
            Set
          </Button>
        </Group>
        {leaves.length > 0 && (
          <Stack gap={4}>
            <Text size="sm" fw={500}>It sets {leaves.length} key{leaves.length === 1 ? "" : "s"}:</Text>
            {leaves.map((l) => (
              <Group key={l.path} gap={6} wrap="nowrap">
                <Badge variant="light" color={l.problem ? "red" : "gray"} ff="monospace" tt="none" size="sm">{l.path}</Badge>
                {l.secret && <Badge variant="outline" color="gray" size="xs">kept encrypted</Badge>}
                {l.problem && <Text size="xs" c="red">{l.problem}</Text>}
              </Group>
            ))}
          </Stack>
        )}
        {serverProblems.length > 0 && (
          <Paper withBorder p="xs" radius="sm">
            {serverProblems.map((p) => <Text key={p} size="sm" c="red">{p}</Text>)}
          </Paper>
        )}
        <Group justify="flex-end">
          <Button variant="default" onClick={onClose}>
            Cancel
          </Button>
          <Button onClick={() => save.mutate()} loading={save.isPending} disabled={!name.trim() || !parsed.value || !leaves.length || refused.length > 0}>
            Save
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
}

export function TemplatesPage() {
  const templates = useTemplates();
  const { isOperator } = useRole();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const [editing, setEditing] = useState<NodeTemplate | "new" | null>(null);
  const del = useMutation({
    mutationFn: (t: NodeTemplate) => api.del(`/templates/${seg(t.id)}`),
    onSuccess: () => {
      notifySuccess("Template deleted.");
      void qc.invalidateQueries({ queryKey: qk.templates });
    },
  });
  const askDelete = (t: NodeTemplate) =>
    modals.openConfirmModal({
      title: `Delete ${t.name}?`,
      children: <Text size="sm">Jobs that used it keep their history. A running job that uses it keeps it until it ends.</Text>,
      labels: { confirm: "Delete", cancel: "Cancel" },
      confirmProps: { color: "red" },
      onConfirm: () => del.mutate(t),
    });
  return (
    <>
      <PageHeader
        back={{ to: "/jobs", label: "Jobs" }}
        title="Templates"
        subtitle="Saved partial configurations a job applies to chosen units in waves"
        actions={isOperator ? (
          <Button leftSection={<IconPlus size={16} />} onClick={() => setEditing("new")}>
            New template
          </Button>
        ) : undefined}
      />
      <Paper withBorder radius="md" p="sm">
        <QueryView query={templates} loadingLabel="Loading templates…">
          {(list) => (
            <DataTable<NodeTemplate>
              data={list}
              rowKey={(t) => t.id}
              minWidth={760}
              empty={
                <Empty icon={<IconTemplate size={26} />} title="No templates yet">
                  A template holds a few settings (NTP servers, the display, LoRa…) to apply to many units at once.
                </Empty>
              }
              columns={[
                { key: "name", header: "Template", render: (t) => (
                  <Stack gap={0}>
                    <Text size="sm" fw={600}>{t.name}</Text>
                    {t.description && <Text size="xs" c="dimmed" lineClamp={1}>{t.description}</Text>}
                  </Stack>
                ), sort: (t) => t.name },
                { key: "paths", header: "Keys", render: (t) => (
                  <Group gap={4}>
                    {t.paths.slice(0, 6).map((p) => <Badge key={p} variant="light" color="gray" ff="monospace" tt="none" size="sm">{p}</Badge>)}
                    {t.paths.length > 6 && <Text size="xs" c="dimmed">+{t.paths.length - 6}</Text>}
                  </Group>
                ) },
                { key: "updated", header: "Changed", render: (t) => <RelativeTime value={t.updatedAt} />, sort: (t) => t.updatedAt },
                { key: "by", header: "By", render: (t) => t.user?.username ?? "—", wide: true },
                {
                  key: "actions",
                  header: "",
                  render: (t) =>
                    isOperator ? (
                      <Group gap={4} justify="flex-end" wrap="nowrap">
                        <Button size="xs" variant="light" leftSection={<IconPlayerPlay size={14} />} onClick={() => navigate(`/jobs/new/template?template=${t.id}`)}>
                          Apply
                        </Button>
                        <Button size="xs" variant="default" leftSection={<IconPencil size={14} />} onClick={() => setEditing(t)}>
                          Edit
                        </Button>
                        <Button size="xs" variant="subtle" color="red" aria-label={`Delete ${t.name}`} onClick={() => askDelete(t)}>
                          <IconTrash size={14} />
                        </Button>
                      </Group>
                    ) : null,
                  align: "right",
                },
              ]}
            />
          )}
        </QueryView>
      </Paper>
      {!isOperator && (
        <Text size="xs" c="dimmed" mt="sm">
          Operators and admins make templates and apply them. <Anchor component={Link} to="/jobs">Jobs</Anchor>
        </Text>
      )}
      {editing && <TemplateEditor template={editing === "new" ? null : editing} onClose={() => setEditing(null)} />}
    </>
  );
}

