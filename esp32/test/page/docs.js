// node docs.js: what page/doc.js makes of a configuration, without the page. Checks its own rules, then prints every document as a line of JSON
// { name, doc }: suites/page.sh gives them to the device's rules in C (rules.c), which have to accept all of them.
"use strict";
const fs = require("fs"), path = require("path"), vm = require("vm"), assert = require("assert");
const mock = require("../../components/segap_web/dev/mock.js"), { clone } = mock;
const d = vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../../components/segap_web/page/doc.js"), "utf8") +
  ";({ MASK, onOf, roleOf, canOf, carriers, firstOn, setCarrier, setPort, setUplinks, rangeFor, freeGateway, newNetwork, removeNetwork, netOn, jobOf, jobText, setJob, newLink, removeLink, channelWarnings, freeChannels, quickSetup, setQuick, uplinksOf, linkOf, groupOf })",
  { structuredClone, crypto: globalThis.crypto });
const out = [], eq = (a, b, text) => assert.deepStrictEqual(clone(a ?? null), b, text);
const config = s => { const c = clone(mock.make(s).config); for (const g of c.groups) g.password = "secret-" + g.id; return c; };
// What must hold for every document, whatever was done
function keep(name, c) {
  const seen = {};
  for (const g of c.groups) for (const on of d.onOf(g)) {
    if (g.enabled !== false) { assert(!seen[on], `${name}: ${on} carries ${seen[on]} and ${g.name}`); seen[on] = g.name; }
    const [kind, id] = on.split(":"), l = id && d.linkOf(c, id);
    if (id) assert(l && l.mode === "PHONE_ROUTER" && l.enabled !== false, `${name}: ${on} without a board that gets its internet here`);
    if (kind === "halow" && l.halow) assert(["ap", "mesh_gw"].includes(l.halow.mode), `${name}: ${on} on HaLow ${l.halow.mode}`);
    assert(!d.uplinksOf(c).includes(on) || !["eth", "usbeth", "usbport"].includes(on), `${name}: ${on} is LAN and WAN`);
  }
  for (const u of d.uplinksOf(c)) if (u.startsWith("usb:")) assert(d.linkOf(c, u.slice(4))?.internetSource, `${name}: uplink ${u} gives no internet`);
  for (const g of c.groups) if (/^usb[:.]/.test(g.uplink || "")) assert(d.linkOf(c, g.uplink.slice(4))?.internetSource, `${name}: ${g.name} uses ${g.uplink}`);
  for (const l of c.usbLinks) if (l.mode !== "PHONE_ROUTER") assert(!l.tailscale && !l.canReach?.length && !l.remoteSubnets?.length, `${name}: ${l.name} keeps what only a router's client can have`);
  assert(d.uplinksOf(c).length, name + ": no uplink");
  out.push({ name, doc: c });
  return c;
}

// The form "What is this board for?": every choice, from every state a board can be in
const mine = { ssid: "Field", password: "field-password", region: "US" }, nets = { wifiNet: "g2", wifiChannel: 9, halowNet: "g1" };
const CHOICES = {
  "internet over HaLow": { job: "internet", over: "halow", halow: { ...mine, bases: ["0E:5E:A1:00:00:77"] } }, "internet, open HaLow": { job: "internet", over: "halow", halow: { ssid: "Field", open: true } }, "internet as it is": { job: "internet", over: "asis" },
  "access point, both": { job: "ap", ...nets, halow: { ssid: "", password: "" } }, "access point, Wi-Fi": { job: "ap", wifiNet: "g1", wifiChannel: 0, halowNet: "" }, "access point, Wi-Fi, HaLow as it is": { job: "ap", wifiNet: "g1", wifiChannel: 3, halowNet: "keep" },
  "access point, HaLow with a name of its own": { job: "ap", wifiNet: "", halowNet: "g2", halow: { ...mine, channel: 28, bw: 8, txPower: 20, maxStations: 4 } },
  "mesh gateway": { job: "gateway", ...nets, halow: { ssid: "Mesh one", password: "mesh-password", channel: 28, bw: 4 } }, "mesh gateway, the network's name": { job: "gateway", wifiNet: "", halowNet: "g1", halow: { ssid: "", password: "" } },
  "mesh point": { job: "point", halow: { ssid: "Mesh two", password: "mesh-password", channel: 44, bw: 8 } }, "not used": { job: "none" },
};
for (const [name, w] of Object.entries(CHOICES)) for (const id of ["u1", "u2", "u3", "u4"]) for (const [then, w2] of [[null], ...Object.entries(CHOICES)]) {
  const c = config("mesh");
  d.setJob(c, id, w);
  if (then) d.setJob(c, id, w2);
  const last = w2 || w, text = `${id}: ${name}${then ? ", then " + then : ""}`;
  keep(text, c);
  if (last.halowNet !== "keep") eq(d.jobOf(c, d.linkOf(c, id)), last.job, text);     // "keep" leaves a mesh gateway one
  if (last.wifiNet) { eq(d.netOn(c, "wifi:" + id).id, last.wifiNet, text); eq(c.profiles[0].radios["wifi:" + id].channel, last.wifiChannel, text); }
  if (!then) assert(d.jobText(c, d.linkOf(c, id)), text);
}
{   // The same HaLow network: its password stays; another one: it goes
  const c = config("mesh");
  d.setJob(c, "u1", { job: "internet", over: "halow", halow: { ssid: "Field", password: "" } });
  eq(c.usbLinks[0].halow.password, d.MASK);
  d.setJob(c, "u1", { job: "internet", over: "halow", halow: { ssid: "Other", password: "" } });
  assert(!c.usbLinks[0].halow.password);
  // A network that used the board alone is free again when the board stops giving internet
  const e = config("mesh");
  eq(e.groups[2].uplinkStrict, true);
  d.setJob(e, "u1", { job: "none" });
  eq([e.groups[2].uplink, e.groups[2].uplinkStrict, d.uplinksOf(e)], ["auto", false, ["usb:u4", "wifi"]]);
}

// Ports: every way from one role to another
for (const port of ["eth", "usbeth", "usbport"]) for (const a of ["lan", "wan", "off"]) for (const b of ["lan", "wan", "off"]) {
  const c = config("mesh");
  if (port === "usbport") c.esp32.usbPort = { use: "network" };
  if (port === "eth") c.esp32.eth = { module: "auto" };
  d.setPort(c, port, a, c.groups[2].id);
  eq(d.roleOf(c, port), a);
  d.setPort(c, port, b, "g2");
  eq(d.roleOf(c, port), b);
  keep(`${port}: ${a}, then ${b}`, c);
}
{ const c = config("ready"); eq(d.roleOf(c, "eth"), "wan"); d.setUplinks(c, []); eq(c.esp32.uplinks, ["wifi"]); keep("no uplink left", c); }

// Networks: new ones, deleted ones, radios that change hands
{
  let c = config("mesh");
  for (let i = 0; i < 5; i++) { const n = d.newNetwork(c); n.name = "New " + i; c.groups.push(n); }
  eq(c.groups.slice(3).map(g => g.gateway), ["10.192.11.1", "10.192.12.1", "10.192.13.1", "10.192.14.1", "10.192.15.1"], "new networks come from the server's block");
  keep("eight networks", c);
  const full = clone(c);
  full.groups.pop();
  full.addressing.block = "10.192.8.0/22";
  eq(d.freeGateway(full), "192.168.10.1", "the block is full");
  d.removeNetwork(c, "g1");
  eq(c.staticLeases, []);
  keep("a deleted network", c);
  c = config("mesh");
  c.groups[1].canReach = ["g1", "u2"];
  d.removeNetwork(c, "g1");
  eq(c.groups[0].canReach, ["u2"]);
  d.removeLink(c, "u2");
  eq(c.groups[0].canReach, []);
  eq(c.profiles[0].radios, { "wifi:u3": { channel: 11 } });
  keep("a deleted board", c);
  c = config("mesh");
  eq(d.firstOn(c, ["halow:u2", "wifi:u3", "wifi:u2"]), "wifi:u2");
  d.setCarrier(c, "radio0", "g2");
  c.staticLeases = [];        // Home is only on HaLow boards now: the device would refuse them, in words
  eq(c.groups.map(g => g.on), [["wifi:u2", "halow:u2"], ["wifi:u3", "radio0"], []]);
  keep("another network on the own radio", c);
}
eq(d.rangeFor("10.1.2.1", 24), ["10.1.2.100", "10.1.2.200"]);
eq(d.rangeFor("10.1.2.129", 26), ["10.1.2.130", "10.1.2.190"]);
eq(d.rangeFor("10.1.2.190", 26), ["10.1.2.129", "10.1.2.189"]);
eq(d.rangeFor("10.1.3.1", 22), ["10.1.3.100", "10.1.3.200"]);
eq(d.rangeFor("10.1.3", 22), null);

// A board that hasn't told yet what it can do: nothing is refused because of it
{
  const c = config("mesh"), why = can => d.carriers(c, { boards: [{ linkId: c.usbLinks.find(l => l.mode === "PHONE_ROUTER").id, can }] }).filter(x => /has no|client only/.test(x[2]));
  assert(!why([]).length && why(["client"]).length === 2 && d.canOf({ can: [] }) === undefined && d.canOf(null) === undefined);
}

// The quick setup: two new RC32 and the own radio on channel 1, then an own radio on 5 GHz
{
  const c = config("mesh"), can = ["wifi", "client", "ap", "mesh"], fresh = n => ({ serial: "0E5EA100000" + n, linkId: "u" + n, can });
  c.groups = c.groups.slice(0, 1);
  c.groups[0].on = ["radio0"];
  c.usbLinks = [2, 3].map(n => ({ id: "u" + n, name: "RC32 " + n, serial: "0E5EA100000" + n, mode: "RC32_ROUTER", enabled: true, internetSource: false, canReach: [], remoteSubnets: [] }));
  c.esp32.uplinks = ["usb", "wifi"];
  c.profiles[0].radios = {};
  const status = { boards: [fresh(2), fresh(3)], uplinks: [], segments: [] }, q = d.quickSetup(c, status);
  eq([q.net.id, q.boards.length, q.channels], ["g1", 2, [6, 11]]);
  const five = { ...clone(c), bands: ["5g"] };
  eq(d.quickSetup(five, status).channels, [3, 9]);
  eq(d.quickSetup(c, { boards: [{ ...fresh(2), can: ["client"] }] }), null);
  d.setQuick(c, q);
  eq(c.groups[0].on, ["radio0", "wifi:u2", "wifi:u3"]);
  eq(d.channelWarnings(c, status), []);
  keep("quick setup", c);
  eq(d.quickSetup(c, status), null);
  c.profiles[0].radios["wifi:u2"].channel = 3;
  eq(d.channelWarnings(c, status).length, 1);
  c.usbLinks.push(d.newLink(c, { serial: "0E5EA1000009" }));
  keep("a new board", c);
}
console.error(`page's documents: ${out.length} made, all as they should be`);
process.stdout.write(out.map(x => JSON.stringify(x)).join("\n") + "\n");
