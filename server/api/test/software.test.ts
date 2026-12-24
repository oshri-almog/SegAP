/*
 * A router's SegAP software (routes/software.ts): the server asks the router (segapd 0.6+, cap "segapd.upgrade") for
 * its upgrade state and the releases, admins start an upgrade to a release, and anyone from operator follows it.
 * Phones and routers without the cap are refused; every upgrade attempt is audited.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SimAgent } from "../../tools/agent-sim/src/sim.js";
import { startServer, waitFor, type TestServer } from "./harness.js";

let t: TestServer;
let router: SimAgent;
let old: SimAgent;
let phone: SimAgent;
let ipSeq = 0;
const call = (method: string, path: string, body?: unknown, who: string | null = "admin") =>
  t.api(method, path, body, who, { "x-forwarded-for": `198.19.${(++ipSeq >> 8) & 255}.${ipSeq & 255}` });

async function enroll(sim: SimAgent): Promise<string> {
  const e = await call("POST", "/api/v1/enrollments", {});
  const r = await sim.enroll(e.json.code);
  await sim.connect();
  await waitFor(async () => (await call("GET", `/api/v1/devices/${r.deviceId}`)).json.device?.online, "online");
  return r.deviceId;
}

/** segapd's answers (remoteup.Status, remoteup.Releases, a Fetch). */
let running = false;
const upgrades: string[] = [];
function segapd(op: string, args: Record<string, unknown>) {
  if (op === "segapd.upgrade.status")
    return { ok: { running, current: "0.5.0-sim", edition: "full", ...(running ? { fetch: { phase: "fetching", version: "0.6.0-1", done: 1, files: [{}, {}] } } : {}) } };
  if (op === "segapd.releases")
    return { ok: { current: "0.5.0-sim", edition: "full", newer: "0.6.0-1",
      releases: [{ version: "0.6.0-1", prerelease: true, published: "2026-12-23T00:00:00Z" }, { version: "0.5.0-1", prerelease: false }] } };
  if (op === "segapd.upgrade") {
    if (args["version"] === "9.9.9-9") return { err: { code: "invalid", message: "can't reach the release (HTTP 404)" } };
    upgrades.push(String(args["version"]));
    running = true;
    return { ok: { phase: "fetching", version: args["version"], from: "0.5.0-sim", edition: "full", files: [{ name: "segap_0.6.0-1_mipsel_24kc.ipk", role: "main" }] } };
  }
  return null;
}

beforeAll(async () => {
  t = await startServer("software");
  const ok = await call("POST", "/api/v1/setup", { token: "setup-token-123", username: "root", password: "long-password-1", displayName: "Root" }, null);
  t.cookies["admin"] = ok.sid!;
  for (const [u, role] of [["op", "operator"], ["view", "viewer"]] as const) {
    await call("POST", "/api/v1/users", { username: u, displayName: u, role, password: `long-password-${u}` });
    t.cookies[u] = (await call("POST", "/api/v1/auth/login", { username: u, password: `long-password-${u}` }, null)).sid!;
  }
  router = new SimAgent({ server: t.base, name: "Upgradable router", platform: "openwrt", intervalS: 3600 });
  router.helloHook = (h) => ({ ...h, caps: [...(h["caps"] as string[]), "segapd.upgrade"] });
  router.opHook = segapd;
  old = new SimAgent({ server: t.base, name: "Older router", platform: "openwrt", intervalS: 3600 });
  phone = new SimAgent({ server: t.base, name: "A phone", intervalS: 3600 });
});

afterAll(async () => {
  router?.close();
  old?.close();
  phone?.close();
  await t?.close();
});

describe("router software", () => {
  let rid = "", oid = "", pid = "";
  it("shows the installed version, the upgrade state and the releases the router lists", async () => {
    [rid, oid, pid] = [await enroll(router), await enroll(old), await enroll(phone)];
    const r = await call("GET", `/api/v1/devices/${rid}/software`, undefined, "op");
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ supported: true, version: "0.5.0-sim", status: { running: false, edition: "full" },
      releases: { newer: "0.6.0-1" }, releasesError: null });
    expect(r.json.releases.releases[0]).toMatchObject({ version: "0.6.0-1", prerelease: true });
    expect((await call("GET", `/api/v1/devices/${rid}/software`, undefined, "view")).status).toBe(403);
  });

  it("says when a router can't upgrade itself, and refuses phones", async () => {
    const o = await call("GET", `/api/v1/devices/${oid}/software`);
    expect(o.status).toBe(200);
    expect(o.json).toEqual({ supported: false, version: "0.5.0-sim" });
    const up = await call("POST", `/api/v1/devices/${oid}/software/upgrade`, { version: "0.6.0-1" });
    expect(up.status).toBe(409);
    expect(up.json.error.message).toMatch(/installer/);
    expect((await call("GET", `/api/v1/devices/${pid}/software`)).status).toBe(400);
  });

  it("lets admins only start an upgrade, checks the version, audits it, and follows it", async () => {
    expect((await call("POST", `/api/v1/devices/${rid}/software/upgrade`, { version: "0.6.0-1" }, "op")).status).toBe(403);
    expect((await call("POST", `/api/v1/devices/${rid}/software/upgrade`, { version: "latest" })).status).toBe(400);
    expect((await call("POST", `/api/v1/devices/${rid}/software/upgrade`, { version: "0.6.0-1", extra: 1 })).status).toBe(400);
    const bad = await call("POST", `/api/v1/devices/${rid}/software/upgrade`, { version: "9.9.9-9" });
    expect(bad.status).toBeGreaterThanOrEqual(400);
    expect(JSON.stringify(bad.json)).toMatch(/404/);
    const up = await call("POST", `/api/v1/devices/${rid}/software/upgrade`, { version: "0.6.0-1" });
    expect(up.status).toBe(200);
    expect(up.json).toMatchObject({ phase: "fetching", version: "0.6.0-1" });
    expect(upgrades).toEqual(["0.6.0-1"]);
    const st = await call("GET", `/api/v1/devices/${rid}/software/status`, undefined, "op");
    expect(st.json).toMatchObject({ running: true, fetch: { phase: "fetching", done: 1 } });
    const rows = (await t.ctx.db.query("SELECT summary, details FROM audit_log WHERE action = 'device.segapd.upgrade' ORDER BY id")).rows as { summary: string; details: any }[];
    expect(rows.map((r) => r.summary)).toEqual(["Upgradable router: SegAP upgrade to 9.9.9-9 refused", "Upgradable router: SegAP 0.5.0-sim → 0.6.0-1 started"]);
    expect(rows[1]!.details).toEqual({ version: "0.6.0-1", from: "0.5.0-sim" });
  });
});
