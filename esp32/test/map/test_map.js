// node test/map/test_map.js: the network map (page/map.js). The cases are those of the Android app's NetworkMapTest and NetworkMapDrawTest
// and of HaLowRouter's clients_table_test, as far as they fit this device, and its own.
"use strict";
const assert = require("assert"), fs = require("fs"), path = require("path"), { document, Node_ } = require("./dom.js");
Object.assign(globalThis, { document, innerHeight: 800 });
const page = path.join(__dirname, "..", "..", "components", "segap_web", "page");
const M = require(path.join(page, "map.js")), { NOW, unit, dev, list, board, client, answer, rig } = require("./data.js");
const same = assert.deepStrictEqual, is = assert.strictEqual, ok = assert.ok;

let tests = 0, failed = 0;
const test = (name, f) => { try { f(); tests++; } catch (e) { failed++; console.error(`FAILED: ${name}: ${e.stack.split("\n    at ").slice(0, 3).join("\n    at ")}`); } };
const build = (a, late = 0) => { const m = M.buildMap({ ...a, at: NOW - late * 1000 }, NOW); m.at = id => m.nodes.find(n => n.id === id); m.to = id => m.links.find(l => l.to === id && !l.extra); m.cross = m.links.filter(l => l.extra); return m; };
const U = (name, serial = 1) => `unit:0E5EA100000${serial}/${name}`, B = n => `board:0E5EA100000${n}`;
function checkLayout(m) {           // everything drawn once, nothing over another box, no line through a box that isn't its own
  const l = M.layoutMap(m), ids = m.nodes.map(n => n.id), boxes = Object.entries(l.box);
  same([...l.order].sort(), [...ids].sort());
  same(Object.keys(l.box).sort(), [...ids].sort());
  for (const [id, b] of boxes) {
    ok(b.x >= 0 && b.y >= 0 && b.x + b.w <= l.width && b.y + b.h <= l.height, id + " is outside");
    for (const [o, c] of boxes) ok(o === id || b.x >= c.x + c.w || c.x >= b.x + b.w || b.y >= c.y + c.h || c.y >= b.y + b.h, `${id} and ${o} overlap`);
  }
  for (const p of l.path) {
    ok(/^M[\d. ]+([VH][\d.]+)+$/.test(p.d), p.d);
    let [x, y] = p.d.match(/^M(\S+) ([^VH]+)/).slice(1).map(Number);
    for (const [, c, v] of p.d.matchAll(/([VH])([\d.]+)/g)) {
      const nx = c === "H" ? +v : x, ny = c === "V" ? +v : y;
      for (const [id, b] of boxes) ok(Math.max(x, nx) <= b.x || Math.min(x, nx) >= b.x + b.w || Math.max(y, ny) <= b.y || Math.min(y, ny) >= b.y + b.h, `a line crosses ${id}`);
      x = nx; y = ny;
    }
  }
  return l;
}
const structure = l => JSON.stringify([l.width, l.height, l.box, l.order, l.path.map(p => [p.d, p.medium, p.to, p.x, p.y])]);

test("one board", () => {
  const k = list("a", [unit("a", { ip: "10.48.1.2" }), unit("b", { ip: "192.168.150.100", mac: "02:5E:A1:00:00:0B", parent: "a" })],
    [dev("02:5E:A1:00:00:0B", "a", { host: "b", kind: "router", rssi: -16 }), dev("02:BB:00:00:00:01", "b", { iface: "usb", host: "tab" }), dev("02:5E:A1:00:00:F1", "a", { iface: "usb", host: "segap-p4-0001" })]);
  const m = build(answer([board(1, k)], [client(1)]));
  same(m.nodes.map(n => n.id), ["inet", "me", "dev:02:aa:00:00:00:01", B(1), U("b"), "dev:02:bb:00:00:00:01"]);
  same(m.at("inet").lines, ["via Wi-Fi"]);
  same(m.at("me").lines, ["10.192.8.1", "this device"]);
  same(m.at("dev:02:aa:00:00:00:01").lines, ["10.192.8.101", "Wi-Fi 2.4 GHz · Home", "-50 dBm"]);
  const a = m.at(B(1)), b = m.at(U("b"));
  same([a.title, a.ip, a.parent, a.medium, a.fw], ["RC32 1", "10.48.1.2", "me", "usb", "1.10.2"]);
  same([b.parent, b.medium, b.ip, b.via, b.upstream], [B(1), "halow", "192.168.150.100", "a", false]);
  is(m.to(U("b")).text, "—/-16 dBm");
  is(m.at("dev:02:bb:00:00:00:01").parent, U("b"));
  is(m.at("dev:02:5e:a1:00:00:0b"), undefined);         // a link, not a device
  same(m.notes, []);
  checkLayout(m);
});

test("the rig: which boards give internet, which are access points", () => {
  const m = build(rig());
  same([1, 2, 3, 4].map(n => m.at(B(n)).lines[1]), ["USB · hotspot 3 + HaLow", "USB · hotspot 9 + HaLow", "USB · internet, in use", "USB · internet, standby"]);
  same(m.at("inet").lines, ["via RC32 3"]);
  is(m.to("me").medium, "usb");
  // The access point above both internet boards: once, below the first, with a link of its own to the second
  const base = m.at(U("rc32-0009", 3));
  same([base.parent, base.upstream, base.lines[1], base.via], [B(3), true, "HaLow · upstream", ""]);
  is(m.nodes.filter(n => n.title === "rc32-0009").length, 1);
  same(m.cross.map(l => [l.from, l.to, l.medium, l.text, l.level]), [[U("rc32-0009", 3), B(4), "halow", "-84/-82 dBm · 230 ms · 20% loss", "warn"]]);
  is(m.to(base.id).text, "-63/-61 dBm · 12 ms");
  is(m.at("dev:02:cc:00:00:00:01").parent, base.id);
  // Devices on a board's radios, with their network
  is(m.at("dev:02:bb:00:00:00:01").lines[1], "Wi-Fi 2.4 GHz · Home");
  is(m.at("dev:02:bb:00:00:00:03").lines[1], "HaLow · Cameras");
  is(m.at("dev:02:bb:00:00:00:02").lines[2], "-71 dBm · no reply");
  is(m.at("dev:02:aa:00:00:00:03").lines[1], "USB · Cameras");
  ok(!m.nodes.some(n => n.kind === "dev" && n.title === "segap-p4-0001"), "this device isn't its own child");
  const l = checkLayout(m), line = l.path.find(p => p.extra), a = l.box[base.id], b = l.box[B(4)];
  ok(line.d.startsWith(`M${b.x + 14} ${b.y + 76}`) && line.d.endsWith(`H${a.x + 152}`), "drawn down to the access point");
});

test("jobs of boards", () => {
  const job = x => build(answer([board(1, null, x)])).at(B(1)).detail;
  is(job({ role: "wan", uplink: "failed" }), "internet, failed");
  is(job({ role: "wan" }), "internet, down");
  is(job({ role: "off", halow: { mode: "off" } }), "not used");
  is(job({ on: [{ on: "wifi:u1", net: "g1", channel: 11 }], halow: { mode: "off" } }), "hotspot, channel 11");
  is(job({ on: [{ on: "wifi:u1", net: "g1", channel: 0 }], halow: null }), "hotspot");
  is(job({ halow: { mode: "mesh_gw" } }), "mesh gateway");
  is(job({ halow: { mode: "mesh_point" } }), "mesh point");
  is(job({ halow: { mode: "off" } }), "gets internet");
  is(job({ state: "BUSY" }), "restarting");
});

test("a board that is a HaLow client: its access point hangs below it", () => {
  const remote = unit("remote", { ip: "192.168.150.100", parent: "base", mac: "02:5e:a1:00:00:01" }), entry = dev("02:5e:a1:00:00:01", "base", { host: "remote", kind: "router", local: false, rssi: -58 });
  const sta = { role: "wan", halow: { mode: "sta", up: true, rssi: -70 } };
  const at = (r, e = entry, x = {}) => build(answer([board(1, list("remote", [r, unit("base", { ip: "192.168.1.57" })], [e, dev("02:bb:00:00:00:01", "base", { iface: "eth", host: "nas", local: false })]), { ...sta, ...x })]));
  const m = at(remote), base = m.at(U("base"));
  same([base.parent, base.upstream, base.ip, base.mac, base.via], [B(1), true, "192.168.1.57", null, ""]);      // never its client's address
  is(m.to(base.id).text, "-70/-58 dBm");                // old firmware: the client's side from the board's status
  is(at(remote, entry, { statusAgeS: 40 }).to(base.id).text, "—/-58 dBm");
  const newer = { ...remote, up_rssi: -66, up_rtt_ms: 12, up_loss: 100, up_age_s: 1 }, n = at(newer).to(base.id);
  same([n.text, n.level, n.stat.by], ["-66/-58 dBm · no reply", "bad", "remote"]);
  same([at(newer, { ...entry, rtt_ms: 7, loss: 0 }).to(base.id)].map(l => [l.ping, l.stat.by, l.level]), [["7 ms", "base", ""]]);   // the access point's ping first
  is(m.at("dev:02:bb:00:00:00:01").parent, base.id);
  ok(M.mapText(at(newer), base.id).includes("Router of: RC32 1") && M.mapText(at(newer), base.id).includes("Signal at base: -58 dBm\nSignal at RC32 1: -66 dBm"));
  checkLayout(m);
  // the router has no address of its own, or no record at all
  const bare = build(answer([board(1, list("remote", [remote, unit("base", { ip: "0.0.0.0", mac: "02:AA:AA:AA:AA:AA" })], [entry]), sta)])).at(U("base"));
  same([bare.ip, bare.mac, bare.lines[0]], [null, "02:aa:aa:aa:aa:aa", "address not known"]);
  const gw = build(answer([board(1, list("mp", [unit("mp", { parent: "gw" })]), { halow: { mode: "mesh_point" } })]));
  same([gw.at(U("gw")).parent, gw.at(U("gw")).upstream, gw.at(U("gw")).medium], [B(1), true, "mesh"]);
});

test("a board that hasn't answered", () => {
  const at = x => build(answer([board(1, null, x)])).at(B(1));
  let n = at({ state: "ERROR", error: "wrong RC32 password" });
  same([n.ip, n.parent, n.mark, n.note, n.lines[1]], ["10.48.1.2", "me", "bad", "Wrong RC32 password. Page USB, this board: enter its login.", "USB · has a problem"]);
  is(at({}).note, "Waiting for the board's list of devices.");
  is(at({ state: "NO_LEASE" }).mark, "bad");
  ok(/Page USB/.test(at({ state: "CONSOLE" }).note));
  is(at({ state: "OFF" }).mark, "old");
  checkLayout(build(answer([board(1, null)])));
});

const pair = (x = {}, ya = {}, yb = {}) => {             // B is a HaLow client of A, both on USB
  const units = [unit("a", { ip: "10.48.1.2" }), unit("b", { ip: "192.168.150.100", parent: "a", mac: "02:5e:a1:00:00:0b", ...x.b })];
  const e = dev("02:5e:a1:00:00:0b", "a", { host: "b", kind: "router", rssi: -58, ...x.e }), laptop = dev("02:cc:00:00:00:01", "a", { iface: "wifi", host: "laptop", rssi: -80, rtt_ms: 40, loss: 0 });
  return [board(1, list("a", units, [e, laptop]), ya), board(2, list("b", units, [{ ...e, local: false, ...x.eb }, { ...laptop, local: false, rssi: -50, rtt_ms: 3, ...x.lb }]), yb)];
};
test("two boards in one HaLow network: cross link", () => {
  const m = build(answer(pair({ b: { up_rssi: -61, up_rtt_ms: 9, up_loss: 0, up_age_s: 1 }, e: { rtt_ms: 4, loss: 0 } })));
  same([m.at(B(1)).parent, m.at(B(2)).parent], ["me", "me"]);
  is(m.nodes.filter(n => n.title === "laptop").length, 1);
  same(m.cross.map(l => [l.from, l.to, l.medium, l.text, l.stat.by]), [[B(1), B(2), "halow", "-61/-58 dBm · 4 ms", "a"]]);
  is(m.to(B(2)).text, "");                              // USB has no signal
  const l = checkLayout(m), p = l.path.filter(x => x.extra), a = l.box[B(1)], b = l.box[B(2)];
  is(p.length, 1);
  is(p[0].d, `M${a.x + 138} ${a.y + 76}V${a.y + 79}H${b.x + 14}V${b.y + 76}`);
  is(p[0].label, "-61/-58 dBm · 4 ms");
  const t = M.mapText(m, B(2));
  ok(t.includes("HaLow link to: RC32 1\nPing: 4 ms · from a\nSignal at RC32 1: -58 dBm\nSignal at RC32 2: -61 dBm"), t);
  ok(M.mapText(m, B(1)).includes("HaLow link to: RC32 2"));
  ok(M.mapTable(m, l.order).split("\n").includes("RC32 2 to RC32 1\t\t\tHaLow\tRC32 1\t4\t0\ta\t-58\t-61"));
  ok(build(answer(pair())).cross[0].text === "—/-58 dBm");
});

test("a fresh answer wins over an old one", () => {
  const old = { clientsAgeS: 40, statusAgeS: 40 }, x = { e: { rssi: -70, rtt_ms: 30, loss: 0 }, eb: { rssi: -50, rtt_ms: 3, loss: 0 } };
  let m = build(answer(pair(x, old)));
  is(m.at("dev:02:cc:00:00:00:01").lines[2], "-50 dBm · 3 ms");
  is(m.cross[0].text, "—/-50 dBm · 3 ms");
  ok(/hasn't answered for 40 s/.test(m.at(B(1)).note));
  is(build(answer(pair({ ...x, lb: { active: false } }, old))).at("dev:02:cc:00:00:00:01").mark, "old");      // B says it left: A's old word doesn't bring it back
  m = build(answer(pair(x, old, old)));
  same([m.at("dev:02:cc:00:00:00:01").lines[2], m.at("dev:02:cc:00:00:00:01").mark, m.cross[0].text], ["", "old", ""]);
});

test("three boards: no line past a box between, lanes", () => {
  const units = ["a", "b", "c"].map((n, i) => unit(n, i ? { parent: "a", mac: "02:5e:a1:00:00:0" + n } : {})), ds = units.slice(1).map(u => dev(u.mac, "a", { host: u.name, kind: "router", rssi: -60 }));
  const some = (u, n) => Array.from({ length: n }, (_, i) => dev(`02:dd:00:00:0${n}:0${i}`, u, { iface: "wifi" }));
  const m = build(answer(units.map((u, i) => board(i + 1, list(u.name, units, [...ds, ...some("a", 2), ...some("b", 3), ...some("c", 1)]))), [client(1), client(2)]));
  same(m.cross.map(l => l.to), [B(2), B(3)]);
  same(checkLayout(m).path.filter(p => p.extra).map(p => p.to), [B(2)]);
  // made up: each the other's client, one over two rows
  const node = (id, parent) => ({ id, kind: "unit", title: id, lines: [], parent, medium: "usb" }), x = (from, to) => ({ from, to, medium: "halow", text: "", level: "", extra: true });
  const l = M.layoutMap({ nodes: [{ ...node("inet"), kind: "inet" }, { ...node("me", "inet"), kind: "me" }, node("a", "me"), node("b", "me"), node("x", "me"), node("d", "x")], links: [x("b", "a"), x("a", "b"), x("a", "x"), x("b", "d")], notes: [] });
  const lines = l.path.filter(p => p.extra && p.to !== "d").map(p => p.d.match(/[\d.]+/g).map(Number)), y = l.box.a.y + 76;
  same(lines.map(d => d[2]), [y + 3, y + 6]);
  ok(lines[1][0] < lines[0][0] && lines[1][3] > lines[0][3]);
});

test("a mesh with two gateways", () => {
  // both list mesh point c; the other gateway's entry is fresher, the link is still its parent's
  const c = "02:5e:a1:00:00:0c", k = list("g1", [unit("g1"), unit("g2", { ip: "192.168.1.80" }), unit("c", { parent: "g1", mac: c })], [
    dev(c, "g2", { host: "c", kind: "router", local: false, rssi: -70, rtt_ms: 9, loss: 0 }), dev(c, "g1", { host: "c", kind: "router", rssi: -62, rtt_ms: 5, loss: 0, last_seen_s: 5 }),
    dev("02:dd:00:00:00:01", "g2", { iface: "eth", host: "printer", local: false }), dev("02:dd:00:00:00:02", "ghost", { iface: "wifi", host: "tv", local: false })], false);
  const m = build(answer([board(1, k, { halow: { mode: "mesh_gw", up: true } })]));
  same([m.at(U("c")).parent, m.at(U("c")).medium, m.to(U("c")).text], [B(1), "mesh", "—/-62 dBm · 5 ms"]);
  is(m.at("dev:" + c), undefined);
  is(m.at(U("g2")).parent, "inet");                     // a gateway with internet of its own: at the top
  is(m.at("dev:02:dd:00:00:00:01").parent, U("g2"));
  same([m.at(U("ghost")).kind, m.at("dev:02:dd:00:00:00:02").parent], ["unit", U("ghost")]);         // known only from its device
  ok(m.notes.length === 1 && m.notes[0].startsWith("g1 doesn't share"));
  checkLayout(m);
});

test("loops", () => {
  const k = list("a", [unit("a", { parent: "b" }), unit("b", { parent: "a" }), unit("x", { parent: "y" }), unit("y", { parent: "x" }), unit("s", { parent: "s" })]);
  const m = build(answer([board(1, k)]));
  is(m.nodes.length, 7);
  checkLayout(m);
  const node = (id, parent) => ({ id, kind: "unit", title: id, lines: [], parent, medium: "eth" });
  checkLayout({ nodes: [{ ...node("inet"), kind: "inet" }, node("l1", "l2"), node("l2", "l1"), { ...node("lost", "nobody"), kind: "dev" }], links: [] });
});

test("moved devices, equal names", () => {
  const k = list("a", [unit("a"), unit("b", { parent: "a", mac: "02:5e:a1:00:00:0b" })], [dev("02:CC:00:00:00:01", "a", { iface: "wifi", host: "laptop", active: false, last_seen_s: 3000 }), dev("02:cc:00:00:00:01", "b", { iface: "wifi", host: "laptop", ip: "192.168.4.20", local: false })]);
  same((n => [n.parent, n.ip, n.mark])(build(answer([board(1, k)])).at("dev:02:cc:00:00:00:01")), [U("b"), "192.168.4.20", ""]);
  // two boards named "base" in different networks: each keeps its devices
  const other = n => list("base", [unit("base")], [dev("02:ee:00:00:00:0" + n, "base", { iface: "eth" })]), m = build(answer([board(2, other(2)), board(1, other(1))]));
  same([1, 2].map(n => m.at("dev:02:ee:00:00:00:0" + n).parent), [B(1), B(2)]);
  ok(m.nodes.findIndex(n => n.id === B(1)) < m.nodes.findIndex(n => n.id === B(2)));
  checkLayout(m);
});

test("own devices, pings and their age", () => {
  const a = answer([board(1, null, { rttMs: 1, loss: 0 })], [client(1, { rttMs: 3, loss: 0 }), client(2, { rttMs: 5, loss: 0, ageS: 20 }), client(3, { loss: 100, rssi: -70, band: "5g" }), client(4, { host: "", ip: null, rssi: 0 }),
    client(5, { on: "eth", net: "g2", rssi: null, band: null, rttMs: 250, loss: 20 }), client(6, { on: "wifi:u1" })]);
  let m = build(a), at = i => m.at("dev:02:aa:00:00:00:0" + i);
  same([1, 2, 3, 4, 5].map(i => at(i).lines[2]), ["-50 dBm · 3 ms", "-50 dBm", "-70 dBm · no reply", "", "250 ms · 20% loss"]);
  same([at(3).lines[1], at(4).title, at(4).lines[0], at(5).lines[1], at(6).parent], ["Wi-Fi 5 GHz · Home", "Unknown device", "getting an address", "Ethernet · Cameras", B(1)]);
  same([1, 3, 5].map(i => m.to(at(i).id).level), ["", "bad", "warn"]);
  is(m.to(B(1)).text, "1 ms");
  m = build(a, 20);                                     // this device has been silent for 20 s: pings go, devices stay
  same([at(1).lines[2], m.to(B(1)).text], ["-50 dBm", ""]);
  ok(/hasn't answered for 20 s/.test(m.notes[0]));
  same(build(answer([], [], { uplink: null })).at("inet").lines, ["no internet now"]);
  same(build({}).nodes.map(n => n.id), ["inet", "me"]);
  checkLayout(build({}));
  // without a ping of ours: the board's ping of its gateway, this device; not when it is the router
  const k = list("a", [unit("a", { up_rtt_ms: 1, up_loss: 0, up_age_s: 4 })]);
  same([build(answer([board(1, k)])).to(B(1)).ping, build(answer([board(1, k, { role: "wan" })])).to(B(1)).ping], ["1 ms", ""]);
});

test("a board that was pulled turns pale at once and goes after ten minutes", () => {
  const kept = new Map(), full = rig(), less = { ...full, boards: full.boards.slice(1) };
  M.mapKeep(full, kept, NOW - 5000);
  const m = build(M.mapKeep(less, kept, NOW)), b = m.at(B(1));
  same([b.mark, b.lines[1]], ["old", "USB · unplugged"]);
  ok(/Check its cable/.test(b.note));
  same([m.at("dev:02:bb:00:00:00:01").mark, m.at("dev:02:bb:00:00:00:01").lines[2]], ["old", ""]);
  is(m.to(B(1)).text, "");
  ok(M.mapLegend(m).texts.some(t => t.startsWith("pale")));
  is(M.mapKeep(less, kept, NOW + 601000).boards.length, 3);
  is(build(M.mapKeep(full, kept, NOW)).at(B(1)).mark, "");
});

test("values don't move anything", () => {
  const quiet = rig(), loud = JSON.parse(JSON.stringify(quiet).replace(/"(rssi|up_rssi)":-\d+/g, '"$1":-99').replace(/"(rtt_ms|rttMs|up_rtt_ms)":\d+/g, '"$1":1234').replace(/"loss":0/g, '"loss":33'));
  const a = M.layoutMap(build(quiet)), b = M.layoutMap(build(loud));
  is(structure(a), structure(b));
  ok(JSON.stringify(a) !== JSON.stringify(b));
  ok(structure(a) !== structure(M.layoutMap(build(rig({ clients: [client(9)] })))));
});

const many = n => answer(rig().boards, Array.from({ length: n }, (_, i) => client(i, { mac: `02:aa:00:00:${String(i >> 8).padStart(2, "0")}:${(i & 255).toString(16).padStart(2, "0")}`, rttMs: i, loss: 0 })), { uplink: "usb:u3" });
test("many devices, and how long it takes", () => {
  for (const n of [40, 320]) {
    const t = process.hrtime.bigint();
    let m, l;
    for (let i = 0; i < 20; i++) { m = build(many(n)); l = M.layoutMap(m); }
    const ms = Number(process.hrtime.bigint() - t) / 2e7;
    checkLayout(m);
    ok(ms < 50, `${n} devices take ${ms} ms`);
    if (n === 40) console.log(`40 devices and 4 boards: model and layout ${ms.toFixed(1)} ms`);
  }
});

test("drawing: names are text, a refresh keeps the elements", () => {
  const svg = new Node_("svg"), draw = a => { const m = build(a); M.drawMap(svg, m, M.layoutMap(m), B(3)); return m; };
  draw(rig());
  const boxes = () => svg.querySelectorAll("[data-id]"), box = id => boxes().find(b => b.dataset.id === id), evil = box("dev:02:bb:00:00:00:02");
  ok(evil.textContent.includes("<img src=x onerror"));
  ok(!svg.all(n => n.tagName === "img").length);
  ok(svg.all(() => true).every(n => n.ns === "http://www.w3.org/2000/svg"));
  ok(box(B(3)).attrs.class.includes("m-sel") && box(B(3)).attrs.role === "button" && box("inet").attrs.tabindex === undefined);
  ok(evil.attrs["aria-label"].includes("10.192.10.101") && evil.attrs["aria-label"].includes("no reply"));
  const before = new Set(svg.all(() => true)), a = rig();
  a.clients[0].rttMs = 77; a.me.uptimeS += 5;
  draw(a);
  ok(svg.all(() => true).every(n => before.has(n)) && before.size === svg.all(() => true).length, "only texts changed");
  ok(box("dev:02:aa:00:00:00:01").textContent.includes("77 ms"));
  const stays = box(B(3));
  a.clients.shift(); a.clients.push(client(8));
  draw(a);
  ok(box(B(3)) === stays && !box("dev:02:aa:00:00:00:01") && box("dev:02:aa:00:00:00:08"));
  ok(svg.all(n => n.attrs.class?.includes("bad")).length, "no reply is shown");
  ok(svg.all(n => n.tagName === "use").every(n => svg.all(x => x.attrs.id === n.attrs.href.slice(1)).length === 1), "every icon exists");
});

test("details, legend, table", () => {
  const m = build(rig()), rows = Object.fromEntries(M.mapDetails(m, B(3)));
  same([rows["On the USB link"], rows.Uplink, rows["Serial number"], rows.Connection, rows.Interfaces, rows.Battery, rows.GPS, rows["Running for"], rows.Firmware, rows["Connected to it"]],
    ["10.48.3.2", "192.168.150.103", "0E5EA1000003", "USB · internet, in use", "HaLow client, USB LAN", "83%", "fix 11", "2h 1m", "HaLowRouter 1.10.2", "1 device"]);
  same(M.mapDetails(m, B(1)).filter(r => r[0] === "Carries").map(r => r[1]), ["Wi-Fi: Home, channel 3", "HaLow: Cameras"]);
  same(M.mapDetails(m, "me").slice(0, 2), [["Network Home", "10.192.8.1", true], ["Network Cameras", "10.192.9.1", true]]);
  is(Object.fromEntries(M.mapDetails(m, "me")).Interfaces, "Wi-Fi access point and client, Ethernet uplink (down)");
  const l = M.mapLegend(m);
  same(l.media, ["halow", "wifi", "eth", "usb"]);
  is(l.texts.length, 4);
  same(M.mapLegend(build(answer())), { media: ["wifi"], texts: [] });
  const t = M.mapTable(build(answer([], [client(1, { host: "a\tb\nc", rttMs: 0, loss: 0 })])), ["inet", "me", "dev:02:aa:00:00:00:01"]).split("\n");
  is(t.length, 3);
  is(t[2], "a b c\t10.192.8.101\t02:AA:00:00:00:01\tWi-Fi 2.4 GHz · Home\tsegap-p4-0001\t0\t0\tsegap-p4-0001\t-50\t");
  is(build(answer([], [client(1, { rttMs: 0, loss: 0 })])).links[1].ping, "<1 ms");
});

test("the whole view", () => {
  const root = new Node_("div"), ran = [], v = M.mapView(root, { actions: n => n.serial ? [{ text: "Manage board", run: x => ran.push(x.serial) }] : [] });
  const find = text => root.all(n => n.tagName === "button" && n.textContent === text)[0], panel = () => root.all(n => n.className === "m-panel")[0];
  v.fail("The device doesn't answer.");
  ok(root.textContent.includes("doesn't answer"));
  v.show(rig());
  const svg = root.querySelector("svg");
  ok(svg.attrs.width > 400 && find(`Devices (${build(rig()).nodes.length - 1})`));
  const g = svg.querySelectorAll("[data-id]").find(b => b.dataset.id === B(1));
  root.childNodes.find(n => n.className === "m-scroll").onclick({ target: g.childNodes[1] });
  ok(!panel().hidden && panel().textContent.includes("0E5EA1000001"));
  find("Manage board").onclick();
  same(ran, ["0E5EA1000001"]);
  const width = svg.attrs.width, again = find("Copy all");
  find("+").onclick();
  ok(+svg.attrs.width > +width);
  v.show(rig());
  ok(find("Copy all") === again, "a refresh keeps the buttons");
  root.onkeydown({ key: "Escape" });
  ok(panel().hidden && document.activeElement === g);
  find(`Devices (${build(rig()).nodes.length - 1})`).onclick();
  const rows = () => root.querySelector("ul").childNodes.map(n => n.childNodes[0]?.childNodes[0]?.textContent), search = root.querySelector("input"), sort = root.querySelector("select");
  is(rows().length, build(rig()).nodes.length - 1);
  search.value = "192.168.150.1"; search.oninput();
  same(rows().length, 1);                             // the boards on USB are listed with the address they have here
  search.value = "zzz"; search.oninput();
  ok(root.querySelector("ul").textContent === "No device matches the search.");
  search.value = ""; sort.value = "ip"; sort.onchange();
  is(rows()[0], "RC32 1");
  root.querySelector("ul").childNodes[1].childNodes[0].onclick();
  find("Show on map").onclick();
  ok(!find("Show on map") && !root.childNodes.find(n => n.className === "m-scroll").hidden);
  v.close();
  v.show(rig());
  is(root.childNodes.length, 0);
});

test("every class has its style, and nothing the page's CSP forbids", () => {
  const js = fs.readFileSync(path.join(page, "map.js"), "utf8"), css = fs.readFileSync(path.join(page, "map.css"), "utf8");
  ok(!/innerHTML|outerHTML|insertAdjacent|\.style\b|eval\(|new Function/.test(js.replace(/\/\/.*/g, "")));
  const svg = new Node_("svg"), m = build(rig());
  M.drawMap(svg, m, M.layoutMap(m), B(1));
  const used = new Set(svg.all(n => n.attrs.class).flatMap(n => n.attrs.class.split(/\s+/)).filter(c => c.startsWith("c-") || c.startsWith("m-")));
  for (const c of used) ok(css.includes("." + c) || ["m-unit", "m-dev", "m-inet", "m-is-me", "m-is-warn"].includes(c), "no style for " + c);
});

console.log(`map: ${tests} tests passed${failed ? `, ${failed} FAILED` : ""}`);
process.exitCode = failed ? 1 : 0;
