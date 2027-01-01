// The network map. buildMap and layoutMap are pure and tested with node (test/map), drawMap draws into an <svg>, mapView is the page's
// whole content (map, list, details). The model is the Android app's (netmap/NetworkMap.kt, MapLayout.kt), the look HaLowRouter's.
// Names come from outside unfiltered: they only ever go into textContent and attributes. Colours are classes (map.css), since the page's
// CSP forbids style=.
"use strict";

const MAP_PING_S = 15, MAP_BOARD_S = 30;        // this device's pings and a board's readings say nothing when older
const MAP_MEDIA = { halow: "HaLow", mesh: "HaLow mesh", wifi: "Wi-Fi 2.4 GHz", wifi5: "Wi-Fi 5 GHz", eth: "Ethernet", usb: "USB", none: "" };
const MAP_IFS = { halow: ["halow", "HaLow"], wifi: ["wifi", "Wi-Fi"], eth: ["eth", "Ethernet"], usb: ["usb", "USB"], usbeth: ["eth", "USB Ethernet adapter"], usbport: ["usb", "main USB port"] };
const MAP_ROLES = { ap: ["AP", "access point"], sta: ["STA", "client"], apsta: ["AP+STA", "access point and client"], gate: ["GATE", "mesh gateway"], mesh: ["MESH", "mesh point"], lan: ["LAN", "LAN"], wan: ["WAN", "uplink"] };
const MAP_SHORT = { apsta: "A+S", gate: "GW", mesh: "MP" };     // where the long ones don't fit
const MAP_STATES = {    // of a board: on its box, in its details
  STARTING: ["starting", "It is starting. That takes up to 30 seconds."],
  NO_LEASE: ["no answer", "It doesn't answer over USB. Wait a minute. If it stays like this, unplug it and plug it in again."],
  CONSOLE: ["network off", "USB networking is off on this board. Page USB, this board: turn it on."],
  BUSY: ["restarting", "Its settings are being changed. It is back in about 15 seconds."],
  OFF: ["switched off", "Its USB link is switched off. Page USB, this board: switch it on."],
  ERROR: ["has a problem", ""],
  GONE: ["unplugged", "It isn't plugged in any more, or has no power. Check its cable and the hub's power supply."],
};

const mapLow = s => String(s || "").toLowerCase();
const mapIp = ip => ip && ip !== "0.0.0.0" ? ip : null;
const mapDbm = v => v ? v : null;               // 0 = unknown

// What is known of one link, null = nothing. ap: how the access point (or the upper unit) hears the other end, far: how that end hears
// it; by network role, also where the map draws the link upside down. by: who measured the ping, age: seconds ago.
function mapStat(rtt, loss, by, age, ap, far) {
  rtt = rtt ?? null; loss = loss ?? null;
  const pinged = rtt != null || loss != null;
  return pinged || ap || far ? { rtt, loss, by: pinged ? by : null, age: pinged ? Math.round(age || 0) : null, ap: mapDbm(ap), far: mapDbm(far) } : null;
}

const mapMs = ms => ms < 1 ? "<1 ms" : Math.round(ms) + " ms";
// two: a link between two routers, where either side can be the one not known
function mapSignal(s, two) {
  if (!s || s.ap == null && s.far == null) return "";
  return (two ? (s.far ?? "—") + "/" + (s.ap ?? "—") : s.far != null && s.ap != null ? s.far + "/" + s.ap : s.ap ?? s.far) + " dBm";
}
function mapPing(s) {
  if (!s) return "";
  if (s.loss >= 100) return "no reply";
  return [s.rtt != null ? mapMs(s.rtt) : "", s.loss > 0 ? s.loss + "% loss" : ""].filter(Boolean).join(" · ");
}
function mapLevel(s) {
  if (!s) return "";
  return s.loss >= 100 ? "bad" : s.loss > 0 || s.rtt >= 200 || Math.min(s.ap ?? 0, s.far ?? 0) < -80 ? "warn" : "";
}

// The boards' answers that describe one HaLow network, put together. Of two records the one from a fresh answer wins, then a board's
// own word about itself, then the newer one.
class MapNet {
  constructor(boards, ownMacs, late, notes) {
    this.boards = boards;
    this.units = new Map();
    this.seen = new Map();          // devices by MAC
    this.routers = new Map();       // a unit's entries for other units: with several gateways each lists the same mesh point
    this.boardOf = new Map();       // the boards on USB by unit name
    this.nbrs = new Map();          // unit -> [[neighbour, it is the parent]]
    this.placed = new Map();        // unit -> the unit it hangs from, "" = this device or the top
    this.queue = [];
    this.mesh = false;
    for (const b of boards) this.collect(b, ownMacs, late, notes);
    // Every unit that has devices or is somebody's parent is one, even without a record of it
    for (const s of [...this.seen.values(), ...this.routers.values()]) this.need(s.d.unit);
    for (const u of [...this.units.values()]) this.need(u.parent);
    this.entry = new Map([...this.units.values()].map(u => [u.name, this.linkEntry(u)]));
    this.used = new Set(this.entry.values());
    for (const u of this.units.values()) if (u.parent && u.parent !== u.name) {
      this.near(u.parent).push([u.name, false]);
      this.near(u.name).push([u.parent, true]);
    }
  }
  need(name) { if (name && !this.units.has(name)) this.units.set(name, { name, parent: "", mac: "", ip: null, fresh: true }); }
  near(name) { return this.nbrs.get(name) || this.nbrs.set(name, []).get(name); }
  key(name) { const b = this.boardOf.get(name); return b ? "board:" + b.serial : `unit:${this.boards[0].serial}/${name}`; }

  collect(b, ownMacs, late, notes) {
    const k = b.clients, age = (b.clientsAgeS ?? 0) + late, fresh = b.state !== "GONE" && age <= MAP_BOARD_S, mesh = /^mesh/.test(b.halow?.mode || "");
    this.mesh ||= mesh;
    if (!this.boardOf.has(k.self)) this.boardOf.set(k.self, b);
    if (k.share === false) notes.push(`${k.self} doesn't share its device list with the other units, so only its own devices are shown. To change that, open the board's own page, DHCP & DNS.`);
    for (const r of k.units) {
      if (!r.name) continue;
      const u = { name: String(r.name), ip: mapIp(r.ip), mac: mapLow(r.mac), parent: String(r.parent || ""), fw: r.fw, self: !!r.self, ageS: r.age_s ?? 1e9, ifs: Array.isArray(r.ifs) ? r.ifs : null,
        battery: r.battery ?? null, gps: r.gps || null, upS: r.uptime_s == null ? null : r.uptime_s + age, fm: r.fm, fresh,
        rssi: fresh ? mapDbm(r.up_rssi) : null, rtt: fresh ? r.up_rtt_ms : null, loss: fresh ? r.up_loss : null, rttAge: (r.up_age_s || 0) + age };
      const o = this.units.get(u.name);
      if (!o || fresh && !o.fresh || fresh === o.fresh && (u.self && !o.self || !o.self && u.ageS < o.ageS)) this.units.set(u.name, u);
    }
    for (const r of k.devices || []) {
      const mac = mapLow(r.mac);
      if (!mac || ownMacs.has(mac)) continue;       // this device itself, as the board sees it
      const d = { ...r, mac, unit: String(r.unit || ""), host: r.host ? String(r.host) : "", ...(fresh ? {} : { rssi: null, rtt_ms: null, loss: null }) };
      // a HaLow link is a mesh link only where the board that says so is part of it
      const s = { d, mesh: mesh && (d.unit === k.self || d.host === k.self), fresh, age };
      this.keep(this.seen, mac, s);
      if (d.kind === "router") this.keep(this.routers, mapLow(d.unit) + " " + mac, s);
    }
  }
  keep(list, key, s) { const o = list.get(key); if (!o || this.beats(s, o)) list.set(key, s); }
  beats(a, b) {
    if (a.fresh !== b.fresh) return a.fresh;
    if (!!a.d.active !== !!b.d.active) return !!a.d.active;
    if (a.d.unit === b.d.unit && !!a.d.local !== !!b.d.local) return !!a.d.local;
    return (a.d.last_seen_s ?? 1e9) < (b.d.last_seen_s ?? 1e9);
  }
  isUnit(d, u) { return d.unit !== u.name && (u.mac && d.mac === u.mac || d.host === u.name); }
  // The link between a unit and its parent: the parent's entry for it
  linkEntry(u) {
    let best = null;
    if (u.parent) for (const s of this.routers.values()) if (s.d.unit === u.parent && this.isUnit(s.d, u) && (!best || this.beats(s, best))) best = s;
    return best;
  }
  // The board's own radio as a HaLow client: older firmware says its signal only in its status
  client(name, late) { const b = this.boardOf.get(name), h = b?.halow; return h?.mode === "sta" && h.up && b.state !== "GONE" && (b.statusAgeS ?? 1e9) + late <= MAP_BOARD_S ? h : null; }
  medium(e, child, late) {
    if (e) return e.d.iface === "halow" ? e.mesh ? "mesh" : "halow" : MAP_MEDIA[e.d.iface] ? e.d.iface : "none";
    return this.mesh ? "mesh" : this.client(child, late) ? "halow" : "none";
  }
  stat(child, e, medium, late) {
    const radio = medium === "halow" || medium === "none" ? this.client(child.name, late) : null, far = child.rssi ?? radio?.rssi;
    return e && (e.d.rtt_ms != null || e.d.loss != null) ? mapStat(e.d.rtt_ms, e.d.loss, e.d.unit, e.age, e.d.rssi, far)
      : mapStat(child.rtt, child.loss, child.name, child.rttAge, e?.d.rssi, far);
  }
}

// A board's job in a few words, and the networks its radios carry
function mapJob(b, uplink) {
  if (MAP_STATES[b.state]) return MAP_STATES[b.state][0];
  const on = b.on || [], wifi = on.find(x => x.on.startsWith("wifi:")), halow = on.some(x => x.on.startsWith("halow:")) || /^(ap|mesh_gw)$/.test(b.halow?.mode || "") && b.role === "lan";
  if (b.role === "wan") return "internet, " + (uplink === "usb:" + b.linkId ? "in use" : { standby: "standby", active: "standby", checking: "checking", failed: "failed", refused: "refused" }[b.uplink] || "down");
  if (b.role !== "lan") return "not used";
  if (wifi) return "hotspot" + (wifi.channel ? (halow ? " " : ", channel ") + wifi.channel : "") + (halow ? " + HaLow" : "");
  return halow ? b.halow?.mode === "mesh_gw" ? "mesh gateway" : "HaLow access point" : b.halow?.mode === "mesh_point" ? "mesh point" : "gets internet";
}
function mapBoardNote(b, listed, late) {
  const state = MAP_STATES[b.state]?.[1] || "", error = b.error ? b.error[0].toUpperCase() + b.error.slice(1).replace(/\.$/, "") + "." : "";
  const next = /password/i.test(b.error || "") ? "Page USB, this board: enter its login." : "", age = Math.round((b.statusAgeS ?? 0) + late);
  const silent = !state && !error && b.state === "READY" && (!listed ? "Waiting for the board's list of devices." : age > MAP_BOARD_S ? `It hasn't answered for ${mapAgo(age, "")}. What is shown below it is what it said last.` : "");
  return [error, next, state, silent].filter(Boolean).join(" ");
}

// data: GET /api/v1/map, and data.at: when it came (ms, as now). -> { nodes, links, notes }: parents before their children, "inet" first,
// "me" second. links: one per node with a parent, and with extra: true those between two boxes that both hang from somewhere else.
function buildMap(data, now) {
  const late = Math.max(0, now - (data.at ?? now)) / 1000, pings = late <= MAP_PING_S, me = data.me || {}, nets = data.networks || [];
  const boards = [...(data.boards || [])].sort((a, b) => String(a.linkId || "~").localeCompare(String(b.linkId || "~"), "en", { numeric: true }) || (a.serial < b.serial ? -1 : 1));
  const nodes = new Map(), notes = [], extra = new Map(), name = me.name || "This device", netName = id => nets.find(n => n.id === id)?.name || "";
  const add = (id, n) => { if (!nodes.has(id)) nodes.set(id, { id, title: "", lines: [], via: "", mark: "", ip: null, mac: null, parent: null, medium: "none", detail: "", stat: null, ...n }); };

  const port = String(data.uplink || ""), source = boards.find(b => port === "usb:" + b.linkId);
  const from = { wifi: ["wifi", "Wi-Fi"], eth: ["eth", "Ethernet"], usbeth: ["eth", "the USB Ethernet adapter"], usbport: ["usb", "the main USB port"] }[port] || (port.startsWith("usb:") ? ["usb", source?.name || "USB"] : null);
  add("inet", { kind: "inet", title: "Internet", lines: [from ? "via " + from[1] : "no internet now"], mark: from ? "" : "old" });
  add("me", { kind: "me", title: name, ip: mapIp(me.ip), parent: "inet", medium: from ? from[0] : "none", mark: "me", ifs: me.ifs || [], gps: me.gps, upS: me.uptimeS == null ? null : me.uptimeS + late,
    addresses: nets.filter(n => n.gateway).map(n => ["Network " + n.name, n.gateway]) });
  if (!pings) notes.push(`This device hasn't answered for ${mapAgo(Math.round(late), "")}. The map shows what it said last.`);

  const byName = (a, b) => !a.host - !b.host || mapLow(a.host).localeCompare(mapLow(b.host)) || (mapLow(a.mac) < mapLow(b.mac) ? -1 : 1);
  for (const c of [...(data.clients || [])].sort(byName)) {
    const on = String(c.on || ""), board = on.includes(":") && boards.find(b => on.endsWith(":" + b.linkId)), old = (c.ageS || 0) + late > MAP_PING_S;
    add("dev:" + mapLow(c.mac), { kind: "dev", own: true, title: c.host || "Unknown device", host: c.host || "", ip: mapIp(c.ip), mac: c.mac, parent: board ? "board:" + board.serial : "me", via: board ? board.name : name,
      net: c.net, detail: netName(c.net), medium: on === "radio0" ? c.band === "5g" ? "wifi5" : "wifi" : on.startsWith("halow") ? "halow" : on.startsWith("wifi") ? "wifi" : on === "usbport" ? "usb" : "eth",
      stat: old ? mapStat(null, null, "", 0, c.rssi) : mapStat(c.rttMs, c.loss, name, (c.ageS || 0) + late, c.rssi) });
  }

  // Boards of which one lists the other are in one HaLow network. The same name on two boards: two networks, lists go by name.
  const ownMacs = new Set(boards.map(b => mapLow(b.ownMac)).filter(Boolean)), groups = [];
  const lists = (a, b) => a.clients.self !== b.clients.self && a.clients.units.some(u => u.name === b.clients.self);
  for (const b of boards) if (b.clients?.self && Array.isArray(b.clients.units)) {
    const joined = groups.filter(g => g.some(o => lists(o, b) || lists(b, o)));
    if (!joined.length) { groups.push([b]); continue; }
    joined[0].push(b);
    for (const g of joined.slice(1)) { joined[0].push(...g); groups.splice(groups.indexOf(g), 1); }
  }
  const netsOf = groups.map(g => new MapNet(g, ownMacs, late, notes));

  const unit = (net, u, x) => {
    const e = x.upstream ? null : x.entry;
    return { kind: "unit", title: u.name, host: u.name, ip: u.ip || mapIp(e?.d.ip), mac: e?.d.mac || u.mac || null, mark: u.fresh && (x.entry?.d.active ?? true) ? "" : "old", seenS: x.entry?.d.last_seen_s,
      ifs: u.ifs, battery: u.battery, gps: u.gps, upS: u.upS, fw: u.fw, serial: null, fm: u.fm, ...x };
  };
  // 1. The boards, each where this device reaches it
  for (const b of boards) {
    const net = netsOf.find(n => n.boards.includes(b)), self = net?.boardOf.get(b.clients.self) === b ? net.units.get(b.clients.self) : null, gone = b.state === "GONE";
    const own = pings && !gone ? mapStat(b.rttMs, b.loss, name, late) : null, note = mapBoardNote(b, !!self, late), radio = (b.on || []).map(x => `${x.on.startsWith("halow") ? "HaLow" : "Wi-Fi"}: ${netName(x.net) || "network"}${x.channel ? ", channel " + x.channel : ""}`);
    add("board:" + b.serial, { ...(self ? unit(net, self, {}) : {}), kind: "board", title: b.name || b.clients?.self || b.serial, host: self?.name || "", serial: b.serial, linkId: b.linkId, ip: mapIp(b.ip) || self?.ip || null, parent: "me", via: name,
      medium: "usb", detail: mapJob(b, data.uplink), note, radio, halow: b.halow, mark: gone || b.state === "OFF" ? "old" : b.state === "ERROR" || b.state === "NO_LEASE" ? "bad" : note || b.state !== "READY" ? "warn" : "",
      addresses: self?.ip && mapIp(b.ip) && self.ip !== b.ip ? [["On the USB link", b.ip], ["Uplink", self.ip]] : [],
      stat: own || (self && b.role === "lan" && !self.parent ? mapStat(self.rtt, self.loss, self.name, self.rttAge) : null) });     // else its ping of its gateway, this device
    if (self) { net.placed.set(self.name, ""); net.queue.push(self.name); }
  }
  // 2. Each network outwards from its boards. A board's own access point hangs below it: "upstream"
  const spread = net => {
    for (let x; (x = net.queue.shift()) != null;) for (const [n, isParent] of net.near(x)) {
      const child = net.units.get(isParent ? x : n), parent = isParent ? n : x, e = net.entry.get(child.name), medium = net.medium(e, child.name, late), stat = net.stat(child, e, medium, late);
      if (net.placed.has(n)) {
        if (net.placed.get(n) !== x && net.placed.get(x) !== n && !extra.has(net.key(child.name))) extra.set(net.key(child.name), { from: net.key(parent), to: net.key(child.name), medium, stat });
        continue;
      }
      net.placed.set(n, x);
      const u = net.units.get(n);
      add(net.key(n), unit(net, u, { parent: net.key(x), via: isParent ? u.parent : x, medium, upstream: isParent, entry: e, stat }));
      net.queue.push(n);
    }
  };
  netsOf.forEach(spread);
  // 3. Units that no link leads to (another gateway with internet of its own): at the top
  for (const net of netsOf) for (const u of [...net.units.values()].sort((a, b) => !!a.parent - !!b.parent)) if (!net.placed.has(u.name)) {
    net.placed.set(u.name, "");
    add(net.key(u.name), unit(net, u, { parent: "inet", entry: net.entry.get(u.name), stat: net.stat(u, net.entry.get(u.name), "none", late) }));
    net.queue.push(u.name);
    spread(net);
  }
  // 4. End devices. Entries for units are links, not devices
  for (const net of netsOf) for (const s of [...net.seen.values()].sort((a, b) => a.d.unit.localeCompare(b.d.unit) || byName(a.d, b.d))) {
    const d = s.d, board = net.boardOf.get(d.unit), on = board?.on?.find(x => x.on === `${d.iface}:${board.linkId}`);
    if (net.used.has(s) || d.kind === "router" && [...net.units.values()].some(u => net.isUnit(d, u))) continue;
    add("dev:" + d.mac, { kind: "dev", title: d.host || "Unknown device", host: d.host, ip: mapIp(d.ip), mac: d.mac, parent: nodes.has(net.key(d.unit)) ? net.key(d.unit) : "inet", via: board ? board.name : d.unit,
      medium: net.medium(s), detail: on ? netName(on.net) : "", net: on?.net, mark: s.fresh && d.active ? "" : "old", seenS: d.last_seen_s, stat: mapStat(d.rtt_ms, d.loss, d.unit, s.age, d.rssi) });
  }

  const links = [], link = (from, to, medium, stat, two, extra) => {
    const signal = mapSignal(stat, two), ping = mapPing(stat);
    links.push({ from, to, medium, signal, ping, text: [signal, ping].filter(Boolean).join(" · "), level: mapLevel(stat), extra, stat });
  };
  for (const n of nodes.values()) {
    const where = [MAP_MEDIA[n.medium], n.upstream ? "upstream" : n.detail].filter(Boolean).join(" · ");
    n.conn = where;
    if (n.parent) link(n.parent, n.id, n.medium, n.stat, n.kind === "unit", false);
    if (n.kind !== "inet") n.lines = [n.ip || (n.own ? "getting an address" : "address not known"), n.kind === "me" ? "this device" : where || (n.kind === "unit" ? "router" : "")];
    if (n.kind === "dev") n.lines.push(links[links.length - 1].text);
  }
  for (const x of extra.values()) if (nodes.has(x.from) && nodes.has(x.to)) link(x.from, x.to, x.medium, x.stat, true, true);
  return { nodes: [...nodes.values()], links, notes };
}

// ---------------------------------------------------------------- where each box goes

const MAP_W = 152, MAP_SLOT = 170, MAP_LEVEL = 136, MAP_ROW = 66, MAP_PAD = 8, MAP_BUS = 9, MAP_LANE = 3;
const MAP_H = { inet: 46, me: 76, board: 76, unit: 76, dev: 58 };

// -> { width, height, box: { id: { x, y, w, h } }, path: [{ d, medium, level, label, ... }], order }. Routers are a tree from the top, each in
// a column of its own; a router's end devices hang in a column below it, on a grey line, left of its routers. Depends on the values
// (signal, ping) only in the texts.
function layoutMap(map) {
  const byId = new Map(map.nodes.map(n => [n.id, n])), kids = new Map(), up = new Map(), box = {}, path = [], order = [], done = new Set();
  for (const n of map.nodes) if (n.parent) (kids.get(n.parent) || kids.set(n.parent, []).get(n.parent)).push(n);
  for (const l of map.links) if (!l.extra) up.set(l.to, l);
  const UH = MAP_H.unit, mid = MAP_LEVEL - (MAP_LEVEL - UH) / 2;
  let width = 0, height = 0;
  const take = n => { done.add(n.id); order.push(n.id); };
  const put = (n, cx, y) => { const h = MAP_H[n.kind]; box[n.id] = { x: cx - MAP_W / 2, y, w: MAP_W, h }; height = Math.max(height, y + h + MAP_PAD); };
  const edge = (x1, y1, n, x2, y) => {
    const l = up.get(n.id) || {}, name = MAP_MEDIA[n.medium];
    path.push({ d: `M${x1} ${y1}V${y + mid}H${x2}V${y + MAP_LEVEL}`, medium: n.medium, level: l.level || "", to: n.id, label: [name, l.signal].filter(Boolean).join(" · "), label2: l.ping || "", x: x2 + 5, y: y + MAP_LEVEL - 18 });
    width = Math.max(width, x2 + 85 + 6 * name.length);        // room for the values, the same whatever they are
  };
  const lay = (n, x0, depth) => {        // from slot x0 -> [slots, centre]
    take(n);
    const y = MAP_PAD + depth * MAP_LEVEL, all = kids.get(n.id) || [], devs = all.filter(c => c.kind === "dev"), c0 = (x0 + .5) * MAP_SLOT;
    devs.forEach(take);
    let x = x0 + (devs.length ? 1 : 0);
    const at = [];
    for (const c of all) if (c.kind !== "dev" && !done.has(c.id)) { const [w, cx] = lay(c, x, depth + 1); x += w; at.push([c, cx]); }
    const cx = at.length ? ((devs.length ? c0 : at[0][1]) + at[at.length - 1][1]) / 2 : c0, bottom = y + MAP_H[n.kind];
    put(n, cx, y);
    for (const [c, ccx] of at) edge(cx, bottom, c, ccx, y);
    if (devs.length) {
      const bx = c0 - MAP_W / 2 - MAP_BUS, first = y + MAP_LEVEL, half = MAP_H.dev / 2;
      path.push({ d: `M${cx} ${bottom}V${bottom + MAP_BUS}H${bx}V${first + (devs.length - 1) * MAP_ROW + half}`, medium: "none", level: "", label: "" });
      devs.forEach((c, i) => {
        path.push({ d: `M${bx} ${first + i * MAP_ROW + half}H${c0 - MAP_W / 2}`, medium: c.medium, level: "", label: "", stub: true });
        put(c, c0, first + i * MAP_ROW);
      });
    }
    return [Math.max(1, x - x0), cx];
  };

  const inet = byId.get("inet"), roots = [];
  let x = 0;
  if (inet) {
    take(inet);
    for (const r of kids.get("inet") || []) {
      if (r.kind === "dev") { take(r); roots.push([r, (x + .5) * MAP_SLOT]); put(r, (x + .5) * MAP_SLOT, MAP_PAD + MAP_LEVEL); x++; }
      else { const [w, cx] = lay(r, x, 1); roots.push([r, cx]); x += w; }
    }
    const cx = roots.length ? (roots[0][1] + roots[roots.length - 1][1]) / 2 : MAP_SLOT / 2;
    put(inet, cx, MAP_PAD);
    for (const [r, rx] of roots) edge(cx, MAP_PAD + MAP_H.inet, r, rx, MAP_PAD);
  }
  for (const n of map.nodes) if (!done.has(n.id) && n.kind !== "dev") x += lay(n, x, 1)[0];      // a loop in the parents
  for (const n of map.nodes) if (!done.has(n.id)) { take(n); put(n, (x + .5) * MAP_SLOT, MAP_PAD + MAP_LEVEL); x++; }

  // Links the tree doesn't have. Between boxes of one row: just below them, each in a lane of its own, the shortest nearest; a lower one
  // reaches a little further into both boxes. Between two rows (the second internet board and the access point both use): down beside the
  // upper box and into the lower one's side. Never past a third box, which would look joined to it: the details have those.
  const rows = new Map(), sides = new Map();
  for (const l of map.links) if (l.extra) {
    const a = box[l.from], b = box[l.to];
    if (!a || !b || a.x === b.x) continue;
    if (a.y !== b.y) {
      const [u, w] = a.y < b.y ? [a, b] : [b, a], left = w.x < u.x, x0 = left ? u.x + 14 : u.x + u.w - 14, x1 = left ? u.x - 4 : u.x + u.w + 4, x2 = left ? w.x + w.w : w.x, side = w.x + (left ? "r" : "l") + w.y, n = sides.get(side) || 0;
      const y = u.y + u.h, y2 = w.y + 20 + 6 * n, free = (ax, ay, bx, by) => !Object.values(box).some(o => o.x < Math.max(ax, bx) && o.x + o.w > Math.min(ax, bx) && o.y < Math.max(ay, by) && o.y + o.h > Math.min(ay, by));
      if (n > 2 || !free(x1, y, x1, y2) || !free(x1, y2, x2, y2)) continue;
      sides.set(side, n + 1);
      path.push({ d: `M${x0} ${y}V${y + 4}H${x1}V${y2}H${x2}`, medium: l.medium, level: l.level, to: l.to, extra: true, label: l.signal || l.ping, label2: l.signal ? l.ping : "", x: x1 + (left ? 5 : -5), y: y + 18, anchor: left ? "" : "m-end" });
      continue;
    }
    const x1 = Math.min(a.x, b.x) + MAP_W - 14, x2 = Math.max(a.x, b.x) + 14, y = a.y + a.h;
    if (Object.values(box).some(o => o !== a && o !== b && o.x < x2 && o.x + o.w > x1 && o.y < y + MAP_BUS && o.y + o.h > a.y)) continue;
    (rows.get(y) || rows.set(y, []).get(y)).push({ l, x1, x2 });
  }
  for (const [y, row] of rows) {
    const taken = [];
    for (const c of row.sort((a, b) => a.x2 - a.x1 - b.x2 + b.x1)) for (let lane = 0; lane < 2; lane++) {
      const x1 = c.x1 - lane * 2 * MAP_LANE, x2 = c.x2 + lane * 2 * MAP_LANE, ly = y + MAP_LANE * (lane + 1);
      if (taken.some(t => t[0] === lane && t[1] <= x2 && x1 <= t[2])) continue;
      taken.push([lane, x1, x2]);
      path.push({ d: `M${x1} ${y}V${ly}H${x2}V${y}`, medium: c.l.medium, level: c.l.level, to: c.l.to, extra: true, label: lane ? "" : c.l.text, x: (x1 + x2) / 2, y: y + 21, anchor: "m-mid" });
      break;
    }
  }
  return { width: Math.max(width, x * MAP_SLOT, MAP_SLOT), height, box, path, order };
}

// ---------------------------------------------------------------- texts: details, list, legend

function mapAgo(s, tail = " ago") { return (s < 60 ? s + " s" : s < 3600 ? Math.floor(s / 60) + " min" : Math.floor(s / 3600) + " h " + Math.floor(s % 3600 / 60) + " min") + tail; }
function mapUp(s) { return s >= 86400 ? Math.floor(s / 86400) + "d " + Math.floor(s % 86400 / 3600) + "h" : s >= 3600 ? Math.floor(s / 3600) + "h " + Math.floor(s % 3600 / 60) + "m" : Math.floor(s / 60) + "m"; }
function mapGps(g) {
  if (!g || g.state === "off") return "";
  const n = typeof g.sats === "number" ? g.sats : typeof g.satellites === "number" ? g.satellites : null;
  return g.state === "fix" ? "fix" + (n != null ? " " + n : "") : g.state === "no fix" || g.state === "no-fix" ? "no fix" : g.state === "looking" ? "looking" : "no GPS";
}
function mapPingText(s) { const p = mapPing(s); return p ? [p, s.by ? "from " + s.by : "", s.age >= 10 ? mapAgo(s.age) : ""].filter(Boolean).join(" · ") : ""; }
function mapStatRows(s, ap, far) {
  return s ? [["Ping", mapPingText(s)], ["Signal at " + ap, s.ap != null ? s.ap + " dBm" : ""], ["Signal at " + far, s.far != null ? s.far + " dBm" : ""]] : [];
}

// A box's details as [label, text, can be copied]
function mapDetails(map, id) {
  const title = i => map.nodes.find(n => n.id === i)?.title || "its router", n = map.nodes.find(x => x.id === id), rows = [];
  if (!n) return rows;
  if (n.addresses?.length) for (const [label, ip] of n.addresses) rows.push([label, ip, true]);
  if (!n.addresses?.some(a => a[1] === n.ip)) rows.unshift(["IP address", n.ip, true]);
  rows.push(["Name", n.host, true], ["MAC address", n.mac && n.mac.toUpperCase(), true], ["Serial number", n.serial || n.fm, true]);
  const above = n.parent && n.parent !== "inet" ? title(n.parent) : "its router";
  rows.push(["Connection", n.kind === "inet" ? n.lines[0] : n.conn], ["Connected through", n.via], ["Router of", n.upstream ? above : ""]);
  for (const r of n.radio || []) rows.push(["Carries", r]);
  rows.push(...(n.upstream ? mapStatRows(n.stat, n.title, above) : mapStatRows(n.stat, above, n.title)));
  for (const l of map.links) if (l.extra && (l.from === id || l.to === id)) {
    rows.push([(MAP_MEDIA[l.medium] || "Link") + " link to", title(l.from === id ? l.to : l.from)]);
    rows.push(...(l.stat ? mapStatRows(l.stat, title(l.from), title(l.to)) : [["Ping", "not measured yet"]]));
  }
  rows.push(["Interfaces", (n.ifs || []).map(([i, r, up]) => `${MAP_IFS[i]?.[1] || i} ${MAP_ROLES[r]?.[1] || r}${up ? "" : " (down)"}`).join(", ")], ["Battery", n.battery != null ? n.battery + "%" : ""],
    ["GPS", mapGps(n.gps)], ["Running for", n.upS != null ? mapUp(n.upS) : ""], ["Last seen", n.seenS >= 10 ? mapAgo(n.seenS) : ""], ["Firmware", n.fw ? "HaLowRouter " + n.fw : ""]);
  const kids = map.nodes.filter(x => x.parent === id).length;
  if (kids && n.kind !== "inet") rows.push(["Connected to it", kids + (kids === 1 ? " device" : " devices")]);
  return rows.filter(r => r[1]);
}
function mapText(map, id) {
  const n = map.nodes.find(x => x.id === id);
  return [n?.title, n?.note, ...mapDetails(map, id).map(r => r[0] + ": " + r[1])].filter(Boolean).join("\n");
}
// Every device as a table for a spreadsheet
function mapTable(map, order) {
  const clean = v => String(v ?? "").replace(/[\t\r\n]+/g, " "), cells = s => [s?.rtt, s?.loss, s?.by, s?.ap, s?.far], title = id => map.nodes.find(n => n.id === id)?.title, rows = [];
  for (const id of order) {
    const n = map.nodes.find(x => x.id === id);
    if (!n || n.kind === "inet") continue;
    rows.push([n.title, n.ip, n.mac && n.mac.toUpperCase(), n.conn, n.via, ...cells(n.stat)]);
    for (const l of map.links) if (l.extra && l.to === id) rows.push([n.title + " to " + title(l.from), "", "", MAP_MEDIA[l.medium], title(l.from), ...cells(l.stat)]);
  }
  return [["Name", "IP", "MAC", "Connection", "Connected through", "Ping (ms)", "Loss (%)", "Pinged from", "Signal at the access point (dBm)", "Signal at the device (dBm)"], ...rows].map(r => r.map(clean).join("\t")).join("\n");
}
// Only what is on the map -> { media: [medium], texts }
function mapLegend(map) {
  const has = f => map.links.some(f), two = map.links.filter(l => l.signal.includes("/"));
  return { media: Object.keys(MAP_MEDIA).filter(m => m !== "none" && has(l => l.medium === m)), texts: [
    two.length && "-61/-58 dBm: the signal at the remote end / at its access point" + (two.some(l => l.signal.includes("—")) ? " (—: that end doesn't say it)" : ""),
    has(l => l.ping) && "4 ms · 20% loss: ping time and loss",
    has(l => l.level === "bad") && "no reply, dashed line: many devices don't answer pings",
    map.nodes.some(n => n.upstream) && "upstream: that unit's own HaLow router, where its internet comes from",
    map.nodes.some(n => n.mark === "old") && "pale: not seen any more, or an old answer"].filter(Boolean) };
}

// ---------------------------------------------------------------- drawing

const MAP_SVG = "http://www.w3.org/2000/svg", MAP_HTML = "http://www.w3.org/1999/xhtml";
const MAP_ICONS = {         // 10 x 10, HaLowRouter's
  halow: "M5 9.5V4.5M3.2 6.3a2.6 2.6 0 0 1 0-3.6M6.8 2.7a2.6 2.6 0 0 1 0 3.6M1.6 7.9a4.9 4.9 0 0 1 0-6.8M8.4 1.1a4.9 4.9 0 0 1 0 6.8",
  wifi: "M.8 4a6 6 0 0 1 8.4 0M2.4 5.7a3.7 3.7 0 0 1 5.2 0M4.4 7.6a1 1 0 0 1 1.2 0",
  eth: "M1 1.5h8v5.5H7v2H3V7H1zM3.5 3.5v1.5M5 3.5v1.5M6.5 3.5v1.5",
  usb: "M5 .8v8M3.4 2.4 5 .8l1.6 1.6M5 6.2 2.5 4.6V3.3M5 5.2l2.5-1.6V2.4M2 3.3h1M7 2.4h1M4.2 9.2h1.6",
  battery: "M.8 2.5h7.4v5H.8zM8.2 4h1v2h-1",
  gps: "M5 9.4S1.8 6.2 1.8 4a3.2 3.2 0 0 1 6.4 0C8.2 6.2 5 9.4 5 9.4zM5 3.2v1.4",
  clock: "M5 .9a4.1 4.1 0 1 0 .01 0M5 2.8V5l1.6 1",
};

// Makes the children of parent like list: [tag, attributes, text or children]. What is there already stays and only changes its texts and
// attributes, so focus, scrolling and a selection survive a refresh. Attribute key: which one it is, when that isn't its place.
function mapPut(parent, list, ns = MAP_HTML) {
  const old = new Map([...parent.childNodes].map(n => [n.mapKey, n]));
  const now = list.filter(Boolean).map(([tag, { key, ...attrs }, kids = []], i) => {
    const id = tag + " " + (key ?? i), n = old.get(id) || Object.assign(document.createElementNS(ns, tag), { mapKey: id, mapAttrs: {} });
    old.delete(id);
    for (const a of new Set([...Object.keys(n.mapAttrs), ...Object.keys(attrs)])) {
      const v = attrs[a];
      if (a.startsWith("on")) n[a] = v || null;
      else if (v == null || v === false) n.removeAttribute(a);
      else if (v !== n.mapAttrs[a]) n.setAttribute(a, v === true ? "" : v);
    }
    n.mapAttrs = attrs;
    if (Array.isArray(kids)) mapPut(n, kids, ns); else if (n.textContent !== String(kids)) n.textContent = kids;
    return n;
  });
  for (const n of old.values()) n.remove();
  now.forEach((n, i) => { if (parent.childNodes[i] !== n) parent.insertBefore(n, parent.childNodes[i] || null); });
}

const mapCut = (s, n) => s.length > n ? s.slice(0, n - 1) + "…" : s;
// A router's interfaces with their role, below them battery, GPS and how long it runs
function mapIconRows(n) {
  const wide = t => t.length * 5.6 + 3, list = n.ifs || [], role = (r, short) => short && MAP_SHORT[r] || MAP_ROLES[r]?.[0] || String(r), length = short => list.reduce((a, i) => a + 16 + wide(role(i[1], short)), -4);
  const icon = (k, x, y, c) => ["use", { href: "#map-" + k, x, y, width: 11, height: 11, class: "m-icon " + c }], short = length(false) > 136, squeeze = Math.min(1, 136 / Math.max(1, length(short)));
  let x = 8;
  const ifs = list.map(([i, r, up]) => {
    const c = "c-" + (MAP_IFS[i]?.[0] || "none"), t = role(r, short), at = x;
    x += 16 + wide(t);
    return ["g", up ? {} : { class: "m-down" }, [icon(MAP_IFS[i]?.[0] || "eth", at, 46, c), ["text", { x: at + 12, y: 55, class: "m-role " + c }, t]]];
  });
  const gps = mapGps(n.gps), small = [];
  x = 8;
  const value = (k, t, level, step) => { small.push(icon(k, x, 61, "c-none"), ["text", { x: x + 13, y: 70, class: "m-small " + level }, t]); x += step; };
  if (n.battery != null) value("battery", n.battery + "%", n.battery < 10 ? "bad" : n.battery < 25 ? "warn" : "", 40);
  if (gps) value("gps", gps, gps === "no fix" ? "warn" : "", 54);
  if (n.upS != null) value("clock", mapUp(n.upS), "", 0);
  return [ifs.length && ["g", squeeze < 1 ? { transform: `translate(8 0) scale(${squeeze.toFixed(3)} 1) translate(-8 0)` } : {}, ifs], ["g", {}, small]].filter(Boolean);
}

// Draws into svg (its size attributes are the caller's: zoom). selected: the id of the box that is marked. The boxes carry data-id.
function drawMap(svg, map, layout, selected) {
  const byId = new Map(map.nodes.map(n => [n.id, n])), lines = [], texts = [];
  for (const p of layout.path) {
    const c = `c-${p.medium} ${p.level}`, tip = p.extra || p.to && byId.get(p.to)?.kind !== "me";
    lines.push(["path", { d: p.d, class: `m-line ${c}${p.stub ? " m-stub" : ""}` }]);
    const at = { x: p.x, y: p.y, class: "m-label " + (p.anchor ? p.anchor + " " : "") + c }, [name, value] = p.extra ? ["", p.label] : [MAP_MEDIA[p.medium], p.label.slice(MAP_MEDIA[p.medium].length)];
    if (p.label) texts.push(["text", at, [["tspan", {}, name], ["tspan", { class: "m-value " + p.level }, value]]]);
    if (p.label2) texts.push(["text", { ...at, y: p.y + 13 }, [["tspan", { class: "m-value " + p.level }, p.label2]]]);
    if (tip) texts.push(["path", { d: p.d, class: "m-hit" }, [["title", {}, mapText(map, p.to)]]]);
  }
  const boxes = layout.order.map(id => {
    const n = byId.get(id), b = layout.box[id], click = n.kind !== "inet", level = map.links.find(l => l.to === id && !l.extra)?.level || "";
    const c = n.mark === "bad" || n.mark === "warn" ? n.mark : "c-" + n.medium;
    return ["g", { key: id, "data-id": id, class: `m-box m-${n.kind} ${n.mark ? "m-is-" + n.mark : ""} ${id === selected ? "m-sel" : ""}`, transform: `translate(${b.x},${b.y})`, tabindex: click ? 0 : null, role: click ? "button" : null,
      "aria-label": [n.title, ...n.lines, n.kind !== "dev" && map.links.find(l => l.to === id && !l.extra)?.text].filter(Boolean).join(", ") }, [
      ["title", {}, mapText(map, id)], ["rect", { width: b.w, height: b.h, rx: 6 }], ["text", { x: 8, y: 15, class: "m-name" }, mapCut(n.title, 21)], ["text", { x: 8, y: 29 }, mapCut(n.lines[0] || "", 24)],
      n.lines[1] && ["text", { x: 8, y: 41, class: "m-conn " + c }, mapCut(n.lines[1], 26)], n.lines[2] && ["text", { x: 8, y: 53, class: "m-conn m-value " + level }, mapCut(n.lines[2], 28)],
      ...(n.kind === "dev" || n.kind === "inet" ? [] : mapIconRows(n))]];
  });
  svg.setAttribute("viewBox", `0 0 ${layout.width} ${layout.height}`);
  mapPut(svg, [["defs", {}, Object.entries(MAP_ICONS).map(([k, d]) => ["symbol", { id: "map-" + k, viewBox: "0 0 10 10" }, [["path", { d }]]])], ["g", {}, lines], ["g", {}, texts], ["g", {}, boxes]], MAP_SVG);
}

// ---------------------------------------------------------------- the page's content

function mapCopy(text) {
  if (navigator.clipboard && isSecureContext) return navigator.clipboard.writeText(text).then(() => true, () => false);
  const t = document.createElement("textarea");         // plain HTTP: the browser offers no clipboard
  t.value = text; t.readOnly = true; t.className = "m-copy";
  document.body.append(t);
  t.select();
  const done = document.execCommand("copy");
  t.remove();
  return Promise.resolve(done);
}
const mapIpKey = ip => { const p = String(ip || "").split("."); return p.length === 4 ? p.reduce((a, s) => a * 256 + Number(s), 0) : Infinity; };

// A board that was pulled is no longer in the answer: it stays for ten minutes, pale. kept: serial -> the board, belongs to the caller.
function mapKeep(data, kept, now) {
  for (const b of data.boards || []) kept.set(b.serial, { ...b, last: now });
  for (const [serial, b] of kept) if (now - b.last > 600000) kept.delete(serial);
  const here = new Set((data.boards || []).map(b => b.serial));
  return { ...data, at: now, boards: [...(data.boards || []), ...[...kept.values()].filter(b => !here.has(b.serial)).map(b => ({ ...b, state: "GONE", error: null, uplink: null }))] };
}

// root: an empty element. actions(node) -> [{ text, run }]: buttons below a box's details. -> { show(answer), fail(text), select(id), close() }
function mapView(root, { actions = () => [] } = {}) {
  const make = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text) e.textContent = text; if (tag === "button") e.type = "button"; return e; };
  const button = (text, label, run) => { const b = make("button", "", text); if (label) b.setAttribute("aria-label", label); b.onclick = run; return b; };
  const bar = make("div", "m-bar"), zooms = make("span", "m-zooms"), message = make("p", "m-message", "Loading the map..."), scroll = make("div", "m-scroll"), legend = make("div", "m-legend"), listBox = make("div", "m-list"), rows = make("ul"), panel = make("div", "m-panel");
  const svg = document.createElementNS(MAP_SVG, "svg"), search = make("input"), sort = make("select"), tabs = { map: button("Map", "", () => tab("map")), list: button("Devices", "", () => tab("list")) };
  const kept = new Map();
  let data = null, map = null, layout = null, zoom = 0, selected = null, shown = "map", closed = false;

  message.setAttribute("role", "status");
  svg.setAttribute("role", "group"); svg.setAttribute("aria-label", "Network map");
  search.type = "search"; search.placeholder = "Search"; search.setAttribute("aria-label", "Search the devices"); search.oninput = () => drawList();
  sort.setAttribute("aria-label", "Order"); sort.onchange = () => drawList();
  for (const [v, t] of [["map", "Map order"], ["name", "Name"], ["ip", "IP address"], ["conn", "Connection"]]) { const o = make("option", "", t); o.value = v; sort.append(o); }
  const copyList = button("Copy the device list", "", () => map && mapCopy(mapTable(map, layout.order)).then(ok => said(copyList, ok)));
  const tools = make("div", "m-bar");
  zooms.append(button("+", "Larger", () => scale(zoom * 1.25)), button("−", "Smaller", () => scale(zoom / 1.25)), button("Fit", "Fit the map into the window", () => { scale(fit()); }));
  bar.append(tabs.map, tabs.list, zooms);
  tools.append(search, sort, copyList);
  scroll.append(svg); listBox.append(tools, rows);
  panel.hidden = true; panel.setAttribute("role", "region"); panel.setAttribute("aria-label", "Details");
  root.replaceChildren(bar, message, scroll, listBox, panel, legend);
  scroll.onclick = e => { const g = e.target.closest?.("[data-id]"); if (g && g.dataset.id !== "inet") select(g.dataset.id); };
  scroll.onkeydown = e => { if (e.key === "Enter" || e.key === " ") { const g = e.target.closest?.("[data-id]"); if (g) { e.preventDefault(); select(g.dataset.id); panel.querySelector("button")?.focus(); } } };
  root.onkeydown = e => { if (e.key === "Escape" && selected) { const id = selected; select(null); focusBox(id); } };
  tab("map");

  function said(b, ok) { const t = b.textContent; if (b.mapSaid) return; b.mapSaid = true; b.textContent = ok ? "Copied" : "Copying isn't possible here"; setTimeout(() => { b.textContent = t; b.mapSaid = false; }, 1500); }
  function tab(name) {
    shown = name;
    for (const [k, b] of Object.entries(tabs)) b.setAttribute("aria-pressed", k === name);
    scroll.hidden = zooms.hidden = name !== "map"; listBox.hidden = name !== "list";
    if (map) draw();
  }
  const fit = () => Math.min(1.25, scroll.clientWidth / layout.width, Math.max(260, innerHeight * .7) / layout.height);
  function scale(z, id) {             // the middle stays, or box id comes there
    z = Math.max(.35, Math.min(2.5, z));
    const b = id && layout.box[id], x = b ? b.x + b.w / 2 : (scroll.scrollLeft + scroll.clientWidth / 2) / (zoom || 1), y = b ? b.y + b.h / 2 : (scroll.scrollTop + scroll.clientHeight / 2) / (zoom || 1);
    zoom = z;
    svg.setAttribute("width", Math.round(layout.width * z)); svg.setAttribute("height", Math.round(layout.height * z));
    scroll.scrollLeft = x * z - scroll.clientWidth / 2; scroll.scrollTop = y * z - scroll.clientHeight / 2;
  }
  function focusBox(id) { for (const g of svg.querySelectorAll("[data-id]")) if (g.dataset.id === id) return g.focus({ preventScroll: true }); }
  function draw() {
    if (shown === "map") {
      drawMap(svg, map, layout, selected);
      if (!zoom && scroll.clientWidth) { const z = fit(); if (z >= .55) scale(z); else scale(1, "me"); }
      else if (zoom) { svg.setAttribute("width", Math.round(layout.width * zoom)); svg.setAttribute("height", Math.round(layout.height * zoom)); }
    } else drawList();
    const l = mapLegend(map);
    mapPut(legend, [...l.media.map(m => ["span", { key: m }, [["i", { class: "m-swatch c-" + m }], ["span", {}, MAP_MEDIA[m]]]]), ...(shown === "map" ? l.texts : []).map(t => ["span", { key: t }, t])]);
    tabs.list.textContent = `Devices (${map.nodes.length - 1})`;
    drawPanel();
  }
  function drawList() {
    if (!map) return;
    const q = mapLow(search.value).trim(), key = { name: n => mapLow(n.title), conn: n => n.conn }[sort.value], byId = new Map(map.nodes.map(n => [n.id, n]));
    let list = layout.order.map(id => byId.get(id)).filter(n => n.kind !== "inet" && (!q || [n.title, n.ip, n.mac, n.conn, n.via].some(v => mapLow(v).includes(q))));
    if (sort.value === "ip") list.sort((a, b) => { const x = mapIpKey(a.ip), y = mapIpKey(b.ip); return x < y ? -1 : x > y ? 1 : 0; });
    else if (key) list.sort((a, b) => key(a).localeCompare(key(b), "en", { numeric: true }));
    mapPut(rows, list.length ? list.map(n => { const l = map.links.find(x => x.to === n.id && !x.extra); return ["li", { key: n.id }, [["button", { type: "button", class: "m-row" + (n.mark === "old" ? " m-is-old" : ""), onclick: () => select(n.id) }, [
      ["b", {}, n.title], ["small", {}, [n.ip, n.conn || (n.kind === "me" ? "this device" : ""), n.via && "through " + n.via].filter(Boolean).join(" · ")], ["small", { class: l?.level || "" }, l?.text || ""]]]]]; }) : [["li", {}, q ? "No device matches the search." : "No devices yet."]]);
  }
  function drawPanel() {
    const n = map?.nodes.find(x => x.id === selected);
    panel.hidden = !n;
    if (!n) { selected = null; return mapPut(panel, []); }
    mapPut(panel, [["div", { class: "m-bar" }, [["h3", {}, n.title], ["button", { type: "button", "aria-label": "Close the details", onclick: () => { const id = selected; select(null); focusBox(id); } }, "Close"]]],
      n.note && ["p", { key: "note", class: n.mark === "bad" ? "bad" : "warn" }, n.note],
      ["dl", { key: n.id }, mapDetails(map, n.id).flatMap(([label, text, copy], i) => [["dt", { key: i }, label], ["dd", { key: i }, [["span", {}, text], copy && ["button", { type: "button", "aria-label": "Copy " + label, onclick: e => { const b = e.currentTarget; mapCopy(text).then(ok => said(b, ok)); } }, "Copy"]]]])],
      ["div", { key: "do " + n.id, class: "m-bar" }, [["button", { type: "button", onclick: e => { const b = e.currentTarget; mapCopy(mapText(map, n.id)).then(ok => said(b, ok)); } }, "Copy all"],
        shown === "list" && ["button", { key: "map", type: "button", onclick: () => { const id = n.id; tab("map"); scale(Math.max(zoom, .8), id); focusBox(id); } }, "Show on map"],
        ...actions(n).map(a => ["button", { key: a.text, type: "button", onclick: () => a.run(n) }, a.text])]]]);
  }
  function select(id) { selected = id; if (map) { if (shown === "map") drawMap(svg, map, layout, selected); drawPanel(); } }
  function build(text) {
    if (closed || !data) { if (!closed) message.textContent = text || ""; return; }
    map = buildMap(data, Date.now());
    layout = layoutMap(map);
    message.textContent = [text, ...map.notes].filter(Boolean).join(" ");
    draw();
  }
  return {
    show(answer) { data = mapKeep(answer, kept, Date.now()); build(""); },
    fail(text) { build(text); },          // the values age, the map stays
    select,
    close() { closed = true; root.replaceChildren(); },
  };
}

if (typeof module !== "undefined") module.exports = { buildMap, layoutMap, drawMap, mapDetails, mapText, mapTable, mapLegend, mapKeep, mapView, mapPut };
