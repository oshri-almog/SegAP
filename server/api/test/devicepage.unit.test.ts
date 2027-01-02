/* The link to a device's own web page (services/devices.ts). */
import { describe, expect, it } from "vitest";
import { devicePageUrl } from "../src/services/devices.js";

const url = (platform: string, caps: string[], tailnet_ip: string | null) => devicePageUrl({ platform: platform as "openwrt", caps, tailnet_ip });

describe("devicePageUrl", () => {
  it("knows which page each kind of router has", () => {
    expect(url("openwrt", ["openwrt", "esp32"], "100.64.0.15")).toBe("http://100.64.0.15/");
    expect(url("openwrt", ["openwrt", "linux"], "100.64.0.16")).toBe("https://100.64.0.16:8443/");
    expect(url("openwrt", ["openwrt"], "100.127.255.254")).toBe("http://100.127.255.254/");
  });
  it("makes no link for phones, without an address, or from anything a device could invent", () => {
    expect(url("android", [], "100.64.0.15")).toBeNull();
    for (const ip of [null, "", "192.168.1.1", "100.128.0.1", "8.8.8.8", "example.com", "100.64.0.1/evil", "100.64.0.1@evil.example", "javascript:alert(1)"]) expect(url("openwrt", ["esp32"], ip)).toBeNull();
  });
});
