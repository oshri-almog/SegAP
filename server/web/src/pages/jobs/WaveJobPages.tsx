/*
 * Jobs over chosen units:
 * - a template in waves (POST /jobs/template): a saved partial configuration applied to the units N at a time, each
 *   change with a revert timer; the next wave starts once every change of the wave is confirmed, and the job stops
 *   after a failed wave. Units go stations first (a unit after the stations it is the AP of).
 * - new passwords (POST /jobs/rotate, admins): a random admin password and rescue Wi-Fi AP password per unit, made by
 *   the server, sent encrypted, kept encrypted, in waves like a template.
 * - a firmware rollout (POST /jobs/firmware): from the release channel (the units download a version) or from a firmware
 *   image the server keeps (a signed upload through each unit's phone; HaLowRouter 1.10); its plan first (POST
 *   /jobs/firmware/plan: lanes, one per access point, stations first and the AP last; what each unit runs and whether it
 *   needs force), then the rollout: one unit at a time per AP, each install waiting for its verify, stopped at the first
 *   failure.
 * A 409 guard_unacknowledged asks for the guard rules the template hits; a 409 job_refused lists what each unit lacks.
 */
import { Alert, Badge, Button, Checkbox, Group, NumberInput, Paper, SegmentedControl, Select, Stack, Table, Text, TextInput } from "@mantine/core";
import { IconAlertTriangle, IconCpu, IconPlayerPlay } from "@tabler/icons-react";
import {
  CONFIRM_S_DEFAULT, CONFIRM_S_MAX, CONFIRM_S_MIN, ROTATE_SECRETS, stationsFirst, wavesOf,
  type FirmwarePlan, type GuardHit, type JobDetail, type NodeSummary, type RotateSecret,
} from "@segap/shared";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router";
import { ApiError, api } from "../../api/client";
import { notifyError, notifySuccess, sentence } from "../../api/errors";
import { qk, useNodes } from "../../api/hooks";
import { useFirmwareImages } from "../../api/firmware";
import { useTemplates } from "../../api/jobs";
import { useRole } from "../../auth/roles";
import { InfoAlert, PageHeader, SectionCard } from "../../components/common";
import { boardLabel, imageInstallProblem } from "../../lib/firmware";
import { versionLatest } from "../../lib/jobs";
import { GuardChecklist, UnitPicker, UnitProblems, signedChangeProblem, unitProblemsOf } from "./parts";

const SECRET_LABELS: Record<RotateSecret, string> = {
  "sys.admin_pass": "Admin password (the server keeps the new login)",
  "wifi.ap_pass": "Rescue Wi-Fi AP password (units with Wi-Fi)",
};

/** The units in the order a wave job applies them: stations first, else as chosen. */
function ordered(ids: string[], nodes: NodeSummary[]): NodeSummary[] {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const picked = ids.map((id) => byId.get(id)).filter((n): n is NodeSummary => !!n);
  return stationsFirst(picked);
}

function WavesPreview({ units, size }: { units: NodeSummary[]; size: number }) {
  if (!units.length) return null;
  const waves = wavesOf(units, size);
  return (
    <Stack gap={4}>
      <Text size="sm" fw={500}>
        {waves.length} wave{waves.length === 1 ? "" : "s"}, stations first:
      </Text>
      {waves.map((w, i) => (
        <Group key={i} gap={4}>
          <Badge variant="light" size="sm">wave {i + 1}</Badge>
          {w.map((n) => (
            <Badge key={n.id} variant="outline" color="gray" size="sm" tt="none">{n.name}</Badge>
          ))}
        </Group>
      ))}
    </Stack>
  );
}

/** Starting a job: navigates to it, or keeps the refusal (guard rules to acknowledge, units that can't be in it). */
function useStartJob(path: string) {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [guard, setGuard] = useState<GuardHit[] | null>(null);
  const [refused, setRefused] = useState<{ nodeId: string; name: string; problems: string[] }[]>([]);
  const start = useMutation({
    mutationFn: (body: Record<string, unknown>) => api.post<{ job: JobDetail }>(path, body),
    meta: { silent: true },
    onSuccess: (r) => {
      notifySuccess(r.job.title, `Job #${r.job.id} started`);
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
        setRefused(unitProblemsOf(e.details));
        notifyError(e, "The job can't start");
        return;
      }
      notifyError(e, "Not started");
    },
  });
  return { start, guard, refused, reset: () => { setGuard(null); setRefused([]); } };
}

function WaveFields({ waveSize, setWaveSize, confirmS, setConfirmS }: { waveSize: number; setWaveSize: (n: number) => void; confirmS: number; setConfirmS: (n: number) => void }) {
  return (
    <Group gap="md" align="flex-end" wrap="wrap">
      <NumberInput label="Units per wave" value={waveSize} onChange={(v) => setWaveSize(typeof v === "number" ? v : 1)} min={1} max={50} allowDecimal={false} w={160} />
      <NumberInput
        label="Revert timer (seconds)"
        description="Each unit goes back by itself unless its change is confirmed in time"
        value={confirmS}
        onChange={(v) => setConfirmS(typeof v === "number" ? v : CONFIRM_S_DEFAULT)}
        min={CONFIRM_S_MIN}
        max={CONFIRM_S_MAX}
        allowDecimal={false}
        w={260}
      />
    </Group>
  );
}

export function TemplateJobPage() {
  const { isOperator } = useRole();
  const [params] = useSearchParams();
  const nodes = useNodes();
  const templates = useTemplates();
  const [templateId, setTemplateId] = useState<string | null>(params.get("template"));
  const [ids, setIds] = useState<string[]>([]);
  const [waveSize, setWaveSize] = useState(2);
  const [confirmS, setConfirmS] = useState(CONFIRM_S_DEFAULT);
  const [comment, setComment] = useState("");
  const [acked, setAcked] = useState<Set<string>>(new Set());
  const { start, guard, refused, reset } = useStartJob("/jobs/template");
  const units = useMemo(() => ordered(ids, nodes.data ?? []), [ids, nodes.data]);
  const t = templates.data?.find((x) => x.id === templateId);
  const missing = (guard ?? []).filter((g) => !acked.has(g.rule));
  if (!isOperator) return <InfoAlert>Operators and admins apply templates.</InfoAlert>;
  return (
    <>
      <PageHeader back={{ to: "/jobs", label: "Jobs" }} title="Apply a template in waves" subtitle="A saved partial configuration, N units at a time, each change with a revert timer" />
      <Stack gap="md">
        <SectionCard title="Template and units">
          <Stack gap="sm">
            <Select
              label="Template"
              placeholder={templates.isPending ? "Loading…" : "Pick a template"}
              data={(templates.data ?? []).map((x) => ({ value: x.id, label: `${x.name} (${x.paths.length} key${x.paths.length === 1 ? "" : "s"})` }))}
              value={templateId}
              onChange={(v) => { setTemplateId(v); reset(); }}
              searchable
              nothingFoundMessage="No templates yet"
              w={420}
            />
            {t && (
              <Group gap={4}>
                {t.paths.map((p) => <Badge key={p} variant="light" color="gray" ff="monospace" tt="none" size="sm">{p}</Badge>)}
              </Group>
            )}
            {templates.isSuccess && templates.data.length === 0 && (
              <Text size="sm">
                No templates yet: <Link to="/templates">make one</Link>.
              </Text>
            )}
            <UnitPicker
              nodes={nodes.data ?? []}
              value={ids}
              onChange={(v) => { setIds(v); reset(); }}
              label="Units"
              description="Units managed signed (HaLowRouter 1.9, paired) with a revert timer"
              disabledReason={signedChangeProblem}
            />
            <WaveFields waveSize={waveSize} setWaveSize={setWaveSize} confirmS={confirmS} setConfirmS={setConfirmS} />
            <WavesPreview units={units} size={waveSize} />
            <TextInput label="Comment (optional)" value={comment} onChange={(e) => setComment(e.currentTarget.value)} maxLength={500} w={480} />
          </Stack>
        </SectionCard>
        <UnitProblems items={refused} />
        <GuardChecklist guard={guard ?? []} acked={acked} onChange={setAcked} />
        <Group>
          <Button
            leftSection={<IconPlayerPlay size={16} />}
            disabled={!templateId || !units.length || missing.length > 0}
            loading={start.isPending}
            onClick={() => start.mutate({ templateId, nodeIds: units.map((n) => n.id), waveSize, confirmS, acknowledge: [...acked], ...(comment.trim() ? { comment: comment.trim() } : {}) })}
          >
            Start
          </Button>
        </Group>
      </Stack>
    </>
  );
}

export function RotateJobPage() {
  const { isAdmin } = useRole();
  const nodes = useNodes();
  const [ids, setIds] = useState<string[]>([]);
  const [secrets, setSecrets] = useState<RotateSecret[]>(["sys.admin_pass", "wifi.ap_pass"]);
  const [waveSize, setWaveSize] = useState(2);
  const [confirmS, setConfirmS] = useState(CONFIRM_S_DEFAULT);
  const { start, refused, reset } = useStartJob("/jobs/rotate");
  const units = useMemo(() => ordered(ids, nodes.data ?? []), [ids, nodes.data]);
  if (!isAdmin) return <InfoAlert>Admins renew units' passwords.</InfoAlert>;
  return (
    <>
      <PageHeader back={{ to: "/jobs", label: "Jobs" }} title="New passwords" subtitle="A random password per unit, made by the server, sent encrypted, kept encrypted; in waves" />
      <Stack gap="md">
        <SectionCard title="What and where">
          <Stack gap="sm">
            <Checkbox.Group label="Passwords to renew" value={secrets} onChange={(v) => setSecrets(v as RotateSecret[])}>
              <Stack gap={6} mt={6}>
                {ROTATE_SECRETS.map((s) => <Checkbox key={s} value={s} label={SECRET_LABELS[s]} />)}
              </Stack>
            </Checkbox.Group>
            <Text size="xs" c="dimmed">
              Nobody sees the new passwords: admins can read them later in a unit's configuration with Show secrets (audited). The HaLow network's
              password changes only with a network change (every station with its AP).
            </Text>
            <UnitPicker nodes={nodes.data ?? []} value={ids} onChange={(v) => { setIds(v); reset(); }} label="Units" disabledReason={signedChangeProblem} />
            <WaveFields waveSize={waveSize} setWaveSize={setWaveSize} confirmS={confirmS} setConfirmS={setConfirmS} />
            <WavesPreview units={units} size={waveSize} />
          </Stack>
        </SectionCard>
        <UnitProblems items={refused} />
        <Group>
          <Button
            leftSection={<IconPlayerPlay size={16} />}
            disabled={!units.length || !secrets.length}
            loading={start.isPending}
            onClick={() => start.mutate({ nodeIds: units.map((n) => n.id), secrets, waveSize, confirmS })}
          >
            Start
          </Button>
        </Group>
      </Stack>
    </>
  );
}

/** The newest release any unit's online update reported (`mgmt.fwup.latest`), or "". */
function newestLatest(nodes: NodeSummary[]): string {
  return versionLatest(nodes.map((n) => n.mgmt.fwup?.latest ?? null)) ?? "";
}

function FirmwarePlanView({ plan }: { plan: FirmwarePlan }) {
  return (
    <Stack gap="sm">
      {plan.image && (
        <Text size="sm">
          The server image {plan.image.filename} (firmware {plan.image.version}, {boardLabel(plan.image.board)}, SHA-256 {plan.image.sha256.slice(0, 12)}…): handed once to
          each phone or router the units are reached through, uploaded signed to each unit.
        </Text>
      )}
      {plan.lanes.map((l) => (
        <Paper key={l.lane} withBorder radius="sm" p="sm">
          <Text size="sm" fw={600} mb={4}>
            {l.name}: one unit at a time, stations first, the AP last
          </Text>
          <Table verticalSpacing={4} fz="sm">
            <Table.Tbody>
              {l.units.map((u, i) => (
                <Table.Tr key={u.nodeId}>
                  <Table.Td w={30}>{i + 1}</Table.Td>
                  <Table.Td>
                    <Link to={`/nodes/${u.nodeId}`}>{u.name}</Link>
                  </Table.Td>
                  <Table.Td>{u.role === "ap" ? "access point" : u.role}</Table.Td>
                  <Table.Td>{u.fw ?? "?"} → {plan.version}</Table.Td>
                  <Table.Td>
                    <Group gap={4}>
                      {u.skip ? <Badge color="gray" variant="light" size="sm">already on it</Badge> : <Badge color={u.ok ? "teal" : "red"} variant="light" size="sm">{u.ok ? "ready" : "can't"}</Badge>}
                      {u.force && <Badge color="orange" variant="outline" size="sm">force (reinstall or downgrade)</Badge>}
                      {!u.online && <Badge color="gray" variant="outline" size="sm">offline</Badge>}
                    </Group>
                  </Table.Td>
                  <Table.Td>
                    <Text size="sm" c={u.problems.length ? "red" : "dimmed"}>
                      {[...u.problems, ...u.warnings].map(sentence).join(" ") || "—"}
                    </Text>
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        </Paper>
      ))}
      {plan.problems.length > 0 && (
        <Alert color="red" variant="light" icon={<IconAlertTriangle size={18} />} title="The rollout can't start">
          {plan.problems.map((p) => <Text key={p} size="sm">{sentence(p)}</Text>)}
        </Alert>
      )}
    </Stack>
  );
}

export function FirmwareJobPage() {
  const { isOperator } = useRole();
  const [params] = useSearchParams();
  const nodes = useNodes();
  const images = useFirmwareImages();
  const [source, setSource] = useState<"release" | "image">(params.get("source") === "image" ? "image" : "release");
  const [imageId, setImageId] = useState<string | null>(params.get("image"));
  const [ids, setIds] = useState<string[]>([]);
  const [version, setVersion] = useState<string | null>(null);
  const [confirmS, setConfirmS] = useState(300);
  const [comment, setComment] = useState("");
  const [plan, setPlan] = useState<FirmwarePlan | null>(null);
  const { start, refused, reset } = useStartJob("/jobs/firmware");
  const img = source === "image" ? (images.data ?? []).find((i) => i.id === imageId) ?? null : null;
  const v = source === "image" ? img?.version ?? "" : (version ?? newestLatest(nodes.data ?? [])).trim();
  const what = source === "image" ? { imageId } : { version: v };
  const planIt = useMutation({
    mutationFn: () => api.post<FirmwarePlan>("/jobs/firmware/plan", { nodeIds: ids, ...what }),
    meta: { silent: true },
    onSuccess: setPlan,
    onError: (e) => notifyError(e, "No plan"),
  });
  if (!isOperator) return <InfoAlert>Operators and admins roll out firmware.</InfoAlert>;
  const fwProblem = (n: NodeSummary) => (n.manage.path !== "signed" ? (n.mgmt.capable ? "not paired" : "needs 1.9") : !n.online ? "offline"
    : source === "image" ? imageInstallProblem(n, img) : null);
  const changed = () => { setPlan(null); reset(); };
  return (
    <>
      <PageHeader back={{ to: "/jobs", label: "Jobs" }} title="Firmware rollout"
        subtitle="One unit at a time per AP, stations first and the AP last, each kept only once it is back healthy" />
      <Stack gap="md">
        <SectionCard title="Firmware and units">
          <Stack gap="sm">
            <SegmentedControl
              value={source}
              onChange={(x) => { setSource(x as "release" | "image"); changed(); }}
              data={[{ value: "release", label: "From the release channel (GitHub)" }, { value: "image", label: "From a server image" }]}
              w="fit-content"
            />
            {source === "release" ? (
              <TextInput
                label="Version"
                description="A HaLowRouter release (the units download it themselves). Default: the newest any unit reported."
                placeholder="1.9.1"
                value={version ?? newestLatest(nodes.data ?? [])}
                onChange={(e) => { setVersion(e.currentTarget.value); changed(); }}
                w={220}
              />
            ) : (
              <Stack gap={4}>
                <Select
                  label="Image"
                  description="An image on the Firmware images page: the server hands it once to each phone or router the units are reached through, and uploads it to each unit (HaLowRouter 1.10)"
                  placeholder={images.isPending ? "Loading…" : (images.data ?? []).length ? "Pick an image" : "No images on the server yet"}
                  data={(images.data ?? []).map((i) => ({ value: i.id, label: `${i.version} · ${boardLabel(i.board)} · ${i.filename}` }))}
                  value={imageId}
                  onChange={(x) => { setImageId(x); changed(); }}
                  searchable
                  leftSection={<IconCpu size={16} />}
                  w={480}
                />
                {images.isSuccess && !images.data.length && (
                  <Text size="sm">
                    No images yet: <Link to="/firmware">upload one</Link>.
                  </Text>
                )}
              </Stack>
            )}
            <UnitPicker nodes={nodes.data ?? []} value={ids} onChange={(x) => { setIds(x); changed(); }} label="Units" disabledReason={fwProblem} />
            <NumberInput
              label="Verify timer (seconds)"
              description="A new firmware rolls back by itself unless the server keeps it (it does once the unit is back healthy on it)"
              value={confirmS}
              onChange={(x) => setConfirmS(typeof x === "number" ? x : 300)}
              min={CONFIRM_S_MIN}
              max={CONFIRM_S_MAX}
              allowDecimal={false}
              w={300}
            />
            <TextInput label="Comment (optional)" value={comment} onChange={(e) => setComment(e.currentTarget.value)} maxLength={500} w={480} />
            <Group>
              <Button variant="default" disabled={!ids.length || !v || (source === "image" && !img)} loading={planIt.isPending} onClick={() => planIt.mutate()}>
                Show the plan
              </Button>
            </Group>
          </Stack>
        </SectionCard>
        {plan && (
          <SectionCard title="The plan">
            <FirmwarePlanView plan={plan} />
          </SectionCard>
        )}
        <UnitProblems items={refused} />
        <Group>
          <Button
            leftSection={<IconPlayerPlay size={16} />}
            disabled={!plan || !plan.ok}
            loading={start.isPending}
            onClick={() => start.mutate({ nodeIds: ids, ...what, confirmS, ...(comment.trim() ? { comment: comment.trim() } : {}) })}
          >
            Start the rollout
          </Button>
          {plan && !plan.ok && <Text size="sm" c="red">Fix the problems in the plan first.</Text>}
        </Group>
      </Stack>
    </>
  );
}
