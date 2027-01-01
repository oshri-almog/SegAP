// Networks: which radio or port carries which network, a card for each, and its editor.
{
const TABLE = "One network per radio or port. A network on several of them has one name and password everywhere; each further radio gets addresses of its own.";
const SEEN = "Devices on different radios reach each other by address, but don't find each other by themselves (casting, printers).";
let c, lists = [];

const where = g => onOf(g).map(on => radioName(c, on));
function tags(g) {
  const uplink = upKey(g.uplink);
  return [!isOn(g) && tag("Switched off", "warn"), fromServer(g) && tag("From the management server"), tag(g.internet === false ? "No internet" : uplink && uplink !== "auto" ? (g.uplinkStrict ? "Only through " : "First through ") + uplinkName(c, uplink) : "Internet"),
    g.tailscale && tag("Tailscale"), g.shareSubnet && tag("Shared with tailnet"), g.devicesSeeEachOther === false && tag("Devices kept apart"),
    (g.canReach || []).length > 0 && tag("Can reach " + list(g.canReach.map(id => groupOf(c, id)?.name || linkOf(c, id)?.name || id))), !onOf(g).length && tag("On no radio", "warn")];
}
// "10.192.8.x on SegAP's own radio, 10.192.15.129 to .190 on RC32 A (chosen by SegAP)"
function addresses(g, s) {
  const first = firstOn(c, onOf(g));
  return (s.segments || []).filter(x => x.net === g.id && x.ip).map(x => x.on === first ? g.gateway + "/" + (g.prefix || 24) + " on " + radioName(c, x.on)
    : ipText(subnet(x.ip, x.prefix)[0] + 1) + " to ." + (subnet(x.ip, x.prefix)[0] + subnet(x.ip, x.prefix)[1] - 2) % 256 + " on " + radioName(c, x.on) + " (chosen by SegAP)");
}
const qrText = (ssid, password, hidden) => { const e = s => s.replace(/([\\;,:"])/g, "\\$1"); return "WIFI:T:WPA;S:" + e(ssid) + ";P:" + e(password) + (hidden ? ";H:true" : "") + ";;"; };
const nameOf = g => g.ssid || c.ssid;

// A network's password is shown only after the page's own password was typed again
function passwordBox(g) {
  const out = el("div"), f = form([el("label", {}, "Password of this page", secret(el("input", { type: "password", name: "page", autocomplete: "current-password", required: true, maxLength: 64 })))], "Show password and QR code", async e => {
    const { password } = await api("POST", "network/password", { id: g.id, pagePassword: e.page.value });
    const m = qrMatrix(qrText(nameOf(g), password, c.hidden)), n = m.length + 8;
    out.replaceChildren(pairs([["Wi-Fi name", nameOf(g)], ["Password", password]]), svgEl("svg", { class: "qr", viewBox: `0 0 ${n} ${n}`, role: "img", "aria-label": "QR code to join " + nameOf(g), "shape-rendering": "crispEdges" },
      svgEl("path", { d: m.flatMap((r, y) => r.map((on, x) => on ? `M${x + 4} ${y + 4}h1v1h-1z` : "")).join("") })), row(button("Hide", () => out.replaceChildren())));
    e.page.value = "";
  }, "");
  return fold("Password and QR code", hint("Scan the QR code with a phone's camera to join."), f, out);
}
function netCard(g, i) {
  const ranges = el("p", { className: "hint" });
  lists.push(s => redraw(ranges, addresses(g, s), () => addresses(g, s).join("; ") || g.gateway + "/" + (g.prefix || 24)));
  return el("section", { className: "net n" + i % 8 }, el("h2", { textContent: g.name || g.id }), el("p", {}, tags(g)),
    pairs([["Wi-Fi name", nameOf(g)], ["Radios and ports", list(where(g)) || "none"]]), ranges,
    row(link("Edit", "networks/" + g.id), button(isOn(g) ? "Switch off" : "Switch on", async () => {
      if (isOn(g) && !confirm("Switch " + g.name + " off? Its devices are cut off.")) return;
      await follow(await api("POST", "network", { id: g.id, on: !isOn(g) }), g.name + (isOn(g) ? " is switched off." : " is switched on."));
    })), passwordBox(g));
}
// Radio by network: the place where radios are shared out
function table() {
  const several = live.radio?.nets > 1, rows = carriers(c, live), picks = [], f = fields("", c);
  const cant = rows.filter(([on, , why]) => why && !netOn(c, on)), lines = rows.filter(x => !cant.includes(x)).map(([on, text, why]) => {
    const now = netOn(c, on), options = [["", "none"], ...c.groups.map(g => [g.id, g.name + (isOn(g) ? "" : " (switched off)")])];
    if (on === "radio0" && several) return item(null, text, "Several networks on one Wi-Fi name, a password each: choose them in the networks below.");
    const s = el("select", { ariaLabel: "Network on " + text }, options.map(([v, t]) => el("option", { value: v, textContent: t, selected: v === (now?.id || "") })));
    picks.push([on, f.own("groups[].on", s, () => s.value), now?.id || ""]);
    return item(null, text, why, el("label", {}, s));
  });
  return card("Radios and ports", hint(TABLE), form([el("ul", {}, lines), cant.length > 0 && fold("Not possible now (" + cant.length + ")", el("ul", {}, cant.map(([, text, why]) => item(null, text, why))))].filter(Boolean), "Save", async () => {
    const changed = picks.filter(([, s, was]) => s.value !== was), boards = changed.filter(x => x[0].includes(":")).map(x => radioName(c, x[0]).split(" \u00b7")[0]);
    if (!changed.length) throw { message: "Nothing is changed" };
    return save(x => changed.forEach(([on, s]) => { setCarrier(x, on, s.value); const g = groupOf(x, s.value); if (g && !isOn(g)) g.enabled = true; }),
      "Saved." + (boards.length ? " " + list([...new Set(boards)]) + " restart" + (boards.length > 1 ? "" : "s") + ", about 15 seconds." : ""));
  }));
}

function editor(root, id) {
  const fresh = id === "new", g = fresh ? newNetwork(c) : groupOf(c, id);
  if (!g) throw { message: "This network no longer exists." };
  heading(root, fresh ? "New network" : g.name);
  const f = fields("groups[].", g), all = carriers(c, live), warn = el("div"), others = c.groups.filter(x => x.id !== g.id);
  const on = f.many("on", "Radios and ports", all.map(([n, text, why]) => {
    const now = netOn(c, n);
    return [n, text + (now && now.id !== g.id && !(n === "radio0" && live.radio?.nets > 1) ? " (now: " + now.name + ")" : ""), why];
  }), { def: ["radio0"], hint: "A radio or port that you tick here leaves the network it carries now. Nothing ticked: the network is kept, but nobody can join it." });
  const gateway = f.text("gateway", "Address of SegAP in it", { inputMode: "decimal", hint: "The last number is usually 1" }), prefix = f.num("prefix", "Prefix length", { def: 24, min: 16, max: 30 });
  const start = f.text("dhcpStart", "Addresses for devices from", { inputMode: "decimal" }), end = f.text("dhcpEnd", "to", { inputMode: "decimal" });
  for (const x of [gateway, prefix]) x.addEventListener("change", () => {
    const r = rangeFor(f.value("gateway"), f.value("prefix"));
    if (r) [start.querySelector("input").value, end.querySelector("input").value] = r;
  });
  const password = f.password("password", fresh ? "Password (8 to 63 characters)" : "New password (8 to 63 characters)", { minLength: 8, maxLength: 63, value: fresh ? g.password : "", placeholder: fresh ? "" : "Leave empty to keep it" });
  const input = password.querySelector("input");
  // What a choice means, said before it is saved
  const check = () => {
    const now = f.value("on"), was = firstOn(c, onOf(g)), first = firstOn(c, now), out = [], radios = now.filter(x => x === "radio0" || x.includes(":"));
    if (!fresh && was && first && first !== was) out.push("The addresses " + g.gateway + "/" + (g.prefix || 24) + " move from " + radioName(c, was) + " to " + radioName(c, first) + ": devices get new addresses, and fixed IPs count there.");
    if (radios.length > 1) out.push(SEEN);
    for (const x of now.filter(y => y.startsWith("wifi:"))) if (c.esp32?.security && c.esp32.security !== "wpa2") out.push(radioName(c, x).split(" \u00b7")[0] + ": WPA2 only, RC32 boards can't do WPA3.");
    if (now.some(x => x === "radio0" || x.startsWith("wifi:"))) for (const w of channelWarnings(c, live)) out.push(w + ".");
    redraw(warn, out, () => out.length ? note("warn", ...out) : []);
  };
  on.addEventListener("change", check);
  const uplinks = [["auto", "Automatic: the best one that works"], ...[...new Set([...uplinksOf(c).filter(x => x !== "usb"), ...(uplinksOf(c).includes("usb") ? (c.usbLinks || []).filter(l => l.internetSource && l.mode !== "PHONE_ROUTER").map(l => "usb:" + l.id) : [])])].map(x => [x, uplinkName(c, x)])];
  if (upKey(g.uplink) && upKey(g.uplink) !== "auto" && !uplinks.some(u => u[0] === upKey(g.uplink))) uplinks.push([g.uplink, uplinkName(c, g.uplink) + " (no uplink now)"]);
  const shown = { ...g, uplink: upKey(g.uplink) || "auto" }, r = fields("groups[].", shown);
  const reach = [...others.map(x => [x.id, x.name]), ...(c.usbLinks || []).map(l => [l.id, l.name + " (the board's own page" + ((l.remoteSubnets || []).length ? " and the networks behind it" : "") + ")"])];
  add(root, fromServer(g) && note("", "From the management server. The server puts this back at its next sync: change it there."),
    card("", form([
      f.text("name", "Name", { required: true, maxLength: 48, hint: "Shown here and on the server only" }), password,
      row(button("Generate", () => { input.value = newPassword(); input.type = "text"; input.dispatchEvent(new Event("input", { bubbles: true })); })),
      f.check("enabled", "Switched on", { def: true }), on, warn,
      f.text("ssid", "Wi-Fi name", { raw: true, maxLength: 32, placeholder: c.ssid, hint: "Empty: the hotspot profile's name. A second network on another radio needs a name of its own; SegAP makes one when this stays empty." }),
      f.check("internet", "Internet access", { def: true, hint: "Off: devices only reach SegAP and what you allow below" }),
      r.pick("uplink", "Internet through", uplinks), f.check("uplinkStrict", "Only this uplink", { hint: "While it doesn't work, the network has no internet. Off: the others are its backup." }),
      f.check("devicesSeeEachOther", "Devices see each other", { def: true, hint: "Can be switched off on Ethernet and USB ports only, on the own radio from version 0.3.1 on" }),
      reach.length > 0 && f.many("canReach", "Access to other networks and boards", reach, { hint: "One way: answers come back, but nobody there can open a connection to this network." }),
      f.check("tailscale", "Access to Tailscale network", { hint: "Devices reach your tailnet with SegAP's address" }),
      f.check("shareSubnet", "Share with tailnet", { hint: "The devices are reachable from your tailnet, on all their radios. Somebody has to approve it once: Tailscale admin console, Machines, this device, Edit route settings. The management server does it for the address blocks it gave." }),
      fold("Addresses", hint("Further radios get a small range of their own, chosen by SegAP."), el("div", { className: "two" }, gateway, prefix, start, end, f.num("leaseHours", "Lease time in hours", { def: 12, min: 1, max: 168 })),
        el("div", { className: "two" }, f.text("dns1", "DNS 1", { def: "1.1.1.1", inputMode: "decimal" }), f.text("dns2", "DNS 2 (optional)", { inputMode: "decimal" }))),
    ], fresh ? "Add network" : "Save network", async () => {
      const ticked = f.value("on"), before = fresh ? [] : onOf(g);
      return save(x => {
        if (fresh) x.groups.push(structuredClone(g));
        const o = groupOf(x, g.id);
        if (!o) throw { message: "This network no longer exists." };
        f.store(o);
        r.store(o);
        for (const n of ticked.filter(y => !before.includes(y))) if (!(n === "radio0" && live.radio?.nets > 1)) setCarrier(x, n, g.id);
      }, fresh ? "The network is added." : "Saved. Devices whose network changed must join again.", "networks");
    })), ...(fresh ? [] : [card("", passwordBox(g)), card("", button("Delete this network", () => confirm("Delete " + g.name + "? Its devices are cut off, and its fixed IPs go with it.") && save(x => removeNetwork(x, g.id), g.name + " is deleted.", "networks"), { kind: "danger" }))]));
  check();
}

pages.add({
  id: "networks", title: "Networks", group: "Network", bar: true, icon: "M.8 4a6 6 0 0 1 8.4 0M2.4 5.7a3.7 3.7 0 0 1 5.2 0M4.4 7.6a1 1 0 0 1 1.2 0",
  async open(root, id) {
    c = (await cfg.get()).config;
    lists = [];
    if (id) return editor(root, id);
    const free = carriers(c, live).filter(([on, , why]) => !why && !netOn(c, on));
    add(root, table(), ...c.groups.map(netCard), card("Add a network", free.length || live.radio?.nets > 1 ? hint("Free now: " + (list(free.map(x => x[1])) || "the own radio takes several networks") + ".")
      : hint("Every radio carries a network. A new one needs a radio or port of its own, or takes one over; each RC32 adds a radio. Several networks on SegAP's own radio, with one name and a password each, come with version 0.3.1."),
      c.groups.length < 8 ? link("Add network", "networks/new") : hint("There are 8 networks, more aren't possible.")));
  },
  draw(s) { for (const draw of lists) draw(s); },
});
}
