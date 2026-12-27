/*
 * One HaLow mesh (GET /meshes/:id): its settings, its members, the server's plan, and the live view. Admins edit a
 * draft, preview its plan (POST /plan, admins only, nothing saved), Save it (PUT with the revision the edit started
 * from: 409 when someone saved first) and Apply the saved revision as one job. Everyone sees the saved plan and the
 * live view; operators may move a point to another gateway there (Use gateway, Auto).
 */
import { Alert, Anchor, Badge, Box, Button, Group, Modal, Paper, Stack, Tabs, Text, TextInput, Textarea, Tooltip } from "@mantine/core";
import { modals } from "@mantine/modals";
import { IconActivity, IconAlertTriangle, IconDeviceFloppy, IconListDetails, IconPencil, IconPlayerPlay, IconSettings, IconTrash, IconUsersGroup } from "@tabler/icons-react";
import type { MeshPlan, MeshView } from "@segap/shared";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { Link, useNavigate, useParams } from "react-router";
import { ApiError, api, seg } from "../../api/client";
import { notifyError, notifySuccess } from "../../api/errors";
import { cfgKeys, useHalowNetworks, useMesh } from "../../api/configSets";
import { useNodes } from "../../api/hooks";
import { useRole } from "../../auth/roles";
import { ErrorAlert, InfoAlert, Loading, PageHeader, RelativeTime } from "../../components/common";
import { isObj } from "../../lib/json";
import { canonical } from "../../lib/configSets";
import { type MeshDraft, meshDocToDraft, meshDraftProblems, meshDraftToDoc, meshDraftWarnings } from "../../lib/meshes";
import { MeshStatusBadge, ProblemList } from "./parts";
import { MeshApplyDialog } from "./mesh/MeshApplyDialog";
import { MeshLiveView } from "./mesh/MeshLiveView";
import { MeshMembers } from "./mesh/MeshMembers";
import { MeshPlanView } from "./mesh/MeshPlanView";
import { MeshSettings } from "./mesh/MeshSettings";

const TABS = ["settings", "members", "plan", "live"] as const;
type Tab = (typeof TABS)[number];

interface Base {
  rev: number;
  name: string;
  description: string;
  draft: MeshDraft;
}

const baseOf = (m: MeshView): Base => ({ rev: m.rev, name: m.name, description: m.description, draft: meshDocToDraft(m.doc) });

export function MeshPage() {
  const { id = "", tab: tabParam } = useParams();
  const tab: Tab = (TABS as readonly string[]).includes(tabParam ?? "") ? (tabParam as Tab) : "settings";
  const navigate = useNavigate();
  const qc = useQueryClient();
  const { isAdmin } = useRole();
  const mesh = useMesh(id);
  const nodes = useNodes();
  const networks = useHalowNetworks();

  const [base, setBase] = useState<Base | null>(null);
  const [draft, setDraft] = useState<MeshDraft | null>(null);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [naming, setNaming] = useState(false);
  const [conflict, setConflict] = useState<number | null>(null);
  const [remote, setRemote] = useState<number | null>(null);
  const [preview, setPreview] = useState<{ plan: MeshPlan; doc: string } | null>(null);
  const [applying, setApplying] = useState(false);

  const dirty = !!(base && draft && (canonical(meshDraftToDoc(base.draft)) !== canonical(meshDraftToDoc(draft)) || name !== base.name || description !== base.description));
  const canEdit = isAdmin;

  const take = (m: MeshView) => {
    const b = baseOf(m);
    setBase(b);
    setDraft(b.draft);
    setName(b.name);
    setDescription(b.description);
    setConflict(null);
    setRemote(null);
    setPreview(null);
  };

  useEffect(() => {
    const m = mesh.data;
    if (!m) return;
    if (!base || base.rev === m.rev || !dirty) {
      if (!dirty && (!base || base.rev !== m.rev || base.name !== m.name)) take(m);
    } else setRemote(m.rev);
  }, [mesh.data]);

  const otherMesh = useMemo(() => {
    const map = new Map<string, string>();
    for (const n of networks.data ?? []) if (n.kind === "mesh" && n.id !== id) for (const u of n.units) map.set(u.nodeId, n.name);
    return map;
  }, [networks.data, id]);

  const reload = async () => {
    const r = await mesh.refetch();
    if (r.data) take(r.data);
  };

  const planDraft = useMutation({
    mutationFn: (d: MeshDraft) => api.post<MeshPlan>(`/meshes/${seg(id)}/plan`, { doc: meshDraftToDoc(d) }),
    onSuccess: (plan, d) => setPreview({ plan, doc: canonical(meshDraftToDoc(d)) }),
  });

  const save = useMutation({
    mutationFn: () => api.put<{ mesh: MeshView }>(`/meshes/${seg(id)}`, { name: name.trim(), description: description.trim(), doc: meshDraftToDoc(draft!), baseRev: base!.rev }),
    meta: { silent: true },
    onSuccess: (r) => {
      qc.setQueryData(cfgKeys.mesh(id), { mesh: r.mesh });
      take(r.mesh);
      void qc.invalidateQueries({ queryKey: cfgKeys.meshes });
      void qc.invalidateQueries({ queryKey: cfgKeys.halowNetworks });
      notifySuccess(`Revision ${r.mesh.rev} is saved. Nothing changes on the units until you Apply it.`, "Mesh saved");
    },
    onError: (e) => {
      if (e instanceof ApiError && e.status === 409) setConflict(isObj(e.details) && typeof e.details["rev"] === "number" ? e.details["rev"] : 0);
      else notifyError(e, "Not saved");
    },
  });

  const remove = useMutation({
    mutationFn: () => api.del(`/meshes/${seg(id)}`),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: cfgKeys.meshesAll });
      void qc.invalidateQueries({ queryKey: cfgKeys.halowNetworks });
      notifySuccess("The mesh was deleted. Its members keep their configuration.");
      navigate("/config/halow");
    },
  });

  const problems = useMemo(() => (draft ? meshDraftProblems(draft) : []), [draft]);
  const warnings = useMemo(() => (draft ? meshDraftWarnings(draft) : []), [draft]);

  if (mesh.isPending || (!base && !mesh.isError)) return <Loading label="Loading the mesh…" />;
  if (mesh.isError && !base) return <ErrorAlert error={mesh.error} onRetry={() => void mesh.refetch()} />;
  if (!base || !draft || !mesh.data) return <Loading />;
  const m = mesh.data;
  const previewStale = preview !== null && preview.doc !== canonical(meshDraftToDoc(draft));
  const applyBlocked = dirty ? "Save your edits first: Apply puts the saved revision on the units" : m.status === "applying" ? "A job is applying the mesh now" : m.status === "applied" ? "The units already run this revision" : m.plan.problems.length ? "The plan has problems" : null;

  const confirmDelete = () =>
    modals.openConfirmModal({
      title: `Delete mesh "${m.name}"?`,
      children: <Text size="sm">Its {m.members} member(s) keep their configuration and stay in the mesh as they are; the server stops planning it.</Text>,
      labels: { confirm: "Delete mesh", cancel: "Cancel" },
      confirmProps: { color: "red" },
      onConfirm: () => remove.mutate(),
    });

  return (
    <Stack gap="md" pb={dirty ? 80 : 0}>
      <PageHeader
        back={{ to: "/config/halow", label: "HaLow networks and meshes" }}
        title={name}
        badges={
          <Group gap={6}>
            <MeshStatusBadge status={m.status} />
            {m.jobId && (
              <Badge component={Link} to={`/jobs/${m.jobId}`} variant="outline" tt="none" style={{ cursor: "pointer" }}>
                job #{m.jobId}
              </Badge>
            )}
          </Group>
        }
        subtitle={
          <>
            {description ? `${description} ` : ""}Revision {m.rev}
            {m.appliedRev === null ? ", never applied" : m.appliedRev === m.rev ? ", applied" : `, the units run revision ${m.appliedRev}`} · saved <RelativeTime value={m.updatedAt} />.
          </>
        }
        actions={
          canEdit ? (
            <>
              <Button variant="default" leftSection={<IconPencil size={16} />} onClick={() => setNaming(true)}>
                Name
              </Button>
              <Tooltip label={applyBlocked ?? ""} disabled={!applyBlocked} withArrow multiline w={260}>
                <Button color="teal" leftSection={<IconPlayerPlay size={16} />} disabled={!!applyBlocked} onClick={() => setApplying(true)}>
                  Apply…
                </Button>
              </Tooltip>
              <Button variant="light" color="red" leftSection={<IconTrash size={16} />} onClick={confirmDelete} loading={remove.isPending}>
                Delete
              </Button>
            </>
          ) : undefined
        }
      />
      {!canEdit && <InfoAlert>You can look at the mesh and its live view; admins change and apply it{" "}(operators may move a point to another gateway on the Live tab).</InfoAlert>}
      {conflict !== null && (
        <Alert color="orange" variant="light" icon={<IconAlertTriangle size={18} />} title="Someone saved this mesh first, reload">
          <Stack gap="xs">
            <Text size="sm">The mesh changed{conflict ? ` (revision ${conflict})` : ""} since you opened it, so your draft was not saved. Reload to start from the newest revision; your edits will be lost.</Text>
            <Group>
              <Button size="xs" color="orange" onClick={() => void reload()}>
                Reload (discard my edits)
              </Button>
            </Group>
          </Stack>
        </Alert>
      )}
      {remote !== null && conflict === null && (
        <Alert color="yellow" variant="light" icon={<IconAlertTriangle size={18} />} title="Saved by someone else while you were editing">
          <Group justify="space-between">
            <Text size="sm">Revision {remote} arrived. Saving your draft will be refused.</Text>
            <Button size="xs" variant="light" color="yellow" onClick={() => void reload()}>
              Reload (discard my edits)
            </Button>
          </Group>
        </Alert>
      )}
      {canEdit && !dirty && m.status === "changed" && (
        <Alert color="blue" variant="light" icon={<IconPlayerPlay size={18} />} title={`Revision ${m.rev} isn't on the units yet`}>
          <Group justify="space-between" wrap="wrap">
            <Text size="sm">{m.appliedRev === null ? "The mesh was never applied." : `The units run revision ${m.appliedRev}.`} Look at the plan, then Apply.</Text>
            <Button size="xs" color="teal" onClick={() => setApplying(true)} disabled={m.plan.problems.length > 0}>
              Apply…
            </Button>
          </Group>
        </Alert>
      )}
      {m.status === "failed" && m.jobId && (
        <Alert color="red" variant="light" icon={<IconAlertTriangle size={18} />} title="The last apply failed">
          <Text size="sm">
            Every unit went back by itself. See{" "}
            <Anchor component={Link} to={`/jobs/${m.jobId}`}>
              job #{m.jobId}
            </Anchor>{" "}
            for why, fix the mesh, then Apply again.
          </Text>
        </Alert>
      )}

      <Tabs value={tab} onChange={(t) => navigate(`/config/meshes/${id}${t && t !== "settings" ? `/${t}` : ""}`)} keepMounted={false}>
        <Tabs.List mb="md">
          <Tabs.Tab value="settings" leftSection={<IconSettings size={16} />}>
            Settings
          </Tabs.Tab>
          <Tabs.Tab value="members" leftSection={<IconUsersGroup size={16} />}>
            Members ({draft.members.length})
          </Tabs.Tab>
          <Tabs.Tab value="plan" leftSection={<IconListDetails size={16} />}>
            Plan
          </Tabs.Tab>
          <Tabs.Tab value="live" leftSection={<IconActivity size={16} />}>
            Live
          </Tabs.Tab>
        </Tabs.List>
        <Paper withBorder radius="md" p="md">
          <Tabs.Panel value="settings">
            <MeshSettings draft={draft} onChange={setDraft} canEdit={canEdit} hasStored={m.doc.pass !== null} />
          </Tabs.Panel>
          <Tabs.Panel value="members">
            {nodes.isError ? <ErrorAlert error={nodes.error} title="The HaLow units didn't load" /> : <MeshMembers draft={draft} onChange={setDraft} canEdit={canEdit} nodes={nodes.data ?? []} otherMesh={otherMesh} />}
          </Tabs.Panel>
          <Tabs.Panel value="plan">
            <Stack gap="sm">
              {dirty && canEdit ? (
                <>
                  <Group justify="space-between" wrap="wrap">
                    <Text size="sm" c="dimmed">
                      Your draft isn't saved: preview what the server would plan for it.
                    </Text>
                    <Button variant="default" onClick={() => planDraft.mutate(draft)} loading={planDraft.isPending}>
                      {preview ? "Preview again" : "Preview the plan"}
                    </Button>
                  </Group>
                  {preview && (
                    <>
                      {previewStale && <Text size="sm" c="orange">The draft changed since this preview.</Text>}
                      <MeshPlanView plan={preview.plan} />
                    </>
                  )}
                </>
              ) : (
                <>
                  <Text size="sm" c="dimmed">
                    The plan of revision {m.rev}: what Apply sends to each unit.
                  </Text>
                  <MeshPlanView plan={m.plan} />
                </>
              )}
            </Stack>
          </Tabs.Panel>
          <Tabs.Panel value="live">
            <MeshLiveView meshId={id} />
          </Tabs.Panel>
        </Paper>
      </Tabs>

      {dirty && canEdit && (
        <Box style={{ position: "sticky", bottom: 0, zIndex: 50 }}>
          <Paper withBorder shadow="md" radius="md" p="sm">
            <Stack gap={6}>
              {(problems.length > 0 || warnings.length > 0) && (
                <>
                  <ProblemList items={problems} />
                  <ProblemList items={warnings} color="orange" />
                </>
              )}
              <Group justify="space-between" wrap="wrap" gap="sm">
                <Text size="sm" fw={600}>
                  Unsaved changes
                </Text>
                <Group gap="xs">
                  <Button
                    variant="default"
                    onClick={() => {
                      setDraft(base.draft);
                      setName(base.name);
                      setDescription(base.description);
                      setPreview(null);
                    }}
                  >
                    Discard
                  </Button>
                  <Button
                    variant="default"
                    onClick={() => {
                      navigate(`/config/meshes/${id}/plan`);
                      planDraft.mutate(draft);
                    }}
                    loading={planDraft.isPending}
                  >
                    Preview the plan
                  </Button>
                  <Button leftSection={<IconDeviceFloppy size={16} />} onClick={() => save.mutate()} loading={save.isPending} disabled={problems.length > 0 || !name.trim()}>
                    Save
                  </Button>
                </Group>
              </Group>
            </Stack>
          </Paper>
        </Box>
      )}

      {naming && (
        <Modal opened onClose={() => setNaming(false)} title="Name and description">
          <Stack gap="sm">
            <TextInput label="Name" value={name} onChange={(e) => setName(e.currentTarget.value)} maxLength={60} data-autofocus />
            <Textarea label="Description" value={description} onChange={(e) => setDescription(e.currentTarget.value)} maxLength={500} autosize minRows={2} />
            <Group justify="flex-end">
              <Button onClick={() => setNaming(false)}>OK</Button>
            </Group>
          </Stack>
        </Modal>
      )}
      {applying && (
        <MeshApplyDialog
          meshId={id}
          rev={m.rev}
          plan={m.plan}
          onClose={() => setApplying(false)}
          onDone={(jobId) => {
            void qc.invalidateQueries({ queryKey: cfgKeys.mesh(id) });
            void qc.invalidateQueries({ queryKey: cfgKeys.meshes });
            void qc.invalidateQueries({ queryKey: ["jobs"] });
            if (jobId) notifySuccess("The mesh job started: points first, then the gateways.", "Applying the mesh");
            else notifySuccess("Every member already runs this revision: the mesh is applied.", "Nothing to change");
          }}
        />
      )}
    </Stack>
  );
}
