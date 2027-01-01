// The configuration's document as the page sees it (keys: components/segap/CONFIG.md): names, roles, and the changes that touch several places
// at once. Nothing here touches the page. What is allowed is the device's business: its refusals are shown as they come.
"use strict";
const MASK = "\u2022".repeat(6);
const PORTS = { eth: "Ethernet", usbeth: "USB Ethernet", usbport: "Main USB port" };
const PORT_PAGE = { eth: "ethernet", usbeth: "ethernet", usbport: "usb" };
const fromServer = o => /^f.{9}$/.test(o?.id || "");        // an item of a config set

// ---- networks, radios, ports
const onOf = g => Array.isArray(g.on) ? g.on : ["radio0"];
const isOn = g => g.enabled !== false;
const linkOf = (c, id) => (c.usbLinks || []).find(l => l.id === id);
const groupOf = (c, id) => (c.groups || []).find(g => g.id === id);
const activeProfile = c => (c.profiles || []).find(p => p.id === c.activeProfile) || (c.profiles || [])[0] || {};
const uplinksOf = c => c.esp32?.uplinks ?? ["usb", "wifi", "eth"];
const upKey = name => String(name || "").replace(/^usb\./, "usb:");
function roleOf(c, port) {
  return (c.groups || []).some(g => onOf(g).includes(port)) ? "lan" : uplinksOf(c).includes(port) ? "wan" : "off";
}
function radioName(c, on) {
  const [kind, id] = on.split(":"), l = id && linkOf(c, id);
  return on === "radio0" ? "SegAP's own radio" : PORTS[on] || (l?.name || id || on) + (kind === "halow" ? " \u00b7 HaLow" : kind === "wifi" ? " \u00b7 Wi-Fi 2.4 GHz" : "");
}
function uplinkName(c, name) {
  const n = upKey(name);
  return n === "wifi" ? "Wi-Fi" : n === "usb" ? "Every board that gives internet" : n.startsWith("usb:") ? linkOf(c, n.slice(4))?.name || n.slice(4) : PORTS[n] || n;
}
const uplinkLabel = u => (u.label || { wifi: "Wi-Fi", usb: "HaLow board", ...PORTS }[u.name] || u.name) + (u.ssid ? " " + u.ssid : "");
// What a board can do. undefined: not plugged in, or it hasn't told yet; then nothing is refused
const canOf = b => b?.can?.length ? b.can : undefined;
// Every radio and port a network can be on: [name, text, why not]. In the order in which the first one has the network's own addresses.
function carriers(c, status) {
  const links = c.usbLinks || [], board = l => (status?.boards || []).find(b => b.linkId === l.id || b.serial === l.serial);
  const port = p => { const r = roleOf(c, p); return r === "lan" ? "" : (r === "wan" ? "It is an uplink now" : "It is off") + ": set it to LAN on the page " + (p === "usbport" ? "USB" : "Ethernet"); };
  const radio = (l, kind) => {
    const can = canOf(board(l));
    if (can && !can.includes(kind === "wifi" ? "wifi" : "ap")) return kind === "wifi" ? "This board has no 2.4 GHz Wi-Fi" : "This board has HaLow client only";
    if (l.mode !== "PHONE_ROUTER") return "First make " + l.name + " an access point, on the page USB";
    return kind === "halow" && l.halow && !["ap", "mesh_gw"].includes(l.halow.mode) ? "Its HaLow is off: switch it on, on the page USB" : "";
  };
  return [["radio0", radioName(c, "radio0"), ""], ...Object.keys(PORTS).map(p => [p, PORTS[p], port(p)]),
    ...["wifi", "halow"].flatMap(k => links.map(l => [k + ":" + l.id, radioName(c, k + ":" + l.id), radio(l, k)]))];
}
// The radio or port that has the network's own subnet; the others get a small one from SegAP
function firstOn(c, on) {
  const ids = (c.usbLinks || []).filter(l => l.mode === "PHONE_ROUTER").map(l => l.id);
  return ["radio0", ...Object.keys(PORTS), ...ids.map(i => "wifi:" + i), ...ids.map(i => "halow:" + i)].find(x => on.includes(x));
}
// A radio or port carries this network from now on ("" = none), and no other. A switched-off network may keep the own radio's name.
function setCarrier(c, on, net) {
  for (const g of c.groups) {
    const has = onOf(g).includes(on);
    if (g.id === net) { if (!has) g.on = [...onOf(g), on]; } else if (has && !(net && on === "radio0" && !isOn(g))) g.on = onOf(g).filter(x => x !== on);
  }
}
// The uplinks in a new order. What named one that goes uses all of them again.
function setUplinks(c, next) {
  const e = c.esp32 ??= {}, gone = uplinksOf(c).filter(x => !next.includes(x));
  e.uplinks = next.length ? next : ["wifi"];
  for (const x of gone) { if (e.uplinkCheck) delete e.uplinkCheck[x]; freeUplink(c, x); }
}
function freeUplink(c, name) { for (const g of c.groups || []) if (upKey(g.uplink) === name) { g.uplink = "auto"; if (g.uplinkStrict) g.uplinkStrict = false; } }
const pinnedTo = (c, name) => (c.groups || []).filter(g => upKey(g.uplink) === name).map(g => g.name);
function setPort(c, port, role, net) {
  const ups = uplinksOf(c);
  setCarrier(c, port, role === "lan" ? net : "");
  if (role === "wan" ? !ups.includes(port) : ups.includes(port)) setUplinks(c, role === "wan" ? [...ups, port] : ups.filter(x => x !== port));
}

// ---- addresses
const ipNum = ip => { const p = String(ip).split(".").map(Number); return p.length === 4 && p.every(x => x >= 0 && x < 256) ? p.reduce((a, x) => a * 256 + x, 0) : null; };
const ipText = n => [24, 16, 8, 0].map(s => Math.floor(n / 2 ** s) % 256).join(".");
const subnet = (ip, prefix) => { const n = ipNum(ip), size = 2 ** (32 - prefix); return n === null ? null : [Math.floor(n / size) * size, size]; };
const overlap = (a, b) => a && b && a[0] < b[0] + b[1] && b[0] < a[0] + a[1];
// Addresses for devices: 100 to 200 in a /24 or larger, else what there is behind the gateway
function rangeFor(gateway, prefix) {
  const s = subnet(gateway, prefix), g = ipNum(gateway);
  if (!s || prefix > 30) return null;
  const base = s[1] >= 256 ? Math.floor(g / 256) * 256 : 0;
  const [from, to] = base ? [base + 100, base + 200] : g - s[0] < s[1] / 2 ? [g + 1, s[0] + s[1] - 2] : [s[0] + 1, g - 1];
  return [ipText(from), ipText(to)];
}
function freeGateway(c) {
  const used = [...(c.groups || []).map(g => subnet(g.gateway, g.prefix || 24)), ...(c.usbLinks || []).filter(l => l.gateway).map(l => subnet(l.gateway, l.prefix || 24)),
    ...(c.usbLinks || []).flatMap(l => l.remoteSubnets || []).map(x => subnet(x.split("/")[0], Number(x.split("/")[1])))];
  const block = /^([0-9.]+)\/(\d+)$/.exec(c.addressing?.block || ""), from = [], boards = n => n === 4 || n === 110 || n === 150 || n >= 170 && n < 250;
  if (block) for (let s = subnet(block[1], Number(block[2])), i = 0; s && i < s[1]; i += 256) from.push(s[0] + i);
  for (let n = 10; n <= 250; n += 10) if (!boards(n)) from.push(ipNum("192.168." + n + ".0"));
  for (let n = 1; n < 255; n++) if (!boards(n)) from.push(ipNum("192.168." + n + ".0"));
  return ipText((from.find(n => !used.some(u => overlap(u, [n, 256]))) ?? from[0]) + 1);
}
function freeId(c, letter) {
  const used = [...(c.groups || []), ...(c.usbLinks || []), ...(c.profiles || [])].map(x => x.id);
  for (let n = 1; ; n++) if (!used.includes(letter + n)) return letter + n;
}
function newPassword() {        // without characters that look alike
  const from = "abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  return [...crypto.getRandomValues(new Uint32Array(12))].map(n => from[n % from.length]).join("");
}
function newNetwork(c) {
  const gateway = freeGateway(c), [dhcpStart, dhcpEnd] = rangeFor(gateway, 24);
  return { id: freeId(c, "g"), name: "", password: newPassword(), enabled: true, gateway, prefix: 24, dhcpStart, dhcpEnd, leaseHours: 12, dns1: "1.1.1.1", dns2: "8.8.8.8",
    internet: true, devicesSeeEachOther: true, tailscale: false, canReach: [], exitNodeIp: "", exitNodeName: "", shareSubnet: false, on: [] };
}
function removeNetwork(c, id) {
  c.groups = c.groups.filter(g => g.id !== id);
  for (const x of [...c.groups, ...(c.usbLinks || [])]) if (x.canReach?.includes(id)) x.canReach = x.canReach.filter(y => y !== id);
  if (c.staticLeases) c.staticLeases = c.staticLeases.filter(x => x.groupId !== id);
}

// ---- HaLow boards
const netOn = (c, on) => (c.groups || []).find(g => isOn(g) && onOf(g).includes(on)) || (on === "radio0" ? undefined : (c.groups || []).find(g => onOf(g).includes(on)));
// What the board is for: internet, point, ap, gateway, none; "hand": set up by hand as a router's client; "": nobody has said yet
function jobOf(c, l) {
  const mode = l.halow?.mode;
  if (l.enabled === false) return "none";
  if (l.mode === "PHONE_ROUTER") return mode === "mesh_gw" ? "gateway" : mode === "ap" || netOn(c, "wifi:" + l.id) || netOn(c, "halow:" + l.id) ? "ap" : mode === "off" ? "none" : "hand";
  return l.internetSource ? mode === "mesh_point" ? "point" : "internet" : mode === "off" ? "none" : "";
}
const JOBS = { internet: "Internet", ap: "Access point", gateway: "Mesh gateway", point: "Mesh point", none: "Not used" };
const JOB_LINES = { internet: "Gives internet to SegAP", ap: "Gets internet from SegAP and carries its networks", gateway: "Gets internet from SegAP and feeds a HaLow mesh", point: "Gives internet to SegAP, from a HaLow mesh", none: "Stays connected, its radios are off" };
function jobText(c, l) {
  const job = jobOf(c, l), wifi = netOn(c, "wifi:" + l.id), halow = netOn(c, "halow:" + l.id), h = l.halow || {};
  if (job === "hand") return "Gets internet from SegAP; its radios are set up on the board itself";
  if (job === "internet") return "Internet" + (h.mode === "sta" ? " over HaLow, from " + h.ssid : ", as the board is set up");
  if (job === "point") return "Mesh point in " + h.ssid;
  if (job === "ap" || job === "gateway") return JOBS[job] + ": " + ([wifi && wifi.name + " on Wi-Fi 2.4 GHz", halow && halow.name + (job === "ap" ? " on HaLow" : " in the mesh")].filter(Boolean).join(", ") || "no network");
  return job ? JOBS[job] : "Not chosen yet";
}
// The form "What is this board for?" as one change. w: { job, over: "halow" | "asis", halow: { ssid, password, open, bases, region, channel, bw, txPower, maxStations },
// wifiNet, wifiChannel, halowNet: id, "" = none, "keep" = as the board has it }
function setJob(c, id, w) {
  const l = linkOf(c, id), up = "usb:" + id, old = l.halow || {}, h = w.halow || {}, gives = w.job === "internet" || w.job === "point", takes = w.job === "ap" || w.job === "gateway";
  const pick = (mode, ...keys) => {
    const o = { mode };
    for (const k of ["ssid", "password", "open", "region", "txPower", ...keys]) if (h[k] !== undefined) o[k] = h[k];
    if (!o.open && !o.password && o.ssid && old.password === MASK && o.ssid === old.ssid) o.password = MASK;     // the same network: its password stays
    if (o.open) o.password = "";
    l.halow = o;
  };
  l.enabled = true;
  if (gives) {
    l.mode = "RC32_ROUTER";
    l.internetSource = true;
    for (const k of ["remoteSubnets", "canReach"]) if (l[k]?.length) l[k] = [];
    if (l.tailscale) l.tailscale = false;
    if (w.job === "point") pick("mesh_point", "channel", "bw"); else if (w.over === "halow") pick("sta", "bases"); else delete l.halow;
    const ups = uplinksOf(c);
    if (!ups.includes("usb") && !ups.includes(up)) setUplinks(c, [...ups.filter(x => x.startsWith("usb:")), up, ...ups.filter(x => !x.startsWith("usb:"))]);
  } else {
    l.internetSource = false;
    if (uplinksOf(c).includes(up)) setUplinks(c, uplinksOf(c).filter(x => x !== up));
    freeUplink(c, up);
    if (takes) l.mode = "PHONE_ROUTER";
    if (takes && w.halowNet === "keep" && !["sta", "mesh_point"].includes(old.mode)) { /* l.halow stays */ } else if (takes && w.halowNet && w.halowNet !== "keep") pick(w.job === "gateway" ? "mesh_gw" : "ap", "channel", "bw", "maxStations");
    else l.halow = { mode: "off", ...(old.region ? { region: old.region } : {}) };
  }
  setCarrier(c, "wifi:" + id, takes ? w.wifiNet : "");
  if (!(takes && w.halowNet === "keep")) setCarrier(c, "halow:" + id, takes ? w.halowNet : "");
  if (takes && w.wifiNet) {
    const p = activeProfile(c), r = (p.radios ??= {})["wifi:" + id] ??= {};
    r.channel = w.wifiChannel;
    if (r.on === false) r.on = true;
  }
}
function newLink(c, board) {
  return { id: freeId(c, "u"), name: board.name || "RC32 " + board.serial.slice(-4), serial: board.serial, mode: "RC32_ROUTER", enabled: true, internetSource: false, canReach: [], remoteSubnets: [] };
}
function removeLink(c, id) {
  setJob(c, id, { job: "none" });
  c.usbLinks = c.usbLinks.filter(l => l.id !== id);
  for (const x of [...c.groups, ...c.usbLinks]) if (x.canReach?.includes(id)) x.canReach = x.canReach.filter(y => y !== id);
  for (const p of c.profiles || []) if (p.radios) delete p.radios["wifi:" + id];
}

// ---- channels
// The 2.4 GHz radios of this device that carry a network, with the channel they use or will use (0 = not known)
function radios24(c, status) {
  const own = netOn(c, "radio0"), p = activeProfile(c), seg = on => (status?.segments || []).find(s => s.on === on)?.channel || 0, out = [];
  if (own && !(c.bands || ["2g"]).includes("5g")) out.push({ on: "radio0", channel: (status?.uplinks || []).some(u => u.name === "wifi" && u.up) ? seg("radio0") || status?.hotspot?.channel || 0 : (c.channel ?? 6) || seg("radio0") });
  for (const l of c.usbLinks || []) {
    const on = "wifi:" + l.id, r = p.radios?.[on] || {};
    if (netOn(c, on) && r.on !== false) out.push({ on, channel: r.channel || seg(on) });
  }
  return out;
}
function channelWarnings(c, status) {
  const r = radios24(c, status).filter(x => x.channel), out = [];
  r.forEach((a, i) => r.slice(i + 1).forEach(b => {
    if (Math.abs(a.channel - b.channel) < 5) out.push(radioName(c, b.on) + " (channel " + b.channel + ") and " + radioName(c, a.on) + " (channel " + a.channel + ") disturb each other: use 1, 6 and 11");
  }));
  return out;
}
// Channels for boards that become hotspots: 3 and 9 while nobody else of ours is on 2.4 GHz, else what is left of 1, 6, 11. 0 = automatic.
function freeChannels(c, status, n) {
  const used = radios24(c, status);
  const left = used.length ? [1, 6, 11].filter(ch => !used.some(u => u.channel && Math.abs(u.channel - ch) < 3)) : [3, 9];
  return Array.from({ length: n }, (_, i) => left[i] || 0);
}
// "2 RC32 can be hotspots": null when there is nothing to set up, else { net, boards: [link], channels }
function quickSetup(c, status) {
  const net = netOn(c, "radio0") || (c.groups || []).find(isOn);
  const boards = (status.boards || []).filter(b => b.can?.includes("wifi")).map(b => linkOf(c, b.linkId)).filter(l => l && ["", "ap", "gateway"].includes(jobOf(c, l)) && !netOn(c, "wifi:" + l.id));
  return net && boards.length ? { net, boards, channels: freeChannels(c, status, boards.length) } : null;
}
function setQuick(c, q) { q.boards.forEach((l, i) => setJob(c, l.id, { job: jobOf(c, l) || "ap", wifiNet: q.net.id, wifiChannel: q.channels[i], halowNet: "keep" })); }
