/*
 * The firmware of ESP32 devices from their releases (routes/software.ts, services/autoupdate.ts), end to end on two
 * simulated devices with the caps `esp32` and `segapd.upgrade`: the Software card's answer with `auto`; the server's automatic
 * update (esp32.update.auto "server") starts one device at a time and waits for the end of each, never installs a version
 * again that went back there, keeps to the window and to pre-releases, leaves a device on trial alone, and audits all of it
 * with `auto: true`.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SimAgent } from "../../tools/agent-sim/src/sim.js";
import { AutoUpdater } from "../src/services/autoupdate.js";
import { startServer, waitFor, type TestServer } from "./harness.js";

type J = Record<string, any>;
let t: TestServer;
const api = (method: string, path: string, body?: unknown, who = "admin") => t.api(method, `/api/v1${path}`, body, who);
const rows = async (sql: string, p: unknown[] = []) => (await t.ctx.db.query(sql, p)).rows as J[];

/** What a device's release.c answers: its firmware, the releases it finds on GitHub, and how the next upgrade ends. */
class Firmware {
  running = false;
  result: J | null = null;
  ends: "ok" | "back" | "never" = "ok";
  upgrades: string[] = [];
  refuse = new Set<string>();
  constructor(public current: string, public releases: { version: string; prerelease?: boolean }[]) {}
  answer(op: string, args: J): { ok?: unknown; err?: { code: string; message: string } } | null {
    if (op === "segapd.upgrade.status") return { ok: { running: this.running, current: this.current, edition: "esp32", ...(this.result ? { result: this.result } : {}) } };
    if (op === "segapd.releases") return { ok: { current: this.current, edition: "esp32", releases: this.releases.map((r) => ({ prerelease: false, ...r })) } };
    if (op !== "segapd.upgrade") return null;
    const v = String(args["version"]);
    if (this.refuse.has(v)) return { err: { code: "unavailable", message: `There is no release rtl433-v${v}` } };
    if (this.running) return { err: { code: "busy", message: "An update is under way already" } };
    this.upgrades.push(v);
    this.running = true;
    const from = this.current;
    if (this.ends !== "never") {
      setTimeout(() => {
        this.running = false;
        if (this.ends === "ok") this.current = v;
        this.result = this.ends === "ok" ? { ok: true, from, to: v, rolledBack: false, message: `SegAP ${v} runs` }
          : { ok: false, from, to: v, rolledBack: true, message: `SegAP ${v} did not prove itself: ${from} runs again` };
      }, 300);
    }
    return { ok: { phase: "fetching", version: v, from, edition: "esp32", files: [{ name: `rtl433_${v}_p4.bin`, role: "main" }], done: 0 } };
  }
}

const RELEASES = [{ version: "0.3.2-1", prerelease: true }, { version: "0.3.1-1" }, { version: "0.3.0-1" }];
const fw: Record<string, Firmware> = { a: new Firmware("0.3.0-1", RELEASES), b: new Firmware("0.3.0-1", RELEASES) };
const sims: SimAgent[] = [];
const ids: Record<string, string> = {};
let auto: AutoUpdater;

async function device(key: "a" | "b", name: string): Promise<void> {
  const sim = new SimAgent({ server: t.base, name, platform: "openwrt", intervalS: 3600 });
  sim.helloHook = (h) => ({ ...h, app: { version: "0.3.0-1", code: 0 }, caps: [...(h["caps"] as string[]), "esp32", "segapd.upgrade", "mqtt", "rtl433"] });
  sim.opHook = (op, args) => fw[key]!.answer(op, args) as never;
  sim.config = { ...sim.config, esp32: { update: { auto: "server" } } };
  const e = await api("POST", "/enrollments", { name });
  ids[key] = (await sim.enroll(e.json.code)).deviceId;
  await sim.connect();
  await waitFor(async () => (await api("GET", `/devices/${ids[key]}/config`)).status === 200, `the configuration of ${name}`);
  sims.push(sim);
}

/** The device's `esp32.update` changed through the API, as the editor does it. */
async function update(key: "a" | "b", u: J): Promise<void> {
  const cur = (await api("GET", `/devices/${ids[key]}/config`)).json;
  cur.config.esp32 = { ...cur.config.esp32, update: u };
  const r = await api("PUT", `/devices/${ids[key]}/config`, { config: cur.config, baseRev: cur.rev });
  expect(r.status).toBe(200);
}

const state = async (key: "a" | "b") => (await rows("SELECT * FROM device_auto_updates WHERE device_id = $1", [ids[key]]))[0] ?? null;

beforeAll(async () => {
  t = await startServer("autoupdate");
  t.cookies["admin"] = (await t.api("POST", "/api/v1/setup", { token: "setup-token-123", username: "root", password: "long-password-1", displayName: "Root" }, null)).sid!;
  for (const [name, role] of [["op", "operator"], ["view", "viewer"]] as const) {
    await api("POST", "/users", { username: name, displayName: name, role, password: `long-password-${name}` });
    t.cookies[name] = (await t.api("POST", "/api/v1/auth/login", { username: name, password: `long-password-${name}` }, null)).sid!;
  }
  await device("a", "P4 one");
  await device("b", "P4 two");
  auto = new AutoUpdater(t.ctx, { followMs: 1500, pollMs: 100 });
});
afterAll(async () => {
  auto?.stop();
  for (const s of sims) s.close();
  await t?.close();
});

describe("the Software card of an ESP32 device", () => {
  it("lists its releases and says who installs new ones by itself", async () => {
    const r = await api("GET", `/devices/${ids["a"]}/software`, undefined, "op");
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ supported: true, version: "0.3.0-1", status: { running: false, current: "0.3.0-1", edition: "esp32" }, releasesError: null });
    expect(r.json.releases.releases.map((x: J) => x.version)).toEqual(["0.3.2-1", "0.3.1-1", "0.3.0-1"]);
    expect(r.json.auto).toEqual({ source: "server", checkH: 24, window: null, pre: false, timeZone: "UTC", checkedAt: null, note: null, lastTry: null, rolledBack: [] });
    expect((await api("GET", `/devices/${ids["a"]}/software`, undefined, "view")).status).toBe(403);
  });

  it("installs by hand for admins, audited as firmware", async () => {
    expect((await api("POST", `/devices/${ids["a"]}/software/upgrade`, { version: "0.3.1-1" }, "op")).status).toBe(403);
    fw["a"]!.refuse.add("0.3.9-9");
    const bad = await api("POST", `/devices/${ids["a"]}/software/upgrade`, { version: "0.3.9-9" });
    expect(bad.status).toBeGreaterThanOrEqual(400);
    const [row] = await rows("SELECT summary, details FROM audit_log WHERE action = 'device.segapd.upgrade' ORDER BY id DESC LIMIT 1");
    expect(row!.summary).toBe("P4 one: firmware upgrade to 0.3.9-9 refused");
  });
});

describe("automatic updates from this server", () => {
  it("start on one device at a time and wait for its end", async () => {
    fw["a"]!.ends = "never";
    let round = await auto.tick();
    expect(fw["a"]!.upgrades).toEqual(["0.3.1-1"]);
    expect(round).toMatchObject({ looked: [{ name: "P4 one", result: "started 0.3.1-1" }], waitingFor: ids["a"] });
    expect(await state("a")).toMatchObject({ version: "0.3.1-1", from_version: "0.3.0-1", outcome: "started" });
    // the next round waits for it too; the other device gets nothing meanwhile
    round = await auto.tick();
    expect(round).toEqual({ looked: [], waitingFor: ids["a"] });
    expect(fw["b"]!.upgrades).toEqual([]);
    // it ends well: the next round settles it and goes on with the other one, which goes back
    Object.assign(fw["a"]!, { running: false, current: "0.3.1-1", result: { ok: true, from: "0.3.0-1", to: "0.3.1-1", rolledBack: false, message: "SegAP 0.3.1-1 runs" } });
    fw["b"]!.ends = "back";
    round = await auto.tick();
    expect(round.waitingFor).toBeNull();
    expect(round.looked).toEqual([
      { id: ids["a"], name: "P4 one", result: "0.3.1-1 is the newest release (pre-releases don't count)" },
      { id: ids["b"], name: "P4 two", result: "started 0.3.1-1" },
    ]);
    expect(await state("a")).toMatchObject({ outcome: "ok", message: "SegAP 0.3.1-1 runs", rolled_back: [] });
    expect(await state("b")).toMatchObject({ outcome: "rolled-back", version: "0.3.1-1", rolled_back: ["0.3.1-1"] });
  });

  it("never installs a version again that went back, but a newer one", async () => {
    let round = await auto.tick();
    expect(round.looked.find((x) => x.name === "P4 two")!.result).toBe("0.3.1-1 went back after an automatic upgrade: not installed by itself again");
    expect(fw["b"]!.upgrades).toEqual(["0.3.1-1"]);
    // with pre-releases it takes 0.3.2-1
    fw["b"]!.ends = "ok";
    await update("b", { auto: "server", pre: true });
    round = await auto.tick();
    expect(fw["b"]!.upgrades).toEqual(["0.3.1-1", "0.3.2-1"]);
    expect(await state("b")).toMatchObject({ outcome: "ok", version: "0.3.2-1", rolled_back: ["0.3.1-1"] });
    const sw = (await api("GET", `/devices/${ids["b"]}/software`)).json;
    expect(sw.auto).toMatchObject({ source: "server", pre: true, rolledBack: ["0.3.1-1"], lastTry: { version: "0.3.2-1", from: "0.3.0-1", outcome: "ok" } });
    expect(sw.auto.note).toBe("the upgrade to 0.3.2-1 runs");
  });

  it("keeps to the window, leaves a device on trial alone, and tries a refused one again later", async () => {
    fw["a"]!.releases = [{ version: "0.3.3-1" }, ...RELEASES];
    await update("a", { auto: "server", window: { from: "02:00", to: "05:00" } });
    t.ctx.now = () => new Date("2027-01-02T12:00:00Z");
    let round = await auto.tick();
    expect(round.looked.find((x) => x.name === "P4 one")!.result).toBe("0.3.3-1 waits for the window 02:00-05:00 (UTC)");
    t.ctx.now = () => new Date("2027-01-02T03:00:00Z");
    fw["a"]!.running = true;
    round = await auto.tick();
    expect(round.looked.find((x) => x.name === "P4 one")!.result).toBe("an update runs, or its firmware is still on trial");
    fw["a"]!.running = false;
    fw["a"]!.refuse.add("0.3.3-1");
    round = await auto.tick();
    expect(round.looked.find((x) => x.name === "P4 one")!.result).toBe("refused: There is no release rtl433-v0.3.3-1");
    expect(await state("a")).toMatchObject({ outcome: "refused", version: "0.3.3-1", note: "the upgrade to 0.3.3-1 was refused" });
    fw["a"]!.refuse.delete("0.3.3-1");
    fw["a"]!.ends = "ok";
    await auto.tick();
    expect(fw["a"]!.upgrades).toEqual(["0.3.1-1", "0.3.3-1"]);
    delete t.ctx.now;
  });

  it("leaves devices alone that don't want it", async () => {
    await update("a", { auto: "github" });
    const before = fw["a"]!.upgrades.length;
    const round = await auto.tick();
    expect(round.looked.map((x) => x.name)).toEqual(["P4 two"]);
    expect(fw["a"]!.upgrades).toHaveLength(before);
    expect((await api("GET", `/devices/${ids["a"]}/software`)).json.auto).toMatchObject({ source: "github", checkH: 24 });
  });

  it("is audited with auto: true, without a user", async () => {
    const audits = await rows("SELECT user_id, action, summary, details FROM audit_log WHERE action LIKE 'device.segapd.upgrade%' AND details->>'auto' = 'true' ORDER BY id");
    expect(audits.every((a) => a.user_id === null)).toBe(true);
    expect(audits.map((a) => a.summary)).toEqual([
      "P4 one: automatic upgrade 0.3.0-1 → 0.3.1-1 started",
      "P4 one: automatic upgrade to 0.3.1-1 runs: SegAP 0.3.1-1 runs",
      "P4 two: automatic upgrade 0.3.0-1 → 0.3.1-1 started",
      "P4 two: automatic upgrade to 0.3.1-1 went back: SegAP 0.3.1-1 did not prove itself: 0.3.0-1 runs again",
      "P4 two: automatic upgrade 0.3.0-1 → 0.3.2-1 started",
      "P4 two: automatic upgrade to 0.3.2-1 runs: SegAP 0.3.2-1 runs",
      "P4 one: automatic upgrade to 0.3.3-1 refused",
      "P4 one: automatic upgrade 0.3.1-1 → 0.3.3-1 started",
      "P4 one: automatic upgrade to 0.3.3-1 runs: SegAP 0.3.3-1 runs",
    ]);
    expect(audits[0]!.details).toEqual({ version: "0.3.1-1", from: "0.3.0-1", auto: true });
  });
});
