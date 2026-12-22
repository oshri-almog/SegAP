/*
 * Admin → Tailscale, "Public enrollment (Tailscale Funnel)": publishes only the enrollment endpoint (POST
 * /api/v1/agent/enroll on port 8443) to the internet, so a router without Tailscale can enroll and get a key to join
 * the tailnet. Off by default; the server sets it up and keeps it as the setting says (Admin → Tailscale shows what
 * Tailscale has, and why it is not published when it is not).
 */
import { Alert, Badge, Group, Stack, Text } from "@mantine/core";
import { modals } from "@mantine/modals";
import { IconAlertTriangle } from "@tabler/icons-react";
import type { TsFunnelState, TsFunnelStatus } from "@segap/shared";
import { useMutation, useQueryClient, type UseQueryResult } from "@tanstack/react-query";
import { api } from "../../../api/client";
import { notifySuccess, sentence } from "../../../api/errors";
import { qk } from "../../../api/hooks";
import { CopyIcon, KeyValue, Mono, QueryView, RelativeTime, SectionCard } from "../../../components/common";
import { SwitchRow } from "../../devices/config/shared";

const STATE: Record<TsFunnelState, { label: string; color: string }> = {
  on: { label: "Published", color: "teal" },
  off: { label: "Off", color: "gray" },
  error: { label: "Not published", color: "red" },
  unavailable: { label: "Unavailable", color: "orange" },
};

function confirmOn(path: string, port: number, onConfirm: () => void) {
  modals.openConfirmModal({
    title: "Publish the enrollment endpoint to the internet?",
    children: (
      <Stack gap="xs">
        <Text size="sm">
          Tailscale Funnel then publishes only <Mono>POST {path}</Mono> on port {port}. The UI, the API and the devices' connections stay on the
          tailnet. Anyone on the internet can reach that one endpoint, but only an unused enrollment code enrolls; attempts are rate limited per address.
        </Text>
        <Text size="sm">Turn it off again when no router is waiting to enroll.</Text>
      </Stack>
    ),
    labels: { confirm: "Publish", cancel: "Cancel" },
    onConfirm,
  });
}

function FunnelBody({ f }: { f: TsFunnelStatus }) {
  const qc = useQueryClient();
  const save = useMutation({
    mutationFn: (enabled: boolean) => api.put<TsFunnelStatus>("/tailscale/funnel", { enabled }),
    onSuccess: (r) => {
      qc.setQueryData(qk.tailscaleFunnel, r);
      notifySuccess(r.enabled ? (r.state === "on" ? "Public enrollment is published." : "Public enrollment is on, but not published yet: see why below.") : "Public enrollment is off.");
    },
  });
  const s = STATE[f.state];
  const st = f.stats;
  return (
    <Stack gap="sm">
      <SwitchRow
        label="Publish the enrollment endpoint"
        description={`For routers without Tailscale (e.g. one with little flash): only POST ${f.path} on port ${f.port} is published through Tailscale Funnel, and it takes router codes only (Enrollment → New code → Router). With Tailscale API access that creates keys, such a router also gets a single-use key to join the tailnet (revoked once it is on the tailnet, or after an hour).`}
        checked={f.enabled}
        onChange={(v) => (v ? confirmOn(f.path, f.port, () => save.mutate(true)) : save.mutate(false))}
        disabled={save.isPending}
      />
      <KeyValue
        labelWidth={110}
        items={[
          ["State", <Badge key="s" color={s.color} variant="light">{s.label}</Badge>],
          f.publicUrl ? [
            "Public URL",
            <Group key="u" gap={6} wrap="nowrap">
              <Text size="sm" ff="monospace" style={{ wordBreak: "break-all" }} data-testid="funnel-url">
                {f.publicUrl}
              </Text>
              <CopyIcon value={f.publicUrl} />
            </Group>,
          ] : null,
          f.changedAt ? ["Changed", <Text key="c" size="sm">{f.changedBy ? `${f.changedBy}, ` : ""}<RelativeTime value={f.changedAt} /></Text>] : null,
          (st.requests > 0 || f.enabled) && [
            "Requests",
            <Text key="r" size="sm">
              {st.requests} since <RelativeTime value={st.since} />: {st.enrolled} enrolled, {st.failed} refused, {st.rateLimited} rate limited
              {st.lastFailureAt && (
                <>
                  {" "}(last refused <RelativeTime value={st.lastFailureAt} />)
                </>
              )}
            </Text>,
          ],
        ]}
      />
      {f.error && (
        <Alert color={f.state === "unavailable" ? "orange" : "red"} variant="light" icon={<IconAlertTriangle size={18} />} data-testid="funnel-error">
          {sentence(f.error)}
        </Alert>
      )}
      {f.enabled && (
        <Text size="xs" c="dimmed">
          The tailnet policy must allow Funnel for this server: in the admin console's access controls, nodeAttrs {"{"} "target": ["tag:segap-mgmt"],
          "attr": ["funnel"] {"}"}, with HTTPS certificates on.
        </Text>
      )}
    </Stack>
  );
}

export function FunnelCard({ query }: { query: UseQueryResult<TsFunnelStatus> }) {
  return (
    <SectionCard title="Public enrollment (Tailscale Funnel)">
      <QueryView query={query}>{(f) => <FunnelBody f={f} />}</QueryView>
    </SectionCard>
  );
}
