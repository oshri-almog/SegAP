/*
 * The device's configuration: structured editors over a draft, a raw JSON view, and the revision history.
 * "Save to phone" (or router) sends the draft with the revision it was based on: the device refuses with 409 when
 * its config changed meanwhile, or with 400 and its own list of problems; a 400 of the server's own checks is titled
 * as the server's. A router (P5) shows its router fields (bands, 5 GHz width, uplinks, location, storage) and hides
 * the Android-only ones.
 */
import { Alert, Anchor, Badge, Box, Button, Group, JsonInput, Modal, Paper, Stack, Switch, Tabs, Text, TextInput, Tooltip } from "@mantine/core";
import { modals } from "@mantine/modals";
import { IconAlertTriangle, IconDeviceFloppy, IconEye, IconLock, IconPlayerPlay, IconRefresh, IconShieldLock, IconStack3, IconTopologyRing3 } from "@tabler/icons-react";
import type { DeviceSetState, DeviceSummary } from "@segap/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router";
import { ApiError, api, seg } from "../../api/client";
import { invalidRefusedBy, notifyError, notifySuccess, refusalProblems } from "../../api/errors";
import { fetchDeviceRevision, qk, useDevice, useDeviceConfig, useDeviceHistory } from "../../api/hooks";
import { useRole } from "../../auth/roles";
import { ConfigHistory, type HistoryRevision, rollbackComment, shortRev } from "../../components/ConfigHistory";
import { DiffView } from "../../components/DiffView";
import { ErrorAlert, InfoAlert, Loading, RelativeTime } from "../../components/common";
import { isObj, jsonEqual } from "../../lib/json";
import { espContext } from "../../lib/esp32";
import { type PhoneConfig, allProblems, readPhoneConfig } from "../../lib/phoneConfig";
import { parseDeviceTelemetry } from "../../lib/telemetry";
import { deviceNoun, isRouter } from "../../components/deviceType";
import { Esp32Editor } from "./config/Esp32Editor";
import { BlockedEditor, FixedIpsEditor } from "./config/FixedIpsEditor";
import { NetworksEditor } from "./config/NetworksEditor";
import { ProfilesEditor } from "./config/ProfilesEditor";
import { RouterEditor } from "./config/RouterEditor";
import { type ManagedItems, Problems, managedItems } from "./config/shared";
import { UsbLinksEditor } from "./config/UsbLinksEditor";
import { AddressPlanLine } from "../addressing/AddressPlanLine";

interface Base {
  rev: string;
  config: PhoneConfig;
  source: string;
  createdAt: string;
}

/** Keys the server manages, never edited per device: the access policy's share and the address plan's block. */
const MANAGED_KEYS = ["acl", "addressing"] as const;

/** [next] with the managed keys of [from], so editing the JSON never changes them. */
function withManaged(next: PhoneConfig, from: PhoneConfig): PhoneConfig {
  const out: PhoneConfig = { ...next };
  for (const k of MANAGED_KEYS) {
    if (from[k] !== undefined) out[k] = from[k];
    else delete out[k];
  }
  return out;
}

/** `addressing` is the device's block of the address plan: shown, never edited here. */
export function AddressingNote({ config }: { config: PhoneConfig }) {
  const a = config["addressing"];
  const block = isObj(a) && typeof a["block"] === "string" ? a["block"] : null;
  return (
    <Text size="xs" c="dimmed">
      <IconTopologyRing3 size={12} style={{ verticalAlign: "-2px" }} /> {block ? `addressing: block ${block} from the address plan. ` : "No block from the address plan here. "}
      The <code>addressing</code> key is managed by the{" "}
      <Anchor component={Link} to="/address-plan" size="xs">
        address plan
      </Anchor>
      : it is read-only here, and saving keeps it as the plan set it.
    </Text>
  );
}

/** The items a config set put on the device: locked in the editors, changed only in the set. */
export function SetNote({ managed }: { managed: ManagedItems }) {
  const n = managed.profiles.size + managed.networks.size + managed.blocked.size + managed.fixed.size;
  return (
    <Text size="xs" c="dimmed">
      <IconStack3 size={12} style={{ verticalAlign: "-2px" }} /> {n} item{n === 1 ? "" : "s"} here come{n === 1 ? "s" : ""} from the config set{" "}
      {managed.setId ? (
        <Anchor component={Link} to={`/config/sets/${managed.setId}`} size="xs">
          {managed.setName}
        </Anchor>
      ) : (
        managed.setName
      )}{" "}
      (marked "From set"): they are read-only here, and saving keeps them as the set says.
    </Text>
  );
}

/** `acl` is the device's share of the access policy: shown, never edited here. */
export function AclNote({ config }: { config: PhoneConfig }) {
  const acl = config["acl"];
  const rules = isObj(acl) && Array.isArray(acl["rules"]) ? acl["rules"].length : null;
  return (
    <Text size="xs" c="dimmed">
      <IconShieldLock size={12} style={{ verticalAlign: "-2px" }} /> {rules === null ? "No access rules from the access policy here. " : `acl: ${rules} access rule${rules === 1 ? "" : "s"} from the access policy. `}
      The <code>acl</code> key is managed by the{" "}
      <Anchor component={Link} to="/policy" size="xs">
        Access policy
      </Anchor>{" "}
      page: it is read-only here, and saving keeps it as the policy set it.
    </Text>
  );
}

function RawJsonEditor({ draft, onChange, readOnly, router }: { draft: PhoneConfig; onChange: (c: PhoneConfig) => void; readOnly: boolean; router: boolean }) {
  const pretty = useMemo(() => JSON.stringify(draft, null, 2), [draft]);
  const [text, setText] = useState(pretty);
  const [error, setError] = useState<string | null>(null);
  const editing = text !== pretty;
  // Follow edits made in the other editors while this text is untouched.
  useEffect(() => {
    if (!editing) setText(pretty);
  }, [pretty]);

  const apply = () => {
    try {
      const parsed: unknown = JSON.parse(text);
      if (!isObj(parsed)) throw new Error("The configuration must be a JSON object");
      const next = withManaged(readPhoneConfig(parsed), draft);
      setError(null);
      onChange(next);
      setText(JSON.stringify(next, null, 2));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <Stack gap="sm">
      <Text size="sm" c="dimmed">
        The configuration as {router ? "SegAP on the router" : "the app"} stores it (config.json).{" "}
        {readOnly ? "" : `Edit it here and apply it to the draft; missing fields get ${router ? "SegAP's" : "the app's"} defaults.`}
      </Text>
      <AclNote config={draft} />
      <AddressingNote config={draft} />
      <JsonInput
        value={text}
        onChange={(v) => {
          setText(v);
          setError(null);
        }}
        validationError="Not valid JSON"
        formatOnBlur={false}
        autosize
        minRows={16}
        maxRows={40}
        readOnly={readOnly}
        error={error}
        styles={{ input: { fontFamily: "var(--mantine-font-family-monospace)", fontSize: 12 } }}
      />
      {!readOnly && (
        <Group justify="flex-end">
          <Button variant="default" disabled={!editing} onClick={() => setText(pretty)}>
            Revert text
          </Button>
          <Button disabled={!editing} onClick={apply}>
            Apply JSON to draft
          </Button>
        </Group>
      )}
    </Stack>
  );
}

function SaveDialog({
  base,
  draft,
  problems,
  onClose,
  onSave,
  saving,
  noun,
  esp,
}: {
  base: Base;
  draft: PhoneConfig;
  problems: string[];
  onClose: () => void;
  onSave: (comment: string) => void;
  saving: boolean;
  noun: "phone" | "router";
  esp: boolean;
}) {
  const [comment, setComment] = useState("");
  return (
    <Modal opened onClose={onClose} title={`Save the configuration to the ${noun}`} size="xl">
      <Stack gap="md">
        {problems.length > 0 && (
          <Problems title={noun === "router" ? "The router will probably refuse this" : "The app will probably refuse this"} problems={problems} />
        )}
        <DiffView before={base.config} after={draft} beforeLabel={`${noun} (${shortRev(base.rev)})`} afterLabel="your draft" />
        <TextInput label="Comment (optional)" placeholder="What and why" value={comment} onChange={(e) => setComment(e.currentTarget.value)} maxLength={500} data-autofocus />
        <Text size="xs" c="dimmed">
          {esp
            ? "SegAP applies it now. Radios and HaLow boards whose settings changed restart, one after the other, about 15 seconds each. A change that cuts SegAP off from this server goes back by itself."
            : noun === "router"
            ? "The router applies it as if it were saved in LuCI: SegAP's Wi-Fi restarts only when the change needs it."
            : "The phone applies it as if it were saved in the app: a running hotspot restarts only when the app would restart it."}
        </Text>
        <Group justify="flex-end">
          <Button variant="default" onClick={onClose}>
            Cancel
          </Button>
          <Button color={problems.length > 0 ? "orange" : undefined} leftSection={<IconDeviceFloppy size={16} />} loading={saving} onClick={() => onSave(comment.trim())}>
            {problems.length > 0 ? "Send anyway" : `Save to ${noun}`}
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
}

export function DeviceConfigTab({ device }: { device: DeviceSummary }) {
  const { isOperator, isAdmin } = useRole();
  const qc = useQueryClient();
  const [secrets, setSecrets] = useState(false);
  const cfg = useDeviceConfig(device.id, secrets);
  const detail = useDevice(device.id);
  const history = useDeviceHistory(device.id);
  // the device's config set (the same query as api/configSets' useDeviceSetState, kept here so the device pages
  // don't load Global config's hooks): a server without it answers 404, and nothing is locked
  const setState = useQuery({
    queryKey: ["devices", "config-set", device.id],
    queryFn: () => api.get<{ state: DeviceSetState }>(`/devices/${seg(device.id)}/config-set`),
    select: (r) => r.state,
    retry: false,
    refetchInterval: 60_000,
  });
  const managed = useMemo(() => managedItems(setState.data), [setState.data]);
  const tel = useMemo(() => parseDeviceTelemetry(detail.data?.telemetry), [detail.data?.telemetry]);
  const clients = tel.clients;
  const esp = useMemo(() => espContext(device, tel, detail.data?.telemetry), [device, tel, detail.data?.telemetry]);
  const facts = esp?.board.carriers ? esp.facts : null;
  const noun = deviceNoun(device);
  const router = isRouter(device);

  const [base, setBase] = useState<Base | null>(null);
  const [draft, setDraft] = useState<PhoneConfig | null>(null);
  const [remote, setRemote] = useState<Base | null>(null);
  const [conflict, setConflict] = useState<string | null>(null);
  // a save the server's own checks or the phone refused: who, and the problems (or the message)
  const [refusal, setRefusal] = useState<{ title: string; problems: string[] } | null>(null);
  const [reviewing, setReviewing] = useState(false);
  // a link may name the tab (?tab=hardware)
  const [section, setSection] = useState<string | null>(() => new URLSearchParams(window.location.search).get("tab") ?? "profiles");
  // The phone saved the config but its running hotspot still needs "Apply changes".
  const [needsApply, setNeedsApply] = useState(false);

  const dirty = !!(base && draft && !jsonEqual(base.config, draft));
  const readOnly = !isOperator;

  // Take the server's config as the base; while there are unsaved edits, only note that it changed.
  useEffect(() => {
    if (!cfg.data) return;
    const incoming: Base = { rev: cfg.data.rev, config: readPhoneConfig(cfg.data.config), source: cfg.data.source, createdAt: cfg.data.createdAt };
    if (!base || !dirty || base.rev === incoming.rev) {
      if (!dirty) {
        setBase(incoming);
        setDraft(incoming.config);
        setRemote(null);
      }
    } else {
      setRemote(incoming);
    }
  }, [cfg.data]);

  const reload = async () => {
    setConflict(null);
    setRefusal(null);
    setRemote(null);
    const r = await cfg.refetch();
    if (r.data) {
      const incoming: Base = { rev: r.data.rev, config: readPhoneConfig(r.data.config), source: r.data.source, createdAt: r.data.createdAt };
      setBase(incoming);
      setDraft(incoming.config);
    }
  };

  const invalidate = () => {
    void qc.invalidateQueries({ queryKey: qk.deviceConfigAll(device.id) });
    void qc.invalidateQueries({ queryKey: qk.deviceHistory(device.id) });
    void qc.invalidateQueries({ queryKey: qk.device(device.id) });
  };

  const save = useMutation({
    mutationFn: (comment: string) =>
      api.put<{ rev: string; applied: boolean }>(`/devices/${seg(device.id)}/config`, {
        config: draft,
        baseRev: base!.rev,
        comment: comment || undefined,
      }),
    meta: { silent: true },
    onSuccess: (r) => {
      setReviewing(false);
      setConflict(null);
      setRefusal(null);
      setRemote(null);
      if (draft) setBase({ rev: r.rev, config: draft, source: "server", createdAt: new Date().toISOString() });
      setNeedsApply(!r.applied);
      notifySuccess(
        r.applied ? `Saved and applied on the ${noun}.` : `Saved on the ${noun}. The running hotspot keeps its old settings until you apply them (Apply now).`,
        "Configuration saved",
      );
      invalidate();
    },
    onError: (e) => {
      setReviewing(false);
      if (e instanceof ApiError && e.status === 409) {
        const rev = isObj(e.details) && typeof e.details["rev"] === "string" ? e.details["rev"] : "";
        setConflict(rev || "newer");
      } else if (e instanceof ApiError && e.code === "invalid") {
        // the app's refusal the server passes on, else the server's own checks
        const byPhone = invalidRefusedBy(e) === "phone";
        setRefusal({ title: byPhone ? `The ${noun} refused the configuration` : "The server rejected the configuration", problems: refusalProblems(e) });
      } else notifyError(e, "Not saved");
    },
  });

  // by the row's id (its rev repeats after a rollback); the comment names the content rolled back to
  const rollback = useMutation({
    mutationFn: (v: { r: HistoryRevision; comment: string }) =>
      api.post<{ rev: string; applied: boolean }>(`/devices/${seg(device.id)}/config/rollback`, {
        rev: v.r.id,
        comment: rollbackComment(v.r.rev, v.comment),
      }),
    onSuccess: (r) => {
      setNeedsApply(!r.applied);
      notifySuccess(`Rolled back to revision ${shortRev(r.rev)}.${r.applied ? "" : " The running hotspot needs Apply now to use it."}`);
      void reload();
      invalidate();
    },
  });

  // On a running hotspot the phone treats "start" as the app's "Apply changes".
  const apply = useMutation({
    mutationFn: () => api.post<{ state: string }>(`/devices/${seg(device.id)}/hotspot`, { action: "start" }),
    onSuccess: (r) => {
      setNeedsApply(false);
      notifySuccess(`Changes applied: the hotspot is ${r.state.toLowerCase()}.`);
      void qc.invalidateQueries({ queryKey: qk.device(device.id) });
    },
  });
  const confirmApply = () =>
    modals.openConfirmModal({
      title: "Apply the changes now?",
      children: <Text size="sm">The hotspot restarts with the saved settings. Connected devices drop off for a moment and reconnect.</Text>,
      labels: { confirm: "Apply now", cancel: "Cancel" },
      onConfirm: () => apply.mutate(),
    });

  const newProblems = useMemo(() => {
    if (!draft || !base || !dirty) return [];
    const old = new Set(allProblems(base.config, device.platform, facts));
    return allProblems(draft, device.platform, facts).filter((p) => !old.has(p));
  }, [draft, base, dirty, device.platform, facts]);

  if (cfg.isPending && !base) return <Loading label="Loading the configuration…" />;
  if (cfg.isError && !base) return <ErrorAlert error={cfg.error} onRetry={() => void cfg.refetch()} />;
  if (!base || !draft) return <Loading />;

  const props = { config: draft, onChange: setDraft, readOnly, router, uplinks: tel.uplinks, managed, esp };

  return (
    <Stack gap="md" pb={dirty ? 80 : 0}>
      <Group justify="space-between" wrap="wrap">
        <Group gap="xs">
          <Text size="sm" c="dimmed">
            Revision
          </Text>
          <Badge variant="light" ff="monospace">
            {shortRev(base.rev)}
          </Badge>
          <Text size="sm" c="dimmed">
            from the {base.source === "device" ? noun : "server"}, <RelativeTime value={base.createdAt} />
          </Text>
        </Group>
        <Group gap="sm">
          {isAdmin && (
            <Tooltip label={dirty ? "Save or discard your edits first" : "Load the configuration with its passwords"} withArrow>
              <Switch
                label="Show secrets"
                checked={secrets}
                disabled={dirty}
                onChange={(e) => setSecrets(e.currentTarget.checked)}
                thumbIcon={secrets ? <IconEye size={10} /> : <IconLock size={10} />}
              />
            </Tooltip>
          )}
          <Button variant="default" size="xs" leftSection={<IconRefresh size={14} />} onClick={() => void reload()} loading={cfg.isFetching} disabled={dirty}>
            Reload
          </Button>
        </Group>
      </Group>

      {readOnly && <InfoAlert>You can look at the configuration; operators and admins can change it.</InfoAlert>}
      {draft["acl"] !== undefined && section !== "json" && <AclNote config={draft} />}
      {draft["addressing"] !== undefined && section !== "json" && <AddressingNote config={draft} />}
      {managed && section !== "json" && <SetNote managed={managed} />}
      {!device.online && isOperator && (
        <InfoAlert color="gray" title={`The ${noun} is offline`}>
          This is its last known configuration. Saving needs the {noun} connected.
        </InfoAlert>
      )}
      {conflict && (
        <Alert color="orange" variant="light" icon={<IconAlertTriangle size={18} />} title={`Changed on the ${noun}, reload`}>
          <Stack gap="xs">
            <Text size="sm">
              The configuration changed on the {noun}{conflict !== "newer" ? ` (revision ${shortRev(conflict)})` : ""} since you loaded it,
              so your draft was not sent. Reload to get the {noun}'s version; your edits will be lost.
            </Text>
            <Group>
              <Button size="xs" color="orange" onClick={() => void reload()}>
                Reload (discard my edits)
              </Button>
            </Group>
          </Stack>
        </Alert>
      )}
      {remote && !conflict && (
        <Alert color="yellow" variant="light" icon={<IconAlertTriangle size={18} />} title={`Changed on the ${noun} while you were editing`}>
          <Stack gap="xs">
            <Text size="sm">
              Revision {shortRev(remote.rev)} arrived. Saving your draft will be refused; reload to start from the new version.
            </Text>
            <Group>
              <Button size="xs" variant="light" color="yellow" onClick={() => void reload()}>
                Reload (discard my edits)
              </Button>
            </Group>
          </Stack>
        </Alert>
      )}
      {refusal && <Problems title={refusal.title} problems={refusal.problems} />}
      {needsApply && (
        <Alert color="yellow" variant="light" icon={<IconAlertTriangle size={18} />} title="Saved, not applied yet" withCloseButton onClose={() => setNeedsApply(false)}>
          <Stack gap="xs">
            <Text size="sm">
              The {noun} saved the configuration, but its running hotspot still uses the old settings (like "Apply changes" in the app).
            </Text>
            {isOperator && (
              <Group>
                <Button size="xs" leftSection={<IconPlayerPlay size={14} />} onClick={confirmApply} loading={apply.isPending} disabled={!device.online}>
                  Apply now
                </Button>
              </Group>
            )}
          </Stack>
        </Alert>
      )}

      <Tabs value={section} onChange={setSection} variant="pills" radius="md" keepMounted={false}>
        <Tabs.List mb="md">
          <Tabs.Tab value="profiles">Hotspot profiles</Tabs.Tab>
          <Tabs.Tab value="networks">Networks ({draft.groups.length})</Tabs.Tab>
          <Tabs.Tab value="fixed">Fixed IPs ({draft.staticLeases.length})</Tabs.Tab>
          <Tabs.Tab value="blocked">Blocked ({draft.blockedMacs.length})</Tabs.Tab>
          <Tabs.Tab value="usb">USB links ({draft.usbLinks.length})</Tabs.Tab>
          {esp ? <Tabs.Tab value="hardware">Hardware</Tabs.Tab> : router && <Tabs.Tab value="router">Router</Tabs.Tab>}
          <Tabs.Tab value="json">JSON</Tabs.Tab>
          <Tabs.Tab value="history">History</Tabs.Tab>
        </Tabs.List>
        <Paper withBorder radius="md" p="md">
          <Tabs.Panel value="profiles">
            <ProfilesEditor {...props} auto24={device.auto24} />
          </Tabs.Panel>
          <Tabs.Panel value="networks">
            <Stack gap="sm">
              <AddressPlanLine deviceId={device.id} config={draft} editor />
              <NetworksEditor {...props} />
            </Stack>
          </Tabs.Panel>
          <Tabs.Panel value="fixed">
            <FixedIpsEditor {...props} clients={clients} />
          </Tabs.Panel>
          <Tabs.Panel value="blocked">
            <BlockedEditor {...props} clients={clients} />
          </Tabs.Panel>
          <Tabs.Panel value="usb">
            <UsbLinksEditor {...props} />
          </Tabs.Panel>
          {esp && (
            <Tabs.Panel value="hardware">
              <Esp32Editor {...props} esp={esp} />
            </Tabs.Panel>
          )}
          {router && !esp && (
            <Tabs.Panel value="router">
              <RouterEditor {...props} />
            </Tabs.Panel>
          )}
          <Tabs.Panel value="json">
            <RawJsonEditor draft={draft} onChange={setDraft} readOnly={readOnly} router={router} />
          </Tabs.Panel>
          <Tabs.Panel value="history">
            <ConfigHistory
              keyPrefix={["devices", "revision", device.id, secrets]}
              revisions={history.data}
              loading={history.isPending}
              error={history.error}
              loadRevision={(key) => fetchDeviceRevision(device.id, key, secrets)}
              current={{ rev: base.rev, config: base.config }}
              canRollback={isOperator && device.online}
              rollbackHint={esp ? "SegAP applies it at once; what cuts it off goes back by itself." : router ? "The router applies it like a save in LuCI." : "The phone applies it like a save in the app."}
              onRollback={(r, comment) => rollback.mutate({ r, comment })}
              sourceLabel={(s) => (s === "device" ? noun : s)}
            />
          </Tabs.Panel>
        </Paper>
      </Tabs>

      {dirty && !readOnly && (
        <Box style={{ position: "sticky", bottom: 0, zIndex: 50 }}>
          <Paper withBorder shadow="md" radius="md" p="sm">
            <Group justify="space-between" wrap="wrap" gap="sm">
              <Group gap="xs">
                <Text size="sm" fw={600}>
                  Unsaved changes
                </Text>
                {newProblems.length > 0 && (
                  <Tooltip label={newProblems.slice(0, 6).join("\n")} multiline maw={480} withArrow style={{ whiteSpace: "pre-line" }}>
                    <Badge color="orange" variant="light" leftSection={<IconAlertTriangle size={12} />}>
                      {newProblems.length} problem{newProblems.length === 1 ? "" : "s"}
                    </Badge>
                  </Tooltip>
                )}
              </Group>
              <Group gap="xs">
                <Button
                  variant="default"
                  onClick={() => {
                    setDraft(base.config);
                    setRefusal(null);
                  }}
                >
                  Discard
                </Button>
                <Tooltip label={`The ${noun} is offline`} disabled={device.online} withArrow>
                  <Button leftSection={<IconDeviceFloppy size={16} />} onClick={() => setReviewing(true)} disabled={!device.online}>
                    Review and save
                  </Button>
                </Tooltip>
              </Group>
            </Group>
          </Paper>
        </Box>
      )}
      {reviewing && (
        <SaveDialog base={base} draft={draft} problems={newProblems} saving={save.isPending} onClose={() => setReviewing(false)} onSave={(c) => save.mutate(c)} noun={noun} esp={!!esp} />
      )}
    </Stack>
  );
}
