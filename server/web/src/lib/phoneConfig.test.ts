import * as shared from "@segap/shared";
import { SECRET_MASK } from "@segap/shared";
import { describe, expect, it } from "vitest";
import { normalizeMac, normalizeSerial, parseIpv4, randomLocalMac, generatePassword, networkCidr } from "./ipv4";
import {
  allProblems,
  readPhoneConfig,
  saveProfile,
  suggestNewGroup,
  suggestUsbLink,
  syncDhcpRange,
  syncedProfiles,
  validateConfig,
  validateGroup,
  validateUsbLinks,
  withoutGroup,
  type PhoneConfig,
} from "./phoneConfig";

function sample(): PhoneConfig {
  return readPhoneConfig({
    ssid: "WH",
    channel: 6,
    bssid: "02:11:22:33:44:55",
    groups: [
      { id: "g1", name: "Home", password: "homepass1", gateway: "192.168.10.1", prefix: 24, dhcpStart: "192.168.10.100", dhcpEnd: "192.168.10.200", canReach: ["g2"] },
      { id: "g2", name: "Guest", password: "guestpass", gateway: "192.168.20.1", prefix: 24, dhcpStart: "192.168.20.100", dhcpEnd: "192.168.20.200" },
    ],
    staticLeases: [{ mac: "aa:bb:cc:dd:ee:ff", groupId: "g2", ip: "192.168.20.50", label: "printer" }],
    profiles: [
      { id: "p1", name: "Default", ssid: "WH", channel: 6, bssid: "02:11:22:33:44:55" },
      { id: "p2", name: "Field", ssid: "FIELD", channel: 11, bssid: "02:11:22:33:44:66" },
    ],
    activeProfile: "p1",
    futureKey: { kept: true },
  });
}

describe("ipv4 helpers", () => {
  it("parses like the app", () => {
    expect(parseIpv4("192.168.10.1")).toBe(0xc0a80a01);
    expect(parseIpv4("192.168.010.1")).toBeNull();
    expect(parseIpv4("256.1.1.1")).toBeNull();
    expect(networkCidr("192.168.10.77", 24)).toBe("192.168.10.0/24");
    expect(normalizeMac("AA-BB-CC-DD-EE-FF")).toBe("aa:bb:cc:dd:ee:ff");
    expect(normalizeMac("nope")).toBeNull();
    expect(normalizeSerial("0e:5e:a1:00:dd:60")).toBe("0E5EA100DD60");
  });

  it("makes random locally administered MACs and passwords", () => {
    const mac = randomLocalMac();
    expect(normalizeMac(mac)).toBe(mac);
    expect(parseInt(mac.slice(0, 2), 16) & 0x03).toBe(0x02);
    const pw = generatePassword();
    expect(pw).toHaveLength(12);
    expect(pw).toMatch(/^[a-km-zA-HJ-NP-Z2-9]+$/);
  });
});

describe("phone config", () => {
  it("fills the app's defaults and keeps unknown keys", () => {
    const c = sample();
    expect(c.groups[0]!.leaseHours).toBe(12);
    expect(c.groups[1]!.enabled).toBe(true);
    expect(c.iface).toBe("swlan0");
    expect(c["futureKey"]).toEqual({ kept: true });
    expect(c.engineMode).toBeUndefined();
  });

  it("accepts a valid config", () => {
    expect(validateConfig(sample())).toEqual([]);
    expect(validateUsbLinks(sample())).toEqual([]);
  });

  it("reports the app's problems", () => {
    const c = sample();
    c.groups[1]!.password = "homepass1";
    c.groups[1]!.gateway = "192.168.10.5";
    c.staticLeases.push({ mac: "bad", groupId: "g1", ip: "1.2.3.4", label: "" });
    const problems = validateConfig(c);
    expect(problems).toContain("Home & Guest use the same password - each network needs its own");
    expect(problems).toContain("Home and Guest have overlapping subnets");
    expect(problems).toContain("Fixed IP: 'bad' is not a MAC address");
  });

  it("knows the radio interfaces, a USB Wi-Fi adapter included", () => {
    const check = (iface: string, wifiMode: "KEEP" | "OFF" = "KEEP") => validateConfig({ ...sample(), iface, wifiMode });
    for (const iface of ["swlan0", "usb", "usb:0e:5e:a1:00:7c:31"]) {
      expect(check(iface)).toEqual([]);
      expect(check(iface, "OFF")).toEqual([]);
    }
    expect(check("wlan0", "OFF")).toEqual([]);
    expect(check("wlan0")).toEqual(["Using wlan0 requires turning the phone's Wi-Fi off"]);
    for (const iface of ["", "wlan1", "usb:", "usb0", "usb:0E:5E:A1:00:7C:31", "usb:0e:5e:a1:00:7c", "xusb"]) {
      expect(check(iface)).toEqual([`Unknown radio interface ${iface}`]);
    }
    // read and saved as it is
    expect(readPhoneConfig({ ...sample(), iface: "usb:0e:5e:a1:00:7c:31" }).iface).toBe("usb:0e:5e:a1:00:7c:31");
  });

  it("does not check masked secrets", () => {
    const c = sample();
    c.groups[0]!.password = SECRET_MASK;
    c.groups[1]!.password = SECRET_MASK;
    expect(validateConfig(c)).toEqual([]);
  });

  it("validates a network's addressing and exit node", () => {
    const g = { ...sample().groups[0]!, dhcpStart: "192.168.10.1", dhcpEnd: "192.168.10.50" };
    expect(validateGroup(g)).toContain("Gateway must be outside the DHCP range");
    const exit = { ...sample().groups[0]!, exitNodeIp: "100.101.1.2", dns1: "192.168.1.1" };
    expect(validateGroup(exit)).toContain("With an exit node, use public DNS servers (like 1.1.1.1): 192.168.1.1 wouldn't go through it");
  });

  it("suggests a free subnet and keeps the DHCP range inside it", () => {
    const g = suggestNewGroup(sample(), "IoT");
    expect(g.id).toBe("g3");
    expect(g.gateway).toBe("192.168.30.1");
    expect(syncDhcpRange("10.0.5.1", 24, "192.168.30.100", "192.168.30.200")).toEqual({ dhcpStart: "10.0.5.100", dhcpEnd: "10.0.5.200" });
    expect(syncDhcpRange("10.0.5.150", 24, "10.0.5.100", "10.0.5.200")).toEqual({ dhcpStart: "10.0.5.151", dhcpEnd: "10.0.5.200" });
  });

  it("takes a new network's subnet from the device's address plan block, else today's default", () => {
    const planned = readPhoneConfig({ ...sample(), addressing: { managed: true, block: "10.192.16.0/21", prefix: 24 },
      groups: [{ id: "g1", name: "Crew", password: "crewpass1", gateway: "10.192.16.1", prefix: 24, dhcpStart: "10.192.16.100", dhcpEnd: "10.192.16.200" }] });
    const g = suggestNewGroup(planned, "IoT");
    expect([g.gateway, g.prefix, g.dhcpStart, g.dhcpEnd]).toEqual(["10.192.17.1", 24, "10.192.17.100", "10.192.17.200"]);
    // a full block: the app's own subnets again
    const full = readPhoneConfig({ ...planned, groups: Array.from({ length: 8 }, (_, i) => ({ id: `g${i + 1}`, name: `N${i}`, password: "password1", gateway: `10.192.${16 + i}.1`, prefix: 24 })) });
    expect(suggestNewGroup(full, "IoT").gateway).toMatch(/^192\.168\./);
  });

  it("removes a network with its fixed IPs and access", () => {
    const c = withoutGroup(sample(), "g2");
    expect(c.groups.map((g) => g.id)).toEqual(["g1"]);
    expect(c.groups[0]!.canReach).toEqual([]);
    expect(c.staticLeases).toEqual([]);
  });

  it("saves the profile in use into the hotspot settings", () => {
    const c = sample();
    const p1 = { ...c.profiles[0]!, ssid: "NEW", channel: 1 };
    const saved = saveProfile(c, p1);
    expect(saved.ssid).toBe("NEW");
    expect(saved.channel).toBe(1);
    expect(saved.profiles[0]!.ssid).toBe("NEW");

    const p2 = { ...c.profiles[1]!, ssid: "OTHER" };
    const saved2 = saveProfile(c, p2);
    expect(saved2.ssid).toBe("WH");
    expect(saved2.profiles[1]!.ssid).toBe("OTHER");
  });

  it("gives an old config without profiles a Default profile", () => {
    const c = readPhoneConfig({ ssid: "OLD", channel: 3, bssid: "02:00:00:00:00:01", groups: [] });
    const s = syncedProfiles(c);
    expect(s.profiles).toHaveLength(1);
    expect(s.profiles[0]).toMatchObject({ id: "p1", name: "Default", ssid: "OLD", channel: 3 });
    expect(s.activeProfile).toBe("p1");
  });

  it("checks USB links", () => {
    const c = sample();
    const link = suggestUsbLink(c, "0e:5e:a1:00:dd:60", "RC32 DD60", "PHONE_ROUTER");
    expect(link.serial).toBe("0E5EA100DD60");
    expect(link.gateway).toBe("10.48.96.1");          // from the serial number, as the ESP32 firmware does it
    expect(suggestUsbLink({ ...c, usbLinks: [link] }, "0E5EA1000060", "Two", "PHONE_ROUTER").peerIp).toBe("10.48.97.2");
    expect([suggestUsbLink(c, "0E5EA1000001", "a").gateway, suggestUsbLink(c, "0E5EA10000FE", "b").gateway, suggestUsbLink(c, "", "c").gateway]).toEqual(["10.48.1.1", "10.48.254.1", "10.48.254.1"]);
    c.usbLinks = [link];
    expect(validateUsbLinks(c)).toEqual([]);
    c.usbLinks = [{ ...link, remoteSubnets: ["192.168.10.0/24", "192.168.150.5/24"] }];
    const problems = validateUsbLinks(c);
    expect(problems).toContain("RC32 DD60: network behind the RC32 192.168.10.0/24 overlaps Home");
    expect(problems).toContain("RC32 DD60: network behind the RC32 192.168.150.5/24: use its network address (192.168.150.0/24)");
  });

  it("reads and checks uplinkLan, here and on the server alike", () => {
    const raw = { ...sample(), staticLeases: [], groups: [{ ...sample().groups[0]!, canReach: [], uplinkLan: true }, sample().groups[1]!] };
    for (const m of [{ readPhoneConfig, allProblems }, shared]) {
      const c = m.readPhoneConfig(raw);
      expect(c.groups[0]!.uplinkLan).toBe(true);
      // absent stays absent: what it means depends on the device
      expect("uplinkLan" in c.groups[1]!).toBe(false);
      expect(m.allProblems(c, "openwrt")).toEqual([]);
      const bad = m.readPhoneConfig({ ...raw, groups: [{ ...raw.groups[0]!, uplinkLan: "yes" }] });
      expect(m.allProblems(bad, "openwrt")).toEqual(["uplinkLan must be true or false"]);
    }
    expect("uplinkLan" in suggestNewGroup(sample(), "IoT")).toBe(false);
  });
});
