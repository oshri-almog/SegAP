/*
 * A unit's HaLowRouter configuration (GET/POST /api/config on the board): edit it field by field (the firmware's
 * schema, NodeConfigForm) or as JSON (Advanced), review what changed by key path, check it (POST /config/check: what a
 * save sends, the guard rules it hits, the server's field checks and, on HaLowRouter 1.9, the unit's own validator),
 * and save with "apply now" or "at the next restart". A change that hits a guard rule needs each rule acknowledged and,
 * on a unit with commit-confirm (1.9, paired), goes with a revert timer: the unit goes back by itself unless the change
 * is confirmed (by the server once it reads it back, or by an operator here). Banners show a change waiting for its
 * confirm (Confirm, Revert), how the last one ended, and a change saved for the next restart.
 * History and rollback (POST /config/rollback with the row's id: the server sends that stored revision, with its
 * own passwords, as a new save). When the board could not be read now, the last stored revision is shown with
 * the server's reason (`fetchError`).
 */
import { Alert, Anchor, Badge, Box, Button, Checkbox, Group, JsonInput, List, Modal, NumberInput, Paper, Radio, Stack, Switch, Tabs, Text, TextInput, Tooltip } from "@mantine/core";
import { modals } from "@mantine/modals";
import { IconAlertTriangle, IconCheck, IconClockHour4, IconDeviceFloppy, IconEye, IconListCheck, IconLock, IconRefresh, IconRotate, IconWand, IconWifi } from "@tabler/icons-react";
import {
  CONFIRM_S_MAX, CONFIRM_S_MIN, diffConfig, guardHits, type GuardHit, type NodeConfigCheck, type NodeConfigPutResult, type NodeSummary,
} from "@segap/shared";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { Link, useNavigate } from "react-router";
import { ApiError, api, seg } from "../../api/client";
import { humanize, notifyError, notifySuccess, refusalProblems, sentence, unitSaveRefusalTitle } from "../../api/errors";
import { fetchNodeRevision, qk, useNodeConfig, useNodeHistory } from "../../api/hooks";
import { useRole } from "../../auth/roles";
import { ConfigHistory, type HistoryRevision, rollbackComment, shortRev } from "../../components/ConfigHistory";
import { DiffView } from "../../components/DiffView";
import { ErrorAlert, InfoAlert, Loading, RelativeTime } from "../../components/common";
import { formatDuration } from "../../lib/format";
import { isObj, jsonEqual } from "../../lib/json";
import { describeNetworkChange, isNetworkPath, networkChangeFromEdit } from "../../lib/jobs";
import { ownsPath } from "../../lib/esp32";
import { Problems } from "../devices/config/shared";
import { NodeConfigForm } from "./NodeConfigForm";

type ApplyMode = "now" | "reboot";
type J = Record<string, unknown>;

/** JSON.parse with a friendlier message: "line 12, column 5: Unexpected token". */
export function parseJsonObject(text: string): { value: Record<string, unknown> | null; error: string | null } {
  try {
    const v: unknown = JSON.parse(text);
    if (!isObj(v)) return { value: null, error: "The configuration must be a JSON object ({ … })." };
    return { value: v, error: null };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    const m = /position (\d+)/.exec(msg);
    if (m) {
      const pos = Number(m[1]);
      const before = text.slice(0, pos);
      const line = before.split("\n").length;
      const col = pos - before.lastIndexOf("\n");
      return { value: null, error: `Line ${line}, column ${col}: ${msg.replace(/ in JSON at position \d+.*$/, "")}` };
    }
    return { value: null, error: msg };
  }
}

export interface SaveChoice {
  apply: ApplyMode;
  comment: string;
  acknowledge: string[];
  confirmS?: number;
  autoConfirm?: boolean;
}

/**
 * The review: the diff, what the save sends, the checks, the guard rules to acknowledge, the revert timer. The guard
 * rules come from the server's check; while it has not answered (or failed), from the same rules computed here.
 */
function SaveNodeDialog({ node, before, after, baseRev, saving, guardFromServer, onClose, onSave }: {
  node: NodeSummary;
  before: J;
  after: J;
  baseRev: string | undefined;
  saving: boolean;
  /** Rules the server refused a save for (409 guard_unacknowledged), shown checked off as not acknowledged. */
  guardFromServer: GuardHit[] | null;
  onClose: () => void;
  onSave: (c: SaveChoice) => void;
}) {
  const [apply, setApply] = useState<ApplyMode>("now");
  const [comment, setComment] = useState("");
  const [acked, setAcked] = useState<Set<string>>(new Set());
  const [confirmS, setConfirmS] = useState<number | null>(null);
  const [autoConfirm, setAutoConfirm] = useState(true);
  const check = useMutation({
    mutationFn: () => api.post<NodeConfigCheck>(`/nodes/${seg(node.id)}/config/check`, { config: after, baseRev }),
    meta: { silent: true },
  });
  useEffect(() => {
    check.mutate();
  }, []);
  const local = useMemo(() => {
    const d = diffConfig(before, after);
    return guardHits(d.changed, { board: node.board, before, after });
  }, [before, after, node.board]);
  const c = check.data && Array.isArray(check.data.guard) ? check.data : null;
  const guard = guardFromServer ?? c?.guard ?? local;
  const timer = c?.confirmS ?? null;
  useEffect(() => {
    if (timer !== null && confirmS === null) setConfirmS(timer);
  }, [timer]);
  const missing = guard.filter((g) => !acked.has(g.rule));
  const navigate = useNavigate();
  // an AP's HaLow network keys go to every station with it: a network job, not a save of the AP alone
  const networkChange = useMemo(() => (node.halowMode === "ap" ? networkChangeFromEdit(before, after) : null), [node.halowMode, before, after]);
  const networkOnly = useMemo(() => diffConfig(before, after).changed.every(isNetworkPath), [before, after]);
  return (
    <Modal opened onClose={onClose} title="Save the unit's configuration" size="xl">
      <Stack gap="md">
        {networkChange && (
          <Alert color="blue" variant="light" icon={<IconWifi size={18} />} title="This changes the HaLow network: make it a network job">
            <Stack gap="xs">
              <Text size="sm">
                You change {describeNetworkChange(networkChange)} on this access point. Saved here alone, its stations lose it until someone changes
                each of them. A network job changes the AP and every station it lists together: stations first with a longer revert timer, the AP
                last, confirmed only once every unit is back{networkOnly ? "" : " (it carries only the network keys: save your other edits separately)"}.
              </Text>
              <Group>
                <Button size="xs" leftSection={<IconWifi size={14} />} onClick={() => navigate(`/jobs/new/network?ap=${encodeURIComponent(node.id)}`, { state: { change: networkChange } })}>
                  Make it a network job
                </Button>
              </Group>
            </Stack>
          </Alert>
        )}
        <DiffView before={before} after={after} beforeLabel="unit" afterLabel="your edit" />
        {c && (
          <Stack gap={4}>
            <Text size="sm" fw={600}>
              {c.sends === "partial" ? `The save sends only what changed (${c.sent.length} ${c.sent.length === 1 ? "key" : "keys"}), signed, passwords encrypted:` : "The save sends the whole configuration (firmware before 1.9):"}
            </Text>
            {c.sends === "partial" && (
              <Group gap={4}>
                {c.sent.map((p) => (
                  <Badge key={p} variant="light" color="gray" ff="monospace" tt="none">{p}</Badge>
                ))}
              </Group>
            )}
            {c.removed.length > 0 && (
              <Text size="xs" c="orange">
                Removed keys stay on the unit (a save can't remove a key): {c.removed.join(", ")}
              </Text>
            )}
          </Stack>
        )}
        {check.isPending && <Text size="sm" c="dimmed">Checking the change…</Text>}
        {check.error && <ErrorAlert error={check.error} title="The check didn't run" />}
        {c && (c.ok === false || c.errors.length > 0) && <Problems title="The unit's own check refuses it" problems={c.errors} />}
        {c && c.warnings.length > 0 && (
          <Alert color="yellow" variant="light" title="The unit warns">
            <List size="sm">{c.warnings.map((w) => <List.Item key={w}>{w}</List.Item>)}</List>
          </Alert>
        )}
        {c && c.local.length > 0 && (
          <Alert color="orange" variant="light" icon={<IconListCheck size={18} />} title="The server's field checks">
            <List size="sm">{c.local.map((w) => <List.Item key={w}>{w}</List.Item>)}</List>
          </Alert>
        )}
        {c?.ok === true && <Text size="sm" c="teal">The unit's own check accepts it.</Text>}
        {c && c.ok === null && c.unitSkipped && <Text size="xs" c="dimmed">Not checked by the unit: {c.unitSkipped}.</Text>}
        {guard.length > 0 && (
          <Alert color="orange" variant="light" icon={<IconAlertTriangle size={18} />} title="This change can cut the unit off: acknowledge each">
            <Stack gap="xs">
              {guard.map((g) => (
                <Checkbox
                  key={g.rule}
                  label={`It ${g.reason} (${g.paths.join(", ")})`}
                  checked={acked.has(g.rule)}
                  onChange={(e) => {
                    const next = new Set(acked);
                    if (e.currentTarget.checked) next.add(g.rule);
                    else next.delete(g.rule);
                    setAcked(next);
                  }}
                />
              ))}
              {timer === null && (
                <Text size="xs">This unit has no revert timer (firmware before 1.9, or not paired): if the change cuts it off, someone has to fix it on site.</Text>
              )}
            </Stack>
          </Alert>
        )}
        {timer !== null && (
          <Group align="flex-end" gap="md">
            <NumberInput
              label="Revert timer (seconds)"
              description="The unit goes back to its current configuration by itself unless the change is confirmed in time"
              value={confirmS ?? timer}
              onChange={(v) => setConfirmS(typeof v === "number" ? v : timer)}
              min={CONFIRM_S_MIN}
              max={CONFIRM_S_MAX}
              allowDecimal={false}
              w={260}
            />
            <Switch label="Confirm by itself once the server reads it back" checked={autoConfirm} onChange={(e) => setAutoConfirm(e.currentTarget.checked)} />
          </Group>
        )}
        <Radio.Group label="When" value={apply} onChange={(v) => setApply(v === "reboot" ? "reboot" : "now")}>
          <Stack gap={6} mt={6}>
            <Radio value="now" label="Apply now" description="The unit applies it at once and restarts if the change needs it. Its links drop for a moment." />
            <Radio value="reboot" label="At the next restart" description="Saved on the unit; it takes effect when the unit restarts." />
          </Stack>
        </Radio.Group>
        <TextInput label="Comment (optional)" value={comment} onChange={(e) => setComment(e.currentTarget.value)} maxLength={500} />
        <Group justify="flex-end">
          <Button variant="default" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="default" leftSection={<IconListCheck size={16} />} loading={check.isPending} onClick={() => check.mutate()}>
            Check
          </Button>
          <Tooltip label="Acknowledge each warning first" disabled={missing.length === 0} withArrow>
            <Button
              leftSection={<IconDeviceFloppy size={16} />}
              loading={saving}
              disabled={missing.length > 0}
              onClick={() => onSave({
                apply, comment: comment.trim(), acknowledge: [...acked],
                ...(timer !== null ? { confirmS: confirmS ?? timer, autoConfirm } : {}),
              })}
            >
              Save to unit
            </Button>
          </Tooltip>
        </Group>
      </Stack>
    </Modal>
  );
}

/** Seconds left of a pending change: the unit's own count when read, else the server's estimate from its deadline. */
function secondsLeft(p: NonNullable<NodeSummary["mgmt"]["pending"]>, now: number): number {
  return p.remainingS ?? Math.max(0, Math.round((Date.parse(p.deadline) - now) / 1000));
}

/** A change waiting for its confirm (Confirm, Revert), how the last one ended, a change saved for the next restart. */
export function PendingBanners({ node, onChanged }: { node: NodeSummary; onChanged: () => void }) {
  const { isOperator } = useRole();
  const [now, setNow] = useState(Date.now());
  const p = node.mgmt?.pending ?? null;
  const open = !!p && !p.finishedAt;
  useEffect(() => {
    if (!open) return;
    const t = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, [open]);
  const confirm = useMutation({
    mutationFn: () => api.post<{ node: NodeSummary }>(`/nodes/${seg(node.id)}/config/confirm`, {}),
    meta: { silent: true },
    onSuccess: () => {
      notifySuccess("Confirmed: the unit keeps the change.");
      onChanged();
    },
    onError: (e) => notifyError(e, "Not confirmed"),
  });
  const revert = useMutation({
    mutationFn: () => api.post<{ node: NodeSummary }>(`/nodes/${seg(node.id)}/config/revert`, { confirm: true }),
    meta: { silent: true },
    onSuccess: () => {
      notifySuccess("Reverted: the unit goes back to the configuration before the change.");
      onChanged();
    },
    onError: (e) => notifyError(e, "Not reverted"),
  });
  const askRevert = () =>
    modals.openConfirmModal({
      title: "Revert the change now?",
      children: <Text size="sm">The unit goes back to its configuration before the change (and restarts if the change needed one).</Text>,
      labels: { confirm: "Revert", cancel: "Cancel" },
      confirmProps: { color: "orange" },
      onConfirm: () => revert.mutate(),
    });
  return (
    <>
      {open && p.kind === "config" && (
        <Alert color="orange" variant="light" icon={<IconClockHour4 size={18} />} title={`A change is waiting for its confirm: ${formatDuration(secondsLeft(p, now))} left`}>
          <Stack gap="xs">
            <Text size="sm">
              {p.state === "rebooting" ? "The unit restarts into the change. " : p.verified ? "The server read the change back on the unit. " : "The server is reading the change back. "}
              {p.autoConfirm ? "It confirms the change once the unit shows it; " : "An operator confirms it here; "}
              otherwise the unit goes back to the configuration before it by itself. Changed: {p.paths.join(", ") || "—"}.
              {p.reboots > 0 ? ` The unit restarted ${p.reboots} time${p.reboots > 1 ? "s" : ""} on its own meanwhile.` : ""}
            </Text>
            {isOperator && (
              <Group gap="sm">
                <Button size="xs" color="teal" leftSection={<IconCheck size={14} />} loading={confirm.isPending} onClick={() => confirm.mutate()}>
                  Confirm
                </Button>
                <Button size="xs" variant="light" color="orange" leftSection={<IconRotate size={14} />} loading={revert.isPending} onClick={askRevert}>
                  Revert now
                </Button>
              </Group>
            )}
          </Stack>
        </Alert>
      )}
      {open && p.kind === "firmware" && (
        <InfoAlert color="orange" title={`Firmware ${p.fwVersion ?? ""} is being installed or verified`}>
          No configuration change until it is kept or rolled back (Actions).
        </InfoAlert>
      )}
      {p && p.finishedAt && p.kind === "config" && p.state !== "confirmed" && (
        <Alert color={p.state === "reverted" ? "yellow" : "red"} variant="light" icon={<IconAlertTriangle size={18} />}
          title={p.state === "reverted" ? "The last change was reverted" : p.state === "failed" ? "The last change could not be followed" : "The last change was cancelled"}>
          <Text size="sm">
            {sentence(p.message ?? "")} <RelativeTime value={p.finishedAt} prefix="" />
          </Text>
        </Alert>
      )}
      {p && p.finishedAt && p.kind === "config" && p.state === "confirmed" && (
        <Text size="sm" c="teal">
          The last change ({p.paths.join(", ")}) was confirmed <RelativeTime value={p.finishedAt} />.
        </Text>
      )}
      {node.mgmt?.restartPending && (
        <InfoAlert color="blue" title="Saved for the next restart">
          The unit holds a saved change it applies when it restarts (Actions → Restart).
        </InfoAlert>
      )}
    </>
  );
}

export function NodeConfigTab({ node }: { node: NodeSummary }) {
  const { isOperator, isAdmin } = useRole();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [secrets, setSecrets] = useState(false);
  const cfg = useNodeConfig(node.id, secrets);
  const history = useNodeHistory(node.id);
  const [section, setSection] = useState<string | null>("form");
  const [text, setText] = useState<string | null>(null);
  const [loadedRev, setLoadedRev] = useState<string | null>(null);
  const [conflict, setConflict] = useState(false);
  // a save the server's own checks or the unit refused: who, and the problems (or the message)
  const [refusal, setRefusal] = useState<{ title: string; problems: string[] } | null>(null);
  const [reviewing, setReviewing] = useState(false);
  const [guardFromServer, setGuardFromServer] = useState<GuardHit[] | null>(null);

  const base = cfg.data?.config ?? null;
  const baseText = useMemo(() => (base ? JSON.stringify(base, null, 2) : ""), [base]);
  const current = text ?? baseText;
  const parsed = useMemo(() => parseJsonObject(current), [current]);
  const dirty = text !== null && !!base && (parsed.value === null || !jsonEqual(parsed.value, base));
  const readOnly = !isOperator || !node.manageable;
  // the server refuses every change through a phone not approved for the unit (403 node_unapproved)
  const unapproved = node.via?.approved === false;
  const pendingOpen = !!node.mgmt?.pending && !node.mgmt.pending.finishedAt;
  const inJob = node.job && node.job.state === "running" ? node.job : null;
  const cantSave = !node.online ? "The unit is offline" : unapproved ? `The phone it is reached through (${node.via?.deviceName}) is not approved for this unit`
    : pendingOpen ? "A change is waiting for its confirm: confirm or revert it first"
    : inJob ? `The unit is in job #${inJob.id}: no other change until it ends` : null;
  const remoteChanged = !!cfg.data && loadedRev !== null && cfg.data.rev !== loadedRev && dirty;

  useEffect(() => {
    if (cfg.data && (!dirty || loadedRev === null)) setLoadedRev(cfg.data.rev);
  }, [cfg.data]);

  const invalidate = () => {
    void qc.invalidateQueries({ queryKey: qk.nodeConfigAll(node.id) });
    void qc.invalidateQueries({ queryKey: qk.nodeHistory(node.id) });
    void qc.invalidateQueries({ queryKey: qk.node(node.id) });
    void qc.invalidateQueries({ queryKey: ["nodes"] });
  };

  const reload = async () => {
    setConflict(false);
    setRefusal(null);
    setText(null);
    const r = await cfg.refetch();
    if (r.data) setLoadedRev(r.data.rev);
  };

  const save = useMutation({
    mutationFn: (v: SaveChoice) =>
      api.put<NodeConfigPutResult>(`/nodes/${seg(node.id)}/config`, {
        config: parsed.value!,
        baseRev: loadedRev ?? undefined,
        apply: v.apply === "now",
        comment: v.comment || undefined,
        acknowledge: v.acknowledge.length ? v.acknowledge : undefined,
        ...(v.confirmS !== undefined ? { confirmS: v.confirmS, autoConfirm: v.autoConfirm } : {}),
      }),
    meta: { silent: true },
    onSuccess: (r, v) => {
      setReviewing(false);
      setGuardFromServer(null);
      setText(null);
      setRefusal(null);
      setLoadedRev(r.rev);
      notifySuccess(r.message || (v.apply === "now" ? "Saved: the unit applies it now." : "Saved: it takes effect at the unit's next restart."),
        r.pending ? "Saved: waiting for its confirm" : "Configuration saved");
      invalidate();
    },
    onError: (e) => {
      if (e instanceof ApiError && e.code === "guard_unacknowledged") {
        // the server found a rule the review did not show: ask again
        const d = e.details as { guard?: GuardHit[] } | undefined;
        setGuardFromServer(Array.isArray(d?.guard) ? d.guard : []);
        return;
      }
      setReviewing(false);
      if (e instanceof ApiError && (e.code === "conflict" || e.code === "config_conflict" || (e.status === 409 && !e.code))) setConflict(true);
      else if (e instanceof ApiError && (e.code === "invalid" || e.code === "device_error")) {
        // titled by where it failed: the unit's own answer, the phone it goes through (or the board on its USB), or
        // the server's own checks
        setRefusal({ title: unitSaveRefusalTitle(e), problems: refusalProblems(e) });
      } else if (e instanceof ApiError && e.code === "node_pending_confirm") {
        setRefusal({ title: humanize(e).title, problems: [sentence(e.message)] });
        invalidate();
      } else notifyError(e, "Not saved");
    },
  });

  // by the row's id: the server sends that stored revision with its own passwords (loading it here and saving it
  // would send masked passwords, which a save fills from the latest revision, not the old one)
  const rollback = useMutation({
    mutationFn: (v: { r: HistoryRevision; comment: string }) =>
      api.post<{ rev: string; message?: string }>(`/nodes/${seg(node.id)}/config/rollback`, {
        rev: v.r.id,
        comment: rollbackComment(v.r.rev, v.comment),
      }),
    meta: { silent: true },
    onSuccess: (r) => {
      notifySuccess(r.message || "Rolled back: the unit applies the old configuration now.");
      void reload();
      invalidate();
    },
    onError: (e, v) => {
      if (e instanceof ApiError && e.code === "guard_unacknowledged") {
        const d = e.details as { guard?: GuardHit[] } | undefined;
        const hits = Array.isArray(d?.guard) ? d.guard : [];
        modals.openConfirmModal({
          title: "This rollback can cut the unit off",
          children: (
            <Stack gap="xs">
              {hits.map((g) => (
                <Text key={g.rule} size="sm">It {g.reason} ({g.paths.join(", ")}).</Text>
              ))}
              <Text size="sm">On a unit with commit-confirm it goes with a revert timer.</Text>
            </Stack>
          ),
          labels: { confirm: "I understand, roll back", cancel: "Cancel" },
          confirmProps: { color: "orange" },
          onConfirm: () =>
            void api.post<{ rev: string; message?: string }>(`/nodes/${seg(node.id)}/config/rollback`, {
              rev: v.r.id, comment: rollbackComment(v.r.rev, v.comment), acknowledge: hits.map((g) => g.rule),
            }).then((r) => {
              notifySuccess(r.message || "Rolled back.");
              void reload();
              invalidate();
            }, (err: unknown) => notifyError(err, "Not rolled back")),
        });
        return;
      }
      notifyError(e, "Not rolled back");
    },
  });

  if (cfg.isPending) return <Loading label="Asking the unit for its configuration…" />;
  if (cfg.isError && !cfg.data) {
    return (
      <Stack gap="md">
        <ErrorAlert error={cfg.error} onRetry={() => void cfg.refetch()} title="The configuration isn't available" />
        {!node.manageable && <InfoAlert color="gray">Read-only units can't be asked for their configuration.</InfoAlert>}
      </Stack>
    );
  }
  const data = cfg.data!;
  const halowOwned = ownsPath(node.owns?.parts ?? [], "halow.ssid");

  return (
    <Stack gap="md" pb={dirty ? 80 : 0}>
      <Group justify="space-between" wrap="wrap">
        <Group gap="xs">
          <Text size="sm" c="dimmed">
            Revision
          </Text>
          <Badge variant="light" ff="monospace">
            {shortRev(data.rev)}
          </Badge>
          <Text size="sm" c="dimmed">
            from the {data.source === "server" ? "server" : "unit"}, <RelativeTime value={data.createdAt} />
            {data.fetchError ? " (last stored copy)" : !node.online ? " (last stored: the unit is offline)" : ""}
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
          {isOperator && node.halowMode === "ap" && (
            <Tooltip label={halowOwned ? `${node.owns!.deviceName} sets this unit's HaLow network: change it there` : "The AP and every station it lists together (a network job)"} withArrow>
              <Button disabled={halowOwned} variant="default" size="xs" leftSection={<IconWifi size={14} />} onClick={() => navigate(`/jobs/new/network?ap=${encodeURIComponent(node.id)}`)}>
                Change the HaLow network…
              </Button>
            </Tooltip>
          )}
          <Button variant="default" size="xs" leftSection={<IconRefresh size={14} />} onClick={() => void reload()} loading={cfg.isFetching} disabled={dirty}>
            Reload
          </Button>
        </Group>
      </Group>

      <PendingBanners node={node} onChanged={invalidate} />
      {data.fetchError && (
        <Alert color="yellow" variant="light" icon={<IconAlertTriangle size={18} />} title="The unit was not read now: this is the last stored configuration">
          <Text size="sm">{sentence(data.fetchError)}</Text>
        </Alert>
      )}
      {!isOperator && <InfoAlert>You can look at the configuration; operators and admins can change it.</InfoAlert>}
      {node.owns && (
        <InfoAlert color="gray" title={`${node.owns.deviceName} sets a part of this unit's configuration`}>
          It is plugged into that device, which sets {node.owns.parts.join(", ")} here and would put a change back. Change the network, the channel or the job on{" "}
          <Anchor component={Link} to={`/devices/${node.owns.deviceId}/config?tab=usb`} size="sm">{node.owns.deviceName} → USB links</Anchor>. Everything else is changed here.
        </InfoAlert>
      )}
      {isOperator && !node.manageable && <InfoAlert color="gray">This unit is read-only: its configuration can't be changed from here.</InfoAlert>}
      {(conflict || remoteChanged) && (
        <Alert color="orange" variant="light" icon={<IconAlertTriangle size={18} />} title="Changed on the unit, reload">
          <Stack gap="xs">
            <Text size="sm">The unit's configuration changed since you loaded it. Reload to start from its version; your edits will be lost.</Text>
            <Group>
              <Button size="xs" color="orange" onClick={() => void reload()}>
                Reload (discard my edits)
              </Button>
            </Group>
          </Stack>
        </Alert>
      )}
      {refusal && <Problems title={refusal.title} problems={refusal.problems} />}

      <Tabs value={section} onChange={setSection} variant="pills" radius="md" keepMounted={false}>
        <Tabs.List mb="md">
          <Tabs.Tab value="form">Settings</Tabs.Tab>
          <Tabs.Tab value="edit">Advanced (JSON)</Tabs.Tab>
          <Tabs.Tab value="history">History</Tabs.Tab>
        </Tabs.List>
        <Paper withBorder radius="md" p="md">
          <Tabs.Panel value="form">
            {parsed.value && base ? (
              <NodeConfigForm node={node} value={parsed.value} base={base} readOnly={readOnly} onChange={(v) => setText(JSON.stringify(v, null, 2))} />
            ) : (
              <InfoAlert color="orange">The JSON has an error ({parsed.error}): fix it under Advanced (JSON) to use the fields again.</InfoAlert>
            )}
          </Tabs.Panel>
          <Tabs.Panel value="edit">
            <Stack gap="sm">
              <Text size="sm" c="dimmed">
                The unit's whole configuration, as its web UI's backup holds it. Masked passwords ("••••••") are kept unchanged when saved.
              </Text>
              <JsonInput
                value={current}
                onChange={(v) => setText(v)}
                autosize
                minRows={18}
                maxRows={44}
                readOnly={readOnly}
                error={parsed.error}
                formatOnBlur={false}
                styles={{ input: { fontFamily: "var(--mantine-font-family-monospace)", fontSize: 12 } }}
              />
              {!readOnly && (
                <Group justify="flex-end">
                  <Button variant="default" leftSection={<IconWand size={14} />} disabled={!parsed.value} onClick={() => parsed.value && setText(JSON.stringify(parsed.value, null, 2))}>
                    Format
                  </Button>
                </Group>
              )}
            </Stack>
          </Tabs.Panel>
          <Tabs.Panel value="history">
            <ConfigHistory
              keyPrefix={["nodes", "revision", node.id, secrets]}
              revisions={history.data}
              loading={history.isPending}
              error={history.error}
              loadRevision={(key) => fetchNodeRevision(node.id, key, secrets)}
              current={{ id: data.id, rev: data.rev, config: data.config }}
              canRollback={isOperator && node.manageable && node.online && !unapproved && !pendingOpen}
              rollbackHint="The unit applies it now and restarts if needed."
              onRollback={(r, comment) => rollback.mutate({ r, comment })}
              sourceLabel={(s) => (s === "device" || s === "board" || s === "node" ? "unit" : s)}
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
                {parsed.value && base && (
                  <Text size="xs" c="dimmed">
                    {diffConfig(base, parsed.value).changed.length} changed
                  </Text>
                )}
                {parsed.error && (
                  <Badge color="red" variant="light">
                    invalid JSON
                  </Badge>
                )}
              </Group>
              <Group gap="xs">
                <Button variant="default" onClick={() => setText(null)}>
                  Discard
                </Button>
                <Tooltip label={cantSave ?? parsed.error ?? ""} disabled={!cantSave && !parsed.error} withArrow>
                  <Button leftSection={<IconDeviceFloppy size={16} />} onClick={() => { setGuardFromServer(null); setReviewing(true); }} disabled={!parsed.value || !!cantSave}>
                    Review and save
                  </Button>
                </Tooltip>
              </Group>
            </Group>
          </Paper>
        </Box>
      )}
      {reviewing && parsed.value && base && (
        <SaveNodeDialog
          node={node}
          before={base}
          after={parsed.value}
          baseRev={loadedRev ?? undefined}
          saving={save.isPending}
          guardFromServer={guardFromServer}
          onClose={() => setReviewing(false)}
          onSave={(c) => save.mutate(c)}
        />
      )}
    </Stack>
  );
}
