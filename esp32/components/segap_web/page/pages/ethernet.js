// Ethernet: a module on the header or the device's own connector, and an adapter on USB. portForm also serves the main USB port.
{
const MODULES = [["auto", "Find it by itself"], ["w5500", "W5500"], ["w6100", "W6100"], ["ch390", "CH390"], ["dm9051", "DM9051"], ["ksz8851snl", "KSZ8851SNL"], ["rmii", "The device's own connector"], ["none", "None"]];
const PINS = { sclk: ["SCLK", 20], mosi: ["MOSI", 21], miso: ["MISO", 22], cs: ["CS", 23], int: ["INT", 51], rst: ["RST", -1] };
let c;
// LAN, WAN or off. key: where the port's own settings stand. extra: rows with more settings; before(x, role): what else the change does.
var portForm = (c, port, key, { rows = () => [], before = () => {}, text, off = "Off" } = {}) => {
  const is = roleOf(c, port), f = fields("", c), r = fields("", c), nets = c.groups.map(g => [g.id, g.name + (isOn(g) ? "" : " (switched off)")]), now = netOn(c, port);
  const role = el("select", {}, [["lan", "LAN: give the connected device internet"], ["wan", "WAN: get internet from the connected device"], ["off", off]].map(([v, t]) => el("option", { value: v, textContent: t, selected: v === is })));
  const net = el("select", {}, el("option", { value: "", textContent: "Choose a network", disabled: true, selected: !now }), nets.map(([v, t]) => el("option", { value: v, textContent: t, selected: v === now?.id })));
  r.own("esp32.uplinks", role, () => role.value);
  r.own("groups[].on", net, () => net.value);
  const lan = el("div", {}, el("label", {}, "Network", net, el("small", { textContent: "Its devices get that network's addresses and rules. Only one radio or port has the network's own addresses; the others get a small range from SegAP." }))), wan = el("div", {}, addressFields(f, key + ".address"));
  const show_ = () => { lan.hidden = role.value !== "lan"; wan.hidden = role.value !== "wan"; };
  role.addEventListener("change", show_);
  show_();
  return form([el("label", {}, text || "This port is", role), lan, wan, ...rows(f)], "Save", async () => {
    const to = role.value, pinned = is === "wan" && to !== "wan" ? pinnedTo(c, port) : [], moved = to !== is || to === "lan" && net.value !== now?.id;
    if (to === "lan" && !net.value) throw { message: "Choose the network for this port." };
    if (pinned.length && !confirm(list(pinned) + " uses this port for internet. It will use every uplink then. Go on?")) return "";
    return save(x => {
      if (moved) { setPort(x, port, to, net.value); const g = groupOf(x, net.value); if (to === "lan" && !isOn(g)) g.enabled = true; }
      f.store(x);
      before(x, to);
    });
  });
};
var portState = (s, port) => {
  const p = (s.ports || []).find(x => x.name === port), e = port === "eth" && s.ethernet || {}, looking = word(e.state) === "looking";
  if (looking) return item("warn", e.model || PORTS[port], "Looking for the module");
  if (port === "eth" && word(e.state) === "off" && !p?.present) return item("", PORTS.eth, e.why || "Not switched on");
  const idle = /^(No cable|No USB Ethernet adapter|Nothing plugged)/.test(p?.problem || "");      // nothing to repair
  return p ? item(p.problem && !idle ? "bad" : idle ? "" : p.up ? "good" : p.present ? "warn" : "", p.model || PORTS[port], list(p.problem || e.why || (!p.present ? "not found" : p.up ? "connected" : "no cable"), word(p.role) !== "off" && p.role, p.mbit > 0 && p.mbit + " Mbit/s", p.ip))
    : item("", PORTS[port], "Not switched on");
};

let states;
pages.add({
  id: "ethernet", title: "Ethernet", group: "Network", icon: "M1 1.5h8v5.5H7v2H3V7H1zM3.5 3.5v1.5M5 3.5v1.5M6.5 3.5v1.5",
  async open(root) {
    c = (await cfg.get()).config;
    const a = el("ul"), b = el("ul"), module = at(c, "esp32.eth.module");
    states = s => { redraw(a, [s.ports, s.ethernet], () => portState(s, "eth")); redraw(b, s.ports, () => portState(s, "usbeth")); };
    const pins = f => Object.entries(PINS).map(([k, [name, def]]) => f.num("esp32.eth.pins." + k, name, { def, min: -1, max: 54 }));
    add(root, card("Ethernet on the device", a, portForm(c, "eth", "esp32.eth", {
      rows: f => [f.pick("esp32.eth.module", "Module", [[null, "The device's own connector, if it has one"], ...MODULES], { def: null, hint: "A module on the pin header, over SPI: W5500, W6100, CH390, DM9051 or KSZ8851SNL" }),
        fold("Hardware (advanced)", hint("Wiring of a module on the FireBeetle's header P2: SCLK 20, MOSI 21, MISO 22, CS 23, INT 51, 3V3 and GND; the module's RST to 3V3. Count against the printed names first. Cables under 10 cm. -1 = not wired."), el("div", { className: "two" }, pins(f)))],
      // Switched on where there is no own connector: look for a module
      before: (x, to) => { const e = x.esp32?.eth; if (to !== "off" && !e?.module && !(live.ports || []).some(p => p.name === "eth" && p.present)) put(x, "esp32.eth.module", "auto"); },
    }), module && module !== "none" && row(button("Look again", async () => { await api("POST", "ethernet/look"); said("SegAP looks for the module."); await refresh(); }))),
    card("USB Ethernet adapter", b, hint("On the USB port or the hub, also a phone with USB tethering. It works when it offers CDC-NCM or CDC-ECM: RTL8153, RTL8152B, RTL8156, AX88179A, AX88772D, AQC111U. Older AX88772 and AX88179 don't. With three HaLow boards on the hub a pulled cable is noticed only after about 15 seconds."),
      portForm(c, "usbeth", "esp32.usbeth", { rows: f => [f.text("esp32.usbeth.mac", "Only the adapter with this MAC address", { placeholder: "the first one found" })] })));
  },
  draw(s) { states?.(s); },
});
}
