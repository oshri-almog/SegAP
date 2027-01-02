// Feeds what the board's C code prints (test_agent print, run in WSL) to the server's own zod schemas, then lets one session run
// against the `ws` library the server uses. On Windows, after build.sh:  node test/agent/schemas.mjs [folder with node_modules]
// A third argument names another protocol.ts, e.g. an older or newer server's: what came with 0.3 is then checked as far as that one knows it.
// It reads server/shared/src/protocol.ts of this tree; zod, ws and esbuild come from an existing node_modules, nothing is installed.
import { spawn, execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const modules = path.resolve(process.argv[2] ?? path.join(here, "../../../../mh-pi/server/node_modules"));
const require = createRequire(path.join(modules, "x.js"));
const protocol = path.resolve(process.argv[3] ?? path.join(here, "../../../server/shared/src/protocol.ts")), shared = path.dirname(protocol);
const parts = [protocol, path.join(shared, "updates.ts")].filter((f) => existsSync(f));      // updates.ts: since 0.4
const built = await require("esbuild").build({ stdin: { contents: parts.map((f) => `export * from ${JSON.stringify(f)};`).join("\n"), resolveDir: shared }, bundle: true, write: false,
  format: "esm", platform: "node", nodePaths: [modules], logLevel: "error" });
const P = await import("data:text/javascript;base64," + Buffer.from(built.outputFiles[0].text).toString("base64"));

let failed = 0;
const check = (name, ok, more) => { if (!ok) { failed++; console.log("FAILED", name, more ?? ""); } };
const parse = (name, schema, value) => {
  const r = schema.safeParse(value);
  check(name, r.success, r.success ? "" : JSON.stringify(r.error.issues.slice(0, 5)) + " " + JSON.stringify(value).slice(0, 400));
  return r.success ? r.data : undefined;
};
const ok = (schema) => (m, kind) => { check(kind, m.ok === true && !m.error, JSON.stringify(m)); parse(kind + " data", schema, m.data); };
const z = P.evtSchema.shape.data;       // any object
// Against a schema, and nothing in it that the schema silently drops
const whole = (schema) => (m, kind) => { check(kind, m.ok === true && !m.error, JSON.stringify(m)); kept(kind, m.data, parse(kind + " data", schema, m.data)); };
const event = (name, schema) => (m, kind) => { check(kind, m.kind === name, m.kind); kept(kind, m.data, parse(kind + " data", schema, m.data)); };
const since03 = (name) => P[name] ? whole(P[name]) : ok(z);
const results = {
  "res.config.get": ok(P.configGetResultSchema), "res.config.put": ok(P.configPutResultSchema), "res.change": ok(P.configChangeResultSchema),
  "res.hotspot": ok(P.hotspotResultSchema), "res.status": ok(P.statusSnapshotSchema), "res.watch": ok(P.watchResultSchema), "res.logs": ok(P.logsResultSchema),
  "res.ping": ok(P.pingResultSchema), "res.http": (m, k) => { ok(P.nodeHttpResultSchema)(m, k); check(k, typeof (m.data.body ?? m.data.bodyB64) === "string"); }, "res": ok(z),
  "res.error": (m, k) => { check(k, m.ok === false); parse(k + " code", P.errorCodeSchema, m.error?.code); check(k, m.error?.message); },
  "res.invalid": (m, k) => check(k, m.error?.code === "invalid" && Array.isArray(m.error.details) && m.error.details.every((d) => typeof d === "string")),
  "res.arm": whole(P.confirmArmResultSchema), "res.cancel": whole(P.confirmCancelResultSchema), "res.blob.put": whole(P.blobPutResultSchema),
  "res.blob.drop": whole(P.blobDropResultSchema),
  // a server before 0.2.1 has no schemas for these
  "res.console": P.consoleResultSchema ? whole(P.consoleResultSchema) : ok(z), "res.coredump": P.coredumpResultSchema ? whole(P.coredumpResultSchema) : ok(z),
  "res.look": since03("portLookResultSchema"), "res.survey": since03("surveyResultSchema"), "res.gps": since03("gpsStateSchema"),
  "res.files": since03("storageListResultSchema"), "res.file": since03("storageReadResultSchema"), "evt.login": event("rc32.login.wanted", P.rc32LoginWantedSchema ?? z),
  // the board's own answer to the pairing goes through unchanged, so it may hold more than the server reads
  "res.pair": (m, k) => { const { pair, ...rest } = m.data; const got = parse(k + " data", P.usbPairResultSchema, m.data); kept(k, rest, got); check(k, m.ok && (pair === null ? got.pair === null : got.pair.kid.length === 16)); },
  "res.received": (m, k) => check(k, m.ok === false && m.error.code === "invalid" && m.error.details.received === 9),
  "res.tunnel": (m, k) => check(k, m.ok === false && m.error.code === "unavailable" && P.TUNNEL_ERRORS.includes(m.error.details.tunnel)),
  // updates and sensors: 0.4
  "res.things": P.thingsSchema ? whole(P.thingsSchema) : ok(z), "res.updates": P.updatesStateSchema ? whole(P.updatesStateSchema) : ok(z),
  "evt.look": event("updates.look", P.updatesLookSchema ?? z), "evt.wanted": event("updates.wanted", P.updatesWantedSchema ?? z),
  "evt.confirm": event("node.confirm.delivered", P.confirmDeliveredSchema), "evt.switched": event("rc32.config.changed", P.rc32ConfigChangedSchema),
  "tel.batch": (m, k) => check(k, m.items.length === 3 && m.items.every((x, i) => x.t === "tel" && x.seq === 30 + i)),
  "evt": (m, k) => check(k, m.kind !== "config.changed" || (typeof m.data.rev === "string" && m.data.config && typeof m.data.config === "object")),
};
// What a server before 0.3 doesn't know, and drops
const LATER = ["safeMode", "crash", "segments", "ports", "gps", "id", "chip", "fw", "bands", "nets", "totalMB", "on", "where", "owns", "login", "pending", "failed",
  "factoryLogin", "link", "label", "current", "pinned", "rttMs", "sinceS", "routes", "from", "speedKmh", "courseDeg", "hdop", "sats"];
const LATER_IN = /\.uplinks\.\d+\.state$|\.storage\.(state|error)$/;
// The same for 0.4
const LATER_04 = P.routerTelemetrySchema.shape.update ? [] : ["update", "things"];
// What a schema silently drops or replaces must not be there.
function kept(name, sent, got) {
  if (sent === null || typeof sent !== "object") return check(name, Object.is(sent, got), `${JSON.stringify(sent)} became ${JSON.stringify(got)}`);
  const later = P.segmentSchema ? [] : LATER;
  for (const [k, v] of Object.entries(sent)) if (!["enabled", "project", ...LATER_04, ...later].includes(k) && !(later.length && LATER_IN.test(`${name}.${k}`))) kept(`${name}.${k}`, v, got?.[k]);
}

const wsl = (...args) => ["wsl.exe", ["-e", process.env.TEST_AGENT ?? "/tmp/test_agent", ...args]];
const out = execFileSync(...wsl("print"), { encoding: "utf8", maxBuffer: 1 << 26, env: { ...process.env, MSYS_NO_PATHCONV: "1" } });
const counts = {};
for (const line of out.split("\n").filter(Boolean)) {
  const tab = line.indexOf("\t"), kind = line.slice(0, tab), m = JSON.parse(line.slice(tab + 1));
  counts[kind] = (counts[kind] ?? 0) + 1;
  if (kind === "enroll") { kept(kind, m, parse(kind, P.enrollRequestSchema, m)); continue; }
  const got = parse(kind, P.agentMessageSchema, m);
  if (kind.startsWith("hello") || kind.startsWith("tel") || kind === "evt") kept(kind, m, got);
  if (kind === "tel.rich") {
    check(kind, m.phone.clients.length === 2 && m.rc32.length === 2 && m.uplinks.length === 3 && m.ts[0].nodeId && m.router.warnings.length === 16 && m.project.temperature === 21.5 &&
      m.rc32[0].status.sys.hostname === "rc32" && m.phone.location.source === "fixed" && m.phone.engine.ssid === "Caf?" && m.seq === 3000000000, line);
  }
  if (kind === "tel.v03" && P.segmentSchema) check(kind, got?.router.segments.length === 3 && got.router.ports.length === 3 && got.uplinks[0].name === "usb.u1" && got.phone.location.source === "board" &&
    got.router.radios.length === 2 && got.rc32[0].login === "asked" && got.ts[0].routes.length === 2, line.slice(0, 600));
  results[kind]?.(m, kind);
}
console.log("messages checked:", JSON.stringify(counts));
for (const kind of [...Object.keys(results), "enroll", "hello", "tel", "tel.bare", "tel.rich", "tel.v03", "tel.v04"]) check("no message of kind " + kind, counts[kind]);

// ---- one session with the real library, permessage-deflate offered as the server does
const { WebSocketServer } = require("ws");
const wss = new WebSocketServer({ noServer: true, perMessageDeflate: { threshold: 1024 } });
const web = http.createServer();
const seen = [];
const image = randomBytes(500000);
const session = new Promise((resolve, reject) => {
  const late = setTimeout(() => reject(new Error("the session took too long")), 60000);
  web.on("upgrade", (req, socket, head) => {
    check("upgrade headers", req.headers.host === "mgmt.tail1234.ts.net" && req.headers.authorization === "Bearer test-token" && !req.headers.origin && req.url === "/agent/v1/ws");
    wss.handleUpgrade(req, socket, head, (ws) => {
      const ask = (id, op, args) => ws.send(JSON.stringify({ t: "req", id, op, args, timeoutMs: 15000 }));
      let pong = false;
      ws.on("pong", (d) => { pong = d.toString() === "are you there"; });
      ws.on("error", reject);
      ws.on("close", (code) => { clearTimeout(late); check("close echoed", code === 4001, code); check("pong", pong); resolve(); });
      ws.on("message", (raw, binary) => {
        const m = JSON.parse(raw.toString());
        check("text frame", !binary);
        parse("live " + m.t, P.agentMessageSchema, m);
        seen.push(m.t === "res" ? `res ${m.id} ${m.ok}` : m.t);
        if (m.t === "hello") ws.send(JSON.stringify({ t: "welcome", deviceId: "d", name: "P4", time: Date.now(), telemetry: { intervalS: 60, watchIntervalS: 5, location: true } }));
        if (m.t === "tel" && !seen.includes("res r1 true")) {
          ws.ping("are you there");
          ask("r1", "config.get", {});
          ask("r2", "logs.get", { kind: "app", lines: 2000 });
          ask("r3", "config.put", { baseRev: "rev0", config: { ssid: "x".repeat(200000) } });     // a large message in
          ask("r4", "made.up", {});
        }
        if (m.id === "r4") for (let i = 0; i < 3; i++) {       // an image in pieces of the server's size
          const piece = image.subarray(i * P.BLOB_PIECE_BYTES, (i + 1) * P.BLOB_PIECE_BYTES);
          ask("b" + i, "node.blob.put", { blobId: "img", size: image.length, sha256: createHash("sha256").update(image).digest("hex"), offset: i * P.BLOB_PIECE_BYTES, data: piece.toString("base64") });
        }
        if (m.id?.startsWith("b")) check("blob piece", P.blobPutResultSchema.parse(m.data).complete === (m.id === "b2"), raw.toString());
        if (m.id === "b2") setTimeout(() => ws.close(4001, "revoked"), 300);
      });
    });
  });
});
const port = 39127;
const child = spawn(...wsl("connect", String(port)), { stdio: ["ignore", "inherit", "pipe"] });
const ended = new Promise((resolve) => child.on("exit", resolve));
let err = "";
await new Promise((resolve, reject) => { child.stderr.on("data", (d) => { err += d; if (err.includes("listening")) resolve(); }); child.on("exit", () => reject(new Error(err))); });
// the board's end is in WSL and waits there: this side opens the TCP connection and plays the server on it
const address = execFileSync("wsl.exe", ["-e", "hostname", "-I"], { encoding: "utf8" }).split(" ")[0].trim();
const connect = (host) => new Promise((resolve) => { const c = net.connect(port, host); c.on("connect", () => resolve(c)); c.on("error", () => resolve(null)); });
let socket = null;      // WSL needs a moment to forward a new port
for (let i = 0; i < 20 && !socket; i++) socket = (await connect("127.0.0.1")) ?? (await connect(address)) ?? (await new Promise((r) => setTimeout(r, 500, null)));
check("connection to WSL", socket);
web.emit("connection", socket);
await session;
check("the board's end", (await ended) === 0, err);
check("the order", seen.join() === "hello,tel,res r1 true,res r2 true,res r3 true,res r4 false,res b0 true,res b1 true,res b2 true", seen.join());
console.log("session with ws:", seen.join(", "));
console.log(failed ? `${failed} FAILED` : "schemas ok");
process.exit(failed ? 1 : 0);
