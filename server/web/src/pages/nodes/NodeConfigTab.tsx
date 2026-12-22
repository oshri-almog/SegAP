/*
 * A unit's HaLowRouter configuration (GET/POST /api/config on the board) as JSON: edit with syntax checking,
 * review the diff, and save with "apply now" (the unit restarts if needed) or "at the next restart".
 * History and rollback (POST /config/rollback with the row's id: the server sends that stored revision, with its
 * own passwords, as a new save). When the board could not be read now, the last stored revision is shown with
 * the server's reason (`fetchError`).
 */
import { Alert, Badge, Box, Button, Group, JsonInput, Modal, Paper, Radio, Stack, Switch, Tabs, Text, TextInput, Tooltip } from "@mantine/core";
import { IconAlertTriangle, IconDeviceFloppy, IconEye, IconLock, IconRefresh, IconWand } from "@tabler/icons-react";
import type { NodeSummary } from "@segap/shared";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { ApiError, api, seg } from "../../api/client";
import { notifyError, notifySuccess, refusalProblems, sentence, unitSaveRefusalTitle } from "../../api/errors";
import { fetchNodeRevision, qk, useNodeConfig, useNodeHistory } from "../../api/hooks";
import { useRole } from "../../auth/roles";
import { ConfigHistory, type HistoryRevision, rollbackComment, shortRev } from "../../components/ConfigHistory";
import { DiffView } from "../../components/DiffView";
import { ErrorAlert, InfoAlert, Loading, RelativeTime } from "../../components/common";
import { isObj, jsonEqual } from "../../lib/json";
import { Problems } from "../devices/config/shared";

type ApplyMode = "now" | "reboot";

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

function SaveNodeDialog({
  before,
  after,
  saving,
  onClose,
  onSave,
}: {
  before: Record<string, unknown>;
  after: Record<string, unknown>;
  saving: boolean;
  onClose: () => void;
  onSave: (apply: ApplyMode, comment: string) => void;
}) {
  const [apply, setApply] = useState<ApplyMode>("now");
  const [comment, setComment] = useState("");
  return (
    <Modal opened onClose={onClose} title="Save the unit's configuration" size="xl">
      <Stack gap="md">
        <DiffView before={before} after={after} beforeLabel="unit" afterLabel="your edit" />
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
          <Button leftSection={<IconDeviceFloppy size={16} />} loading={saving} onClick={() => onSave(apply, comment.trim())}>
            Save to unit
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
}

export function NodeConfigTab({ node }: { node: NodeSummary }) {
  const { isOperator, isAdmin } = useRole();
  const qc = useQueryClient();
  const [secrets, setSecrets] = useState(false);
  const cfg = useNodeConfig(node.id, secrets);
  const history = useNodeHistory(node.id);
  const [section, setSection] = useState<string | null>("edit");
  const [text, setText] = useState<string | null>(null);
  const [loadedRev, setLoadedRev] = useState<string | null>(null);
  const [conflict, setConflict] = useState(false);
  // a save the server's own checks or the unit refused: who, and the problems (or the message)
  const [refusal, setRefusal] = useState<{ title: string; problems: string[] } | null>(null);
  const [reviewing, setReviewing] = useState(false);

  const base = cfg.data?.config ?? null;
  const baseText = useMemo(() => (base ? JSON.stringify(base, null, 2) : ""), [base]);
  const current = text ?? baseText;
  const parsed = useMemo(() => parseJsonObject(current), [current]);
  const dirty = text !== null && !!base && (parsed.value === null || !jsonEqual(parsed.value, base));
  const readOnly = !isOperator || !node.manageable;
  // the server refuses every change through a phone not approved for the unit (403 node_unapproved)
  const unapproved = node.via?.approved === false;
  const cantSave = !node.online ? "The unit is offline" : unapproved ? `The phone it is reached through (${node.via?.deviceName}) is not approved for this unit` : null;
  const remoteChanged = !!cfg.data && loadedRev !== null && cfg.data.rev !== loadedRev && dirty;

  useEffect(() => {
    if (cfg.data && (!dirty || loadedRev === null)) setLoadedRev(cfg.data.rev);
  }, [cfg.data]);

  const invalidate = () => {
    void qc.invalidateQueries({ queryKey: qk.nodeConfigAll(node.id) });
    void qc.invalidateQueries({ queryKey: qk.nodeHistory(node.id) });
    void qc.invalidateQueries({ queryKey: qk.node(node.id) });
  };

  const reload = async () => {
    setConflict(false);
    setRefusal(null);
    setText(null);
    const r = await cfg.refetch();
    if (r.data) setLoadedRev(r.data.rev);
  };

  const put = (config: Record<string, unknown>, apply: ApplyMode, comment: string, baseRev?: string) =>
    api.put<{ rev: string; message?: string }>(`/nodes/${seg(node.id)}/config`, {
      config,
      baseRev,
      apply: apply === "now",
      comment: comment || undefined,
    });

  const save = useMutation({
    mutationFn: (v: { apply: ApplyMode; comment: string }) => put(parsed.value!, v.apply, v.comment, loadedRev ?? undefined),
    meta: { silent: true },
    onSuccess: (r, v) => {
      setReviewing(false);
      setText(null);
      setRefusal(null);
      setLoadedRev(r.rev);
      notifySuccess(r.message || (v.apply === "now" ? "Saved: the unit applies it now." : "Saved: it takes effect at the unit's next restart."), "Configuration saved");
      invalidate();
    },
    onError: (e) => {
      setReviewing(false);
      if (e instanceof ApiError && e.status === 409) setConflict(true);
      else if (e instanceof ApiError && (e.code === "invalid" || e.code === "device_error")) {
        // titled by where it failed: the unit's own answer, the phone it goes through (or the board on its USB), or
        // the server's own checks
        setRefusal({ title: unitSaveRefusalTitle(e), problems: refusalProblems(e) });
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
    onSuccess: (r) => {
      notifySuccess(r.message || "Rolled back: the unit applies the old configuration now.");
      void reload();
      invalidate();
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
          <Button variant="default" size="xs" leftSection={<IconRefresh size={14} />} onClick={() => void reload()} loading={cfg.isFetching} disabled={dirty}>
            Reload
          </Button>
        </Group>
      </Group>

      {data.fetchError && (
        <Alert color="yellow" variant="light" icon={<IconAlertTriangle size={18} />} title="The unit was not read now: this is the last stored configuration">
          <Text size="sm">{sentence(data.fetchError)}</Text>
        </Alert>
      )}
      {!isOperator && <InfoAlert>You can look at the configuration; operators and admins can change it.</InfoAlert>}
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
          <Tabs.Tab value="edit">JSON</Tabs.Tab>
          <Tabs.Tab value="history">History</Tabs.Tab>
        </Tabs.List>
        <Paper withBorder radius="md" p="md">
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
              canRollback={isOperator && node.manageable && node.online && !unapproved}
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
                  <Button leftSection={<IconDeviceFloppy size={16} />} onClick={() => setReviewing(true)} disabled={!parsed.value || !!cantSave}>
                    Review and save
                  </Button>
                </Tooltip>
              </Group>
            </Group>
          </Paper>
        </Box>
      )}
      {reviewing && parsed.value && base && (
        <SaveNodeDialog before={base} after={parsed.value} saving={save.isPending} onClose={() => setReviewing(false)} onSave={(apply, comment) => save.mutate({ apply, comment })} />
      )}
    </Stack>
  );
}
