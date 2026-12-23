/*
 * The HaLowRouter configuration as fields, per firmware version: what the server's per-field editor shows and checks
 * before a save. Built from the firmware repository's `docs/demo/hlr-config.js` (a port of config.cpp: defaults,
 * limits, the regulatory channel table) and the `data-k` fields of `firmware/web/index.html` (labels, ranges, options,
 * which mode shows them), firmware 1.8.1, plus the keys 1.9 adds (MGMT.md §7: `halow.open`, `wifi.ap_open`). KEEP IN SYNC
 * when the firmware's web UI changes a field.
 *
 * These checks are advice for the editor: the unit's own validator decides (POST /api/config/check on 1.9, or the
 * save itself). Pure and shared: the server (POST /nodes/:id/config/check) and the web UI use the same list.
 */
import { getPath } from "./partial.js";

export type HlrSection = "halow" | "bases" | "mesh" | "wifi" | "eth" | "usb" | "uplinks" | "system" | "lora" | "gps" | "display" | "battery";

export const HLR_SECTIONS: { id: HlrSection; label: string }[] = [
  { id: "halow", label: "HaLow" },
  { id: "bases", label: "BASEs (station)" },
  { id: "mesh", label: "Mesh" },
  { id: "wifi", label: "Wi-Fi 2.4 GHz" },
  { id: "eth", label: "Ethernet" },
  { id: "usb", label: "USB" },
  { id: "uplinks", label: "Uplinks" },
  { id: "system", label: "System" },
  { id: "lora", label: "LoRa" },
  { id: "gps", label: "GPS" },
  { id: "display", label: "Display" },
  { id: "battery", label: "Battery" },
];

export type HlrKind = "text" | "secret" | "int" | "number" | "bool" | "enum" | "ip" | "mac" | "cidrs";

/** A condition on another field: shown (and checked) only when the value at `path` is (or, with `not`, is not) one of `values`. */
export interface HlrWhen {
  path: string;
  values: (string | number | boolean)[];
  not?: boolean;
}

export interface HlrField {
  path: string;
  label: string;
  section: HlrSection;
  kind: HlrKind;
  min?: number;
  max?: number;
  maxLen?: number;
  /** enum: the values and their labels. */
  options?: { value: string | number; label: string }[];
  /** enum: the values are numbers. */
  numeric?: boolean;
  help?: string;
  /** Only on these boards (sys.board / status board). */
  boards?: ("rc32" | "xiao")[];
  /** Firmware that has the field. */
  since?: string;
  /** Every condition must hold. */
  when?: HlrWhen[];
  /** The input of a secret: blank means "unchanged" on firmware that masks secrets (1.9). */
  placeholder?: string;
  /** Hardware wiring (pins, SPI clocks): only under "Advanced". */
  advanced?: boolean;
}

const opt = (...pairs: [string | number, string][]) => pairs.map(([value, label]) => ({ value, label }));
const halowLan = (mode: string[]): HlrWhen[] => [{ path: "halow.mode", values: mode }];

const lanFields = (prefix: "halow" | "wifi" | "eth" | "usb", section: HlrSection, when: HlrWhen[]): HlrField[] => [
  { path: `${prefix}.lan.ip`, label: "LAN router IP", section, kind: "ip", when },
  { path: `${prefix}.lan.mask`, label: "LAN netmask", section, kind: "ip", when },
  { path: `${prefix}.lan.nat`, label: "LAN NAT to WAN", section, kind: "bool", when,
    help: "Off = plain routing (the upstream router then needs a route back to this subnet). In SegAP's \"Phone is the router\" mode the RC32's HaLow LAN runs without NAT so the server can reach the stations." },
  { path: `${prefix}.lan.dhcp`, label: "LAN DHCP server", section, kind: "bool", when },
  { path: `${prefix}.lan.dhcp_start`, label: "DHCP pool start", section, kind: "ip", when },
  { path: `${prefix}.lan.dhcp_end`, label: "DHCP pool end", section, kind: "ip", when },
  { path: `${prefix}.lan.lease_min`, label: "Lease time (minutes)", section, kind: "int", min: 1, when },
];

const uplinkFields = (k: "eth" | "wifi" | "halow" | "usb", label: string): HlrField[] => {
  const st: HlrWhen[] = [{ path: `wan.ifs.${k}.dhcp`, values: [false] }];
  return [
    { path: `wan.ifs.${k}.dhcp`, label: `${label} uplink: DHCP client`, section: "uplinks", kind: "bool", help: "Off: a static address." },
    { path: `wan.ifs.${k}.ip`, label: `${label} uplink: IP address`, section: "uplinks", kind: "ip", when: st },
    { path: `wan.ifs.${k}.mask`, label: `${label} uplink: netmask`, section: "uplinks", kind: "ip", when: st },
    { path: `wan.ifs.${k}.gw`, label: `${label} uplink: gateway`, section: "uplinks", kind: "ip", when: st },
    { path: `wan.ifs.${k}.dns1`, label: `${label} uplink: DNS 1`, section: "uplinks", kind: "ip", when: st },
    { path: `wan.ifs.${k}.dns2`, label: `${label} uplink: DNS 2`, section: "uplinks", kind: "ip", when: st },
  ];
};

const notOff: HlrWhen[] = [{ path: "halow.mode", values: ["off"], not: true }];
const sta: HlrWhen[] = [{ path: "halow.mode", values: ["sta"] }];
const meshAny: HlrWhen[] = [{ path: "halow.mode", values: ["mesh_gw", "mesh_point"] }];
const wifiAp: HlrWhen[] = [{ path: "wifi.mode", values: ["ap", "apsta"] }];
const wifiSta: HlrWhen[] = [{ path: "wifi.mode", values: ["sta", "apsta"] }];
const loraOn: HlrWhen[] = [{ path: "lora.enabled", values: [true] }];
const displayOn: HlrWhen[] = [{ path: "display.enabled", values: [true] }];
const gpsOn: HlrWhen[] = [{ path: "gps.enabled", values: [true] }];

/** HaLowRouter 1.8.1's configuration fields (plus the 1.9 ones, marked `since`). */
export const HLR_FIELDS: HlrField[] = [
  // HaLow
  { path: "halow.mode", label: "HaLow mode", section: "halow", kind: "enum",
    options: opt(["off", "Disabled"], ["ap", "Access point (LAN)"], ["sta", "Client / station (WAN uplink)"], ["mesh_gw", "Mesh gateway (LAN)"],
      ["mesh_point", "Mesh point (WAN uplink)"]) },
  { path: "halow.region", label: "Region", section: "halow", kind: "enum", when: notOff,
    options: opt(["US", "US"], ["EU", "EU"], ["AU", "AU"], ["CA", "CA"], ["GB", "GB"], ["IN", "IN"], ["JP", "JP"], ["KR", "KR"], ["NZ", "NZ"]),
    help: "Must match your country's sub-GHz rules and the other HaLow devices. The XIAO supports US, CA and AU." },
  { path: "halow.ssid", label: "HaLow SSID", section: "halow", kind: "text", maxLen: 32, when: notOff },
  { path: "halow.pass", label: "HaLow password", section: "halow", kind: "secret", maxLen: 64, when: notOff,
    help: "WPA3-SAE, at least 8 characters." },
  { path: "halow.open", label: "Open HaLow network (no password)", section: "halow", kind: "bool", since: "1.9.0", when: notOff },
  { path: "halow.channel", label: "Channel", section: "halow", kind: "int", min: 1, max: 51, when: [{ path: "halow.mode", values: ["off", "sta"], not: true }],
    help: "From the region's regulatory table, with the bandwidth." },
  { path: "halow.bw", label: "Bandwidth", section: "halow", kind: "enum", numeric: true, when: [{ path: "halow.mode", values: ["off", "sta"], not: true }],
    options: opt([1, "1 MHz"], [2, "2 MHz"], [4, "4 MHz"], [8, "8 MHz"]) },
  { path: "halow.tx_power_dbm", label: "Max TX power", section: "halow", kind: "enum", numeric: true, when: notOff,
    options: opt([0, "Regulatory maximum"], [27, "27 dBm"], [24, "24 dBm"], [20, "20 dBm"], [15, "15 dBm"], [10, "10 dBm"], [5, "5 dBm"], [1, "1 dBm"]),
    help: "Lower it for short links: two units a few cm apart at full power saturate each other's receiver." },
  { path: "halow.max_stas", label: "Max stations", section: "halow", kind: "int", min: 1, max: 8, when: halowLan(["ap"]) },
  { path: "halow.beacon_tu", label: "Beacon interval (TU)", section: "halow", kind: "int", min: 0, max: 65535, when: halowLan(["ap"]),
    help: "0 = driver default. 1 TU = 1.024 ms." },
  { path: "halow.dtim", label: "DTIM period", section: "halow", kind: "enum", numeric: true, when: halowLan(["ap"]), options: opt([0, "Default (1)"], [1, "1"]) },
  { path: "halow.ap_isolate", label: "Isolate stations", section: "halow", kind: "bool", when: halowLan(["ap"]) },
  ...lanFields("halow", "halow", halowLan(["ap", "mesh_gw"])),
  // BASEs (a station's preferred access points)
  ...[0, 1, 2, 3].flatMap((i): HlrField[] => [
    { path: `halow.bases.${i}`, label: `BASE ${i + 1} BSSID`, section: "bases", kind: "mac", when: sta },
    { path: `halow.base_names.${i}`, label: `BASE ${i + 1} name`, section: "bases", kind: "text", maxLen: 15, when: sta },
  ]),
  { path: "halow.bases_only", label: "Use listed BASEs only", section: "bases", kind: "bool", when: sta },
  { path: "halow.failback", label: "Move back to an earlier BASE when it is healthy again", section: "bases", kind: "bool", when: sta },
  { path: "halow.fail_s", label: "Move after (s)", section: "bases", kind: "int", min: 20, max: 600, when: [{ path: "halow.mode", values: ["sta", "mesh_point"] }] },
  // mesh
  ...[0, 1, 2, 3].map((i): HlrField => ({ path: `halow.mesh_peers.${i}`, label: `Mesh peer ${i + 1} MAC`, section: "mesh", kind: "mac", when: meshAny })),
  { path: "halow.mesh_gw_id", label: "Gateway number", section: "mesh", kind: "enum", numeric: true, when: halowLan(["mesh_gw"]),
    options: opt([0, "Only gateway"], [1, "1"], [2, "2"], [3, "3"], [4, "4"]) },
  { path: "halow.mesh_prio", label: "Gateway priority", section: "mesh", kind: "int", min: 1, max: 9, when: halowLan(["mesh_gw"]), help: "Points prefer the lowest." },
  { path: "halow.mesh_select", label: "Gateway choice", section: "mesh", kind: "enum", when: halowLan(["mesh_point"]),
    options: opt(["auto", "Automatic"], ["1", "1"], ["2", "2"], ["3", "3"], ["4", "4"], ["off", "Off (DHCP gateway)"]) },
  { path: "halow.mesh_failback_s", label: "Failback after (s)", section: "mesh", kind: "int", min: 0, max: 3600, when: halowLan(["mesh_point"]),
    help: "0 = stay. Every move breaks open connections once." },
  // Wi-Fi
  { path: "wifi.mode", label: "Wi-Fi mode", section: "wifi", kind: "enum", boards: ["rc32"],
    options: opt(["off", "Disabled"], ["ap", "Access point (LAN)"], ["sta", "Client (WAN uplink)"], ["apsta", "Access point + client uplink"]),
    help: "Keep the AP on as a management / rescue network unless you have another way in." },
  { path: "wifi.tx_power_qdbm", label: "Wi-Fi TX power", section: "wifi", kind: "enum", numeric: true, boards: ["rc32"],
    options: opt([0, "Default"], [78, "19.5 dBm"], [68, "17 dBm"], [60, "15 dBm"], [52, "13 dBm"], [44, "11 dBm"], [34, "8.5 dBm"], [20, "5 dBm"], [8, "2 dBm"]) },
  { path: "wifi.ap_ssid", label: "AP SSID", section: "wifi", kind: "text", maxLen: 32, boards: ["rc32"], when: wifiAp },
  { path: "wifi.ap_pass", label: "AP password", section: "wifi", kind: "secret", maxLen: 63, boards: ["rc32"], when: wifiAp, help: "WPA2, 8-63 characters." },
  { path: "wifi.ap_open", label: "Open Wi-Fi AP (no password)", section: "wifi", kind: "bool", since: "1.9.0", boards: ["rc32"], when: wifiAp },
  { path: "wifi.ap_channel", label: "AP channel", section: "wifi", kind: "int", min: 1, max: 11, boards: ["rc32"], when: wifiAp,
    help: "In AP + client mode set this to the uplink network's channel: the radio is shared." },
  { path: "wifi.ap_hidden", label: "Hidden SSID", section: "wifi", kind: "bool", boards: ["rc32"], when: wifiAp },
  { path: "wifi.ap_max_clients", label: "Max clients", section: "wifi", kind: "int", min: 1, max: 10, boards: ["rc32"], when: wifiAp },
  ...lanFields("wifi", "wifi", wifiAp).map((f) => ({ ...f, boards: ["rc32" as const] })),
  { path: "wifi.sta_ssid", label: "Uplink network (SSID)", section: "wifi", kind: "text", maxLen: 32, boards: ["rc32"], when: wifiSta },
  { path: "wifi.sta_pass", label: "Uplink password", section: "wifi", kind: "secret", maxLen: 64, boards: ["rc32"], when: wifiSta },
  // Ethernet
  { path: "eth.mode", label: "Ethernet mode", section: "eth", kind: "enum", boards: ["rc32"],
    options: opt(["off", "Disabled"], ["wan", "WAN uplink"], ["lan", "LAN (DHCP server)"]) },
  { path: "eth.chip", label: "Chip", section: "eth", kind: "enum", boards: ["rc32"], when: [{ path: "eth.mode", values: ["off"], not: true }],
    options: opt(["auto", "Auto-detect"], ["w5500", "W5500"], ["w5100", "W5100 / W5100S"]) },
  { path: "eth.speed", label: "Link speed", section: "eth", kind: "enum", boards: ["rc32"], when: [{ path: "eth.mode", values: ["off"], not: true }],
    options: opt(["auto", "Auto-negotiate"], ["100", "100 Mbit/s (half duplex)"], ["10", "10 Mbit/s (half duplex)"]) },
  ...lanFields("eth", "eth", [{ path: "eth.mode", values: ["lan"] }]).map((f) => ({ ...f, boards: ["rc32" as const] })),
  ...(["cs", "sck", "mosi", "miso", "rst", "int"] as const).map((p): HlrField => ({ path: `eth.pins.${p}`, label: `Ethernet ${p.toUpperCase()} pin`, section: "eth",
    kind: "int", min: -1, max: 48, boards: ["rc32"], advanced: true })),
  { path: "eth.spi_mhz", label: "Ethernet SPI clock (MHz)", section: "eth", kind: "int", min: 1, max: 40, boards: ["rc32"], advanced: true },
  // USB
  { path: "usb.mode", label: "USB mode", section: "usb", kind: "enum",
    options: opt(["off", "Disabled (serial console / flashing)"], ["lan", "LAN (USB network adapter)"], ["wan", "Uplink (WAN) from the USB host, e.g. a phone running SegAP"]),
    help: "Applied at boot. The RC32 on a SegAP phone runs as Uplink." },
  { path: "usb.offer_gateway", label: "Offer a default gateway", section: "usb", kind: "bool", when: [{ path: "usb.mode", values: ["lan"] }] },
  { path: "usb.wan_admin", label: "Allow admin from the USB host", section: "usb", kind: "bool", when: [{ path: "usb.mode", values: ["wan"] }],
    help: "On = the USB host itself (the phone) may open the web UI and API over USB." },
  ...lanFields("usb", "usb", [{ path: "usb.mode", values: ["lan"] }]),
  // uplinks
  ...uplinkFields("eth", "Ethernet"), ...uplinkFields("wifi", "Wi-Fi"), ...uplinkFields("halow", "HaLow"), ...uplinkFields("usb", "USB"),
  { path: "wan.inet_probe", label: "Internet probe", section: "uplinks", kind: "enum",
    options: opt(["auto", "Automatic"], ["on", "On"], ["off", "Off"]) },
  { path: "wan.probe.0", label: "Probe host 1", section: "uplinks", kind: "ip" },
  { path: "wan.probe.1", label: "Probe host 2", section: "uplinks", kind: "ip" },
  { path: "wan.probe_s", label: "Probe every (s)", section: "uplinks", kind: "int", min: 2, max: 10 },
  { path: "wan.fail_n", label: "Failed after (rounds)", section: "uplinks", kind: "int", min: 1, max: 10 },
  { path: "wan.ok_n", label: "Healthy after (rounds)", section: "uplinks", kind: "int", min: 1, max: 10 },
  { path: "wan.failback_s", label: "Fail back after (s healthy)", section: "uplinks", kind: "int", min: 0, max: 3600, help: "0 = stay on the backup until it fails." },
  { path: "wan.wifi_standby", label: "Wi-Fi backup", section: "uplinks", kind: "enum", boards: ["rc32"], options: opt(["hot", "Hot: stays connected"], ["cold", "Cold: connects only when needed"]) },
  { path: "sys.wan_watchdog_min", label: "Reboot if no uplink is up for (minutes)", section: "uplinks", kind: "int", min: 0, max: 1440, help: "0 = disabled." },
  // system
  { path: "sys.hostname", label: "Hostname", section: "system", kind: "text", maxLen: 31 },
  { path: "sys.admin_user", label: "Admin user", section: "system", kind: "text", maxLen: 31 },
  { path: "sys.admin_pass", label: "Admin password", section: "system", kind: "secret", maxLen: 63, placeholder: "unchanged" },
  { path: "sys.remote_admin", label: "Allow web admin from the uplink side", section: "system", kind: "bool",
    help: "Off = the admin page answers only on LAN addresses (and signed management from this server, 1.9). Meant for bench units only." },
  { path: "sys.remote_admin_from", label: "Remote admin only from", section: "system", kind: "cidrs", max: 8, since: "1.10.0",
    when: [{ path: "sys.remote_admin", values: [true] }],
    help: "Networks (a.b.c.d/n, or one address) the uplink-side admin page answers; empty = from everywhere. At most 8." },
  { path: "sys.share_clients", label: "Share the client list with other units", section: "system", kind: "bool",
    help: "The server finds the units behind the USB RC32 through these lists." },
  { path: "sys.dns_proxy", label: "DNS proxy on LANs", section: "system", kind: "bool" },
  { path: "sys.dns1", label: "Upstream DNS 1", section: "system", kind: "ip", help: "0.0.0.0 = from the uplink." },
  { path: "sys.dns2", label: "Upstream DNS 2", section: "system", kind: "ip" },
  { path: "sys.mdns", label: "mDNS (hostname.local)", section: "system", kind: "bool" },
  { path: "sys.ntp", label: "NTP server", section: "system", kind: "text", maxLen: 63 },
  { path: "sys.tz", label: "Timezone (POSIX TZ)", section: "system", kind: "text", maxLen: 63, help: "e.g. UTC0, CET-1CEST,M3.5.0,M10.5.0/3" },
  { path: "sys.auto_update", label: "Install firmware updates automatically", section: "system", kind: "bool" },
  { path: "sys.update_hour", label: "Update hour", section: "system", kind: "int", min: 0, max: 23, when: [{ path: "sys.auto_update", values: [true] }] },
  // LoRa
  { path: "lora.enabled", label: "LoRa radio", section: "lora", kind: "bool" },
  { path: "lora.mode", label: "LoRa job", section: "lora", kind: "enum", when: loraOn,
    options: opt(["ping", "Range test (LoRa ping)"], ["link", "Backup link between HaLowRouters"], ["meshcore", "MeshCore repeater"]) },
  { path: "lora.tx_dbm", label: "LoRa TX power (dBm)", section: "lora", kind: "int", min: -9, max: 22, when: loraOn },
  { path: "lora.freq_khz", label: "LoRa frequency (kHz)", section: "lora", kind: "int", min: 0, max: 1_000_000, when: loraOn, help: "0 = automatic from the HaLow region." },
  { path: "lora.sf", label: "Spreading factor", section: "lora", kind: "enum", numeric: true, when: loraOn,
    options: opt([7, "SF7"], [8, "SF8"], [9, "SF9"], [10, "SF10"], [11, "SF11"], [12, "SF12"]) },
  { path: "lora.bw_khz", label: "LoRa bandwidth", section: "lora", kind: "enum", numeric: true, when: loraOn, options: opt([125, "125 kHz"], [250, "250 kHz"], [500, "500 kHz"]) },
  { path: "lora.cr", label: "Coding rate", section: "lora", kind: "enum", numeric: true, when: loraOn, options: opt([5, "4/5"], [6, "4/6"], [7, "4/7"], [8, "4/8"]) },
  { path: "lora.sync_word", label: "Sync word", section: "lora", kind: "int", min: 0, max: 255, when: loraOn },
  { path: "lora.link.modem", label: "Link modem", section: "lora", kind: "enum", when: [...loraOn, { path: "lora.mode", values: ["link"] }],
    options: opt(["auto", "auto (FLRC)"], ["flrc", "FLRC"], ["lora", "LoRa"]) },
  { path: "lora.link.flrc_kbps", label: "FLRC bit rate (kbps)", section: "lora", kind: "enum", numeric: true, when: [...loraOn, { path: "lora.mode", values: ["link"] }],
    options: opt([260, "260"], [325, "325"], [520, "520"], [650, "650"], [1040, "1040"], [1300, "1300"], [2080, "2080"], [2600, "2600"]) },
  { path: "lora.link.key", label: "Link key", section: "lora", kind: "secret", maxLen: 32, when: [...loraOn, { path: "lora.mode", values: ["link"] }],
    placeholder: "(from the HaLow network)" },
  { path: "lora.link.beacon_s", label: "Beacon every (s)", section: "lora", kind: "int", min: 5, max: 600, when: [...loraOn, { path: "lora.mode", values: ["link"] }] },
  { path: "lora.link.remote_cmds", label: "Accept commands over the link", section: "lora", kind: "bool", when: [...loraOn, { path: "lora.mode", values: ["link"] }] },
  { path: "lora.meshcore.freq_khz", label: "MeshCore frequency (kHz)", section: "lora", kind: "int", min: 0, max: 1_000_000, when: [...loraOn, { path: "lora.mode", values: ["meshcore"] }] },
  { path: "lora.meshcore.name", label: "MeshCore node name", section: "lora", kind: "text", maxLen: 23, when: [...loraOn, { path: "lora.mode", values: ["meshcore"] }] },
  { path: "lora.meshcore.advert_h", label: "Advert every (h)", section: "lora", kind: "int", min: 0, max: 168, when: [...loraOn, { path: "lora.mode", values: ["meshcore"] }] },
  { path: "lora.meshcore.bridge", label: "Bridge MeshCore over the network", section: "lora", kind: "bool", when: [...loraOn, { path: "lora.mode", values: ["meshcore"] }] },
  { path: "lora.spi_mhz", label: "LoRa SPI clock (MHz)", section: "lora", kind: "int", min: 1, max: 16, advanced: true },
  ...(["nss", "rst", "busy", "irq", "sck", "mosi", "miso", "rxen"] as const).map((p): HlrField => ({ path: `lora.pins.${p}`, label: `LoRa ${p.toUpperCase()} pin`,
    section: "lora", kind: "int", min: -1, max: 48, advanced: true })),
  // GPS
  { path: "gps.enabled", label: "GPS receiver", section: "gps", kind: "bool" },
  { path: "gps.set_clock", label: "Set the clock from GPS", section: "gps", kind: "bool", when: gpsOn },
  { path: "gps.baud", label: "GPS bit rate", section: "gps", kind: "enum", numeric: true, when: gpsOn, advanced: true,
    options: opt([0, "find it"], [4800, "4800"], [9600, "9600"], [19200, "19200"], [38400, "38400"], [57600, "57600"], [115200, "115200"], [230400, "230400"], [460800, "460800"]) },
  { path: "gps.pins.rx", label: "GPS receive pin (RX)", section: "gps", kind: "int", min: -1, max: 48, advanced: true },
  { path: "gps.pins.tx", label: "GPS transmit pin (TX)", section: "gps", kind: "int", min: -1, max: 48, advanced: true },
  { path: "gps.pins.en", label: "GPS power switch pin", section: "gps", kind: "int", min: -1, max: 48, advanced: true },
  { path: "gps.en_high", label: "GPS power on when high", section: "gps", kind: "bool", advanced: true },
  // display
  { path: "display.enabled", label: "TFT display", section: "display", kind: "bool", boards: ["rc32"] },
  { path: "display.brightness", label: "Brightness (%)", section: "display", kind: "int", min: 1, max: 100, boards: ["rc32"], when: displayOn },
  { path: "display.refresh_s", label: "Redraw every (s)", section: "display", kind: "int", min: 2, max: 60, boards: ["rc32"], when: displayOn },
  { path: "display.page_s", label: "Next page every (s)", section: "display", kind: "int", min: 0, max: 60, boards: ["rc32"], when: displayOn },
  { path: "display.sleep_s", label: "Screen off after (s)", section: "display", kind: "int", min: 0, max: 3600, boards: ["rc32"], when: displayOn },
  { path: "display.flip", label: "Upside down", section: "display", kind: "bool", boards: ["rc32"], when: displayOn },
  { path: "display.spi_mhz", label: "Display SPI clock (MHz)", section: "display", kind: "int", min: 1, max: 40, boards: ["rc32"], advanced: true },
  ...(["sck", "mosi", "cs", "dc", "rst", "en", "bl"] as const).map((p): HlrField => ({ path: `display.pins.${p}`, label: `Display ${p.toUpperCase()} pin`, section: "display",
    kind: "int", min: -1, max: 48, boards: ["rc32"], advanced: true })),
  // battery
  { path: "battery.pin", label: "Battery sense pin", section: "battery", kind: "int", min: -1, max: 48, advanced: true, help: "-1 = no battery monitor." },
  { path: "battery.divider", label: "Divider", section: "battery", kind: "number", min: 1, max: 20, advanced: true, when: [{ path: "battery.pin", values: [-1], not: true }] },
  { path: "battery.ctrl_pin", label: "Divider switch pin", section: "battery", kind: "int", min: -1, max: 48, advanced: true },
  { path: "battery.ctrl_high", label: "Divider switch on when high", section: "battery", kind: "bool", advanced: true },
];

/** Compares dotted versions ("1.9.0" > "1.8.12"). */
function verCmp(a: string, b: string): number {
  const p = (v: string) => v.split("-")[0]!.split(".").map((x) => Number.parseInt(x, 10) || 0);
  const x = p(a);
  const y = p(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) < (y[i] ?? 0) ? -1 : 1;
  return 0;
}

export interface HlrSchema {
  /** The firmware the schema is for: "1.8" (1.8.x and older) or "1.9" (signed management, masked secrets, open flags). */
  version: "1.8" | "1.9";
  fields: HlrField[];
}

/** The fields of firmware [fw] (null: not known, the newest schema) on board [board] (null: every board). */
export function schemaFor(fw: string | null | undefined, board?: string | null): HlrSchema {
  const v19 = !fw || verCmp(fw, "1.9.0") >= 0;
  const b = (board ?? "").toLowerCase();
  const fields = HLR_FIELDS.filter((f) => (!f.since || (fw ? verCmp(fw, f.since) >= 0 : true)) && (!f.boards || !b || f.boards.includes(b as "rc32" | "xiao")));
  return { version: v19 ? "1.9" : "1.8", fields };
}

/** Whether field [f] applies to configuration [cfg] (its `when` conditions hold). */
export function fieldShown(f: HlrField, cfg: unknown): boolean {
  return (f.when ?? []).every((w) => {
    const v = getPath(cfg, w.path);
    const hit = w.values.some((x) => x === v);
    return w.not ? !hit : hit;
  });
}

/* ---------------------------------------------------------------- the regulatory channel table */

function step(a: number, b: number, s: number): number[] {
  const r: number[] = [];
  for (let i = a; i <= b; i += s) r.push(i);
  return r;
}
const odd = (a: number, b: number) => step(a, b, 2);

/** S1G channel numbers per bandwidth (MHz) and region: the firmware's regulatory database (hlr-config.js REGDB, mmregdb.c). */
export const HALOW_REGDB: Record<string, Record<number, number[]>> = {
  AU: { 1: [27, 29, 31, 33, 35, 37, 39, 41, 43, 45, 47, 49, 51], 2: [30, 34, 38, 42, 46, 50], 4: [32, 40, 48], 8: [44] },
  CA: { 1: odd(1, 51), 2: step(2, 50, 4), 4: step(8, 48, 8), 8: [12, 28, 44] },
  EU: { 1: [1, 3, 5, 7, 9], 2: [2, 6] },
  GB: { 1: [1, 3, 5, 7, 9, 33, 35], 2: [2, 6] },
  IN: { 1: [5, 7, 9] },
  JP: { 1: [9, 13, 15, 17, 19, 21], 2: [2, 4, 6, 8], 4: [36, 38] },
  KR: { 1: [1, 3, 5, 7, 9, 11, 18, 20, 22, 24], 2: [2, 6, 10, 19, 23], 4: [8] },
  NZ: { 1: [27, 29, 31, 33, 35, 37, 39, 41, 43, 45, 47, 49, 51], 2: [30, 34, 38, 42, 46, 50], 4: [32, 40, 48], 8: [44] },
  US: { 1: odd(1, 51), 2: step(2, 50, 4), 4: step(8, 48, 8), 8: [12, 28, 44] },
};
export const HALOW_REGIONS = Object.keys(HALOW_REGDB);

/** The channels of [region] with their bandwidth, or null when the region is not in the table. */
export function regionChannels(region: string): { ch: number; bw: number }[] | null {
  const t = HALOW_REGDB[region];
  if (!t) return null;
  return Object.entries(t).flatMap(([bw, chs]) => chs.map((ch) => ({ ch, bw: Number(bw) })));
}

/* ---------------------------------------------------------------- checks */

const IP_RE = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;
const MAC_RE = /^([0-9A-Fa-f]{2}:){5}[0-9A-Fa-f]{2}$/;

/** "a.b.c.d/n" (n 0-32) or "a.b.c.d": what HaLowRouter takes in `sys.remote_admin_from`. */
export function isCidr(v: unknown): boolean {
  if (typeof v !== "string") return false;
  const [ip, len, ...rest] = v.split("/");
  if (rest.length || !IP_RE.test(ip ?? "")) return false;
  return len === undefined || (/^\d{1,2}$/.test(len) && Number(len) <= 32);
}

/**
 * Problems the fields of [cfg] have, as "<path>: <what>" (advice: the unit's own validator decides). Fields that do
 * not apply (another mode, another board, newer firmware) are not checked. [masked]: the unit masks secrets (1.9),
 * so a blank secret keeps the stored one.
 */
export function validateUnitConfig(cfg: unknown, o: { fw?: string | null; board?: string | null; masked?: boolean } = {}): string[] {
  const out: string[] = [];
  const schema = schemaFor(o.fw ?? null, o.board ?? null);
  for (const f of schema.fields) {
    if (!fieldShown(f, cfg)) continue;
    const v = getPath(cfg, f.path);
    if (v === undefined) continue;
    const bad = (what: string) => out.push(`${f.path}: ${what}`);
    switch (f.kind) {
      case "int":
      case "number":
        if (typeof v !== "number" || !Number.isFinite(v) || (f.kind === "int" && !Number.isInteger(v))) bad(`${JSON.stringify(v)} is not ${f.kind === "int" ? "a whole number" : "a number"}`);
        else if ((f.min !== undefined && v < f.min) || (f.max !== undefined && v > f.max)) bad(`${v} is outside ${f.min ?? "…"}-${f.max ?? "…"}`);
        break;
      case "bool":
        if (typeof v !== "boolean") bad("must be true or false");
        break;
      case "enum":
        if (f.options && !f.options.some((x) => x.value === v || (f.numeric && Number(x.value) === v))) bad(`${JSON.stringify(v)} is not one of ${f.options.map((x) => x.value).join(", ")}`);
        break;
      case "ip":
        if (typeof v !== "string" || !IP_RE.test(v)) bad(`${JSON.stringify(v)} is not an IPv4 address`);
        break;
      case "mac":
        if (typeof v !== "string" || (v !== "" && !MAC_RE.test(v))) bad(`${JSON.stringify(v)} is not a MAC address (AA:BB:CC:DD:EE:FF) or empty`);
        break;
      case "cidrs":
        if (!Array.isArray(v)) bad("must be a list of networks (a.b.c.d/n)");
        else {
          if (f.max !== undefined && v.length > f.max) bad(`at most ${f.max} networks`);
          for (const c of v) if (!isCidr(c)) bad(`${JSON.stringify(c)} is not a network (a.b.c.d/n) or an address`);
        }
        break;
      case "text":
      case "secret":
        if (typeof v !== "string") bad("must be text");
        else if (f.maxLen !== undefined && [...new TextEncoder().encode(v)].length > f.maxLen) bad(`longer than ${f.maxLen} bytes`);
        break;
    }
  }
  // what the firmware checks across fields (config.cpp validate), as far as the editor can tell
  const s = (p: string) => getPath(cfg, p);
  const mode = s("halow.mode");
  const open19 = s("halow.open") === true;
  const hp = s("halow.pass");
  if (mode !== "off" && typeof hp === "string" && hp !== "" && hp.length < 8) out.push("halow.pass: at least 8 characters");
  if (mode !== "off" && hp === "" && !o.masked && !open19 && typeof mode === "string") out.push("halow.pass: empty makes the HaLow network open");
  const ap = s("wifi.ap_pass");
  const wm = s("wifi.mode");
  if ((wm === "ap" || wm === "apsta") && typeof ap === "string" && ap !== "" && (ap.length < 8 || ap.length > 63)) out.push("wifi.ap_pass: 8-63 characters");
  if (mode === "ap" || mode === "mesh_gw") {
    const region = s("halow.region");
    const ch = s("halow.channel");
    const bw = s("halow.bw");
    const list = typeof region === "string" ? regionChannels(region) : null;
    if (list && typeof ch === "number" && typeof bw === "number" && !list.some((c) => c.ch === ch && c.bw === bw)) {
      out.push(`halow.channel: channel ${ch} at ${bw} MHz is not in region ${String(region)}'s table`);
    }
  }
  const host = s("sys.hostname");
  if (typeof host === "string" && !/^[A-Za-z0-9]([A-Za-z0-9-]{0,29}[A-Za-z0-9])?$/.test(host)) out.push("sys.hostname: letters, digits and dashes, not starting or ending with a dash");
  if ((o.board ?? "").toLowerCase() === "xiao" && typeof s("halow.region") === "string" && !["US", "CA", "AU"].includes(s("halow.region") as string)) {
    out.push("halow.region: the XIAO supports US, CA and AU");
  }
  return out;
}
