/*
 * ESP32 devices with the MQTT client and the rtl433 receivers, pure parts (shared esp32Config.ts): `esp32.mqtt` and
 * `esp32.rtl433.mqtt` parse, have their defaults and the device's refusals; the MQTT
 * password is a secret the device keeps to itself, like the Wi-Fi passwords (masked, kept when the mask comes back, encrypted
 * when it is typed, the mask of the device's copy stays as it is). And what the device page's board summary says of the caps.
 */
import { describe, expect, it } from "vitest";
import {
  CAP_ESP32, CAP_MQTT, CAP_RTL433, ESP32_TEXTS, SECRET_MASK, allProblems, esp32BoardOf, esp32FactsOf, esp32MqttProblems, esp32Problems,
  esp32Schema, esp32Warnings, maskEsp32Secrets, readEsp32, readPhoneConfig, unmaskEsp32Secrets,
} from "@segap/shared";
import { defaultP4Config } from "../../tools/agent-sim/src/esp32.js";
import { clearSecretsSql, decryptSecrets, encryptSecrets, maskSecrets, SEGAP_SECRET_PATHS, unmaskSecrets, type KeyRing } from "../src/crypto.js";
import { randomBytes } from "node:crypto";

type J = Record<string, any>;
const T = ESP32_TEXTS;
const ring: KeyRing = { current: { id: "k1", key: randomBytes(32) }, old: [] };
const withEsp = (esp32: J): J => ({ esp32 });

describe("esp32.mqtt, esp32.rtl433.mqtt", () => {
  it("parse, and unknown keys stay", () => {
    const e = {
      mqtt: { enabled: true, host: "broker.lan", port: 8883, tls: true, username: "u", password: "p", clientId: "", topic: "segap/house", discovery: true,
        discoveryPrefix: "homeassistant", location: false, commands: true, later: 1 },
      rtl433: { mqtt: { events: true, undecoded: true, discovery: false, minSeen: 3, maxDevices: 20 } },
    };
    expect(esp32Schema.parse(e)).toEqual(e);
    expect(esp32Schema.parse({ mqtt: null, rtl433: null })).toEqual({ mqtt: null, rtl433: null });
    for (const bad of [{ mqtt: { port: 70_000 } }, { mqtt: { host: "x".repeat(65) }, }, { mqtt: { discoveryPrefix: "p".repeat(33) } },
      { rtl433: { mqtt: { minSeen: 0 } } }, { rtl433: { mqtt: { maxDevices: 201 } } },
      { mqtt: { commands: "yes" } }]) {
      expect(esp32Schema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });

  it("have the device's defaults", () => {
    const e = readEsp32({});
    expect(e.mqtt).toEqual({ enabled: false, host: "", port: 0, tls: false, username: "", password: "", clientId: "", topic: "segap", discovery: true,
      discoveryPrefix: "homeassistant", location: false, commands: false });
    expect(e.rtl433.mqtt).toEqual({ events: true, undecoded: false, discovery: true, minSeen: 2, maxDevices: 50 });
    // null and wrong types count as absent
    const f = readEsp32(withEsp({ mqtt: null, rtl433: { mqtt: { minSeen: "3" } } }));
    expect([f.mqtt.topic, f.rtl433.mqtt.minSeen]).toEqual(["segap", 2]);
  });

  it("are refused in the device's words", () => {
    expect(esp32MqttProblems({})).toEqual([]);
    expect(esp32MqttProblems(withEsp({ mqtt: { enabled: true, host: "" } }))).toEqual([T.mqttHost()]);
    // switched off, no broker is needed
    expect(esp32MqttProblems(withEsp({ mqtt: { enabled: false } }))).toEqual([]);
    expect(esp32MqttProblems(withEsp({ mqtt: { enabled: true, host: "h", port: 65_536, username: "ü".repeat(65), topic: "/segap", discoveryPrefix: "ha/#" } }))).toEqual([
      T.mqttPort(), T.mqttLong("the user name", 64), T.mqttTopic(), T.mqttPrefix(),
    ]);
    // characters count, not bytes; the broker's name in bytes
    expect(esp32MqttProblems(withEsp({ mqtt: { username: "ü".repeat(64), clientId: "c".repeat(65) } }))).toEqual([T.mqttLong("the client id", 64)]);
    expect(esp32MqttProblems(withEsp({ mqtt: { host: "h".repeat(65) } }))).toEqual([T.mqttLong("the broker's name", 64)]);
    for (const host of ["broker.lan", "192.168.1.20", "ha-1", "mqtt_box", "a"]) expect(esp32MqttProblems(withEsp({ mqtt: { host } })), host).toEqual([]);
    for (const host of [".lan", "-lan", "lan.", "a..b", "a b", "[fd00::1]"]) expect(esp32MqttProblems(withEsp({ mqtt: { host } })), host).toEqual([T.mqttHostBad(host)]);
    expect(T.mqttHostBad("x".repeat(60))).toBe(`MQTT: '${"x".repeat(48)}' is not a name or an address`);
    for (const topic of ["segap", "segap/house-1", "a_b/c", "a//b", "a"]) expect(esp32MqttProblems(withEsp({ mqtt: { topic } })), topic).toEqual([]);
    for (const topic of ["", "segap/", "/segap", "a+b", "a b", "#", "t".repeat(65)]) expect(esp32MqttProblems(withEsp({ mqtt: { topic } })), topic).toEqual([T.mqttTopic()]);
    expect(esp32MqttProblems(withEsp({ mqtt: { discoveryPrefix: "p".repeat(33) } }))).toEqual([T.mqttPrefix()]);
    // the password the device keeps is never too long
    expect(esp32MqttProblems(withEsp({ mqtt: { password: SECRET_MASK } }))).toEqual([]);
    expect(esp32MqttProblems(withEsp({ mqtt: { password: "x".repeat(65) } }))).toEqual([T.mqttLong("the password", 64)]);
    expect(esp32MqttProblems(withEsp({ rtl433: { mqtt: { minSeen: 11, maxDevices: 0 } } }))).toEqual([T.rtl433MinSeen(), T.rtl433MaxDevices()]);
    // word for word as the device's config_rules.c
    expect([T.mqttTopic(), T.rtl433MinSeen(), T.mqttLong("the client id", 64)]).toEqual([
      "MQTT: the topic must be 1-64 letters, digits, - _ or /, and can't begin or end with /", "MQTT: minSeen must be 1-10",
      "MQTT: the client id is longer than 64 characters",
    ]);
  });

  it("warn when the position would go out unshared", () => {
    const c = (share: boolean) => ({ groups: [], esp32: { mqtt: { enabled: true, location: true }, gps: { share } } });
    expect(esp32Warnings(c(false))).toEqual([T.mqttNoShare()]);
    expect(esp32Warnings(c(true))).toEqual([]);
  });

  it("are part of what the page checks before it sends a configuration", () => {
    const c = { ...defaultP4Config(), esp32: { ...defaultP4Config()["esp32"], mqtt: { enabled: true } } };
    const facts = esp32FactsOf(esp32BoardOf([CAP_ESP32, "net.carriers"]));
    expect(esp32Problems(c, facts)).toEqual([T.mqttHost()]);
    expect(allProblems(readPhoneConfig(c), "openwrt", facts)).toEqual([T.mqttHost()]);
    expect(esp32Problems(defaultP4Config(), facts)).toEqual([]);
  });

  it("are known by the caps", () => {
    expect(esp32BoardOf([CAP_ESP32])).toMatchObject({ mqtt: false, rtl433: false });
    expect(esp32BoardOf([CAP_ESP32, CAP_MQTT, CAP_RTL433])).toMatchObject({ mqtt: true, rtl433: true });
  });
});

describe("the MQTT password", () => {
  const config = (password?: string): J => ({ groups: [{ id: "g1", name: "Home", password: "home-pass-1" }], esp32: { mqtt: { host: "broker.lan", ...(password === undefined ? {} : { password }) } } });

  it("is masked and taken back like the Wi-Fi passwords the device keeps", () => {
    const c = config("broker-secret");
    maskEsp32Secrets(c);
    expect(c["esp32"].mqtt.password).toBe(SECRET_MASK);
    unmaskEsp32Secrets(c, config("broker-secret"));
    expect(c["esp32"].mqtt.password).toBe("broker-secret");
    // "" is no password, and absent stays absent
    const none = config("");
    maskEsp32Secrets(none);
    expect(none["esp32"].mqtt.password).toBe("");
    const absent = config();
    maskEsp32Secrets(absent);
    expect("password" in absent["esp32"].mqtt).toBe(false);
  });

  it("is a secret of the server's: encrypted when typed, masked for viewers, the device's mask kept as it is", () => {
    expect(SEGAP_SECRET_PATHS).toContainEqual(["esp32", "mqtt", "password"]);
    const enc = encryptSecrets(ring, config("broker-secret"), SEGAP_SECRET_PATHS) as J;
    expect(enc["esp32"].mqtt.password).toEqual({ $enc: expect.any(String) });
    expect(JSON.stringify(enc)).not.toContain("broker-secret");
    expect((decryptSecrets(ring, enc, SEGAP_SECRET_PATHS) as J)["esp32"].mqtt.password).toBe("broker-secret");
    expect((maskSecrets(enc, SEGAP_SECRET_PATHS) as J)["esp32"].mqtt.password).toBe(SECRET_MASK);
    // what the device reports: the mask, stored as it is
    expect((encryptSecrets(ring, config(SECRET_MASK), SEGAP_SECRET_PATHS) as J)["esp32"].mqtt.password).toBe(SECRET_MASK);
    // the mask back from the page: the stored value, or the mask itself for the device ("the one I have")
    expect((unmaskSecrets(config(SECRET_MASK), config("broker-secret"), SEGAP_SECRET_PATHS) as J)["esp32"].mqtt.password).toBe("broker-secret");
    expect((unmaskSecrets(config(SECRET_MASK), config(), SEGAP_SECRET_PATHS) as J)["esp32"].mqtt.password).toBe(SECRET_MASK);
    expect(clearSecretsSql("config", SEGAP_SECRET_PATHS)).toContain("'{esp32,mqtt,password}'");
  });
});
