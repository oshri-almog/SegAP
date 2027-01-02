// Status: what runs now, and the quick actions.
{
const UP = { down: ["", "Not connected"], checking: ["warn", "Checking the internet"], standby: ["good", "Ready, as a backup"], active: ["good", "In use"], failed: ["bad", "No internet"], refused: ["bad", "Not used"] };
const AP = { running: ["good", "On"], starting: ["warn", "Starting"], stopped: ["", "Off"], failed: ["bad", "Failed"] };
const TS = { running: ["good", "Connected"], starting: ["warn", "Connecting"], nostate: ["", "Not used"], needslogin: ["bad", "Must be enrolled again"], stopped: ["", "Stopped"] };
const SERVER = { off: ["", "Not enrolled"], enrolling: ["warn", "Enrolling"], tailnet: ["warn", "Waiting for Tailscale"], connecting: ["warn", "Connecting"], connected: ["good", "Connected"],
  waiting: ["warn", "Not connected, tries again"], removed: ["bad", "Removed on the server: enroll again"] };
const NOT_ON = {
  usbPort: ["Main USB port", "For a HaLow board, a computer, a phone or a router", "usb"],
  eth: ["Ethernet", "A module on the header, or a connector on the device", "ethernet"],
  usbeth: ["USB Ethernet", "An adapter on the USB port or the hub", "ethernet"],
  gps: ["GPS receiver", "On the header; positions of HaLow boards work without one", "location", c => put(c, "esp32.gps.mode", "auto")],
  espnow: ["ESP-NOW", "Sensors and switches with an ESP32, or this device's values for another gateway", "things"],
  storage: ["SD card", "Logs, traffic counts, track, copies of the settings", "card", c => put(c, "esp32.storage.enabled", true)],
};
var tailscaleState = s => TS[word(s?.state)] || ["", s?.state || "Not used"];
var serverState = s => SERVER[word(s?.state)] || ["", s?.state || "Not enrolled"];

const upText = u => {
  const [, w] = UP[word(u.state)] || ["", u.up ? u.internet ? "Internet works" : u.internet === false ? "No internet" : "Checking the internet" : "Not connected"];
  return list(u.problem || w, u.ip, u.rttMs > 0 && u.rttMs + " ms", signal(u.rssi), u.sinceS > 0 && "for " + duration(u.sinceS), u.backInS > 0 && "takes over again in " + u.backInS + " s", u.pinned && "chosen by hand");
};
const upKind = u => UP[word(u.state)]?.[0] ?? (u.up && u.internet ? "good" : u.problem || u.up && u.internet === false ? "bad" : u.up ? "warn" : "");
// The uplinks as they are, with "Use now": also on the page WAN / Uplinks
var uplinkList = s => {
  const use = (name, text) => async () => { await api("POST", "uplink/use", { name }); said(text); await refresh(); };
  const items = (s.uplinks || []).map(u => item(u.problem ? "bad" : upKind(u), uplinkLabel(u), upText(u),
    !u.current && u.up && button("Use now", use(u.name, uplinkLabel(u) + " is used now, as long as it works."), { ariaLabel: "Use " + uplinkLabel(u) + " now" })));
  if ((s.uplinks || []).some(u => u.pinned)) items.push(item(null, "Chosen by hand", "SegAP stays with this uplink while it works, until the next restart.", button("Back to automatic", use("auto", "SegAP chooses the uplink itself again."))));
  return items.length ? items : [empty("No uplink is set up.")];
};
// What a device on a network can be given: also on the map
var isBlocked = (c, mac) => (c.blockedMacs || []).some(x => x.toUpperCase() === mac.toUpperCase());
var block = mac => confirm("Block " + mac + "? It is thrown out and can't join any network of SegAP.") && save(x => { x.blockedMacs = [...(x.blockedMacs || []), mac.toUpperCase()]; }, "The device is blocked.");
var unblock = mac => save(x => { x.blockedMacs = x.blockedMacs.filter(y => y.toUpperCase() !== mac.toUpperCase()); }, "The device may join again.");
const deviceActions = (c, mac, ip) => {
  return [button("Copy", async () => { if (!await mapCopy(list(ip, mac))) throw { message: "This browser doesn't let the page copy." }; said("Copied: " + list(ip, mac)); }, { ariaLabel: "Copy the addresses of " + mac }),
    link("Fixed IP", "fixed/" + encodeURIComponent(mac) + "/" + (ip || "")),
    isBlocked(c, mac) ? button("Unblock", () => unblock(mac)) : button("Block", () => block(mac), { kind: "danger" })];
};
let c, hot, ups, devices, boards, rest, sensors, off, notes;
async function setHotspot(on) {
  const own = (live.segments || []).filter(s => s.on.startsWith("wifi:"));
  if (!on && !confirm("Stop every 2.4 GHz and 5 GHz hotspot?" + (own.length ? " " + list(own.map(s => radioName(c, s.on).split(" \u00b7")[0])) + " restart for it, about 15 seconds." : "") +
    " Devices on Wi-Fi are cut off until Start or a restart; if this device is one of them, it loses this page. HaLow access points and ports stay on.")) return;
  await api("POST", "hotspot/state", { on }, 30);
  said(on ? "The hotspots start." : "The hotspots are off.");
  await refresh();
}
function drawHotspot(s) {
  const h = s.hotspot || {}, [kind, text] = AP[word(h.state)] || ["", h.state || ""], on = word(h.state) === "running" || word(h.state) === "starting";
  const lines = (s.segments || []).map(x => item(x.problem ? "bad" : x.up ? "good" : "", radioName(c, x.on),
    list(x.problem || (!x.up && "off"), x.ssid, x.band === "5g" ? "5 GHz" : "", x.channel > 0 && "channel " + x.channel, groupOf(c, x.net)?.name, x.ip && x.ip + "/" + x.prefix, count(x.clients, "device"))));
  const use = el("select", {}, (c.profiles || []).map(p => el("option", { value: p.id, textContent: p.name + (p.ssid ? " (" + p.ssid + ")" : ""), selected: p.id === c.activeProfile })));
  use.addEventListener("change", async () => {
    use.disabled = true;
    try { await follow(await api("POST", "profile", { id: use.value }), "The hotspot profile is changed. Radios whose settings differ restart."); } catch (e) { said(reason(e), "bad"); use.value = c.activeProfile; }
    use.disabled = false;
  });
  return [el("ul", {}, item(kind, "Hotspot: " + text, h.reason || list(h.ssid, h.channel > 0 && "channel " + h.channel, h.ip && "this page: http://" + h.ip), button(on ? "Stop" : "Start", () => setHotspot(!on))), lines),
    (c.profiles || []).length > 1 && el("label", {}, "Hotspot profile", use)];
}
function boardItem(b) {
  const l = linkOf(c, b.linkId), [kind, text] = boardState(b);
  return item(kind, b.name || b.serial, list(text, l && jobText(c, l)), link(l && jobOf(c, l) ? "Open" : "What is this board for?", "usb/" + (l ? l.id : b.serial)));
}
function drawNotes(s) {
  const out = [], first = !(c.esp32?.wifi || []).length && !(s.boards || []).length, q = quickSetup(c, s), strange = (s.boards || []).filter(b => !linkOf(c, b.linkId) || jobOf(c, linkOf(c, b.linkId)) === "");
  if (!s.online && first) out.push(note("", "Next step: give SegAP internet. Choose a Wi-Fi network, or plug in a HaLow board.", row(link("Choose a Wi-Fi network", "uplinks"))));
  else if (s.online && !s.server?.enrolled && word(s.server?.state) !== "enrolling") out.push(note("", "SegAP is online. Next step, if you use a management server: enroll it there.", row(link("Enroll", "server"))));
  for (const b of strange) out.push(note("", (b.name || b.serial) + " is new: what is this board for?", row(link("Choose", "usb/" + (b.linkId || b.serial)))));
  if (q) {
    const many = q.boards.length > 1;
    out.push(note("", (many ? q.boards.length + " RC32 can be hotspots of " : q.boards[0].name + " can be a hotspot of ") + q.net.name + ", on " + (many ? "channels " : "channel ") +
      q.channels.map(x => x || "automatic").join(" and ") + ". " + (many ? "They restart" : "It restarts") + " for it, about 15 seconds.",
      row(button("Set up", () => save(x => setQuick(x, q), "The boards become hotspots of " + q.net.name + "."), { kind: "main" }))));
  }
  if (!s.radio?.fw?.problem) out.push(radioNote(s));       // a problem is among the warnings
  if (s.updates?.newer) out.push(note("", "SegAP " + s.updates.newer + " can be installed.", row(link("Updates", "system"))));
  const warnings = [...(s.warnings || [])];
  if (word(s.update?.state) === "failed" && s.update.message) warnings.push(s.update.message);
  if (warnings.length) out.push(note("warn", ...warnings));
  return out;
}
pages.add({
  id: "status", title: "Status", group: "Status", bar: true, icon: "M1 5.5 5 2l4 3.5M2.2 4.8V9h5.6V4.8",
  async open(root) {
    c = (await cfg.get()).config;
    hot = el("div"); ups = el("ul"); devices = el("ul"); boards = el("ul"); rest = el("ul"); sensors = el("div"); off = el("div"); notes = el("div");
    root.append(notes, el("div", { className: "cards" }, card("Hotspot", hot), card("Uplinks", ups, row(link("Order and settings", "uplinks"))), card("Connected devices", devices, row(link("Map and all devices", "map"))),
      card("HaLow boards", boards), card("Tailscale and server", rest), sensors, off));
  },
  draw(s) {
    redraw(notes, [s.online, s.server?.enrolled, s.boards?.map(b => [b.serial, b.linkId, b.can]), s.warnings, s.update, s.hotspot?.channel, s.segments, radioKey(s), s.updates?.newer], () => drawNotes(s).filter(Boolean));
    redraw(hot, [s.hotspot?.state, s.hotspot?.reason, s.hotspot?.channel, s.hotspot?.ip, s.segments], () => drawHotspot(s));
    redraw(ups, s.uplinks, () => uplinkList(s));
    redraw(devices, s.hotspot?.clients, () => (s.hotspot?.clients || []).length ? s.hotspot.clients.map(x => item("good", x.hostname || x.mac, list(x.ip, signal(x.rssi), x.connectedS >= 0 && "for " + duration(x.connectedS)), ...deviceActions(c, x.mac, x.ip))) : [empty("None")]);
    redraw(boards, s.boards, () => (s.boards || []).length ? s.boards.map(boardItem) : [empty("None plugged in.")]);
    redraw(rest, [s.tailscale, s.server], () => [["Tailscale", tailscaleState(s.tailscale), s.tailscale?.error || s.tailscale?.ip, "tailscale"], ["Management server", serverState(s.server), s.server?.message || s.server?.name, "server"]]
      .map(([name, [kind, text], more, page]) => item(kind, name, list(text, more), link("Open", page))));
    redraw(sensors, s.things, () => { const t = s.things, e = t?.espnow; if (!e || e.mode === "off") return []; const [kind, text] = thingsState(e);
      return card("Devices & sensors", el("ul", {}, item(t.silent ? "bad" : kind, "ESP-NOW: " + text, list(e.why, count(t.devices, "device"), t.silent > 0 && t.silent + " silent"), link("Open", "things")))); });
    redraw(off, s.notOn, () => (s.notOn || []).length ? card("Not switched on", hint("SegAP can't notice these parts while they are off."), el("ul", {}, s.notOn.map(x => NOT_ON[x] || [x, "", "system"]).map(([name, text, page, on]) =>
      item("", name, text, on ? button("Switch on", () => save(on, name + " is switched on.", page), { ariaLabel: "Switch on: " + name }) : link("Switch on", page))))) : []);
  },
});
}
