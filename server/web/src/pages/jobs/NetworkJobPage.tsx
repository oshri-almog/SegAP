/*
 * The AP radio-change wizard: a network job (POST /jobs/network) that changes a HaLow network together, the AP and
 * every station it lists: the region, the channel and its width, the SSID, the password (typed, or a random one the
 * server makes and never shows), an open network, and under Advanced the AP's HaLow LAN. Stations apply first with a
 * longer revert timer, the AP last with a shorter one; the server confirms only once every unit is back with the
 * change, else everything goes back by itself.
 * Steps: the access point, the change (checked here with the shared rules as you type), the server's plan (POST
 * /jobs/network/plan: every unit with what it gets and why it can't be in the job, the phone link update, the guard
 * rules to acknowledge), then start, which opens the job's page.
 * Opened from a unit's configuration (`?ap=<id>`, the change in the router state) it starts with that change filled in.
 */
import {
  Alert, Anchor, Badge, Button, Group, List, NumberInput, Paper, PasswordInput, SegmentedControl, Select, Stack, Stepper, Switch, Table, Text, TextInput,
} from "@mantine/core";
import { IconAlertTriangle, IconPlayerPlay, IconWifi } from "@tabler/icons-react";
import {
  CONFIRM_S_MAX, CONFIRM_S_MIN, HALOW_REGIONS, NETWORK_TIMER_GAP_S, getPath, networkChangeProblems, networkPaths, networkTimers,
  type GuardHit, type JobDetail, type NetworkChange, type NetworkJobPlan, type NetworkPlanUnit, type NodeSummary,
} from "@segap/shared";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { Link, useLocation, useNavigate, useSearchParams } from "react-router";
import { ApiError, api } from "../../api/client";
import { notifyError, notifySuccess, sentence } from "../../api/errors";
import { qk, useNodeConfig, useNodes } from "../../api/hooks";
import { useChannels } from "../../api/jobs";
import { useRole } from "../../auth/roles";
import { ErrorAlert, InfoAlert, Loading, PageHeader, SectionCard } from "../../components/common";
import { describeNetworkChange } from "../../lib/jobs";
import { GuardChecklist, RelayText } from "./parts";

type J = Record<string, unknown>;
type PassMode = "keep" | "generate" | "set" | "open";

const LAN_TEXT = [
  ["ip", "HaLow LAN address (the AP's)"],
  ["mask", "Netmask"],
  ["dhcp_start", "DHCP pool start"],
  ["dhcp_end", "DHCP pool end"],
] as const;

interface Form {
  region: string | null;
  /** "ch:bw" or null (keep). */
  chbw: string | null;
  ssid: string;
  passMode: PassMode;
  pass: string;
  lan: Record<string, string>;
  nat: boolean | null;
  dhcp: boolean | null;
  leaseMin: number | null;
  confirmS: number | null;
  stationConfirmS: number | null;
}

const emptyForm = (): Form => ({
  region: null, chbw: null, ssid: "", passMode: "keep", pass: "", lan: {}, nat: null, dhcp: null, leaseMin: null, confirmS: null, stationConfirmS: null,
});

/** The form filled in from a change (opened from a unit's configuration). */
function formOf(c: NetworkChange | null | undefined): Form {
  const f = emptyForm();
  if (!c) return f;
  if (c.region) f.region = c.region;
  if (c.channel !== undefined && c.bw !== undefined) f.chbw = `${c.channel}:${c.bw}`;
  else if (c.channel !== undefined) f.chbw = `${c.channel}:`;
  if (c.ssid) f.ssid = c.ssid;
  if (c.open === true) f.passMode = "open";
  else if (typeof c.pass === "string") {
    f.passMode = "set";
    f.pass = c.pass;
  } else if (c.pass) f.passMode = "generate";
  for (const [k] of LAN_TEXT) if (typeof c.lan?.[k] === "string") f.lan[k] = c.lan[k] as string;
  if (typeof c.lan?.nat === "boolean") f.nat = c.lan.nat;
  if (typeof c.lan?.dhcp === "boolean") f.dhcp = c.lan.dhcp;
  if (typeof c.lan?.lease_min === "number") f.leaseMin = c.lan.lease_min;
  return f;
}

/** The change the form makes against the AP's configuration [cfg]: only what differs from it. */
function changeOf(f: Form, cfg: J | null): NetworkChange {
  const cur = (p: string) => (cfg ? getPath(cfg, p) : undefined);
  const out: NetworkChange = {};
  if (f.region && f.region !== cur("halow.region")) out.region = f.region;
  if (f.chbw) {
    const [ch, bw] = f.chbw.split(":").map((x) => (x === "" ? NaN : Number(x)));
    if (Number.isInteger(ch) && ch !== cur("halow.channel")) out.channel = ch;
    if (bw === 1 || bw === 2 || bw === 4 || bw === 8) {
      if (bw !== cur("halow.bw")) out.bw = bw;
    }
  }
  if (f.ssid.trim() && f.ssid.trim() !== cur("halow.ssid")) out.ssid = f.ssid.trim();
  if (f.passMode === "generate") out.pass = { generate: true };
  else if (f.passMode === "set" && f.pass) out.pass = f.pass;
  else if (f.passMode === "open" && cur("halow.open") !== true) out.open = true;
  const lan: NonNullable<NetworkChange["lan"]> = {};
  for (const [k] of LAN_TEXT) {
    const v = (f.lan[k] ?? "").trim();
    if (v && v !== cur(`halow.lan.${k}`)) lan[k] = v;
  }
  if (f.nat !== null && f.nat !== cur("halow.lan.nat")) lan.nat = f.nat;
  if (f.dhcp !== null && f.dhcp !== cur("halow.lan.dhcp")) lan.dhcp = f.dhcp;
  if (f.leaseMin !== null && f.leaseMin !== cur("halow.lan.lease_min")) lan.lease_min = f.leaseMin;
  if (Object.keys(lan).length) out.lan = lan;
  return out;
}

function PlanUnitRow({ u }: { u: NetworkPlanUnit }) {
  return (
    <Table.Tr>
      <Table.Td>
        <Stack gap={0}>
          <Anchor component={Link} to={`/nodes/${u.nodeId}`} size="sm" fw={600}>
            {u.name}
          </Anchor>
          <RelayText relay={u.relay} />
        </Stack>
      </Table.Td>
      <Table.Td>{u.role === "ap" ? "access point (last)" : "station"}</Table.Td>
      <Table.Td>
        <Badge color={u.ok ? "teal" : "red"} variant="light" size="sm">
          {u.ok ? "ready" : "can't be in the job"}
        </Badge>
        {!u.online && <Badge ml={4} color="gray" variant="outline" size="sm">offline</Badge>}
      </Table.Td>
      <Table.Td>
        {u.paths.length ? (
          <Group gap={4}>
            {u.paths.map((p) => (
              <Badge key={p} variant="light" color="gray" ff="monospace" tt="none" size="sm">{p}</Badge>
            ))}
          </Group>
        ) : (
          <Text size="sm" c="dimmed">no change: the server checks it comes back</Text>
        )}
      </Table.Td>
      <Table.Td>{u.confirmS !== null ? `${u.confirmS} s` : "—"}</Table.Td>
      <Table.Td>
        {u.problems.length ? (
          <Text size="sm" c="red">{u.problems.map(sentence).join(" ")}</Text>
        ) : (
          <Text size="sm" c="dimmed">—</Text>
        )}
      </Table.Td>
    </Table.Tr>
  );
}

function PlanView({ plan }: { plan: NetworkJobPlan }) {
  return (
    <Stack gap="sm">
      <Table.ScrollContainer minWidth={900}>
        <Table verticalSpacing={6} fz="sm">
          <Table.Thead>
            <Table.Tr>
              <Table.Th>Unit</Table.Th>
              <Table.Th>Role</Table.Th>
              <Table.Th>Ready</Table.Th>
              <Table.Th>Gets</Table.Th>
              <Table.Th>Revert timer</Table.Th>
              <Table.Th>Problems</Table.Th>
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {plan.stations.map((u) => <PlanUnitRow key={u.nodeId} u={u} />)}
            <PlanUnitRow u={plan.ap} />
          </Table.Tbody>
        </Table>
      </Table.ScrollContainer>
      {plan.stations.length === 0 && <Text size="sm" c="dimmed">The AP lists no stations: only the AP changes.</Text>}
      <Text size="sm">
        Stations apply first with a {plan.timers.station} s revert timer, then the AP with {plan.timers.ap} s. The server confirms the AP, then
        each station, only once every unit is back and shows the change; if anything fails it stops confirming, and every unit goes back by itself.
      </Text>
      {plan.pass === "generate" && (
        <Text size="sm">The server makes a random HaLow password: it is sent to each unit encrypted, kept encrypted, and never shown here.</Text>
      )}
      {plan.unknownStations.length > 0 && (
        <Alert color="red" variant="light" icon={<IconAlertTriangle size={18} />} title="Stations the server doesn't know">
          <Text size="sm">
            The AP lists stations that match no unit here ({plan.unknownStations.join(", ")}). Every station must be in the job, or it would be
            left behind on the old network.
          </Text>
        </Alert>
      )}
      {plan.problems.length > 0 && (
        <Alert color="red" variant="light" icon={<IconAlertTriangle size={18} />} title="The job can't start">
          <List size="sm">{plan.problems.map((p) => <List.Item key={p}>{sentence(p)}</List.Item>)}</List>
        </Alert>
      )}
      {plan.warnings.length > 0 && (
        <Alert color="yellow" variant="light" title="Warnings">
          <List size="sm">{plan.warnings.map((p) => <List.Item key={p}>{sentence(p)}</List.Item>)}</List>
        </Alert>
      )}
      {plan.linkUpdate && (
        <InfoAlert title="The phone's USB link follows the HaLow LAN">
          {plan.linkUpdate.deviceName} routes the AP's stations ("Networks behind the RC32"): the job adds {plan.linkUpdate.add} to its link before the AP
          changes{plan.linkUpdate.remove ? `, and removes ${plan.linkUpdate.remove} once the job is done` : ""} (or the new one when it fails).
        </InfoAlert>
      )}
    </Stack>
  );
}

export function NetworkJobPage() {
  const { isOperator } = useRole();
  const [params] = useSearchParams();
  const location = useLocation();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const nodes = useNodes();
  const prefill = (location.state as { change?: NetworkChange } | null)?.change ?? null;
  const [apId, setApId] = useState<string | null>(params.get("ap"));
  const [step, setStep] = useState(apId ? 1 : 0);
  const [form, setForm] = useState<Form>(() => formOf(prefill));
  const [plan, setPlan] = useState<NetworkJobPlan | null>(null);
  const [guard, setGuard] = useState<GuardHit[] | null>(null);
  const [acked, setAcked] = useState<Set<string>>(new Set());
  const [comment, setComment] = useState("");
  const cfg = useNodeConfig(apId ?? "", false, !!apId);
  const apCfg = (cfg.data?.config ?? null) as J | null;
  const ap: NodeSummary | undefined = nodes.data?.find((n) => n.id === apId);
  const aps = useMemo(() => (nodes.data ?? []).filter((n) => n.halowMode === "ap"), [nodes.data]);
  const curRegion = apCfg ? (getPath(apCfg, "halow.region") as string | undefined) ?? null : null;
  const region = form.region ?? curRegion;
  const channels = useChannels(apId, region);

  const change = useMemo(() => changeOf(form, apCfg), [form, apCfg]);
  const problems = useMemo(() => (apCfg ? networkChangeProblems(change, apCfg) : []), [change, apCfg]);
  const paths = networkPaths(change);
  const timers = networkTimers(plan?.stations.length ?? 0, form.confirmS ?? undefined, form.stationConfirmS ?? undefined);
  const body = () => ({
    apId: apId!, change,
    ...(form.confirmS !== null ? { confirmS: form.confirmS } : {}), ...(form.stationConfirmS !== null ? { stationConfirmS: form.stationConfirmS } : {}),
  });
  // a new change needs a new plan
  useEffect(() => {
    setPlan(null);
    setGuard(null);
  }, [JSON.stringify(change), apId, form.confirmS, form.stationConfirmS]);

  const planIt = useMutation({
    mutationFn: () => api.post<NetworkJobPlan>("/jobs/network/plan", body()),
    meta: { silent: true },
    onSuccess: (p) => {
      setPlan(p);
      setGuard(p.guard);
      setStep(2);
    },
    onError: (e) => notifyError(e, "No plan"),
  });
  const start = useMutation({
    mutationFn: () => api.post<{ job: JobDetail }>("/jobs/network", { ...body(), acknowledge: [...acked], ...(comment.trim() ? { comment: comment.trim() } : {}) }),
    meta: { silent: true },
    onSuccess: (r) => {
      notifySuccess("The network change started: stations first, the AP last.", `Job #${r.job.id}`);
      void qc.invalidateQueries({ queryKey: qk.jobsAll });
      void qc.invalidateQueries({ queryKey: ["nodes"] });
      navigate(`/jobs/${r.job.id}`);
    },
    onError: (e) => {
      if (e instanceof ApiError && e.code === "guard_unacknowledged") {
        const d = e.details as { guard?: GuardHit[] } | undefined;
        setGuard(Array.isArray(d?.guard) ? d.guard : []);
        return;
      }
      if (e instanceof ApiError && e.code === "job_refused") {
        const d = e.details as { plan?: NetworkJobPlan } | undefined;
        if (d?.plan) setPlan(d.plan);
        notifyError(e, "The job can't start");
        return;
      }
      notifyError(e, "Not started");
    },
  });

  if (!isOperator) return <InfoAlert>Operators and admins change HaLow networks.</InfoAlert>;
  const missing = (guard ?? []).filter((g) => !acked.has(g.rule));
  const set = (p: Partial<Form>) => setForm((f) => ({ ...f, ...p }));
  const curCh = apCfg ? getPath(apCfg, "halow.channel") : undefined;
  const curBw = apCfg ? getPath(apCfg, "halow.bw") : undefined;
  const channelData = (channels.data?.channels ?? []).map((c) => ({
    value: `${c.ch}:${c.bw}`,
    label: `Channel ${c.ch} · ${c.bw} MHz${c.freqKhz ? ` · ${(c.freqKhz / 1000).toFixed(1)} MHz` : ""}${c.ch === curCh && c.bw === curBw ? " (now)" : ""}`,
  }));
  const empty = !Object.keys(change).length;

  return (
    <>
      <PageHeader
        back={{ to: "/jobs", label: "Jobs" }}
        title="Change a HaLow network"
        subtitle="The AP and every station it lists change together: stations first with a longer revert timer, the AP last; confirmed only once every unit is back"
      />
      <Stepper active={step} onStepClick={(s) => s < step && setStep(s)} allowNextStepsSelect={false} size="sm">
        <Stepper.Step label="Access point" description={ap?.name ?? "Which network"}>
          <SectionCard title="The network's access point">
            <Stack gap="sm">
              <Select
                label="Access point"
                description="A unit in HaLow AP mode. Its stations are the units it lists; every one of them must be paired with this server."
                placeholder="Pick an AP"
                data={aps.map((n) => ({ value: n.id, label: `${n.name}${n.manage.path !== "signed" ? " (not managed signed)" : ""}` }))}
                value={apId}
                onChange={(v) => {
                  setApId(v);
                  setForm(emptyForm());
                }}
                searchable
                nothingFoundMessage="No unit in AP mode"
                w={420}
              />
              <Group>
                <Button disabled={!apId} onClick={() => setStep(1)}>
                  Next
                </Button>
              </Group>
            </Stack>
          </SectionCard>
        </Stepper.Step>
        <Stepper.Step label="Change" description={empty ? "What to change" : describeNetworkChange(change)}>
          {!apId ? null : cfg.isPending ? (
            <Loading label="Reading the AP's configuration…" />
          ) : cfg.isError && !cfg.data ? (
            <ErrorAlert error={cfg.error} title="The AP's configuration isn't available" />
          ) : (
            <Stack gap="md">
              {cfg.data?.fetchError && (
                <Alert color="yellow" variant="light" title="The AP was not read now: these are its last stored values">
                  <Text size="sm">{sentence(cfg.data.fetchError)}</Text>
                </Alert>
              )}
              <SectionCard title="Radio">
                <Group align="flex-end" gap="md" wrap="wrap">
                  <Select
                    label="Region"
                    description={`Now ${curRegion ?? "?"}. Every unit of the network must use the same one.`}
                    data={HALOW_REGIONS}
                    value={form.region ?? curRegion}
                    onChange={(v) => set({ region: v && v !== curRegion ? v : null, chbw: v && v !== curRegion ? null : form.chbw })}
                    allowDeselect={false}
                    w={160}
                  />
                  <Select
                    label="Channel and width"
                    description={`Now channel ${String(curCh ?? "?")} at ${String(curBw ?? "?")} MHz (the AP's only: stations scan for it)`}
                    placeholder={channels.isPending ? "Loading the region's channels…" : "Keep"}
                    data={channelData}
                    value={form.chbw && channelData.some((c) => c.value === form.chbw) ? form.chbw : null}
                    onChange={(v) => set({ chbw: v })}
                    clearable
                    searchable
                    w={340}
                  />
                </Group>
              </SectionCard>
              <SectionCard title="Network">
                <Stack gap="sm">
                  <TextInput
                    label="SSID"
                    description={`Now ${String((apCfg && getPath(apCfg, "halow.ssid")) ?? "?")}. Blank keeps it.`}
                    value={form.ssid}
                    onChange={(e) => set({ ssid: e.currentTarget.value })}
                    maxLength={32}
                    w={340}
                  />
                  <Stack gap={4}>
                    <Text size="sm" fw={500}>Password</Text>
                    <SegmentedControl
                      value={form.passMode}
                      onChange={(v) => set({ passMode: v as PassMode })}
                      data={[
                        { value: "keep", label: "Keep" },
                        { value: "generate", label: "New random one" },
                        { value: "set", label: "Type one" },
                        { value: "open", label: "Open network" },
                      ]}
                      w="fit-content"
                    />
                    <Text size="xs" c="dimmed">
                      {form.passMode === "generate"
                        ? "The server makes a random WPA3 password, sends it to each unit encrypted and keeps it encrypted: nobody types or sees it. Moves the network off the default password."
                        : form.passMode === "open"
                          ? "Anyone in range can join an open network. Not recommended."
                          : form.passMode === "set"
                            ? "8-63 characters. Sent to each unit encrypted, never in clear."
                            : "The password stays as it is."}
                    </Text>
                    {form.passMode === "set" && (
                      <PasswordInput label="New HaLow password" value={form.pass} onChange={(e) => set({ pass: e.currentTarget.value })} maxLength={63} autoComplete="new-password" w={340} />
                    )}
                  </Stack>
                </Stack>
              </SectionCard>
              <SectionCard title="Advanced: the AP's HaLow LAN">
                <Stack gap="sm">
                  <Text size="xs" c="dimmed">
                    Its stations get their addresses from the AP: a new subnet moves them all. Blank keeps a value. The phone the AP is on gets the new
                    subnet on its USB link first.
                  </Text>
                  <Group gap="md" wrap="wrap" align="flex-end">
                    {LAN_TEXT.map(([k, label]) => (
                      <TextInput
                        key={k}
                        label={label}
                        placeholder={String((apCfg && getPath(apCfg, `halow.lan.${k}`)) ?? "")}
                        value={form.lan[k] ?? ""}
                        onChange={(e) => set({ lan: { ...form.lan, [k]: e.currentTarget.value } })}
                        w={180}
                      />
                    ))}
                    <NumberInput
                      label="Lease time (minutes)"
                      placeholder={String((apCfg && getPath(apCfg, "halow.lan.lease_min")) ?? "")}
                      value={form.leaseMin ?? ""}
                      onChange={(v) => set({ leaseMin: typeof v === "number" ? v : null })}
                      min={1}
                      allowDecimal={false}
                      w={160}
                    />
                  </Group>
                  <Group gap="lg">
                    <Switch
                      label="NAT to the AP's uplink"
                      checked={form.nat ?? (apCfg ? getPath(apCfg, "halow.lan.nat") === true : false)}
                      onChange={(e) => set({ nat: e.currentTarget.checked })}
                    />
                    <Switch
                      label="DHCP server"
                      checked={form.dhcp ?? (apCfg ? getPath(apCfg, "halow.lan.dhcp") !== false : true)}
                      onChange={(e) => set({ dhcp: e.currentTarget.checked })}
                    />
                  </Group>
                </Stack>
              </SectionCard>
              <SectionCard title="Revert timers">
                <Group gap="md" align="flex-end" wrap="wrap">
                  <NumberInput
                    label="The AP's (seconds)"
                    description="Shorter: the AP goes back first"
                    placeholder={String(timers.ap)}
                    value={form.confirmS ?? ""}
                    onChange={(v) => set({ confirmS: typeof v === "number" ? v : null })}
                    min={CONFIRM_S_MIN}
                    max={600}
                    allowDecimal={false}
                    w={220}
                  />
                  <NumberInput
                    label="The stations' (seconds)"
                    description={`At least ${NETWORK_TIMER_GAP_S} s longer than the AP's`}
                    placeholder={String(timers.station)}
                    value={form.stationConfirmS ?? ""}
                    onChange={(v) => set({ stationConfirmS: typeof v === "number" ? v : null })}
                    min={CONFIRM_S_MIN + NETWORK_TIMER_GAP_S}
                    max={CONFIRM_S_MAX}
                    allowDecimal={false}
                    w={220}
                  />
                </Group>
              </SectionCard>
              <Paper withBorder radius="md" p="sm">
                <Stack gap={4}>
                  {empty ? (
                    <Text size="sm" c="dimmed">Nothing changes yet.</Text>
                  ) : (
                    <>
                      <Text size="sm">
                        The AP gets <b>{paths.ap.join(", ")}</b>
                        {paths.station.length ? <>; every station gets <b>{paths.station.join(", ")}</b></> : "; the stations get no change (they find the AP again)"}.
                      </Text>
                    </>
                  )}
                  {problems.filter((p) => !empty || p !== "the change is empty").map((p) => (
                    <Text key={p} size="sm" c="red">{sentence(p)}</Text>
                  ))}
                </Stack>
              </Paper>
              <Group>
                <Button variant="default" onClick={() => setStep(0)}>
                  Back
                </Button>
                <Button onClick={() => planIt.mutate()} loading={planIt.isPending} disabled={empty || problems.length > 0}>
                  Show the plan
                </Button>
              </Group>
            </Stack>
          )}
        </Stepper.Step>
        <Stepper.Step label="Plan and start" description="Every unit, then go">
          {plan && (
            <Stack gap="md">
              <SectionCard title="The plan">
                <PlanView plan={plan} />
              </SectionCard>
              <GuardChecklist guard={guard ?? []} acked={acked} onChange={setAcked} />
              <TextInput label="Comment (optional)" value={comment} onChange={(e) => setComment(e.currentTarget.value)} maxLength={500} w={480} />
              <Group>
                <Button variant="default" onClick={() => setStep(1)}>
                  Back
                </Button>
                <Button
                  leftSection={<IconPlayerPlay size={16} />}
                  loading={start.isPending}
                  disabled={!plan.ok || missing.length > 0}
                  onClick={() => start.mutate()}
                >
                  Start the network change
                </Button>
                {!plan.ok && <Text size="sm" c="red">Fix the problems above first.</Text>}
                {plan.ok && missing.length > 0 && <Text size="sm" c="dimmed">Acknowledge each warning first.</Text>}
              </Group>
            </Stack>
          )}
        </Stepper.Step>
      </Stepper>
      {nodes.isSuccess && aps.length === 0 && (
        <InfoAlert color="gray" title="No access point">
          <Group gap={6}>
            <IconWifi size={16} />
            <Text size="sm">No unit runs as a HaLow AP: there is no network to change.</Text>
          </Group>
        </InfoAlert>
      )}
    </>
  );
}
