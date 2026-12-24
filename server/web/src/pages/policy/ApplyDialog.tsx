/*
 * Applying a saved revision (POST /policy/apply): first what it would do, from a check of that revision (which
 * devices get their rules now, later or not at all, and the tailnet block), then, once confirmed, what happened on
 * each device and in the tailnet policy file.
 */
import { Alert, Badge, Button, Checkbox, Group, List, Modal, Stack, Table, Text } from "@mantine/core";
import { IconAlertTriangle, IconCheck } from "@tabler/icons-react";
import type { Policy, PolicyApplyResult, PolicyCheckResult } from "@segap/shared";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { api } from "../../api/client";
import { ErrorAlert, Loading } from "../../components/common";
import { problemPlace } from "../../lib/policy";

const RESULT_WORDS: Record<PolicyApplyResult["devices"][number]["result"], { text: string; color: string }> = {
  pushed: { text: "got its rules", color: "teal" },
  unchanged: { text: "no change", color: "gray" },
  pending: { text: "gets them when it connects", color: "blue" },
  skipped: { text: "not enforced", color: "orange" },
  failed: { text: "failed", color: "red" },
};

const TAILNET_WORDS: Record<PolicyApplyResult["tailnet"]["result"], { text: string; color: string }> = {
  written: { text: "The SegAP block was written to the tailnet policy file.", color: "teal" },
  unchanged: { text: "The tailnet policy file already had this block: nothing to write.", color: "gray" },
  skipped: { text: "The tailnet policy file wasn't changed.", color: "gray" },
  failed: { text: "Writing the tailnet policy file failed.", color: "red" },
};

const names = (list: { name: string }[]) => (list.length <= 4 ? list.map((d) => d.name).join(", ") : `${list.slice(0, 3).map((d) => d.name).join(", ")} and ${list.length - 3} more`);

/** What applying would do, in sentences. */
function Summary({ check, writeTailnet }: { check: PolicyCheckResult; writeTailnet: boolean }) {
  const changed = check.devices.filter((d) => d.changed);
  const now = changed.filter((d) => d.enforcement !== "no-cap" && d.online);
  const later = changed.filter((d) => d.enforcement !== "no-cap" && !d.online);
  const notEnforced = changed.filter((d) => d.enforcement === "no-cap");
  const noFirewall = check.devices.filter((d) => d.enforcement === "no-firewall");
  const unchanged = check.devices.filter((d) => !d.changed);
  const t = check.tailnet;
  return (
    <List size="sm" spacing={4}>
      {now.length > 0 && <List.Item>{now.length} device{now.length === 1 ? " gets its" : "s get their"} new rules now: {names(now)}.</List.Item>}
      {later.length > 0 && <List.Item>{later.length} offline device{later.length === 1 ? " gets its" : "s get their"} rules when {later.length === 1 ? "it connects" : "they connect"}: {names(later)}.</List.Item>}
      {notEnforced.length > 0 && <List.Item>{notEnforced.length} device{notEnforced.length === 1 ? "'s SegAP doesn't" : "s' SegAP don't"} enforce access rules yet: {names(notEnforced)}.</List.Item>}
      {noFirewall.length > 0 && <List.Item>{noFirewall.length} phone{noFirewall.length === 1 ? " runs" : "s run"} the Shizuku engine, with no firewall: {names(noFirewall)} (the root engine enforces the rules).</List.Item>}
      {unchanged.length > 0 && <List.Item>{unchanged.length} device{unchanged.length === 1 ? "" : "s"} keep{unchanged.length === 1 ? "s" : ""} the rules {unchanged.length === 1 ? "it has" : "they have"}.</List.Item>}
      {check.devices.length === 0 && <List.Item>There are no SegAP phones or routers yet.</List.Item>}
      <List.Item>
        {!t.managed
          ? "The tailnet policy file isn't touched (the policy doesn't manage it)."
          : !writeTailnet
            ? "The tailnet policy file isn't touched (you chose not to write it)."
            : !t.canWrite
              ? "The tailnet policy file can't be written: the server's Tailscale API access lacks Policy File: Write. Copy the block from Check instead."
              : `The SegAP block in the tailnet policy file is written: ${t.grants.length} grant${t.grants.length === 1 ? "" : "s"}${t.current === null ? " (a new block at the top of its grants)" : ""}.`}
      </List.Item>
    </List>
  );
}

export function ApplyResultView({ result }: { result: PolicyApplyResult }) {
  const t = TAILNET_WORDS[result.tailnet.result];
  return (
    <Stack gap="sm">
      <Table verticalSpacing={6} horizontalSpacing="xs" striped>
        <Table.Thead>
          <Table.Tr>
            <Table.Th>Device</Table.Th>
            <Table.Th>Result</Table.Th>
            <Table.Th>Details</Table.Th>
          </Table.Tr>
        </Table.Thead>
        <Table.Tbody>
          {result.devices.map((d) => {
            const w = RESULT_WORDS[d.result];
            return (
              <Table.Tr key={d.deviceId}>
                <Table.Td>
                  <Text size="sm">{d.name}</Text>
                </Table.Td>
                <Table.Td>
                  <Badge size="sm" variant="light" color={w.color} tt="none">
                    {w.text}
                  </Badge>
                </Table.Td>
                <Table.Td>
                  <Text size="sm" c={d.result === "failed" ? "red" : "dimmed"}>
                    {d.message ?? ""}
                  </Text>
                </Table.Td>
              </Table.Tr>
            );
          })}
        </Table.Tbody>
      </Table>
      <Alert color={t.color} variant="light" icon={result.tailnet.result === "failed" ? <IconAlertTriangle size={18} /> : <IconCheck size={18} />} title="Tailnet">
        <Text size="sm">{t.text}</Text>
        {result.tailnet.message && (
          <Text size="sm" mt={4}>
            {result.tailnet.message}
          </Text>
        )}
      </Alert>
    </Stack>
  );
}

export function ApplyDialog({ rev, policy, onClose, onApplied }: { rev: number; policy: Policy; onClose: () => void; onApplied: (r: PolicyApplyResult) => void }) {
  const check = useQuery({
    queryKey: ["policy", "apply-check", rev],
    // the saved revision itself: the tailnet block's marker names it, as Apply writes it
    queryFn: () => api.post<PolicyCheckResult>("/policy/check", { policy, rev }),
    staleTime: 0,
    gcTime: 0,
    retry: false,
  });
  const [writeTailnet, setWriteTailnet] = useState(true);
  const apply = useMutation({
    mutationFn: () => api.post<PolicyApplyResult>("/policy/apply", { rev, tailnet: writeTailnet }),
    onSuccess: (r) => onApplied(r),
  });
  const t = check.data?.tailnet;
  const blocked = (check.data?.problems.length ?? 0) > 0;
  return (
    <Modal opened onClose={onClose} title={apply.data ? `Revision ${rev} applied` : `Apply revision ${rev}?`} size="xl">
      {apply.data ? (
        <Stack gap="md">
          <ApplyResultView result={apply.data} />
          <Group justify="flex-end">
            <Button onClick={onClose}>Close</Button>
          </Group>
        </Stack>
      ) : check.isPending ? (
        <Loading label="Working out what changes…" />
      ) : check.isError ? (
        <Stack gap="md">
          <ErrorAlert error={check.error} title="Couldn't work out what applying changes" onRetry={() => void check.refetch()} />
          <Group justify="flex-end">
            <Button variant="default" onClick={onClose}>
              Cancel
            </Button>
          </Group>
        </Stack>
      ) : (
        <Stack gap="md">
          {blocked ? (
            <Alert color="red" variant="light" icon={<IconAlertTriangle size={18} />} title="This revision has problems: it can't be applied">
              <List size="sm" spacing={2}>
                {check.data.problems.map((p, i) => (
                  <List.Item key={i}>
                    {problemPlace(p.path, policy)}: {p.message}
                  </List.Item>
                ))}
              </List>
            </Alert>
          ) : (
            <Summary check={check.data} writeTailnet={writeTailnet} />
          )}
          {check.data.warnings.length > 0 && (
            <Text size="sm" c="dimmed">
              {check.data.warnings.length} warning{check.data.warnings.length === 1 ? "" : "s"}: Check shows them.
            </Text>
          )}
          {t?.managed && t.canWrite && (
            <Checkbox
              label="Also write the SegAP block in the tailnet policy file"
              description="Only the block between SegAP's two comment lines changes; the rest of the policy file stays as it is."
              checked={writeTailnet}
              onChange={(e) => setWriteTailnet(e.currentTarget.checked)}
            />
          )}
          <Text size="xs" c="dimmed">
            Each phone and router gets its rules through its configuration, without restarting its hotspot. Devices whose rules don't change aren't touched.
          </Text>
          <Group justify="flex-end">
            <Button variant="default" onClick={onClose}>
              Cancel
            </Button>
            <Button onClick={() => apply.mutate()} loading={apply.isPending} disabled={blocked}>
              Apply revision {rev}
            </Button>
          </Group>
        </Stack>
      )}
    </Modal>
  );
}
