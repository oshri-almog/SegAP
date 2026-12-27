/*
 * Admin → Tailscale → SegAP machines (NODE-NAMING.md): the tailnet machines SegAP made (a router's own node, the
 * nodes of networks that share their subnet or use an exit node), the name each should have, whose device and
 * network it is, and what the next tidy does with it; the auto-approver that approves the address plan's subnets;
 * "Tidy now" (renames, route approvals, removing stale machines, the auto-approver) and removing old machines of
 * a person's account an admin picks. GET /tailscale/segap-machines and POST .../tidy, admins only.
 */
import { Alert, Anchor, Badge, Button, Checkbox, Group, List, Stack, Text, Tooltip } from "@mantine/core";
import { modals } from "@mantine/modals";
import { IconAlertTriangle, IconCircleCheck, IconInfoCircle, IconSparkles, IconTrash, IconX } from "@tabler/icons-react";
import type { MachineRow, MachinesView, TidyResult } from "@segap/shared";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Link } from "react-router";
import { api } from "../../../api/client";
import { qk, useSegapMachines } from "../../../api/hooks";
import { DataTable } from "../../../components/DataTable";
import { InfoAlert, Mono, QueryView, RelativeTime, SectionCard } from "../../../components/common";

/** A machine's status in words. */
export function statusText(r: MachineRow): { text: string; color: string } {
  switch (r.status) {
    case "ok":
      // a device's own Tailscale (the phone's app, a router's own GL Tailscale) is the user's: never renamed
      return r.tagged ? { text: "named right", color: "teal" } : { text: "its own Tailscale: SegAP leaves its name", color: "gray" };
    case "rename":
      return { text: `will be renamed to ${r.expectedName ?? "its SegAP name"}`, color: "blue" };
    case "waiting":
      return { text: "no device uses it: removed after a day offline", color: "gray" };
    case "stale":
      return { text: "removed at the next round", color: "orange" };
    case "legacy":
      return { text: "an old machine of your account", color: "yellow" };
  }
}

/** What the tailnet policy file's auto-approver does for SegAP's subnets, in words. */
function autoApproverText(v: MachinesView): { text: string; ok: boolean } {
  if (!v.pool) {
    return { text: "The address plan is off, so there is no auto-approver for SegAP subnets: each shared subnet is approved by itself.", ok: false };
  }
  if (v.autoApprover === v.pool) {
    return { text: `New SegAP subnets are approved automatically: the tailnet policy file's auto-approver covers ${v.pool} for tag:segap-node.`, ok: true };
  }
  const now = v.autoApprover ? ` (it names ${v.autoApprover})` : "";
  return v.canWritePolicy
    ? { text: `The tailnet policy file has no auto-approver for the address plan's pool ${v.pool} yet${now}: Tidy now writes it.`, ok: false }
    : { text: `The tailnet policy file has no auto-approver for ${v.pool}${now}, and the API access can't write the policy file (it needs Policy File: Write).`, ok: false };
}

/** What a tidy would do, from the view (the confirm dialog says it before anything changes). */
function planOf(v: MachinesView): string[] {
  const out: string[] = [];
  for (const r of v.rows) {
    if (r.status === "rename" && r.expectedName) out.push(`Rename ${r.name} to ${r.expectedName}`);
    if (r.status === "stale") out.push(`Remove ${r.name} (no SegAP device uses it, offline for over a day)`);
    if (r.unapproved.length) out.push(`Approve ${r.unapproved.join(", ")} on ${r.name}`);
  }
  if (v.pool && v.autoApprover !== v.pool && v.canWritePolicy) out.push(`Write the auto-approver for ${v.pool} into the tailnet policy file`);
  if (!v.pool && v.autoApprover && v.canWritePolicy) out.push("Remove SegAP's auto-approver from the tailnet policy file (the address plan is off)");
  return out;
}

export function TidyResultView({ result }: { result: TidyResult }) {
  const nothing = result.renamed.length + result.migrated.length + result.approved.length + result.removed.length === 0 && result.autoApprover !== "written";
  return (
    <Stack gap={6}>
      {nothing && result.errors.length === 0 && (
        <Text size="sm" c="dimmed">
          Nothing to change: every SegAP machine is as it should be.
        </Text>
      )}
      {result.renamed.length > 0 && (
        <Text size="sm">
          Renamed: {result.renamed.map((r) => `${r.name} → ${r.to}`).join(", ")}
        </Text>
      )}
      {result.migrated.length > 0 && <Text size="sm">Logged out to come back with SegAP's key: {result.migrated.join(", ")}</Text>}
      {result.approved.length > 0 && (
        <Text size="sm">
          Routes approved: {result.approved.map((a) => `${a.name} (${a.routes.join(", ")})`).join(", ")}
        </Text>
      )}
      {result.removed.length > 0 && <Text size="sm">Removed from the tailnet: {result.removed.join(", ")}</Text>}
      <Text size="sm" c={result.autoApprover === "failed" ? "red" : "dimmed"}>
        {result.autoApprover === "written"
          ? "The auto-approver was written into the tailnet policy file."
          : result.autoApprover === "unchanged"
            ? "The auto-approver was already in place."
            : result.autoApprover === "failed"
              ? "Writing the auto-approver failed."
              : "The auto-approver wasn't touched."}
      </Text>
      {result.errors.length > 0 && (
        <Alert color="red" variant="light" icon={<IconAlertTriangle size={18} />} title="Not everything went through">
          <List size="sm" spacing={2}>
            {result.errors.map((e, i) => (
              <List.Item key={i}>{e}</List.Item>
            ))}
          </List>
        </Alert>
      )}
    </Stack>
  );
}

function MachinesBody({ view }: { view: MachinesView }) {
  const qc = useQueryClient();
  const [picked, setPicked] = useState<string[]>([]);
  const [result, setResult] = useState<TidyResult | null>(null);
  const tidy = useMutation({
    mutationFn: (removeLegacy: string[]) => api.post<{ result: TidyResult; view: MachinesView }>("/tailscale/segap-machines/tidy", { removeLegacy }),
    onSuccess: (r) => {
      qc.setQueryData(qk.tailscaleSegapMachines, r.view);
      void qc.invalidateQueries({ queryKey: qk.tailscaleDevices });
      setResult(r.result);
      setPicked([]);
    },
  });
  const legacy = view.rows.filter((r) => r.status === "legacy");
  const aa = autoApproverText(view);

  const confirmTidy = () => {
    const plan = planOf(view);
    modals.openConfirmModal({
      title: "Tidy SegAP's machines now?",
      size: "lg",
      children: (
        <Stack gap="sm">
          {plan.length === 0 ? (
            <Text size="sm">Nothing needs changing now; the server checks the machines again and says what it found.</Text>
          ) : (
            <>
              <Text size="sm">Through the Tailscale API:</Text>
              <List size="sm" spacing={2}>
                {plan.map((p) => (
                  <List.Item key={p}>{p}</List.Item>
                ))}
              </List>
            </>
          )}
          <Text size="xs" c="dimmed">
            The server also does this by itself every 10 minutes. Machines of your account are never removed unless you pick them below.
          </Text>
        </Stack>
      ),
      labels: { confirm: "Tidy now", cancel: "Cancel" },
      onConfirm: () => tidy.mutate([]),
    });
  };
  const confirmRemove = () => {
    const names = legacy.filter((r) => picked.includes(r.nodeId)).map((r) => r.name);
    modals.openConfirmModal({
      title: `Remove ${names.length} machine${names.length === 1 ? "" : "s"} of your account?`,
      children: (
        <Stack gap="sm">
          <Text size="sm">This removes these machines of your account from the tailnet:</Text>
          <List size="sm" spacing={2}>
            {names.map((n) => (
              <List.Item key={n}>
                <Mono>{n}</Mono>
              </List.Item>
            ))}
          </List>
          <Text size="xs" c="dimmed">
            A device still using one has to log in again. The rest of the tidy round (renames, routes, stale machines) runs with it.
          </Text>
        </Stack>
      ),
      labels: { confirm: "Remove", cancel: "Cancel" },
      confirmProps: { color: "red" },
      onConfirm: () => tidy.mutate(picked),
    });
  };

  return (
    <Stack gap="sm">
      <Text size="sm">
        The machines SegAP makes in your tailnet: a router's own node and the node of each network that shares its subnet or uses an exit node. Each is
        named after its device and network (segap-&lt;device&gt;-&lt;last four of its MAC&gt;-&lt;network&gt;), and one no device uses any more is
        removed once it has been offline for a day.
      </Text>
      {!view.canAct && (
        <Alert color="yellow" variant="light" icon={<IconInfoCircle size={18} />}>
          The Tailscale API access can't change machines, so nothing is renamed, approved or removed: give its OAuth client the Devices → Core: Write scope.
        </Alert>
      )}
      {!view.canWritePolicy && (
        <Alert color="yellow" variant="light" icon={<IconInfoCircle size={18} />}>
          The Tailscale API access can't write the tailnet policy file, so the auto-approver for SegAP's subnets can't be written: give its OAuth client the
          Policy File: Write scope.
        </Alert>
      )}
      <Group gap={6} wrap="nowrap" align="flex-start">
        {aa.ok ? <IconCircleCheck size={18} color="var(--mantine-color-teal-6)" /> : <IconInfoCircle size={18} color="var(--mantine-color-dimmed)" />}
        <Text size="sm">{aa.text}</Text>
      </Group>
      <DataTable
        data={view.rows}
        rowKey={(r) => r.nodeId}
        itemsName="machines"
        minWidth={880}
        initialSort={{ key: "name", dir: "asc" }}
        empty={<Text size="sm" c="dimmed" p="sm">SegAP has no machines in the tailnet.</Text>}
        columns={[
          ...(legacy.length
            ? [
                {
                  key: "pick",
                  header: "",
                  width: 36,
                  render: (r: MachineRow) =>
                    r.status === "legacy" ? (
                      <Checkbox
                        size="xs"
                        checked={picked.includes(r.nodeId)}
                        onChange={(e) => {
                          const on = e.currentTarget.checked;
                          setPicked((p) => (on ? [...p, r.nodeId] : p.filter((x) => x !== r.nodeId)));
                        }}
                        aria-label={`Select ${r.name}`}
                      />
                    ) : null,
                },
              ]
            : []),
          {
            key: "name",
            header: "Machine",
            sort: (r) => r.name,
            render: (r) => (
              <Stack gap={0}>
                <Mono>{r.name}</Mono>
                {r.expectedName && r.expectedName !== r.name && (
                  <Text size="xs" c="blue">
                    → {r.expectedName}
                  </Text>
                )}
              </Stack>
            ),
          },
          {
            key: "device",
            header: "Device",
            sort: (r) => r.deviceName ?? "",
            render: (r) =>
              r.deviceId ? (
                <Stack gap={0}>
                  <Anchor component={Link} to={`/devices/${r.deviceId}`} size="sm">
                    {r.deviceName ?? r.deviceId}
                  </Anchor>
                  <Text size="xs" c="dimmed">
                    {r.kind === "device" ? "its own node" : `network ${r.network ?? "?"}`}
                  </Text>
                </Stack>
              ) : (
                <Text size="sm" c="dimmed">
                  no device
                </Text>
              ),
          },
          {
            key: "online",
            header: "Online",
            sort: (r) => (r.online ? "1" : r.lastSeen ?? "0"),
            render: (r) =>
              r.online ? (
                <Text size="sm">online</Text>
              ) : (
                <Text size="sm" c="dimmed">
                  {r.lastSeen ? <RelativeTime value={r.lastSeen} prefix="seen " /> : "offline"}
                </Text>
              ),
          },
          {
            key: "owner",
            header: "Owner",
            sort: (r) => (r.tagged ? "" : r.owner ?? "~"),
            render: (r) =>
              r.tagged ? (
                <Badge size="sm" variant="light" color="grape" tt="none">
                  tag:segap-node
                </Badge>
              ) : (
                <Tooltip label={r.owner ?? ""} disabled={!r.owner} withArrow>
                  <Text size="sm">your account</Text>
                </Tooltip>
              ),
          },
          {
            key: "status",
            header: "Status",
            sort: (r) => r.status,
            filter: (r) => statusText(r).text.replace(/ to .*$/, " to …"),
            render: (r) => {
              const s = statusText(r);
              return (
                <Stack gap={2}>
                  <Badge size="sm" variant="light" color={s.color} tt="none" style={{ whiteSpace: "normal", height: "auto" }}>
                    {s.text}
                  </Badge>
                  {r.unapproved.length > 0 && (
                    <Text size="xs" c="orange">
                      routes waiting for approval: {r.unapproved.join(", ")}
                    </Text>
                  )}
                </Stack>
              );
            },
          },
        ]}
      />
      <Group justify="space-between" wrap="wrap" gap="xs">
        {legacy.length > 0 ? (
          <Button
            variant="outline"
            color="red"
            size="xs"
            leftSection={<IconTrash size={14} />}
            disabled={picked.length === 0 || !view.canAct}
            onClick={confirmRemove}
            loading={tidy.isPending && (tidy.variables?.length ?? 0) > 0}
          >
            Remove the selected{picked.length ? ` (${picked.length})` : ""}
          </Button>
        ) : (
          <span />
        )}
        <Button size="xs" leftSection={<IconSparkles size={14} />} onClick={confirmTidy} loading={tidy.isPending && (tidy.variables?.length ?? 0) === 0}>
          Tidy now…
        </Button>
      </Group>
      {result && (
        <Stack gap={4}>
          <Group justify="space-between">
            <Text size="sm" fw={600}>
              Tidy round
            </Text>
            <Button size="compact-xs" variant="subtle" color="gray" leftSection={<IconX size={12} />} onClick={() => setResult(null)}>
              Close
            </Button>
          </Group>
          <TidyResultView result={result} />
        </Stack>
      )}
    </Stack>
  );
}

export function SegapMachinesCard() {
  const q = useSegapMachines();
  return (
    <SectionCard title="SegAP machines">
      <QueryView query={q} loadingLabel="Loading SegAP's machines…">
        {(v) =>
          v.available ? (
            <MachinesBody view={v} />
          ) : (
            <InfoAlert color="gray" title="Not available">
              {v.error ? `${v.error}. ` : ""}The server lists SegAP's machines through the Tailscale API: add API access above (an OAuth client with Devices → Core:
              Write, and Policy File: Write for the auto-approver).
            </InfoAlert>
          )
        }
      </QueryView>
    </SectionCard>
  );
}
