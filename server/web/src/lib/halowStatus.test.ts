import { describe, expect, it } from "vitest";
import { boardSummary, halowStateText, parseBoardClients, parseBoardStatus } from "./halowStatus";
import { parseDeviceTelemetry } from "./telemetry";

const rawStatus = {
  sys: {
    hostname: "rc32-dd60",
    fw: "1.7.2",
    board: "rc32",
    halow_backend: "heltec",
    uptime: 93784,
    time: 1765300000,
    heap_free: 81234,
    heap_min: 40000,
    psram_free: 2000000,
    temp_c: 41.5,
    reset_reason: "poweron",
    caps: { halow_modes: ["ap", "sta"] },
  },
  wan: { iface: "usb", up: true, ip: "10.48.2.2", mask: "255.255.255.0", gw: "10.48.2.1", dns1: "1.1.1.1", dns2: "0.0.0.0", proto: "static" },
  halow: { mode: "sta", started: true, connected: true, ssid: "WH", channel: 44, bw: 2, freq_khz: 916500, rssi: -61, noise: -95, bssid: "aa:bb:cc:00:11:22", clients: [] },
  wifi: { mode: "ap", ap_ssid: "RC32", ap_ip: "192.168.4.1", ap_channel: 6, clients: [{ mac: "x" }, { mac: "y" }] },
  battery: { enabled: true, state: "ok", percent: 76, voltage: 3.95, pin: 7, divider: 4.9 },
  gps: { enabled: true, state: "running", fix: true, fix_type: "3d", lat: 32.1, lon: 34.8, sats_used: 7, sats_view: 11 },
  lans: [{ iface: "wifi", ip: "192.168.4.1", mask: "255.255.255.0", up: true, dhcp: true, nat: false }],
};

describe("HaLowRouter status parsing", () => {
  it("reads the fields the UI shows", () => {
    const s = parseBoardStatus(rawStatus)!;
    expect(s.fw).toBe("1.7.2");
    expect(s.hostname).toBe("rc32-dd60");
    expect(s.tempC).toBe(41.5);
    expect(s.halow?.mode).toBe("sta");
    expect(s.halow?.ssid).toBe("WH");
    expect(s.halow?.channel).toBe(44);
    expect(s.halow?.rssi).toBe(-61);
    expect(s.halow?.stations).toBe(0);
    expect(s.wifi?.clients).toBe(2);
    expect(s.wan?.dns).toEqual(["1.1.1.1"]);
    expect(s.battery).toEqual({ enabled: true, state: "ok", pct: 76, voltage: 3.95 });
    expect(s.gps?.fix).toBe(true);
    expect(s.gps?.lat).toBe(32.1);
    expect(s.lans).toHaveLength(1);
    expect(halowStateText(s.halow)).toBe("connected");
    expect(boardSummary(s)).toBe('fw 1.7.2 · RC32 · HaLow sta "WH" ch 44 · -61 dBm · battery 76 % · GPS 3D fix');
  });

  it("copes with older firmware and garbage", () => {
    expect(parseBoardStatus(null)).toBeNull();
    expect(parseBoardStatus("oops")).toBeNull();
    const s = parseBoardStatus({ sys: { fw: "1.2.0" }, halow: { mode: "ap", connected: false } })!;
    expect(s.fw).toBe("1.2.0");
    expect(s.battery).toBeNull();
    expect(s.gps).toBeNull();
    expect(halowStateText(s.halow)).toBe("not running");
    expect(boardSummary(s)).toBe("fw 1.2.0 · HaLow ap");
    expect(boardSummary(null)).toBe("no status yet");
  });

  it("reads /api/clients with link fields", () => {
    const c = parseBoardClients({
      self: "base",
      units: [
        { name: "base", ip: "192.168.150.1", mac: "aa", parent: "", fw: "1.7.2", self: true, age_s: 0 },
        { name: "remote1", ip: "192.168.150.20", mac: "bb", parent: "base", fw: "1.7.2", age_s: 3, up_rssi: -61, up_rtt_ms: 12, up_loss: 0 },
      ],
      devices: [{ mac: "cc", ip: "192.168.150.101", iface: "halow", host: "laptop", rssi: -58, unit: "base", rtt_ms: 4, loss: 0 }, { ip: "no mac" }],
    })!;
    expect(c.units[1]).toMatchObject({ name: "remote1", upRssi: -61, upRttMs: 12, upLoss: 0, parent: "base" });
    expect(c.devices).toHaveLength(1);
    expect(c.devices[0]).toMatchObject({ host: "laptop", rssi: -58, rttMs: 4 });
  });

  it("parses normalized device telemetry", () => {
    const t = parseDeviceTelemetry({
      phone: {
        profileName: "Field",
        groupNames: { g1: "Home" },
        engine: { state: "RUNNING", backend: "ROOT", profileId: "p1", ssid: "WH", channel: 1 },
        clients: [{ mac: "AA:BB:CC:DD:EE:FF", groupId: "g1", rssi: -52, downloadRate: 2000, connectedSince: 1765299000000 }],
        battery: { pct: 87, charging: true, tempC: 31.2 },
        location: { lat: 32.1, lon: 34.8, accM: 12, time: 1765300055000 },
      },
      rc32: [{ linkId: "u1", serial: "0E5EA100DD60", up: true, nodeId: "n1", statusAt: "2026-12-21T10:00:00.000Z", status: rawStatus, clients: null }],
    });
    expect(t.engine?.state).toBe("RUNNING");
    expect(t.profileName).toBe("Field");
    expect(t.clients[0]?.groupName).toBe("Home");
    expect(t.clients[0]?.connectedSince).toBe(1765299000000);
    expect(t.location?.accM).toBe(12);
    expect(t.rc32[0]?.status?.halow?.ssid).toBe("WH");
    expect(t.rc32[0]?.statusAt).toBe(Date.parse("2026-12-21T10:00:00.000Z"));
    expect(t.rc32[0]?.phoneIp).toBeNull();
    expect(parseDeviceTelemetry(null)).toMatchObject({ engine: null, clients: [], rc32: [] });
  });
});
