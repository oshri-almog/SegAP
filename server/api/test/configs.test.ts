/*
 * Configurations end to end (harness.ts: real database, HTTP and WebSockets, the simulated phone): opaque
 * revision ids, one row per stored revision, audited secret views, the stored copy when a board cannot be
 * read, board logins after a password change, the startup pass over stored configs; with the series, settings
 * and geo checks of the same review.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { GUARD_RULES, SECRET_MASK, type AgentOp, type NodeSummary } from "@segap/shared";
import { SimAgent } from "../../tools/agent-sim/src/sim.js";
import { createSession } from "../src/auth.js";
import { canonicalJson, deviceRevisionId, nodeRevision, sha256hex } from "../src/crypto.js";
import { ConnectionLost, type AgentHub } from "../src/agents/hub.js";
import { HttpError } from "../src/http.js";
import { nodeAuth, pendingNodeAuth, pushDeviceConfig, secureStoredConfigs, storeRevision, syncDeviceConfig } from "../src/services/configs.js";
import { RemotePoller } from "../src/services/poller.js";
import { getNodeRow } from "../src/services/nodes.js";
import { startServer, waitFor, type TestServer } from "./harness.js";

/** Every guard rule acknowledged: these tests are about revisions and logins, not the guard (mgmt.test.ts). */
const ACK = { acknowledge: [...GUARD_RULES] };

let t: TestServer;
let sim: SimAgent;
let deviceId = "";
let apId = "";
let staId = "";
const USB = "0E5EA100DD60";

/** The simulated boards' saved configs. */
const boards = () => (sim as unknown as { boardConfigs: Record<string, any> }).boardConfigs;

beforeAll(async () => {
  t = await startServer("cfg");
  const ok = await t.api("POST", "/api/v1/setup", { token: "setup-token-123", username: "root", password: "long-password-1", displayName: "Root" }, null);
  expect(ok.status).toBe(200);
  t.cookies["admin"] = ok.sid!;
  for (const [u, role] of [["op", "operator"], ["view", "viewer"]] as const) {
    const r = await t.api("POST", "/api/v1/users", { username: u, displayName: u, role, password: `long-password-${u}` });
    expect(r.status).toBe(200);
    t.cookies[u] = await createSession(t.ctx.db, r.json.user.id, 1, "127.0.0.1", "test");
  }
  const e = await t.api("POST", "/api/v1/enrollments", { name: "Config phone" });
  sim = new SimAgent({ server: t.base, intervalS: 1 });
  // the firmware's shape: the LoRa link key under lora.link (HaLowRouter config.cpp)
  boards()[USB]!.lora = { enabled: true, mode: "link", link: { modem: "flrc", key: "lora-link-secret", beacon_s: 30, remote_cmds: true } };
  await sim.enroll(e.json.code);
  await sim.connect();
  deviceId = sim.opts.deviceId!;
  const nodes = await waitFor(async () => {
    const ns = (await t.api("GET", "/api/v1/nodes", undefined, "view")).json.nodes as NodeSummary[];
    return ns.length === 2 && ns.every((n) => n.online) ? ns : null;
  }, "nodes");
  apId = nodes.find((n) => n.name === "halow-router-dd60")!.id;
  staId = nodes.find((n) => n.name === "halow-router-ddc4")!.id;
});

afterAll(async () => {
  sim?.close();
  await t?.close();
});

const auditOf = async (targetType: string, targetId: string) =>
  (await t.api("GET", `/api/v1/audit?targetType=${targetType}&targetId=${targetId}`)).json.entries as { action: string; summary: string; details: any }[];

describe("configuration revisions", () => {
  let first: any;

  it("shows a phone's revisions only by opaque ids, and takes them back", async () => {
    first = await waitFor(async () => {
      const r = await t.api("GET", `/api/v1/devices/${deviceId}/config`, undefined, "view");
      return r.status === 200 ? r.json : null;
    }, "config sync");
    const phoneRev = sim.configRev;
    expect(first.rev).toMatch(/^[0-9a-f]{64}$/);
    expect(first.rev).not.toBe(phoneRev);
    expect(first.rev).toBe(deviceRevisionId(t.ctx.ring, phoneRev));
    expect(first.id).toMatch(/^\d+$/);
    // nowhere a viewer looks: list, detail (with its telemetry), history
    const dev = await waitFor(async () => {
      const d = (await t.api("GET", "/api/v1/devices", undefined, "view")).json.devices[0];
      return d?.configRev ? d : null;
    }, "device summary rev");
    expect(dev.configRev).toBe(first.rev);
    const detail = (await t.api("GET", `/api/v1/devices/${deviceId}`, undefined, "view")).json;
    expect(detail.device.configRev).toBe(first.rev);
    expect(detail.telemetry.phone.configRev).toBe(first.rev);
    expect(JSON.stringify(detail)).not.toContain(phoneRev);
    const hist = (await t.api("GET", `/api/v1/devices/${deviceId}/config/history`, undefined, "view")).json;
    expect(hist.revisions[0]).toMatchObject({ id: first.id, rev: first.rev });
    expect(JSON.stringify(hist)).not.toContain(phoneRev);

    // a change on top of the shown id
    const edited = structuredClone(first.config);
    edited.ssid = "Renamed";
    const put = await t.api("PUT", `/api/v1/devices/${deviceId}/config`, { config: edited, baseRev: first.rev }, "op");
    expect(put.status).toBe(200);
    expect(sim.config["ssid"]).toBe("Renamed");
    expect(put.json.rev).toBe(deviceRevisionId(t.ctx.ring, sim.configRev));
    // the phone's own rev is still taken (older UIs)
    const again = structuredClone(edited);
    again.ssid = "Renamed2";
    expect((await t.api("PUT", `/api/v1/devices/${deviceId}/config`, { config: again, baseRev: sim.configRev }, "op")).status).toBe(200);
    // a stale base: 409 with the current id, not the phone's rev
    const stale = await t.api("PUT", `/api/v1/devices/${deviceId}/config`, { config: edited, baseRev: first.rev }, "op");
    expect(stale.status).toBe(409);
    expect(stale.json.error.details.rev).toBe(deviceRevisionId(t.ctx.ring, sim.configRev));
    const audit = await auditOf("device", deviceId);
    expect(JSON.stringify(audit)).not.toContain(sim.configRev);
  });

  it("lists every stored row by its own id: a rolled-back revision repeats its rev, not its id", async () => {
    const rb = await t.api("POST", `/api/v1/devices/${deviceId}/config/rollback`, { rev: first.rev, comment: "back to the start" }, "op");
    expect(rb.status).toBe(200);
    expect(rb.json.rev).toBe(first.rev);
    expect(sim.config["ssid"]).toBe("SimNet");
    const revs = (await t.api("GET", `/api/v1/devices/${deviceId}/config/history`, undefined, "view")).json.revisions as any[];
    expect(new Set(revs.map((r) => r.id)).size).toBe(revs.length);
    const same = revs.filter((r) => r.rev === first.rev);
    expect(same).toHaveLength(2);
    expect(same[0].comment).toBe("back to the start");
    // one row by its id; by rev, the newest row with it
    const older = await t.api("GET", `/api/v1/devices/${deviceId}/config/history/${same[1].id}`, undefined, "view");
    expect(older.json).toMatchObject({ id: same[1].id, rev: first.rev, source: "device", comment: null });
    const newest = await t.api("GET", `/api/v1/devices/${deviceId}/config/history/${first.rev}`, undefined, "view");
    expect(newest.json.id).toBe(same[0].id);
    // a rollback by row id works too
    expect((await t.api("POST", `/api/v1/devices/${deviceId}/config/rollback`, { rev: same[1].id }, "op")).status).toBe(200);
    expect((await t.api("GET", `/api/v1/devices/${deviceId}/config/history/999999999`, undefined, "view")).status).toBe(404);
  });

  it("summarises each revision by what changed, comparing passwords by value (each is stored with its own IV)", async () => {
    const c = (await t.api("GET", `/api/v1/devices/${deviceId}/config`, undefined, "op")).json;
    const latest = async () => (await t.api("GET", `/api/v1/devices/${deviceId}/config/history`, undefined, "view")).json.revisions[0];
    // saved unchanged (the networks' passwords masked = unchanged, encrypted again): nothing changed
    let put = await t.api("PUT", `/api/v1/devices/${deviceId}/config`, { config: c.config, baseRev: c.rev, comment: "unchanged" }, "op");
    expect(put.status).toBe(200);
    expect(await latest()).toMatchObject({ comment: "unchanged", summary: "no change" });
    // another setting only
    const renamed = structuredClone(c.config);
    renamed.ssid = "SimNet2";
    put = await t.api("PUT", `/api/v1/devices/${deviceId}/config`, { config: renamed, baseRev: put.json.rev }, "op");
    expect((await latest()).summary).toBe("hotspot settings (ssid)");
    // one network's new password is a change of that network
    const pass = structuredClone(renamed);
    pass.groups[1].password = "guest-pass-new";
    put = await t.api("PUT", `/api/v1/devices/${deviceId}/config`, { config: pass, baseRev: put.json.rev }, "op");
    expect(put.status).toBe(200);
    expect((await latest()).summary).toBe("networks ~1");
    // the same for units: an unchanged save, then a new HaLow password
    const n = (await t.api("GET", `/api/v1/nodes/${apId}/config`, undefined, "op")).json;
    expect((await t.api("PUT", `/api/v1/nodes/${apId}/config`, { ...ACK, config: n.config, baseRev: n.rev, apply: false }, "op")).status).toBe(200);
    const nodeLatest = async () => (await t.api("GET", `/api/v1/nodes/${apId}/config/history`, undefined, "view")).json.revisions[0].summary;
    expect(await nodeLatest()).toBe("no change");
    const halow = structuredClone(n.config);
    halow.halow.pass = "halow-secret-2";
    expect((await t.api("PUT", `/api/v1/nodes/${apId}/config`, { ...ACK, config: halow, baseRev: n.rev, apply: false }, "op")).status).toBe(200);
    expect(await nodeLatest()).toBe("halow");
    // back as it was for the tests below (a masked password would keep the new one)
    const back = structuredClone(n.config);
    back.halow.pass = "halow-secret";
    expect((await t.api("PUT", `/api/v1/nodes/${apId}/config`, { ...ACK, config: back, apply: false }, "op")).status).toBe(200);
    expect(boards()[USB].halow.pass).toBe("halow-secret");
  });

  it("audits viewing a stored revision with passwords, for phones and units", async () => {
    const revs = (await t.api("GET", `/api/v1/devices/${deviceId}/config/history`)).json.revisions as any[];
    const target = revs[revs.length - 1];
    expect((await t.api("GET", `/api/v1/devices/${deviceId}/config/history/${target.id}?secrets=1`, undefined, "view")).status).toBe(403);
    const r = await t.api("GET", `/api/v1/devices/${deviceId}/config/history/${target.id}?secrets=1`);
    expect(r.status).toBe(200);
    expect(r.json.config.groups.find((g: { id: string }) => g.id === "g1").password).toBe("home-pass-1");
    const dEntry = (await auditOf("device", deviceId)).find((e) => e.action === "device.config.secrets");
    expect(dEntry?.details).toEqual({ rev: target.rev, id: target.id });
    // without secrets=1 nothing is audited
    const n0 = (await auditOf("node", apId)).length;
    const cur = await t.api("GET", `/api/v1/nodes/${apId}/config`, undefined, "view");
    expect(cur.status).toBe(200);
    await t.api("GET", `/api/v1/nodes/${apId}/config/history/${cur.json.rev}`);
    expect((await auditOf("node", apId)).length).toBe(n0);
    const nr = await t.api("GET", `/api/v1/nodes/${apId}/config/history/${cur.json.rev}?secrets=1`);
    expect(nr.json.config.halow.pass).toBe("halow-secret");
    const nEntry = (await auditOf("node", apId)).find((e) => e.action === "node.config.secrets");
    expect(nEntry?.details).toEqual({ rev: cur.json.rev, id: cur.json.id });
  });

  it("masks and encrypts the LoRa link key, and names unit revisions by a keyed id", async () => {
    const v = await t.api("GET", `/api/v1/nodes/${apId}/config`, undefined, "view");
    expect(v.json.config.lora.link.key).toBe(SECRET_MASK);
    expect(v.json.config.lora.link.beacon_s).toBe(30);
    const stored = await t.ctx.db.query("SELECT config::text AS c, rev, rev_id FROM node_configs WHERE node_id = $1", [apId]);
    for (const r of stored.rows) {
      expect(r.c).not.toContain("lora-link-secret");
      expect(r.rev_id).toBe(r.rev);
    }
    const clear = (await t.api("GET", `/api/v1/nodes/${apId}/config?secrets=1`)).json.config;
    expect(clear.lora.link.key).toBe("lora-link-secret");
    expect(v.json.rev).toBe(nodeRevision(t.ctx.ring, clear));
    expect(v.json.rev).not.toBe(sha256hex(canonicalJson(clear)));
    // a masked key sent back keeps the board's key
    const edited = structuredClone(v.json.config);
    edited.lora.link.beacon_s = 60;
    const put = await t.api("PUT", `/api/v1/nodes/${apId}/config`, { ...ACK, config: edited, baseRev: v.json.rev, apply: false }, "op");
    expect(put.status).toBe(200);
    expect(boards()[USB]!.lora.link).toMatchObject({ key: "lora-link-secret", beacon_s: 60 });
    expect(put.json.rev).toBe(nodeRevision(t.ctx.ring, { ...clear, lora: { ...clear.lora, link: { ...clear.lora.link, beacon_s: 60 } } }));
  });

  it("names the revision a rollback went back to in the audit and the default comment: its short id and its row", async () => {
    const hist = async (kind: "devices" | "nodes", id: string) =>
      (await t.api("GET", `/api/v1/${kind}/${id}/config/history`, undefined, "view")).json.revisions as { id: string; rev: string; comment: string | null }[];
    const lastRollback = async (kind: "device" | "node", id: string) => (await auditOf(kind, id)).find((e) => e.action === `${kind}.config.rollback`)!;
    // a phone, by row id: that row
    const firstRow = (await waitFor(async () => (await hist("devices", deviceId)).at(-1), "a stored revision"))!;
    expect((await t.api("POST", `/api/v1/devices/${deviceId}/config/rollback`, { rev: firstRow.id }, "op")).status).toBe(200);
    let label = `${firstRow.rev.slice(0, 8)} (#${firstRow.id})`;
    let entry = await lastRollback("device", deviceId);
    expect(entry.summary).toMatch(/ back to [0-9a-f]{8} \(#\d+\)$/);
    expect(entry.summary.endsWith(` back to ${label}`)).toBe(true);
    expect(entry.details).toMatchObject({ to: { rev: firstRow.rev, id: firstRow.id } });
    expect((await hist("devices", deviceId))[0]!.comment).toBe(`rollback to ${label}`);
    // a unit (to the configuration it has now, so that nothing changes on the board), by row id
    expect((await t.api("GET", `/api/v1/nodes/${apId}/config`, undefined, "op")).json.fetchError).toBeUndefined();
    const cur = (await hist("nodes", apId))[0]!;
    expect((await t.api("POST", `/api/v1/nodes/${apId}/config/rollback`, { ...ACK, rev: cur.id }, "op")).status).toBe(200);
    label = `${cur.rev.slice(0, 8)} (#${cur.id})`;
    entry = await lastRollback("node", apId);
    expect(entry.summary.endsWith(` back to ${label}`)).toBe(true);
    expect(entry.details).toMatchObject({ to: { rev: cur.rev, id: cur.id } });
    expect((await hist("nodes", apId))[0]!.comment).toBe(`rollback to ${label}`);
    // by revision id: the newest row with it (the one the rollback above stored)
    const newest = (await hist("nodes", apId))[0]!;
    expect([newest.rev, newest.id === cur.id]).toEqual([cur.rev, false]);
    expect((await t.api("POST", `/api/v1/nodes/${apId}/config/rollback`, { ...ACK, rev: cur.rev }, "op")).status).toBe(200);
    label = `${cur.rev.slice(0, 8)} (#${newest.id})`;
    expect((await lastRollback("node", apId)).summary.endsWith(` back to ${label}`)).toBe(true);
    expect((await hist("nodes", apId))[0]!.comment).toBe(`rollback to ${label}`);
  });
});

describe("the phone's own reports arriving out of order (a report taken before a change, ingested after it)", () => {
  /** Every report of the phone says [rev] for its config (null: its real rev again), until cleared. */
  const reportRev = (rev: string | null) => {
    sim.telHook = rev === null ? null : (snap) => ({ ...snap, phone: { ...(snap["phone"] as object), configRev: rev } });
  };
  const configRev = async () => (await t.ctx.db.query("SELECT config_rev FROM devices WHERE id = $1", [deviceId])).rows[0].config_rev as string;

  it("a rollback is not refused when the phone has exactly what the server stored last", async () => {
    const cur = (await t.api("GET", `/api/v1/devices/${deviceId}/config`, undefined, "op")).json;
    const before = sim.configRev;
    const edited = structuredClone(cur.config);
    edited.ssid = "RaceNet";
    expect((await t.api("PUT", `/api/v1/devices/${deviceId}/config`, { config: edited, baseRev: cur.rev }, "op")).status).toBe(200);
    expect(sim.config["ssid"]).toBe("RaceNet");
    // a report from before the change, ingested after it: the device row says the old rev again
    reportRev(before);
    try {
      sim.sendTel();
      await waitFor(async () => (await configRev()) === before, "the stale report ingested");
      const rb = await t.api("POST", `/api/v1/devices/${deviceId}/config/rollback`, { rev: cur.rev }, "op");
      expect(rb.status, JSON.stringify(rb.json)).toBe(200);
      expect(sim.config["ssid"]).not.toBe("RaceNet");
    } finally {
      reportRev(null);
    }
  });

  it("still refuses a rollback over a change made on the phone the server has not seen", async () => {
    const cur = (await t.api("GET", `/api/v1/devices/${deviceId}/config`, undefined, "op")).json;
    await waitFor(async () => (await configRev()) === sim.configRev, "the device row at the phone's rev");
    // changed on the phone, with no config.changed event, and its reports still saying the rev from before: the
    // server never saw the change
    reportRev(sim.configRev);
    try {
      sim.config = { ...sim.config, ssid: "ChangedOnThePhone" };
      const rb = await t.api("POST", `/api/v1/devices/${deviceId}/config/rollback`, { rev: cur.rev }, "op");
      expect(rb.status).toBe(409);
      expect(sim.config["ssid"]).toBe("ChangedOnThePhone");
      // the phone's config is stored now: a second rollback goes through
      const latest = (await t.api("GET", `/api/v1/devices/${deviceId}/config`, undefined, "op")).json;
      expect(latest.config.ssid).toBe("ChangedOnThePhone");
      expect((await t.api("POST", `/api/v1/devices/${deviceId}/config/rollback`, { rev: cur.rev }, "op")).status).toBe(200);
      expect(sim.config["ssid"]).toBe(cur.config.ssid);
    } finally {
      reportRev(null);
    }
  });
});

describe("pushDeviceConfig and syncDeviceConfig against a phone that answers on cue (a fake hub)", () => {
  type Req = { op: string; baseRev?: string; config?: Record<string, unknown> };
  /** A phone with [rev] and [config]: config.put on another base is a conflict carrying them, as the app answers. */
  function fakePhone(rev: string, config: Record<string, unknown>, onGet?: () => Promise<void>) {
    const phone = { rev, config, calls: [] as Req[] };
    const hub = {
      request: async (_id: string, op: string, args: Record<string, unknown>) => {
        phone.calls.push({ op, baseRev: args["baseRev"] as string | undefined, config: args["config"] as Record<string, unknown> | undefined });
        if (op === "config.get") {
          const answer = { rev: phone.rev, config: phone.config };
          await onGet?.();
          return answer;
        }
        if (args["baseRev"] !== phone.rev) {
          throw new HttpError(409, "conflict", "changed on the phone", { agentCode: "conflict", details: { config: phone.config, rev: phone.rev } });
        }
        phone.config = args["config"] as Record<string, unknown>;
        phone.rev = `rev-${phone.calls.length}`;
        return { rev: phone.rev, applied: true, config: phone.config };
      },
    } as unknown as AgentHub;
    return { phone, hub };
  }
  const variant = (ssid: string) => ({ ...structuredClone(sim.config), ssid });
  let seq = 0;
  /** A device of its own with the stored revisions [revs] (oldest first). */
  async function device(...revs: [string, Record<string, unknown>][]): Promise<string> {
    const id = (await t.ctx.db.query("INSERT INTO devices (name) VALUES ($1) RETURNING id", [`Fake hub phone ${++seq}`])).rows[0].id as string;
    for (const [rev, cfg] of revs) await storeRevision(t.ctx.db, t.ctx.ring, "device", id, rev, cfg, "device", null, null);
    return id;
  }
  /** The operator's user id (who pushes). */
  const opId = async () => (await t.ctx.db.query("SELECT id FROM users WHERE username = 'op'")).rows[0].id as string;
  const latestRev = async (id: string) =>
    (await t.ctx.db.query("SELECT rev FROM device_configs WHERE device_id = $1 ORDER BY id DESC LIMIT 1", [id])).rows[0]?.rev as string | undefined;

  it("a put whose base has the phone's content under another rev is sent once more on the phone's rev", async () => {
    const id = await device(["rev-a", variant("A")]);
    const { phone, hub } = fakePhone("rev-a-again", variant("A"));
    const res = await pushDeviceConfig(t.ctx.db, t.ctx.ring, hub, id, variant("B"), "rev-a", await opId(), null);
    expect(res.applied).toBe(true);
    expect(phone.calls.map((c) => c.baseRev)).toEqual(["rev-a", "rev-a-again"]);
    expect(phone.config["ssid"]).toBe("B");
    expect(await latestRev(id)).toBe(phone.rev);
  });

  it("a phone's USB Wi-Fi adapter goes to the phone and into the history as it is", async () => {
    const id = await device(["rev-a", variant("A")]);
    const { phone, hub } = fakePhone("rev-a", variant("A"));
    const iface = "usb:0e:5e:a1:00:7c:31";
    await pushDeviceConfig(t.ctx.db, t.ctx.ring, hub, id, { ...variant("A"), iface }, "rev-a", await opId(), null);
    expect(phone.config["iface"]).toBe(iface);
    expect((await t.ctx.db.query("SELECT config->>'iface' AS iface FROM device_configs WHERE device_id = $1 ORDER BY id DESC LIMIT 1", [id])).rows[0].iface).toBe(iface);
  });

  it("a put over content that differs is refused (409), sent once, and the phone's config is stored with its rev on the device row", async () => {
    const id = await device(["rev-a", variant("A")]);
    const { phone, hub } = fakePhone("rev-c", variant("C"));
    const err = await pushDeviceConfig(t.ctx.db, t.ctx.ring, hub, id, variant("B"), "rev-a", await opId(), null).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HttpError);
    expect((err as HttpError).status).toBe(409);
    expect(phone.calls).toHaveLength(1);
    expect(phone.config["ssid"]).toBe("C");
    expect(await latestRev(id)).toBe("rev-c");
    expect((await t.ctx.db.query("SELECT config_rev FROM devices WHERE id = $1", [id])).rows[0].config_rev).toBe("rev-c");
  });

  it("a stale base the client chose (a put) is not retried even when the phone has the latest stored content", async () => {
    const id = await device(["rev-a", variant("A")], ["rev-b", variant("B")]);
    const { phone, hub } = fakePhone("rev-b", variant("B"));
    const err = await pushDeviceConfig(t.ctx.db, t.ctx.ring, hub, id, variant("D"), "rev-a", await opId(), null).catch((e: unknown) => e);
    expect((err as HttpError).status).toBe(409);
    expect(phone.calls).toHaveLength(1);
    expect(phone.config["ssid"]).toBe("B");
  });

  it("a rollback (the server's base) on a stale device row goes through when the phone has the latest stored content", async () => {
    const id = await device(["rev-a", variant("A")], ["rev-b", variant("B")]);
    const { phone, hub } = fakePhone("rev-b", variant("B"));
    await pushDeviceConfig(t.ctx.db, t.ctx.ring, hub, id, variant("A"), "rev-a", await opId(), "rollback", { serverBase: true });
    expect(phone.calls.map((c) => c.baseRev)).toEqual(["rev-a", "rev-b"]);
    expect(phone.config["ssid"]).toBe("A");
    // a second conflict is not retried again
    const id2 = await device(["rev-a", variant("A")], ["rev-b", variant("B")]);
    const p2 = fakePhone("rev-b", variant("B"));
    const realPut = p2.hub.request.bind(p2.hub);
    let n = 0;
    (p2.hub as unknown as { request: typeof realPut }).request = async (i, op, args) => {
      if (op === "config.put" && ++n === 2) p2.phone.rev = "rev-moved";
      return realPut(i, op, args);
    };
    const err = await pushDeviceConfig(t.ctx.db, t.ctx.ring, p2.hub, id2, variant("A"), "rev-a", await opId(), null, { serverBase: true })
      .catch((e: unknown) => e);
    expect((err as HttpError).status).toBe(409);
    expect(p2.phone.calls.filter((c) => c.op === "config.put")).toHaveLength(2);
  });

  it("a change that cuts the connection is found on the device when it is back", async () => {
    const lost = new ConnectionLost(423, "offline", "the phone disconnected");
    /** The connection breaks after (saved) or before the device took the change; back: whether it returns. */
    const broken = (saved: boolean, back = true, meanwhile?: string) => {
      const p = fakePhone("rev-a", variant("A"));
      const real = p.hub.request.bind(p.hub);
      let first = true;
      Object.assign(p.hub, {
        back: async () => back,
        request: async (i: string, op: AgentOp, args: Record<string, unknown>) => {
          if (op !== "config.put" || !first) return real(i, op, args);
          first = false;
          if (saved) await real(i, op, args);
          if (meanwhile) Object.assign(p.phone, { rev: "rev-m", config: variant(meanwhile) });
          throw lost;
        },
      });
      return p;
    };
    const push = async (p: ReturnType<typeof fakePhone>) => {
      const id = await device(["rev-a", variant("A")]);
      const r = await pushDeviceConfig(t.ctx.db, t.ctx.ring, p.hub, id, variant("B"), "rev-a", await opId(), "cut").catch((e: unknown) => e);
      return { r, rev: await latestRev(id), ssid: p.phone.config["ssid"] };
    };
    const a = broken(true), b = broken(false);
    expect(await push(a)).toMatchObject({ r: { applied: true }, rev: "rev-1", ssid: "B" });
    expect(await push(b)).toMatchObject({ r: { applied: true }, ssid: "B" });
    expect((await push(broken(true, false))).r).toBe(lost);
    expect(await push(broken(false, true, "M"))).toMatchObject({ r: lost, rev: "rev-a", ssid: "M" });
  });

  it("the sync after a hello keeps a revision stored while it waited for the phone's answer", async () => {
    const id = await device(["rev-a", variant("A")]);
    // an admin's change lands while the phone's config.get answer (A) is on its way
    const { hub } = fakePhone("rev-a", variant("A"), async () => {
      await storeRevision(t.ctx.db, t.ctx.ring, "device", id, "rev-b", variant("B"), "server", null, "an admin's change");
      await t.ctx.db.query("UPDATE devices SET config_rev = 'rev-b' WHERE id = $1", [id]);
    });
    expect(await syncDeviceConfig(t.ctx.db, t.ctx.ring, hub, id)).toBe("rev-a");
    expect(await latestRev(id)).toBe("rev-b");
    expect((await t.ctx.db.query("SELECT config_rev FROM devices WHERE id = $1", [id])).rows[0].config_rev).toBe("rev-b");
    // with nothing stored meanwhile it stores the answer as before
    const id2 = await device(["rev-a", variant("A")]);
    const p2 = fakePhone("rev-c", variant("C"));
    expect(await syncDeviceConfig(t.ctx.db, t.ctx.ring, p2.hub, id2)).toBe("rev-c");
    expect(await latestRev(id2)).toBe("rev-c");
  });
});

describe("unit configs when the board cannot be read", () => {
  it("returns the last stored config with the reason, and the error only when nothing is stored", async () => {
    const stored = (await t.api("GET", `/api/v1/nodes/${apId}/config`, undefined, "view")).json;
    expect(stored.fetchError).toBeUndefined();
    sim.unreachable.add(USB);
    sim.unreachable.add("remote");
    try {
      const r = await t.api("GET", `/api/v1/nodes/${apId}/config`, undefined, "view");
      expect(r.status).toBe(200);
      expect(r.json.fetchError).toBe("the board does not answer");
      expect(r.json).toMatchObject({ id: stored.id, rev: stored.rev });
      // the remote unit: nothing stored yet, so its error (with what to check)
      const s = await t.api("GET", `/api/v1/nodes/${staId}/config`, undefined, "view");
      expect(s.status).toBe(504);
      expect(s.json.error.code).toBe("node_unreachable");
      // a change is never made on top of a stored copy
      const b = await t.api("POST", `/api/v1/nodes/${apId}/bases`, { bases: ["0E:5E:A1:00:DD:61"], apply: false }, "op");
      expect(b.status).toBe(502);
    } finally {
      sim.unreachable.clear();
    }
    const s = await t.api("GET", `/api/v1/nodes/${staId}/config`, undefined, "view");
    expect(s.status).toBe(200);
    expect(s.json.fetchError).toBeUndefined();
    expect(s.json.config.halow.mode).toBe("sta");
  });
});

describe("board logins", () => {
  it("adopts the admin login a pushed config gives a USB board, and tells the phone", async () => {
    const c = (await t.api("GET", `/api/v1/nodes/${apId}/config`, undefined, "op")).json;
    const edited = structuredClone(c.config);
    edited.sys.admin_pass = "new-board-pass-1";
    const put = await t.api("PUT", `/api/v1/nodes/${apId}/config`, { ...ACK, config: edited, baseRev: c.rev }, "op");
    expect(put.status).toBe(200);
    expect(put.json.message).toContain("new admin login");
    expect(sim.runningLogins[USB]).toEqual({ user: "admin", pass: "new-board-pass-1" });
    expect(sim.boardLogins[USB]).toEqual({ user: "admin", pass: "new-board-pass-1" });
    expect(nodeAuth(t.ctx.ring, (await getNodeRow(t.ctx.db, apId))!)).toEqual({ user: "admin", pass: "new-board-pass-1" });
    // the server still reads the board (with the new login)
    const after = await t.api("GET", `/api/v1/nodes/${apId}/config`, undefined, "op");
    expect(after.status).toBe(200);
    expect(after.json.fetchError).toBeUndefined();
    expect(after.json.config.sys.admin_pass).toBe(SECRET_MASK);

    // the password sent back masked (unchanged): nothing to tell
    sim.boardLogins = {};
    const same = await t.api("PUT", `/api/v1/nodes/${apId}/config`, { ...ACK, config: after.json.config, baseRev: after.json.rev }, "op");
    expect(same.status).toBe(200);
    expect(same.json.message).not.toContain("admin login");
    expect(sim.boardLogins).toEqual({});

    // saved without applying: the board keeps its running login until it restarts, and so does the server
    const later = structuredClone(after.json.config);
    later.sys.admin_pass = "later-pass-2";
    const saved = await t.api("PUT", `/api/v1/nodes/${apId}/config`, { ...ACK, config: later, baseRev: same.json.rev, apply: false }, "op");
    expect(saved.status).toBe(200);
    expect(saved.json.message).toContain("takes the new admin login when it restarts");
    expect(sim.boardLogins).toEqual({});
    let row = (await getNodeRow(t.ctx.db, apId))!;
    expect(nodeAuth(t.ctx.ring, row)).toEqual({ user: "admin", pass: "new-board-pass-1" });
    expect(pendingNodeAuth(t.ctx.ring, row)).toEqual({ user: "admin", pass: "later-pass-2" });
    expect((await t.api("GET", `/api/v1/nodes/${apId}/config`, undefined, "op")).json.fetchError).toBeUndefined();

    // a restart (here asked by the server): the next call is refused with the old login, so the saved one is
    // tried, and kept by the server and the phone
    expect((await t.api("POST", `/api/v1/nodes/${apId}/action`, { action: "reboot" }, "op")).status).toBe(200);
    expect(sim.runningLogins[USB]).toEqual({ user: "admin", pass: "later-pass-2" });
    const next = await t.api("GET", `/api/v1/nodes/${apId}/config`, undefined, "op");
    expect(next.status).toBe(200);
    expect(next.json.fetchError).toBeUndefined();
    row = (await getNodeRow(t.ctx.db, apId))!;
    expect(nodeAuth(t.ctx.ring, row)).toEqual({ user: "admin", pass: "later-pass-2" });
    expect(pendingNodeAuth(t.ctx.ring, row)).toBeUndefined();
    expect(sim.boardLogins[USB]).toEqual({ user: "admin", pass: "later-pass-2" });
    expect((await auditOf("node", apId)).some((e) => e.action === "node.login.switched")).toBe(true);
  });

  it("switches to a pending login by itself after an unexpected restart (the poller asks the USB board)", async () => {
    const c = (await t.api("GET", `/api/v1/nodes/${apId}/config`, undefined, "op")).json;
    const edited = structuredClone(c.config);
    edited.sys.admin_pass = "poll-pass-4";
    expect((await t.api("PUT", `/api/v1/nodes/${apId}/config`, { ...ACK, config: edited, baseRev: c.rev, apply: false }, "op")).status).toBe(200);
    const poller = new RemotePoller(t.ctx.db, t.ctx.ring, t.ctx.agents, t.ctx.ingest, () => {}, { warn() {} });
    // not restarted yet: the current login still works, nothing changes
    await poller.pollOnce(true);
    expect(pendingNodeAuth(t.ctx.ring, (await getNodeRow(t.ctx.db, apId))!)).toEqual({ user: "admin", pass: "poll-pass-4" });
    sim.restartBoard(USB);
    sim.boardLogins = {};
    await poller.pollOnce(true);
    const row = (await getNodeRow(t.ctx.db, apId))!;
    expect(nodeAuth(t.ctx.ring, row)).toEqual({ user: "admin", pass: "poll-pass-4" });
    expect(pendingNodeAuth(t.ctx.ring, row)).toBeUndefined();
    expect(sim.boardLogins[USB]).toEqual({ user: "admin", pass: "poll-pass-4" });
    // nothing pending: the poller leaves the USB board alone again
    const calls = sim.httpCalls.length;
    await poller.pollOnce(true);
    expect(sim.httpCalls.slice(calls).filter((a) => (a["target"] as { serial?: string }).serial === USB)).toEqual([]);
  });

  it("applying after a login was saved for the next restart: the unit restarts with the saved login", async () => {
    const c = (await t.api("GET", `/api/v1/nodes/${apId}/config`, undefined, "op")).json;
    const edited = structuredClone(c.config);
    edited.sys.admin_pass = "pending-pass-5";
    const first = await t.api("PUT", `/api/v1/nodes/${apId}/config`, { ...ACK, config: edited, baseRev: c.rev, apply: false }, "op");
    expect(first.status).toBe(200);
    // another change, applied, with the password left empty ("unchanged" on the board: the saved pending one)
    const again = structuredClone(edited);
    again.sys.admin_pass = "";
    again.halow.channel = 30;
    sim.boardLogins = {};
    const put = await t.api("PUT", `/api/v1/nodes/${apId}/config`, { ...ACK, config: again, baseRev: first.json.rev }, "op");
    expect(put.status).toBe(200);
    expect(put.json.message).toContain("new admin login");
    expect(sim.runningLogins[USB]).toEqual({ user: "admin", pass: "pending-pass-5" });
    const row = (await getNodeRow(t.ctx.db, apId))!;
    expect(nodeAuth(t.ctx.ring, row)).toEqual({ user: "admin", pass: "pending-pass-5" });
    expect(pendingNodeAuth(t.ctx.ring, row)).toBeUndefined();
    expect(sim.boardLogins[USB]).toEqual({ user: "admin", pass: "pending-pass-5" });
    expect((await t.api("GET", `/api/v1/nodes/${apId}/config`, undefined, "op")).json.fetchError).toBeUndefined();
  });

  it("keeps the new login of a unit reached by IP (no phone login to set)", async () => {
    const c = (await t.api("GET", `/api/v1/nodes/${staId}/config`, undefined, "op")).json;
    const edited = structuredClone(c.config);
    edited.sys.admin_pass = "remote-pass-3";
    const put = await t.api("PUT", `/api/v1/nodes/${staId}/config`, { ...ACK, config: edited, baseRev: c.rev }, "op");
    expect(put.status).toBe(200);
    expect(sim.runningLogins["remote"]).toEqual({ user: "admin", pass: "remote-pass-3" });
    expect(nodeAuth(t.ctx.ring, (await getNodeRow(t.ctx.db, staId))!)).toEqual({ user: "admin", pass: "remote-pass-3" });
    expect(Object.keys(sim.boardLogins)).not.toContain("remote");
    const after = await t.api("GET", `/api/v1/nodes/${staId}/config`, undefined, "op");
    expect(after.status).toBe(200);
    expect(after.json.fetchError).toBeUndefined();
  });
});

describe("series, settings and geo through the API", () => {
  it("charts a hotspot client given with dashes in its MAC", async () => {
    const r = await t.api("GET", `/api/v1/devices/${deviceId}/series?metric=client:3c-22-fb-10-7a-02&from=${Date.now() - 600_000}`, undefined, "view");
    expect(r.status).toBe(200);
    expect(r.json.points.length).toBeGreaterThan(0);
    expect(r.json.points[0]).toHaveProperty("rssi");
    expect((await t.api("GET", `/api/v1/devices/${deviceId}/series?metric=client:3c22fb107a02`, undefined, "view")).status).toBe(400);
  });

  it("reads a short range older than the raw samples from the 5-minute averages", async () => {
    const from = Date.now() - 45 * 86400_000;
    const r = await t.api("GET", `/api/v1/devices/${deviceId}/series?metric=clients&from=${from}&to=${from + 2 * 3600_000}&bucket=1m`, undefined, "view");
    expect(r.status).toBe(200);
    expect(r.json.points).toEqual([]);
  });

  it("refuses retention settings below the minimums", async () => {
    const s = (await t.api("GET", "/api/v1/settings")).json;
    for (const retention of [{ rawDays: 1, fiveMinDays: 180, hourDays: 1095 }, { rawDays: 2, fiveMinDays: 3, hourDays: 1095 },
      { rawDays: 2, fiveMinDays: 4, hourDays: 29 }]) {
      const r = await t.api("PUT", "/api/v1/settings", { ...s, retention });
      expect(r.status).toBe(400);
      expect(r.json.error.message).toMatch(/at least/);
    }
    expect((await t.api("PUT", "/api/v1/settings", { ...s, retention: { rawDays: 2, fiveMinDays: 4, hourDays: 30 } })).status).toBe(200);
    expect((await t.api("PUT", "/api/v1/settings", s)).status).toBe(200);
  });

  it("says whether an analysis was cut to the sample cap", async () => {
    const cov = await t.api("GET", "/api/v1/geo/coverage?cellM=50", undefined, "view");
    expect(cov.status).toBe(200);
    expect(cov.json.truncated).toBe(false);
    expect((await t.api("GET", "/api/v1/geo/best-ap?cellM=50", undefined, "view")).json.truncated).toBe(false);
    expect((await t.api("GET", "/api/v1/geo/recommendations", undefined, "view")).json.truncated).toBe(false);
  });
});

describe("stored configurations at startup", () => {
  it("encrypts secrets left in clear and gives older rows their revision ids, once", async () => {
    const node = (await t.ctx.db.query("INSERT INTO nodes (hostname) VALUES ('legacy-unit') RETURNING id")).rows[0].id as string;
    const dev = (await t.ctx.db.query("INSERT INTO devices (name) VALUES ('legacy phone') RETURNING id")).rows[0].id as string;
    const nodeCfg = { sys: { hostname: "legacy-unit", admin_pass: "" }, lora: { link: { key: "old-clear-key", beacon_s: 30 } } };
    const legacyRev = sha256hex(canonicalJson(nodeCfg));
    // as stored before lora.link.key was a secret and before revision ids
    await t.ctx.db.query("INSERT INTO node_configs (node_id, rev, config, source) VALUES ($1, $2, $3, 'node')", [node, legacyRev, JSON.stringify(nodeCfg)]);
    await t.ctx.db.query("UPDATE nodes SET config_rev = $2 WHERE id = $1", [node, legacyRev]);
    await t.ctx.db.query("INSERT INTO device_configs (device_id, rev, config, source) VALUES ($1, 'phone-rev-x', $2, 'device')",
      [dev, JSON.stringify({ groups: [{ id: "g9", password: "clear-wifi-pass" }, { id: "g8", password: "" }] })]);

    expect(await secureStoredConfigs(t.ctx.db, t.ctx.ring)).toEqual({ encrypted: 2, revIds: 2 });
    const n = (await t.ctx.db.query("SELECT config::text AS c, rev, rev_id FROM node_configs WHERE node_id = $1", [node])).rows[0];
    expect(n.c).not.toContain("old-clear-key");
    expect(n.rev).toBe(nodeRevision(t.ctx.ring, nodeCfg));
    expect(n.rev_id).toBe(n.rev);
    expect((await getNodeRow(t.ctx.db, node))!.config_rev).toBe(n.rev);
    const d = (await t.ctx.db.query("SELECT config::text AS c, rev, rev_id FROM device_configs WHERE device_id = $1", [dev])).rows[0];
    expect(d.c).not.toContain("clear-wifi-pass");
    expect(d.rev).toBe("phone-rev-x");
    expect(d.rev_id).toBe(deviceRevisionId(t.ctx.ring, "phone-rev-x"));
    // idempotent
    expect(await secureStoredConfigs(t.ctx.db, t.ctx.ring)).toEqual({ encrypted: 0, revIds: 0 });

    // no phone reaches that unit: its stored config, masked, with the reason
    const v = await t.api("GET", `/api/v1/nodes/${node}/config`, undefined, "view");
    expect(v.status).toBe(200);
    expect(v.json.rev).toBe(n.rev);
    expect(v.json.config.lora.link.key).toBe(SECRET_MASK);
    expect(v.json.fetchError).toMatch(/offline|no phone/);
    expect((await t.api("GET", `/api/v1/nodes/${node}/config?secrets=1`)).json.config.lora.link.key).toBe("old-clear-key");
  });

  it("does not ask a unit nothing has reported for minutes, nor one whose phone is gone", async () => {
    sim.close();
    await waitFor(async () => !t.ctx.agents.isOnline(deviceId), "phone offline");
    // the USB board was seen a moment ago, but its phone is gone
    const ap = await t.api("GET", `/api/v1/nodes/${apId}/config`, undefined, "view");
    expect(ap.status).toBe(200);
    expect(ap.json.fetchError).toMatch(/not connected/);
    await t.ctx.db.query("UPDATE nodes SET last_seen_at = now() - interval '1 hour' WHERE id = $1", [staId]);
    const sta = await t.api("GET", `/api/v1/nodes/${staId}/config`, undefined, "view");
    expect(sta.status).toBe(200);
    expect(sta.json.fetchError).toMatch(/^the unit is offline \(last seen /);
  });
});
