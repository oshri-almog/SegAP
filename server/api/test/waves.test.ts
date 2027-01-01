/*
 * Templates and waves (S15), rotation of secrets (S15) and firmware rollouts (S16) end to end, on a simulated HaLow
 * network (network.ts: an AP on the phone's USB and three 1.9 stations, all paired).
 * - templates: refused key paths, secrets kept encrypted and masked, applied in waves (stations first), a failed
 *   wave stops the later ones (T6);
 * - rotation: new random admin and rescue AP passwords per unit, encrypted on the wire, the server's login follows;
 * - rollouts: stations first and the AP last, one unit at a time, kept only once back healthy; the first failure
 *   stops the rollout.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FirmwarePlan, JobDetail, NodeTemplate } from "@segap/shared";
import { getNodeRow } from "../src/services/nodes.js";
import { nodeAuth } from "../src/services/configs.js";
import { startNetwork, USB, type Network } from "./network.js";

type J = Record<string, unknown>;

let net: Network;
const unitOf = (j: JobDetail, key: string) => j.units.find((u) => u.nodeId === net.ids[key])!;

beforeAll(async () => {
  net = await startNetwork("waves");
});

afterAll(async () => {
  await net?.close();
});

describe("templates", () => {
  let tpl: NodeTemplate;

  it("refuses the HaLow network's keys and per-unit keys, and is for operators", async () => {
    const { t } = net;
    const bad = await t.api("POST", "/api/v1/templates", { name: "bad", config: { halow: { ssid: "x" }, sys: { hostname: "a", admin_pass: "p", ntp: "n" } } }, "op");
    expect(bad.status).toBe(400);
    expect(bad.json.error.details.join(" ")).toMatch(/halow\.ssid: a HaLow network's settings change only with a network job/);
    expect(bad.json.error.details.join(" ")).toMatch(/sys\.hostname: each unit needs its own hostname/);
    expect(bad.json.error.details.join(" ")).toMatch(/sys\.admin_pass: each unit needs its own password/);
    expect((await t.api("POST", "/api/v1/templates", { name: "x", config: { sys: { ntp: "n" } } }, "view")).status).toBe(403);
  });

  it("keeps a template's secrets encrypted, shows them masked, keeps them when the mask is sent back", async () => {
    const { t } = net;
    const r = await t.api("POST", "/api/v1/templates", { name: "site defaults", description: "NTP and the depot uplink",
      config: { sys: { ntp: "pool.example.org" }, wifi: { sta_pass: "depot-uplink-1" } } }, "op");
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    tpl = r.json.template;
    expect(tpl.paths).toEqual(["sys.ntp", "wifi.sta_pass"]);
    expect(tpl.config).toEqual({ sys: { ntp: "pool.example.org" }, wifi: { sta_pass: "••••••" } });
    const row = await t.ctx.db.query("SELECT config FROM node_templates WHERE id = $1", [tpl.id]);
    expect(JSON.stringify(row.rows[0].config)).not.toContain("depot-uplink-1");
    const kept = await t.api("PUT", `/api/v1/templates/${tpl.id}`, { name: "site defaults", config: { sys: { ntp: "pool.example.org", tz: "UTC" }, wifi: { sta_pass: "••••••" } } }, "op");
    expect(kept.status).toBe(200);
    expect(kept.json.template.paths).toEqual(["sys.ntp", "sys.tz", "wifi.sta_pass"]);
    expect((await t.api("GET", "/api/v1/templates", undefined, "view")).json.templates.map((x: NodeTemplate) => x.name)).toEqual(["site defaults"]);
  });

  it("applies it in waves of two, stations first, each change confirmed before the next wave; secrets only encrypted on the wire", async () => {
    const { t, sim, ids, boards, settled } = net;
    const before = sim.httpCalls.length;
    const r = await t.api("POST", "/api/v1/jobs/template", { templateId: tpl.id, nodeIds: [ids[USB], ids["remote"], ids["sta2"], ids["sta3"]], waveSize: 2 }, "op");
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    const id = r.json.job.id as string;
    expect(r.json.job).toMatchObject({ kind: "template", phase: "waves", waveSize: 2, wave: 0 });
    // stations first; the AP, which the stations are reached through (it is on the phone's USB), in a wave of its own
    expect([unitOf(r.json.job, "remote").wave, unitOf(r.json.job, "sta2").wave, unitOf(r.json.job, "sta3").wave, unitOf(r.json.job, USB).wave]).toEqual([0, 0, 1, 2]);
    const j = await settled(id);
    expect(j.state, JSON.stringify(j.log)).toBe("done");
    for (const k of [USB, "remote", "sta2", "sta3"]) {
      expect(boards()[k].sys).toMatchObject({ ntp: "pool.example.org", tz: "UTC" });
      expect(boards()[k].wifi.sta_pass).toBe("depot-uplink-1");
      expect(unitOf(j, k).state).toBe("confirmed");
    }
    expect(j.log.some((l) => /wave 1 of 3 done/.test(l.message))).toBe(true);
    // the second wave started only after the first was confirmed
    const posts = sim.httpCalls.slice(before).filter((x) => x["path"] === "/api/config" && x["method"] === "POST");
    for (const x of posts) expect(String(x["body"])).not.toContain("depot-uplink-1");
    const confirmed = j.units.filter((u) => u.wave === 0).map((u) => Date.parse(u.finishedAt!));
    const started = j.units.filter((u) => u.wave === 1).map((u) => Date.parse(u.startedAt!));
    expect(Math.min(...started)).toBeGreaterThanOrEqual(Math.max(...confirmed));
  });

  it("a failed wave stops the job: the later waves are not applied", async () => {
    const { t, sim, ids, boards, settled } = net;
    const r2 = await t.api("POST", "/api/v1/templates", { name: "time zone", config: { sys: { tz: "Asia/Jerusalem" } } }, "op");
    const r = await t.api("POST", "/api/v1/jobs/template", { templateId: r2.json.template.id, nodeIds: [ids["remote"], ids["sta2"], ids["sta3"]], waveSize: 1 }, "op");
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    // the second wave's unit stops answering: it is waited for (here 2 s, else 5 minutes), then it fails
    sim.unreachable.add("sta2");
    process.env["MGMT_JOB_UNREACHED_S"] = "2";
    let j: JobDetail;
    try {
      j = await settled(r.json.job.id);
    } finally {
      sim.unreachable.delete("sta2");
      delete process.env["MGMT_JOB_UNREACHED_S"];
    }
    expect(j.state).toBe("failed");
    expect(unitOf(j, "remote").state).toBe("confirmed");
    expect(unitOf(j, "sta2")).toMatchObject({ state: "failed", message: expect.stringMatching(/not reached for 2 s/) });
    expect(j.log.some((l) => /sta-2: not reached yet .*trying again/.test(l.message))).toBe(true);
    expect(unitOf(j, "sta3")).toMatchObject({ state: "cancelled" });
    expect(boards()["sta3"].sys.tz).toBe("UTC");
    expect(j.message).toMatch(/wave 2 failed/);
    // a template a running job uses can't be deleted; this one is over
    expect((await t.api("DELETE", `/api/v1/templates/${r2.json.template.id}`, undefined, "op")).status).toBe(200);
  });
});

describe("rotation", () => {
  it("a unit out of reach while the unit it is reached through restarts waits for it, and is changed once back", async () => {
    const { t, sim, ids, job, settled } = net;
    const r = await t.api("POST", "/api/v1/jobs/rotate", { nodeIds: [ids["remote"], ids["sta2"]], secrets: ["sys.admin_pass"], waveSize: 1 });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    // the second wave's unit can't be reached for a moment (as when its way runs through a unit that restarts)
    sim.unreachable.add("sta2");
    // it is back once the job has met it out of reach, however long the first wave takes
    const back = setInterval(() => void t.api("GET", `/api/v1/jobs/${r.json.job.id}`).then(({ json }) => {
      if ((json.job as JobDetail).log.some((l) => /not reached yet/.test(l.message))) sim.unreachable.delete("sta2");
    }, () => {}), 300);
    let j: JobDetail;
    try {
      j = await settled(r.json.job.id);
    } finally {
      clearInterval(back);
      sim.unreachable.delete("sta2");
    }
    expect(j.state, JSON.stringify(j.log)).toBe("done");
    expect(unitOf(j, "sta2").state).toBe("confirmed");
    expect(j.log.some((l) => /not reached yet/.test(l.message))).toBe(true);
  });

  it("new random admin and rescue AP passwords per unit (admins only): sent encrypted, the server's login follows", async () => {
    const { t, sim, ids, boards, settled } = net;
    const body = { nodeIds: [ids["remote"], ids["sta2"]], secrets: ["sys.admin_pass", "wifi.ap_pass"], waveSize: 2 };
    expect((await t.api("POST", "/api/v1/jobs/rotate", body, "op")).status).toBe(403);
    const old = { admin: boards()["remote"].sys.admin_pass, ap: boards()["remote"].wifi.ap_pass };
    const before = sim.httpCalls.length;
    const r = await t.api("POST", "/api/v1/jobs/rotate", body);
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    const j = await settled(r.json.job.id);
    expect(j.state, JSON.stringify(j.log)).toBe("done");
    const secrets: string[] = [];
    for (const k of ["remote", "sta2"]) {
      const admin = boards()[k].sys.admin_pass as string;
      const ap = boards()[k].wifi.ap_pass as string;
      expect(admin).not.toBe(k === "remote" ? old.admin : "");
      expect(admin.length).toBe(24);
      expect(ap).not.toBe(old.ap);
      expect(unitOf(j, k)).toMatchObject({ state: "confirmed", paths: ["sys.admin_pass", "wifi.ap_pass"] });
      // the unit runs it, and the server uses it once the change is confirmed
      expect(sim.runningLogins[k]?.pass).toBe(admin);
      expect(nodeAuth(t.ctx.ring, (await getNodeRow(t.ctx.db, ids[k]!))!)?.pass).toBe(admin);
      secrets.push(admin, ap);
    }
    expect(new Set(secrets).size).toBe(4);
    const wire = JSON.stringify(sim.httpCalls.slice(before));
    const shown = JSON.stringify(j) + JSON.stringify((await t.api("GET", "/api/v1/audit?limit=500")).json);
    for (const s of secrets) {
      expect(wire).not.toContain(s);
      expect(shown).not.toContain(s);
    }
  });
});

describe("firmware rollouts", () => {
  it("plans one lane per AP: stations first, the AP last", async () => {
    const { t, ids } = net;
    const plan = (await t.api("POST", "/api/v1/jobs/firmware/plan", { nodeIds: [ids[USB], ids["remote"], ids["sta2"], ids["sta3"]], version: "1.9.1" }, "op"))
      .json as FirmwarePlan;
    expect(plan.ok, JSON.stringify(plan)).toBe(true);
    expect(plan.lanes).toHaveLength(1);
    expect(plan.lanes[0]!.units.map((u) => u.role)).toEqual(["station", "station", "station", "ap"]);
    expect(plan.lanes[0]!.units.every((u) => !u.force && !u.skip && u.fw === "1.9.0")).toBe(true);
  });

  it("rolls out one unit at a time, each kept only once back healthy, the AP last", async () => {
    const { t, sim, ids, settled } = net;
    const before = sim.httpCalls.length;
    // the release check the rollout asks each unit for keeps its updater `checking` for a moment: waited for, not a failure
    for (const k of [USB, "remote", "sta2", "sta3"]) sim.units[k]!.checkMs = 2_500;
    const r = await t.api("POST", "/api/v1/jobs/firmware", { nodeIds: [ids[USB], ids["remote"], ids["sta2"], ids["sta3"]], version: "1.9.1", confirmS: 120 }, "op");
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    let j: JobDetail;
    try {
      j = await settled(r.json.job.id);
    } finally {
      for (const k of [USB, "remote", "sta2", "sta3"]) sim.units[k]!.checkMs = 0;
    }
    expect(j.state, JSON.stringify(j.log)).toBe("done");
    for (const k of [USB, "remote", "sta2", "sta3"]) {
      expect(sim.units[k]!.fw).toBe("1.9.1");
      expect(sim.units[k]!.fwVerify).toBeNull();
      expect(unitOf(j, k)).toMatchObject({ state: "confirmed", fwBefore: "1.9.0", fwAfter: "1.9.1" });
    }
    // order: install, keep, then the next unit; the AP last
    const steps = sim.httpCalls.slice(before).filter((x) => x["path"] === "/api/fwup/install" || x["path"] === "/api/fwup/confirm")
      .map((x) => `${String(x["path"]).slice(10)}:${(x["target"] as { serial?: string }).serial ?? "station"}`);
    expect(steps).toHaveLength(8);
    for (let i = 0; i < 8; i += 2) expect([steps[i]!.split(":")[0], steps[i + 1]!.split(":")[0]]).toEqual(["install", "confirm"]);
    expect(steps.slice(6)).toEqual([`install:${USB}`, `confirm:${USB}`]);
    const installs = sim.httpCalls.slice(before).filter((x) => x["path"] === "/api/fwup/install");
    expect(installs[0]!["query"]).toEqual({ confirm_s: "120", version: "1.9.1" });
  });

  it("stops at the first failure: a firmware that rolls back stops the units after it", async () => {
    const { t, sim, ids, settled } = net;
    sim.units["sta2"]!.badFirmware.add("1.9.2");
    const r = await t.api("POST", "/api/v1/jobs/firmware", { nodeIds: [ids["remote"], ids["sta2"], ids["sta3"], ids[USB]], version: "1.9.2" }, "op");
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    const j = await settled(r.json.job.id);
    expect(j.state).toBe("failed");
    expect(unitOf(j, "remote").state).toBe("confirmed");
    expect(unitOf(j, "sta2").state).toBe("reverted");
    expect(unitOf(j, "sta3").state).toBe("cancelled");
    expect(unitOf(j, USB).state).toBe("cancelled");
    expect(sim.units["sta2"]!.fw).toBe("1.9.1");
    expect(sim.units["sta3"]!.fw).toBe("1.9.1");
    expect(sim.units[USB]!.fw).toBe("1.9.1");
    // 1.9.2 is not the units' newest stable release (1.9.1, a pre-release say): installed with force, or they refuse it
    const installs = sim.httpCalls.filter((x) => x["path"] === "/api/fwup/install" && (x["query"] as J)["version"] === "1.9.2");
    expect(installs.length).toBeGreaterThan(0);
    for (const x of installs) expect((x["query"] as J)["force"]).toBe("1");
    const pre = (await t.api("POST", "/api/v1/jobs/firmware/plan", { nodeIds: [ids["sta3"]], version: "1.9.2" }, "op")).json as FirmwarePlan;
    expect(pre.lanes[0]!.units[0]).toMatchObject({ force: true, skip: false });
    expect(pre.lanes[0]!.units[0]!.warnings.join(" ")).toMatch(/not the newest stable release \(1\.9\.1\): installed with force/);
    // a downgrade is planned with force
    const plan = (await t.api("POST", "/api/v1/jobs/firmware/plan", { nodeIds: [ids["sta3"]], version: "1.9.0" }, "op")).json as FirmwarePlan;
    expect(plan.lanes[0]!.units[0]).toMatchObject({ force: true, skip: false });
  });
});
