/*
 * Admin → Tailscale, "Public enrollment (Tailscale Funnel)": publishes only the enrollment endpoint (POST
 * /api/v1/agent/enroll on port 8443) to the internet, so a router without Tailscale can enroll and get a key to join
 * the tailnet. Three modes: Off, Automatic (the default: open only while a router code is open) and On (always). The
 * server keeps Tailscale as the mode says; the card shows what Tailscale has, and why it is not published when it is not.
 */
import { Alert, Badge, Group, SegmentedControl, Stack, Text } from "@mantine/core";
import { modals } from "@mantine/modals";
import { IconAlertTriangle } from "@tabler/icons-react";
import type { TsFunnelMode, TsFunnelState, TsFunnelStatus } from "@segap/shared";
import { useMutation, useQueryClient, type UseQueryResult } from "@tanstack/react-query";
import { api } from "../../../api/client";
import { notifySuccess, sentence } from "../../../api/errors";
import { qk } from "../../../api/hooks";
import { CopyIcon, KeyValue, Mono, QueryView, RelativeTime, SectionCard } from "../../../components/common";
import { formatDateTime } from "../../../lib/format";

const STATE: Record<TsFunnelState, { label: string; color: string }> = {
  on: { label: "Published", color: "teal" },
  off: { label: "Off", color: "gray" },
  error: { label: "Not published", color: "red" },
  unavailable: { label: "Unavailable", color: "orange" },
};

const MODES: { value: TsFunnelMode; label: string }[] = [
  { value: "off", label: "Off" },
  { value: "auto", label: "Automatic" },
  { value: "on", label: "On" },
];

const MODE_HELP: Record<TsFunnelMode, string> = {
  off: "Never published: router codes work only over the tailnet.",
  auto: "Published only while a router enrollment code is open: creating one opens it, and it closes when the last one is used, expires or is deleted.",
  on: "Always published, whether or not a router code is open.",
};

function confirmOn(path: string, port: number, onConfirm: () => void) {
  modals.openConfirmModal({
    title: "Publish the enrollment endpoint to the internet all the time?",
    children: (
      <Stack gap="xs">
        <Text size="sm">
          Tailscale Funnel then publishes only <Mono>POST {path}</Mono> on port {port}. The UI, the API and the devices' connections stay on the
          tailnet. Anyone on the internet can reach that one endpoint, but only an unused enrollment code enrolls; attempts are rate limited per address.
        </Text>
        <Text size="sm">Automatic publishes it only while a router code is open, which is usually enough.</Text>
      </Stack>
    ),
    labels: { confirm: "Publish", cancel: "Cancel" },
    onConfirm,
  });
}

function FunnelBody({ f }: { f: TsFunnelStatus }) {
  const qc = useQueryClient();
  const save = useMutation({
    mutationFn: (mode: TsFunnelMode) => api.put<TsFunnelStatus>("/tailscale/funnel", { mode }),
    onSuccess: (r) => {
      qc.setQueryData(qk.tailscaleFunnel, r);
      notifySuccess(r.mode === "off" ? "Public enrollment is off."
        : r.mode === "auto" ? "Public enrollment is automatic: open while a router code is open."
          : r.state === "on" ? "Public enrollment is published." : "Public enrollment is on, but not published yet: see why below.");
    },
  });
  const mode = f.mode ?? (f.enabled ? "on" : "off");
  // automatic and nothing to publish: closed, not "off"
  const s = mode === "auto" && f.state === "off" ? { label: "Closed", color: "gray" } : STATE[f.state];
  const st = f.stats;
  return (
    <Stack gap="sm">
      <Text size="sm">
        For routers without Tailscale (e.g. one with little flash): only POST {f.path} on port {f.port} is published through Tailscale Funnel, and it takes
        router codes only (Enrollment → New code → Router). With Tailscale API access that creates keys, such a router also gets a single-use key to join the
        tailnet (revoked once it is on the tailnet, or after an hour).
      </Text>
      <SegmentedControl
        aria-label="Public enrollment"
        value={mode}
        onChange={(v) => {
          const m = v as TsFunnelMode;
          if (m === "on") confirmOn(f.path, f.port, () => save.mutate("on"));
          else save.mutate(m);
        }}
        data={MODES}
        disabled={save.isPending}
        w={320}
      />
      <Text size="xs" c="dimmed" data-testid="funnel-mode-help">
        {MODE_HELP[mode]}
      </Text>
      {mode === "auto" && (
        <Text size="sm" data-testid="funnel-auto">
          {f.auto?.open && f.auto.until ? (
            <>
              Open until {formatDateTime(f.auto.until)} ({f.auto.code?.name ? `router code for ${f.auto.code.name}` : "a router code"}).
            </>
          ) : (
            "Closed: no router code open."
          )}
        </Text>
      )}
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
      {mode !== "off" && (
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
