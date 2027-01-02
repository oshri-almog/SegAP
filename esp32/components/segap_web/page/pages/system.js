// System: facts, radio, firmware, the page's password, remote access, backup, restart.
{
let draws;
// Quick check in the browser; the device checks the file itself as well
async function wrongFile(file) {
  const b = new DataView(await file.slice(0, 36).arrayBuffer());
  if (b.byteLength < 36 || b.getUint8(0) !== 0xe9 || b.getUint32(32, true) !== 0xabcd5432) return "This file isn't a firmware for SegAP. Choose the app's .bin file, not the bootloader or a merged image.";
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
function firmware() {
  const bar = el("progress", { max: 1, value: 0, hidden: true }), input = el("input", { type: "file", name: "file", accept: ".bin,application/octet-stream", required: true });
  return fold("Update the firmware", form([el("label", {}, "Firmware file (.bin)", input), hint("SegAP checks that the file fits it, restarts, and tries the new firmware. If that one doesn't get online, or doesn't reach the management server of an enrolled device, the old one comes back by itself."), bar], "Upload and restart", async (f, msg) => {
    const file = input.files[0], wrong = await wrongFile(file);
    if (wrong) throw { message: wrong };
    bar.hidden = false;
    bar.value = 0;
    say(msg, "Uploading " + size(file.size) + ". Keep this page open.");
    try {
      const r = await upload(file, bar);
      restarting("The new firmware starts", "Version " + (r.version || "unknown") + " is stored. SegAP restarts and is back in about 30 seconds. Join its hotspot again if your device doesn't do that by itself.");
    } finally { bar.hidden = true; }
  }));
}
const pass = (name, text, more) => el("label", {}, text, secret(el("input", { type: "password", name, required: true, maxLength: 64, ...more })));
function backup() {
  const input = el("input", { type: "file", name: "file", accept: ".json,application/json", required: true });
  return fold("Backup of the settings", hint("The file has the settings without any password. Loaded into the same device it is complete; another one asks for the passwords."), row(button("Save to a file", async () => {
    const { rev, config } = await cfg.get(), url = URL.createObjectURL(new Blob([JSON.stringify(config, null, 1)], { type: "application/json" })), a = el("a", { href: url, download: "segap-settings-" + rev.slice(0, 8) + ".json" });
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  })), form([el("label", {}, "Settings file (.json)", input)], "Load this file", async () => {
    let config;
    try { config = JSON.parse(await input.files[0].text()); } catch { throw { message: "This file isn't a backup of SegAP's settings." }; }
    if (!Array.isArray(config?.groups)) throw { message: "This file isn't a backup of SegAP's settings." };
    if (!confirm("Replace all settings by those of this file?")) return "";
    return save(x => { for (const k of Object.keys(x)) delete x[k]; Object.assign(x, config); }, "The settings are replaced.");
  }, "danger"));
}
pages.add({
  id: "system", title: "System", group: "System", icon: "M2.5 2.5h5v5h-5zM4 2.5V1M6 2.5V1M4 9V7.5M6 9V7.5M2.5 4H1M2.5 6H1M9 4H7.5M9 6H7.5",
  async open(root) {
    const facts = el("div"), radio = el("div"), on = el("input", { type: "checkbox", name: "on", checked: !!live.remote }), open = el("input", { type: "checkbox", name: "open", checked: live.tailnetLogin !== false });
    draws = s => {
      const m = s.memory || {}, r = s.radio;
      redraw(facts, [s.version, s.update, Math.floor((s.uptimeS || 0) / 60), m.internalFree >> 12, s.lastStart], () => pairs([["Firmware", list(s.product + " " + s.version, s.update?.trial && "on trial")], ["Model", s.model], ["Running for", duration(s.uptimeS)], ["Last start", s.lastStart],
        ["Clock", s.timeMs ? new Date(s.timeMs).toLocaleString() : "not set yet"], ["Free memory", m.internalFree && size(m.internalFree) + " (lowest " + size(m.internalMin) + ")"], ["Free extra memory", m.psramFree && size(m.psramFree)], ["Settings", s.config?.rev?.slice(0, 8)]]));
      redraw(radio, r, () => r ? pairs([["Chip", r.chip || "not read yet"], ["Bands", (r.bands || []).map(b => b === "5g" ? "5 GHz" : "2.4 GHz").join(" and ")], ["Networks at once", r.nets], ["Firmware", r.version], ["State", word(r.state) === "up" ? "works" : r.why || r.state]]) : hint("Nothing known."));
    };
    add(root, card("SegAP", facts, firmware(), backup(),
      fold(live.password === false ? "Choose a password for this page" : "Change this page's password", form([el("input", { type: "text", name: "user", value: "admin", autocomplete: "username", hidden: true }), live.password !== false && pass("old", "Current password", { autocomplete: "current-password" }), pass("password", "New password (at least 8 characters)", { autocomplete: "new-password", minLength: 8 }), pass("again", "The new password again", { autocomplete: "new-password" })], "Change password", async f => {
        twice(f);
        await api("POST", "password", { old: f.old?.value, password: f.password.value });
        wipe(f);
        return "The password is changed. Other browsers must log in again.";
      })),
      fold("Open over Tailscale without the password", form([hint("Your own computers and phones in your tailnet open this page without the password. Devices with a tag, such as other SegAPs and what is connected to them, and machines shared from somebody else's tailnet, still need it."),
        visitor && hint("You opened this page that way, as " + visitor + "."), el("label", { className: "check" }, open, "Allow it")], "Save", async () => {
        await api("POST", "tailnet-login", { on: open.checked });
        return open.checked ? "On." : "Off. The next time this page asks for the password over Tailscale too.";
      })),
      fold("Remote access for tests", form([hint("Whoever controls the management server can run any firmware on this device while this is on. Images aren't signed yet. It also opens the console and the crash dump to the server's administrators."), el("label", { className: "check" }, on, "Remote access for tests is on")], "Save", async () => {
        await api("POST", "remote", { on: on.checked });
        return on.checked ? "On. The server sees it in a moment." : "Off.";
      })),
      fold("Restart or reset", form([hint("A restart takes about 20 seconds and keeps all settings.")], "Restart", async () => { await api("POST", "restart"); restarting("SegAP restarts", "This takes about 20 seconds. Join its hotspot again if your device doesn't do that by itself."); }, ""),
        el("h3", { textContent: "Reset to a new device" }), form([hint("Deletes the settings, passwords, the enrollment, the Tailscale login, the logins of HaLow boards and the stored log. The firmware stays, and an SD card is not erased. Afterwards SegAP opens its first hotspot again, with a new password that is printed on its USB console."),
          el("label", {}, "Type RESET to confirm", el("input", { ...PLAIN, name: "word", autocapitalize: "characters", required: true }))], "Delete everything", async f => {
          if (f.word.value.trim().toLowerCase() !== "reset") throw { message: "Type RESET to confirm" };
          await api("POST", "reset", { confirm: "reset" });
          restarting("SegAP is reset", "It starts as a new device. Its hotspot has its first name again and a new password, printed on the USB console. Join it, then open http://192.168.4.1.");
        }, "danger"))), card("Radio", radio, hint("Hotspot and Wi-Fi uplink share it. 5 GHz needs another radio chip (ESP32-C5) and is untested.")));
  },
  draw(s) { draws?.(s); },
});
}
