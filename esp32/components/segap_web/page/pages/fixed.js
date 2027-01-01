// Fixed IPs and blocked devices.
{
pages.add({
  id: "fixed", title: "Fixed IPs", group: "Network", icon: "M2 1h6v8H2zM3.5 3h3M3.5 5h3M3.5 7h1.5",
  async open(root, mac = "", ip = "") {
    const c = (await cfg.get()).config, leases = c.staticLeases || [], blocked = c.blockedMacs || [], clients = live.hotspot?.clients || [];
    const old = mac && leases.find(x => x.mac.toUpperCase() === mac.toUpperCase()), known = clients.find(x => x.mac.toUpperCase() === mac.toUpperCase());
    // Only where the network has its own addresses, and a HaLow board can't give fixed ones
    const able = c.groups.map(g => { const on = firstOn(c, onOf(g)); return [g, on, on && !on.includes(":") ? "" : on ? "only on HaLow boards, which can't give fixed IPs" : "on no radio"]; });
    const inside = able.find(([g]) => overlap(subnet(ip, 32), subnet(g.gateway, g.prefix || 24)))?.[0].id || able.find(x => !x[2])?.[0].id;
    const f = fields("staticLeases[].", old || { mac: mac.toUpperCase(), groupId: inside, ip, label: known?.hostname || "" });
    const first = able.find(x => x[0].id === (old?.groupId || inside))?.[1];
    add(root, card("Fixed IPs", hint("A device always gets the same address. It counts on the radio or port that has the network's own addresses" + (first ? " (" + radioName(c, first) + ")" : "") + "; on other radios of the network the device gets another one."),
      el("ul", {}, leases.length ? leases.map(x => item(clients.some(y => y.mac.toUpperCase() === x.mac.toUpperCase()) ? "good" : "", x.label || x.mac, list(x.ip, x.mac, groupOf(c, x.groupId)?.name || "its network is gone"), link("Edit", "fixed/" + encodeURIComponent(x.mac)),
        button("Remove", () => save(y => { y.staticLeases = y.staticLeases.filter(z => z.mac !== x.mac); }, "The fixed IP is removed."), { kind: "danger", ariaLabel: "Remove " + x.mac }))) : [empty("None")])),
    card(old ? "Change a fixed IP" : "Add a fixed IP", form([f.text("mac", "MAC address", { required: true, maxLength: 17, placeholder: "AA:BB:CC:00:11:22" }), f.pick("groupId", "Network", able.map(([g, , why]) => [g.id, g.name + (why ? " (" + why + ")" : ""), why])), f.text("ip", "Address", { required: true, maxLength: 15, inputMode: "decimal" }), f.text("label", "Name for it", { maxLength: 32 })],
      "Save fixed IP", () => save(x => { x.staticLeases = [...(x.staticLeases || []).filter(y => y.mac !== old?.mac), { ...old, mac: f.value("mac").toUpperCase(), groupId: f.value("groupId"), ip: f.value("ip"), label: f.value("label") }]; }, "Saved. The device gets the address when it joins the next time.", "fixed"))),
    blockCard(c, blocked));
  },
});
function blockCard(c, blocked) {
  const mac = el("input", { ...PLAIN, name: "mac", required: true, maxLength: 17, placeholder: "AA:BB:CC:00:11:22", data: { key: "blockedMacs" } });
  return card("Blocked devices", hint("They can't join any network of SegAP. Phones may use another address for each Wi-Fi name."),
    el("ul", {}, blocked.length ? blocked.map(m => item("bad", m, "", button("Unblock", () => save(x => { x.blockedMacs = x.blockedMacs.filter(y => y !== m); }, "The device may join again."), { ariaLabel: "Unblock " + m }))) : [empty("None")]),
    form([el("label", {}, "MAC address", mac)], "Block", () => save(x => { x.blockedMacs = [...(x.blockedMacs || []), mac.value.trim().toUpperCase()]; }, "The device is blocked.")));
}
}
