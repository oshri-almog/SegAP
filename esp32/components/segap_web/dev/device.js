// The pretended SegAP: what it is set to, and its answers to the calls of API.md. Plain data in, plain data out, nothing of node or of a browser, because
// both use it: mock.js (server for working on the page, and for the tests) and demo.js (the public demo, where it runs inside the page).
// The scenarios stand in mock.js. The password is "password1".
"use strict";
const MASK = "\u2022".repeat(6);

const clone = o => JSON.parse(JSON.stringify(o));
const group = (id, name, net, more) => ({ id, name, password: "secret-" + id + "-1", enabled: true, gateway: net + ".1", prefix: 24, dhcpStart: net + ".100", dhcpEnd: net + ".200", leaseHours: 12, dns1: "1.1.1.1", dns2: "8.8.8.8",
  internet: true, devicesSeeEachOther: true, tailscale: false, canReach: [], exitNodeIp: "", exitNodeName: "", shareSubnet: false, ...more });
const base = () => ({ ssid: "SegAP", channel: 1, bands: ["2g"], hidden: false, maxClients: 10, activeProfile: "p1", blockedMacs: [], staticLeases: [], groups: [group("g1", "Home", "10.192.8", { tailscale: true })],
  profiles: [{ id: "p1", name: "Default", ssid: "SegAP", channel: 1, bands: ["2g"], hidden: false, maxClients: 10 }], usbLinks: [], esp32: { country: "", hotspotFallback: false, uplinks: ["usb", "wifi", "eth"], wifi: [] } });
const SERIAL = n => "0E5EA100000" + n;
const router = (n, more) => ({ id: "u" + n, name: "RC32 000" + n, serial: SERIAL(n), mode: "RC32_ROUTER", enabled: true, internetSource: true, canReach: [], remoteSubnets: [], ...more });
const client = (n, more) => router(n, { mode: "PHONE_ROUTER", internetSource: false, gateway: `10.48.${n}.1`, peerIp: `10.48.${n}.2`, prefix: 24, ...more });
function start(scenario) {
  const c = base();
  if (scenario === "new" || scenario === "away") return c;
  c.esp32.wifi = [{ ssid: "Office", password: MASK }];
  if (!["mesh", "many", "c5"].includes(scenario)) { if (scenario !== "offline") c.usbLinks = [router(2)]; return c; }
  c.groups = [group("g1", "Home", "10.192.8", { on: ["radio0", "wifi:u2", "halow:u2"], tailscale: true, shareSubnet: true }), group("g2", "Cameras", "10.192.9", { on: ["wifi:u3"], ssid: "SegAP Cameras", internet: false }),
    group("fabcdefghi", "Guests", "10.192.10", { on: [], uplink: "usb:u1", uplinkStrict: true })];
  c.profiles = [{ ...c.profiles[0], radios: { "wifi:u2": { channel: 6 }, "wifi:u3": { channel: 11 } } }, { ...c.profiles[0], id: "p2", name: "Travel", ssid: "SegAP Travel", channel: 6 }];
  c.usbLinks = [router(1, { name: "XIAO", halow: { mode: "sta", ssid: "Field", password: MASK, bases: ["0E:5E:A1:00:00:77"] } }), client(2, { name: "RC32 A", shareBoard: true, halow: { mode: "ap" } }), client(3, { name: "RC32 B", halow: { mode: "off" } }), router(4, { name: "RC32 C" })];
  c.esp32 = { ...c.esp32, halowRegion: "US", uplinks: ["usb:u1", "usb:u4", "wifi"], usbPort: { use: "boards" }, storage: { enabled: true } };
  c.addressing = { block: "10.192.8.0/21" };
  c.staticLeases = [{ mac: "0E:5E:A1:00:01:01", groupId: "g1", ip: "10.192.8.20", label: "Printer" }];
  if (scenario === "c5") { Object.assign(c, { bands: ["5g"], channel5: 36 }); Object.assign(c.profiles[0], { bands: ["5g"], channel5: 36 }); c.esp32.uplinks.push("eth", "usbeth", "usbport"); Object.assign(c.esp32, { country: "DE", eth: { module: "w5500" }, usbPort: { use: "network" } }); }
  if (scenario === "many") { c.esp32.usbPort.use = "network"; c.groups[2].on = ["usbport"]; }
  if (scenario === "mesh") c.esp32.espnow = { mode: "gateway" };
  if (scenario === "many") c.esp32.espnow = { mode: "client", fields: ["online", "project.level"] };
  c.blockedMacs = ["0E:5E:A1:00:09:01"];
  return c;
}
// Sensors around it, and one that nobody has added yet
const value = (name, v, unit = "") => ({ name, value: v, unit }), thing = (n, name, more) => ({ id: "n:0e5ea10000" + n, via: "espnow", name, listed: !!name, format: "segap", fields: "", secure: true, key: true, send: false, everyMin: 10, silent: false, why: null, rssi: -61, battery: null, heard: 120, lost: 1, values: [], raw: "", ageS: 12, ...more });
const sensors = () => [thing(51, "Garden", { battery: 87, values: [value("temp", 21.5, "\u00b0C"), value("hum", 48, "%")] }), thing(52, "Pump", { send: true, rssi: -70, everyMin: 5, values: [value("on", false), value("power", 0, "W")] }),
  thing(53, "<b>Gate</b>", { format: "json", secure: false, key: false, everyMin: 60, silent: true, rssi: -84, ageS: 9000, values: [value("open", true)], raw: "7b226f70656e223a747275657d" }), thing(54, "", { format: "raw", secure: false, key: false, everyMin: 0, rssi: -49, ageS: 3, heard: 7, lost: 0, raw: "3333ab4100002442d20f" })];
const NEWEST = "0.4.1-1", RELEASES = "https://github.com/oshri-almog/SegAP/releases", LOADS = 6000;      // LOADS: ms that a download takes
const above = (a, b) => { const n = x => x.split(/[.-]/).reduce((s, y) => s * 1000 + Number(y), 0); return n(a) > n(b); };
const onOf = g => Array.isArray(g.on) ? g.on : ["radio0"];

// kept: what save() gave before, to go on from there
function make(scenario = "mesh", kept) {
  const fresh = scenario === "new" || scenario === "away", rich = ["mesh", "many", "c5"].includes(scenario);
  let password = fresh ? null : "password1", session = null, config = start(scenario), n = 1, before = null, trialEnd = 0, stepsEnd = 0, enrolled = rich || scenario === "ready", wrong = 0, stopped = false, pinned = null,
    remote = true, crashed = scenario === "trouble", firmware = scenario === "trouble", card = "READY", refused = scenario === "locked" ? SERIAL(2) : "", failed = scenario === "trouble" ? "the board refused the channel" : "", files = [["2027-01-01.log", 81234], ["2026-12-31.log", 912345]],
    started = Date.now() - 4e6, safe = scenario === "trouble", cut = null, back = null,
    version = "0.4.0-1", build = scenario === "trouble" ? 0 : 1, things = rich ? sensors() : [], pairEnd = 0, clientKey = false, serverAllowed = false, job = null, looked = rich ? { github: Date.now() - 36e5, server: Date.now() - 36e5 } : {}, last = null;       // job: an update under way. cut: an uplink that lost its internet; back: { name, at } once it has it again
  const times = {}, puts = [], rev = () => String(n).padStart(64, "0");
  const since = (k, ms) => !times[k] ? "idle" : Date.now() - times[k] < ms ? "running" : "done";
  const twice = (k, ms, answer) => { const s = since(k, ms); if (s === "done") { times[k] = 0; return { body: answer }; } if (s === "idle") times[k] = Date.now(); return { status: 202, body: { state: "running" } }; };
  const left = () => { const t = Math.ceil((trialEnd - Math.max(Date.now(), stepsEnd)) / 1000); if (before && t <= 0) { config = before; before = null; n++; } return before ? t : 0; };
  const change = next => {
    if (JSON.stringify(next) === JSON.stringify(config)) return { body: { rev: rev(), changed: false, trialS: left() } };
    left();
    before ??= config; config = next; n++;
    for (const l of config.usbLinks) { if (l.mode === "PHONE_ROUTER" && !l.gateway) Object.assign(l, { gateway: "10.48.9.1", peerIp: "10.48.9.2", prefix: 24 }); if (l.halow?.password) l.halow.password = MASK; }
    stepsEnd = Date.now() + 4000; trialEnd = stepsEnd + 300000;
    return { body: { rev: rev(), changed: true, trialS: 300 } };
  };
  const edit = fn => { const c = clone(config); fn(c); return change(c); };
  const linkOf = b => config.usbLinks.find(l => l.serial === b), up = l => l?.enabled !== false && l?.mode !== "PHONE_ROUTER" && l?.internetSource;
  const channel = l => config.profiles.find(p => p.id === config.activeProfile)?.radios?.["wifi:" + l.id]?.channel || 1;
  const plugged = () => fresh || scenario === "offline" ? [] : rich ? [1, 2, 3, 4] : [2];
  const boards = () => plugged().map(i => {
    const serial = SERIAL(i), l = linkOf(serial), xiao = rich && i === 1, busy = before && Date.now() < stepsEnd && i === 3, bad = refused === serial;
    return { serial, name: l?.name || "RC32 000" + i, linkId: l?.id || null, state: busy ? "BUSY" : bad ? "ERROR" : l?.enabled === false ? "OFF" : "READY", mode: l?.mode === "PHONE_ROUTER" ? "wan" : "lan", fw: i === 4 ? "1.11.0" : "1.10.2", ip: l?.peerIp || `192.168.17${i}.1`, up: true,
      error: bad ? "wrong RC32 password" : null, where: i === 4 ? "main" : "hub " + i, board: xiao ? "xiao" : "rc32", can: xiao ? ["client"] : ["wifi", "client", "ap", "mesh", ...(i === 4 ? ["position"] : [])], halow: { mode: l?.halow?.mode || "sta", up: l?.halow?.mode !== "off", khz: 908000 + i * 4000, rssi: up(l) ? -61 : 0 },
      login: bad ? "REFUSED" : "OK", loginWhy: null, factoryLogin: i === 4, pending: false, failed: i === 2 && failed || null, owns: l?.mode === "PHONE_ROUTER" ? ["usb", "wan.ifs.usb", "wifi", "halow"] : ["usb"] };
  });
  const clients = () => Array.from({ length: scenario === "many" ? 50 : 2 }, (_, i) => ({ mac: "0e:5e:a1:00:01:" + String(i + 1).padStart(2, "0"), ip: "10.192.8." + (100 + i), hostname: i % 2 ? "" : ["phone", "<b>tablet</b>"][i / 2 % 2], rssi: -48 - i % 40, connectedS: 754 + i * 60 }));
  const segments = () => config.groups.filter(g => g.enabled !== false).flatMap(g => onOf(g).map((on, i) => { const l = config.usbLinks.find(x => x.id === on.split(":")[1]);
    return { on, net: g.id, ssid: (g.ssid || config.ssid) + (on.startsWith("halow") ? "-HaLow" : ""), up: !(stopped && !on.startsWith("halow")), channel: on === "radio0" ? config.channel || 6 : on.startsWith("wifi:") && l ? channel(l) : 0, band: on === "radio0" || on.startsWith("wifi:") ? "2g" : null,
      ip: i ? "10.192.15." + (256 - 64 * i + 1) : g.gateway, prefix: i ? 26 : 24, clients: i ? 1 : 2, problem: null }; }));
  const now = () => config.esp32.espnow || {}, mode = () => now().mode || "off";
  const fw = () => ({ possible: true, running: build, stored: build, wanted: 1, needed: build < 1, problem: null, lane: build ? "UP" : "OLD" });
  const espnow = () => ({ via: "espnow", title: "ESP-NOW", mode: mode(), state: mode() === "off" ? "off" : safe ? "paused" : build ? "running" : "radio_old", why: null, pairingS: Math.max(0, Math.ceil((pairEnd - Date.now()) / 1000)), mac: "0e:5e:a1:00:00:01", channel: config.channel || 6, formats: ["raw", "json", "segap"],
    heard: mode() === "gateway" ? 1200 : 0, lost: 2, sent: mode() === "off" ? 0 : 4, failed: 0, clientKey });
  const listThings = () => ({ services: [espnow()], more: false, devices: things.filter(d => d.listed || mode() === "gateway" && (now().accept === "all" || pairEnd > Date.now())).map(({ ageS, ...d }) => ({ ...d, lastS: ageS, values: d.values.map(({ at, ...v }) => ({ ...v, ageS: at ? Math.floor((Date.now() - at) / 1000) : ageS })) })) });
  // Where the update is; ends it when its time has come
  const progress = () => {
    const none = { state: "NONE", what: "device", source: "github", automatic: false, version: "", build: 0, done: 0, size: 0, message: "" }, t = job && Date.now() - job.at;
    if (!job) return none;
    if (job.check) { if (t < 1500) return { ...none, state: "CHECKING", source: job.source }; looked[job.source] = Date.now(); job = null; return none; }
    const size = job.what === "radio" ? 1100000 : 2400000;
    if (t < LOADS + 2000) return { ...none, state: t < LOADS ? "LOADING" : "READY", what: job.what, source: job.source, version: job.version, build: job.what === "radio" ? 1 : 0, done: Math.min(size, Math.floor(size * t / LOADS)), size };
    last = { at: Date.now(), ok: true, automatic: false, what: job.what, source: job.source, from: job.what === "radio" ? String(build) : version, to: job.what === "radio" ? "1" : job.version, message: "" };
    if (job.what === "radio") build = 1; else { version = job.version; firmware = true; }
    started = Date.now(); job = null;
    return none;
  };
  const updates = () => {
    const now = progress(), u = config.esp32.update || {}, auto = u.auto || "off", newer = above(NEWEST, version), blocked = auto === "server" && !serverAllowed && !remote ? "\"Firmware from the management server\" is off on this device's page" : null;
    return { running: { version, board: "firebeetle2-rev1", trial: firmware }, radio: { chip: scenario === "c5" ? "esp32c5" : "esp32c6", version: "2.13.1", ...fw() }, now, auto: { mode: auto, hour: u.hour ?? 4, test: !!u.test, zone: enrolled ? "server" : "utc", utcOffsetMin: enrolled ? 60 : 0, nextAt: auto === "off" || blocked ? null : Date.now() + 4e7, blocked },
      github: { possible: true, checkedAt: looked.github || null, error: null, newer: looked.github && newer ? NEWEST : null, versions: looked.github ? [NEWEST, "0.4.0-1", "0.3.0-1"].map((v, i) => ({ version: v, name: "SegAP for ESP32-P4 " + v, test: true, published: ["2027-01-10T10:00:00Z", "2027-01-03T10:00:00Z", "2027-01-01T10:00:00Z"][i], url: RELEASES, newer: above(v, version), givenUp: false })) : [] },
      server: { possible: enrolled, allowed: serverAllowed || remote, checkedAt: looked.server || null, error: null, device: looked.server && enrolled ? { version: NEWEST, test: false, size: 2400000, notes: "", newer } : null, radio: looked.server && enrolled ? { build: 1, version: "2.13.1", size: 1100000 } : null }, last, givenUp: [] };
  };
  const state = () => {
    const bs = boards(), names = (config.esp32.uplinks || []).flatMap(u => u === "usb" ? config.usbLinks.filter(up).map(l => "usb:" + l.id) : [u]).filter(u => u !== "eth"), fine = u => scenario !== "offline" && u !== cut && (u === "wifi" ? !!config.esp32.wifi?.length && scenario !== "trouble" : !refused), wait = u => back?.name === u ? Math.max(0, Math.ceil((back.at - Date.now()) / 1000)) : 0, good = u => fine(u) && !wait(u);
    const current = pinned && pinned !== cut && pinned || names.find(good) || names.find(fine) || null, trialS = left(), used = config.esp32 || {};
    return { product: "segap-p4", version, model: "DFRobot FireBeetle 2 ESP32-P4", name: "segap-p4-0001", uptimeS: Math.floor((Date.now() - started) / 1000), timeMs: current ? Date.now() : null, online: !!current, uplink: current, safeMode: safe ? 1 : 0, lastStart: "restart", remote,
      uplinks: names.map((name, i) => { const ok = fine(name), id = name.slice(4); return { name, label: name === "wifi" ? "Wi-Fi" : config.usbLinks.find(l => l.id === id)?.name || name, state: name === current ? "ACTIVE" : ok ? "STANDBY" : "FAILED", up: ok, internet: ok || null, current: name === current, pinned: name === pinned,
        ip: ok ? "192.168.17" + i + ".2" : null, gateway: null, metric: 10 * (i + 1), rttMs: ok ? 21 + i * 9 : 0, sinceS: 840, backInS: name === current ? 0 : wait(name), rx: 1234567, tx: 234567, problem: ok ? null : name === cut ? "No answer from the internet" : name === "wifi" ? config.esp32.wifi?.length ? "Wrong password for Office" : null : "No answer from the board", ...(name === "wifi" ? { ssid: config.esp32.wifi?.[0]?.ssid || "", rssi: -58 } : {}) }; }),
      hotspot: { state: stopped ? "STOPPED" : "RUNNING", reason: stopped ? "Stopped by hand" : null, ssid: config.ssid, channel: config.channel || 6, ip: config.groups[0].gateway, clients: stopped ? [] : clients() },
      radio: { state: "UP", ...(scenario === "c5" ? { chip: "ESP32-C5", bands: ["2g", "5g"], nets: 8 } : { chip: "ESP32-C6", bands: ["2g"], nets: 1 }), version: "2.13.1", fw: fw() }, things: { espnow: { mode: mode(), state: espnow().state, why: null }, devices: things.filter(d => d.listed).length, silent: things.filter(d => d.silent).length },
      updates: (({ auto, github, radio }) => ({ auto: auto.mode, newer: github.newer, from: "github", radioNeeded: radio.needed, blocked: auto.blocked, last }))(updates()), segments: segments(), ports: ["eth", "usbeth", "usbport"].filter(p => config.groups.some(g => onOf(g).includes(p)) || used.uplinks?.includes(p) && (p !== "eth" || used.eth?.module)).map(name => ({ name, model: name === "eth" ? "W5500" : "RTL8153", present: true, up: true, role: used.uplinks?.includes(name) ? "WAN" : "LAN", mbit: 100, ip: "192.168.50.7", problem: null })),
      usbPort: { state: { boards: "BOARDS", network: "WAITING" }[used.usbPort?.use] || "CONSOLE", why: null }, ethernet: used.eth?.module ? { state: "RUNNING", model: "W5500", why: null } : { state: "OFF", model: null, why: null }, boards: bs,
      tailscale: enrolled ? { state: "Running", ip: "100.64.0.7", name: "segap-p4-0001.example.ts.net", hostname: "segap-p4-0001", error: null } : { state: "NoState", ip: null, name: "", hostname: "", error: null },
      server: enrolled ? { state: "CONNECTED", message: "", name: "Test server", url: "https://server.example.ts.net", enrolled } : { state: "OFF", message: "", name: "", url: "", enrolled },
      notOn: [(used.usbPort?.use || "console") === "console" && "usbPort", !used.eth?.module && "eth", (used.gps?.mode || "off") === "off" && "gps", !used.storage?.enabled && "storage", build && mode() === "off" && "espnow"].filter(Boolean),
      location: rich ? { lat: 52.5163, lon: 13.3777, accM: 6, ageS: 2, source: "board", serial: SERIAL(4) } : null, gps: { state: used.gps?.mode && used.gps.mode !== "off" ? "looking" : "off" },
      card: used.storage?.enabled ? { state: card, name: "SEGAP", totalMB: 29810, freeMB: 28904, error: null } : { state: "OFF", name: "", totalMB: 0, freeMB: 0, error: null },
      config: { rev: rev(), trialS, trialBy: trialS ? "page" : null, steps: before && Date.now() < stepsEnd ? ["NET", "BOARDS", JSON.stringify(before.esp32.espnow) !== JSON.stringify(config.esp32.espnow) && "RADIO"].filter(Boolean) : [] }, update: { what: "device", build: 0, state: "NONE", version: "", done: 0, size: 0, message: "", trial: firmware },
      crash: crashed ? { task: "sg_usb", version: "0.2.1-901", elfSha: "0123456789abcdef", pc: "0x4ff01234", reason: "assert failed: x (RA 0x4ff05678)", size: 41000 } : null, memory: { internalFree: 133000, internalMin: 101000, psramFree: 27500000 },
      warnings: scenario === "trouble" ? ["The hotspot's addresses 10.192.8.0/24 are also used by the Wi-Fi network Office. Change the hotspot's addresses."] : [] };
  };
  // What a HaLowRouter answers to /api/clients (1.10.2), cut down to what the map uses: units and devices name each other by name
  const mac = n => "0e:5e:a1:00:00:" + n;
  const unit = (name, n, ip, parent, ifs, more) => ({ name, ip, mac: mac(n), parent, gw: "", fw: "1.10.2", self: false, age_s: 3, up_rssi: parent ? -58 : null, up_rtt_ms: parent ? 9 : null, up_loss: parent ? 0 : null, up_age_s: 2, uptime_s: 190000, ifs, ...more });
  const device = (n, ip, host, iface, unitName, more) => ({ mac: "0e:5e:a1:00:02:" + n, ip, iface, host, rssi: iface === "eth" ? null : -63, noise: null, state: null, aid: null, unit: unitName, kind: "client", dhcp: true, active: true, last_seen_s: 4, lease_s: 3000, local: true, rtt_ms: 8, loss: 0, ...more });
  const lists = {
    1: self => [[unit(self, "01", "192.168.171.1", "Barn", [["halow", "sta", true], ["usb", "lan", true]]), unit("Barn", "77", "192.168.150.1", "", [["halow", "ap", true], ["eth", "wan", true]])], []],
    2: self => [[unit(self, "02", "10.48.2.2", "", [["halow", "ap", true], ["wifi", "ap", true], ["usb", "wan", true]]), unit("Gate", "81", "10.192.15.130", self, [["halow", "sta", true], ["eth", "lan", true]], { battery: 71, gps: { state: "fix", sats: 9 } })],
      [device("01", "10.192.15.200", "laptop", "wifi", self), device("02", "192.168.110.20", "camera-gate", "eth", "Gate")]],
    3: self => [[unit(self, "03", "10.48.3.2", "", [["wifi", "ap", true], ["usb", "wan", true]])], [device("03", "10.192.9.100", "camera-1", "wifi", self), device("04", "10.192.9.101", "camera-2", "wifi", self, { rtt_ms: null, loss: 100 })]],
    4: self => [[unit(self, "04", "192.168.174.1", "", [["eth", "wan", true], ["usb", "lan", true]], { gps: { state: "fix", sats: 11 } })], []],
  };
  const boardClients = b => { const [units, devices] = lists[b.serial.slice(-1)](b.name); units[0].self = true; return { self: b.name, share: true, units, devices }; };
  const map = () => { const s = state(); return { me: { name: s.name, ip: config.groups[0].gateway, uptimeS: s.uptimeS, gps: { state: "off" }, ifs: [["wifi", "apsta", true]] }, uplink: s.uplink, networks: config.groups.map(g => ({ id: g.id, name: g.name, gateway: g.gateway, on: onOf(g) })),
    clients: s.hotspot.clients.map(({ hostname, ...x }, i) => ({ ...x, host: hostname, on: "radio0", net: "g1", band: "2g", rttMs: i % 5 === 4 ? null : 4 + i, loss: i % 5 === 4 ? 100 : 0, ageS: 0, rx: 45678 * (i + 1), tx: 1234567 * (i + 1) })),
    boards: s.boards.map(b => { const i = Number(b.serial.slice(-1)), l = linkOf(b.serial); return { serial: b.serial, linkId: b.linkId, name: b.name, ip: b.ip, state: b.state, error: b.error, role: l?.mode === "PHONE_ROUTER" ? "lan" : up(l) ? "wan" : "off", uplink: s.uplinks.find(u => u.name === "usb:" + b.linkId)?.state.toLowerCase() || null, ownMac: "0a:5e:a1:00:00:0" + i,
      rttMs: 3, loss: 0, statusAgeS: 2, halow: b.halow, on: s.segments.filter(x => x.on.endsWith(":" + b.linkId)).map(({ on, net, channel, up }) => ({ on, net, channel, up })), clientsAgeS: 2, clients: boardClients(b) }; }) }; };
  const boardConfig = { sys: { hostname: "rc32-a", tz: "UTC0", ntp: "pool.ntp.org", mdns: true, remote_admin: false, share_clients: true, auto_update: false, update_hour: 3 }, wan: { order: ["eth", "halow", "wifi"] }, eth: { mode: "off" }, wifi: { mode: "ap", ap_ssid: "SegAP", sta_ssid: "", sta_pass: "", sta_pass_set: false },
    halow: { mode: "ap", region: "US", tx_power_dbm: 22, max_stas: 8, ap_isolate: false, beacon_tu: 100, dtim: 1, failback: true, fail_s: 40 }, gps: { enabled: true, set_clock: true }, usb: { mode: "wan" } };
  const fail = (status, code, message, problems) => ({ status, body: { error: { code, message, ...(problems ? { problems } : {}) } } });
  const login = () => { session = Array.from(crypto.getRandomValues(new Uint8Array(32)), x => x.toString(16).padStart(2, "0")).join(""); return { cookie: `segap=${session}; Path=/; HttpOnly; SameSite=Strict`, body: {} }; };
  const scan = () => ({ state: since("scan", 1500), networks: since("scan", 1500) === "done" ? [{ ssid: "Office", rssi: -51, channel: 6, open: false }, { ssid: "<img src=x onerror=alert(1)>", rssi: -64, channel: 1, open: false }, { ssid: "Guests with a rather long name 1", rssi: -70, channel: 11, open: true }] : [] });
  const survey = () => ({ state: since("survey", 2000), channels: since("survey", 2000) === "done" ? [1, 6, 11].map(ch => ({ channel: ch, networks: ch % 4, strongest: -60, best: ch === 11 })) : [] });
  const masked = () => { const c = clone(config); for (const g of c.groups) g.password = MASK; return c; };
  const unmask = c => { for (const g of c.groups || []) if (g.password === MASK) g.password = config.groups.find(x => x.id === g.id)?.password; return c; };
  // A few of the device's refusals, in its words; all of them are in components/segap/CONFIG.md
  const problems = c => {
    const out = [], seen = {};
    for (const g of c.groups.filter(x => x.enabled !== false)) for (const on of onOf(g)) { if (seen[on]) out.push(`${seen[on]} and ${g.name} are both on ${on}: one radio or port carries one network`); seen[on] = g.name; if ((c.esp32?.uplinks || []).includes(on)) out.push(`${g.name}: ${on} is an uplink: take it out of the uplinks first`); }
    for (const g of c.groups) if (!g.name) out.push(`${g.id}: Name is empty`); else if ((g.password || "").length < 8) out.push(g.name + ": Password must be at least 8 characters");
    if ((c.esp32?.espnow?.mode || "off") !== "off" && (c.bands || []).includes("5g") && c.groups.some(g => g.enabled !== false && onOf(g).includes("radio0"))) out.push("ESP-NOW needs 2.4 GHz: choose 2.4 GHz for the hotspot, or switch ESP-NOW off");
    if (c.esp32?.uplinks && !c.esp32.uplinks.length) out.push("Uplinks: name at least one");
    return out;
  };

  // method and path as in API.md; q: the query
  function call(what, q = {}, b = {}, cookie = "") {
    const inside = session && cookie.includes("segap=" + session);
    if (what === "GET session") return { body: { setup: !password, admitted: scenario !== "away" || !!password, loggedIn: !!inside, product: "segap-p4", name: "segap-p4-0001", ...(password ? {} : { hotspot: config.ssid, address: "192.168.4.1" }) } };
    if (what === "POST login") return ++wrong > 6 ? fail(429, "rate_limited", "Too many wrong passwords. Try again in 10 seconds.") : b.password === password ? (wrong = 0, login()) : fail(401, "wrong_password", "Wrong password");
    if (what === "POST password") { if (password && b.old !== password) return fail(401, "wrong_password", "Wrong password"); password = b.password; return login(); }
    if (!inside) return fail(401, password ? "login" : "setup", password ? "Log in first" : "Choose a password first");
    const mem = (free, lowest, largest) => ({ free, lowest, largest });
    switch (what) {
      case "POST logout": session = null; return { body: {} };
      case "GET status": return { body: state() };
      case "GET config": left(); return { body: { rev: rev(), config: masked() } };
      case "PUT config": { left(); if (b.baseRev !== rev()) return fail(409, "conflict", "The settings were changed meanwhile. Load them again and repeat your change."); puts.push(b.config); const next = unmask(clone(b.config)), p = problems(next); return p.length ? fail(400, "invalid", p[0], p) : change(next); }
      case "POST settings/keep": if (Date.now() < stepsEnd) return fail(409, "busy", "Not everything has followed the change yet. Wait until the list above is done."); before = null; return { body: {} };
      case "POST settings/revert": if (before) { config = before; before = null; n++; } return { body: {} };
      case "POST profile": return edit(c => { c.activeProfile = b.id; const { id, name, radios, ...rest } = c.profiles.find(p => p.id === b.id); Object.assign(c, rest); });
      case "POST network": return edit(c => { c.groups.find(g => g.id === b.id).enabled = b.on; });
      case "POST network/password": return b.pagePassword === password ? { body: { password: config.groups.find(g => g.id === b.id)?.password } } : fail(401, "wrong_password", "Wrong password");
      case "POST hotspot/state": stopped = !b.on; return { body: { state: stopped ? "STOPPED" : "RUNNING" } };
      case "GET uplinks": return { body: { pinned, uplinks: state().uplinks } };
      case "POST uplink/use": pinned = b.name === "auto" ? null : b.name; return { body: {} };
      case "GET channels": return { body: { channels: q.band === "5g" ? [36, 40, 44, 48, 149, 153, 157, 161, 165] : Array.from({ length: 11 }, (_, i) => i + 1), survey: survey() } };
      case "POST channels/survey": times.survey = Date.now(); return { status: 202, body: { state: "running" } };
      case "GET map": return { body: map() };
      case "POST wifi/scan": times.scan = Date.now(); return { status: 202, body: scan() };
      case "GET wifi/scan": return { body: scan() };
      case "POST wifi": return b.password && b.password.length < 8 ? fail(400, "invalid", `Wi-Fi ${b.ssid}: Password must be at least 8 characters`) : edit(c => { c.esp32.wifi = [...(c.esp32.wifi || []).filter(w => w.ssid !== b.ssid), { ssid: b.ssid, password: b.password ? MASK : "" }]; });
      case "POST wifi/forget": return edit(c => { c.esp32.wifi = c.esp32.wifi.filter(w => w.ssid !== b.ssid); });
      case "POST enroll": enrolled = true; return { body: {} };
      case "POST enroll/forget": enrolled = false; return { body: {} };
      case "GET board/config": return q.serial === refused ? fail(403, "forbidden", "The board refuses the login") : { body: { rev: "0011223344556677", config: clone(boardConfig), owns: boards().find(x => x.serial === q.serial)?.owns || [] } };
      case "POST board/config": times.set = Date.now(); for (const [k, v] of Object.entries(b.changes)) Object.assign(boardConfig[k], v); return { status: 202, body: { state: "running" } };
      case "GET board/config/state": return { body: { state: since("set", 2000), message: "" } };
      case "POST board/login-read": case "POST board/password": times.job = Date.now(); refused = ""; return { status: 202, body: { state: "running", serial: b.serial } };
      case "GET board/job": return { body: { state: since("job", 1500), serial: SERIAL(2) } };
      case "POST board/try-again": failed = ""; return { body: {} };
      case "POST board/login": refused = ""; return { body: {} };
      case "POST board/halow-scan": return twice("halow", 1500, { results: [{ ssid: "Field", bssid: "0e:5e:a1:00:00:77", rssi: -61, noise: -98, channel: 28, security: "SAE" }, { ssid: "Field", bssid: "0e:5e:a1:00:00:78", rssi: -80, noise: -98, channel: 44, security: "SAE" }] });
      case "GET board/halow-channels": return twice("list", 600, { channels: [[8, 4], [16, 4], [24, 4], [32, 4], [40, 4], [48, 4], [12, 8], [28, 8], [44, 8]].map(([ch, bw]) => ({ ch, bw, freq_khz: 902000 + ch * 500, eirp: 30, duty: 100 })) });
      case "GET board/firmware": return { body: { installed: "1.10.2", board: "rc32", state: "idle", latest: times.fw ? "1.11.0" : "", newer: !!times.fw, error: "", installing: "", pending_verify: false } };
      case "POST board/firmware": times.fw = Date.now(); return { body: { installed: "1.10.2", board: "rc32", state: b.do === "check" ? "checking" : "downloading", latest: "", newer: false, error: "", installing: b.version || "", pending_verify: false } };
      case "POST usb/console-computer": return { body: { computer: scenario === "trouble" } };
      case "GET gps/raw": return { body: { lines: ["$GNGGA,120000.00,5230.978,N,01322.662,E,1,09,0.9,34.0,M,,M,,*5A"] } };
      case "POST card/mount": card = "READY"; return { body: {} };
      case "POST card/eject": card = "EJECTED"; return { body: {} };
      case "GET card/files": return { body: { files: (q.dir === "logs" ? files : q.dir === "track" ? [["2027-01-01.csv", 4321]] : []).map(([name, size]) => ({ name, size, time: 1798761600 })), more: false } };
      case "GET card/file": return { text: "a pretended file" };
      case "POST card/delete": files = files.filter(f => "logs/" + f[0] !== b.path); return { body: {} };
      case "GET things": return { body: listThings() };
      case "POST things/pair": pairEnd = Date.now() + b.seconds * 1000; return { body: {} };
      case "POST things/add": { const d = things.find(x => x.id === b.id), more = { name: b.name, listed: true, format: b.format || "raw", fields: b.fields || "" }; if (d) Object.assign(d, more); else things.push({ ...thing(0, b.name), ...more, id: b.id, key: false, secure: false, heard: 0, lost: 0, rssi: 0, ageS: null }); return { body: {} }; }
      case "POST things/key": if (b.key && !/^[0-9a-f]{32}$/i.test(b.key)) return fail(400, "invalid", "A key has 32 hex digits"); if (b.id === "client") clientKey = !!b.key; else things.find(x => x.id === b.id).key = !!b.key; return { body: {} };
      case "POST things/set": case "POST things/send": case "POST things/forget": {
        const { id, ...rest } = b, d = things.find(x => x.id === id);
        if (!d) return fail(503, "unavailable", "There is no such device");
        if (what.endsWith("set")) Object.assign(d, rest);
        else if (what.endsWith("forget")) things = things.filter(x => x !== d);
        else if (d.format !== "segap") return fail(503, "unavailable", "Only devices with the format segap can be switched");
        else { let v = d.values.find(x => x.name === b.name); if (!v) d.values.push(v = value(b.name)); Object.assign(v, { value: b.value, at: Date.now() }); }
        return { body: {} };
      }
      case "GET radio": return { body: { ...state().radio, lane: { state: fw().lane, version: 1, starts: 1, sent: 420, received: 1630, lostOut: 0, lostIn: 0, echoUs: 900 }, memory: build ? { free: 92000, lowest: 71000, block: 43000 } : null, channel: build ? 6 : null, uptimeS: build ? 3900 : null } };
      case "POST radio/echo": return build ? { body: { sent: 100, received: 100, damaged: 0, minUs: 610, avgUs: 890, maxUs: 2400 } } : fail(503, "unavailable", "The radio needs new firmware");
      case "GET updates": return { body: updates() };
      case "POST updates/check": case "POST updates/install": progress(); if (job) return fail(409, "busy", "Something else is under way. Try again in a moment."); job = { at: Date.now(), source: b.source, check: what.endsWith("check"), what: b.what, version: b.what === "radio" ? "2.13.1" : b.version || NEWEST }; return { status: 202, body: {} };
      case "POST updates/server": serverAllowed = !!b.on; return { body: {} };
      case "POST ping": times.ping = Date.now(); times.target = b.target; return { status: 202, body: { state: "running", target: b.target } };
      case "GET ping": return { body: { state: since("ping", 1000), target: times.target, sent: 4, received: String(times.target).startsWith("0") ? 0 : 4, avgMs: 23.4 } };
      case "GET diagnostics": return { body: { memory: { internal: mem(90112, 71000, 31744), dma: mem(54000, 41000, 31744), extra: mem(27500000, 27100000, 26000000) }, sockets: { used: 14, most: 48 }, lastStart: "restart", radioFirmware: "2.13.1", stacks: ["segap", "sg_net", "sg_usb", "sg_web", "httpd"].map((task, i) => ({ task, neverUsed: 5000 - i * 830 })) } };
      case "GET log": return { text: Array.from({ length: 40 }, (_, i) => `2026-12-29 18:00:${String(i).padStart(2, "0")} ${i % 9 ? "I" : "W"} net: line ${i} about something that happened on this device, long enough to wrap on a phone`).join("\n") + "\n" };
      case "POST console": if (b.line === "safe off" && b.dangerous) safe = false; return !b.line ? fail(400, "invalid", "Type a command") : /^(restart|safe|crash (panic|hang))/.test(b.line) && !b.dangerous ? fail(403, "forbidden", "This command can interrupt the device: send it with \"dangerous\"")
        : { body: { output: "> " + b.line + "\n" + Array.from({ length: 30 }, (_, i) => `sg_task${i}   ${(30 - i) / 10} %  prio 5  stack ${i * 100}`).join("\n") + "\n" } };
      case "GET crash": return { text: "a pretended dump" };
      case "POST crash/erase": crashed = false; return { body: {} };
      case "POST remote": remote = !!b.on; return { body: {} };
      case "POST firmware": return { body: { what: "device", version: "0.4.0-2", restarting: true } };
      case "POST firmware/keep": firmware = false; return { body: {} };
      case "POST restart": started = Date.now(); return { body: {} };
      case "POST reset": case "POST ethernet/look": case "POST gps/look": case "POST card/format": case "POST board/clear": case "POST board/restart": return { body: {} };
    }
    return fail(404, "unavailable", "There is no such call");
  }
  const save = () => ({ password, session, config, n, before, trialEnd, stepsEnd, enrolled, wrong, stopped, pinned, remote, crashed, firmware, card, refused, failed, files, started, safe, cut, back, version, build, things, pairEnd, clientKey, serverAllowed, job, looked, last, times, boardConfig });
  if (kept) {
    ({ password, session, config, n, before, trialEnd, stepsEnd, enrolled, wrong, stopped, pinned, remote, crashed, firmware, card, refused, failed, files, started, safe, cut, back, version, build, things, pairEnd, clientKey, serverAllowed, job, looked, last } = kept);
    Object.assign(times, kept.times); Object.assign(boardConfig, kept.boardConfig);
  }
  // Takes the internet from an uplink, or gives it back (null): then it takes over again after the time in the settings
  const cutUplink = name => { back = !name && cut ? { name: cut, at: Date.now() + (config.esp32.uplinkFailbackS ?? 60) * 1000 } : null; cut = name; };
  return { call, state, puts, save, cutUplink, get config() { return config; } };
}
module.exports = { make, clone, MASK };
