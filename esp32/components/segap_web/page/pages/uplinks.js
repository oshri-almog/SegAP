// WAN / Uplinks: order, health check, and the Wi-Fi networks to join.
{
let c, now;
function orderCard() {
  const order = [...uplinksOf(c)], box = el("ul"), f = fields("", c), r = fields("", c), checks = {};
  const all = ["wifi", "usb", ...(c.usbLinks || []).filter(l => l.internetSource && l.mode !== "PHONE_ROUTER").map(l => "usb:" + l.id), ...Object.keys(PORTS).filter(p => roleOf(c, p) !== "lan")];
  const more = el("select", { ariaLabel: "Uplink to add" }), addRow = el("div", { className: "two" }, el("label", {}, "Add an uplink", more));
  const draw = () => {
    box.replaceChildren(...order.map((n, i) => {
      const check = checks[n] ??= el("select", { data: { key: "esp32.uplinkCheck" } }, [["internet", "Internet must answer"], ["gateway", "Gateway must answer"]].map(([v, t]) => el("option", { value: v, textContent: t, selected: v === (at(c, "esp32.uplinkCheck")?.[n] || "internet") })));
      const move = d => { order.splice(i + d, 0, ...order.splice(i, 1)); opened.dirty = true; draw(); }, name = uplinkName(c, n);
      return item(null, i + 1 + ". " + name, n === "usb" ? "In the order of the boards" : "", el("label", {}, check), i > 0 && button("Up", () => move(-1), { ariaLabel: name + " up" }), i < order.length - 1 && button("Down", () => move(1), { ariaLabel: name + " down" }),
        order.length > 1 && button("Remove", () => { order.splice(i, 1); opened.dirty = true; draw(); }, { kind: "danger", ariaLabel: "Remove " + name }));
    }));
    const left = all.filter(n => !order.includes(n));
    more.replaceChildren(...left.map(n => el("option", { value: n, textContent: uplinkName(c, n) })));
    addRow.hidden = !left.length;
  };
  addRow.append(button("Add", () => { order.push(more.value); opened.dirty = true; draw(); }));
  draw();
  r.own("esp32.uplinks", box, () => [...order]);
  const hosts = f.get("esp32.uplinkProbe.hosts", ["1.1.1.1", "8.8.8.8"]), host = i => el("input", { ...PLAIN, value: hosts[i] || "", inputMode: "decimal" }), h1 = host(0), h2 = host(1);
  const probes = f.own("esp32.uplinkProbe.hosts", el("div", { className: "two" }, el("label", {}, "Address to ping", h1), el("label", {}, "Second address (optional)", h2)), () => [h1.value.trim(), h2.value.trim()].filter(Boolean));
  return card("Order", hint("The first one that reaches the internet is used. Remove one that should never be used."), form([box, addRow,
    f.num("esp32.uplinkFailbackS", "Go back to a better one after it has worked for (seconds)", { def: 60, min: 0, max: 3600, hint: "0: never by itself" }),
    fold("Health check", hint("SegAP pings these addresses through every uplink. For a network that blocks pings, choose \"Gateway must answer\" above."), probes, el("div", { className: "two" },
      f.num("esp32.uplinkProbe.everyS", "Every (seconds)", { def: 5, min: 2, max: 10 }), f.num("esp32.uplinkProbe.failN", "Failed after (rounds)", { def: 3, min: 1, max: 10 }), f.num("esp32.uplinkProbe.okN", "Works again after (rounds)", { def: 2, min: 1, max: 10 })))], "Save", () => {
    const gone = uplinksOf(c).filter(x => !order.includes(x)), pinned = gone.flatMap(x => pinnedTo(c, x));
    if (pinned.length && !confirm(list(pinned) + " uses an uplink that you remove. It will use every uplink then. Go on?")) return "";
    return save(x => {
      if (!same(order, uplinksOf(x))) setUplinks(x, [...order]);
      for (const n of order) { const v = checks[n].value; if (v !== (at(x, "esp32.uplinkCheck")?.[n] || "internet")) ((x.esp32 ??= {}).uplinkCheck ??= {})[n] = v; }
      f.store(x);
    });
  }));
}
function wifiCard() {
  const known = el("ul"), found = el("ul"), msg = el("p", { className: "msg", role: "status" }), nets = c.esp32?.wifi || [];
  const name = el("input", { ...PLAIN, name: "ssid", maxLength: 32, required: true, data: { key: "esp32.wifi[].ssid" } }), pass = el("input", { type: "password", name: "password", maxLength: 64, ...PLAIN }), open = el("input", { type: "checkbox", name: "open" }), passBox = el("label", {}, "Password", secret(pass));
  pass.dataset.key = "esp32.wifi[].password";
  name.dataset.key = "esp32.wifi[].ssid";
  open.addEventListener("change", () => { passBox.hidden = open.checked; });
  const join = form([el("label", {}, "Network name", name), passBox, el("label", { className: "check" }, open, "This network has no password"), hint("The own hotspot moves to this network's channel. Your device may lose it for a few seconds and must join again.")], "Connect", async () => {
    if (!open.checked && !pass.value) throw { message: "Type the network's password" };
    const ssid = name.value, r = await api("POST", "wifi", { ssid, password: open.checked ? "" : pass.value });
    pass.value = "";
    await follow(r, "SegAP connects to " + ssid + " now; the result appears above.");
  }), box = el("div", { hidden: true }, join);
  const choose = (ssid, free) => { box.hidden = false; name.value = ssid; open.checked = free; passBox.hidden = free; (ssid ? pass : name).focus(); };
  const forget = async ssid => { if (confirm("Forget the network " + ssid + "? If SegAP has no other way to the internet, it goes offline.")) await follow(await api("POST", "wifi/forget", { ssid }), ssid + " is forgotten."); };
  const up = i => save(x => { const w = x.esp32.wifi; w.splice(i - 1, 0, ...w.splice(i, 1)); });
  now.push(s => { const u = (s.uplinks || []).find(x => x.name === "wifi") || {}; redraw(known, [u.ssid, u.up, u.problem], () => nets.length ? nets.map((w, i) => {
    const on = u.up && u.ssid === w.ssid, bad = !on && u.problem && (!u.ssid || u.ssid === w.ssid);
    return item(on ? "good" : bad ? "bad" : "", w.ssid, on ? "Connected" : bad ? u.problem : "Saved", i > 0 && button("Up", () => up(i), { ariaLabel: w.ssid + " up" }), button("Forget", () => forget(w.ssid), { ariaLabel: "Forget " + w.ssid }));
  }) : [empty("None yet.")]); });
  return card("Wi-Fi networks to join", hint("Tried in this order; one without internet is left after 2 minutes. At most 8."), known, row(button("Search for networks", async () => {
    say(msg, "Searching...");
    found.replaceChildren();
    const s = await job(() => api("POST", "wifi/scan"), () => api("GET", "wifi/scan"), 45), bands = live.radio?.bands || ["2g"];
    say(msg, s.networks.length ? "" : "No network found." + (bands.includes("5g") ? "" : " SegAP's radio sees 2.4 GHz networks only."));
    found.replaceChildren(...s.networks.map(w => item(null, w.ssid, list(w.open && "open", signal(w.rssi)), button("Choose", () => choose(w.ssid, w.open), { ariaLabel: "Choose " + w.ssid }))));
  }, { msg }), button("Type a name", () => choose("", false))), msg, found, box);
}
pages.add({
  id: "uplinks", title: "WAN / Uplinks", group: "Network", icon: "M5 9V1.5M2 4.2 5 1.2l3 3M1 9h8",
  async open(root) {
    c = (await cfg.get()).config;
    now = [];
    const state = el("ul");
    now.push(s => redraw(state, s.uplinks, () => uplinkList(s)));
    add(root, card("Now", state), wifiCard(), orderCard());
  },
  draw(s) { for (const d of now) d(s); },
});
}
