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
  "osptek-p4c5": "OSPTEK ESP32-P4C5",
};
/** In an image, anywhere: the board it is made for (PROTOCOL.md `segapd.install`). Images before it say it only in the file's name. */
const MARK = "SEGAP-BOARD:";

/** A newer than b: positive; the same: 0. Number by number (0.6.0-1 > 0.5.0-12). */
export function segapVersionCmp(a: string, b: string): number {
  const [x, y] = [a, b].map((v) => v.split(/[.-]/).map(Number));
  for (let i = 0; i < Math.max(x!.length, y!.length); i++) {
    const d = (x![i] ?? 0) - (y![i] ?? 0);
    if (d) return d;
  }
  return 0;
}

/** The boards the image itself names, with their revision: "firebeetle2-p4-rev1". */
function marked(b: Uint8Array): string[] {
  const out: string[] = [];
  for (let at = b.indexOf(MARK.charCodeAt(0)); at >= 0; at = b.indexOf(MARK.charCodeAt(0), at + 1)) {
    const s = String.fromCharCode(...b.subarray(at, at + MARK.length + 48));
    const id = s.startsWith(MARK) && /^[a-z0-9-]{1,32}-rev\d+(?![a-z0-9-])/.exec(s.slice(MARK.length))?.[0];
    if (id) out.push(id);
  }
  return out;
}

const noRev = (board: string) => board.replace(/-rev\d+$/, "");
const textAt = (b: Uint8Array, at: number, n: number): string => {
  const s = b.subarray(at, at + n);
  const end = s.indexOf(0);
  return String.fromCharCode(...s.subarray(0, end < 0 ? n : end));
};
const u32 = (b: Uint8Array, at: number) => (b[at]! | (b[at + 1]! << 8) | (b[at + 2]! << 16) | (b[at + 3]! << 24)) >>> 0;
const hex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");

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
  const text = (at: number, n: number) => textAt(b, at, n);
  // esp_image_header_t (24 bytes), esp_image_segment_header_t (8), esp_app_desc_t
  const DESC = 32;
  const none = { version: "", project: "", elfSha: "", board: null, warnings: [] };
  if (b.length > BLOB_MAX_BYTES) return { ...none, problems: [`the file is larger than ${BLOB_MAX_BYTES / 1024 / 1024} MiB`] };
  if (isRadioImage(b)) return { ...none, problems: ["this is firmware for the radio: store it under Firmware images, SegAP for ESP32, then install it under Software on the device's page"] };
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
  const inside = marked(b).map(noRev);
  const named = /_([a-z0-9-]+)-rev\d+(?![a-z0-9])/.exec(filename ?? "")?.[1] ?? null;
  const board = (mine && inside.includes(mine) ? mine : inside[0]) ?? named;
  const warnings: string[] = [];
  if (mine && board && board !== mine) {
    problems.push(`the ${inside.length ? "image" : "file's name"} says it is for ${SEGAP_BOARDS[board] ?? `another board (${board})`}, and this one is a ${device.model}: choose the image for ${mine}`);
  } else if (mine && !board) {
    warnings.push(`Nothing says which board this image is for. Make sure it is the one for ${mine}: with another board's image the radio and USB don't work.`);
  }
  return { version, project: text(DESC + 48, 32), board, warnings, elfSha: hex(b.subarray(DESC + 144, DESC + 176)), problems };
}

/* ---------------------------------------------------------------- what the server keeps for its devices */

/** A file with firmware for the radio (esp32/radio/radio_image.h, made by tools/mkradio.py): a head of 4096 bytes, then the image. */
const RADIO_MAGIC = "SGRADIO1";
const RADIO_IMAGE_AT = 4096;
const RADIO_IMAGE_MIN = 65_536;
const RADIO_IMAGE_MAX = 0x200000 - RADIO_IMAGE_AT;
/** esp_chip_id_t of the radios. */
const RADIO_CHIPS: Record<number, RadioChip> = { 13: "esp32c6", 23: "esp32c5" };
export type RadioChip = "esp32c5" | "esp32c6";

export const isRadioImage = (b: Uint8Array): boolean => textAt(b, 0, 8) === RADIO_MAGIC;

/** What a file for the devices is: firmware of a board or of its radio. */
export type SegapFileInfo = { problems: string[]; version: string } & (
  | { kind: "device"; project: string; /** With its chip's revision: "osptek-p4c5-rev1". */ board: string | null }
  | { kind: "radio"; chip: RadioChip | null; build: number; /** Of the image behind the head, which the server compares. */ imageSha: string; imageAt: number }
);

/**
 * What [b] is, for the server's store: nothing is installed by hand from there, so it must say itself, or in its release's file name,
 * what it is for.
 */
export function inspectSegapFile(b: Uint8Array, filename = ""): SegapFileInfo {
  if (isRadioImage(b)) {
    const problems: string[] = [];
    const size = b.length >= RADIO_IMAGE_AT ? u32(b, 8) : 0;
    const chip = RADIO_CHIPS[size ? u32(b, 12) : 0] ?? null;
    const build = size ? u32(b, 68) : 0;
    const version = textAt(b, 48, 20);
    if (size < RADIO_IMAGE_MIN || size > RADIO_IMAGE_MAX || b.length !== RADIO_IMAGE_AT + size) problems.push("the file for the radio is damaged: its length is wrong");
    else {
      if (!chip) problems.push("the file is for a radio chip that no SegAP board has");
      else if (b[RADIO_IMAGE_AT] !== 0xe9 || (b[RADIO_IMAGE_AT + 12]! | (b[RADIO_IMAGE_AT + 13]! << 8)) !== u32(b, 12)) problems.push("the file for the radio is damaged: its image is for another chip");
      if (build < 1 || build > 65_535) problems.push("the file for the radio has no build number: it was made before SegAP 0.4");
      if (!/^[0-9A-Za-z.-]{1,19}$/.test(version)) problems.push("the file for the radio has no version");
    }
    return { kind: "radio", version, chip, build, imageSha: hex(b.subarray(16, 48)), imageAt: RADIO_IMAGE_AT, problems };
  }
  const info = inspectSegapImage(b, { arch: "esp32p4", model: null });
  const device = { kind: "device" as const, version: info.version, project: info.project };
  if (info.problems.length) return { ...device, board: null, problems: info.problems };
  const inside = [...new Set(marked(b))];
  const named = /_([a-z0-9-]{1,32}-rev\d+)(?![a-z0-9])/.exec(filename)?.[1] ?? null;
  const problems: string[] = [];
  const board = inside[0] ?? named;
  if (inside.length > 1) problems.push(`the image names several boards (${inside.join(", ")})`);
  else if (!board || !/-rev[13]$/.test(board)) problems.push("nothing says which board this image is for: give the file its release's name, like segap_0.4.0-1_osptek-p4c5-rev1.bin");
  else if (named && named !== board) problems.push(`the image is for ${board}, and its file's name says ${named}`);
  // esp_image_header_t.min_chip_rev_full: an image for chips from v3.0 on never starts on an older one, and the other way round
  else if ((b[15]! | (b[16]! << 8)) >= 300 !== board.endsWith("-rev3")) problems.push(`the image is not for the chip revision of ${board}`);
  if (!info.project) problems.push("the image doesn't say its project");
  return { ...device, board, problems };
}
