// MQTT / Home Assistant: the broker, the topics, Home Assistant's discovery; the rtl433 app's messages and sensors where the device has it.
{
const STATE = { off: ["", "Switched off"], waiting: ["warn", "Waiting"], connecting: ["warn", "Connecting"], connected: ["good", "Connected"] };
let draws;
pages.add({
  id: "mqtt", title: "MQTT / Home Assistant", group: "System", icon: "M2 8.5a6.5 6.5 0 0 1 6.5-6.5M2 5.5a3.5 3.5 0 0 1 3.5-3.5M2.6 8.9a.6.6 0 1 0 0-.01",
  async open(root) {
    const c = (await cfg.get()).config, broker = fields("", c), ha = fields("", c), radio = fields("", c), state = el("ul");
    const rtl433 = (live.caps || []).includes("rtl433");
    draws = s => {
      const m = s.mqtt || {};
      redraw(state, m, () => {
        const [kind, text] = STATE[word(m.state)] || ["", m.state || "Switched off"];
        return [item(m.error && kind === "good" ? "warn" : kind, text + (m.broker ? ": " + m.broker : ""), list(m.error, m.broker && (m.tls ? "TLS" : "without TLS"), m.topic && "topics " + m.topic + "/...",
          m.state && m.state !== "OFF" && count(m.published, "message") + " sent", m.dropped && m.dropped + " dropped", m.discovery && "Home Assistant discovery"))];
      });
    };
    add(root, card("Broker", state, form([
      broker.check("esp32.mqtt.enabled", "Connect to an MQTT broker", { def: false, hint: "The device's state, and what the project publishes. Off: nothing of it runs." }),
      broker.text("esp32.mqtt.host", "Broker: name or address", { maxLength: 64, placeholder: "homeassistant.local", hint: "A machine of your tailnet works too: its name alone, or name.<tailnet>.ts.net" }),
      el("div", { className: "two" }, broker.num("esp32.mqtt.port", "Port (0 = 1883, with TLS 8883)", { def: 0, min: 0, max: 65535 }),
        broker.check("esp32.mqtt.tls", "TLS", { def: false, hint: "The broker's certificate is checked: it must be signed by a known authority" })),
      el("div", { className: "two" }, broker.text("esp32.mqtt.username", "User name", { maxLength: 64, autocomplete: "off" }),
        broker.password("esp32.mqtt.password", "Password", { maxLength: 64, autocomplete: "new-password", hint: broker.get("esp32.mqtt.password") ? "Empty: as it is" : "" })),
      broker.text("esp32.mqtt.clientId", "Client id", { maxLength: 64, hint: "Empty: the device's name, " + (live.name || "") }),
      broker.text("esp32.mqtt.topic", "Base topic", { def: "segap", maxLength: 64, hint: "Messages go to <base topic>/<device's name>/..., for example " + (broker.get("esp32.mqtt.topic") || "segap") + "/" + String(live.name || "segap").toLowerCase() + "/state" }),
    ], "Save", () => save(x => broker.store(x)))),
    card("Home Assistant", form([
      ha.check("esp32.mqtt.discovery", "Home Assistant discovery", { def: true, hint: "The device appears in Home Assistant by itself, with its uptime, uplink, signal, memory, SD card and GPS" }),
      ha.text("esp32.mqtt.discoveryPrefix", "Discovery prefix", { def: "homeassistant", maxLength: 32 }),
      ha.check("esp32.mqtt.location", "Publish the position (a device tracker)", { def: false, hint: "Only while \"Share my position\" is on (Location), and as exact as set there" }),
      ha.check("esp32.mqtt.commands", "Take commands over MQTT", { def: false, hint: "What the firmware offers below <base topic>/<device>/ (switches of radios' devices, ...). Whoever may write to the broker can then act on the device" }),
    ], "Save", () => save(x => ha.store(x)))),
    rtl433 && card("Radio signals", form([
      radio.check("esp32.rtl433.mqtt.events", "Publish each decoded message", { def: true, hint: "To <base topic>/<device>/rtl433/events; each sensor's latest also to .../rtl433/devices/<model>/<id>" }),
      radio.check("esp32.rtl433.mqtt.undecoded", "Also signals that didn't decode", { def: false, hint: "Their summary without pulses, to .../rtl433/signals" }),
      radio.check("esp32.rtl433.mqtt.discovery", "Home Assistant entities for the sensors", { def: true, hint: "Needs the discovery above. Remotes become events with their buttons" }),
      el("div", { className: "two" }, radio.num("esp32.rtl433.mqtt.minSeen", "Heard this often within 30 minutes first", { def: 2, min: 1, max: 10, hint: "Keeps passing cars' tyre sensors out" }),
        radio.num("esp32.rtl433.mqtt.maxDevices", "At most this many sensors", { def: 50, min: 1, max: 200, hint: "The one heard longest ago gives way" })),
    ], "Save", () => save(x => radio.store(x)))));
  },
  draw(s) { draws?.(s); },
});
}
