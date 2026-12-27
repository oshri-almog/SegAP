/*
 * One config set (GET /config-sets/:id): its hotspot profiles, networks, client controls, schedules, radio and app
 * defaults, HaLow unit defaults, who follows it and its history. Admins edit a draft: Review changes asks the server
 * what saving would do on each device and unit (POST /check), then Save and apply stores a new revision with the
 * revision the edit started from (409 when someone saved first: reload) and sends it to every member. The draft is
 * checked with the shared schema before it goes. Everyone else reads; operators also Sync now (Members).
 */
import { Alert, Badge, Box, Button, Group, Modal, Paper, Stack, Tabs, Text, TextInput, Textarea, Tooltip } from "@mantine/core";
import {
  IconAdjustments, IconAlertTriangle, IconBan, IconCalendarTime, IconChecklist, IconDevices, IconHistory, IconPencil, IconRouter, IconWifi, IconX,
} from "@tabler/icons-react";
import type { ConfigSetSyncResult, ConfigSetView } from "@segap/shared";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { useNavigate, useParams } from "react-router";
import { ApiError, api, seg } from "../../api/client";
import { notifyError, notifySuccess } from "../../api/errors";
import { cfgKeys, useConfigSet } from "../../api/configSets";
import { useRole } from "../../auth/roles";
import { ErrorAlert, InfoAlert, Loading, PageHeader, RelativeTime, SectionCard } from "../../components/common";
import { isObj } from "../../lib/json";
import { type SetDraft, docCounts, docToDraft, draftProblems, draftToDoc, sameDraft } from "../../lib/configSets";
import { ProblemList, StatusCounts, SyncResultView } from "./parts";
import { ClientsTab } from "./set/ClientsTab";
import { DefaultsTab } from "./set/DefaultsTab";
import { HalowTab } from "./set/HalowTab";
import { HistoryTab } from "./set/HistoryTab";
import { MembersTab } from "./set/MembersTab";
import { NetworksTab } from "./set/NetworksTab";
import { ProfilesTab } from "./set/ProfilesTab";
import { ReviewDialog } from "./set/ReviewDialog";
import { SchedulesTab } from "./set/SchedulesTab";

const TABS = ["profiles", "networks", "clients", "schedules", "defaults", "halow", "members", "history"] as const;
type Tab = (typeof TABS)[number];

interface Base {
  rev: number;
  name: string;
  description: string;
  draft: SetDraft;
}

const baseOf = (v: ConfigSetView): Base => ({ rev: v.rev, name: v.name, description: v.description, draft: docToDraft(v.doc) });

function NameModal({ name, description, onClose, onDone }: { name: string; description: string; onClose: () => void; onDone: (n: string, d: string) => void }) {
  const [n, setN] = useState(name);
  const [d, setD] = useState(description);
  return (
    <Modal opened onClose={onClose} title="Name and description">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (n.trim()) onDone(n.trim(), d.trim());
        }}
      >
        <Stack gap="sm">
          <TextInput label="Name" value={n} onChange={(e) => setN(e.currentTarget.value)} maxLength={60} required data-autofocus />
          <Textarea label="Description" value={d} onChange={(e) => setD(e.currentTarget.value)} maxLength={500} autosize minRows={2} />
          <Text size="xs" c="dimmed">
            Goes into the draft: saved with Save and apply.
          </Text>
          <Group justify="flex-end">
            <Button variant="default" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={!n.trim()}>
              OK
            </Button>
          </Group>
        </Stack>
      </form>
    </Modal>
  );
}

export function ConfigSetPage() {
  const { id = "", tab: tabParam } = useParams();
  const tab: Tab = (TABS as readonly string[]).includes(tabParam ?? "") ? (tabParam as Tab) : "profiles";
  const navigate = useNavigate();
  const qc = useQueryClient();
  const { isAdmin } = useRole();
  const view = useConfigSet(id);

  const [base, setBase] = useState<Base | null>(null);
  const [draft, setDraft] = useState<SetDraft | null>(null);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [remote, setRemote] = useState<number | null>(null);
  const [conflict, setConflict] = useState<number | null>(null);
  const [reviewing, setReviewing] = useState(false);
  const [naming, setNaming] = useState(false);
  const [synced, setSynced] = useState<{ title: string; result: ConfigSetSyncResult } | null>(null);
  const [showProblems, setShowProblems] = useState(false);

  const dirty = !!(base && draft && (!sameDraft(base.draft, draft) || name !== base.name || description !== base.description));
  const canEdit = isAdmin;

  const take = (v: ConfigSetView) => {
    const b = baseOf(v);
    setBase(b);
    setDraft(b.draft);
    setName(b.name);
    setDescription(b.description);
    setRemote(null);
    setConflict(null);
  };

  // the server's set is the base; while there are unsaved edits, only note that a newer revision arrived
  useEffect(() => {
    const v = view.data;
    if (!v) return;
    if (!base || base.rev === v.rev || !dirty) {
      if (!dirty && (!base || base.rev !== v.rev || base.name !== v.name)) take(v);
    } else setRemote(v.rev);
  }, [view.data]);

  const reload = async () => {
    const r = await view.refetch();
    if (r.data) take(r.data);
  };

  const afterSync = () => {
    void qc.invalidateQueries({ queryKey: cfgKeys.sets });
    void qc.invalidateQueries({ queryKey: cfgKeys.revisions(id) });
    void qc.invalidateQueries({ queryKey: cfgKeys.schedules(id) });
    void qc.invalidateQueries({ queryKey: ["devices", "config-set"] });
    void qc.invalidateQueries({ queryKey: ["nodes", "config-set"] });
  };

  const save = useMutation({
    mutationFn: (comment: string) =>
      api.put<{ set: ConfigSetView; sync: ConfigSetSyncResult }>(`/config-sets/${seg(id)}`, {
        name: name.trim(),
        description: description.trim(),
        doc: draftToDoc(draft!),
        baseRev: base!.rev,
        comment: comment || undefined,
      }),
    meta: { silent: true },
    onSuccess: (r) => {
      setReviewing(false);
      qc.setQueryData(cfgKeys.set(id), { set: r.set });
      take(r.set);
      setSynced({ title: `Saved as revision ${r.set.rev}`, result: r.sync });
      afterSync();
      notifySuccess(`Revision ${r.set.rev} is saved and on its way to the set's devices and units.`, "Config set saved");
    },
    onError: (e) => {
      setReviewing(false);
      if (e instanceof ApiError && e.status === 409) {
        setConflict(isObj(e.details) && typeof e.details["rev"] === "number" ? e.details["rev"] : 0);
      } else notifyError(e, "Not saved");
    },
  });

  const problems = useMemo(() => (draft && dirty ? draftProblems(draft) : []), [draft, dirty]);

  if (view.isPending || (!base && !view.isError)) return <Loading label="Loading the config set…" />;
  if (view.isError && !base) return <ErrorAlert error={view.error} onRetry={() => void view.refetch()} />;
  if (!base || !draft || !view.data) return <Loading />;
  const v = view.data;
  const counts = docCounts(draft);
  const tabProps = { draft, onChange: setDraft, canEdit, view: v };

  const review = () => {
    const p = draftProblems(draft);
    if (p.length) {
      setShowProblems(true);
      return;
    }
    setReviewing(true);
  };

  return (
    <Stack gap="md" pb={dirty ? 80 : 0}>
      <PageHeader
        back={{ to: "/config", label: "Global config" }}
        title={name}
        badges={
          <Group gap={6}>
            {v.isDefault && (
              <Badge variant="light" color="blue" tt="none">
                default set
              </Badge>
            )}
            <Badge variant="outline" color="gray" tt="none">
              revision {base.rev}
            </Badge>
          </Group>
        }
        subtitle={
          <>
            {description || "No description."} Saved <RelativeTime value={v.updatedAt} />
            {v.updatedBy ? ` by ${v.updatedBy.username}` : ""}.
          </>
        }
        actions={
          canEdit ? (
            <Button variant="default" leftSection={<IconPencil size={16} />} onClick={() => setNaming(true)}>
              Name
            </Button>
          ) : undefined
        }
      />
      <Group gap="md" wrap="wrap">
        <Text size="sm" c="dimmed">
          Followed by {v.devices} device{v.devices === 1 ? "" : "s"} and {v.units} unit{v.units === 1 ? "" : "s"}
          {v.isDefault ? " (every one without a set of its own or its site's)" : v.sites ? `, through ${v.sites} site${v.sites === 1 ? "" : "s"} and their own choice` : ""}.
        </Text>
        <StatusCounts counts={v.status} />
      </Group>

      {!canEdit && <InfoAlert>You can look at this set and who follows it; admins change it.</InfoAlert>}
      {conflict !== null && (
        <Alert color="orange" variant="light" icon={<IconAlertTriangle size={18} />} title="Someone saved this set first, reload">
          <Stack gap="xs">
            <Text size="sm">
              The set changed{conflict ? ` (revision ${conflict})` : ""} since you opened it, so your draft was not saved. Reload to start from the newest revision;
              your edits will be lost.
            </Text>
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
          <Stack gap="xs">
            <Text size="sm">Revision {remote} arrived. Saving your draft will be refused; reload to start from it.</Text>
            <Group>
              <Button size="xs" variant="light" color="yellow" onClick={() => void reload()}>
                Reload (discard my edits)
              </Button>
            </Group>
          </Stack>
        </Alert>
      )}
      {synced && (
        <SectionCard
          title={synced.title}
          actions={
            <Button size="xs" variant="subtle" color="gray" leftSection={<IconX size={14} />} onClick={() => setSynced(null)}>
              Close
            </Button>
          }
        >
          <SyncResultView result={synced.result} />
        </SectionCard>
      )}
      {showProblems && problems.length > 0 && (
        <Alert color="red" variant="light" icon={<IconAlertTriangle size={18} />} title="Fix these first" withCloseButton onClose={() => setShowProblems(false)}>
          <ProblemList items={problems} />
        </Alert>
      )}

      <Tabs value={tab} onChange={(t) => navigate(`/config/sets/${id}${t && t !== "profiles" ? `/${t}` : ""}`)} keepMounted={false}>
        <Tabs.List mb="md">
          <Tabs.Tab value="profiles" leftSection={<IconWifi size={16} />}>
            Hotspot profiles ({counts.profiles})
          </Tabs.Tab>
          <Tabs.Tab value="networks" leftSection={<IconRouter size={16} />}>
            Networks ({counts.networks})
          </Tabs.Tab>
          <Tabs.Tab value="clients" leftSection={<IconBan size={16} />}>
            Clients ({counts.blocked + counts.fixed})
          </Tabs.Tab>
          <Tabs.Tab value="schedules" leftSection={<IconCalendarTime size={16} />}>
            Schedules ({counts.schedules})
          </Tabs.Tab>
          <Tabs.Tab value="defaults" leftSection={<IconAdjustments size={16} />}>
            Radio & app ({counts.defaults})
          </Tabs.Tab>
          <Tabs.Tab value="halow" leftSection={<IconRouter size={16} />}>
            HaLow units ({counts.halowPaths})
          </Tabs.Tab>
          <Tabs.Tab value="members" leftSection={<IconDevices size={16} />}>
            Members ({v.members.devices.length + v.members.units.length})
          </Tabs.Tab>
          <Tabs.Tab value="history" leftSection={<IconHistory size={16} />}>
            History
          </Tabs.Tab>
        </Tabs.List>
        <Paper withBorder radius="md" p="md">
          <Tabs.Panel value="profiles">
            <ProfilesTab {...tabProps} />
          </Tabs.Panel>
          <Tabs.Panel value="networks">
            <NetworksTab {...tabProps} />
          </Tabs.Panel>
          <Tabs.Panel value="clients">
            <ClientsTab {...tabProps} />
          </Tabs.Panel>
          <Tabs.Panel value="schedules">
            <SchedulesTab {...tabProps} />
          </Tabs.Panel>
          <Tabs.Panel value="defaults">
            <DefaultsTab {...tabProps} />
          </Tabs.Panel>
          <Tabs.Panel value="halow">
            <HalowTab {...tabProps} />
          </Tabs.Panel>
          <Tabs.Panel value="members">
            <MembersTab view={v} onSynced={(r) => {
              setSynced({ title: "Sync now", result: r });
              afterSync();
              void qc.invalidateQueries({ queryKey: cfgKeys.set(id) });
            }} />
          </Tabs.Panel>
          <Tabs.Panel value="history">
            <HistoryTab
              view={v}
              current={draftToDoc(base.draft)}
              canRollback={isAdmin}
              rollbackBlocked={dirty ? "Save or discard your edits first" : null}
              onRolledBack={(set, sync) => {
                qc.setQueryData(cfgKeys.set(id), { set });
                take(set);
                setSynced({ title: `Rolled back: saved as revision ${set.rev}`, result: sync });
                afterSync();
              }}
            />
          </Tabs.Panel>
        </Paper>
      </Tabs>

      {dirty && canEdit && (
        <Box style={{ position: "sticky", bottom: 0, zIndex: 50 }}>
          <Paper withBorder shadow="md" radius="md" p="sm">
            <Group justify="space-between" wrap="wrap" gap="sm">
              <Group gap="xs">
                <Text size="sm" fw={600}>
                  Unsaved changes
                </Text>
                {problems.length > 0 && (
                  <Tooltip label={problems.slice(0, 6).join("\n")} multiline maw={480} withArrow style={{ whiteSpace: "pre-line" }}>
                    <Badge color="red" variant="light" leftSection={<IconAlertTriangle size={12} />} style={{ cursor: "pointer" }} onClick={() => setShowProblems(true)}>
                      {problems.length} to fix
                    </Badge>
                  </Tooltip>
                )}
              </Group>
              <Group gap="xs">
                <Button
                  variant="default"
                  onClick={() => {
                    setDraft(base.draft);
                    setName(base.name);
                    setDescription(base.description);
                    setShowProblems(false);
                  }}
                >
                  Discard
                </Button>
                <Button leftSection={<IconChecklist size={16} />} onClick={review}>
                  Review changes
                </Button>
              </Group>
            </Group>
          </Paper>
        </Box>
      )}

      {naming && (
        <NameModal
          name={name}
          description={description}
          onClose={() => setNaming(false)}
          onDone={(n, d) => {
            setName(n);
            setDescription(d);
            setNaming(false);
          }}
        />
      )}
      {reviewing && (
        <ReviewDialog
          setId={id}
          rev={base.rev}
          before={draftToDoc(base.draft)}
          after={draftToDoc(draft)}
          saving={save.isPending}
          canSave={canEdit}
          onClose={() => setReviewing(false)}
          onSave={(c) => save.mutate(c)}
        />
      )}
    </Stack>
  );
}
