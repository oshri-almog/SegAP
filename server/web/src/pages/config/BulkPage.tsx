/*
 * Global config → Bulk actions (POST /bulk): one action on many devices and HaLow units at once. The scope is any
 * mix of a config set (its devices and units), a site, chosen devices and chosen units, narrowed to phones or routers;
 * the action one of BULK_ACTION_LABELS (a profile or a network picked where it needs one). A confirm names how many
 * devices and units it reaches; then each one's result: done, skipped (not for it), offline or failed with why.
 * Operators and admins run them.
 */
import { Anchor, Badge, Button, Checkbox, Group, MultiSelect, Paper, Select, SimpleGrid, Stack, Text, TextInput } from "@mantine/core";
import { modals } from "@mantine/modals";
import { IconBolt } from "@tabler/icons-react";
import {
  BULK_ACTIONS, BULK_ACTION_LABELS, UNIT_BULK_ACTIONS, bulkSchema, type BulkAction, type BulkRequest, type BulkResult, type ConfigSetView,
} from "@segap/shared";
import { useMutation } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { Link } from "react-router";
import { api } from "../../api/client";
import { useConfigSetViews, useConfigSets } from "../../api/configSets";
import { useDevices, useNodes, useSites } from "../../api/hooks";
import { useRole } from "../../auth/roles";
import { DataTable } from "../../components/DataTable";
import { ErrorAlert, InfoAlert, PageHeader, SectionCard } from "../../components/common";
import { BULK_RESULT_COLORS, bulkResultCounts } from "../../lib/configSets";
import { GlobalConfigTabs } from "./parts";

type Platform = "android" | "openwrt";

/** Actions only on HaLow units; set.sync is on both. */
const ONLY_UNITS: readonly BulkAction[] = ["unit.reboot", "unit.sync"];
const ID_RE = /^[a-z0-9]{1,16}$/;

/** The devices and units a scope reaches, as the server counts them (the union of what it names, devices narrowed by kind). */
export function scopeTargets(
  scope: { setId: string | null; siteId: string | null; deviceIds: string[]; nodeIds: string[]; platforms: Platform[] },
  data: { set: ConfigSetView | null; devices: { id: string; siteId: string | null; platform?: string | null }[]; nodes: { id: string; siteId: string | null }[] },
): { devices: Set<string>; units: Set<string> } {
  const devices = new Set<string>(scope.deviceIds);
  const units = new Set<string>(scope.nodeIds);
  if (scope.setId && data.set) {
    for (const d of data.set.members.devices) devices.add(d.deviceId);
    for (const u of data.set.members.units) units.add(u.nodeId);
  }
  if (scope.siteId) {
    for (const d of data.devices) if (d.siteId === scope.siteId) devices.add(d.id);
    for (const n of data.nodes) if (n.siteId === scope.siteId) units.add(n.id);
  }
  if (scope.platforms.length === 1) {
    const kind = new Map(data.devices.map((d) => [d.id, d.platform === "openwrt" ? "openwrt" : "android"]));
    for (const id of [...devices]) if (kind.get(id) !== scope.platforms[0]) devices.delete(id);
  }
  return { devices, units };
}

function ResultsView({ result }: { result: BulkResult }) {
  const c = bulkResultCounts(result);
  return (
    <Stack gap="sm">
      <Group gap="xs">
        {(["done", "skipped", "offline", "failed"] as const).map((k) => (
          <Badge key={k} variant="light" color={BULK_RESULT_COLORS[k]} tt="none">
            {c[k]} {k}
          </Badge>
        ))}
      </Group>
      <DataTable
        data={result.results}
        rowKey={(r) => `${r.kind}:${r.id}`}
        itemsName="results"
        minWidth={620}
        initialSort={{ key: "result", dir: "asc" }}
        empty={<Text size="sm" c="dimmed" p="sm">The scope reached no device or unit.</Text>}
        columns={[
          {
            key: "name",
            header: "Device or unit",
            sort: (r) => r.name.toLowerCase(),
            render: (r) => (
              <Anchor component={Link} to={r.kind === "device" ? `/devices/${r.id}` : `/nodes/${r.id}`} size="sm">
                {r.name}
              </Anchor>
            ),
          },
          { key: "kind", header: "Kind", sort: (r) => r.kind, render: (r) => <Text size="sm">{r.kind === "device" ? "SegAP device" : "HaLow unit"}</Text>, filter: (r) => r.kind },
          {
            key: "result",
            header: "Result",
            sort: (r) => ["failed", "offline", "done", "skipped"].indexOf(r.result),
            render: (r) => (
              <Badge size="sm" variant={r.result === "failed" ? "filled" : "light"} color={BULK_RESULT_COLORS[r.result]} tt="none">
                {r.result}
              </Badge>
            ),
            filter: (r) => r.result,
          },
          { key: "message", header: "Message", render: (r) => <Text size="sm" c={r.result === "failed" ? "red" : "dimmed"}>{r.message ?? ""}</Text> },
        ]}
      />
    </Stack>
  );
}

export function BulkPage() {
  const { isOperator } = useRole();
  const sets = useConfigSets();
  const views = useConfigSetViews((sets.data ?? []).map((s) => s.id));
  const sites = useSites();
  const devices = useDevices();
  const nodes = useNodes();

  const [setId, setSetId] = useState<string | null>(null);
  const [siteId, setSiteId] = useState<string | null>(null);
  const [deviceIds, setDeviceIds] = useState<string[]>([]);
  const [nodeIds, setNodeIds] = useState<string[]>([]);
  const [platforms, setPlatforms] = useState<Platform[]>([]);
  const [action, setAction] = useState<BulkAction | null>(null);
  const [item, setItem] = useState<string | null>(null);
  const [otherId, setOtherId] = useState("");
  const [result, setResult] = useState<BulkResult | null>(null);

  const allViews = views.map((q) => q.data?.set).filter((v): v is ConfigSetView => !!v);
  const set = allViews.find((v) => v.id === setId) ?? null;
  const targets = useMemo(
    () => scopeTargets({ setId, siteId, deviceIds, nodeIds, platforms }, { set, devices: devices.data ?? [], nodes: nodes.data ?? [] }),
    [setId, siteId, deviceIds, nodeIds, platforms, set, devices.data, nodes.data],
  );
  const needsProfile = action === "profile.select";
  const needsNetwork = action === "network.on" || action === "network.off";
  const itemChoices = useMemo(() => {
    const from = set ? [set] : allViews;
    return from
      .map((v) => ({
        group: v.name,
        items: (needsProfile ? v.doc.profiles : needsNetwork ? v.doc.networks : []).map((x) => ({ value: x.id, label: `${x.name} (${v.name})` })),
      }))
      .filter((g) => g.items.length > 0);
  }, [set, allViews, needsProfile, needsNetwork]);
  const pickedId = otherId.trim() || item || undefined;

  const reachDevices = action ? !ONLY_UNITS.includes(action) : true;
  const reachUnits = action ? (UNIT_BULK_ACTIONS as readonly string[]).includes(action) : true;
  const counted = (reachDevices ? targets.devices.size : 0) + (reachUnits ? targets.units.size : 0);

  const request: BulkRequest | null = action
    ? {
        scope: {
          ...(setId ? { setId } : {}),
          ...(siteId ? { siteId } : {}),
          ...(deviceIds.length ? { deviceIds } : {}),
          ...(nodeIds.length ? { nodeIds } : {}),
          ...(platforms.length ? { platforms } : {}),
        },
        action,
        ...(needsProfile && pickedId ? { profile: pickedId } : {}),
        ...(needsNetwork && pickedId ? { network: pickedId } : {}),
      }
    : null;
  const parsed = request ? bulkSchema.safeParse(request) : null;
  const problem = !action
    ? "Pick an action"
    : !parsed?.success
      ? parsed?.error.issues[0]?.message ?? "Not valid"
      : otherId.trim() && !ID_RE.test(otherId.trim())
        ? "An id is 1-16 lowercase letters and digits"
        : counted === 0
          ? "The scope reaches no device or unit for this action"
          : null;

  const run = useMutation({
    mutationFn: (body: BulkRequest) => api.post<BulkResult>("/bulk", body),
    meta: { silent: true },
    onMutate: () => setResult(null),
    onSuccess: (r) => setResult(r),
  });

  const confirm = () => {
    if (!request || problem) return;
    const parts = [
      reachDevices && targets.devices.size ? `${targets.devices.size} device${targets.devices.size === 1 ? "" : "s"}` : null,
      reachUnits && targets.units.size ? `${targets.units.size} unit${targets.units.size === 1 ? "" : "s"}` : null,
    ].filter(Boolean);
    modals.openConfirmModal({
      title: `${BULK_ACTION_LABELS[request.action]} on ${parts.join(" and ")}?`,
      children: (
        <Stack gap="xs">
          <Text size="sm">
            It runs on up to 8 at a time. Offline ones are listed as offline and not retried.
            {request.action === "unit.reboot" ? " Units in a job are refused; the others restart and are away for a minute." : ""}
            {request.action === "hotspot.stop" || request.action === "hotspot.restart" ? " Connected clients drop off." : ""}
          </Text>
        </Stack>
      ),
      labels: { confirm: BULK_ACTION_LABELS[request.action], cancel: "Cancel" },
      confirmProps: { color: request.action === "unit.reboot" || request.action === "hotspot.stop" ? "red" : undefined },
      onConfirm: () => run.mutate(request),
    });
  };

  const deviceData = (devices.data ?? []).slice().sort((a, b) => a.name.localeCompare(b.name)).map((d) => ({ value: d.id, label: `${d.name} (${d.platform === "openwrt" ? "router" : "phone"})` }));
  const nodeData = (nodes.data ?? []).slice().sort((a, b) => a.name.localeCompare(b.name)).map((n) => ({ value: n.id, label: n.name }));
  const actionData = [
    { group: "SegAP phones and routers", items: BULK_ACTIONS.filter((a) => !ONLY_UNITS.includes(a)).map((a) => ({ value: a, label: BULK_ACTION_LABELS[a] })) },
    { group: "HaLow units", items: ONLY_UNITS.map((a) => ({ value: a, label: BULK_ACTION_LABELS[a] })) },
  ];

  return (
    <>
      <PageHeader title="Global config" subtitle="One action on many phones, routers and HaLow units at once." />
      <GlobalConfigTabs />
      <Stack gap="md">
        {!isOperator && <InfoAlert>Operators and admins run bulk actions.</InfoAlert>}
        <SectionCard title="Which devices and units">
          <Stack gap="sm">
            <Text size="sm" c="dimmed">
              Everything you pick together: a set's devices and units, a site's, and the ones chosen by name.
            </Text>
            <SimpleGrid cols={{ base: 1, md: 2 }} spacing="md" verticalSpacing="sm">
              <Select label="Config set" placeholder="None" data={(sets.data ?? []).map((s) => ({ value: s.id, label: s.name }))} value={setId} onChange={(v) => { setSetId(v); setItem(null); }} clearable />
              <Select label="Site" placeholder="None" data={(sites.data ?? []).map((s) => ({ value: s.id, label: s.name }))} value={siteId} onChange={setSiteId} clearable />
              <MultiSelect label="Devices" placeholder="Pick phones and routers" data={deviceData} value={deviceIds} onChange={setDeviceIds} searchable clearable />
              <MultiSelect label="HaLow units" placeholder="Pick units" data={nodeData} value={nodeIds} onChange={setNodeIds} searchable clearable />
            </SimpleGrid>
            <Stack gap={4}>
              <Text size="sm" fw={500}>
                Only these kinds of device
              </Text>
              <Checkbox.Group value={platforms} onChange={(v) => setPlatforms(v as Platform[])}>
                <Group gap="md">
                  <Checkbox value="android" label="Phones" />
                  <Checkbox value="openwrt" label="Routers" />
                </Group>
              </Checkbox.Group>
              <Text size="xs" c="dimmed">
                None ticked: both. HaLow units are not narrowed by this.
              </Text>
            </Stack>
            <Text size="sm">
              Reaches {targets.devices.size} device{targets.devices.size === 1 ? "" : "s"} and {targets.units.size} unit{targets.units.size === 1 ? "" : "s"}.
            </Text>
          </Stack>
        </SectionCard>

        <SectionCard title="Action">
          <Stack gap="sm">
            <Select
              label="Action"
              placeholder="Pick an action"
              data={actionData}
              value={action}
              onChange={(v) => {
                setAction(v as BulkAction | null);
                setItem(null);
                setOtherId("");
              }}
              maw={360}
            />
            {(needsProfile || needsNetwork) && (
              <Group align="flex-end" gap="sm" wrap="wrap">
                <Select
                  label={needsProfile ? "Profile" : "Network"}
                  description={set ? `From the set ${set.name}` : "From the config sets (the same id on every device)"}
                  placeholder={itemChoices.length ? "Pick one" : "No set has one"}
                  data={itemChoices}
                  value={item}
                  onChange={setItem}
                  searchable
                  clearable
                  w={320}
                />
                <TextInput
                  label="Or an id on the devices"
                  description="A device's own one, such as p2 or g1"
                  placeholder={needsProfile ? "p2" : "g1"}
                  value={otherId}
                  onChange={(e) => setOtherId(e.currentTarget.value)}
                  w={220}
                  ff="monospace"
                />
              </Group>
            )}
            {action && (
              <Text size="xs" c="dimmed">
                {ONLY_UNITS.includes(action)
                  ? "On HaLow units only: phones and routers in the scope are skipped."
                  : action === "set.sync"
                    ? "On phones, routers and HaLow units: each syncs with the set it follows (a failed one is retried)."
                    : "On phones and routers only: HaLow units in the scope are skipped."}
              </Text>
            )}
            {problem && action && (
              <Text size="sm" c="orange">
                {problem}
              </Text>
            )}
            <Group>
              <Button leftSection={<IconBolt size={16} />} disabled={!isOperator || !!problem} loading={run.isPending} onClick={confirm}>
                Run…
              </Button>
            </Group>
          </Stack>
        </SectionCard>

        {run.isError && <ErrorAlert error={run.error} title="The action didn't run" />}
        {result && (
          <Paper withBorder radius="md" p="md">
            <Stack gap="sm">
              <Text fw={600}>{BULK_ACTION_LABELS[result.action]}: results</Text>
              <ResultsView result={result} />
            </Stack>
          </Paper>
        )}
      </Stack>
    </>
  );
}
