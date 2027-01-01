// The pages Tailscale and Management server.
{
let draws;
pages.add({
  id: "tailscale", title: "Tailscale", group: "System", icon: "M2 2h.01M5 2h.01M8 2h.01M2 5h.01M5 5h.01M8 5h.01M2 8h.01M5 8h.01M8 8h.01",
  async open(root) {
    const c = (await cfg.get()).config, state = el("div"), shared = [...c.groups.filter(g => g.shareSubnet && isOn(g)), ...(c.usbLinks || []).filter(l => l.shareBoard)].map(x => x.name), may = [...c.groups.filter(g => g.tailscale && isOn(g)), ...(c.usbLinks || []).filter(l => l.tailscale)].map(x => x.name);
    draws = s => redraw(state, s.tailscale, () => { const t = s.tailscale || {}, [kind, text] = tailscaleState(t); return [el("ul", {}, item(t.error ? "bad" : kind, text, t.error || (word(t.state) === "running" ? "" : "SegAP joins Tailscale when it is enrolled on the management server."))), pairs([["Address", t.ip], ["Name", t.name]])]; });
    add(root, card("", state), card("Who uses it", pairs([["Reach the tailnet", list(may) || "nobody"], ["Reachable from the tailnet", list(shared) || "nothing"]]),
      hint("Switch it on for a network under Networks, for a HaLow board under USB. What is shared has to be approved once: Tailscale admin console, Machines, this device, Edit route settings."), row(link("Networks", "networks"), link("USB", "usb"))));
  },
  draw(s) { draws?.(s); },
});
pages.add({
  id: "server", title: "Management server", group: "System", icon: "M1 1.5h8v3H1zM1 5.5h8v3H1zM2.5 3h.01M2.5 7h.01",
  async open(root) {
    const state = el("div"), code = el("input", { ...PLAIN, name: "code", required: true, maxLength: 1000 }), server = el("input", { ...PLAIN, name: "server", inputMode: "url", maxLength: 300, placeholder: "https://name.example.ts.net:8443" });
    const isLink = () => /^\s*segap:\/\//i.test(code.value), box = el("label", {}, "Server address", server, el("small", { textContent: "The public enrollment URL that the server shows with the code" }));
    code.addEventListener("input", () => { box.hidden = isLink(); });
    draws = s => redraw(state, s.server, () => { const v = s.server || {}, [kind, text] = serverState(v); return [el("ul", {}, item(kind, text, v.message || "")), pairs([["Server", v.name], ["Address", v.url], ["Settings", s.config?.rev?.slice(0, 8)]])]; });
    add(root, card("", state), card(live.server?.enrolled ? "Enroll again" : "Enroll", form([hint("On the management server, open Enrollment, press New code and choose the kind Router. A code for a phone is refused here. Then copy the link or the code."), el("label", {}, "Enrollment link or code", code), box], "Enroll", async () => {
      const text = code.value.trim(), url = server.value.trim();
      if (!isLink() && !url) throw { message: "Type the server's address too, or paste the whole link" };
      await api("POST", "enroll", isLink() ? { server: text } : { server: url, code: text });
      code.value = "";
      await refresh();
      return "Enrollment started. This takes up to a minute; the state above shows how it goes.";
    })), live.server?.enrolled && card("Leave the server", form([hint("SegAP forgets the server and works on by itself. Remove it on the server's page too."), el("label", { className: "check" }, el("input", { type: "checkbox", name: "tailscale" }), "Also leave the Tailscale network")], "Leave the server", async f => {
      if (!confirm("Leave the management server?")) return "";
      await api("POST", "enroll/forget", { tailscale: f.tailscale.checked });
      said("SegAP has left the server.");
      await refresh(true);
    }, "danger")));
  },
  draw(s) { draws?.(s); },
});
}
