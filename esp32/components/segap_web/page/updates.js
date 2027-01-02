// The card "Updates" of the page System, and the note about the radio's firmware, which other pages show too.
{
const FROM = { file: "a file", github: "GitHub", server: "the management server" };
const date = ms => ms ? new Date(ms).toLocaleString() : "", called = (what, x) => what === "radio" ? "the radio's firmware" + (x ? ", build " + x : "") : "SegAP" + (x ? " " + x : "");
const doing = n => (word(n.state) === "checking" ? "Looking at " + (FROM[n.source] || n.source) : word(n.state) === "ready" ? "Ready: " + called(n.what, n.version) + " starts with the restart" : "Loading " + called(n.what, n.what === "radio" ? n.build : n.version) + (n.size ? ", " + Math.floor(100 * n.done / n.size) + " %" : "")) + (n.automatic ? ", by itself" : "");
var radioStarts = () => restarting("The radio gets its new firmware", "SegAP restarts, writes it into the radio, and restarts once more. This takes about a minute, and the hotspot is away meanwhile.");
var deviceStarts = version => restarting("The new firmware starts", "Version " + (version || "unknown") + " is stored. SegAP restarts and is back in about 30 seconds. Join its hotspot again if your device doesn't do that by itself.");
// Asks until what was started is over; a restart is the good end of an install
async function install(pick, msg) {
  await api("POST", "updates/install", pick);
  for (let lost = 0, idle = 0, began = false; lost < 3; ) {
    await pause(1500);
    let n;
    try { n = (await api("GET", "updates", null, 6)).now; lost = 0; } catch (e) { if (e.code !== "lost") throw e; lost++; continue; }
    const s = word(n.state);
    if (s === "failed") throw { message: n.message || "It failed. Look at the log." };
    if (s === "ready" || s === "none" && began) break;
    if (s === "none" && ++idle > 10) throw { message: "It didn't begin. Look at the log." };
    began ||= s === "loading";
    say(msg, s === "none" ? "One moment..." : doing(n) + ". SegAP restarts at the end.");
  }
  if (pick.what === "radio") radioStarts(); else deviceStarts(pick.version);
}
var radioKey = s => [s.things?.espnow?.mode, s.radio?.fw?.needed, s.radio?.fw?.possible, s.radio?.fw?.problem];
var radioNote = s => {
  const r = s.radio?.fw, msg = el("p", { className: "msg", role: "status" });
  if (!r?.needed && !r?.problem) return null;
  return note(r.problem || !r.running && (s.things?.espnow?.mode || "off") !== "off" ? "warn" : "", r.problem ? "The radio didn't take its new firmware: " + r.problem : (r.running ? "There is newer firmware for the radio; everything works until then. " : "The radio needs new firmware for ESP-NOW; Wi-Fi works without it too. ") + (r.possible ? "SegAP loads it from where its updates come from and restarts, about a minute." : "This device can't write it."),
    !r.problem && r.possible && row(button("Load", async () => {
      const u = await api("GET", "updates");
      await install({ source: u.auto.mode === "server" && u.server.radio ? "server" : "github", what: "radio" }, msg);
    }, { msg, kind: "main" })), msg);
};

// A quick look in the browser; the device checks the file itself as well
async function wrongFile(file) {
  const b = new DataView(await file.slice(0, 72).arrayBuffer());
  if (b.byteLength === 72 && [..."SGRADIO1"].every((x, i) => b.getUint8(i) === x.charCodeAt(0))) return "";
  if (b.byteLength < 36 || b.getUint8(0) !== 0xe9 || b.getUint32(32, true) !== 0xabcd5432) return "This file isn't a firmware for SegAP or its radio. Choose the app's .bin file, not the bootloader or a merged image.";
  return b.getUint16(12, true) !== 18 ? "This firmware is for another chip, not for the ESP32-P4." : "";
}
function upload(file, bar) {
  return new Promise((yes, no) => {
    const x = new XMLHttpRequest();
    x.open("POST", "/api/v1/firmware");
    x.setRequestHeader("X-Requested-With", "segap");
    x.setRequestHeader("Content-Type", "application/octet-stream");
    x.upload.onprogress = e => { bar.value = e.loaded / e.total; };
    x.onerror = () => no({ message: "The connection was lost during the upload. The running firmware is unchanged." });
    x.onload = () => {
      let j = {};
      try { j = JSON.parse(x.responseText); } catch { /* below */ }
      if (x.status === 200) yes(j); else no(j.error || { message: "The upload failed (" + x.status + ")" });
      if (x.status === 401) begin();
    };
    x.send(file);
  });
}
function fromFile() {
  const bar = el("progress", { max: 1, value: 0, hidden: true }), input = el("input", { type: "file", name: "file", accept: ".bin,application/octet-stream", required: true });
  return fold("From a file", form([el("label", {}, "Firmware file (.bin), for SegAP or its radio", input), hint("SegAP checks that the file fits it, and restarts."), bar], "Upload and restart", async (f, msg) => {
    const file = input.files[0], wrong = await wrongFile(file);
    if (wrong) throw { message: wrong };
    bar.hidden = false;
    bar.value = 0;
    say(msg, "Uploading " + size(file.size) + ". Keep this page open.");
    try { const r = await upload(file, bar); if (r.what === "radio") radioStarts(); else deviceStarts(r.version); } finally { bar.hidden = true; }
  }));
}

// { node, draw(), load() }
var updatesCard = c => {
  const f = fields("", c), top = el("div"), github = el("div"), server = el("div"), zone = el("p", { className: "hint" }), auto = el("div"), msg = el("p", { className: "msg", role: "status" }), on = el("input", { type: "checkbox", name: "on" });
  let u = null, asked = false;
  const get = (pick, label, text) => button(label, async () => { if (!text || confirm(text)) await install(pick, msg); }, { msg, ariaLabel: label + " " + (pick.what === "radio" ? "the radio's firmware" : pick.version) + " from " + FROM[pick.source] });
  const look = source => button("Check now", async () => {
    await api("POST", "updates/check", { source });
    for (let i = 0; i < 40; i++) { await pause(1000); await load(); if (word(u.now.state) !== "checking") break; }
  }, { msg, ariaLabel: "Look at " + FROM[source] + " now" });
  const atGithub = row(look("github"));
  const radioItem = (r, source) => r && item(r.build > u.radio?.running ? "good" : "", "Radio: build " + r.build, list(r.version, r.size && size(r.size)), get({ source, what: "radio" }, "Install"));
  function draw() {
    if (!u) return;
    const { now, last, radio, auto: a, running } = u, s = word(now.state), from = (x, text) => [x.error && note("warn", x.error), hint(x.checkedAt ? "Last looked " + date(x.checkedAt) + "." : text)];
    redraw(top, [running, radio, now, last, a.blocked, u.github.checkedAt, u.server.checkedAt], () => [pairs([["Runs now", "SegAP " + running.version + (running.trial ? ", on trial" : "")], ["For", running.board], ["Radio", radio && list(live.radio?.chip || radio.chip, radio.version, radio.running ? "build " + radio.running : "not SegAP's own firmware")],
      ["Last look", date(Math.max(u.github.checkedAt || 0, u.server.checkedAt || 0))], ["Last update", last && list(date(last.at), (last.ok ? "done: " : "failed: ") + called(last.what) + " " + last.from + " to " + last.to, "from " + (FROM[last.source] || last.source), last.automatic && "by itself", last.message)]]),
      s !== "none" && s !== "failed" && note("", doing(now), now.size > 0 && el("progress", { max: now.size, value: now.done })), s === "failed" && note("bad", now.message || "The update failed."), a.mode !== "off" && a.blocked && note("warn", "Automatic updates wait: " + a.blocked)]);
    atGithub.hidden = !u.github.possible;
    redraw(github, [u.github, running.version], () => [...from(u.github, u.github.possible ? "Not looked yet." : "This firmware has no releases of its own: GitHub has only the file for its radio."), el("ul", {}, (u.github.versions || []).map(v => item(v.newer ? "good" : "", v.version + (v.version === running.version ? ", runs now" : ""), list(v.name !== v.version && v.name, v.published && new Date(v.published).toLocaleDateString(), v.test && "test version", v.givenUp && "didn't work here: it came back"),
      /^https:\/\//.test(v.url) && el("a", { className: "button", href: v.url, target: "_blank", rel: "noreferrer", textContent: "Notes" }), v.version !== running.version && get({ source: "github", what: "device", version: v.version }, "Install", !v.newer && "Install the older version " + v.version + "?"))))]);
    redraw(server, [u.server, radio?.running], () => { const x = u.server, d = x.device; return [...from(x, "Not looked yet."), !x.possible && !x.error && hint("Not connected to a management server that hands out firmware."), x.possible && el("ul", {}, d && item(d.newer ? "good" : "", d.version, list(d.test && "test version", size(d.size), d.notes), get({ source: "server", what: "device", version: d.version }, "Install", !d.newer && "Install " + d.version + "? It isn't newer than what runs.")), radioItem(x.radio, "server"), !d && !x.radio && empty("It offers nothing for this device."))]; });
    say(zone, "The hour counts " + ({ server: "in the management server's time zone", position: "in the time zone of SegAP's position, in whole hours" }[a.zone] || "in UTC, because SegAP doesn't know its time zone") + (a.utcOffsetMin ? " (UTC" + (a.utcOffsetMin > 0 ? "+" : "") + a.utcOffsetMin / 60 + ")" : "") + "." + (a.nextAt ? " Next look: " + date(a.nextAt) + "." : ""), "hint");
    if (!asked) { on.checked = u.server.allowed; asked = true; }
  }
  const load = async () => { u = await api("GET", "updates"); draw(); };
  const allow = async yes => { await api("POST", "updates/server", { on: yes }); await load(); };
  add(auto, f.pick("esp32.update.auto", "Install updates by itself", [["off", "No, only by hand"], ["github", "From GitHub"], ["server", "From the management server"]], { def: "off", hint: "From the server: this also switches on \"Firmware from the management server\" above. Whoever controls that server can then run any firmware on this device; images aren't signed." }),
    f.num("esp32.update.hour", "Hour of the day", { def: 4, min: 0, max: 23 }), zone, f.check("esp32.update.test", "Also test versions", { hint: "At present every release of SegAP for the ESP32 is a test version: without this none of them comes by itself from GitHub." }),
    hint("Once a day, up to 30 minutes later than the hour. Only a newer version for this board, and the radio's firmware when SegAP needs it. Never one that was tried and came back."));
  const node = card("Updates", top, msg, hint("A new version is on trial: if it doesn't get online, or doesn't reach the management server of an enrolled device, the old one comes back by itself."), fromFile(), fold("From GitHub", github, atGithub),
    fold("From the management server", server, row(look("server")), form([el("label", { className: "check" }, on, "Firmware from the management server"), hint("On: the server may also start an update with its own firmware. Whoever controls it can then run anything on this device. Installing here by hand works without it.")], "Save", async () => {
      await allow(on.checked);
      return on.checked ? "On." : u.server.allowed ? "Off, but \"Remote access for tests\" is on and allows it too." : "Off.";
    })),
    fold("Automatic", form([auto], "Save", async () => {
      await load();       // the switch may have changed meanwhile
      const way = f.value("esp32.update.auto"), switching = way === "server" && !u.server.allowed;
      if (!f.changed && !switching) throw { message: "Nothing is changed" };
      const r = f.changed ? await cfg.change(x => f.store(x)) : {};
      if (switching) await allow(true);
      await follow(r, "Saved." + (way !== "server" && u.server.allowed ? " \"Firmware from the management server\" stays on." : ""));
    })));
  return { node, draw, load };
};
}
