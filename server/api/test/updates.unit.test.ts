/* Firmware for ESP32 devices, pure parts: what a file is for, which one a device is offered, the clock, and the rules of 0.4's settings. */
import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  esp32Problems, esp32Schema, ESP32_FACTS_UNKNOWN, inspectSegapFile, inspectSegapImage, readEsp32, segapUpdateSettingsSchema, segapVersionCmp, telSchema, thingSetSchema,
  updatesStateSchema, type SegapImage, type UpdatesLook,
} from "@segap/shared";
import { defaultP4Config } from "../../tools/agent-sim/src/esp32.js";
import { chooseFiles, utcOffsetMin } from "../src/services/updates.js";
import { radioFile, segapImage } from "./fixtures/segap.js";

type J = Record<string, any>;

describe("a file for the devices", () => {
  it("says what it is for", () => {
    expect(inspectSegapFile(segapImage())).toEqual({ kind: "device", version: "0.4.0-1", project: "segap", board: "firebeetle2-p4-rev1", problems: [] });
    expect(inspectSegapFile(radioFile({ chip: 23, build: 7 }))).toMatchObject({ kind: "radio", chip: "esp32c5", build: 7, version: "2.13.1", problems: [] });
    // an image from before the text inside: its release's name
    expect(inspectSegapFile(segapImage({ board: null }), "segap_0.4.0-1_osptek-p4c5-rev1.bin")).toMatchObject({ board: "osptek-p4c5-rev1", problems: [] });
  });

  it("is refused when it doesn't say it, contradicts itself, or is damaged", () => {
    const why = (b: Buffer, name?: string) => inspectSegapFile(b, name).problems.join("; ");
    expect(why(segapImage({ board: null }))).toMatch(/nothing says which board/);
    expect(why(segapImage(), "segap_0.4.0-1_osptek-p4c5-rev1.bin")).toMatch(/is for firebeetle2-p4-rev1, and its file's name says osptek-p4c5-rev1/);
    expect(why(segapImage({ minRev: 300 }))).toMatch(/chip revision/);
    expect(why(segapImage({ board: "firebeetle2-p4-rev3", minRev: 100 }))).toMatch(/chip revision/);
    expect(why(randomBytes(70_000).fill(0, 0, 1))).toMatch(/not a firmware image/);
    expect(why(radioFile({ chip: 5 }))).toMatch(/radio chip/);
    expect(why(radioFile({ build: 0xffffffff }))).toMatch(/build number/);
    expect(why(radioFile().subarray(0, 60_000))).toMatch(/damaged/);
    for (const n of [0, 8, 12, 71, 4095, 4097]) expect(why(radioFile().subarray(0, n))).not.toBe("");
    const other = radioFile();
    other.writeUInt32LE(23, 12);
    expect(why(other)).toMatch(/another chip/);
    // the card for one device's firmware says where a radio's file goes
    expect(inspectSegapImage(radioFile(), { arch: "esp32p4", model: null }).problems[0]).toMatch(/firmware for the radio/);
  });
});

describe("what a device is offered", () => {
  const look = (over: Partial<UpdatesLook> = {}): UpdatesLook => ({ board: "a-rev1", project: "segap", version: "0.4.0-1", test: false, radio: { chip: "esp32c6", build: 0, wanted: 1 }, ...over });
  const file = (version: string, over: Partial<SegapImage> = {}): SegapImage => ({ id: version, kind: "device", filename: "x", version, board: "a-rev1", project: "segap", chip: null, build: null, test: false, size: 1,
    sha256: "", notes: null, source: "upload", sourceUrl: null, createdAt: "2027-01-01", user: null, ...over });
  const radio = (build: number, chip: "esp32c5" | "esp32c6") => file("2.13.1", { kind: "radio", board: null, project: null, build, chip });
  const rows = [file("0.4.2-1", { test: true }), file("0.4.10-1", { board: "a-rev3" }), file("0.4.1-1"), file("0.5.0-1", { project: "rtl433" }), file("0.9.0-1", { board: "b-rev1" }), radio(1, "esp32c6"), radio(3, "esp32c6"), radio(9, "esp32c5")];
  const pick = (l: UpdatesLook, offer: "newest" | "release" | "fixed" = "newest", version: string | null = null) => {
    const r = chooseFiles(rows, l, { offer, version });
    return [r.device?.version ?? r.reason, r.radio?.build ?? null];
  };

  it("fits its board, revision, project and radio", () => {
    expect(pick(look())).toEqual(["0.4.1-1", 3]);
    expect(pick(look({ board: "a-rev3" }))).toEqual(["0.4.10-1", 3]);
    expect(pick(look({ project: "rtl433", radio: { chip: "esp32c5", build: 0, wanted: 1 } }))).toEqual(["0.5.0-1", 9]);
    expect(pick(look({ board: "c-rev1", radio: null }))).toEqual(["This server has no firmware of SegAP for c-rev1", null]);
  });

  it("is a test version only where that is wanted, or nothing newer is left", () => {
    expect(pick(look({ test: true }))[0]).toBe("0.4.2-1");
    expect(pick(look({ version: "0.4.1-1" }))[0]).toBe("0.4.2-1");
    expect(pick(look({ test: true }), "release")[0]).toBe("0.4.1-1");
    expect(pick(look(), "fixed", "0.4.2-1")[0]).toBe("0.4.2-1");
    expect(pick(look(), "fixed", "0.3.0-1")[0]).toBe("This server offers SegAP 0.3.0-1, and doesn't have it for a-rev1");
  });

  it("compares versions as numbers, and knows the time zone's offset", () => {
    expect(segapVersionCmp("0.4.10-1", "0.4.9-7")).toBeGreaterThan(0);
    expect(segapVersionCmp("0.4.0-1", "0.4.0-1")).toBe(0);
    const winter = new Date("2027-01-02T23:30:00Z");
    expect([utcOffsetMin("UTC", winter), utcOffsetMin("Asia/Jerusalem", winter), utcOffsetMin("America/New_York", winter), utcOffsetMin("Asia/Kolkata", winter)]).toEqual([0, 120, -300, 330]);
    expect(utcOffsetMin("Asia/Jerusalem", new Date("2027-07-03T23:30:00Z"))).toBe(180);
    expect(utcOffsetMin("America/New_York", new Date("2027-07-04T01:00:00Z"))).toBe(-240);
  });

  it("has settings that make sense", () => {
    const s = { offer: "newest", version: null, timezone: "UTC", defaults: null };
    expect(segapUpdateSettingsSchema.safeParse(s).success).toBe(true);
    for (const bad of [{ offer: "fixed" }, { timezone: "Mars/Base" }, { version: "latest" }, { defaults: { auto: "server", hour: 24, test: false } }]) expect(segapUpdateSettingsSchema.safeParse({ ...s, ...bad }).success).toBe(false);
  });
});

describe("0.4's settings and reports", () => {
  const says = (esp: J, over: J = {}, bands: ("2g" | "5g")[] = ["2g"]) => {
    const c = defaultP4Config() as J;
    Object.assign(c, over);
    Object.assign(c["esp32"], esp);
    return esp32Problems(c, { ...ESP32_FACTS_UNKNOWN, bands });
  };

  it("are off while absent", () => {
    expect(readEsp32({}).espnow).toMatchObject({ mode: "off", accept: "listed", channel: 0, format: "segap", everyS: 60, fields: [] });
    expect(readEsp32({}).update).toEqual({ auto: "off", hour: 4, test: false });
    expect(says({})).toEqual([]);
    expect(says({ espnow: { mode: "client", to: "0E:5E:A1:00:00:51", fields: ["online", "project.rain_mm"], channel: 11 }, update: { auto: "server", hour: 0, test: true } })).toEqual([]);
  });

  it("are refused in the device's words", () => {
    const cases: [J, string][] = [
      [{ espnow: { mode: "on" } }, "ESP-NOW: mode must be off, gateway or client"],
      [{ espnow: { accept: "some" } }, "ESP-NOW: accept must be listed or all"],
      [{ espnow: { channel: 14 } }, "ESP-NOW: channel must be 1-13, or 0 for automatic"],
      [{ espnow: { channel: 13 } }, "Channel 13 needs a country that allows it (esp32.country)"],
      [{ espnow: { to: "here" } }, "ESP-NOW: 'here' is not a MAC address"],
      [{ espnow: { format: "raw" } }, "ESP-NOW: format must be segap or json"],
      [{ espnow: { everyS: 4 } }, "ESP-NOW: the time between two messages must be 5-3600 seconds"],
      [{ espnow: { fields: ["secret"] } }, "ESP-NOW: 'secret' is not a value this device can send"],
      [{ espnow: { fields: Array(17).fill("online") } }, "ESP-NOW: at most 16 values"],
      [{ update: { auto: "always" } }, "Updates: auto must be off, github or server"],
      [{ update: { hour: 24 } }, "Updates: hour must be 0-23"],
    ];
    for (const [esp, text] of cases) expect(says(esp)).toEqual([text]);
    expect(esp32Schema.safeParse({ espnow: { mode: "gateway", later: 1 }, update: { auto: "github" } }).success).toBe(true);
  });

  it("ESP-NOW wants 2.4 GHz where the own radio carries a network", () => {
    const need = "ESP-NOW needs 2.4 GHz: choose 2.4 GHz for the hotspot, or switch ESP-NOW off";
    const five = { bands: ["5g"], channel5: 36, width5: 20 };
    expect(says({ espnow: { mode: "gateway" } }, five, ["2g", "5g"])).toEqual([need]);
    expect(says({ espnow: { mode: "off" } }, five, ["2g", "5g"])).toEqual([]);
    const c = defaultP4Config() as J;
    c["groups"][0].on = ["wifi:u2"];
    expect(says({ espnow: { mode: "gateway" } }, { ...five, groups: c["groups"] }, ["2g", "5g"])).toEqual([]);
  });

  it("a report with nonsense in the new parts keeps the rest", () => {
    const tel = (router: J) => telSchema.parse({ t: "tel", time: 1, seq: 1, phone: {}, router }).router!;
    expect(tel({ uptimeS: 5, things: { devices: "many" }, update: { board: 7 } })).toMatchObject({ uptimeS: 5 });
    expect(tel({ uptimeS: 5, things: { devices: "many" } }).things).toBeUndefined();
    const ok = tel({ update: { board: "osptek-p4c5-rev1", radio: { chip: "esp32c5", build: 1, wanted: 1, needed: false, problem: null }, auto: "off", last: null },
      things: { services: [{ via: "espnow", state: "running" }], devices: [{ id: "n:0e5ea1000051", via: "espnow", listed: true, values: [{ name: "temp", value: 21.5, unit: "°C", ageS: 3 }] }] } });
    expect(ok.things!.devices[0]!.values![0]).toEqual({ name: "temp", value: 21.5, unit: "°C", ageS: 3 });
    expect(ok.update).toMatchObject({ board: "osptek-p4c5-rev1", radio: { build: 1 } });
  });

  it("no link of a device leads elsewhere than to GitHub", () => {
    const state = (url: string) => updatesStateSchema.parse({ running: { version: "0.4.0-1" }, now: { state: "NONE" }, auto: { mode: "off", hour: 4, test: false },
      github: { versions: [{ version: "0.4.1-1", url }] }, server: {} }).github.versions[0]!.url;
    expect(state("https://github.com/x/y/releases/tag/z")).toBe("https://github.com/x/y/releases/tag/z");
    for (const bad of ["javascript:alert(1)", "http://github.com/x", "https://github.com.evil.example/"]) expect(state(bad)).toBeNull();
    expect(thingSetSchema.safeParse({ id: "n:0e5ea1000051", key: "00" }).success).toBe(false);
  });
});
