// SD card: what is stored, its files, format, remove safely.
{
const STATE = { off: ["", "Switched off"], none: ["", "No card"], ready: ["good", "Ready"], unreadable: ["bad", "Can't be read"], exfat: ["bad", "Formatted as exFAT: SegAP reads FAT32 only. Format it here"], full: ["warn", "Full: nothing more is stored. Delete files here, or put in a larger card"], readonly: ["bad", "Can't be written any more"], ejected: ["", "Can be taken out"] };
const DIRS = { logs: "Logs", track: "Track", traffic: "Traffic", config: "Settings (without passwords)", reports: "Reports for the server", images: "Firmware for HaLow boards", crash: "Crash reports", signals: "Radio signals", decoded: "Decoded radio messages" };
let draws, dir = "logs";
function files() {
  const box = el("ul"), more = el("div"), pick = el("select", {}, Object.entries(DIRS).map(([k, t]) => el("option", { value: k, textContent: t, selected: k === dir })));
  const load = async from => {
    const r = await api("GET", "card/files?dir=" + dir + "&from=" + from, null, 20), url = f => "/api/v1/card/file?path=" + encodeURIComponent(dir + "/" + f.name);
    const rows = r.files.map(f => item(null, f.name, list(size(f.size), f.time > 0 && new Date(f.time > 1e11 ? f.time : f.time * 1000).toLocaleString()), el("a", { className: "button", href: url(f), download: f.name, textContent: "Load" }), dir === "track" && /\.csv$/.test(f.name) && el("a", { className: "button", href: url(f) + "&as=gpx", download: f.name.replace(/csv$/, "gpx"), textContent: "As GPX" }),
      button("Delete", async () => { if (!confirm("Delete " + f.name + "?")) return; await api("POST", "card/delete", { path: dir + "/" + f.name }, 20); await load(0); }, { kind: "danger", ariaLabel: "Delete " + f.name })));
    if (from) box.append(...rows); else box.replaceChildren(...rows.length ? rows : [empty("No files.")]);
    more.replaceChildren(...r.more ? [button("More", () => load(from + r.files.length))] : []);
  };
  const show_ = () => load(0).catch(e => box.replaceChildren(para(reason(e), "msg bad")));
  pick.addEventListener("change", () => { dir = pick.value; show_(); });
  show_();
  return card("Files", el("label", {}, "Folder", pick), box, more);
}
pages.add({
  id: "card", title: "SD card", group: "System", icon: "M2 1h4.5L8 2.5V9H2zM3.5 1v2M5 1v2M6.3 2v1",
  async open(root) {
    const c = (await cfg.get()).config, f = fields("esp32.storage.", at(c, "esp32.storage") || {}), state = el("ul"), ready = ["ready", "full", "readonly"].includes(word(live.card?.state));
    draws = s => redraw(state, s.card, () => { const k = s.card || {}, [kind, text] = STATE[word(k.state)] || ["", k.state || "Switched off"]; return item(kind, k.name ? k.name + ": " + text : text, k.error || (k.totalMB ? size(k.freeMB * 1048576) + " of " + size(k.totalMB * 1048576) + " free" : "")); });
    add(root, card("", state, row(ready && button("Remove safely", async () => { await api("POST", "card/eject", {}, 20); said("The card can be taken out."); await refresh(true); }), !ready && button("Look for the card", async () => { await api("POST", "card/mount"); said("SegAP looks for the card."); await refresh(true); }))),
      card("What is stored", hint("Nothing depends on the card. Logs, reports and the track name devices and places, and everybody who takes the card out can read them. Passwords are never on it."), form([f.check("enabled", "Use the SD card"), f.check("logs", "Logs", { def: true }), f.num("logDays", "Keep logs for (days)", { def: 30, min: 1, max: 365 }),
        f.check("reports", "Reports while the server is away", { def: true, hint: "Up to 14 days; they are sent when it is back" }), f.check("traffic", "Traffic counts", { def: true }), f.check("backups", "A copy of the settings after each change", { def: true, hint: "Without passwords" }), f.check("track", "Track of the position")], "Save", () => save(x => f.store((x.esp32 ??= {}).storage ??= {})))),
      ready && files(), live.card && !["off", "none"].includes(word(live.card.state)) && card("Format", form([hint("Deletes everything on the card, also what isn't SegAP's, and makes it a FAT32 card. It takes up to a minute."), el("label", {}, "Type FORMAT to confirm", el("input", { ...PLAIN, name: "word", required: true }))], "Format the card", async e => {
        if (e.word.value.trim().toLowerCase() !== "format") throw { message: "Type FORMAT to confirm" };
        await api("POST", "card/format", { confirm: "format" }, 90);
        said("The card is formatted.");
        await refresh(true);
      }, "danger")));
  },
  draw(s) { draws?.(s); },
});
}
