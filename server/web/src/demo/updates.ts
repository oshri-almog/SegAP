/*
 * The demo's firmware for ESP32 devices and the sensors of "Workshop P4" (API.md "Firmware for ESP32 devices"): what the server keeps
 * and offers, what the device says about its updates, and two sensors with a valve that it hears over ESP-NOW. Looking, pairing,
 * naming and switching work on the demo's world; nothing can be installed. Everything is made up.
 */
import { segapUpdateSettingsSchema, type SegapImage, type SegapImagesAnswer, type Things, type UpdatesState, type User } from "@segap/shared";
import type { Answer, DemoBackend } from "./backend";
import type { PhoneModel } from "./world";

type Body = Record<string, unknown>;
const ok = (body: unknown = {}): Answer => ({ status: 200, body });
const error = (status: number, code: string, message: string): Answer => ({ status, body: { error: { code, message } } });
const DAY = 86_400_000;
const VERSION = "0.4.0-1";
const BOARD = "firebeetle2-p4-rev1";

export function demoSegapImages(now: number, user: User): SegapImagesAnswer {
  const file = (n: number, over: Partial<SegapImage>): SegapImage => ({
    id: `5f000000-0000-4000-8000-00000000000${n}`, kind: "device", filename: `segap_${VERSION}_${BOARD}.bin`, version: VERSION, board: BOARD, project: "segap", chip: null, build: null, test: true,
    size: 2_441_216, sha256: String(n).repeat(4).padEnd(64, "c0de"), notes: null, source: "github", sourceUrl: null, createdAt: new Date(now - DAY).toISOString(), user: { id: user.id, username: user.username }, ...over,
  });
  return {
    images: [file(1, {}), file(2, { kind: "radio", filename: "segap-radio_1_esp32c6.bin", version: "2.13.1", board: null, project: null, chip: "esp32c6", build: 1, test: false, size: 1_204_224 })],
    settings: { offer: "newest", version: null, timezone: "Asia/Jerusalem", defaults: null }, boards: [BOARD], waiting: [],
  };
}

export function demoUpdates(now: number): UpdatesState {
  return {
    running: { version: VERSION, board: BOARD, trial: false },
    radio: { chip: "esp32c6", version: "2.13.1", running: 1, stored: 1, wanted: 1, needed: false, problem: null },
    now: { state: "NONE", what: "device", source: "github", automatic: false, version: "", build: 0, done: 0, size: 0, message: "" },
    auto: { mode: "github", hour: 4, test: true, zone: "server", utcOffsetMin: 120, nextAt: new Date(now + DAY).setMinutes(17, 0, 0), blocked: null },
    github: { possible: true, checkedAt: now - 5 * 3_600_000, error: null, newer: null, versions: [
      { version: VERSION, name: "SegAP for ESP32-P4 0.4", test: true, published: null, url: null, newer: false, givenUp: false },
      { version: "0.3.0-1", name: "SegAP for ESP32-P4 0.3", test: true, published: "2027-01-01T12:00:00Z", url: null, newer: false, givenUp: false }] },
    server: { possible: true, allowed: false, checkedAt: now - 7 * 3_600_000, error: null, device: { version: VERSION, test: true, size: 2_441_216, notes: "", newer: false }, radio: { build: 1, version: "2.13.1", size: 1_204_224 } },
    last: { at: now - 7 * 3_600_000, ok: true, automatic: false, what: "device", source: "github", from: "0.3.0-1", to: VERSION, message: "" }, givenUp: [],
  };
}

export function demoThings(): Things {
  return {
    services: [{ via: "espnow", title: "ESP-NOW", mode: "gateway", state: "running", why: null, pairingS: 0, mac: "0e:5e:a1:00:01:01", channel: 1, formats: ["raw", "json", "segap"], heard: 1240, lost: 3, sent: 6, failed: 0,
      clientKey: false }],
    devices: [
      { id: "n:0e5ea1000151", via: "espnow", name: "Greenhouse", listed: true, format: "segap", fields: "", secure: true, key: true, send: true, everyMin: 10, silent: false, why: null, rssi: -61, battery: 88, lastS: 42, heard: 720,
        lost: 1, values: [{ name: "temp", value: 24.6, unit: "°C", ageS: 42 }, { name: "hum", value: 61, unit: "%", ageS: 42 }, { name: "valve", value: false, unit: "", ageS: 42 }] },
      { id: "n:0e5ea1000152", via: "espnow", name: "Water tank", listed: true, format: "raw", fields: "level:u16,bat:u16/1000", secure: false, key: false, send: false, everyMin: 30, silent: true, why: null, rssi: -84, battery: null,
        lastS: 9200, heard: 96, lost: 2, values: [{ name: "level", value: 812, unit: "", ageS: 9200 }, { name: "bat", value: 3.61, unit: "", ageS: 9200 }] },
    ],
    more: false,
  };
}

/** The routes /devices/:id/updates and /things; null: not one of them. */
export function updatesApi(backend: DemoBackend, p: PhoneModel, m: string, sub: string, b: Body): Answer | null {
  const u = p.esp32?.updates;
  const t = p.esp32?.things;
  if (!/^(updates|things)(\/|$)/.test(sub) || !u || !t) return null;
  if (!p.online) return error(423, "offline", "the device is not connected");
  const changed = (action: string, text: string) => {
    backend.note(action, p.id, `${p.name}: ${text}`);
    return ok();
  };
  if (m === "GET") return sub === "updates" ? ok(u) : sub === "things" ? ok(t) : null;
  if (m !== "POST") return null;
  if (sub === "updates/check") {
    (b["source"] === "server" ? u.server : u.github).checkedAt = Date.now();
    return ok();
  }
  if (sub === "updates/install") return error(403, "forbidden", "not available in the demo: installing firmware needs a real device");
  const s = t.services[0]!;
  if (sub === "things/pair") {
    s.pairingS = Number(b["seconds"]) || 0;
    // one appears soon after the gateway listens
    if (s.pairingS && !t.devices.some((x) => x.id === "n:0e5ea1000153")) {
      t.devices.push({ id: "n:0e5ea1000153", via: "espnow", name: null, listed: false, format: "json", fields: "", secure: false, key: false, send: false, everyMin: 0, silent: false, why: null, rssi: -58, battery: null, lastS: 1,
        heard: 1, lost: 0, values: [{ name: "door", value: true, unit: "", ageS: 1 }] });
    }
    return changed("device.things.pair", s.pairingS ? `looks for new sensors for ${s.pairingS} s` : "looks for no new sensors any more");
  }
  const id = String(b["id"] ?? "");
  const x = t.devices.find((d) => d.id === id);
  if (sub === "things/add") {
    const own = { name: String(b["name"] ?? ""), listed: true, format: String(b["format"] ?? "raw"), fields: String(b["fields"] ?? "") };
    if (x) Object.assign(x, own);
    else t.devices.push({ id, via: "espnow", ...own, secure: false, key: false, send: false, everyMin: 0, silent: false, lastS: null, heard: 0, lost: 0, values: [] });
    return changed("device.things.add", `added the sensor ${own.name} (${id})`);
  }
  if (!x) return error(400, "invalid", "No such device");
  if (sub === "things/set") {
    Object.assign(x, b);
    return changed("device.things.set", `changed the sensor ${x.name ?? id}`);
  }
  if (sub === "things/send") {
    const v = x.values?.find((y) => y.name === b["name"]);
    if (!x.send || !v) return error(409, "conflict", "Switching this device is allowed only on this device's own page");
    Object.assign(v, { value: b["value"], ageS: 0 });
    return changed("device.things.send", `set ${v.name} of ${x.name ?? id} to ${String(b["value"])}`);
  }
  if (sub === "things/forget") {
    t.devices = t.devices.filter((y) => y !== x);
    return changed("device.things.forget", `forgot the sensor ${id}`);
  }
  return null;
}

/** The routes /segap-images and /segap-updates. [note]: writes an audit entry. */
export function segapImagesApi(all: SegapImagesAnswer, m: string, seg: string[], b: Body, note: (action: string, summary: string) => void): Answer {
  const path = seg.join("/");
  if (path === "segap-images" && m === "GET") return ok(all);
  if (path === "segap-images/releases" || path === "segap-images/import" || path === "segap-images") return error(403, "forbidden", "not available in the demo: storing firmware needs a real server");
  if (path === "segap-updates" && m === "PUT") {
    const s = segapUpdateSettingsSchema.safeParse(b);
    if (!s.success) return error(400, "invalid", s.error.issues.map((i) => i.message).join("; "));
    all.settings = s.data;
    note("segap.updates.settings", "changed what ESP32 devices are offered");
    return ok({ settings: s.data });
  }
  if (path === "segap-updates/default" && m === "POST") return ok({ written: [], waiting: [], failed: [] });
  const i = seg[0] === "segap-images" && all.images.find((x) => x.id === seg[1]);
  if (!i) return error(404, "not_found", "no such file");
  if (m === "PATCH") {
    if (typeof b["test"] === "boolean") i.test = b["test"];
    note("segap.image.update", `${i.filename}: ${i.test ? "a test version now" : "no test version any more"}`);
    return ok({ image: i });
  }
  all.images = all.images.filter((x) => x !== i);
  note("segap.image.delete", `deleted ${i.filename}`);
  return ok();
}
