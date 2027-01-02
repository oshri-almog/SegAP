// What the setup page has to offer: the keys of the configuration that a form must be able to write (components/segap/CONFIG.md), and
// for every row of segap_web/SETTINGS.md the page where it stands. Used by browser.js.
"use strict";
const list = (prefix, words) => words.split(" ").map(w => prefix + w);
const KEYS = [
  ...list("groups[].", "name password enabled internet devicesSeeEachOther dns1 dns2 leaseHours gateway prefix dhcpStart dhcpEnd on ssid canReach tailscale shareSubnet uplink uplinkStrict"),
  ...list("profiles[].", "name ssid bands channel channel5 width5 bandwidth40 txPower hidden maxClients"), ...list("profiles[].radios.*.", "on channel txPower hidden maxClients"),
  ...list("usbLinks[].", "name enabled mode internetSource tailscale shareBoard remoteSubnets canReach internet gateway prefix peerIp dns1 dns2"),
  ...list("usbLinks[].halow.", "mode ssid password open region channel bw txPower maxStations bases"),
  ...list("staticLeases[].", "mac groupId ip label"), "blockedMacs", ...list("location.", "lat lon"),
  ...list("esp32.", "uplinks uplinkFailbackS uplinkCheck uplinkProbe.hosts uplinkProbe.everyS uplinkProbe.failN uplinkProbe.okN wifi[].ssid wifi[].password country security hotspotFallback halowRegion"),
  ...list("esp32.eth.", "module address pins.sclk pins.mosi pins.miso pins.cs pins.int pins.rst"), ...list("esp32.usbeth.", "mac address"), ...list("esp32.usbPort.", "use address offerGateway"),
  ...list("esp32.gps.", "mode rx tx baud setClock useBoards giveBoards share precisionM prefer"), ...list("esp32.storage.", "enabled logs reports traffic backups track logDays"),
  ...list("esp32.espnow.", "mode accept channel longRange to format everyS fields"), ...list("esp32.update.", "auto hour test"),
];
// [how the row begins, page, what must be there: a text of a button, link, heading or field]
const ROWS = [
  ["`groups[]`: name", "networks/g1", ["Name", "Save network"]], ["`on`, `ssid`", "networks/g1", ["Radios and ports", "Wi-Fi name", "Share with tailnet", "Only this uplink"]], ["table radio by network", "networks", ["Radios and ports", "SegAP's own radio"]],
  ["`staticLeases`", "fixed", ["Fixed IPs", "Blocked devices", "Unblock"]], ["`profiles[]`", "hotspot", ["Hotspot profiles", "New profile", "Use", "Delete"]], ["`radios.<r>.*`", "hotspot/p1", ["RC32 A: Home", "On the air"]],
  ["`esp32.country`", "hotspot", ["Country", "Security"]], ["measure channels", "hotspot", ["Measure"]], ["Start / Stop", "status", ["Stop"]], ["`usbLinks[]`", "usb/u2", ["What is this board for?", "Name, access and addresses", "Delete RC32 A"]],
  ["`esp32.halowRegion`", "usb", ["HaLow region of all boards"]], ["login", "usb/u2/manage", ["Save login", "Set new password", "Ask the management server again", "Read it from the board over USB"], "locked"], ["*Try again*", "usb/u2", ["Choose channels again"]],
  ["a board's own settings", "usb/u2/manage", ["Name and time", "Its other uplinks", "HaLow details", "GPS", "Access and updates", "Firmware", "Restart the board"]], ["`esp32.usbPort.use`", "usb", ["Main USB port", "What is this port for?"]],
  ["`esp32.eth.*`", "ethernet", ["Ethernet on the device", "USB Ethernet adapter", "Hardware (advanced)"]], ["`esp32.uplinks`", "uplinks", ["Order", "Health check", "Search for networks", "Forget"]], ["*Use now*", "status", ["Use now"]], ["`location`", "location", ["Share my position", "Look again", "Show its last sentences", "Save position"]],
  ["`esp32.storage.*`", "card", ["Use the SD card"]], ["`esp32.espnow.*`", "things", ["ESP-NOW", "What this device does", "Long range"]], ["sensors and switches", "things", ["Devices", "Add a device", "Garden", "Open", "Add one by its address"]], ["sensors and switches", "things/n%3A0e5ea1000052", ["Name", "Format", "May be switched", "Make a new key", "Save key", "On", "Off", "Send", "Forget this device"]],
  ["`esp32.update.*`", "system", ["Updates", "From a file", "From GitHub", "From the management server", "Firmware from the management server", "Check now", "Install", "Notes", "Automatic", "Install updates by itself", "Also test versions", "Test the link to the radio"]],
  ["files", "card", ["Files", "Load", "Delete", "Format the card", "Remove safely"]], ["Tailscale, enrollment", "server", ["Enroll", "Leave the server"]], ["remote access switch", "system", ["Remote access for tests", "Upload and restart"]],
];
const MORE = [["tailscale", ["Who uses it"]], ["system", ["Change this page's password", "Save to a file", "Load this file", "Restart", "Delete everything"]], ["logs", ["Console", "Ping", "Measure", "Read again"]], ["logs", ["Last crash", "Load the dump", "Remove"], "trouble"],
  ["usb", ["Try again"], "trouble"], ["status", ["Leave safe mode (restarts)", "Keep it now", "Load"], "trouble"], ["system", ["Load"], "trouble"], ["things", ["Load"], "trouble"], ["things", ["Key for sending", "What it sends"], "many"], ["status", ["Not switched on", "Switch on"]], ["map", ["Map", "Devices ("]]];
module.exports = { KEYS, ROWS, MORE };
