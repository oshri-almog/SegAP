// Answers of GET /api/v1/map for the tests and for show.js. Names, serials and addresses are made up.
"use strict";
const NOW = 1_000_000_000;
const unit = (name, x = {}) => ({ name, ip: "192.168.150.9", mac: "", parent: "", gw: "", fw: "1.10.2", self: false, age_s: 3, ...x });
const dev = (mac, unit, x = {}) => ({ mac, ip: "192.168.150.50", iface: "halow", host: "", rssi: null, noise: null, state: null, aid: null, unit, kind: "client", dhcp: true, active: true, last_seen_s: 1, lease_s: null, local: true, rtt_ms: null, loss: null, ...x });
const list = (self, units, devices = [], share = true) => ({ self, share, units: units.map(u => ({ ...u, self: u.name === self })), devices });
const board = (n, clients, x = {}) => ({ serial: `0E5EA100000${n}`, linkId: "u" + n, name: "RC32 " + n, ip: `10.48.${n}.2`, state: "READY", error: null, role: "lan", uplink: null, ownMac: `02:5e:a1:00:00:f${n}`, rttMs: null, loss: null, statusAgeS: 1,
  halow: { mode: "ap", up: true, khz: 0, rssi: 0 }, on: [], clientsAgeS: clients ? 0 : null, clients: clients || null, ...x });
const client = (i, x = {}) => ({ mac: `02:aa:00:00:00:${String(i).padStart(2, "0")}`, ip: `10.192.8.${100 + i}`, host: "phone-" + i, on: "radio0", net: "g1", rssi: -50, band: "2g", rttMs: null, loss: null, ageS: 0, rx: 0, tx: 0, ...x });
const answer = (boards = [], clients = [], x = {}) => ({ me: { name: "segap-p4-0001", ip: "10.192.8.1", uptimeS: 90061, gps: { state: "fix", sats: 9 }, ifs: [["wifi", "apsta", true], ["eth", "wan", false]] },
  uplink: "wifi", networks: [{ id: "g1", name: "Home", gateway: "10.192.8.1", on: ["radio0", "wifi:u1"] }, { id: "g2", name: "Cameras", gateway: "10.192.9.1", on: ["halow:u2"] }], clients, boards, ...x });

// The user's rig: two RC32 as access points on channels 3 and 9, one RC32 and the XIAO for internet over one HaLow access point
function rig(x = {}) {
  const details = (ifs, up, more = {}) => ({ ifs, battery: null, gps: { state: "no receiver", sats: 0 }, uptime_s: up, ...more });
  const base = unit("rc32-0009", { ip: "192.168.20.15", mac: "02:5e:a1:00:00:90", age_s: 8, ...details([["halow", "ap", true], ["eth", "wan", true]], 400000) });
  const wan = (name, mac, x) => unit(name, { parent: "rc32-0009", mac, age_s: 2, ...x });
  const c = wan("rc32-0003", "02:5e:a1:00:00:30", { ip: "192.168.150.103", up_rssi: -63, up_rtt_ms: 14, up_loss: 0, up_age_s: 2, ...details([["halow", "sta", true], ["usb", "lan", true]], 7300, { battery: 83, gps: { state: "fix", sats: 11 } }) });
  const d = wan("xiao-0004", "02:5e:a1:00:00:40", { ip: "192.168.150.104", up_rssi: -84, up_rtt_ms: 240, up_loss: 20, up_age_s: 2, ...details([["halow", "sta", true], ["usb", "lan", true]], 7100) });
  const seen = [dev(c.mac, "rc32-0009", { host: c.name, kind: "router", rssi: -61, rtt_ms: 12, loss: 0, ip: c.ip, local: false }), dev(d.mac, "rc32-0009", { host: d.name, kind: "router", rssi: -82, rtt_ms: 230, loss: 20, ip: d.ip, local: false }),
    dev("02:cc:00:00:00:01", "rc32-0009", { host: "nas", iface: "eth", ip: "192.168.20.5", rtt_ms: 1, loss: 0, local: false })];
  const ap = (n, ch, up, devices) => board(n, list("rc32-000" + n, [unit("rc32-000" + n, { ip: `10.48.${n}.2`, ...details([["halow", "ap", true], ["wifi", "ap", true], ["usb", "wan", true]], up) })], devices), { on: [{ on: "wifi:u" + n, net: "g1", channel: ch, up: true }, { on: "halow:u" + n, net: "g2", channel: 0, up: true }], rttMs: 2, loss: 0 });
  return answer([
    ap(1, 3, 86400, [dev("02:bb:00:00:00:01", "rc32-0001", { host: "tablet", iface: "wifi", rssi: -55, rtt_ms: 8, loss: 0, ip: "10.192.10.100" }), dev("02:bb:00:00:00:02", "rc32-0001", { host: "<img src=x onerror=alert(1)>", iface: "wifi", rssi: -71, rtt_ms: null, loss: 100, ip: "10.192.10.101" })]),
    ap(2, 9, 86000, [dev("02:bb:00:00:00:03", "rc32-0002", { host: "gate-camera", rssi: -77, rtt_ms: 31, loss: 0, ip: "10.192.11.100" })]),
    board(3, list("rc32-0003", [c, d, base], [...seen, dev("02:5e:a1:00:00:f3", "rc32-0003", { iface: "usb", host: "segap-p4-0001" })]), { role: "wan", uplink: "active", rttMs: 1, loss: 0, halow: { mode: "sta", up: true, khz: 916000, rssi: -63 } }),
    board(4, list("xiao-0004", [d, c, base], [...seen, dev("02:5e:a1:00:00:f4", "xiao-0004", { iface: "usb", host: "segap-p4-0001" })]), { name: "XIAO 4", role: "wan", uplink: "standby", rttMs: 2, loss: 0, halow: { mode: "sta", up: true, khz: 916000, rssi: -84 } }),
  ], [client(1, { rttMs: 4, loss: 0 }), client(2, { host: "", rttMs: null, loss: 100, rssi: -79 }), client(3, { host: "printer", on: "usbport", net: "g2", rssi: null, band: null, rttMs: 0, loss: 0 })], { uplink: "usb:u3", ...x });
}
module.exports = { NOW, unit, dev, list, board, client, answer, rig };
