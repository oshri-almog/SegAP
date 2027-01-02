/*
 * Firmware for ESP32 devices end to end on the simulated 0.4 device: files stored by upload and from a (made-up) release on
 * GitHub, what each device is offered and when it hears of a change, the hand-over when it asks, the fleet's default for automatic
 * updates, a device's own updates and its sensors, who may do what, and a 0.3 device that none of it reaches.
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { SegapImagesAnswer } from "@segap/shared";
import { Esp32Sim, P4_CAPS_04 } from "../../tools/agent-sim/src/esp32.js";
import { radioFile, segapImage, sha } from "./fixtures/segap.js";
import { startServer, waitFor, type TestServer } from "./harness.js";

type J = Record<string, any>;
let t: TestServer;
let sim: Esp32Sim;
let old: Esp32Sim;
let id = "";
let oldId = "";
let github: Server;
const files = new Map<string, Buffer>();
let ip = 0;

const api = (method: string, path: string, body?: unknown, who = "admin") => t.api(method, `/api/v1${path}`, body, who, { "x-forwarded-for": `198.18.1.${(++ip % 250) + 1}` });
const store = async (data: Buffer, query: string, who = "admin") => {
  const res = await fetch(`${t.base}/api/v1/segap-images?${query}`, { method: "POST", body: new Uint8Array(data),
    headers: { "content-type": "application/octet-stream", "x-requested-with": "segap-ui", cookie: `segap_sid=${t.cookies[who]}`, "x-forwarded-for": `198.18.1.${(++ip % 250) + 1}` } });
  return { status: res.status, json: (await res.json()) as J };
};
const stored = async () => (await api("GET", "/segap-images")).json as SegapImagesAnswer;
const audits = async (action: string) => (await t.ctx.db.query("SELECT summary, details, user_id FROM audit_log WHERE action = $1 ORDER BY id", [action])).rows as J[];
const offered = (what: "device" | "radio", v: unknown) => waitFor(() => (what === "device" ? sim.offer?.device?.version === v : sim.offer?.radio?.build === v) && sim.offer, `the offer ${String(v)}`);
const asked = (s: Esp32Sim, op: string) => s.received.filter((m) => m["t"] === "req" && m["op"] === op).map((m) => m["args"] as J);
const esp32Of = async (x: string) => (await api("GET", `/devices/${x}/config`)).json.config.esp32 as J;

beforeAll(async () => {
  github = createServer((req, res) => {
    const name = decodeURIComponent((req.url ?? "").split("?")[0]!.split("/").pop()!);
    const base = `http://127.0.0.1:${(github.address() as AddressInfo).port}`;
    if (name === "releases") {
      const assets = [...files.keys()].map((n) => ({ name: n, browser_download_url: `${base}/dl/${n}` }));
      res.end(JSON.stringify([
        { tag_name: "v1.6", assets: [] }, { tag_name: "esp32-v0.9.0-1", draft: true, assets: [] },
        { tag_name: "esp32-v0.5.0-1", name: "SegAP for ESP32 0.5", prerelease: true, published_at: "2027-01-10T10:00:00Z", html_url: "https://github.com/x/y/releases/tag/esp32-v0.5.0-1", assets },
      ]));
    } else if (files.has(name)) res.end(files.get(name));
    else res.writeHead(404).end();
  });
  await new Promise<void>((r) => github.listen(0, "127.0.0.1", r));
  t = await startServer("updates");
  t.ctx.cfg.segapReleasesUrl = `http://127.0.0.1:${(github.address() as AddressInfo).port}/releases`;
  t.cookies["admin"] = (await t.api("POST", "/api/v1/setup", { token: "setup-token-123", username: "root", password: "long-password-1", displayName: "Root" }, null)).sid!;
  for (const [name, role] of [["op", "operator"], ["view", "viewer"]] as const) {
    await api("POST", "/users", { username: name, displayName: name, role, password: `long-password-${name}` });
    t.cookies[name] = (await t.api("POST", "/api/v1/auth/login", { username: name, password: `long-password-${name}` }, null)).sid!;
  }
  // the fleet's default, before the devices enroll
  const r = await api("PUT", "/segap-updates", { offer: "newest", version: null, timezone: "Asia/Kolkata", defaults: { auto: "server", hour: 3, test: false } });
  expect(r.status).toBe(200);
  const join = async (s: Esp32Sim, name: string) => {
    await s.enroll((await api("POST", "/enrollments", { name })).json.code);
    await s.connect();
    return s.opts.deviceId!;
  };
  sim = new Esp32Sim({ server: t.base, intervalS: 3600, name: "New P4", scaleMs: 50, rebootMs: 100, blob: true });
  sim.caps = [...P4_CAPS_04];
  sim.version = "0.4.0-1";
  old = new Esp32Sim({ server: t.base, intervalS: 3600, name: "Old P4", scaleMs: 50, rebootMs: 100, blob: true });
  id = await join(sim, "New P4");
  oldId = await join(old, "Old P4");
  await waitFor(async () => (await api("GET", `/devices/${oldId}/config`)).status === 200, "the configurations");
});
afterAll(async () => {
  sim?.close();
  old?.close();
  await t?.close();
  github?.close();
});

describe("the files", () => {
  it("are offered to the devices they fit, as soon as they are stored", async () => {
    await waitFor(() => sim.offer, "the first answer");
    expect(sim.offer).toEqual({ device: null, radio: null, reason: "This server has no firmware of SegAP for firebeetle2-p4-rev1", utcOffsetMin: 330 });
    expect((await store(segapImage({ version: "0.4.1-1" }), "filename=mine.bin&notes=Fixes&test=0")).status).toBe(200);
    const img = (await stored()).images[0]!;
    expect(img).toMatchObject({ kind: "device", version: "0.4.1-1", board: "firebeetle2-p4-rev1", project: "segap", test: false, notes: "Fixes", source: "upload", user: { username: "root" } });
    expect((await offered("device", "0.4.1-1"))!.device).toEqual({ version: "0.4.1-1", sha256: img.sha256, size: img.size, test: false, notes: "Fixes" });
    const before = asked(sim, "updates.offer").length;
    // another board's, revision's and radio's change nothing here
    for (const [b, name] of [[segapImage({ version: "0.9.0-1", board: "osptek-p4c5-rev1" }), "a"], [segapImage({ version: "0.9.0-1", board: "firebeetle2-p4-rev3" }), "b"], [radioFile({ chip: 23, build: 5 }), "c"]] as const) {
      expect((await store(b, `filename=${name}.bin`)).status).toBe(200);
    }
    expect((await store(radioFile({ build: 2 }), "filename=radio.bin&test=1")).json["image"]).toMatchObject({ kind: "radio", chip: "esp32c6", build: 2, test: false });
    await offered("radio", 2);
    expect(asked(sim, "updates.offer").length).toBe(before + 1);
    expect(sim.offer!.device!.version).toBe("0.4.1-1");
    expect((await stored()).boards).toEqual(["firebeetle2-p4-rev1"]);
  });

  it("are refused when they are damaged, stored already, or not for these devices", async () => {
    const same = radioFile({ build: 3 });
    const bad = Buffer.from(same);
    bad[5000] = bad[5000]! ^ 1;
    expect((await store(bad, "filename=r.bin")).json["error"].message).toMatch(/SHA-256 is wrong/);
    expect((await store(segapImage({ board: null }), "filename=segap.bin")).json["error"].message).toMatch(/nothing says which board/);
    const twice = segapImage({ version: "0.2.1-1", board: "olimex-p4-pc-rev1" });
    expect((await store(twice, "filename=x.bin")).status).toBe(200);
    expect((await store(twice, "filename=y.bin")).status).toBe(409);
    expect((await store(segapImage(), "")).status).toBe(400);
    for (const who of ["op", "view"]) expect((await store(same, "filename=r.bin", who)).status).toBe(403);
    expect((await audits("segap.image.upload")).at(-1)!["summary"]).toMatch(/^storing y\.bin failed: this file is stored already/);
  });

  it("come from a release on GitHub, each checked", async () => {
    const add = (name: string, b: Buffer) => files.set(name, b);
    add("segap_0.5.0-1_firebeetle2-p4-rev1.bin", segapImage({ version: "0.5.0-1" }));
    add("segap_0.5.0-1_osptek-p4c5-rev1.bin", segapImage({ version: "0.5.0-1", board: "osptek-p4c5-rev1" }));
    add("segap-radio_4_esp32c6.bin", radioFile({ build: 4 }));
    add("segap-radio_5_esp32c5.bin", radioFile({ chip: 23, build: 6 }));
    const sums = () => Buffer.from([...files].filter(([n]) => n !== "SHA256SUMS").map(([n, b]) => `${sha(b)}  ${n}\n`).join(""));
    add("SHA256SUMS", sums());
    expect((await api("GET", "/segap-images/releases", undefined, "op")).status).toBe(403);
    const list = await api("GET", "/segap-images/releases");
    expect(list.json.releases).toEqual([{ version: "0.5.0-1", name: "SegAP for ESP32 0.5", test: true, published: "2027-01-10T10:00:00Z", url: "https://github.com/x/y/releases/tag/esp32-v0.5.0-1",
      boards: ["firebeetle2-p4-rev1", "osptek-p4c5-rev1"], radios: ["esp32c5", "esp32c6"] }]);
    const r = await api("POST", "/segap-images/import", { version: "0.5.0-1", boards: ["firebeetle2-p4-rev1", "olimex-p4-pc-rev1"] });
    expect(r.json.images.map((i: J) => [i.filename, i.test, i.source])).toEqual([["segap_0.5.0-1_firebeetle2-p4-rev1.bin", true, "github"], ["segap-radio_4_esp32c6.bin", false, "github"]]);
    expect(r.json.skipped).toEqual([{ file: "segap_0.5.0-1_olimex-p4-pc-rev1.bin", reason: "the release has no such file" }, { file: "segap-radio_5_esp32c5.bin", reason: "it isn't what its name says" }]);
    // a test version: this device doesn't take one by itself, and has a newer release on offer
    await offered("radio", 4);
    expect(sim.offer!.device!.version).toBe("0.4.1-1");
    const again = await api("POST", "/segap-images/import", { version: "0.5.0-1", boards: ["firebeetle2-p4-rev1"] });
    expect(again.json.skipped[0].reason).toBe("stored already");
    files.set("segap_0.5.0-1_osptek-p4c5-rev1.bin", segapImage({ version: "0.5.0-1", board: "osptek-p4c5-rev1" }));
    const wrong = await api("POST", "/segap-images/import", { version: "0.5.0-1", boards: ["osptek-p4c5-rev1"] });
    expect([wrong.status, wrong.json.error.message]).toEqual([502, expect.stringContaining("SHA-256 is not the one")]);
    expect((await api("POST", "/segap-images/import", { version: "0.6.0-1", boards: [] })).status).toBe(502);
  });

  it("which one is offered follows the settings, the device's wish and the files", async () => {
    sim.changeHere((c) => { (c["esp32"] as J)["update"] = { auto: "server", hour: 3, test: true }; });
    sim.look();
    await offered("device", "0.5.0-1");
    const set = (over: J) => api("PUT", "/segap-updates", { offer: "newest", version: null, timezone: "Asia/Kolkata", defaults: { auto: "server", hour: 3, test: false }, ...over });
    expect((await set({ offer: "release" })).status).toBe(200);
    await offered("device", "0.4.1-1");
    const test = (await stored()).images.find((i) => i.version === "0.5.0-1")!;
    expect((await api("PATCH", `/segap-images/${test.id}`, { test: false })).json.image.test).toBe(false);
    await offered("device", "0.5.0-1");
    await set({ offer: "fixed", version: "0.4.0-9" });
    await waitFor(() => /offers SegAP 0\.4\.0-9/.test(sim.offer?.reason ?? ""), "the reason");
    expect((await set({ offer: "fixed" })).status).toBe(400);
    await set({});
    await offered("device", "0.5.0-1");
    expect((await api("DELETE", `/segap-images/${test.id}`)).status).toBe(200);
    await offered("device", "0.4.1-1");
    for (const [m, p, b] of [["PUT", "/segap-updates", {}], ["POST", "/segap-updates/default", undefined], ["DELETE", `/segap-images/${test.id}`, undefined], ["PATCH", `/segap-images/${test.id}`, {}]] as const) {
      expect([p, (await api(m, p, b, "op")).status]).toEqual([p, 403]);
    }
    expect((await api("GET", "/segap-images", undefined, "view")).status).toBe(200);
  });
});

describe("the hand-over", () => {
  it("gives the device what it asks for, and only what it was offered", async () => {
    sim.want("device", true);
    await waitFor(() => sim.installed.at(-1) === "0.4.1-1", "the firmware");
    sim.want("radio", false);
    await waitFor(() => sim.installed.at(-1) === "build 4", "the radio's firmware");
    const a = await waitFor(async () => { const x = await audits("device.update.server"); return x.length === 2 && x; }, "the audit entries");
    expect(a.map((x) => x["summary"])).toEqual(["New P4: SegAP 0.4.0-1 → 0.4.1-1 from this server, by itself", "New P4: firmware 2.13.1 build 4 for its radio from this server"]);
    expect(a[0]!["details"]).toMatchObject({ what: "device", automatic: true, ok: true });
    // a file of another board, by its hash
    const other = (await stored()).images.find((i) => i.board === "osptek-p4c5-rev1")!;
    sim.wanted = { what: "device", sha256: other.sha256 };
    sim.event("updates.wanted", { ...sim.wanted, automatic: false });
    await waitFor(() => /doesn't offer that file/.test(sim.installed.at(-1)!), "the refusal");
    expect((await audits("device.update.server")).length).toBe(2);
  });

  it("starts anew on the next connection when one is lost in between", async () => {
    sim.installed = [];
    sim.blobs.clear();
    sim.offer = null;
    sim.dropConnection();
    await sim.connect(); // what it held is forgotten on both sides
    await offered("device", "0.4.1-1");
    const put = sim.blobPut.bind(sim);
    sim.blobPut = (args) => {
      sim.blobPut = put;
      const r = put(args);
      // the first piece arrived, its answer doesn't; the device is back at once and asks again
      sim.dropConnection();
      sim.offer = null;
      setTimeout(() => void sim.connect().then(async () => { await offered("device", "0.4.1-1"); sim.want("device", true); }), 200);
      return r;
    };
    sim.want("device", true);
    await waitFor(() => sim.installed.length, "the firmware");
    expect(sim.installed).toEqual(["0.4.1-1"]);
    const a = await waitFor(async () => { const x = await audits("device.update.server"); return x.length === 4 && x.slice(2); }, "both audit entries");
    expect(a.map((x) => x["details"]["ok"])).toEqual([false, true]);
  });

  it("says so when the device refuses it", async () => {
    sim.want("device", false);
    sim.wanted = null;
    const a = await waitFor(async () => (await audits("device.update.server"))[4], "the audit entry");
    expect([a["summary"], a["details"]["ok"]]).toEqual(["New P4: SegAP 0.4.0-1 → 0.4.1-1 from this server: failed (This device hasn't asked for that firmware)", false]);
  });
});

describe("one device's updates", () => {
  it("are shown, looked for and installed by who may; the switch is the device's own", async () => {
    const u = (await api("GET", `/devices/${id}/updates`, undefined, "op")).json;
    expect(u).toMatchObject({ running: { version: "0.4.0-1" }, radio: { chip: "esp32c6", wanted: 1 }, server: { allowed: false, device: { version: "0.4.1-1", newer: true }, radio: { build: 4 } } });
    expect((await api("GET", `/devices/${id}/updates`, undefined, "view")).status).toBe(403);
    expect((await api("POST", `/devices/${id}/updates/check`, { source: "server" }, "op")).status).toBe(200);
    expect((await api("POST", `/devices/${id}/updates/check`, { source: "ftp" }, "op")).status).toBe(400);
    const install = { source: "server", what: "device" };
    expect((await api("POST", `/devices/${id}/updates/install`, install, "op")).status).toBe(403);
    const no = await api("POST", `/devices/${id}/updates/install`, install);
    expect([no.status, no.json.error.message]).toEqual([409, "Firmware from the management server is not allowed on this device's own page"]);
    sim.serverAllowed = true;
    const n = sim.installed.length;
    expect((await api("POST", `/devices/${id}/updates/install`, install)).status).toBe(200);
    await waitFor(() => sim.installed.length > n, "the firmware");
    expect((await api("POST", `/devices/${id}/updates/install`, { source: "github", what: "device", version: "0.4.1-1" })).status).toBe(200);
    expect(asked(sim, "updates.install").at(-1)).toEqual({ source: "github", what: "device", version: "0.4.1-1" });
    expect((await audits("device.update.install")).map((x) => x["summary"])).toEqual([
      "New P4: SegAP 0.4.0-1 → the newest from this server: refused (Firmware from the management server is not allowed on this device's own page)",
      "New P4: SegAP 0.4.0-1 → the newest from this server", "New P4: SegAP 0.4.0-1 → 0.4.1-1 from GitHub"]);
  });

  it("its sensors: list, pair, add, change, switch, forget", async () => {
    const list = (await api("GET", `/devices/${id}/things`, undefined, "op")).json;
    expect(list.devices.map((x: J) => [x.id, x.name, x.listed])).toEqual([["n:0e5ea1000051", "Garden", true], ["n:0e5ea1000052", null, false]]);
    const post = (what: string, body: J, who = "op") => api("POST", `/devices/${id}/things/${what}`, body, who);
    expect((await post("pair", { via: "espnow", seconds: 60 })).status).toBe(200);
    expect((await post("pair", { via: "espnow", seconds: 121 })).status).toBe(400);
    expect((await post("add", { id: "n:0e5ea1000052", name: "Gate", format: "raw", fields: "temp:f32" })).status).toBe(200);
    expect((await post("set", { id: "n:0e5ea1000052", everyMin: 5 })).status).toBe(200);
    expect(sim.things[1]).toMatchObject({ name: "Gate", listed: true, everyMin: 5 });
    expect((await post("set", { id: "n:0e5ea1000052", send: true }, "admin")).status).toBe(403);
    expect((await post("send", { id: "n:0e5ea1000051", name: "valve", value: true })).status).toBe(200);
    expect(sim.things[0]!.values![1]!.value).toBe(true);
    const no = await post("send", { id: "n:0e5ea1000052", name: "valve", value: true });
    expect([no.status, no.json.error.message]).toEqual([409, "Switching this device is allowed only on this device's own page"]);
    expect((await post("key", { id: "n:0e5ea1000052", key: "00" }, "admin")).status).toBe(404);
    expect((await post("forget", { id: "n:0e5ea1000052" })).status).toBe(403);
    expect((await post("forget", { id: "n:0e5ea1000052" }, "admin")).status).toBe(200);
    expect(sim.things).toHaveLength(1);
    expect((await post("pair", { via: "espnow", seconds: 60 }, "view")).status).toBe(403);
  });

  it("are in its reports, for everybody who sees the device", async () => {
    sim.sendTel();
    const d = await waitFor(async () => {
      const x = (await api("GET", `/devices/${id}`, undefined, "view")).json as J;
      return x["telemetry"].router.update.serverAllowed && x;
    }, "the report");
    expect(d["device"].board).toMatchObject({ updates: true, things: true, espnow: true });
    expect(d["telemetry"].router.update).toMatchObject({ board: "firebeetle2-p4-rev1", serverAllowed: true });
    expect(d["telemetry"].router.things.devices[0]).toMatchObject({ id: "n:0e5ea1000051" });
  });
});

describe("the fleet's default for automatic updates", () => {
  it("was written into the configuration when the device enrolled, and is its own since", async () => {
    await waitFor(async () => (await audits("device.update.default")).length === 1, "the default");
    const first = asked(sim, "config.put")[0]!["config"].esp32.update;
    expect(first).toEqual({ auto: "server", hour: 3, test: false });
    // what somebody set there later stays
    expect((await esp32Of(id))["update"]).toEqual({ auto: "server", hour: 3, test: true });
  });

  it("a 0.3 device hears nothing of all this; it gets the default once it runs 0.4", async () => {
    expect(old.received.filter((m) => /^(updates|things)\./.test(String(m["op"])))).toEqual([]);
    expect((await esp32Of(oldId))["update"]).toBeUndefined();
    expect((await stored()).waiting).toEqual(["Old P4"]);
    for (const p of ["updates", "things"]) expect([p, (await api("GET", `/devices/${oldId}/${p}`)).status]).toEqual([p, 409]);
    expect((await api("GET", `/devices/${oldId}/updates`)).json.error.message).toBe("Old P4 needs SegAP 0.4 or newer for this");
    old.dropConnection();
    await waitFor(() => !t.ctx.agents.isOnline(oldId), "offline");
    old.caps = [...P4_CAPS_04];
    old.version = "0.4.0-1";
    await old.connect();
    await waitFor(async () => (await esp32Of(oldId))["update"]?.auto === "server", "the default");
    await waitFor(async () => (await stored()).waiting.length === 0, "nobody waiting");
    // its passwords came through it unharmed
    expect(old.secrets.get("wifi:Office")).toBe("office-pass-1");
    expect((old.config["groups"] as J[])[0]!["password"]).toBe("home-pass-1");
  });

  it("the button writes it where nothing is set, and over nobody's choice", async () => {
    old.changeHere((c) => { delete (c["esp32"] as J)["update"]; });
    await waitFor(async () => (await esp32Of(oldId))["update"] === undefined, "the change");
    const r = await api("POST", "/segap-updates/default");
    expect(r.json).toEqual({ written: ["Old P4"], waiting: [], failed: [] });
    expect((await esp32Of(id))["update"].test).toBe(true);
    await api("PUT", "/segap-updates", { offer: "newest", version: null, timezone: "UTC", defaults: null });
    expect((await api("POST", "/segap-updates/default")).status).toBe(400);
  });
});
