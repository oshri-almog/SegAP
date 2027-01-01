// USB: the main port, the boards, and the form "What is this board for?".
{
const BOARD = { starting: ["warn", "Starting"], ready: ["good", "Ready"], nolease: ["bad", "Gives SegAP no address"], console: ["warn", "Its USB network is switched off"], busy: ["warn", "Changing its settings, or restarting"],
  off: ["", "Switched off in the settings"], error: ["bad", "Error"] };
const PORT = { console: ["", "Console and flashing"], held: ["bad", "Waits: a computer is plugged in"], boards: ["good", "Takes HaLow boards"], waiting: ["warn", "Ready, nothing is plugged in"], running: ["good", "Connected"], asleep: ["warn", "The other side sleeps"], error: ["bad", "Error"] };
const LOGIN = { unknown: "Its login isn't known yet", refused: "It refuses the login", asked: "The management server was asked for its login", locked: "Too many wrong logins: it accepts none for a while" };
const COMPUTER = "A computer is plugged into the main USB port: unplug it, then switch again";
let c, draws;
const linkFor = b => linkOf(c, b.linkId);
const boardFor = l => (live.boards || []).find(b => b.linkId === l.id || b.serial === l.serial);
var boardState = b => {
  const [kind, text] = BOARD[word(b.state)] || ["", b.state || ""], login = LOGIN[word(b.login)];
  if (b.failed) return ["bad", "Settings not taken: " + b.failed];
  if (login || /wrong RC32 password/.test(b.error)) return [word(b.login) === "asked" ? "warn" : "bad", list(login || LOGIN.refused, b.loginWhy)];
  return [b.error ? "bad" : kind, list(b.error || text, b.pending && "new settings wait to be sent", b.factoryLogin && "still has HaLowRouter's own password")];
};
const air = b => { const h = b.halow || {}; return h.mode && h.mode !== "off" ? list({ sta: "client", ap: "access point", mesh_gw: "mesh gateway", mesh_point: "mesh point" }[h.mode], h.up ? "working" : "not connected", h.khz > 0 && (h.khz / 1000).toFixed(1) + " MHz", signal(h.rssi)) : h.mode ? "off" : ""; };

// ---- the main port
function mainPort(root) {
  const state = el("ul"), use = at(c, "esp32.usbPort.use") || "console", net = use === "network", is = roleOf(c, "usbport");
  draws.push(s => redraw(state, [s.usbPort, s.ports], () => { const [kind, text] = PORT[word(s.usbPort?.state)] || ["", "Console and flashing"]; return [item(s.usbPort?.why && !["waiting", "asleep"].includes(word(s.usbPort.state)) ? "bad" : kind, text, s.usbPort?.why || ""), net && portState(s, "usbport")]; }));
  const f = fields("", c), choice = el("select", {}, [["boards", "HaLow board"], ["lan", "LAN: give the connected device internet"], ["wan", "WAN: get internet from the connected device"], ["console", "Console and flashing only"]]
    .map(([v, t]) => el("option", { value: v, textContent: t, selected: v === (net && is !== "off" ? is : net ? "console" : use) })));
  const nets = el("select", {}, el("option", { value: "", textContent: "Choose a network", disabled: true, selected: !netOn(c, "usbport") }), c.groups.map(g => el("option", { value: g.id, textContent: g.name, selected: netOn(c, "usbport")?.id === g.id })));
  const r = fields("", c);
  r.own("esp32.usbPort.use", choice, () => choice.value);
  r.own("groups[].on", nets, () => nets.value);
  const lan = el("div", {}, el("label", {}, "Network", nets), f.check("esp32.usbPort.offerGateway", "The connected device uses this internet", { def: true, hint: "Off: a computer keeps its own internet and only reaches SegAP" }));
  const wan = el("div", {}, hint("Switch internet sharing on for the adapter \"SegAP\" on the computer or phone. An iPhone can't do that."), addressFields(f, "esp32.usbPort.address"));
  const show_ = () => { lan.hidden = choice.value !== "lan"; wan.hidden = choice.value !== "wan"; };
  choice.addEventListener("change", show_);
  show_();
  root.append(card("Main USB port", state, form([el("label", {}, "What is this port for?", choice), lan, wan,
    hint("A change restarts SegAP. A HaLow board and the network adapter can't share the port. The speed is about 5 Mbit/s. To flash with a cable: plug the computer in and press RST.")], "Save", async () => {
    const to = choice.value, job = to === "lan" || to === "wan" ? "network" : to;
    if (to === "lan" && !nets.value) throw { message: "Choose the network for this port." };
    if (job !== use) {
      if (job !== "console" && (await api("POST", "usb/console-computer")).computer && !confirm(COMPUTER + ". Switch anyway?")) return "";
      if (!confirm("SegAP restarts for this, about 30 seconds. Log in again afterwards and keep the change, else it goes back. Go on?")) return "";
    }
    return save(x => {
      if (to !== is) setPort(x, "usbport", job === "network" ? to : "off", nets.value);
      else if (to === "lan") setCarrier(x, "usbport", nets.value);
      if (job !== use) put(x, "esp32.usbPort.use", job);
      f.store(x);
    }, job !== use ? "Saved. SegAP restarts in a moment." : "Saved.");
  })));
}

// ---- the list
function boardCard(b, l) {
  const state = el("ul"), facts = el("div"), act = el("div"), id = l?.id || b.serial, name = l?.name || b.name || b.serial;
  draws.push(s => {
    const now = (s.boards || []).find(x => x.serial === (b || l).serial);
    redraw(state, [now?.state, now?.login, now?.loginWhy, now?.error, now?.failed, now?.pending, !now], () => { const [kind, text] = now ? boardState(now) : ["", "Not plugged in"]; return item(kind, name, text); });
    redraw(facts, [now?.halow, now?.ip, now?.fw, now?.where, now?.uplinks], () => pairs([["Job", l ? jobText(c, l) : "Not chosen yet"], ["HaLow", now && air(now)], ["Plugged in at", now?.where], ["Address", now?.ip], ["Firmware", now?.fw], ["Serial number", (b || l).serial]]));
    redraw(act, [!!now, now?.failed, now?.login], () => row(link(l && jobOf(c, l) ? "What is this board for?" : "Choose what it is for", "usb/" + id), now && l && link("Manage", "usb/" + id + "/manage"), now && word(now.login || "ok") !== "ok" && link("Enter its login", "usb/" + id + "/manage"),
      now?.failed && button("Try again", async () => { await api("POST", "board/try-again", { serial: now.serial }); said("The settings are sent again."); await refresh(); })));
  });
  return card("", state, facts, act);
}

// ---- What is this board for?
function jobForm(root, l, b) {
  const h = l.halow || {}, job = jobOf(c, l), can = canOf(b), name = l.name, on = { wifi: "wifi:" + l.id, halow: "halow:" + l.id }, radio = activeProfile(c).radios?.[on.wifi] || {};
  const cannot = { internet: "", ap: can && !can.includes("ap") && !can.includes("wifi") && "This board has HaLow client only", gateway: can && !can.includes("mesh") && "This board can't be in a mesh", point: can && !can.includes("mesh") && "This board can't be in a mesh", none: "" };
  const choices = Object.entries(JOBS).map(([k, text]) => [k, el("input", { type: "radio", name: "job", value: k, checked: k === job, disabled: !!cannot[k] }), text]);
  const now = () => choices.find(x => x[1].checked)?.[0] || "";
  // what the radios carry
  const nets = (kind, more = []) => el("select", {}, el("option", { value: "", textContent: kind === "wifi" ? "None: Wi-Fi off" : "None: HaLow off", selected: !netOn(c, on[kind]) }), more, c.groups.map(g => el("option", { value: g.id, textContent: g.name + (isOn(g) ? "" : " (switched off)"), selected: netOn(c, on[kind])?.id === g.id })));
  const f = fields("usbLinks[].", l), r = fields("", c);
  const keep = l.mode === "PHONE_ROUTER" || !job ? !l.halow && !netOn(c, on.halow) && el("option", { value: "keep", textContent: "As the board is set up now", selected: true }) : null;
  const wifiNet = nets("wifi"), halowNet = nets("halow", keep ? [keep] : []);
  for (const s of [wifiNet, halowNet]) r.own("groups[].on", s, () => s.value);
  const wifiChannel = el("select", {}, [0, ...Array.from({ length: 11 }, (_, i) => i + 1)].map(n => el("option", { value: n, textContent: n ? "Channel " + n : "Automatic", selected: n === (radio.channel ?? 0) })));
  r.own("profiles[].radios.*.channel", wifiChannel, () => Number(wifiChannel.value));
  if (!netOn(c, on.wifi)) wifiChannel.value = freeChannels(c, live, 1)[0];
  const over = el("select", {}, [["halow", "HaLow: join an access point"], ["asis", "As the board is set up now (HaLow, its Wi-Fi, Ethernet or mesh)"]].map(([v, t]) => el("option", { value: v, textContent: t, selected: v === (h.mode === "sta" || !job ? "halow" : "asis") })));
  // the HaLow network
  const own = el("input", { type: "checkbox", checked: !h.ssid });
  const ssid = f.text("halow.ssid", "HaLow network", { raw: true, maxLength: 32 }), password = f.password("halow.password", "Its password", { maxLength: 63, placeholder: h.password ? "Leave empty to keep it" : "" }), open = f.check("halow.open", "Open network, without a password");
  const region = regionField(f, "halow.region", "HaLow region", "Two letters, like US. Empty: " + (at(c, "esp32.halowRegion") || "as the board has it")), power = f.num("halow.txPower", "HaLow power in dBm (0 = as the board has it)", { min: 0, max: 30 }), stations = f.num("halow.maxStations", "HaLow devices at most (0 = as the board has it)", { min: 0, max: 8 });
  const channel = f.num("halow.channel", "HaLow channel (0 = chosen by SegAP)", { min: 0, max: 255 }), width = f.pick("halow.bw", "Width", [[0, "Chosen by SegAP"], [1, "1 MHz"], [2, "2 MHz"], [4, "4 MHz"], [8, "8 MHz"]], { def: 0 });
  const offered = el("select", {}), offer = el("label", { hidden: true }, "HaLow channel", offered), typed = el("div", { className: "two" }, channel, width);
  offered.addEventListener("change", () => { const [n, w] = offered.value.split("/"); channel.querySelector("input").value = n; width.querySelector("select").value = w; });
  const say_ = el("p", { className: "msg", role: "status" }), found = el("ul"), ticks = el("div");
  // The board's own list for its region; without it the numbers stay
  const loadChannels = async () => {
    const code = region.querySelector("input").value || at(c, "esp32.halowRegion") || "";
    if (!b) return;
    try {
      const call = () => api("GET", "board/halow-channels?serial=" + b.serial + (code && "&region=" + code)), { channels } = await job2(call, 40);
      if (!channels?.length) return;
      const is = f.value("halow.channel") + "/" + f.value("halow.bw"), all = [["0/0", "Chosen by SegAP"], ...channels.map(x => [x.ch + "/" + x.bw, x.ch + " (" + x.bw + " MHz wide, " + (x.freq_khz / 1000).toFixed(1) + " MHz)"])];
      if (!all.some(x => x[0] === is)) all.push([is, is.replace("/", ", ") + " MHz (as it is set)"]);
      offered.replaceChildren(...all.map(([v, t]) => el("option", { value: v, textContent: t, selected: v === is })));
      offer.hidden = false;
      typed.hidden = true;
    } catch (e) { say(say_, "The board's channels couldn't be read: " + reason(e) + ". Type numbers instead.", ""); }
  };
  region.querySelector("input").addEventListener("change", loadChannels);
  // Access points: "only these" as ticks
  let bases = h.bases || [];
  const drawTicks = all => ticks.replaceChildren(el("fieldset", {}, el("legend", { textContent: "Only these access points (none ticked: any with this name)" }), [...new Map([...bases.map(x => [x.toUpperCase(), ""]), ...all.map(x => [x.bssid.toUpperCase(), list("channel " + x.channel, signal(x.rssi))])])].map(([mac, text]) => {
    const i = el("input", { type: "checkbox", checked: bases.some(x => x.toUpperCase() === mac) });
    i.addEventListener("change", () => { bases = i.checked ? [...bases, mac] : bases.filter(x => x.toUpperCase() !== mac); });
    return el("label", { className: "check" }, i, el("span", {}, mac, el("small", { textContent: text })));
  })));
  f.own("halow.bases", ticks, () => bases);
  if (bases.length) drawTicks([]);
  const scan = button("Search for HaLow networks", async () => {
    say(say_, "The board searches. This takes up to a minute.");
    const a = await job2(() => api("POST", "board/halow-scan", { serial: b.serial }), 90);
    if (a.error) throw { message: "The board says: " + a.error };
    const names = [...new Set((a.results || []).map(x => x.ssid).filter(Boolean))];
    say(say_, names.length ? "" : "No HaLow network found.");
    found.replaceChildren(...names.map(n => { const all = a.results.filter(x => x.ssid === n), best = Math.max(...all.map(x => x.rssi)); return item("", n, list(count(all.length, "access point"), signal(best)), button("Choose", () => { ssid.querySelector("input").value = n; bases = []; drawTicks(all); password.querySelector("input").focus(); }, { ariaLabel: "Choose " + n })); }));
  }, { msg: say_, disabled: !b });
  const wifiBox = el("div", {}, el("label", {}, "Network on Wi-Fi 2.4 GHz", wifiNet), el("label", {}, "Wi-Fi channel", wifiChannel)), halowBox = el("label", {}, "Network on HaLow", halowNet), ownBox = el("label", { className: "check" }, own, el("span", {}, "The network's own name and password", el("small", { textContent: "The name gets the ending -HaLow" })));
  const name_ = el("div", {}, ssid, password, open), search = el("div", {}, row(scan), say_, found, ticks), channels = el("div", {}, offer, typed), more = fold("More HaLow settings", el("div", { className: "two" }, region, power, stations));
  const overBox = el("label", {}, "Where its internet comes from", over), line = el("p", { className: "hint" }), warn = el("div");
  const shown = () => {
    const j = now(), takes = j === "ap" || j === "gateway", hasHalow = takes ? halowNet.value && halowNet.value !== "keep" : j === "point" || j === "internet" && over.value === "halow", ready = j !== "";
    line.textContent = JOB_LINES[j] || "Choose one. SegAP changes the board's settings for it, and the board restarts, about 15 seconds.";
    overBox.hidden = j !== "internet";
    wifiBox.hidden = !takes || !!can && !can.includes("wifi");
    halowBox.hidden = !takes || !!can && !can.includes("ap") && j === "ap";
    ownBox.hidden = !takes || !hasHalow;
    name_.hidden = !hasHalow || takes && own.checked;
    search.hidden = !(j === "internet" && hasHalow);
    channels.hidden = !hasHalow || j === "internet";
    more.hidden = !hasHalow || !ready;
    stations.hidden = !takes;
    password.hidden = f.value("halow.open");
    ssid.firstChild.textContent = j === "gateway" || j === "point" ? "Mesh name" : "HaLow network";
    halowBox.firstChild.textContent = j === "gateway" ? "Network in the mesh" : "Network on HaLow";
    const out = [];
    if (takes && b?.factoryLogin) out.push("The board still has HaLowRouter's own password. It gets a new random one, kept here and given to the management server: every device on its Wi-Fi could try the old one.");
    if (takes && !b) out.push("The board isn't plugged in: channels are numbers here, and it gets its settings when it comes.");
    if (takes && wifiNet.value && ["radio0", ...carriers(c, live).map(x => x[0]).filter(x => x.startsWith("wifi:") && x !== on.wifi)].some(x => netOn(c, x)?.id === wifiNet.value)) out.push("Devices on different radios reach each other by address, but don't find each other by themselves (casting, printers).");
    if (takes && wifiNet.value && Number(wifiChannel.value)) for (const x of radios24(c, live)) if (x.on !== on.wifi && x.channel && Math.abs(x.channel - wifiChannel.value) < 5) out.push(name + " (channel " + wifiChannel.value + ") and " + radioName(c, x.on) + " (channel " + x.channel + ") disturb each other: use 1, 6 and 11.");
    if (job === "internet" && j && j !== job && !(live.uplinks || []).some(u => upKey(u.name) !== "usb:" + l.id && u.up && u.internet)) out.push("SegAP has its internet from this board, and no other uplink works now: it goes offline.");
    redraw(warn, out, () => out.length ? note("warn", ...out) : []);
  };
  const work = async () => {
    const j = now(), takes = j === "ap" || j === "gateway";
    if (!j) throw { message: "Choose what this board is for." };
    if (takes && !wifiNet.value && !halowNet.value) throw { message: "Choose a network for its Wi-Fi or its HaLow radio." };
    if (j === "gateway" && (!halowNet.value || halowNet.value === "keep")) throw { message: "Choose the network in the mesh." };
    const named = !takes || !own.checked, pinned = takes || j === "none" ? pinnedTo(c, "usb:" + l.id) : [];
    if (pinned.length && !confirm(list(pinned) + " uses this board for internet. It will use every uplink then. Go on?")) return "";
    const g = k => f.value("halow." + k), old = l.halow || {}, set = k => g(k) || old[k] !== undefined ? g(k) : undefined, typedPassword = password.querySelector("input").value;
    const w = { job: j, over: over.value, wifiNet: wifiBox.hidden ? "" : wifiNet.value, halowNet: halowBox.hidden ? "" : halowNet.value, wifiChannel: Number(wifiChannel.value),
      halow: { ssid: named ? g("ssid") : "", password: named ? typedPassword : "", open: named && g("open") || undefined, region: set("region"), txPower: set("txPower"), maxStations: set("maxStations"), channel: set("channel"), bw: set("bw"), bases: bases.length || old.bases ? bases : undefined } };
    return save(x => setJob(x, l.id, w), "Saved. " + name + " gets its settings now and restarts, about 15 seconds.", "usb");
  };
  const fo = form([el("fieldset", {}, el("legend", { textContent: "Its job" }), choices.map(([k, i, text]) => el("label", { className: "check" }, i, el("span", {}, text, el("small", { textContent: cannot[k] || JOB_LINES[k] }))))), line, overBox, wifiBox, halowBox, ownBox, name_, search, channels, more, warn], "Save", work);
  // The same key as the choice: what the page writes for it
  for (const [, i] of choices) i.dataset.key = "usbLinks[].halow.mode";
  fo.addEventListener("change", shown);
  shown();
  loadChannels();
  root.append(card("What is this board for?", fo));
}
// Names, and what is behind the board
function linkForm(l) {
  const f = fields("usbLinks[].", l), router = l.mode === "PHONE_ROUTER", only = "Only while SegAP is its router (access point, mesh gateway)";
  const nets = c.groups.map(g => [g.id, g.name]), subnets = el("input", { ...PLAIN, value: (l.remoteSubnets || []).join(", "), placeholder: "192.168.150.0/24", disabled: !router });
  f.own("remoteSubnets", subnets, () => subnets.value.split(/[\s,]+/).filter(Boolean));
  return fold("Name, access and addresses", form([f.text("name", "Name", { required: true, maxLength: 32 }), f.check("enabled", "Switched on", { def: true, hint: "Off: the board can only be reached over its console" }),
    f.check("shareBoard", "Reachable from the tailnet", { hint: "The board's own page and API, at its own address. Approve it once in the Tailscale admin console: Machines, this device, Edit route settings." }),
    router ? f.check("tailscale", "May reach the tailnet", { hint: "The board itself and the networks behind it" }) : hint("May reach the tailnet, internet, networks behind it, networks it may reach: " + only.toLowerCase() + "."),
    router && f.check("internet", "Internet access", { def: true, hint: "For the board itself and the networks behind it" }), router && f.many("canReach", "Networks it may reach", nets, { hint: "The board itself and the networks behind it. The other way is set in each network." }),
    router && el("label", {}, "Networks behind it, of its own", subnets, el("small", { textContent: "Ranges that were set up on the board by hand, separated by commas. Not those that SegAP gives it." })),
    router && el("div", { className: "two" }, f.text("gateway", "SegAP's address on USB", { inputMode: "decimal" }), f.text("peerIp", "The board's address", { inputMode: "decimal" }), f.num("prefix", "Prefix length", { def: 24, min: 16, max: 30 }), f.text("dns1", "DNS 1", { def: "1.1.1.1" }), f.text("dns2", "DNS 2", { def: "8.8.8.8" }))].filter(Boolean),
    "Save", () => save(x => f.store(linkOf(x, l.id)))));
}
const job2 = (call, seconds) => job(call, call, seconds);

pages.add({
  id: "usb", title: "USB", group: "Network", bar: true, icon: "M5 .8v8M3.4 2.4 5 .8l1.6 1.6M5 6.2 2.5 4.6V3.3M5 5.2l2.5-1.6V2.4M2 3.3h1M7 2.4h1M4.2 9.2h1.6",
  async open(root, id, what) {
    c = (await cfg.get()).config;
    draws = [];
    const links = c.usbLinks || [], boards = live.boards || [], strange = boards.filter(b => !linkFor(b) && !links.some(l => l.serial === b.serial));
    if (!id) {
      const f = fields("", c);
      mainPort(root);
      add(root, card("USB port and hub", links.length || boards.length ? null : hint("No HaLow board is plugged in. Up to four work at once: three on a hub, one on the main port."),
        form([regionField(f, "esp32.halowRegion", "HaLow region of all boards", "Two letters, like US. Empty: as each board has it. In the EU there are only five channels of 1 MHz for all radios.")], "Save region", () => save(x => f.store(x), "Saved. Boards whose region changes restart."))),
        links.map(l => boardCard(boardFor(l), l)), strange.map(b => boardCard(b, null)));
      return;
    }
    const b = boards.find(x => x.serial === id || x.linkId === id), l = linkOf(c, id) || links.find(x => x.serial === b?.serial);
    if (!l && !b) throw { message: "This board isn't plugged in, and nothing is stored for it." };
    const gone = links.filter(x => !boardFor(x));
    if (b && (!l || !jobOf(c, l)) && gone.some(x => x !== l)) root.append(card("A replacement?", hint("It gets the same job, networks and name as the board it replaces."), row(gone.filter(x => x !== l).map(x => button("Use this board in place of " + x.name, () => save(y => {
      if (l) removeLink(y, l.id);
      linkOf(y, x.id).serial = b.serial;
    }, "The board takes the place of " + x.name + ".", "usb"))))));
    if (!l) {
      root.append(card("", links.length < 4 ? para((b.name || b.serial) + " isn't set up. Add it first, then choose what it is for.") : para("Four boards are stored, more aren't possible. Use this one in place of another, or delete one that is gone."),
        links.length < 4 && row(button("Add this board", () => { const n = newLink(c, b); return save(x => { (x.usbLinks ??= []).push(n); }, "The board is added.", "usb/" + n.id); }, { kind: "main" }))));
      return;
    }
    heading(root, l.name);
    if (what === "manage") return manageBoard(root, l, b);
    jobForm(root, l, b);
    add(root, card("", linkForm(l), b && hint("SegAP chose the HaLow channels so that they don't disturb each other. Something changed around here?"), b && row(button("Choose channels again", async () => { await api("POST", "board/try-again", { serial: b.serial }); said("SegAP chooses the HaLow channel again where it is set to automatic. The board restarts when it changes."); }), link("Manage " + l.name, "usb/" + l.id + "/manage"))),
      card("", button("Delete " + l.name, () => confirm("Delete " + l.name + "? Its networks leave its radios, and SegAP forgets what it was for. The board itself keeps its other settings.") && save(x => removeLink(x, l.id), l.name + " is deleted.", "usb"), { kind: "danger" })));
  },
  draw(s) { for (const d of draws) d(s); },
});
}
