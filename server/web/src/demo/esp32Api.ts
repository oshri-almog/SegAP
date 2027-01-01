/*
 * The demo's answers to what an ESP32 device can be asked (api/src/routes/esp32.ts, remote.ts): an uplink to use, a test
 * fault, measured channels, its boards' HaLow search and channels, the files on its card, a console with a few commands.
 * They change the demo's world where a visitor would see it. null: not one of these routes.
 */
import { HALOW_REGIONS, regionChannels, uplinkName, type DeviceTrackPoint, type StorageList, type SurveyResult } from "@segap/shared";
import type { Answer, DemoBackend } from "./backend";
import { offset } from "./random";
import { RIVER, type PhoneModel } from "./world";

type Body = Record<string, unknown>;
const ok = (body: unknown = {}): Answer => ({ status: 200, body });
const error = (status: number, code: string, message: string): Answer => ({ status, body: { error: { code, message } } });
const DAY = 86_400_000;

/** The card's files by folder (made up, for the life of the page). */
function cardFiles(now: number): Record<string, StorageList["files"]> {
  const day = (i: number) => new Date(now - i * DAY).toISOString().slice(0, 10);
  const s = (i: number) => Math.round((now - i * DAY) / 1000);
  const daily = (ext: string, size: number, n: number) => Array.from({ length: n }, (_, i) => ({ name: `${day(i)}.${ext}`, size: size + ((i * 7919) % 9000), time: s(i) }));
  return {
    logs: daily("log", 88_000, 12), traffic: daily("csv", 5200, 5), track: daily("csv", 31_000, 3), config: [{ name: `${day(0)}-0814.json`, size: 6120, time: s(0) }], reports: [], images: [], crash: [],
  };
}
const files = new WeakMap<PhoneModel, Record<string, StorageList["files"]>>();

const SURVEY: Record<string, SurveyResult["channels"]> = {
  "2g": [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11].map((channel) => ({ channel, networks: [1, 6, 11].includes(channel) ? (channel === 11 ? 1 : 4) : 0, strongest: [1, 6, 11].includes(channel) ? -60 - channel : null, best: channel === 11 })),
  "5g": [],
};

export function esp32Api(backend: DemoBackend, p: PhoneModel, m: string, seg: string[], q: URLSearchParams, b: Body): Answer | null {
  const sub = seg.slice(2).join("/");
  const e = p.esp32;
  if (!e || !/^(uplink|port|radio|gps|usb|boards|storage|track|console|crash|software\/(image|confirm|back))(\/|$)/.test(sub)) return null;
  const now = Date.now();
  if (sub === "track" && m === "GET") {
    // it came to the workshop yesterday
    const points: DeviceTrackPoint[] = Array.from({ length: 24 }, (_, i) => {
      const left = Math.max(0, 14 - i);
      return { t: new Date(now - (24 - i) * 3600_000).toISOString(), ...offset(RIVER, 420 + left * 60, 250 - left * 35), accM: 6 };
    });
    return ok({ points });
  }
  if (!p.online) return error(423, "offline", "the device is not connected");
  const changed = (action: string, text: string) => {
    backend.note(action, p.id, `${p.name}: ${text}`);
    backend.pushPhone(p);
    backend.emit({ type: "telemetry", deviceId: p.id, at: new Date(now).toISOString() });
    return ok();
  };
  if (sub === "uplink" && m === "POST") {
    const auto = b["name"] === "auto";
    const want = (p.uplinks ?? []).find((u) => uplinkName(u.name) === uplinkName(String(b["name"])));
    if (!auto && !want?.up) return error(409, "conflict", "this uplink is not connected");
    const use = auto ? p.uplinks!.find((u) => u.up)! : want!;
    p.uplinks = p.uplinks!.map((u) => ({ ...u, current: u === use, pinned: !auto && u === use, state: u === use ? "ACTIVE" : u.up ? "STANDBY" : "DOWN", sinceS: u === use || u.current ? 1 : u.sinceS }));
    return changed("device.uplink", auto ? "chooses its uplink by itself again" : `uses the uplink ${use.label ?? use.name} now`);
  }
  if (sub === "uplink/fault" && m === "POST") return ok();
  if (sub === "port/look" && m === "POST") return ok({ state: "up", model: "W5500", error: null });
  if (sub === "gps/look" && m === "POST") return ok({ state: "none", error: null });
  if (sub === "radio/survey" && m === "POST") return ok({ channels: SURVEY[String(b["band"])] ?? [] });
  if (sub === "usb/apply" && m === "POST") {
    for (const [id, x] of Object.entries(e.boards)) if (x.failed && (!b["serial"] || p.usb.find((l) => l.linkId === id)?.serial === b["serial"])) Object.assign(x, { failed: null });
    return changed("device.usb.apply", "tries the settings again");
  }
  if (seg[2] === "boards" && seg[4] === "halow-scan" && m === "POST") {
    return ok({ results: [
      { ssid: "DEPOT-HALOW", bssid: "0E:5E:A1:00:02:01", channel: 40, rssi: -68 }, { ssid: "DEPOT-HALOW", bssid: "0E:5E:A1:00:02:02", channel: 28, rssi: -81 },
      { ssid: "PARK-HALOW", bssid: "0E:5E:A1:00:02:09", channel: 12, rssi: -86 },
    ] });
  }
  if (seg[2] === "boards" && seg[4] === "halow-channels" && m === "GET") {
    const region = q.get("region") ?? "US";
    if (!(HALOW_REGIONS as readonly string[]).includes(region)) return error(400, "invalid", "no such HaLow region");
    return ok({ region, source: "unit", channels: (regionChannels(region) ?? []).map((c) => ({ ch: c.ch, bw: c.bw, freqKhz: region === "US" ? 902_000 + 500 * c.ch : null, eirpDbm: null })) });
  }
  if (seg[2] === "storage") {
    const card = files.get(p) ?? cardFiles(now);
    files.set(p, card);
    if (sub === "storage" && m === "GET") {
      const from = Number(q.get("from")) || 0;
      const all = card[(q.get("dir") ?? "").replace(/\//g, "")] ?? [];
      return ok({ files: all.slice(from, from + 8), more: all.length > from + 8 });
    }
    if (sub === "storage/file" && m === "GET") return error(403, "forbidden", "not available in the demo: its files are made up");
    if (sub === "storage/file" && m === "DELETE") {
      const [dir, name] = (q.get("path") ?? "").split("/");
      if (dir) card[dir] = (card[dir] ?? []).filter((f) => f.name !== name);
      return changed("device.storage.delete", `deleted ${dir}/${name} on the SD card`);
    }
    const s = p.router!.storage;
    if (sub === "storage/eject" && s) s.state = "EJECTED";
    else if (sub === "storage/mount" && s) s.state = "READY";
    else if (sub === "storage/format" && s) {
      files.set(p, Object.fromEntries(Object.keys(card).map((k) => [k, []])));
      s.freeMB = s.totalMB ?? s.freeMB;
      s.state = "READY";
    } else return error(404, "not_found", "no such route");
    return changed(`device.${seg[2]}.${seg[3]}`, `${seg[3]} of the SD card`);
  }
  if (sub === "console" && m === "POST") {
    const line = String(b["line"] ?? "").trim();
    const out: Record<string, string> = {
      status: `SegAP ${p.appVersion} on ${p.model}\nhotspot RUNNING, uplink usb:u1\nserver CONNECTED`, mem: "internal 148 KB free (lowest 121), PSRAM 21 MB free",
      usb: p.usb.map((l) => `${l.linkId}  ${l.serial}  ${l.name}  ${e.boards[l.linkId]?.where ?? ""}`).join("\n"),
    };
    return ok({ output: out[line] ?? `The demo's console knows: ${Object.keys(out).join(", ")}`, truncated: false });
  }
  if (sub === "crash" && m === "GET") return ok({ size: 0, version: null, elfSha: null, task: null, pc: null, reason: null });
  if (sub === "crash" && m === "DELETE") return ok();
  return error(403, "forbidden", "not available in the demo: installing firmware needs a real device");
}

/** POST /login-requests/:id: gives the board's login, marks the device, or nothing; the request is done. */
export function answerLoginRequest(backend: DemoBackend, id: string, answer: unknown): Answer {
  const p = backend.world.phones.find((x) => x.esp32?.loginRequests.some((r) => r.id === id));
  const e = p?.esp32;
  const r = e?.loginRequests.find((x) => x.id === id);
  if (!p || !e || !r) return error(404, "not_found", "no such request: it was answered or ran out");
  e.loginRequests = e.loginRequests.filter((x) => x !== r);
  if (answer === "always") e.boardLogins = true;
  const link = p.usb.find((l) => l.serial === r.serial)?.linkId ?? "";
  if (answer !== "no") {
    // with its login the device can set the board up: its networks go on the air
    Object.assign(e.boards[link] ?? {}, { login: "ok", pending: false });
    e.segments = e.segments.map((s) => (s.on.endsWith(`:${link}`) ? { ...s, up: true, problem: null, clients: 0 } : s));
    for (const x of p.router?.radios ?? []) if (x.name === `wifi:${link}`) x.up = true;
  } else Object.assign(e.boards[link] ?? {}, { login: "unknown" });
  backend.note("device.login", p.id, answer === "no" ? `${p.name} doesn't get the login of ${r.unit}` : `${p.name} got the login of ${r.unit}`);
  backend.pushPhone(p);
  backend.emit({ type: "telemetry", deviceId: p.id, at: new Date().toISOString() });
  return ok();
}
