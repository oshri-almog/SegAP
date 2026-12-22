/*
 * Better APs for units where they are (GET /geo/recommendations) and applying the proposed BASE order
 * (POST /nodes/:id/bases, an ordinary config change with history). Apply is offered only for a unit that is
 * online and manageable (the recommendation's own `online` and `manageable`) and whose phone is not known to be
 * unapproved; the order goes with the `rev` of the configuration it was reviewed against (`baseRev`, 409 when the
 * unit's configuration changed since: the dialog reloads it).
 */
import { Alert, Anchor, Badge, Button, Group, HoverCard, Modal, NumberInput, Paper, Radio, Stack, Table, Text, TextInput, Tooltip } from "@mantine/core";
import { IconAlertTriangle, IconArrowRight, IconChecks } from "@tabler/icons-react";
import type { ApRecommendation, NodeSummary } from "@segap/shared";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { Link } from "react-router";
import { ApiError, api, seg } from "../../api/client";
import { notifySuccess, sentence } from "../../api/errors";
import { qk, useNodeConfig, useNodes, useRecommendations } from "../../api/hooks";
import { useRole } from "../../auth/roles";
import { DataTable } from "../../components/DataTable";
import { Empty, ErrorAlert, Hint, Loading, Mono, SectionCard, SignalText } from "../../components/common";
import { DASH, formatPct } from "../../lib/format";
import { unapprovedReason } from "../nodes/NodeTrust";

/** BSSID → AP name, from a recommendation's candidates. */
function namesOf(r: ApRecommendation): Map<string, string> {
  const m = new Map<string, string>();
  for (const c of r.candidates) if (c.bssid) m.set(c.bssid.toLowerCase(), c.apName);
  if (r.best?.bssid) m.set(r.best.bssid.toLowerCase(), r.best.apName);
  return m;
}

function sameOrder(a: string[] | null, b: string[]): boolean {
  return !!a && a.length === b.length && a.every((x, i) => x.toLowerCase() === b[i]!.toLowerCase());
}

function BasesList({ bases, names }: { bases: string[] | null; names: Map<string, string> }) {
  if (!bases || bases.length === 0) return <Text size="sm" c="dimmed">none set (any AP with the network's name)</Text>;
  return (
    <Stack gap={6}>
      {bases.map((b, i) => (
        <Group key={b + i} gap={8} wrap="nowrap" align="flex-start">
          <Badge size="sm" variant="light" circle>
            {i + 1}
          </Badge>
          <Stack gap={0} style={{ minWidth: 0 }}>
            <Text size="sm" fw={500} style={{ whiteSpace: "nowrap" }}>
              {names.get(b.toLowerCase()) ?? "unknown AP"}
            </Text>
            <Mono size="xs">{b}</Mono>
          </Stack>
        </Group>
      ))}
    </Stack>
  );
}

/** Why the proposed order can't be applied to the unit, or null (the reason is shown next to the button). */
export function applyBlocked(r: ApRecommendation, n: Pick<NodeSummary, "via"> | undefined): string | null {
  if (r.proposedBases.length === 0) return "No BASE order to propose";
  if (sameOrder(r.currentBases, r.proposedBases)) return "Already in this order";
  if (!r.online) return "The unit is offline";
  if (!r.manageable) return "Read-only unit: the server can't make admin calls to it (turn on remote admin on it, or its phone is offline)";
  // the server refuses it through a phone not approved for the unit (403 node_unapproved)
  return n ? unapprovedReason(n) : null;
}

const isConflict = (e: unknown) => e instanceof ApiError && e.code === "conflict";

function ApplyModal({ r, onClose }: { r: ApRecommendation; onClose: () => void }) {
  const qc = useQueryClient();
  const names = namesOf(r);
  const [when, setWhen] = useState<"now" | "reboot">("now");
  const [comment, setComment] = useState("");
  // the configuration the order is reviewed against: its rev goes along (baseRev), so a change made meanwhile is
  // refused (409) instead of overwritten
  const cfg = useNodeConfig(r.nodeId, false);
  const [changed, setChanged] = useState<string | null>(null);
  const apply = useMutation({
    mutationFn: () =>
      api.post<{ rev: string; message?: string }>(`/nodes/${seg(r.nodeId)}/bases`, {
        bases: r.proposedBases,
        apply: when === "now",
        comment: comment.trim() || undefined,
        baseRev: cfg.data?.rev,
      }),
    meta: { silent: true },
    onMutate: () => setChanged(null),
    onError: (e) => {
      if (isConflict(e)) {
        // changed on the unit since: reload its configuration and the recommendations, then review again
        setChanged(e.message);
        void cfg.refetch();
        void qc.invalidateQueries({ queryKey: qk.recommendationsAll });
      }
    },
    onSuccess: (res) => {
      notifySuccess(res.message || (when === "now" ? `${r.name} uses the new BASE order now.` : `${r.name} uses the new BASE order after its next restart.`), "BASE order saved");
      void qc.invalidateQueries({ queryKey: qk.recommendationsAll });
      void qc.invalidateQueries({ queryKey: qk.nodeConfigAll(r.nodeId) });
      void qc.invalidateQueries({ queryKey: qk.nodeHistory(r.nodeId) });
      onClose();
    },
  });
  return (
    <Modal opened onClose={onClose} title={`BASE order for ${r.name}`} size="lg">
      <Stack gap="md">
        <Text size="sm">
          The unit tries its BASEs in this order (<Mono size="xs">halow.bases</Mono>; names are kept with their BSSID). This is a
          normal configuration change, kept in the unit's history.
        </Text>
        <Group align="flex-start" wrap="nowrap" gap="lg">
          <Stack gap={4} style={{ flex: 1 }}>
            <Text size="xs" fw={700} tt="uppercase" c="dimmed">
              Now
            </Text>
            <BasesList bases={r.currentBases} names={names} />
          </Stack>
          <IconArrowRight size={18} style={{ marginTop: 22, flexShrink: 0 }} />
          <Stack gap={4} style={{ flex: 1 }}>
            <Text size="xs" fw={700} tt="uppercase" c="dimmed">
              Proposed
            </Text>
            <BasesList bases={r.proposedBases} names={names} />
          </Stack>
        </Group>
        <Radio.Group label="When" value={when} onChange={(v) => setWhen(v === "reboot" ? "reboot" : "now")}>
          <Stack gap={6} mt={6}>
            <Radio value="now" label="Apply now" description="The unit restarts to use it: its link and everything behind it drop for about half a minute." />
            <Radio value="reboot" label="At the next restart" description="Saved on the unit; used when it next restarts." />
          </Stack>
        </Radio.Group>
        <TextInput label="Comment (optional)" value={comment} onChange={(e) => setComment(e.currentTarget.value)} maxLength={500} />
        {cfg.isFetching && <Loading label="Reading the unit's configuration…" />}
        {cfg.data?.fetchError && !cfg.isFetching && (
          <Text size="sm" c="dimmed">
            The unit's configuration could not be read just now ({sentence(cfg.data.fetchError)}) Applying asks the unit again.
          </Text>
        )}
        {changed && (
          <Alert color="orange" variant="light" icon={<IconAlertTriangle size={18} />} title="Changed on the unit, reloaded">
            {sentence(changed)} Its configuration was read again: check the order and apply again.
          </Alert>
        )}
        {apply.error && !isConflict(apply.error) && <ErrorAlert error={apply.error} title="Not applied" />}
        <Group justify="flex-end">
          <Button variant="default" onClick={onClose}>
            Cancel
          </Button>
          <Button color="orange" leftSection={<IconChecks size={16} />} loading={apply.isPending} disabled={cfg.isFetching} onClick={() => apply.mutate()}>
            {when === "now" ? "Apply and restart" : "Save"}
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
}

function Candidates({ r }: { r: ApRecommendation }) {
  if (r.candidates.length === 0) return <Text size="sm" c="dimmed">{DASH}</Text>;
  return (
    <HoverCard width={360} withArrow shadow="md" position="left">
      <HoverCard.Target>
        <Anchor component="button" size="sm">
          {r.candidates.length} AP{r.candidates.length === 1 ? "" : "s"}
        </Anchor>
      </HoverCard.Target>
      <HoverCard.Dropdown>
        <Table fz="xs" verticalSpacing={2}>
          <Table.Thead>
            <Table.Tr>
              <Table.Th>AP</Table.Th>
              <Table.Th>Median</Table.Th>
              <Table.Th>n</Table.Th>
              <Table.Th>Loss</Table.Th>
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {[...r.candidates]
              .sort((a, b) => b.rssiMed - a.rssiMed)
              .map((c) => (
                <Table.Tr key={c.ap}>
                  <Table.Td>{c.apName}</Table.Td>
                  <Table.Td>{Math.round(c.rssiMed)} dBm</Table.Td>
                  <Table.Td>{c.n}</Table.Td>
                  <Table.Td>{c.lossAvg !== null ? formatPct(c.lossAvg, 1) : DASH}</Table.Td>
                </Table.Tr>
              ))}
          </Table.Tbody>
        </Table>
      </HoverCard.Dropdown>
    </HoverCard>
  );
}

export function RecommendationsView() {
  const { isOperator } = useRole();
  const [radiusM, setRadiusM] = useState<number>(75);
  const [marginDb, setMarginDb] = useState<number>(6);
  const [minSamples, setMinSamples] = useState<number>(5);
  const recs = useRecommendations({ radiusM, marginDb, minSamples });
  const nodes = useNodes();
  const nodeById = useMemo(() => new Map((nodes.data ?? []).map((n) => [n.id, n])), [nodes.data]);
  const [applying, setApplying] = useState<ApRecommendation | null>(null);


  return (
    <Stack gap="sm">
      <Paper withBorder radius="md" p="sm">
        <Group gap="sm" align="flex-end" wrap="wrap">
          <NumberInput label="Search radius (m)" size="xs" value={radiusM} onChange={(v) => setRadiusM(typeof v === "number" ? v : 75)} min={10} max={2000} step={25} w={130} allowDecimal={false} />
          <NumberInput label="Margin (dB)" size="xs" value={marginDb} onChange={(v) => setMarginDb(typeof v === "number" ? v : 6)} min={0} max={40} w={100} />
          <NumberInput label="Min samples" size="xs" value={minSamples} onChange={(v) => setMinSamples(typeof v === "number" ? v : 5)} min={1} max={200} w={100} allowDecimal={false} />
          <Hint>
            For each remote unit, the APs heard around its position (signal samples within the radius) are compared with its
            current AP; a better one by at least the margin is recommended.
          </Hint>
        </Group>
      </Paper>
      <SectionCard title="Recommendations" p="xs">
        {recs.isPending ? (
          <Loading />
        ) : recs.isError ? (
          <ErrorAlert error={recs.error} onRetry={() => void recs.refetch()} />
        ) : (
          <DataTable
            data={recs.data}
            rowKey={(r) => r.nodeId}
            minWidth={980}
            initialSort={{ key: "gain", dir: "desc" }}
            empty={
              <Empty title="No recommendations">
                Every positioned remote unit is on its best AP, or there aren't enough signal samples around it yet. Samples come
                from the units' links and from HaLow scans (Actions tab of a unit).
              </Empty>
            }
            columns={[
              {
                key: "name",
                header: "Unit",
                render: (r) => (
                  <Anchor component={Link} to={`/nodes/${r.nodeId}/location`} size="sm" fw={600}>
                    {r.name}
                  </Anchor>
                ),
                sort: (r) => r.name,
              },
              {
                key: "current",
                header: "Current AP",
                render: (r) => (
                  <Stack gap={0}>
                    <Text size="sm">{r.current.apName ?? r.current.ap ?? DASH}</Text>
                    <SignalText rssi={r.current.rssiMed} />
                  </Stack>
                ),
                sort: (r) => r.current.rssiMed,
              },
              {
                key: "best",
                header: "Best AP",
                render: (r) =>
                  r.best ? (
                    <Stack gap={0}>
                      <Text size="sm" fw={500}>
                        {r.best.apName}
                      </Text>
                      <SignalText rssi={r.best.rssiMed} />
                    </Stack>
                  ) : (
                    <Text size="sm" c="dimmed">{DASH}</Text>
                  ),
                sort: (r) => r.best?.rssiMed,
              },
              {
                key: "gain",
                header: "Gain",
                render: (r) =>
                  r.best ? (
                    <Badge color={r.best.gainDb >= 10 ? "teal" : r.best.gainDb > 0 ? "lime" : "gray"} variant="light" tt="none">
                      {r.best.gainDb > 0 ? "+" : ""}
                      {r.best.gainDb.toFixed(1)} dB
                    </Badge>
                  ) : (
                    DASH
                  ),
                sort: (r) => r.best?.gainDb,
              },
              {
                key: "n",
                header: "Samples",
                render: (r) => (r.best ? (r.candidates.find((c) => c.ap === r.best!.ap)?.n ?? DASH) : DASH),
                sort: (r) => (r.best ? r.candidates.find((c) => c.ap === r.best!.ap)?.n : null),
                align: "right",
              },
              { key: "cands", header: "Heard", render: (r) => <Candidates r={r} /> },
              { key: "reason", header: "Reason", render: (r) => <Text size="sm" lineClamp={3}>{r.reason}</Text> },
              {
                key: "apply",
                header: "",
                align: "right",
                render: (r) => {
                  if (!isOperator) return null;
                  const blocked = applyBlocked(r, nodeById.get(r.nodeId));
                  if (blocked) {
                    return (
                      <Stack gap={2} align="flex-end">
                        <Button size="compact-xs" variant="light" color="orange" disabled>
                          Apply BASE order
                        </Button>
                        <Text size="xs" c="dimmed" ta="right" maw={220}>
                          {blocked}
                        </Text>
                      </Stack>
                    );
                  }
                  return (
                    <Tooltip label="Review and apply the proposed BASE order" withArrow>
                      <Button size="compact-xs" variant="light" color="orange" onClick={() => setApplying(r)}>
                        Apply BASE order
                      </Button>
                    </Tooltip>
                  );
                },
              },
            ]}
          />
        )}
      </SectionCard>
      {applying && <ApplyModal r={applying} onClose={() => setApplying(null)} />}
    </Stack>
  );
}
