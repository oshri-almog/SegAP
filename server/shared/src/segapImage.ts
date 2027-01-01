/*
 * A SegAP firmware image for an ESP32 board (POST /devices/:id/software/image): what the server reads from the file's
 * head before it sends it, and which board it is made for. The board checks the head again, and the hash, its chip's
 * revision and the whole image.
 */
import { BLOB_MAX_BYTES } from "./protocol.js";

/** A release or test version: 0.2.1-1, 0.3.0-101. */
export const SEGAP_VERSION_RE = /^\d{1,3}\.\d{1,3}\.\d{1,3}-\d{1,3}$/;
/** esp_image_header_t.chip_id by the architecture a board names in its hello. */
const CHIP_IDS: Record<string, number> = { esp32p4: 0x12 };

/** The boards SegAP has images for, as releases name them, with the model each says in its hello (esp32 segap/src/boards.c). */
export const SEGAP_BOARDS: Record<string, string> = {
  "firebeetle2-p4": "DFRobot FireBeetle 2 ESP32-P4",
  "waveshare-p4-wifi6": "Waveshare ESP32-P4-WIFI6",
  "waveshare-p4-nano": "Waveshare ESP32-P4-NANO",
  "waveshare-p4-eth": "Waveshare ESP32-P4-ETH",
  "p4-function-ev": "Espressif ESP32-P4-Function-EV-Board",
  "olimex-p4-pc": "Olimex ESP32-P4-PC",
  "olimex-p4-devkit": "Olimex ESP32-P4-DevKit",
};
/** In an image, anywhere: the board it is made for (PROTOCOL.md `segapd.install`). Images before it say it only in the file's name. */
const MARK = "SEGAP-BOARD:";

/** The board ids the image itself names. */
function marked(b: Uint8Array): string[] {
  const out: string[] = [];
  for (let at = b.indexOf(MARK.charCodeAt(0)); at >= 0; at = b.indexOf(MARK.charCodeAt(0), at + 1)) {
    const s = String.fromCharCode(...b.subarray(at, at + MARK.length + 48));
    const id = s.startsWith(MARK) && /^([a-z0-9-]{1,32})-rev\d+(?![a-z0-9-])/.exec(s.slice(MARK.length))?.[1];
    if (id) out.push(id);
  }
  return out;
}

export interface SegapImageInfo {
  version: string;
  project: string;
  /** SHA-256 of the .elf file it was made from: the key to decode its crash dumps. */
  elfSha: string;
  /** The board it is made for, as the image or else the file's name says; null: neither does. */
  board: string | null;
  /** Why it can't go to this device. */
  problems: string[];
  /** What to look at before it goes there. */
  warnings: string[];
}

export function inspectSegapImage(b: Uint8Array, device: { arch: string | null; model: string | null }, filename?: string): SegapImageInfo {
  const text = (at: number, n: number) => {
    const s = b.subarray(at, at + n);
    const end = s.indexOf(0);
    return String.fromCharCode(...s.subarray(0, end < 0 ? n : end));
  };
  // esp_image_header_t (24 bytes), esp_image_segment_header_t (8), esp_app_desc_t
  const DESC = 32;
  const none = { version: "", project: "", elfSha: "", board: null, warnings: [] };
  if (b.length > BLOB_MAX_BYTES) return { ...none, problems: [`the file is larger than ${BLOB_MAX_BYTES / 1024 / 1024} MiB`] };
  if (b.length < 64 * 1024 || b[0] !== 0xe9) return { ...none, problems: ["this file is not a firmware image: choose the .bin file of a build or release"] };
  if (!(b[DESC] === 0x32 && b[DESC + 1] === 0x54 && b[DESC + 2] === 0xcd && b[DESC + 3] === 0xab)) {
    return { ...none, problems: ["this is not an application image (a boot loader, or a merged image for flashing by cable?): choose the image for updates"] };
  }
  const problems: string[] = [];
  const version = text(DESC + 16, 32);
  const chip = b[12]! | (b[13]! << 8);
  const want = CHIP_IDS[device.arch ?? ""];
  if (want !== undefined && chip !== want) problems.push("the image is for another chip than this board's");
  if (!SEGAP_VERSION_RE.test(version)) problems.push(`the image's version "${version}" is not one like 0.2.1-1`);
  // another board's image has the same chip and project, but other pins: no radio, no USB
  const mine = Object.keys(SEGAP_BOARDS).find((id) => SEGAP_BOARDS[id] === device.model);
  const inside = marked(b);
  const named = /_([a-z0-9-]+)-rev\d+(?![a-z0-9])/.exec(filename ?? "")?.[1] ?? null;
  const board = (mine && inside.includes(mine) ? mine : inside[0]) ?? named;
  const warnings: string[] = [];
  if (mine && board && board !== mine) {
    problems.push(`the ${inside.length ? "image" : "file's name"} says it is for ${SEGAP_BOARDS[board] ?? `another board (${board})`}, and this one is a ${device.model}: choose the image for ${mine}`);
  } else if (mine && !board) {
    warnings.push(`Nothing says which board this image is for. Make sure it is the one for ${mine}: with another board's image the radio and USB don't work.`);
  }
  return { version, project: text(DESC + 48, 32), board, warnings, elfSha: [...b.subarray(DESC + 144, DESC + 176)].map((x) => x.toString(16).padStart(2, "0")).join(""), problems };
}
