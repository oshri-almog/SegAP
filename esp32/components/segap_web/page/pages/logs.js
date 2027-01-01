// Logs: the log, memory and tasks, ping, console, the last crash.
{
let draws;
pages.add({
  id: "logs", title: "Logs", group: "System", icon: "M2 1h6v8H2zM3.5 3h3M3.5 5h3M3.5 7h2",
  async open(root) {
    const c = (await cfg.get()).config, box = el("pre", { tabIndex: 0, ariaLabel: "Log" }), kind = el("select", {}, [["app", "everything"], ["radio", "Wi-Fi and hotspot"], ["usb", "HaLow boards (USB)"]].map(([v, t]) => el("option", { value: v, textContent: t }))), crash = el("div"), diag = el("div");
    const read = async () => { box.textContent = await api("GET", "log?lines=500&kind=" + kind.value) || "No lines yet."; box.scrollTop = box.scrollHeight; };
    kind.addEventListener("change", () => read().catch(e => { box.textContent = reason(e); }));
    const out = el("pre", { tabIndex: 0, ariaLabel: "Output", hidden: true });
    draws = s => redraw(crash, s.crash, () => s.crash ? card("Last crash", para(s.crash.reason + ". Task " + s.crash.task + ", firmware " + (s.crash.version || "unknown") + ", at " + s.crash.pc + (s.crash.size ? "." : ". There is no dump of it.")),
      row(s.crash.size ? el("a", { className: "button", href: "/api/v1/crash", download: "", textContent: "Load the dump" }) : null, button("Remove", async () => { await api("POST", "crash/erase"); await refresh(); })), hint("The dump holds parts of the memory, perhaps with passwords in it. Give it only to people you trust.")) : []);
    const measure = async () => {
      const d = await api("GET", "diagnostics"), m = d.memory, line = x => size(x.free) + ", lowest " + size(x.lowest) + ", largest piece " + size(x.largest);
      diag.replaceChildren(pairs([["Internal memory free", line(m.internal)], ["Of it for USB and radio", line(m.dma)], ["Extra memory free", line(m.extra)], ["Open connections", d.sockets.used + " of " + d.sockets.most], ["Last start", d.lastStart], ["Radio's firmware", d.radioFirmware]]),
        fold("Memory left in each task's stack", pairs(d.stacks.sort((a, b) => a.neverUsed - b.neverUsed).map(t => [t.task, t.neverUsed + " bytes never used"]))));
    };
    const ups = [...new Set([...uplinksOf(c).filter(x => x !== "usb"), ...(live.uplinks || []).map(u => upKey(u.name))])];
    add(root, card("Log", el("label", {}, "Lines about", kind), box, row(button("Read again", read), live.card && link("Older ones on the SD card", "card"))), crash,
      card("Ping", form([el("label", {}, "Address or name", el("input", { ...PLAIN, name: "target", value: "1.1.1.1", required: true, maxLength: 100 })), el("label", {}, "Through", el("select", { name: "uplink" }, el("option", { value: "", textContent: "the uplink in use" }), ups.map(x => el("option", { value: x, textContent: uplinkName(c, x) }))))], "Ping", async f => {
        const j = await job(() => api("POST", "ping", { target: f.target.value.trim(), uplink: f.uplink.value }), () => api("GET", "ping"), 40);
        if (!j.received) throw { message: "No answer from " + j.target + "." };
        return j.received + " of " + j.sent + " answers from " + j.target + ", " + j.avgMs + " ms on average.";
      }, "")),
      card("Console", hint("The commands of the USB console, except those that show or take passwords. \"help\" lists them."), form([el("label", {}, "Command", el("input", { ...PLAIN, name: "line", value: "help", required: true, maxLength: 600 })), el("label", { className: "check" }, el("input", { type: "checkbox", name: "dangerous" }), "Allow commands that interrupt the device (restart, crash, safe, ...)")], "Run", async f => {
        out.hidden = true;
        const r = await api("POST", "console", { line: f.line.value.trim(), dangerous: f.dangerous.checked }, 30);
        out.textContent = r.output || "No output.";
        out.hidden = false;
      }, ""), out),
      card("Memory", hint("Measured only when you ask, so that the connection stays as fast as it is."), row(button("Measure", measure)), diag));
    await read();
  },
  draw(s) { draws?.(s); },
});
}
