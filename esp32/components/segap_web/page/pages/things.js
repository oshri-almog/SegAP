// Devices & sensors: what ESP-NOW hears or sends, and a page for each device. Devices and their keys aren't in the configuration.
{
const STATE = { off: ["", "Off"], noradio: ["bad", "This device has no radio that works"], waiting: ["warn", "The radio starts"], radioold: ["warn", "The radio needs new firmware"], paused: ["warn", "Paused"],
  starting: ["warn", "Starting"], running: ["good", "On"], failed: ["bad", "Failed"] };
const FORMAT = { raw: "Plain bytes, described by the fields", json: "JSON", segap: "SegAP, encrypted", esphome: "ESPHome" };
const VALUES = [["online", "Internet works"], ["uplink", "Uplink in use"], ["uptimeS", "Running for (seconds)"], ["memoryKB", "Free memory"], ["clients", "Connected devices"], ["rssi", "Signal of the Wi-Fi uplink"], ["lat", "Latitude"], ["lon", "Longitude"]];
var thingsState = x => STATE[word(x?.state)] || ["", x?.state || "Off"];
const NOW = "esp32.espnow.", macOf = id => id.slice(2).replace(/..(?=.)/g, "$&:"), nameOf = d => d.name || macOf(d.id), to = d => "things/" + encodeURIComponent(d.id);
const valueOf = v => (typeof v.value === "boolean" ? v.value ? "on" : "off" : v.value) + (v.unit ? " " + v.unit : "");
let c, data, draws, notes;
const load = async () => { data = await api("GET", "things"); draws?.(); };
const act = async (what, body, text) => { await api("POST", "things/" + what, body, 20); if (text) said(text); await load(); };

function settings() {
  const f = fields("", c), five = live.radio?.bands?.includes("5g"), is = f.get(NOW + "fields", []), usual = ["online", "uplink", "uptimeS", "clients"], project = is.filter(x => x.startsWith("project."));
  const gate = el("div"), send = el("div"), warn = note("warn", "ESP-NOW needs 2.4 GHz. While it is on, this radio works on 2.4 GHz only: a Wi-Fi uplink on 5 GHz changes to 2.4 GHz, and a hotspot on 5 GHz isn't possible.");
  const own = el("input", { ...PLAIN, value: project.map(x => x.slice(8)).join(", ") }), ticks = VALUES.map(([v, text]) => [v, el("input", { type: "checkbox", checked: (is.length ? is : usual).includes(v) }), text]);
  const show = () => { const m = f.value(NOW + "mode"); gate.hidden = m !== "gateway"; send.hidden = m !== "client"; warn.hidden = !five || m === "off"; };
  const mode = f.pick(NOW + "mode", "What this device does", [["off", "Nothing"], ["gateway", "Receive: sensors and buttons appear below"], ["client", "Send: its own values to another gateway"]], { def: "off", onchange: show });
  const channel = () => f.pick(NOW + "channel", "Channel without hotspot and Wi-Fi uplink", [[0, "Automatic"], ...Array.from({ length: 13 }, (_, i) => [i + 1, String(i + 1)])], { def: 0, hint: "With one of them ESP-NOW uses its channel" });
  add(gate, f.pick(NOW + "accept", "Who is heard", [["listed", "Devices in the list"], ["all", "Everybody in range"]], { def: "listed", hint: "New ones also while \"Add a device\" is open" }));
  add(send, f.text(NOW + "to", "To (MAC address)", { maxLength: 17, placeholder: "AA:BB:CC:00:11:22", hint: "Empty: to everybody in range" }), f.pick(NOW + "format", "Format", [["segap", FORMAT.segap], ["json", "JSON, everybody can read it"]], { def: "segap" }), f.num(NOW + "everyS", "Seconds between two messages", { def: 60, min: 5, max: 3600 }),
    f.own(NOW + "fields", el("fieldset", {}, el("legend", { textContent: "What it sends" }), ticks.map(([, i, text]) => el("label", { className: "check" }, i, text)), el("label", {}, "Values of the project (names with commas)", own)), () => [...ticks.filter(t => t[1].checked).map(t => t[0]), ...own.value.split(",").map(x => x.trim()).filter(Boolean).map(x => "project." + x)]));
  show();
  // The channel counts for both, and stands once
  return form([mode, warn, gate, send, channel(), f.check(NOW + "longRange", "Long range", { hint: "Also for devices that use Espressif's long range" })], "Save", () => save(x => f.store(x)));
}
// A key is shown before it is saved, and never again
function keyForm(id, about, more = {}) {
  const i = el("input", { type: "password", ...PLAIN, name: "key", maxLength: 32, placeholder: "32 hex digits" }), box = secret(i);
  return form([hint(about), el("label", {}, "Key", box), row(button("Make a new key", () => { i.value = Array.from(crypto.getRandomValues(new Uint8Array(16)), x => x.toString(16).padStart(2, "0")).join(""); if (i.type === "password") box.lastChild.click(); }))], "Save key", async () => {
    const key = i.value.trim();
    if (!key && !confirm("Remove the key?")) return "";
    await act("key", { id, key, ...more });
    return key ? "The key is stored. Note it down for the other side: it isn't shown again." : "The key is removed.";
  });
}

async function openThing(root, id) {
  const find = () => data.devices.find(x => x.id === id), d = find(), service = data.services.find(s => s.via === d?.via);
  if (!d) { add(root, card("", para("This device isn't in the list any more."))); return; }
  const f = fields("things[].", d), now = el("div"), values = el("ul"), plain = el("div"), secure = el("div");
  const show = () => { const as = f.value("format"); plain.hidden = as !== "raw"; secure.hidden = as !== "segap"; };
  heading(root, nameOf(d));
  const format = f.pick("format", "Format", (service?.formats || []).map(x => [x, FORMAT[x] || x]), { def: d.format, onchange: show });
  add(plain, f.text("fields", "Fields", { maxLength: 160, placeholder: "temp:f32,bat:u16/1000", hint: "name:type, with commas. Types u8 i8 u16 i16 u32 i32 f32 bool; /1000 divides, @4 begins at byte 4" }));
  add(secure, f.check("send", "May be switched from the management server too", { hint: "From this page it always can" }));
  show();
  draws = () => {
    const x = find();
    if (!x) return;
    redraw(now, x, () => [x.why && note("warn", x.why), pairs([["Address", macOf(x.id)], ["Last heard", x.lastS >= 0 && x.lastS !== null ? duration(x.lastS) + " ago" + (x.silent ? ": silent for too long" : "") : "never"], ["Signal", signal(x.rssi)], ["Battery", x.battery !== null && x.battery >= 0 && x.battery + " %"],
      ["Messages", x.heard + (x.lost ? ", " + x.lost + " lost" : "")], ["Encrypted", x.secure ? "yes" : "no: anybody in range can forge it"], ["Last message", x.raw]])]);
    redraw(values, x.values, () => x.values?.length ? x.values.map(v => item(null, v.name + ": " + valueOf(v), duration(v.ageS) + " ago",
      ...x.format === "segap" && x.key && typeof v.value === "boolean" ? [true, false].map(on => button(on ? "On" : "Off", () => act("send", { id, name: v.name, value: on }, v.name + " is " + (on ? "on." : "off.")), { ariaLabel: v.name + (on ? " on" : " off") })) : [])) : empty("No values yet."));
  };
  draws();
  add(root, card("Now", now, values), card(d.listed ? "Settings" : "Add this device", form([f.text("name", "Name", { required: true, maxLength: 32 }), format, plain, secure, f.num("everyMin", "Expected every ... minutes", { def: 0, min: 0, max: 10080, hint: "0: no matter. Silent for twice as long is shown as a fault" })], d.listed ? "Save device" : "Add", async () => {
    const change = { id };
    if (d.listed && !f.changed) throw { message: "Nothing is changed" };
    if (!d.listed) await act("add", { id, name: f.value("name"), format: f.value("format"), ...(f.value("format") === "raw" ? { fields: f.value("fields") } : {}) });
    f.store(change);
    if (!d.listed) for (const k of ["name", "format", "fields"]) delete change[k];
    if (Object.keys(change).length > 1) await act("set", change);
    opened.dirty = false;
    said("Saved.");
    await refresh(true);
  })));
  if (!d.listed) return;
  if (d.format === "segap") add(root, card("Key", keyForm(id, (d.key ? "It has a key. " : "Without a key its messages can't be read. ") + "The device needs the same one. Empty: removes it.")));
  if (d.format === "segap" && d.key) {
    add(root, card("Send a value", form([el("div", { className: "two" }, el("label", {}, "Name", el("input", { ...PLAIN, name: "name", required: true, maxLength: 23 })), el("label", {}, "Value", el("input", { ...PLAIN, name: "value", required: true, maxLength: 31 }))), hint("on, off, a number or a text.")], "Send", async e => {
      const v = e.value.value.trim(), w = v.toLowerCase();
      await act("send", { id, name: e.name.value.trim(), value: w === "on" ? true : w === "off" ? false : v !== "" && isFinite(v) ? Number(v) : v });
      return "It has arrived.";
    })));
  }
  add(root, card("", button("Forget this device", async () => { if (!confirm("Forget " + nameOf(d) + " and its key?")) return; await act("forget", { id }, "The device is forgotten."); location.hash = "#/things"; }, { kind: "danger" })));
}

pages.add({
  id: "things", title: "Devices & sensors", group: "Network", icon: "M3.5 3.5h3v3h-3zM1.5 1.5a5 5 0 0 0 0 7M8.5 1.5a5 5 0 0 1 0 7",
  async open(root, id) {
    c = (await cfg.get()).config;
    await load();
    if (id) return openThing(root, id);
    const top = el("div"), state = el("ul"), pair = el("div"), list_ = el("ul"), now = at(c, "esp32.espnow") || {}, formats = data.services[0]?.formats || [];
    draws = () => {
      const s = data.services, gateway = s.find(x => x.mode === "gateway");
      redraw(state, s, () => s.length ? s.map(x => { const [kind, text] = thingsState(x); return item(kind, x.title + ": " + text, list(x.why, x.mac && word(x.state) === "running" && "address " + x.mac + ", channel " + x.channel, x.heard > 0 && x.heard + " messages heard", x.lost > 0 && x.lost + " lost", x.sent > 0 && x.sent + " sent", x.failed > 0 && x.failed + " not delivered")); }) : empty("This firmware has no service for other devices."));
      redraw(pair, [gateway?.via, gateway?.pairingS], () => !gateway ? hint("Devices appear when ESP-NOW receives.") : gateway.pairingS > 0 ? note("", "Open for new devices, " + gateway.pairingS + " s more. Let the sensor send now.", row(button("Stop", () => act("pair", { via: gateway.via, seconds: 0 }))))
        : row(button("Add a device", () => act("pair", { via: gateway.via, seconds: 120 }), { kind: "main" })));
      redraw(list_, [data.devices, data.more], () => [...data.devices.map(d => item(d.silent || d.why ? "bad" : d.listed && d.lastS !== null ? "good" : "", nameOf(d), list(!d.listed && "new", d.why, d.silent && "silent", (d.values || []).slice(0, 4).map(v => v.name + " " + valueOf(v)), d.lastS === null ? "not heard yet" : duration(d.lastS) + " ago", signal(d.rssi), d.battery !== null && d.battery >= 0 && "battery " + d.battery + " %"),
        link(d.listed ? "Open" : "Add", to(d)))), ...data.devices.length ? [] : [empty("None")], data.more && empty("There are more than fit here.")]);
    };
    draws();
    notes = s => redraw(top, radioKey(s), () => radioNote(s) || []);
    add(root, top, card("ESP-NOW", hint("Sensors, buttons and switches with an ESP32 or ESP8266, without joining a Wi-Fi network."), state, settings()),
      now.mode === "client" && (now.format || "segap") === "segap" && card("Key for sending", keyForm("client", (data.services.find(x => x.via === "espnow")?.clientKey ? "A key is stored. " : "") + "The other gateway has a key for this device: type the same one here.", { via: "espnow" })),
      card("Devices", pair, list_, hint("Devices and their keys stay on this SegAP: they aren't in its settings, config sets or backups."),
        now.mode === "gateway" && fold("Add one by its address", form([el("label", {}, "MAC address", el("input", { ...PLAIN, name: "mac", required: true, maxLength: 17, placeholder: "AA:BB:CC:00:11:22" })), el("label", {}, "Name", el("input", { ...PLAIN, name: "name", required: true, maxLength: 32 })), el("label", {}, "Format", el("select", { name: "format" }, formats.map(x => el("option", { value: x, textContent: FORMAT[x] || x }))))], "Add device", async e => {
          const mac = e.mac.value.toLowerCase().replace(/[^0-9a-f]/g, "");
          if (mac.length !== 12) throw { message: "Type a MAC address like AA:BB:CC:00:11:22" };
          await act("add", { id: "n:" + mac, name: e.name.value.trim(), format: e.format.value });
          location.hash = "#/things/" + encodeURIComponent("n:" + mac);
        }))));
  },
  draw(s) { notes?.(s); },
  poll: load,
  close() { draws = notes = null; },
});
}
