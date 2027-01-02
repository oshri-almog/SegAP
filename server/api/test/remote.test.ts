/*
 * Looking after a SegAP board from a distance (routes/remote.ts): its console, its crash dump, a firmware image from the
 * server, and keeping or leaving a firmware on trial. Admins only, only with the board's capabilities, audited without
 * secrets; a board, router or phone without them is refused with what to do.
 */
import { createHash, randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { inspectSegapImage, type DeviceSummary } from "@segap/shared";
import { SimAgent } from "../../tools/agent-sim/src/sim.js";
import { HttpError } from "../src/http.js";
import { auditedLine } from "../src/routes/remote.js";
import { startServer, waitFor, type TestServer } from "./harness.js";

type J = Record<string, any>;
const ELF = "ab".repeat(32);

/** The head of an ESP-IDF application image, and [size] bytes in all. */
function image(o: { version?: string; chip?: number; size?: number; project?: string; board?: string } = {}): Buffer {
  const b = randomBytes(o.size ?? 300_000);
  b.fill(0, 0, 288);
  b[0] = 0xe9;
  b.writeUInt16LE(o.chip ?? 0x12, 12);
  Buffer.from([0x32, 0x54, 0xcd, 0xab]).copy(b, 32);
  b.write(o.version ?? "0.2.1-2", 48, "latin1");
  b.write(o.project ?? "segap", 80, "latin1");
  Buffer.from(ELF, "hex").copy(b, 176);
  // as the board's own search for the text has it, then the text itself
  b.write("SEGAP-BOARD:%s", 1000, "latin1");
  if (o.board) b.write(`SEGAP-BOARD:${o.board}\0`, 200_000, "latin1");
  return b;
}

let t: TestServer;
let board: SimAgent;
let plain: SimAgent;
let id = "";
let plainId = "";
let ip = 0;
/** What the board was asked, and its crash dump. */
const asked: { op: string; args: J }[] = [];
let crash: Buffer | null = null;
let refuse: { code: string; message: string } | null = null;
/** What it answers to segapd.upgrade.status. */
let updating = false;
/** Only what crashed is known: no dump could be stored. */
let noted: J | null = null;

const call = (method: string, path: string, body?: unknown, who = "admin") =>
  t.api(method, `/api/v1/devices/${path}`, body, who, { "x-forwarded-for": `198.18.0.${++ip}` });
const upload = async (data: Buffer, query = "", who = "admin") => {
  const res = await fetch(`${t.base}/api/v1/devices/${id}/software/image${query}`, { method: "POST", body: new Uint8Array(data),
    headers: { "content-type": "application/octet-stream", "x-requested-with": "segap-ui", cookie: `segap_sid=${t.cookies[who]}`, "x-forwarded-for": `198.18.0.${++ip}` } });
  return { status: res.status, json: (await res.json()) as J };
};
const audits = async () => (await t.ctx.db.query("SELECT action, summary, details FROM audit_log WHERE target_id = $1 ORDER BY id", [id])).rows as J[];

function answers(op: string, args: J): any {
  if (op === "segapd.upgrade.status") return { ok: { running: updating, current: "0.2.1-1" } };
  if (!/^(diag\.console|diag\.coredump|segapd\.(install|confirm|back))$/.test(op)) return null;
  asked.push({ op, args });
  if (refuse) return { err: refuse };
  if (op === "diag.console") return { ok: { output: `> ${args["line"]}\nok\n`, truncated: false } };
  if (op === "diag.coredump") {
    if (args["erase"]) { crash = null; return { ok: {} }; }
    if (!crash) return { ok: { size: 0, ...noted } };
    const head = { size: crash.length, version: "0.2.1-1", elfSha: ELF, task: "sg_usb", pc: 0x4ff01234, reason: "Load access fault" };
    return { ok: args["length"] ? { ...head, data: crash.subarray(args["offset"], args["offset"] + args["length"]).toString("base64") } : head };
  }
  return { ok: op === "segapd.install" ? { version: args["version"] } : {} };
}

beforeAll(async () => {
  t = await startServer("remote");
  t.cookies["admin"] = (await t.api("POST", "/api/v1/setup", { token: "setup-token-123", username: "root", password: "long-password-1", displayName: "Root" }, null)).sid!;
  await t.api("POST", "/api/v1/users", { username: "op", displayName: "op", role: "operator", password: "long-password-op" });
  t.cookies["op"] = (await t.api("POST", "/api/v1/auth/login", { username: "op", password: "long-password-op" }, null)).sid!;
  const join = async (sim: SimAgent) => {
    await sim.enroll((await t.api("POST", "/api/v1/enrollments", {})).json.code);
    await sim.connect();
    return sim.opts.deviceId!;
  };
  board = new SimAgent({ server: t.base, name: "P4", platform: "openwrt", intervalS: 3600, fw: "1.10.0", blob: true });
  board.helloHook = (h) => ({ ...h, device: { ...(h["device"] as J), arch: "esp32p4", model: "DFRobot FireBeetle 2 ESP32-P4" },
    caps: [...(h["caps"] as string[]), "esp32", "segapd.upgrade", "diag.console", "diag.coredump", "segapd.install", "segapd.trial"] });
  board.opHook = answers;
  plain = new SimAgent({ server: t.base, name: "Router", platform: "openwrt", intervalS: 3600 });
  [id, plainId] = [await join(board), await join(plain)];
  await waitFor(async () => (await call("GET", id)).json.device?.online, "online");
});
afterAll(async () => {
  board?.close();
  plain?.close();
  await t?.close();
});

describe("remote access", () => {
  it("the summary says what a device can do", async () => {
    const d = async (x: string) => ((await call("GET", x)).json.device as DeviceSummary).remote;
    expect(await d(id)).toEqual(["console", "crash", "install", "trial"]);
    expect(await d(plainId)).toEqual([]);
  });

  it("is for admins, and for devices that announce it", async () => {
    for (const [m, p, b] of [["POST", "console", { line: "status" }], ["GET", "crash", undefined], ["DELETE", "crash", undefined], ["POST", "software/confirm", {}],
      ["POST", "software/back", {}]] as const) {
      expect([p, (await call(m, `${id}/${p}`, b, "op")).status]).toEqual([p, 403]);
      const r = await call(m, `${plainId}/${p}`, b);
      expect([p, r.status]).toEqual([p, 409]);
      expect(r.json.error.message).toMatch(/0\.2\.1/);
    }
    expect((await upload(image(), "", "op")).status).toBe(403);
    expect(asked).toEqual([]);
  });

  it("runs a console line; a line that isn't on the board's list is audited by its first word", async () => {
    const r = await call("POST", `${id}/console`, { line: " log 20 " });
    expect(r.json).toEqual({ output: "> log 20\nok\n", truncated: false });
    expect(asked.at(-1)).toEqual({ op: "diag.console", args: { line: "log 20", timeoutMs: 10_000 } });
    await call("POST", `${id}/console`, { line: 'wifi "Home" hunter2-x', dangerous: true });
    expect(asked.at(-1)!.args["dangerous"]).toBe(true);
    const a = (await audits()).filter((x) => x["action"] === "device.console");
    expect(a.map((x) => x["summary"])).toEqual(["P4: console: log 20", "P4: console: wifi …"]);
    expect(JSON.stringify(a)).not.toContain("hunter2");
    for (const [line, shown] of [
      ["enroll https://srv.example ABCD-EFGH", "enroll …"], ["enroll segap://enroll?u=https://x&c=ABCDEF", "enroll …"], ["hotspot on", "hotspot …"],
      ['rc32 0E5EA100DD60 config set {"halow":{"psk":"abc"}}', "rc32 …"], ["rc32 0E5EA100DD60 config export", "rc32 …"], ["rc32 0E5EA100DD60 mgmt pair x", "rc32 …"],
      ["Tr0ub4dor&3", "…"], ['log "level" usb none', "log …"], ["log 20 hunter2", "log …"],
      ["log 50 usb", "log 50 usb"], ["log  level usb debug", "log level usb debug"], ["crash hang-agent", "crash hang-agent"], ["rc32 0E5EA100DD60 halow base scan", "rc32 0E5EA100DD60 halow base scan"],
      ["rc32 0E5EA100DD60 mesh key=abc", "rc32 0E5EA100DD60 mesh key…"], ["safe off", "safe off"], ["restart", "restart"], ["radio echo 50 100", "radio echo 50 100"], ["update install server", "update install server"], ["things", "things"], ["things key abcd", "things …"],
    ]) expect(auditedLine(line!)).toBe(shown);
    expect((await call("POST", `${id}/console`, { line: "a\nb" })).status).toBe(400);
    refuse = { code: "forbidden", message: "Only at the board itself" };
    const no = await call("POST", `${id}/console`, { line: "reset" });
    refuse = null;
    expect([no.status, no.json.error.message]).toEqual([502, "Only at the board itself"]);
    expect((await audits()).at(-1)).toMatchObject({ summary: "P4: console: reset: failed (Only at the board itself)", details: { ok: false } });
  });

  it("one command at a time, with the time it needs; no answer is not a failure", async () => {
    await call("POST", `${id}/console`, { line: "rc32 0E5EA100DD60 ping 192.168.1.1", dangerous: true });
    expect(asked.at(-1)!.args["timeoutMs"]).toBe(30_000);
    const real = t.ctx.agents.request.bind(t.ctx.agents);
    let end = () => {};
    t.ctx.agents.request = ((d: string, op: any, args: any, ms: number) => (op === "diag.console"
      ? new Promise((_r, no) => { end = () => no(new HttpError(504, "device_timeout", "no answer in 15 s")); }) : real(d, op, args, ms))) as typeof real;
    try {
      const first = call("POST", `${id}/console`, { line: "restart", dangerous: true });
      const second = await waitFor(async () => {
        const r = await call("POST", `${id}/console`, { line: "status", timeoutMs: 1000 });
        return r.status === 409 ? r : null;
      }, "the refusal");
      expect(second.json.error.message).toBe("a command is still running on P4: wait for its answer");
      end();
      const r = await first;
      expect([r.status, r.json.error.code]).toEqual([504, "device_timeout"]);
      expect(r.json.error.message).toMatch(/may have run all the same/);
    } finally {
      t.ctx.agents.request = real;
    }
    expect((await audits()).at(-1)!["summary"]).toBe("P4: console: restart: no answer (no answer in 15 s)");
    expect((await call("POST", `${id}/console`, { line: "status" })).status).toBe(200);
  });

  it("shows a crash that left no dump", async () => {
    noted = { version: "0.2.1-1", task: "sg_usb", pc: "0x4ff01234", reason: "Load access fault" };
    expect((await call("GET", `${id}/crash`)).json).toMatchObject({ size: 0, task: "sg_usb", reason: "Load access fault", pc: "0x4ff01234" });
    expect((await call("GET", `${id}/crash?data=1`)).status).toBe(404);
    noted = null;
  });

  it("shows, downloads and erases a crash dump, in pieces", async () => {
    expect((await call("GET", `${id}/crash`)).json).toEqual({ size: 0, version: null, elfSha: null, task: null, pc: null, reason: null });
    expect((await call("GET", `${id}/crash?data=1`)).status).toBe(404);
    crash = randomBytes(450_000);
    expect((await call("GET", `${id}/crash`)).json).toMatchObject({ size: 450_000, task: "sg_usb", pc: "0x4ff01234", reason: "Load access fault" });
    const want = createHash("sha256").update(crash).digest("hex");
    const res = await fetch(`${t.base}/api/v1/devices/${id}/crash?data=1`, { headers: { cookie: `segap_sid=${t.cookies["admin"]}` } });
    expect(res.headers.get("content-disposition")).toBe(`attachment; filename="P4-0.2.1-1-${ELF.slice(0, 16)}.coredump"`);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(createHash("sha256").update(Buffer.from(await res.arrayBuffer())).digest("hex")).toBe(want);
    expect(asked.filter((x) => x.args["length"]).map((x) => [x.args["offset"], x.args["length"]])).toEqual([[0, 196_608], [196_608, 196_608], [393_216, 56_784]]);
    expect((await call("DELETE", `${id}/crash`)).status).toBe(200);
    expect(crash).toBeNull();
    expect((await audits()).map((x) => x["action"])).toEqual(expect.arrayContaining(["device.crash.download", "device.crash.erase"]));
  });

  it("hands an image over and has the board install it", async () => {
    const img = image();
    const r = await upload(img, "?filename=segap-0.2.1-2.bin&holdMin=30");
    const sha256 = createHash("sha256").update(img).digest("hex");
    expect(r).toEqual({ status: 200, json: { version: "0.2.1-2", sha256, elfSha: ELF, warnings: [expect.stringContaining("firebeetle2-p4")] } });
    const a = asked.at(-1)!;
    expect(a).toEqual({ op: "segapd.install", args: { blobId: expect.stringMatching(/^segap-/), size: img.length, sha256, version: "0.2.1-2", holdMin: 30 } });
    expect(board.blobs.get(a.args["blobId"])).toMatchObject({ complete: true, sha256 });
    expect((await audits()).at(-1)).toMatchObject({ action: "device.segapd.install", details: { version: "0.2.1-2", elfSha: ELF, holdMin: 30, ok: true } });
  });

  it("refuses what isn't an image for this board before anything is sent", async () => {
    const before = board.blobOps.length;
    for (const [img, why] of [[randomBytes(1000), /not a firmware image/], [image({ chip: 9 }), /another chip/], [image({ version: "v5.5" }), /version/]] as const) {
      const r = await upload(img);
      expect(r.status).toBe(400);
      expect(r.json["error"].message).toMatch(why);
    }
    expect((await upload(image(), "?holdMin=61")).status).toBe(400);
    expect(board.blobOps.length).toBe(before);
    const p4 = { arch: "esp32p4", model: "DFRobot FireBeetle 2 ESP32-P4" };
    expect(inspectSegapImage(image({ project: "my-app" }), { arch: "esp32p4", model: "My board" })).toMatchObject({ version: "0.2.1-2", project: "my-app", problems: [], warnings: [] });
    // another board's image: by what it says itself, else by its name
    const mine = "segap_0.2.1-2_firebeetle2-p4-rev1.bin", other = "segap_0.2.1-2_waveshare-p4-nano-rev1.bin";
    expect(inspectSegapImage(image({ board: "firebeetle2-p4-rev1" }), p4, other)).toMatchObject({ board: "firebeetle2-p4", problems: [], warnings: [] });
    expect(inspectSegapImage(image({ board: "waveshare-p4-nano-rev1" }), p4, mine).problems).toEqual([expect.stringMatching(/^the image says it is for Waveshare ESP32-P4-NANO, and this one is a DFRobot/)]);
    expect(inspectSegapImage(image(), p4, mine)).toMatchObject({ board: "firebeetle2-p4", problems: [], warnings: [] });
    expect(inspectSegapImage(image(), p4, other.replace(".bin", " (1).bin")).problems).toEqual([expect.stringMatching(/^the file's name says/)]);
    const no = await upload(image(), `?filename=${other}`);
    expect([no.status, no.json["error"].message]).toEqual([400, expect.stringContaining("choose the image for firebeetle2-p4")]);
    // an update or a trial under way
    updating = true;
    const busy = await upload(image());
    updating = false;
    expect([busy.status, busy.json["error"].message]).toEqual([409, expect.stringContaining("still on trial")]);
    expect(board.blobOps.length).toBe(before);
  });

  it("drops the image when the board refuses it", async () => {
    refuse = { code: "invalid", message: "This firmware is for another revision of the chip" };
    const r = await upload(image());
    refuse = null;
    expect([r.status, r.json["error"].message]).toEqual([400, "This firmware is for another revision of the chip"]);
    await waitFor(() => board.blobOps.at(-1)?.op === "drop", "the drop");
  });

  it("says when the board didn't answer whether it installs the image", async () => {
    const real = t.ctx.agents.request.bind(t.ctx.agents);
    t.ctx.agents.request = ((d: string, op: any, args: any, ms: number) => (op === "segapd.install"
      ? Promise.reject(new HttpError(423, "offline", "the phone disconnected")) : real(d, op, args, ms))) as typeof real;
    const r = await upload(image()).finally(() => { t.ctx.agents.request = real; });
    expect([r.status, r.json["error"].message]).toEqual([423, expect.stringContaining("may be restarting with it")]);
    expect((await audits()).at(-1)!["summary"]).toMatch(/: no answer \(P4 got the image/);
  });

  it("keeps a firmware on trial, or goes back", async () => {
    expect((await call("POST", `${id}/software/confirm`, {})).status).toBe(200);
    expect((await call("POST", `${id}/software/back`, {})).status).toBe(200);
    expect(asked.slice(-2).map((x) => x.op)).toEqual(["segapd.confirm", "segapd.back"]);
  });
});
