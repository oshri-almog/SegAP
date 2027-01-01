// Location: sharing, the receiver on the header, positions from and to the HaLow boards, the typed position.
{
const STATE = { off: ["", "Switched off"], looking: ["warn", "Looking for a receiver"], none: ["bad", "No receiver found"], nofix: ["warn", "No position yet: it needs a view of the sky"], fix: ["good", "Has a position"] };
const SOURCE = { gps: "SegAP's receiver", board: "the HaLow board ", fixed: "typed in below" };
let c, draws;
pages.add({
  id: "location", title: "Location (GPS)", group: "Network", icon: "M5 9.4S1.8 6.2 1.8 4a3.2 3.2 0 0 1 6.4 0C8.2 6.2 5 9.4 5 9.4zM5 3.2v1.4",
  async open(root) {
    c = (await cfg.get()).config;
    const f = fields("", c), place = el("ul"), receiver = el("ul"), boards = el("ul"), raw = el("pre", { hidden: true, tabIndex: 0, ariaLabel: "Sentences" }), fixed = c.location || {};
    const lat = el("input", { ...PLAIN, name: "lat", value: fixed.lat ?? "", inputMode: "decimal", placeholder: "52.5200", data: { key: "location.lat" } }), lon = el("input", { ...PLAIN, name: "lon", value: fixed.lon ?? "", inputMode: "decimal", placeholder: "13.4050", data: { key: "location.lon" } });
    const nameOf = serial => (live.boards || []).find(b => b.serial === serial)?.name || serial || "";
    const here_ = button("Take the position from above", () => { if (!live.location) throw { message: "There is no position now." }; lat.value = live.location.lat; lon.value = live.location.lon; opened.dirty = true; });
    draws = s => {
      const p = s.location, g = s.gps || {};
      redraw(place, p, () => p ? item("good", p.lat.toFixed(5) + ", " + p.lon.toFixed(5), list("from " + (SOURCE[p.source] || p.source) + (p.source === "board" ? nameOf(p.serial) : ""), p.accM > 0 && "about " + Math.round(p.accM) + " m", p.source !== "fixed" && p.ageS >= 0 && duration(p.ageS) + " old"), el("a", { className: "button", target: "_blank", rel: "noreferrer", textContent: "Map", href: "https://www.openstreetmap.org/?mlat=" + p.lat + "&mlon=" + p.lon + "#map=16/" + p.lat + "/" + p.lon })) : empty("No position known."));
      redraw(receiver, g, () => { const [kind, text] = STATE[word(g.state).replace("-", "")] || ["", g.state || "Switched off"]; return item(g.error ? "bad" : kind, g.hint || text, list(g.error, g.rx >= 0 && "GPIO " + g.rx, g.baud > 0 && g.baud + " baud", (g.sats ?? g.satellites) >= 0 && count(g.sats ?? g.satellites, "satellite"))); });
      redraw(boards, (s.boards || []).map(b => [b.name, b.can, b.fw]), () => (s.boards || []).length ? s.boards.map(b => { const ok = b.can?.includes("position"); return item(ok ? "good" : "", b.name, ok ? "Gets the position" : !canOf(b) ? "It hasn't told yet what it can do" : "Needs HaLowRouter 1.11; on the server's map it stands at SegAP's position anyway", !ok && canOf(b) && b.linkId && link("Update this board", "usb/" + b.linkId + "/manage")); }) : [empty("No HaLow board is plugged in.")]);
    };
    add(root, card("Position", place, form([
      f.check("esp32.gps.share", "Share my position", { def: true, hint: "With the management server: SegAP's position and those of its HaLow boards. Off: no live position leaves SegAP." }),
      f.pick("esp32.gps.precisionM", "How exact", [[0, "Exact"], [100, "About 100 m"], [1000, "About 1 km"]], { def: 0 }),
      f.pick("esp32.gps.mode", "GPS receiver on SegAP", [["off", "None"], ["auto", "Find it by itself"], ["uart", "On the pins below"]], { def: "off", hint: "An NMEA receiver on the header. Wiring: its TX to GPIO 32, its RX to GPIO 33, 3V3 and GND." }),
      f.check("esp32.gps.useBoards", "Use the position of HaLow boards", { def: true, hint: "While SegAP's own receiver has none, or there is none" }), f.check("esp32.gps.giveBoards", "Give the position to HaLow boards without GPS", { def: true }),
      f.check("esp32.gps.setClock", "Set the clock from GPS", { def: true, hint: "Until the internet gives the time" }),
      f.pick("esp32.gps.prefer", "What counts", [["gps", "The live position, else the typed one"], ["fixed", "Always the typed one"]], { def: "gps" }),
      fold("Hardware (advanced)", el("div", { className: "two" }, f.num("esp32.gps.rx", "GPIO from the receiver's TX", { def: -1, min: -1, max: 54 }), f.num("esp32.gps.tx", "GPIO to its RX", { def: -1, min: -1, max: 54 }), f.num("esp32.gps.baud", "Bit rate (0 = found)", { def: 0, min: 0, max: 921600 })), hint("-1: not set. \"On the pins below\" needs the first one."))], "Save", () => save(x => f.store(x)))),
    card("Receiver", receiver, row(button("Look again", async () => { await api("POST", "gps/look"); said("SegAP looks for the receiver, up to a minute."); await refresh(); }), button("Show its last sentences", async () => { const { lines } = await api("GET", "gps/raw"); raw.textContent = lines.join("\n") || "None received."; raw.hidden = false; })), raw),
    card("Typed position", hint("For a device that stays in one place."), form([el("div", { className: "two" }, el("label", {}, "Latitude in degrees", lat), el("label", {}, "Longitude in degrees", lon)), row(here_), hint("Both empty: no typed position.")], "Save position", () => {
      const a = lat.value.trim().replace(",", "."), b = lon.value.trim().replace(",", ".");
      if (!a !== !b || a && (isNaN(a) || isNaN(b))) throw { message: "Type both as numbers in degrees, like 52.52 and 13.405, or leave both empty." };
      return save(x => { x.location = a ? { lat: Number(a), lon: Number(b) } : null; });
    })), card("HaLow boards", boards));
  },
  draw(s) { draws?.(s); },
});
}
