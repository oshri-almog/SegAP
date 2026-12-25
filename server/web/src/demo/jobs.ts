/*
 * The demo's jobs and templates (API.md "Jobs"): a few fictional past and running jobs over the demo world's units, and
 * the plans and new jobs the UI asks for. A demo job is a script: each unit's steps and the job's own states at fixed
 * times, so its page moves as time passes (a running template job confirms its first wave a few minutes after the page
 * loads, and its second wave then fails: its unit is offline). Plans are worked out honestly from the world (most demo
 * units run firmware before 1.9 or are not paired, so the plan says why they can't be in a job). New template and
 * password jobs on units that qualify run as scripts that succeed; a firmware rollout is refused (it needs real units,
 * like a firmware install on a unit's page).
 */
import {
  CONFIRM_S_DEFAULT, JOB_KINDS, JOB_UNIT_FINAL, JOB_UNIT_OK, NETWORK_TIMER_GAP_S, ROTATE_SECRETS, SECRET_MASK, TEMPLATE_SECRET_PATHS, applyNetworkChange,
  getPath, guardHits, leafPaths, networkChangeProblems, networkChangeSchema, networkPaths, networkTimers, stationsFirst, subnetOf, templatePathProblem,
  unacknowledged, wavesOf, type FirmwarePlan, type FirmwarePlanUnit, type GuardHit, type JobCounts, type JobDetail, type JobKind, type JobLogEntry,
  type JobPhase, type JobState, type JobSummary, type JobUnit, type JobUnitRole, type JobUnitState, type NetworkChange, type NetworkJobPlan,
  type NetworkPlanUnit, type NodeTemplate,
} from "@segap/shared";
import { UNIT_BASE, UNIT_GATE, UNIT_PATROL, UNIT_PIER, type UnitModel, type World, clone } from "./world";

type Body = Record<string, unknown>;
type J = Record<string, unknown>;
export interface JobAnswer {
  status: number;
  body: unknown;
}

const ok = (body: unknown): JobAnswer => ({ status: 200, body });
const fail = (status: number, code: string, message: string, details?: unknown): JobAnswer => ({
  status, body: { error: { code, message, ...(details !== undefined ? { details } : {}) } },
});
const isObj = (v: unknown): v is Body => typeof v === "object" && v !== null && !Array.isArray(v);
const iso = (ms: number | null | undefined) => (ms === null || ms === undefined ? null : new Date(ms).toISOString());

const S = 1000;
const MIN = 60 * S;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

interface Step {
  at: number;
  state: JobUnitState;
  message?: string | null;
  deadline?: number | null;
  unitRev?: string | null;
}

interface ScriptUnit {
  nodeId: string;
  role: JobUnitRole;
  lane: string | null;
  wave: number;
  seq: number;
  paths: string[];
  confirmS: number | null;
  fwBefore: string | null;
  fwAfter: string | null;
  steps: Step[];
  /** A mesh job: the unit's role in the mesh (its job role is "ap" for a gateway, "station" for a point). */
  meshRole?: "gateway" | "point";
}

/** The job kind of a mesh's apply: "mesh" where the contract lists it, else filed as a network change. */
const MESH_KIND = ((JOB_KINDS as readonly string[]).includes("mesh") ? "mesh" : "network") as JobKind;

interface JobStep {
  at: number;
  state: JobState;
  phase: JobPhase;
  message: string | null;
  settled: boolean;
  wave?: number | null;
}

interface ScriptJob {
  id: string;
  kind: JobKind;
  title: string;
  params: J;
  createdAt: number;
  user: { id: string; username: string } | null;
  apId: string | null;
  templateId: string | null;
  version: string | null;
  waveSize: number | null;
  units: ScriptUnit[];
  timeline: JobStep[];
  log: { at: number; nodeId: string | null; level: JobLogEntry["level"]; message: string }[];
}

interface StoredTemplate {
  id: string;
  name: string;
  description: string | null;
  config: J;
  createdAt: number;
  updatedAt: number;
  user: { id: string; username: string } | null;
}

const lastAt = <T extends { at: number }>(xs: T[], now: number): T | undefined => {
  let best: T | undefined;
  for (const x of xs) if (x.at <= now && (!best || x.at >= best.at)) best = x;
  return best;
};

export const TEMPLATE_PARK = "7e000000-0000-4000-8000-000000000001";
const TEMPLATE_UPDATES = "7e000000-0000-4000-8000-000000000002";
const TEMPLATE_UPLINK = "7e000000-0000-4000-8000-000000000003";

/** The demo's jobs and templates, over [w]'s units. */
export class DemoJobs {
  jobs: ScriptJob[] = [];
  templates: StoredTemplate[] = [];
  private nextId = 1;

  constructor(private w: World, now = Date.now()) {
    const me = { id: w.me.id, username: w.me.username };
    const olga = w.users.find((u) => u.username === "olga");
    const op = olga ? { id: olga.id, username: olga.username } : me;
    this.templates = [
      { id: TEMPLATE_PARK, name: "Park time and DNS", description: "NTP server, time zone and upstream DNS for the park's units.",
        config: { sys: { ntp: "pool.ntp.org", tz: "CET-1CEST,M3.5.0,M10.5.0/3", dns1: "9.9.9.9" } }, createdAt: now - 9 * DAY, updatedAt: now - 2 * DAY, user: op },
      { id: TEMPLATE_UPDATES, name: "Updates by the server", description: "Automatic updates off: the server rolls out firmware itself.",
        config: { sys: { auto_update: false } }, createdAt: now - 7 * DAY, updatedAt: now - 7 * DAY, user: me },
      { id: TEMPLATE_UPLINK, name: "Depot Wi-Fi uplink", description: "The depot's Wi-Fi as a second uplink (its password kept encrypted).",
        config: { wifi: { sta_ssid: "DEPOT-UPLINK", sta_pass: "depot-uplink-demo" } }, createdAt: now - 5 * DAY, updatedAt: now - 5 * DAY, user: me },
    ];

    /* #1: new passwords on the paired units, six days ago, done */
    {
      const t = now - 6 * DAY;
      this.add({
        kind: "rotate", title: "New passwords on 2 units", params: { secrets: ["sys.admin_pass", "wifi.ap_pass"], confirmS: 180, waveSize: 1 },
        createdAt: t, user: me, apId: null, templateId: null, version: null, waveSize: 1,
        units: [
          this.unitScript(UNIT_PATROL, "unit", 0, 0, ["sys.admin_pass", "wifi.ap_pass"], 180, t + 2 * S, true),
          this.unitScript(UNIT_PIER, "unit", 1, 0, ["sys.admin_pass"], 180, t + 40 * S, true),
        ],
        timeline: [
          { at: t, state: "running", phase: "waves", message: null, settled: false, wave: 0 },
          { at: t + 40 * S, state: "running", phase: "waves", message: null, settled: false, wave: 1 },
          { at: t + 75 * S, state: "done", phase: "done", message: "Every unit runs its new passwords; the server keeps them encrypted.", settled: true, wave: 1 },
        ],
        log: [
          { at: t, nodeId: null, level: "info", message: "wave 1 of 2: Patrol" },
          { at: t + 30 * S, nodeId: UNIT_PATROL, level: "info", message: "confirmed: the server uses the new admin login" },
          { at: t + 40 * S, nodeId: null, level: "info", message: "wave 2 of 2: Pier (no Wi-Fi: its admin password only)" },
          { at: t + 70 * S, nodeId: UNIT_PIER, level: "info", message: "confirmed: the server uses the new admin login" },
        ],
      });
    }

    /* #2: a channel change of the park's network, three days ago, done */
    {
      const t = now - 3 * DAY;
      this.add({
        kind: "network", title: "Channel 40 → 44 on BASE", params: { change: { channel: 44 }, confirmS: 240, stationConfirmS: 480, acknowledge: ["halow-radio"] },
        createdAt: t, user: op, apId: UNIT_BASE, templateId: null, version: null, waveSize: null,
        units: [
          { nodeId: UNIT_PATROL, role: "station", lane: null, wave: 0, seq: 0, paths: [], confirmS: null, fwBefore: null, fwAfter: null,
            steps: [
              { at: t + 3 * S, state: "checking" },
              { at: t + 20 * S, state: "verifying", message: "waiting for it to find the AP on its new channel" },
              { at: t + 48 * S, state: "unchanged", message: "back on the AP's new channel" },
            ] },
          { nodeId: UNIT_BASE, role: "ap", lane: null, wave: 1, seq: 0, paths: ["halow.channel"], confirmS: 240, fwBefore: null, fwAfter: null,
            steps: [
              { at: t + 5 * S, state: "applying" },
              { at: t + 7 * S, state: "applied", message: "the unit restarts into the change", deadline: t + 7 * S + 240 * S },
              { at: t + 30 * S, state: "verifying", deadline: t + 7 * S + 240 * S },
              { at: t + 48 * S, state: "verified", deadline: t + 7 * S + 240 * S },
              { at: t + 50 * S, state: "confirmed", message: "confirmed once every station was back" },
            ] },
        ],
        timeline: [
          { at: t, state: "running", phase: "checking", message: null, settled: false },
          { at: t + 4 * S, state: "running", phase: "applying", message: null, settled: false },
          { at: t + 20 * S, state: "running", phase: "verifying", message: null, settled: false },
          { at: t + 49 * S, state: "running", phase: "confirming", message: null, settled: false },
          { at: t + 50 * S, state: "done", phase: "done", message: "The AP runs channel 44 and its station is back on it.", settled: true },
        ],
        log: [
          { at: t, nodeId: null, level: "info", message: "plan: BASE and 1 station (Patrol, no change: it scans for its AP)" },
          { at: t + 7 * S, nodeId: UNIT_BASE, level: "info", message: "applied with a 240 s revert timer; it restarts" },
          { at: t + 48 * S, nodeId: UNIT_PATROL, level: "info", message: "back through the AP on channel 44" },
          { at: t + 50 * S, nodeId: UNIT_BASE, level: "info", message: "confirmed" },
        ],
      });
    }

    /* #3: a firmware rollout yesterday that stopped at its first failure */
    {
      const t = now - DAY - 2 * HOUR;
      this.add({
        kind: "firmware", title: "Firmware 1.10.1 on 2 units", params: { version: "1.10.1", confirmS: 300 },
        createdAt: t, user: me, apId: null, templateId: null, version: "1.10.1", waveSize: null,
        units: [
          { nodeId: UNIT_PATROL, role: "station", lane: UNIT_BASE, wave: 0, seq: 0, paths: [], confirmS: 300, fwBefore: "1.9.0", fwAfter: "1.9.0",
            steps: [
              { at: t + 2 * S, state: "checking", message: "clock set, no error, idle" },
              { at: t + 6 * S, state: "installing", message: "downloading 1.10.1" },
              { at: t + 70 * S, state: "verifying", message: "runs 1.10.1, waiting for its verify", deadline: t + 70 * S + 600 * S },
              { at: t + 11 * MIN, state: "reverted", message: "rolled back to 1.9.0 by itself: 1.10.1 did not stay healthy (its uplink did not come up)" },
            ] },
          { nodeId: UNIT_PIER, role: "unit", lane: UNIT_PIER, wave: 0, seq: 0, paths: [], confirmS: 300, fwBefore: "1.9.0", fwAfter: null,
            steps: [{ at: t + 11 * MIN, state: "cancelled", message: "not started: the rollout stopped at its first failure" }] },
        ],
        timeline: [
          { at: t, state: "running", phase: "rolling", message: null, settled: false },
          { at: t + 11 * MIN, state: "failed", phase: "done", message: "Patrol rolled back to 1.9.0 (1.10.1 did not stay healthy): the rollout stopped before Pier.", settled: true },
        ],
        log: [
          { at: t, nodeId: null, level: "info", message: "2 lanes: BASE (Patrol), Pier" },
          { at: t + 6 * S, nodeId: UNIT_PATROL, level: "info", message: "install 1.10.1 with a 300 s verify timer" },
          { at: t + 70 * S, nodeId: UNIT_PATROL, level: "warn", message: "back on 1.10.1, but its HaLow uplink is down: not kept" },
          { at: t + 11 * MIN, nodeId: UNIT_PATROL, level: "error", message: "rolled back to 1.9.0" },
          { at: t + 11 * MIN, nodeId: null, level: "error", message: "stopped at the first failure" },
        ],
      });
    }

    /* #4: a template in waves, running now: wave 1 confirms a few minutes from now, wave 2's unit is offline */
    {
      const t = now - 50 * S;
      const done = now + 4 * MIN;
      this.add({
        kind: "template", title: "Template Park time and DNS on 2 units", params: { confirmS: 300, waveSize: 1, comment: "new NTP and DNS" },
        createdAt: t, user: op, apId: null, templateId: TEMPLATE_PARK, version: null, waveSize: 1,
        units: [
          { nodeId: UNIT_PATROL, role: "unit", lane: null, wave: 0, seq: 0, paths: ["sys.dns1", "sys.ntp", "sys.tz"], confirmS: 300, fwBefore: null, fwAfter: null,
            steps: [
              { at: t + 2 * S, state: "applying" },
              { at: t + 4 * S, state: "applied", deadline: t + 4 * S + 300 * S, unitRev: "5e1fa0c2d4b61e37" },
              { at: t + 8 * S, state: "verifying", message: "the server reads it back", deadline: t + 4 * S + 300 * S, unitRev: "5e1fa0c2d4b61e37" },
              { at: done, state: "confirmed", message: "confirmed once the server read it back", unitRev: "5e1fa0c2d4b61e37" },
            ] },
          { nodeId: UNIT_PIER, role: "unit", lane: null, wave: 1, seq: 0, paths: ["sys.dns1", "sys.ntp", "sys.tz"], confirmS: 300, fwBefore: null, fwAfter: null,
            steps: [
              { at: done + 5 * S, state: "checking" },
              { at: done + 9 * S, state: "failed", message: "the unit is offline (last seen 3 hours ago)" },
            ] },
        ],
        timeline: [
          { at: t, state: "running", phase: "waves", message: null, settled: false, wave: 0 },
          { at: done + 5 * S, state: "running", phase: "waves", message: null, settled: false, wave: 1 },
          { at: done + 9 * S, state: "failed", phase: "done", message: "Wave 2 failed (Pier is offline): the job stopped. Wave 1 stays confirmed.", settled: true, wave: 1 },
        ],
        log: [
          { at: t, nodeId: null, level: "info", message: "wave 1 of 2: Patrol" },
          { at: t + 4 * S, nodeId: UNIT_PATROL, level: "info", message: "applied with a 300 s revert timer" },
          { at: done, nodeId: UNIT_PATROL, level: "info", message: "confirmed" },
          { at: done + 5 * S, nodeId: null, level: "info", message: "wave 2 of 2: Pier" },
          { at: done + 9 * S, nodeId: UNIT_PIER, level: "error", message: "offline: the job stops after this wave" },
        ],
      });
    }
  }

  /** A unit's script of a config change that goes through: applying → applied → verifying → confirmed. */
  private unitScript(nodeId: string, role: JobUnitRole, wave: number, seq: number, paths: string[], confirmS: number, t: number, confirm: boolean): ScriptUnit {
    const deadline = t + 3 * S + confirmS * S;
    return {
      nodeId, role, lane: null, wave, seq, paths, confirmS, fwBefore: null, fwAfter: null,
      steps: [
        { at: t, state: "applying" },
        { at: t + 3 * S, state: "applied", deadline },
        { at: t + 8 * S, state: "verifying", message: "the server reads it back", deadline },
        ...(confirm ? [{ at: t + 18 * S, state: "confirmed" as const, message: "confirmed once the server read it back" }] : []),
      ],
    };
  }

  private add(j: Omit<ScriptJob, "id">): ScriptJob {
    const job = { ...j, id: String(this.nextId++) };
    this.jobs.push(job);
    return job;
  }

  private unit(id: string): UnitModel | undefined {
    return this.w.units.find((u) => u.id === id);
  }

  /* ---------------------------------------------------------------- views */

  private unitView(j: ScriptJob, u: ScriptUnit, now: number): JobUnit {
    const s = lastAt(u.steps, now);
    const state = s?.state ?? "waiting";
    const first = u.steps.find((x) => x.at <= now);
    const final = JOB_UNIT_FINAL.includes(state);
    const withDeadline = [...u.steps].reverse().find((x) => x.at <= now && x.deadline);
    const verified = u.steps.find((x) => x.at <= now && (x.state === "verified" || x.state === "confirmed" || x.state === "unchanged"));
    return {
      nodeId: u.nodeId, name: this.unit(u.nodeId)?.name ?? u.nodeId, role: u.role, lane: u.lane, wave: u.wave, seq: u.seq, state, paths: u.paths,
      confirmS: u.confirmS, unitRev: [...u.steps].reverse().find((x) => x.at <= now && x.unitRev)?.unitRev ?? null,
      pendingId: null, deadline: !final && withDeadline?.deadline ? iso(withDeadline.deadline) : null,
      message: s?.message ?? (state === "waiting" ? (j.kind === "network" ? "waits for the stations before it" : "waits for the wave before it") : null),
      fwBefore: u.fwBefore, fwAfter: j.kind === "firmware" ? (final ? u.fwAfter : null) : null, relay: null,
      verifiedAt: iso(verified?.at), startedAt: iso(first?.at), finishedAt: final ? iso(s?.at) : null,
      ...(u.meshRole ? { data: { meshRole: u.meshRole } } : {}),
    } as JobUnit;
  }

  summary(j: ScriptJob, now = Date.now()): JobSummary {
    const cur = lastAt(j.timeline, now) ?? j.timeline[0]!;
    const units = j.units.map((u) => this.unitView(j, u, now));
    const counts: JobCounts = { total: units.length, ok: 0, failed: 0, active: 0, waiting: 0, cancelled: 0 };
    for (const u of units) {
      if (JOB_UNIT_OK.includes(u.state)) counts.ok++;
      else if (u.state === "failed" || u.state === "reverted") counts.failed++;
      else if (u.state === "cancelled") counts.cancelled++;
      else if (u.state === "waiting") counts.waiting++;
      else counts.active++;
    }
    const end = j.timeline.find((x) => x.state !== "running" && x.settled && x.at <= now);
    return {
      id: j.id, kind: j.kind, state: cur.state, phase: cur.phase, title: j.title, message: cur.message, settled: cur.settled, createdAt: iso(j.createdAt)!,
      startedAt: iso(j.createdAt), finishedAt: end ? iso(end.at) : null, user: j.user, counts, apId: j.apId, templateId: j.templateId, version: j.version,
      imageId: typeof j.params["imageId"] === "string" ? j.params["imageId"] : null, waveSize: j.waveSize, wave: cur.wave ?? null,
    };
  }

  detail(j: ScriptJob, now = Date.now()): JobDetail {
    return {
      ...this.summary(j, now), params: clone(j.params), units: j.units.map((u) => this.unitView(j, u, now)),
      log: j.log.filter((e) => e.at <= now).sort((a, b) => a.at - b.at).map((e) => ({ at: iso(e.at)!, nodeId: e.nodeId, level: e.level, message: e.message })),
    };
  }

  /** The running job unit [id] is in, as NodeSummary.job says it. */
  jobOf(id: string, now = Date.now()): { id: string; kind: JobKind; state: JobState } | null {
    for (const j of this.jobs) {
      const s = this.summary(j, now);
      if (s.state === "running" && j.units.some((u) => u.nodeId === id)) return { id: j.id, kind: j.kind, state: s.state };
    }
    return null;
  }

  private templateView(t: StoredTemplate): NodeTemplate {
    const cfg = clone(t.config);
    for (const p of TEMPLATE_SECRET_PATHS) {
      const parts = p.split(".");
      const parent = parts.slice(0, -1).reduce<unknown>((o, k) => (isObj(o) ? o[k] : undefined), cfg);
      if (isObj(parent) && typeof parent[parts[parts.length - 1]!] === "string") parent[parts[parts.length - 1]!] = SECRET_MASK;
    }
    return {
      id: t.id, name: t.name, description: t.description, config: cfg, paths: [...leafPaths(t.config).keys()].sort(), createdAt: iso(t.createdAt)!,
      updatedAt: iso(t.updatedAt)!, user: t.user,
    };
  }

  /* ---------------------------------------------------------------- checks */

  /** Why unit [u] can't take a signed change with a revert timer now, or null. */
  private unitProblems(u: UnitModel, now: number): string[] {
    const out: string[] = [];
    const phone = this.w.phones.find((p) => p.id === u.phoneId);
    if (!u.online) out.push(`the unit is offline (last seen ${Math.round((now - u.lastSeenAt) / HOUR)} hours ago)`);
    if (!u.mgmt) out.push(`it runs HaLowRouter ${u.fw}: jobs need 1.9 (signed management) with the server's key`);
    else if (!u.mgmt.paired) out.push("it is not paired with this server: an admin pairs it on its page");
    if (u.mgmt?.pending && !u.mgmt.pending.finishedAt) out.push("a change waits for its confirm on it");
    if (!phone?.online) out.push("the phone it is reached through is not connected");
    const job = this.jobOf(u.id, now);
    if (job) out.push(`it is in job #${job.id}`);
    return out;
  }

  networkPlan(b: Body, now = Date.now()): JobAnswer {
    const ap = this.unit(String(b["apId"] ?? ""));
    if (!ap) return fail(404, "not_found", "no such unit");
    if (ap.halowMode !== "ap") return fail(400, "invalid", `${ap.name} is not a HaLow access point`);
    const parsed = networkChangeSchema.safeParse(b["change"]);
    if (!parsed.success) return fail(400, "invalid", "the change is not valid", parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`));
    const change: NetworkChange = parsed.data;
    const stations = this.w.units.filter((u) => u.parentId === ap.id && u.halowMode === "sta");
    const timers = networkTimers(stations.length, typeof b["confirmS"] === "number" ? b["confirmS"] : undefined,
      typeof b["stationConfirmS"] === "number" ? b["stationConfirmS"] : undefined);
    const paths = networkPaths(change);
    const planUnit = (u: UnitModel, role: "ap" | "station"): NetworkPlanUnit => {
      const problems = this.unitProblems(u, now);
      const p = role === "ap" ? paths.ap : paths.station;
      return { nodeId: u.id, name: u.name, role, online: u.online, ok: problems.length === 0, problems, paths: p,
        confirmS: p.length ? (role === "ap" ? timers.ap : timers.station) : null, relay: null };
    };
    const apCfg = ap.config ?? {};
    const problems = networkChangeProblems(change, apCfg);
    if (timers.station - timers.ap < NETWORK_TIMER_GAP_S) problems.push(`the stations' revert timer must be at least ${NETWORK_TIMER_GAP_S} s longer than the AP's`);
    const after = applyNetworkChange(apCfg, change, "ap", "x".repeat(16));
    const guard: GuardHit[] = guardHits(paths.ap, { board: ap.board, before: apCfg, after });
    const warnings: string[] = [];
    if (change.lan?.nat === true) warnings.push("NAT on the HaLow LAN: the server reaches the stations through the phone's routed path only with NAT off");
    const ssid = getPath(apCfg, "halow.ssid");
    const others = this.w.units.filter((u) => u.halowMode === "sta" && u.parentId !== ap.id && !!u.config && getPath(u.config, "halow.ssid") === ssid);
    if (others.length) warnings.push(`${others.map((u) => u.name).join(", ")} use this network's SSID but are not its stations now: they won't find it after the change`);
    let linkUpdate: NetworkJobPlan["linkUpdate"] = null;
    if (change.lan && (change.lan.ip || change.lan.mask)) {
      const add = subnetOf(change.lan.ip ?? getPath(apCfg, "halow.lan.ip"), change.lan.mask ?? getPath(apCfg, "halow.lan.mask") ?? "255.255.255.0");
      const old = subnetOf(getPath(apCfg, "halow.lan.ip"), getPath(apCfg, "halow.lan.mask") ?? "255.255.255.0");
      const phone = this.w.phones.find((p) => p.id === ap.phoneId);
      if (add && phone && add !== old) linkUpdate = { deviceId: phone.id, deviceName: phone.name, linkId: "u1", add, remove: old };
    }
    const apUnit = planUnit(ap, "ap");
    const st = stations.map((u) => planUnit(u, "station"));
    const plan: NetworkJobPlan = {
      ok: apUnit.ok && st.every((x) => x.ok) && problems.length === 0, ap: apUnit, stations: st, unknownStations: [], problems, warnings, guard, timers,
      linkUpdate, pass: change.pass === undefined ? null : typeof change.pass === "string" ? "set" : "generate",
    };
    return ok(plan);
  }

  firmwarePlan(b: Body, now = Date.now()): JobAnswer {
    const ids = Array.isArray(b["nodeIds"]) ? (b["nodeIds"] as unknown[]).map(String) : [];
    // from a server image: its version; the demo's units run firmware before 1.10, which takes no image from the server
    const img = typeof b["imageId"] === "string" ? this.w.images.find((i) => i.id === b["imageId"]) : null;
    if (typeof b["imageId"] === "string" && !img) return fail(404, "not_found", "no such firmware image (it was deleted?)");
    const version = img ? img.version : typeof b["version"] === "string" ? b["version"] : "";
    if (!ids.length || !/^\d+\.\d+\.\d+/.test(version)) return fail(400, "invalid", "nodeIds and a version such as 1.9.1 are needed");
    const units = ids.map((id) => this.unit(id)).filter((u): u is UnitModel => !!u);
    const cmp = (a: string, c: string) => {
      const x = a.split("-")[0]!.split(".").map(Number);
      const y = c.split("-")[0]!.split(".").map(Number);
      for (let i = 0; i < 3; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) < (y[i] ?? 0) ? -1 : 1;
      return 0;
    };
    const laneOf = (u: UnitModel) => {
      if (u.halowMode === "ap") return u.id;
      const p = u.parentId ? this.unit(u.parentId) : undefined;
      return p && p.halowMode === "ap" ? p.id : u.id;
    };
    const lanes = new Map<string, UnitModel[]>();
    for (const u of units) lanes.set(laneOf(u), [...(lanes.get(laneOf(u)) ?? []), u]);
    const plan: FirmwarePlan = {
      ok: true, version, lanes: [], problems: [],
      image: img ? { id: img.id, version: img.version, board: img.board, size: img.size, sha256: img.sha256, filename: img.filename } : null,
    };
    for (const [lane, list] of lanes) {
      const ordered = stationsFirst(list.map((u) => ({ ...u, id: u.id, parentId: u.parentId })));
      const rows: FirmwarePlanUnit[] = ordered.map((u) => {
        const skip = u.fw === version;
        const problems = skip ? [] : [...this.unitProblems(u, now), ...(img ? ["its firmware takes no signed firmware upload (HaLowRouter 1.10 adds it)"] : [])];
        const warnings = !skip && cmp(version, u.fw) < 0 ? [`a downgrade from ${u.fw}`] : [];
        return { nodeId: u.id, name: u.name, role: u.id === lane && u.halowMode === "ap" ? "ap" : lane === u.id ? "unit" : "station", online: u.online, fw: u.fw,
          force: !skip && cmp(version, u.fw) <= 0, skip, ok: problems.length === 0, problems, warnings };
      });
      if (rows.some((r) => !r.ok)) plan.ok = false;
      plan.lanes.push({ lane, name: this.unit(lane)?.name ?? lane, units: rows });
    }
    if (!units.length) plan.problems.push("no such units");
    if (plan.lanes.every((l) => l.units.every((u) => u.skip))) plan.problems.push(`every unit already runs ${version}`);
    if (plan.problems.length) plan.ok = false;
    return ok(plan);
  }

  /* ---------------------------------------------------------------- the routes */

  handle(m: string, seg: string[], q: URLSearchParams, b: Body, now = Date.now()): JobAnswer {
    if (seg[0] === "templates") return this.templateRoutes(m, seg, b, now);
    const sub = seg.slice(1).join("/");
    if (sub === "" && m === "GET") {
      const kind = q.get("kind");
      const state = q.get("state");
      const nodeId = q.get("nodeId");
      return ok({
        jobs: this.jobs
          .filter((j) => (!kind || j.kind === kind) && (!nodeId || j.units.some((u) => u.nodeId === nodeId)))
          .map((j) => this.summary(j, now))
          .filter((s) => !state || s.state === state)
          .sort((a, c) => Number(c.id) - Number(a.id)),
      });
    }
    if (sub === "network/plan" && m === "POST") return this.networkPlan(b, now);
    if (sub === "firmware/plan" && m === "POST") return this.firmwarePlan(b, now);
    if (sub === "network" && m === "POST") return this.startNetwork(b, now);
    if (sub === "template" && m === "POST") return this.startWaves("template", b, now);
    if (sub === "rotate" && m === "POST") return this.startWaves("rotate", b, now);
    if (sub === "firmware" && m === "POST") {
      return fail(403, "forbidden", "not available in the demo: a firmware rollout installs firmware on real units");
    }
    const j = this.jobs.find((x) => x.id === seg[1]);
    if (!j) return fail(404, "not_found", "no such job");
    if (seg.length === 2 && m === "GET") return ok({ job: this.detail(j, now) });
    if (seg[2] === "cancel" && m === "POST") return this.cancel(j, now);
    return fail(404, "not_found", `no route ${m} /jobs/${sub}`);
  }

  private cancel(j: ScriptJob, now: number): JobAnswer {
    if (this.summary(j, now).state !== "running") return fail(409, "conflict", "the job is not running");
    j.timeline = j.timeline.filter((x) => x.at <= now);
    j.log = j.log.filter((x) => x.at <= now);
    for (const u of j.units) {
      u.steps = u.steps.filter((s) => s.at <= now);
      const cur = lastAt(u.steps, now)?.state ?? "waiting";
      if (JOB_UNIT_FINAL.includes(cur)) continue;
      if (cur === "waiting") u.steps.push({ at: now, state: "cancelled", message: "never started: the job was cancelled" });
      else u.steps.push({ at: now + 8 * S, state: "reverted", message: "went back by itself: nobody confirmed the change" });
    }
    j.timeline.push({ at: now, state: "cancelled", phase: "reverting", message: `Cancelled by ${this.w.me.username}: units not confirmed go back by themselves.`, settled: false });
    j.timeline.push({ at: now + 8 * S, state: "cancelled", phase: "done", message: `Cancelled by ${this.w.me.username}.`, settled: true });
    j.log.push({ at: now, nodeId: null, level: "warn", message: `cancelled by ${this.w.me.username}` });
    return ok({ job: this.detail(j, now) });
  }

  private refusedUnits(ids: string[], now: number): { nodeId: string; name: string; problems: string[] }[] {
    const out: { nodeId: string; name: string; problems: string[] }[] = [];
    for (const id of ids) {
      const u = this.unit(id);
      if (!u) {
        out.push({ nodeId: id, name: id, problems: ["no such unit"] });
        continue;
      }
      const p = this.unitProblems(u, now);
      if (p.length) out.push({ nodeId: u.id, name: u.name, problems: p });
    }
    return out;
  }

  private startWaves(kind: "template" | "rotate", b: Body, now: number): JobAnswer {
    const ids = Array.isArray(b["nodeIds"]) ? (b["nodeIds"] as unknown[]).map(String) : [];
    if (!ids.length) return fail(400, "invalid", "nodeIds: at least one unit");
    const waveSize = typeof b["waveSize"] === "number" ? Math.max(1, Math.min(50, b["waveSize"])) : 1;
    const confirmS = typeof b["confirmS"] === "number" ? b["confirmS"] : CONFIRM_S_DEFAULT;
    let paths: string[] = [];
    let title = "";
    let templateId: string | null = null;
    if (kind === "template") {
      const t = this.templates.find((x) => x.id === b["templateId"]);
      if (!t) return fail(404, "not_found", "no such template");
      paths = [...leafPaths(t.config).keys()].sort();
      templateId = t.id;
      title = `Template ${t.name} on ${ids.length} unit${ids.length === 1 ? "" : "s"}`;
    } else {
      const secrets = Array.isArray(b["secrets"]) ? (b["secrets"] as unknown[]).map(String).filter((s) => (ROTATE_SECRETS as readonly string[]).includes(s)) : [];
      if (!secrets.length) return fail(400, "invalid", "secrets: at least one of sys.admin_pass, wifi.ap_pass");
      paths = secrets.sort();
      title = `New passwords on ${ids.length} unit${ids.length === 1 ? "" : "s"}`;
    }
    const refused = this.refusedUnits(ids, now);
    if (refused.length) return fail(409, "job_refused", `${refused.length} of the units can't be in this job`, { problems: refused });
    const units = stationsFirst(ids.map((id) => this.unit(id)!).map((u) => ({ ...u, id: u.id, parentId: u.parentId })));
    // the guard rules the change hits on any of the units
    const hits = new Map<string, GuardHit>();
    for (const u of units) {
      const after = clone(u.config ?? {});
      for (const p of paths) {
        const parts = p.split(".");
        let o: Body = after;
        for (const k of parts.slice(0, -1)) o = (isObj(o[k]) ? o[k] : (o[k] = {})) as Body;
        o[parts[parts.length - 1]!] = "demo";
      }
      for (const h of guardHits(paths, { board: u.board, before: u.config ?? {}, after })) hits.set(h.rule, h);
    }
    const ack = Array.isArray(b["acknowledge"]) ? (b["acknowledge"] as unknown[]).map(String) : [];
    const missing = unacknowledged([...hits.values()], kind === "rotate" ? [...ack, "login"] : ack);
    if (missing.length) return fail(409, "guard_unacknowledged", `this change needs an acknowledgement: send it again with acknowledge: [${missing.map((h) => `"${h.rule}"`).join(", ")}]`, { guard: missing });
    const waves = wavesOf(units, waveSize);
    const W = 25 * S;
    const script: ScriptUnit[] = [];
    waves.forEach((w, i) => w.forEach((u, k) => {
      const p = kind === "rotate" && !isObj(u.config?.["wifi"]) ? paths.filter((x) => x !== "wifi.ap_pass") : paths;
      script.push(this.unitScript(u.id, "unit", i, k, p, confirmS, now + 2 * S + i * W + k * S, true));
    }));
    const end = now + 2 * S + (waves.length - 1) * W + 20 * S + waveSize * S;
    const job = this.add({
      kind, title, params: { ...(kind === "rotate" ? { secrets: paths } : {}), confirmS, waveSize, ...(typeof b["comment"] === "string" ? { comment: b["comment"] } : {}) },
      createdAt: now, user: { id: this.w.me.id, username: this.w.me.username }, apId: null, templateId, version: null, waveSize, units: script,
      timeline: [
        ...waves.map((_w, i) => ({ at: now + i * W, state: "running" as const, phase: "waves" as const, message: null, settled: false, wave: i })),
        { at: end, state: "done", phase: "done", message: "Every unit took the change and the server confirmed it.", settled: true, wave: waves.length - 1 },
      ],
      log: waves.map((w, i) => ({ at: now + i * W, nodeId: null, level: "info" as const, message: `wave ${i + 1} of ${waves.length}: ${w.map((u) => u.name).join(", ")}` })),
    });
    return ok({ job: this.detail(job, now) });
  }

  private startNetwork(b: Body, now: number): JobAnswer {
    const a = this.networkPlan(b, now);
    if (a.status !== 200) return a;
    const plan = a.body as NetworkJobPlan;
    if (!plan.ok) return fail(409, "job_refused", "the network change can't start: see the plan", { plan });
    const ack = Array.isArray(b["acknowledge"]) ? (b["acknowledge"] as unknown[]).map(String) : [];
    const missing = unacknowledged(plan.guard, ack);
    if (missing.length) return fail(409, "guard_unacknowledged", `this change needs an acknowledgement: send it again with acknowledge: [${missing.map((h) => `"${h.rule}"`).join(", ")}]`, { guard: missing });
    const ap = this.unit(plan.ap.nodeId)!;
    const units: ScriptUnit[] = plan.stations.map((s, i) => ({
      nodeId: s.nodeId, role: "station" as const, lane: null, wave: 0, seq: i, paths: s.paths, confirmS: s.confirmS, fwBefore: null, fwAfter: null,
      steps: s.paths.length
        ? [{ at: now + (2 + i) * S, state: "applying" as const }, { at: now + (3 + i) * S, state: "applied" as const, deadline: now + (3 + i) * S + plan.timers.station * S },
          { at: now + 20 * S, state: "verifying" as const }, { at: now + 30 * S, state: "verified" as const }, { at: now + 34 * S + i * S, state: "confirmed" as const }]
        : [{ at: now + 20 * S, state: "verifying" as const }, { at: now + 30 * S, state: "unchanged" as const, message: "back on the changed network" }],
    }));
    const t = now + (4 + plan.stations.length) * S;
    units.push({
      nodeId: ap.id, role: "ap", lane: null, wave: 1, seq: 0, paths: plan.ap.paths, confirmS: plan.timers.ap, fwBefore: null, fwAfter: null,
      steps: [{ at: t, state: "applying" }, { at: t + S, state: "applied", deadline: t + S + plan.timers.ap * S }, { at: now + 20 * S, state: "verifying" },
        { at: now + 30 * S, state: "verified" }, { at: now + 32 * S, state: "confirmed", message: "confirmed once every station was back" }],
    });
    const end = now + (35 + plan.stations.length) * S;
    const job = this.add({
      kind: "network", title: `${describe(b["change"] as NetworkChange)} on ${ap.name}`,
      params: { change: { ...(b["change"] as J), ...(isObj((b["change"] as J)["pass"]) ? { pass: "generated" } : typeof (b["change"] as J)["pass"] === "string" ? { pass: "set" } : {}) },
        confirmS: plan.timers.ap, stationConfirmS: plan.timers.station },
      createdAt: now, user: { id: this.w.me.id, username: this.w.me.username }, apId: ap.id, templateId: null, version: null, waveSize: null, units,
      timeline: [
        { at: now, state: "running", phase: "applying", message: null, settled: false },
        { at: now + 20 * S, state: "running", phase: "verifying", message: null, settled: false },
        { at: now + 31 * S, state: "running", phase: "confirming", message: null, settled: false },
        { at: end, state: "done", phase: "done", message: "Every unit runs the changed network.", settled: true },
      ],
      log: [{ at: now, nodeId: null, level: "info", message: `stations first (${plan.stations.length}), then ${ap.name}` }],
    });
    return ok({ job: this.detail(job, now) });
  }

  /**
   * A mesh job (Global config → a mesh's Apply, configsets.ts): like a network job with the gateways in the AP's
   * place: the points first with the longer revert timer, the gateways last, every unit confirmed once all are back.
   * The units keep the network job's roles ("ap" for a gateway, "station" for a point) with `data.meshRole`.
   */
  startMesh(o: { title: string; meshId: string; rev: number; points: { nodeId: string; paths: string[] }[]; gateways: { nodeId: string; paths: string[] }[]; confirmS: number; pointConfirmS: number; comment?: string }, now = Date.now()): { id: string; endAt: number } {
    const units: ScriptUnit[] = o.points.map((u, i) => ({
      nodeId: u.nodeId, role: "station" as const, lane: null, wave: 0, seq: i, paths: u.paths, confirmS: o.pointConfirmS, fwBefore: null, fwAfter: null, meshRole: "point" as const,
      steps: u.paths.length
        ? [{ at: now + (2 + i) * S, state: "applying" as const }, { at: now + (3 + i) * S, state: "applied" as const, deadline: now + (3 + i) * S + o.pointConfirmS * S },
          { at: now + 20 * S, state: "verifying" as const }, { at: now + 30 * S, state: "verified" as const }, { at: now + 36 * S + i * S, state: "confirmed" as const }]
        : [{ at: now + 20 * S, state: "verifying" as const }, { at: now + 30 * S, state: "unchanged" as const, message: "back in the changed mesh" }],
    }));
    o.gateways.forEach((u, i) => {
      const t = now + (4 + o.points.length + i) * S;
      units.push({
        nodeId: u.nodeId, role: "ap", lane: null, wave: 1, seq: i, paths: u.paths, confirmS: o.confirmS, fwBefore: null, fwAfter: null, meshRole: "gateway",
        steps: u.paths.length
          ? [{ at: t, state: "applying" }, { at: t + S, state: "applied", deadline: t + S + o.confirmS * S }, { at: now + 20 * S, state: "verifying" },
            { at: now + 30 * S, state: "verified" }, { at: now + 33 * S + i * S, state: "confirmed", message: "confirmed once every point was back" }]
          : [{ at: now + 20 * S, state: "verifying" }, { at: now + 30 * S, state: "unchanged", message: "already had these settings" }],
      });
    });
    const endAt = now + (40 + o.points.length) * S;
    const job = this.add({
      kind: MESH_KIND, title: o.title,
      params: { meshId: o.meshId, meshRev: o.rev, change: "the mesh's plan", confirmS: o.confirmS, pointConfirmS: o.pointConfirmS, stationConfirmS: o.pointConfirmS, ...(o.comment ? { comment: o.comment } : {}) },
      createdAt: now, user: { id: this.w.me.id, username: this.w.me.username }, apId: o.gateways[0]?.nodeId ?? null, templateId: null, version: null, waveSize: null, units,
      timeline: [
        { at: now, state: "running", phase: "applying", message: null, settled: false },
        { at: now + 20 * S, state: "running", phase: "verifying", message: null, settled: false },
        { at: now + 31 * S, state: "running", phase: "confirming", message: null, settled: false },
        { at: endAt, state: "done", phase: "done", message: "Every member runs the mesh's plan.", settled: true },
      ],
      log: [{ at: now, nodeId: null, level: "info", message: `points first (${o.points.length}), then the gateways (${o.gateways.length})` }],
    });
    return { id: job.id, endAt };
  }

  /**
   * A config set's job on its HaLow units (configsets.ts): a template-kind job without a template, in waves of 2,
   * each change with a revert timer; started by the system (no user) unless it is someone's Sync now.
   */
  startSetJob(o: { setId: string; setRev: number; setName: string; manual: boolean; units: { nodeId: string; paths: string[] }[] }, now = Date.now()): { id: string; endAt: number } {
    const W = 25 * S;
    const units = o.units.map((u, i) => this.unitScript(u.nodeId, "unit", Math.floor(i / 2), i % 2, u.paths, CONFIRM_S_DEFAULT, now + Math.floor(i / 2) * W + (i % 2) * S, true));
    const waves = Math.ceil(o.units.length / 2);
    const endAt = now + (waves - 1) * W + 20 * S;
    const job = this.add({
      kind: "template", title: `Config set ${o.setName} rev ${o.setRev} on ${o.units.length} unit${o.units.length === 1 ? "" : "s"}`,
      params: { setId: o.setId, setRev: o.setRev, setName: o.setName, system: !o.manual, manual: o.manual, confirmS: CONFIRM_S_DEFAULT },
      createdAt: now, user: o.manual ? { id: this.w.me.id, username: this.w.me.username } : null, apId: null, templateId: null, version: null, waveSize: 2, units,
      timeline: [
        ...Array.from({ length: waves }, (_, i) => ({ at: now + i * W, state: "running" as const, phase: "waves" as const, message: null, settled: false, wave: i })),
        { at: endAt, state: "done", phase: "done", message: "Every unit has the set's settings.", settled: true, wave: waves - 1 },
      ],
      log: [{ at: now, nodeId: null, level: "info", message: `config set ${o.setName} revision ${o.setRev}: ${o.units.length} unit(s) in waves of 2` }],
    });
    return { id: job.id, endAt };
  }

  private templateRoutes(m: string, seg: string[], b: Body, now: number): JobAnswer {
    const user = { id: this.w.me.id, username: this.w.me.username };
    const check = (): { name: string; description: string | null; config: J } | JobAnswer => {
      const name = typeof b["name"] === "string" ? b["name"].trim() : "";
      if (!name || name.length > 80) return fail(400, "invalid", "name: 1-80 characters");
      if (!isObj(b["config"])) return fail(400, "invalid", "config must be an object");
      const problems = [...leafPaths(b["config"]).keys()].map((p) => [p, templatePathProblem(p)] as const).filter(([, x]) => x).map(([p, x]) => `${p}: ${x}`);
      if (problems.length) return fail(400, "invalid", "a template can't set some of these keys", problems);
      if (!leafPaths(b["config"]).size) return fail(400, "invalid", "the template sets nothing");
      return { name, description: typeof b["description"] === "string" && b["description"].trim() ? b["description"].trim() : null, config: b["config"] };
    };
    if (seg.length === 1) {
      if (m === "GET") return ok({ templates: this.templates.map((t) => this.templateView(t)).sort((a, c) => a.name.localeCompare(c.name)) });
      if (m === "POST") {
        const c = check();
        if ("status" in c) return c;
        if (this.templates.some((t) => t.name === c.name)) return fail(409, "conflict", "a template with that name exists");
        const t: StoredTemplate = { id: `7e000000-0000-4000-8000-${String(100 + this.templates.length).padStart(12, "0")}`, ...c, createdAt: now, updatedAt: now, user };
        this.templates.push(t);
        return ok({ template: this.templateView(t) });
      }
      return fail(404, "not_found", "no route");
    }
    const t = this.templates.find((x) => x.id === seg[1]);
    if (!t) return fail(404, "not_found", "no such template");
    if (m === "GET") return ok({ template: this.templateView(t) });
    if (m === "PUT") {
      const c = check();
      if ("status" in c) return c;
      // a masked secret keeps the stored one
      const keep = clone(c.config);
      for (const p of TEMPLATE_SECRET_PATHS) {
        if (getPath(keep, p) === SECRET_MASK) {
          const parts = p.split(".");
          let o: Body = keep;
          for (const k of parts.slice(0, -1)) o = o[k] as Body;
          o[parts[parts.length - 1]!] = getPath(t.config, p);
        }
      }
      Object.assign(t, { name: c.name, description: c.description, config: keep, updatedAt: now, user });
      return ok({ template: this.templateView(t) });
    }
    if (m === "DELETE") {
      if (this.jobs.some((j) => j.templateId === t.id && this.summary(j, now).state === "running")) {
        return fail(409, "conflict", "a running job uses this template: delete it once the job ended");
      }
      this.templates = this.templates.filter((x) => x !== t);
      return ok({});
    }
    return fail(404, "not_found", "no route");
  }
}

function describe(c: NetworkChange): string {
  const parts: string[] = [];
  if (c.channel !== undefined) parts.push(`Channel ${c.channel}`);
  if (c.bw !== undefined) parts.push(`${c.bw} MHz`);
  if (c.region) parts.push(`Region ${c.region}`);
  if (c.ssid) parts.push(`SSID ${c.ssid}`);
  if (c.pass !== undefined) parts.push("New password");
  if (c.open !== undefined) parts.push(c.open ? "Open network" : "Closed network");
  if (c.lan) parts.push("HaLow LAN");
  return parts.join(", ") || "Network change";
}

/** Units of [w] the demo uses in its jobs (kept for its tests). */
export const DEMO_JOB_UNITS = [UNIT_BASE, UNIT_GATE, UNIT_PATROL, UNIT_PIER];
