// Hotspot: the profiles, and for each the settings of every 2.4 GHz and 5 GHz radio.
{
const POWER = [[0, "Maximum"], ...[17, 14, 11, 8, 5].map(n => [n, n + " dBm"])];
// What the top level holds as a copy of the profile in use: there the device reads it
const COPIED = ["ssid", "channel", "hidden", "maxClients", "txPower", "bandwidth40", "keepWidth24", "band5", "channel5", "width5", "bands"];
let c, country;
const seen = p => p.id === c.activeProfile ? { ...p, ...Object.fromEntries(COPIED.filter(k => c[k] !== undefined).map(k => [k, c[k]])) } : p;
const band = p => (p.bands || []).includes("5g") || p.band5 ? "5g" : "2g";
const mhz = (n, b) => n + " (" + (b === "5g" ? 5000 + 5 * n : n === 14 ? 2484 : 2407 + 5 * n) + " MHz" + (n >= 149 ? ", 5.8 GHz" : "") + ")";
const place = code => { try { return /^[A-Z]{2}$/.test(code) ? new Intl.DisplayNames(["en"], { type: "region" }).of(code) : ""; } catch { return ""; } };
// A field for a country or a HaLow region: two letters, with the name beside it. Also on the page USB.
var regionField = (f, key, name, text) => {
  const said_ = el("small"), l = f.text(key, name, { maxLength: 2, placeholder: "none", size: 2 }), i = l.querySelector("input");
  const show_ = () => { i.value = i.value.toUpperCase(); said_.textContent = place(i.value) || text; };
  i.addEventListener("input", show_);
  said_.textContent = place(i.value) || text;
  l.append(said_);
  return l;
};
const countryField = f => regionField(f, "esp32.country", "Country", "Two letters, like DE. Without it: channels 1 to 11, and no 5.8 GHz.");

function summary(p) {
  const s = seen(p), b = band(s), ch = b === "5g" ? s.channel5 ?? 0 : s.channel ?? 6, r = Object.entries(p.radios || {}).filter(([on]) => linkOf(c, on.split(":")[1]));
  return list(s.ssid, (b === "5g" ? "5 GHz " : "") + (ch ? "channel " + ch : "automatic channel"), ...r.map(([on, x]) => linkOf(c, on.split(":")[1]).name + (x.on === false ? " off" : x.channel ? " channel " + x.channel : " automatic channel")));
}
function profiles() {
  const used = c.activeProfile, name = el("input", { ...PLAIN, name: "name", required: true, maxLength: 30 });
  return card("Hotspot profiles", hint("The networks are the same in every profile. Another profile in use: radios whose settings differ restart."),
    el("ul", {}, c.profiles.map(p => item(p.id === used ? "good" : "", p.name + (p.id === used ? " (in use)" : ""), list(fromServer(p) && "from the management server", summary(p)), link("Edit", "hotspot/" + p.id),
      p.id !== used && button("Use", async () => follow(await api("POST", "profile", { id: p.id }), p.name + " is in use."), { ariaLabel: "Use " + p.name }),
      p.id !== used && button("Delete", () => confirm("Delete the profile " + p.name + "?") && save(x => { x.profiles = x.profiles.filter(y => y.id !== p.id); }, p.name + " is deleted."), { kind: "danger", ariaLabel: "Delete " + p.name })))),
    c.profiles.length < 8 && fold("New profile", form([el("label", {}, "Name", name), hint("It begins with the settings of the profile in use.")], "Add profile", () => {
      const id = freeId(c, "p");
      return save(x => { const p = structuredClone(x.profiles.find(y => y.id === used)); x.profiles.push({ ...p, id, name: name.value.trim() }); }, "The profile is added.", "hotspot/" + id);
    })));
}
function editor(root, id) {
  const p = c.profiles.find(x => x.id === id), links = (c.usbLinks || []).filter(l => l.mode === "PHONE_ROUTER" || p?.radios?.["wifi:" + l.id]);
  if (!p) throw { message: "This profile no longer exists." };
  heading(root, p.name);
  const use = id === c.activeProfile, s = seen(p), f = fields("profiles[].", { ...s, width24: !!s.bandwidth40 && !s.keepWidth24 }), own = fields("profiles[].", p), top = fields("", c);
  const radio = live.radio || {}, can5 = (radio.bands || []).includes("5g"), pick5 = el("div"), pick2 = el("div"), warn = el("div");
  const bands = f.pick("bands", "Band", [[["2g"], "2.4 GHz"], [["5g"], "5 GHz", !can5]], { def: [band(s)], onchange: () => shown(), hint: can5 ? "The own radio serves one band at a time." : "The own radio (" + (radio.chip || "not read yet") + ") has 2.4 GHz only." });
  const shown = () => { pick2.hidden = f.value("bands")[0] === "5g"; pick5.hidden = !pick2.hidden; };
  const choices = (b, is) => [[0, "Automatic"], ...(country[b]?.channels || Array.from({ length: 11 }, (_, i) => i + 1)).map(n => { const m = country[b]?.survey?.channels?.find(x => x.channel === n); return [n, mhz(n, b) + (m ? ": " + count(m.networks, "network") + (m.best ? ", best" : "") : "")]; })];
  const check = () => redraw(warn, [can5, top.value("esp32.country"), f.value("bands"), channelWarnings(c, live)], () => {
    const out = use ? channelWarnings(c, live).map(x => x + ".") : [];
    if (f.value("bands")[0] === "5g" && !top.value("esp32.country")) out.push("Channels 149 to 165 (5.8 GHz) need a country: choose it first and save, then they are in the list.");
    if ((live.uplinks || []).some(u => u.name === "wifi" && u.up)) out.push("SegAP is connected to a Wi-Fi network: its own hotspot uses that network's channel as long as this lasts.");
    return out.length ? note("", ...out) : [];
  });
  pick2.append(f.pick("channel", "Channel (2.4 GHz)", choices("2g"), { def: 6 }), f.pick("width24", "Width", [[false, "20 MHz"], [true, "40 MHz"]], { def: false }));
  pick5.append(f.pick("channel5", "Channel (5 GHz)", choices("5g"), { def: 0, hint: "52 to 144 are for radar and never offered" }), f.pick("width5", "Width", [[20, "20 MHz"], [40, "40 MHz"]], { def: 20 }));
  const boards = links.map(l => {
    const on = "radios.wifi:" + l.id, net = netOn(c, "wifi:" + l.id);
    return el("div", {}, el("h3", { textContent: l.name + (net ? ": " + net.name : ": no network") }), own.check(on + ".on", "On the air", { def: true }), el("div", { className: "two" },
      own.pick(on + ".channel", "Channel", [[0, "Automatic"], ...Array.from({ length: 11 }, (_, i) => [i + 1, mhz(i + 1)])], { def: 0 }), own.pick(on + ".txPower", "Power", POWER, { def: 0 }),
      own.num(on + ".maxClients", "Devices at most", { def: s.maxClients ?? 10, min: 1, max: 10 })), own.check(on + ".hidden", "Hidden name", { def: !!s.hidden }));
  });
  for (const x of boards) for (const i of x.querySelectorAll("[data-key]")) i.dataset.key = i.dataset.key.replace(/wifi:[^.]+/, "*");
  const f0 = form([own.text("name", "Name of the profile", { required: true, maxLength: 30 }), f.text("ssid", "Wi-Fi name", { raw: true, required: true, maxLength: 32, hint: "For every network without a name of its own" }),
    el("h3", { textContent: "SegAP's own radio" }), bands, pick2, pick5, countryField(top), el("div", { className: "two" }, f.pick("txPower", "Power", POWER, { def: 0, hint: "Counts for the Wi-Fi uplink too" }), f.num("maxClients", "Devices at most", { def: 10, min: 1, max: 10 })),
    f.check("hidden", "Hidden name", { hint: "Devices must type the name in" }), boards.length > 0 && el("h3", { textContent: "HaLow boards' 2.4 GHz Wi-Fi" }), boards.length > 0 && hint("Always WPA2, 20 MHz. A board whose settings change restarts, about 15 seconds."), ...boards, warn].filter(Boolean), "Save profile", () => {
    const wide = f.value("width24"), b = f.value("bands")[0];
    return save(x => {
      const o = x.profiles.find(y => y.id === id);
      if (!o) throw { message: "This profile no longer exists." };
      for (const t of use ? [o, x] : [o]) {
        f.store(t);
        if (t.width24 !== undefined) { delete t.width24; t.bandwidth40 = wide; if (wide) t.keepWidth24 = false; }
        if (t.band5 !== undefined && t.band5 !== (b === "5g") && b !== band(s)) t.band5 = b === "5g";
      }
      own.store(o);
      top.store(x);
    }, use ? "Saved. Radios whose settings changed restart, and their devices join again." : "Saved.", "hotspot");
  });
  f0.addEventListener("change", check);
  add(root, fromServer(p) && note("", "From the management server. The server puts this back at its next sync: change it there."), card("", f0), survey());
  shown();
  check();
}
// Measuring costs the devices a short pause, so only on request
function survey() {
  const box = el("ul"), b = band(seen(activeProfile(c))), show_ = s => redraw(box, s, () => (s.channels || []).map(x => item(x.best ? "good" : "", "Channel " + x.channel + (x.best ? ": the best one" : ""), list(count(x.networks, "network"), x.networks > 0 && "the strongest " + x.strongest + " dBm"))));
  if (country[b]?.survey?.channels?.length) show_(country[b].survey);
  return card("Measure channels", hint("Counts the networks on each channel. Devices on the own hotspot pause for up to 25 seconds."), (live.uplinks || []).some(u => u.name === "wifi" && u.up) && hint("SegAP is connected to a Wi-Fi network now: its own hotspot stays on that network's channel whatever is best."), row(button("Measure", async () => {
    const r = await job(() => api("POST", "channels/survey", { band: b }), async () => { const a = await api("GET", "channels?band=" + b); return { ...a.survey }; }, 60);
    show_(r);
  })), box);
}

pages.add({
  id: "hotspot", title: "Hotspot", group: "Network", icon: "M5 9.5V4.5M3.2 6.3a2.6 2.6 0 0 1 0-3.6M6.8 2.7a2.6 2.6 0 0 1 0 3.6M1.6 7.9a4.9 4.9 0 0 1 0-6.8M8.4 1.1a4.9 4.9 0 0 1 0 6.8",
  async open(root, id) {
    c = (await cfg.get()).config;
    country = {};
    for (const b of (live.radio?.bands || ["2g"])) try { country[b] = await api("GET", "channels?band=" + b); } catch (e) { if (e.code === "lost") throw e; }
    if (id) return editor(root, id);
    const f = fields("", c);
    add(root, profiles(), card("Country and security", form([countryField(f),
      f.pick("esp32.security", "Security", [["wpa2", "WPA2"], ["wpa2wpa3", "WPA2 and WPA3"], ["wpa3", "WPA3 only"]], { def: "wpa2", hint: "WPA3 only: older devices can't join, and RC32 boards can't carry a network, they do WPA2 only." }),
      f.check("esp32.hotspotFallback", "Own hotspot only while SegAP is offline", { hint: "It starts after 2 minutes without internet and stops 5 minutes after it is back, when nobody is on it" })], "Save", () => save(x => f.store(x)))), survey());
  },
});
}
