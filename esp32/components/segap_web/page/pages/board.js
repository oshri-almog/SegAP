// "Manage" on the page USB: a board's login, its other settings, restart and firmware. Everything through SegAP, over USB.
{
const ZONES = "POSIX form, like CET-1CEST,M3.5.0,M10.5.0/3";
function loginCard(l, b) {
  const state = word(b.login || "ok"), good = state === "ok", serial = b.serial;
  const user = el("input", { name: "user", value: "admin", required: true, maxLength: 64, ...PLAIN }), pass = (name, max) => secret(el("input", { type: "password", name, required: true, maxLength: max, autocomplete: "new-password" }));
  const wait = call => job(call, () => api("GET", "board/job"), 90);
  const ways = [
    el("p", {}, good ? "SegAP is logged in." : "SegAP can't log in: " + (b.loginWhy || { unknown: "the login isn't known.", refused: "the board refuses the stored login.", asked: "the management server was asked for it.", locked: "too many wrong logins; the board accepts none for a while." }[state] || state)),
    !good && row(button("Ask the management server again", async () => { await api("POST", "board/clear", { serial }); said("The server is asked. If it wants a word from its administrator, the request stands there on the device's page."); await refresh(); }),
      button("Read it from the board over USB", async () => { await wait(() => api("POST", "board/login-read", { serial })); said("The login was read and works."); await refresh(true); })),
    form([hint("The user name and password of the board's own web page. A new one has admin and admin."), el("label", {}, "User name", user), el("label", {}, "Password", pass("password", 128))], "Save login", async e => {
      await api("POST", "board/login", { serial, user: e.user.value, password: e.password.value });
      wipe(e);
      await refresh();
      return "Saved. SegAP tries it now.";
    }),
    fold("Set a new password over USB", form([hint("This changes the login of the board itself. The board restarts, and everybody who uses its old password needs the new one."),
      el("label", {}, "New password (8 to 63 characters, no spaces)", secret(el("input", { type: "password", name: "password", required: true, minLength: 8, maxLength: 63, autocomplete: "new-password" }))), el("label", {}, "The same password again", pass("again", 63)),
      el("label", { className: "check" }, el("input", { type: "checkbox", name: "sure", required: true }), "Replace the board's password")], "Set new password", async (e, msg) => {
      twice(e);
      say(msg, "Setting the password. This takes up to half a minute.");
      await wait(() => api("POST", "board/password", { serial, password: e.password.value, confirm: e.sure.checked }));
      wipe(e);
      return "Done. SegAP uses the new password. If the board restarts, it is back in about 15 seconds.";
    }, "danger")),
  ];
  return good ? fold("Login", ...ways.filter(Boolean)) : card("Login", ...ways.filter(Boolean));
}
function settings(l, b, { rev, config, owns }) {
  const mine = key => owns.some(o => key === o || key.startsWith(o + ".")), why = key => mine(key) ? "Set by SegAP: " + (key.startsWith("halow") || key.startsWith("wifi") ? "see \"What is this board for?\"" : "this link needs it") : "";
  const group = (title, rows) => {
    const f = fields("board.", config, why), nodes = rows(f).filter(Boolean);
    return fold(title, form(nodes, "Save", async (e, msg) => {
      const changes = {};
      f.store(changes);
      if (!Object.keys(changes).length) throw { message: "Nothing is changed" };
      say(msg, "The board gets the settings. It may restart; that takes up to a minute, for one that gives internet up to five.");
      const r = await job(() => api("POST", "board/config", { serial: b.serial, ifRev: rev, changes }), () => api("GET", "board/config/state?serial=" + b.serial), 420);
      if (r.state === "undone") throw { message: "The board went back to its old settings: " + (r.message || "it couldn't do its job with the new ones") };
      said(l.name + " has the new settings.");
      await refresh(true);
    }));
  };
  const yes = (f, key, text, more) => at(config, key) !== undefined && f.check(key, text, more), wifi = canOf(b)?.includes("wifi") !== false && config.wifi, h = config.halow || {};
  return [
    group("Name and time", f => [f.text("sys.hostname", "Name in the network", { required: true, maxLength: 32 }), f.text("sys.tz", "Time zone", { hint: ZONES }), f.text("sys.ntp", "Time server"), yes(f, "sys.mdns", "Found as <name>.local")]),
    group("Its other uplinks", f => [hint("For a board that gives internet. It uses the first one that works."), wifi && f.pick("wifi.mode", "Its Wi-Fi", [["off", "Off"], ["ap", "Access point"], ["sta", "Client"], ["apsta", "Access point and client"]]),
      wifi && f.text("wifi.sta_ssid", "Wi-Fi network to join", { raw: true, maxLength: 32 }), wifi && f.password("wifi.sta_pass", "Its password", { maxLength: 63, placeholder: config.wifi.sta_pass_set ? "Leave empty to keep it" : "" }),
      config.eth && b.board !== "xiao" && f.pick("eth.mode", "Its Ethernet", [["off", "Off"], ["wan", "WAN"], ["lan", "LAN"]]), config.wan?.order && orderField(f, config)]),
    group("HaLow details", f => [f.num("halow.tx_power_dbm", "Power in dBm", { min: 1, max: 30 }), f.num("halow.max_stas", "Devices at most", { min: 1, max: 8 }), yes(f, "halow.ap_isolate", "Keep its HaLow devices apart"), h.beacon_tu !== undefined && f.num("halow.beacon_tu", "Beacon interval in TU"),
      h.dtim !== undefined && f.num("halow.dtim", "DTIM period"), yes(f, "halow.failback", "As a client: go back to the preferred access point"), h.fail_s !== undefined && f.num("halow.fail_s", "As a client: seconds of bad signal before it changes")]),
    config.gps && group("GPS", f => [f.check("gps.enabled", "GPS receiver on the board"), f.check("gps.set_clock", "Set its clock from GPS")]),
    group("Access and updates", f => [yes(f, "sys.remote_admin", "Its page may be opened from its uplinks"), yes(f, "sys.share_clients", "Tell other boards about its devices (the map needs it)"), yes(f, "sys.auto_update", "Update its firmware by itself"), f.num("sys.update_hour", "Hour for updates", { min: 0, max: 23 })]),
  ];
}
function orderField(f, config) {
  const names = { eth: "Ethernet", halow: "HaLow", wifi: "Wi-Fi", usb: "USB" }, order = [...config.wan.order], box = el("ol");
  const draw = () => box.replaceChildren(...order.map((n, i) => el("li", {}, el("div", {}, names[n] || n), i > 0 && button("Up", () => { order.splice(i - 1, 0, ...order.splice(i, 1)); opened.dirty = true; draw(); }, { ariaLabel: names[n] + " up" }))));
  draw();
  return f.own("wan.order", el("fieldset", {}, el("legend", { textContent: "Order of its uplinks" }), box), () => [...order]);
}
function firmware(l, b) {
  const box = el("div"), url = "board/firmware?serial=" + b.serial;
  const show_ = s => box.replaceChildren(pairs([["Installed", s.installed], ["Newest", s.latest || "not looked for yet"], ["State", s.error || (s.pending_verify ? "on trial" : s.installing ? "installing " + s.installing : word(s.state) === "checking" ? "looking" : "")]]),
    row(button("Look for a new one", async () => { let a = await api("POST", "board/firmware", { serial: b.serial, do: "check" }, 30); for (let i = 0; word(a.state) === "checking" && i < 20; i++) { await pause(1500); a = await api("GET", url, null, 30); } show_(a); }),
      s.newer && button("Update this board", async () => {
        if (!confirm("Install " + s.latest + " on " + l.name + "? It is away for about 2 minutes; while it loads, SegAP must have internet.")) return;
        await api("POST", "board/firmware", { serial: b.serial, do: "install", version: s.latest }, 30);
        said(l.name + " loads the firmware, restarts and keeps it when it works.");
      }, { kind: "main" })));
  const open = fold("Firmware", box);
  open.addEventListener("toggle", async () => { if (open.open && !box.firstChild) try { show_(await api("GET", url, null, 30)); } catch (e) { box.replaceChildren(para(reason(e), "msg bad")); } });
  return open;
}
var manageBoard = async (root, l, b) => {
  if (!b) { root.append(card("Manage " + l.name, para("The board isn't plugged in. Plug it in to see and change its settings."))); return; }
  const reach = (l.shareBoard ? ["the tailnet"] : []).concat((await cfg.get()).config.groups.filter(g => (g.canReach || []).includes(l.id)).map(g => g.name)), box = el("div", {}, hint("Loading its settings..."));
  add(root, card("Manage " + l.name, hint("SegAP asks the board over USB. A change goes back by itself when the board can't do its job with it."), loginCard(l, b), box,
    row(link("What is this board for?", "usb/" + l.id), button("Restart the board", async () => { if (confirm("Restart " + l.name + "? It is away for about 15 seconds, and with it what it carries.")) { await api("POST", "board/restart", { serial: b.serial }, 30); said(l.name + " restarts."); } }))),
    card("Everything else", para("The board's own page has the rest (LoRa, display, port forwarding, tunnels)."), b.ip && el("p", {}, el("a", { href: "http://" + b.ip + "/", target: "_blank", rel: "noreferrer", textContent: "Open http://" + b.ip })),
      hint(reach.length ? "It can be opened from: " + list(reach) + "." : "It can't be opened from any network now. Allow it: in a network under \"Access to other networks and boards\", or with \"Reachable from the tailnet\" at this board.")));
  if (word(b.login || "ok") !== "ok") { box.replaceChildren(hint("The settings can be read once SegAP is logged in.")); return; }
  api("GET", "board/config?serial=" + b.serial, null, 30).then(s => box.replaceChildren(...settings(l, b, { owns: [], ...s }).filter(Boolean), firmware(l, b)), e => box.replaceChildren(para(reason(e), "msg bad")));
};
}
