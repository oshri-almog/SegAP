// The network map: map.js draws it and holds its view; here are the data and what can be done with a device.
{
let c, map;
const problem = run => () => Promise.resolve(run()).catch(e => said(reason(e), "bad"));
const actions = n => n.serial ? [{ text: "Open " + n.title, run() { location.hash = "#/usb/" + ((c.usbLinks || []).find(l => l.serial === n.serial)?.id || n.serial); } }]
  : n.own && n.mac ? [{ text: "Fixed IP", run() { location.hash = "#/fixed/" + encodeURIComponent(n.mac) + "/" + (n.ip || ""); } }, isBlocked(c, n.mac) ? { text: "Unblock", run: problem(() => unblock(n.mac)) } : { text: "Block", run: problem(() => block(n.mac)) }] : [];
pages.add({
  id: "map", title: "Network map", short: "Map", group: "Status", bar: true, icon: "M3.5.8h3v2.4h-3zM.8 6.8h3v2.4h-3zM6.2 6.8h3v2.4h-3zM5 3.2v1.9M2.3 6.8V5.1h5.4v1.7",
  async open(root) {
    c = (await cfg.get()).config;
    const box = el("div");
    root.append(box);
    map = mapView(box, { actions });
  },
  async poll() {
    try { map.show(await api("GET", "map?watch=1", null, 20)); } catch (e) { if (map) map.fail(reason(e)); }
  },
  close() { map?.close(); map = null; },
});
}
