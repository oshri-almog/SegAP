// node dev/mock.js [port] [scenario]: the setup page with a pretended board, for working on page/index.html.
// Scenarios: ready (default, password "password1"), new (first use), away (new, but not on the hotspot), offline, trouble,
// locked (the HaLow board refuses the login).
"use strict";
const http = require("http"), fs = require("fs"), path = require("path"), crypto = require("crypto");
const port = Number(process.argv[2] || 8099), scenario = process.argv[3] || "ready";
const file = path.join(__dirname, "..", "page", "index.html");
const hash = (html, tag) => "'sha256-" + crypto.createHash("sha256").update(html.match(new RegExp(`<${tag}>([^]*?)</${tag}>`))[1]).digest("base64") + "'";

const fresh = scenario === "new" || scenario === "away";
let password = fresh ? null : "password1", session = null, rev = 1, enrolled = scenario === "ready", scanAt = 0, jobAt = 0, pingAt = 0, target = "", wrong = 0;
let remoteOn = true, crashed = scenario === "trouble";
let wifi = fresh ? [] : [{ ssid: "Office", open: false }], hotspot = "SegAP-0001", gateway = "192.168.4.1", console_ = scenario === "trouble", role = scenario !== "trouble" ? "gives" : "idle", refused = scenario === "locked";
const board = { serial: "0E5EA1000002", name: "RC32 0002" };
const used = () => role === "gives";
const state = () => {
  const usb = !fresh && scenario !== "offline", w = wifi[0], online = scenario !== "offline" && (usb && used() && !console_ || !!w && scenario !== "trouble");
  return { product: "segap-p4", version: "0.1.0-1", model: "DFRobot FireBeetle 2 ESP32-P4", name: "segap-p4-0001", uptimeS: Math.floor(process.uptime()) + 4000,
    timeMs: online ? Date.now() : null, online, uplink: online ? (usb && used() && !console_ ? "usb" : "wifi") : null,
    uplinks: [{ name: "usb", up: usb && used() && !console_, internet: usb && used() && !console_ ? true : null, current: usb && used() && !console_, ip: usb && !console_ ? "192.168.7.2" : null, gateway: null, metric: 10, problem: null },
      { name: "wifi", up: !!w && online, internet: w && online ? true : null, current: !!w && online && !(usb && used() && !console_), ip: w && online ? "192.168.20.31" : null, gateway: null, metric: 20, ssid: w ? w.ssid : "",
        problem: w && !online ? "Wrong password for " + w.ssid : null }],
    hotspot: { state: "RUNNING", reason: null, ssid: hotspot, channel: 6, ip: gateway, clients: [
      { mac: "0e:5e:a1:00:00:11", ip: "192.168.4.100", hostname: "phone", rssi: -48, connectedS: 754 }, { mac: "0e:5e:a1:00:00:12", ip: "192.168.4.101", hostname: "", rssi: -75, connectedS: 12 }] },
    boards: usb ? [{ ...board, linkId: "u1", state: role === "off" ? "OFF" : console_ ? "CONSOLE" : refused ? "ERROR" : "READY", mode: console_ ? "off" : role === "gets" ? "wan" : "lan", fw: "2.4.0", ip: console_ ? null : "192.168.7.1", up: !console_, error: refused ? "wrong RC32 password" : null }] : [],
    tailscale: enrolled ? { state: "Running", ip: "100.64.0.7", name: "segap-p4-0001.example.ts.net", hostname: "segap-p4-0001", error: null } : { state: "NoState", ip: null, name: "", hostname: "", error: null },
    server: enrolled ? { state: "CONNECTED", message: "", name: "Test server", url: "https://server.example.ts.net", enrolled } : { state: "OFF", message: "", name: "", url: "", enrolled },
    config: { rev: String(rev).padStart(64, "0"), trialS: 0 }, update: { state: "NONE", version: "", done: 0, size: 0, message: "", trial: scenario === "trouble" },
    safeMode: scenario === "trouble" ? 1 : 0, lastStart: "restart", remote: remoteOn,
    crash: crashed ? { task: "sg_usb", version: "0.2.1-901", elfSha: "0123456789abcdef", pc: "0x4ff01234", reason: "assert failed: x (RA 0x4ff05678)", size: 41000 } : null,
    memory: { internalFree: 183000, internalMin: 141000, psramFree: 27500000 },
    warnings: scenario === "trouble" ? ["The hotspot's addresses 192.168.4.0/24 are also used by the Wi-Fi network Office. Change the hotspot's addresses."] : [] };
};
const job = (at, ms) => !at ? "idle" : Date.now() - at < ms ? "running" : "done";
const scan = () => ({ state: job(scanAt, 2500), networks: job(scanAt, 2500) === "done" ? [{ ssid: "Office", rssi: -51, channel: 6, open: false },
  { ssid: "<img src=x onerror=alert(1)>", rssi: -64, channel: 1, open: false }, { ssid: "Guests with a rather long name 1", rssi: -70, channel: 11, open: true }, { ssid: "Workshop", rssi: -83, channel: 6, open: false }] : [] });
const fail = (status, code, message) => ({ status, body: { error: { code, message } } });
const login = () => { session = crypto.randomBytes(32).toString("hex"); return { cookie: `segap=${session}; Path=/; HttpOnly; SameSite=Strict`, body: {} }; };

function api(call, b, cookie) {
  const inside = session && (cookie || "").includes("segap=" + session);
  if (call === "GET session") return { body: { setup: !password, admitted: scenario !== "away" || !!password, loggedIn: !!inside, product: "segap-p4", name: "segap-p4-0001", ...(password ? {} : { hotspot, address: "192.168.4.1" }) } };
  if (call === "POST login") return ++wrong > 6 ? fail(429, "rate_limited", "Too many wrong passwords. Try again in 10 seconds.") : b.password === password ? (wrong = 0, login()) : fail(401, "wrong_password", "Wrong password");
  if (call === "POST password") {
    if (password && b.old !== password) return fail(401, "wrong_password", "Wrong password");
    password = b.password;
    return login();
  }
  if (!inside) return fail(401, password ? "login" : "setup", password ? "Log in first" : "Choose a password first");
  const changed = () => { rev++; return { body: { rev: String(rev).padStart(64, "0"), changed: true } }; };
  switch (call) {
    case "POST logout": session = null; return { body: {} };
    case "GET status": return { body: state() };
    case "GET settings": return { body: { hotspot: { ssid: hotspot, gateway }, wifi, uplinks: ["usb", "wifi", "eth"], boards: [{ ...board, role }], rev: state().config.rev } };
    case "POST hotspot": if (b.ssid) hotspot = b.ssid; if (b.address) gateway = b.address; return changed();
    case "POST wifi/scan": scanAt = Date.now(); return { status: 202, body: scan() };
    case "GET wifi/scan": return { body: scan() };
    case "POST wifi": if (b.password && b.password.length < 8) return fail(400, "invalid", `Wi-Fi ${b.ssid}: Password must be at least 8 characters`);
      wifi = [...wifi.filter(w => w.ssid !== b.ssid), { ssid: b.ssid, open: !b.password }]; return changed();
    case "POST wifi/forget": wifi = wifi.filter(w => w.ssid !== b.ssid); return changed();
    case "POST enroll": enrolled = true; return { body: {} };
    case "POST enroll/forget": enrolled = false; return { body: {} };
    case "POST board/role": if (b.role === "gets" && scenario === "trouble") return fail(400, "invalid", "This HaLow board can't get its internet over USB");
      jobAt = Date.now(); role = b.role; console_ = false; rev++; return { status: 202, body: { state: "running", serial: b.serial } };
    case "POST board/password": if (!b.confirm) return fail(400, "invalid", "Confirm that the HaLow board gets a new password");
      jobAt = Date.now(); refused = false; return { status: 202, body: { state: "running", serial: b.serial } };
    case "GET board/job": return { body: { state: job(jobAt, 3000), serial: board.serial } };
    case "POST ping": pingAt = Date.now(); target = b.target; return { status: 202, body: { state: "running", target } };
    case "GET ping": return { body: { state: job(pingAt, 1500), target, sent: 4, received: target.startsWith("0") ? 0 : 4, avgMs: 23.4 } };
    case "GET diagnostics": { const m = (free, lowest, largest) => ({ free, lowest, largest });
      return { body: { memory: { internal: m(90112, 71000, 31744), dma: m(54000, 41000, 31744), extra: m(27500000, 27100000, 26000000) }, sockets: { used: 14, most: 32 }, lastStart: "restart", radioFirmware: "2.13.1",
        stacks: ["segap", "sg_net", "sg_usb", "sg_web", "httpd"].map((task, i) => ({ task, neverUsed: 5000 - i * 830 })) } }; }
    case "GET log": return { text: Array.from({ length: 40 }, (_, i) => `2026-12-29 18:00:${String(i).padStart(2, "0")} ${i % 9 ? "I" : "W"} net: line ${i} about something that happened on this board, long enough to wrap on a phone`).join("\n") + "\n" };
    case "POST console": return !b.line ? fail(400, "invalid", "Type a command") : /^(restart|safe|crash (panic|hang))/.test(b.line) && !b.dangerous ? fail(403, "forbidden", "This command can interrupt the device: send it with \"dangerous\"")
      : { body: { output: "> " + b.line + "\n" + Array.from({ length: 30 }, (_, i) => `sg_task${i}   ${(30 - i) / 10} %  prio 5  stack ${i * 100}`).join("\n") + "\n" } };
    case "GET crash": return { text: "a pretended dump" };
    case "POST crash/erase": crashed = false; return { body: {} };
    case "POST remote": remoteOn = !!b.on; return { body: {} };
    case "POST firmware": return { body: { version: "0.2.0-1", restarting: true } };
    case "POST board/login": case "POST firmware/keep": case "POST restart": case "POST reset": return { body: {} };
  }
  return fail(404, "unavailable", "There is no such call");
}

http.createServer((q, r) => {
  const url = new URL(q.url, "http://x"), parts = [];
  q.on("data", d => parts.push(d));
  q.on("end", () => {
    if (url.pathname === "/") {
      const html = fs.readFileSync(file, "utf8").replace(/\r\n/g, "\n");
      r.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Content-Security-Policy": `default-src 'none'; script-src ${hash(html, "script")}; style-src ${hash(html, "style")}; connect-src 'self'; img-src data:; form-action 'none'; base-uri 'none'; frame-ancestors 'none'` });
      return r.end(html);
    }
    if (!url.pathname.startsWith("/api/v1/")) { r.writeHead(404); return r.end(); }
    const call = q.method + " " + url.pathname.slice(8);
    let b = {};
    if (call !== "POST firmware") try { b = JSON.parse(Buffer.concat(parts).toString() || "{}"); } catch { /* {} */ }
    const a = q.method !== "GET" && q.headers["x-requested-with"] !== "segap" ? fail(403, "forbidden", "Send the header X-Requested-With: segap") : api(call, b, q.headers.cookie);
    r.writeHead(a.status || 200, { "Content-Type": a.text ? "text/plain; charset=utf-8" : "application/json", "Cache-Control": "no-store", ...(a.cookie ? { "Set-Cookie": a.cookie } : {}) });
    r.end(a.text || JSON.stringify(a.body));
  });
}).listen(port, "127.0.0.1", () => console.log(`http://127.0.0.1:${port}/ (${scenario})`));
