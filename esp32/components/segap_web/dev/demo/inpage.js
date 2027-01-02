// The public demo, inside the page: answers what the page asks for from the pretended device (device.js) instead of sending it. demo.js puts both
// into one function before the page's own script. `make` and `clone` come from device.js.
// Nothing leaves the browser. What a visitor changes stands in sessionStorage: it survives a reload and ends with the tab.
"use strict";
const KEY = "segap-p4-demo-2", HLR = "https://oshri-almog.github.io/HaLowRouter/demo/", PLACE = { lat: 52.5163, lon: 13.3777 };      // the Brandenburg Gate
const byId = id => document.getElementById(id), sleep = ms => new Promise(r => setTimeout(r, ms)), DAY = 86400000;
let device, my;       // my: { scenario, cookie, began, cut, own: the visitor chose a password, gps: since when the receiver is on, gone: deleted files, events }

// ---- what is remembered
function store() { try { sessionStorage.setItem(KEY, JSON.stringify({ my, device: device.save() })); } catch { /* then a reload starts again */ } }
function begin_(scenario) {
  const now = Date.now();
  device = make(scenario);
  my = { scenario, cookie: "", began: now, cut: "", own: false, gps: 0, gone: [], events: [] };
  if (scenario === "mesh") {
    Object.assign(device.config.esp32, { gps: { mode: "auto" }, storage: { enabled: true, track: true } });
    my.gps = now - 3600000;
  }
  if (scenario !== "new") my.cookie = device.call("POST login", {}, { password: "password1" }).cookie;
  store();
}
try { const k = JSON.parse(sessionStorage.getItem(KEY)); if (k) { device = make(k.my.scenario, k.device); my = k.my; } } catch { device = null; }
if (!device) begin_("mesh");
const ask = (what, q, b) => device.call(what, q, b, my.cookie), status = () => ask("GET status").body;
const event = (tag, text, level = "I", kind = "app") => { my.events.push({ t: Date.now(), tag, text, level, kind }); my.events.splice(0, my.events.length - 200); };

// ---- what moves
const wave = (seed, by, seconds) => Math.round(by * Math.sin(Date.now() / 1000 * 2 * Math.PI / seconds + seed * 1.7));
const NAMES = { "phone": "field-phone", "<b>tablet</b>": "tablet" };
const named = (x, i) => NAMES[x] || x || ["field-phone", "notebook"][i] || "";
function place(s, config) {
  const g = config.esp32?.gps || {}, on = (g.mode || "off") !== "off", typed = config.location;
  if (!on) my.gps = 0; else my.gps ||= Date.now();
  const fix = on && Date.now() - my.gps > 6000, near = { lat: PLACE.lat + wave(1, 20, 70) / 1e6, lon: PLACE.lon + wave(2, 30, 90) / 1e6 };
  s.gps = fix ? { state: "fix", rx: 32, baud: 9600, sats: 10 + wave(3, 1, 50) } : { state: on ? "looking" : "off" };
  const live = fix ? { ...near, accM: 4, ageS: 1, source: "gps" } : s.location && g.useBoards !== false ? { ...s.location, ...near } : null;
  s.location = typed && (g.prefer === "fixed" || !live) ? { ...typed, accM: 0, ageS: 0, source: "fixed" } : live;
}
function lively(s) {
  const t = (Date.now() - my.began) / 1000;
  s.uplinks.forEach((u, i) => {
    if (u.rttMs) u.rttMs = Math.max(3, u.rttMs + wave(i, 4, 23));
    if (u.rssi) u.rssi += wave(i + 4, 3, 31);
    u.rx += Math.round(t * (u.current ? 184000 : 90)); u.tx += Math.round(t * (u.current ? 21000 : 90));
    u.sinceS = Math.floor(my.cutAt ? (Date.now() - my.cutAt) / 1000 : 840 + t);
  });
  s.hotspot.clients.forEach((x, i) => { x.hostname = named(x.hostname, i); x.rssi += wave(i, 3, 27); x.connectedS += Math.floor(t); });
  s.boards.forEach((b, i) => { if (b.halow.rssi) b.halow.rssi += wave(i + 2, 3, 37); });
  s.memory.internalFree += wave(5, 3000, 40);
  if (s.server.name) s.server.name = "SegAP server";
  place(s, device.config);
  return s;
}
function livelyMap(m) {
  const t = (Date.now() - my.began) / 1000, s = lively(status());
  m.me.gps = s.gps;
  m.clients.forEach((x, i) => { x.host = named(x.host, i); x.rssi += wave(i, 3, 27); if (x.rttMs) x.rttMs = Math.max(1, x.rttMs + wave(i + 1, 2, 19)); x.rx += Math.round(t * 2100 * (i + 1)); x.tx += Math.round(t * 88000 / (i + 1)); });
  m.boards.forEach((b, i) => {
    b.halow.rssi = s.boards[i].halow.rssi;
    b.clients.units.forEach((u, k) => { if (u.up_rssi) u.up_rssi += wave(i + k, 4, 33); if (u.up_rtt_ms) u.up_rtt_ms = Math.max(4, u.up_rtt_ms + wave(k + 3, 4, 21)); });
    b.clients.devices.forEach((d, k) => { if (d.rssi) d.rssi += wave(k + 6, 3, 29); if (d.rtt_ms) d.rtt_ms = Math.max(2, d.rtt_ms + wave(k + 2, 3, 25)); });
  });
  return m;
}

// ---- the log, the card's files, the console
const two = n => String(n).padStart(2, "0"), iso = t => new Date(t).toISOString(), day = t => iso(t).slice(0, 10), stamp = t => iso(t).slice(0, 19).replace("T", " ");
function logLines(from, to, kind = "app") {
  const s = status(), start = Date.now() - s.uptimeS * 1000, out = [], up = s.uplinks.map(u => u.label), put = (t, kind, level, tag, text) => out.push({ t, kind, level, tag, text });
  const on = (ms, ...rest) => put(start + ms, ...rest);
  on(300, "app", "I", "segap", `segap-p4 ${s.version} on ${s.model}, start: ${s.lastStart}`);
  on(900, "app", "I", "cfg", "settings read, revision " + s.config.rev.slice(-8));
  if (s.safeMode) on(1000, "app", "W", "guard", "crashed several times: safe mode");
  on(2100, "radio", "I", "radio", `${s.radio.chip}, firmware ${s.radio.version}`);
  on(2900, "radio", "I", "hotspot", `"${s.hotspot.ssid}" on channel ${s.hotspot.channel}, address ${s.hotspot.ip}`);
  s.boards.forEach((b, i) => on(4200 + i * 700, "usb", b.error ? "W" : "I", "usb", `${b.name} (${b.where}): HaLowRouter ${b.fw}, ${b.error || "address " + b.ip}`));
  s.uplinks.forEach((u, i) => on(9000 + i * 800, "app", u.problem && u.problem !== "No answer from the internet" ? "W" : "I", "uplink", u.label + ": " + (u.problem && u.problem !== "No answer from the internet" ? u.problem : "internet works")));
  if (s.card.state === "READY") on(9900, "app", "I", "store", `card ${s.card.name}, ${s.card.totalMB} MB, ready`);
  if (s.tailscale.ip) on(14200, "app", "I", "ts", "connected as " + s.tailscale.hostname + ", " + s.tailscale.ip);
  if (s.server.enrolled) on(16800, "app", "I", "agent", "connected to the management server");
  for (let k = Math.ceil(from / 600000); k * 600000 <= to; k++) {
    const t = k * 600000 + k * 7919 % 540000, line = [up[0] && ["app", "I", "uplink", `${up[0]}: internet works, ${19 + k % 9} ms, no loss`], ["radio", "I", "hotspot", "0e:5e:a1:00:01:0" + (1 + k % 2) + " joined, signal -" + (50 + k % 17) + " dBm"], ["app", "I", "clock", `${k % 7 + 1} ms off, corrected`],
      s.boards.length && ["usb", "I", "usb", s.boards[k % s.boards.length].name + ": status read, all as set"], s.card.state === "READY" && ["app", "I", "store", "traffic counts written"], up[1] && ["app", "I", "uplink", `${up[1]}: ready as a backup, ${28 + k % 11} ms`]][k % 6];
    if (line && (t > start + 20000 || t < start - 60000)) put(t, ...line);
  }
  for (const e of my.events) put(e.t, e.kind, e.level, e.tag, e.text);
  return out.filter(x => x.t >= from && x.t <= to && (kind === "app" || x.kind === kind)).sort((a, b) => a.t - b.t).map(x => `${stamp(x.t)} ${x.level} ${x.tag}: ${x.text}`);
}
function track(from, to) {      // a walk around the gate
  const out = [];
  for (let t = from; t < to; t += 30000) { const a = t / 1000 / 420; out.push({ time: iso(t).slice(0, 19) + "Z", lat: (PLACE.lat + 0.0011 * Math.sin(a)).toFixed(6), lon: (PLACE.lon + 0.0024 * Math.cos(a)).toFixed(6), alt: (34 + 2 * Math.sin(a * 3)).toFixed(1), kmh: (4.4 + Math.sin(a * 5)).toFixed(1), course: Math.round((360 - a * 57.3 % 360) % 360), sats: 9 + Math.round(t / 30000) % 3 }); }
  return out;
}
const csv = points => "time,lat,lon,alt_m,speed_kmh,course_deg,acc_m,sats\n" + points.map(p => `${p.time},${p.lat},${p.lon},${p.alt},${p.kmh},${p.course},4,${p.sats}\n`).join("");
const gpx = points => `<?xml version="1.0" encoding="UTF-8"?>\n<gpx version="1.1" creator="SegAP demo" xmlns="http://www.topografix.com/GPX/1/1"><trk><name>SegAP demo</name><trkseg>\n${points.map(p => `<trkpt lat="${p.lat}" lon="${p.lon}"><ele>${p.alt}</ele><time>${p.time}</time></trkpt>\n`).join("")}</trkseg></trk></gpx>\n`;
// folder -> [name, time, content(as)]
function cardFiles(dir) {
  const now = Date.now(), today = Math.floor(now / DAY) * DAY, yesterday = today - DAY, s = status(), c = device.config.esp32.storage || {}, rev = s.config.rev.slice(-8);
  const all = {
    logs: [[day(yesterday) + ".log", today - 20000, () => logLines(yesterday, today - 1).join("\n") + "\n"], [day(now) + ".log", now, () => logLines(today, now).join("\n") + "\n"]],
    track: [[day(yesterday) + ".csv", yesterday + 9.5 * 3600000, as => (as === "gpx" ? gpx : csv)(track(yesterday + 8 * 3600000, yesterday + 9.5 * 3600000))], ...(c.track ? [[day(now) + ".csv", now, as => (as === "gpx" ? gpx : csv)(track(Math.max(today, now - 3600000), now))]] : [])],
    traffic: [[day(now).slice(0, 7) + ".csv", now, () => "time,kind,name,rx_bytes,tx_bytes\n" + s.uplinks.flatMap((u, i) => Array.from({ length: 12 }, (_, k) => `${iso(today - (12 - k) * 3600000).slice(0, 19)}Z,uplink,${u.label},${i ? 4200 + k : 61234567 + k * 812345},${i ? 3900 + k : 7234567 + k * 91234}\n`)).join("")]],
    config: [[day(my.began) + "_101500-" + rev + ".json", my.began, () => JSON.stringify(ask("GET config").body.config, null, 1) + "\n"]],
  };
  return (all[dir] || []).filter(([name]) => !my.gone.includes(dir + "/" + name));
}
const COMMANDS = ["help", "status", "log [lines]", "net                               uplinks and boards", "uplink use <name>|auto", "gps [raw]                         receiver and position", "card [list]                       the SD card", "mem", "restart", "safe off                          ends safe mode"];
function typed(line) {
  const s = lively(status()), [name, ...args] = line.split(/\s+/), ups = () => s.uplinks.map(u => `  ${u.name.padEnd(9)} ${u.up ? "up " : "down"} ${u.ip || ""}${u.ssid ? ", " + u.ssid : ""}${u.up ? ", internet works" : ""}${u.current ? ", in use" : ""}${u.problem ? ": " + u.problem : ""}`).join("\n");
  const boards = () => s.boards.map(b => `RC32:       ${b.name}, serial ${b.serial}, ${b.state}, address ${b.ip} ${b.error || ""}`).join("\n");
  switch (name) {
    case "help": return "The commands of this demo; the real console has more.\n" + COMMANDS.map(c => "  " + c).join("\n");
    case "status": return `${s.product} ${s.version} on ${s.model}, up ${s.uptimeS} s\nName:       ${s.name}\nInternet:   ${s.online ? "yes" : "no"}\n${ups()}\nHotspot:    ${s.hotspot.state}, "${s.hotspot.ssid}", channel ${s.hotspot.channel}, address ${s.hotspot.ip}, ${s.hotspot.clients.length} devices\n${boards()}`;
    case "net": return ups() + "\n" + boards();
    case "log": return logLines(Date.now() - DAY, Date.now()).slice(-(Number(args[0]) || 30)).join("\n");
    case "gps": return args[0] === "raw" ? sentences().join("\n") : s.location ? `${s.gps.state}, ${s.location.lat.toFixed(6)} ${s.location.lon.toFixed(6)}, from ${s.location.source}` : "No position.";
    case "card": return args[0] === "list" ? ["logs", "track", "traffic", "config"].flatMap(d => cardFiles(d).map(f => d + "/" + f[0])).join("\n") : `${s.card.state} ${s.card.name}, ${s.card.freeMB} of ${s.card.totalMB} MB free`;
    case "mem": return `internal  ${s.memory.internalFree} free, lowest ${s.memory.internalMin}\nextra     ${s.memory.psramFree} free`;
    case "uplink": {
      const u = args[0] === "use" && (args[1] === "auto" || s.uplinks.find(x => x.name === args[1] && x.up));
      if (!u) return "Say: uplink use <name>|auto. The names: " + s.uplinks.map(x => x.name).join(", ");
      ask("POST uplink/use", {}, { name: args[1] });
      return args[1] === "auto" ? "SegAP chooses the uplink itself." : args[1] + " is used.";
    }
    case "restart": ask("POST restart", {}, {}); return "SegAP restarts.";
    case "safe": return args[0] === "off" ? "Safe mode ends with the restart." : "safe off: ends safe mode";
  }
  return "This demo doesn't know \"" + name + "\". \"help\" lists what it knows.";
}
function sentences() {
  const check = x => "$" + x + "*" + [...x].reduce((c, ch) => c ^ ch.charCodeAt(0), 0).toString(16).toUpperCase().padStart(2, "0");
  return Array.from({ length: 6 }, (_, i) => iso(Date.now() - (5 - i) * 1000)).flatMap(t => { const at = t.slice(11, 19).replace(/:/g, "") + ".00", d = t.slice(8, 10) + t.slice(5, 7) + t.slice(2, 4);
    return [check(`GNGGA,${at},5230.978,N,01322.662,E,1,10,0.9,34.0,M,44.0,M,,`), check(`GNRMC,${at},A,5230.978,N,01322.662,E,0.1,,${d},,,A`)]; });
}

// ---- the answers that are more than the model's own
const OWN = {
  "GET log": q => ({ text: logLines(Date.now() - DAY, Date.now(), q.kind).slice(-(Number(q.lines) || 500)).join("\n") + "\n" }),
  "GET card/files": q => ({ body: { files: cardFiles(q.dir).map(([name, t, make_]) => ({ name, size: make_().length, time: Math.floor(t / 1000) })), more: false } }),
  "GET card/file": q => { const [dir, name] = String(q.path).split("/"), f = cardFiles(dir).find(x => x[0] === name); return f ? { text: f[2](q.as) } : { status: 404, body: { error: { code: "unavailable", message: "There is no such file" } } }; },
  "POST card/delete": (q, b) => { my.gone.push(b.path); return { body: {} }; },
  "POST card/format": () => { for (const d of ["logs", "track", "traffic", "config"]) for (const f of cardFiles(d)) my.gone.push(d + "/" + f[0]); return { body: {} }; },
  "GET gps/raw": () => ({ body: { lines: my.gps && Date.now() - my.gps > 6000 ? sentences() : [] } }),
  "GET crash": () => ({ text: "This is where the device's crash dump would be. The demo has none.\n" }),
  "POST reset": () => { begin_("new"); return { body: {} }; },
  "POST firmware": () => ({ status: 400, body: { error: { code: "invalid", message: "This is the demo: there is no device that could take a firmware." } } }),
};
const scanned = a => { if (a.body.networks) a.body.networks.forEach(n => { n.ssid = n.ssid.startsWith("<") ? "Workshop" : n.ssid.startsWith("Guests with") ? "Station Guests" : n.ssid; n.rssi += wave(n.channel, 3, 15); }); return a; };
const AFTER = {
  "GET status": a => { lively(a.body); return a; },
  "GET uplinks": a => { a.body.uplinks = lively(status()).uplinks; return a; },
  "GET things": a => { const t = (Date.now() - my.began) / 1000; a.body.services[0].heard += Math.floor(t / 4); a.body.devices.forEach((d, i) => {
    if (d.name.startsWith("<")) d.name = "Gate";
    if (d.silent || d.lastS === null) return;
    d.rssi += wave(i, 3, 29); d.heard += Math.floor(t / 20); d.lastS = Math.floor(t + i * 7) % 20;
    for (const v of d.values) { v.ageS = Math.min(v.ageS, d.lastS); if (v.unit === "\u00b0C") v.value = Math.round(10 * v.value + wave(1, 6, 90)) / 10; if (v.unit === "%") v.value += wave(2, 3, 120); if (v.unit === "W") v.value = d.values[0].value ? 310 + wave(3, 9, 17) : 0; }
  }); return a; },
  "GET map": a => { livelyMap(a.body); return a; },
  "GET wifi/scan": scanned, "POST wifi/scan": scanned,
  "POST console": (a, b) => { a.body.output = "> " + b.line + "\n" + typed(b.line) + "\n"; return a; },
};
const SAID = { "POST settings/keep": "the change is kept", "POST settings/revert": "the change is taken back", "POST hotspot/state": "hotspots switched by hand", "POST restart": "restart asked for on the page", "POST uplink/use": "uplink chosen by hand", "POST card/eject": "card: can be taken out", "POST enroll": "enrolled" };
function answer(what, q, b) {
  const inside = ask("GET session").body.loggedIn;
  let a = inside && OWN[what]?.(q, b) || ask(what, q, b);
  if (a.cookie) my.cookie = a.cookie.split(";")[0];
  if ((a.status || 200) < 400) {
    if (what === "POST password") my.own = b.password !== "password1";
    a = AFTER[what]?.(a, b) || a;
    if (a.body?.changed) event("cfg", `settings ${a.body.rev.slice(-8)} are on trial for 5 minutes`);
    if (SAID[what]) event("segap", SAID[what]);
  }
  if (!what.startsWith("GET")) store();
  paint();
  return a;
}

// ---- in place of the network
const call = (method, url, body) => {
  const u = new URL(url, "http://demo.invalid/");
  let b = {};
  try { b = JSON.parse(body || "{}"); } catch { /* a firmware */ }
  return u.pathname.startsWith("/api/v1/") ? answer(method + " " + u.pathname.slice(8), Object.fromEntries(u.searchParams), b) : { status: 404, body: {} };
};
window.fetch = async (url, o = {}) => {
  await sleep(40 + Math.random() * 90);
  const a = call(o.method || "GET", url, o.body);
  return new Response(a.text ?? JSON.stringify(a.body), { status: a.status || 200, headers: { "Content-Type": a.text === undefined ? "application/json" : "text/plain; charset=utf-8" } });
};
window.XMLHttpRequest = class {      // the page uploads a firmware with it
  upload = {}; status = 0; responseText = "";
  open(method, url) { Object.assign(this, { method, url }); }
  setRequestHeader() {}
  async send() {
    for (let i = 1; i <= 5; i++) { await sleep(150); this.upload.onprogress?.({ loaded: i, total: 5 }); }
    const a = call(this.method, this.url);
    Object.assign(this, { status: a.status || 200, responseText: JSON.stringify(a.body) });
    this.onload?.();
  }
};
document.addEventListener("click", ev => {
  const a = ev.target.closest?.("a[href]");
  if (!a || a.closest("#demo")) return;
  const u = new URL(a.href);
  if (u.pathname.startsWith("/api/v1/")) {       // a file of the device
    ev.preventDefault();
    const r = call("GET", a.getAttribute("href")), url = URL.createObjectURL(new Blob([r.text ?? JSON.stringify(r.body)], { type: "text/plain" }));
    Object.assign(document.createElement("a"), { href: url, download: a.download || "crash.txt" }).click();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  } else if (/^(10|192\.168)\.[\d.]+$/.test(u.hostname)) {      // a board's own page: HaLowRouter has a demo of its own
    ev.preventDefault();
    window.open(HLR, "_blank", "noopener");
  }
}, true);

// ---- the strip above the page
function paint() {
  const s = ask("GET session").body, cut = byId("demo-cut"), text = s.loggedIn ? "" : s.setup ? "Choose any password with 8 characters or more, for example password1. Don't use a real one." : my.own ? "The password is the one you chose here. \"Reset\" starts again without it." : "The password is password1";
  if (byId("demo-hint").textContent !== text) byId("demo-hint").textContent = text;
  byId("demo-scenario").value = my.scenario;
  cut.hidden = !s.loggedIn || !["mesh", "ready"].includes(my.scenario) || !my.cut && !status().uplink;
  const label = my.cut ? "Give " + my.cut + " its internet back" : "Cut the uplink in use";
  if (cut.textContent !== label) cut.textContent = label;
}
byId("demo-cut").addEventListener("click", () => {
  const s = status();
  my.cutAt = Date.now();
  if (my.cut) { event("uplink", my.cut + ": internet works again, takes over soon"); my.cut = ""; device.cutUplink(null); } else {
    my.cut = s.uplinks.find(u => u.current).label;
    device.cutUplink(s.uplink);
    const next = status().uplinks.find(u => u.current);
    event("uplink", `${my.cut}: no answer from the internet`, "W");
    event("uplink", next ? "changed over to " + next.label : "no uplink is left", next ? "I" : "W");
  }
  store();
  paint();
  refresh();       // the page's own (core.js)
});
const again = scenario => { begin_(scenario); history.replaceState(null, "", location.pathname); location.reload(); };
byId("demo-scenario").addEventListener("change", ev => again(ev.target.value));
byId("demo-reset").addEventListener("click", () => again(my.scenario));
paint();
