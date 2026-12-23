/*
 * Firmware images on the server (server/API.md "Firmware images"): HaLowRouter application images (.bin) an admin
 * uploads (or imports from a HaLowRouter release on GitHub once, for a site without internet), installed on units as a
 * signed upload (HaLowRouter 1.10 `caps.mgmt.ota`, MGMT.md §12) through an agent that holds the image (`node.blob`,
 * PROTOCOL.md "Firmware images from the server"), by hand on a unit's page or by a firmware rollout.
 *
 * Pure and shared (the server checks every upload with it; the UI shows what a file is before it is uploaded): what an
 * image is (an ESP32 application image, its board tag as the firmware's imgtag.cpp reads it, its version), whether it
 * fits a unit (the firmware's own imgTagAccept rules), the release asset names, the request schemas and the answers.
 */
import { z } from "zod";
import type { NodePending, NodeSummary } from "./api.js";
import { BLOB_MAX_BYTES } from "./protocol.js";

/** The boards a HaLowRouter image is built for (`HLRBOARD=` in the image, `sys.board` in a unit's status). */
export const IMAGE_BOARDS = ["rc32", "xiao", "xiaoe"] as const;
export type ImageBoard = (typeof IMAGE_BOARDS)[number];

export const IMAGE_BOARD_LABELS: Record<ImageBoard, string> = {
  rc32: "RC32",
  xiao: "XIAO (Seeed HaLow module)",
  xiaoe: "XIAO (Elecrow HaLow module)",
};

/** The largest image the server stores: what an agent holds (8 MiB). */
export const IMAGE_MAX_BYTES = BLOB_MAX_BYTES;
/** Smaller than this is not a HaLowRouter image. */
export const IMAGE_MIN_BYTES = 64 * 1024;

/** A version label: 1.10.0, 1.10.0-rc1, 1.10.0.custom. */
export const IMAGE_VERSION_RE = /^\d+\.\d+\.\d+([-.+][0-9A-Za-z.]{1,24})?$/;

/** The HaLowRouter release asset of [board] for [version] (the firmware's fwupdate.cpp assetName). */
export function releaseAssetName(board: ImageBoard, version: string): string {
  if (board === "xiaoe") return `HaLowRouter-xiao-elecrow-v${version}.bin`;
  if (board === "xiao") return `HaLowRouter-xiao-v${version}.bin`;
  return `HaLowRouter-v${version}.bin`;
}

/** What an uploaded file is, as far as the server can tell from its bytes. */
export interface ImageInfo {
  /** The board tag (`HLRBOARD=`), or `rc32` for an image without one (HaLowRouter 1.1.x and older were RC32 only). */
  board: string | null;
  /** The HaLow backend tag (`HLRHALOW=`): heltec or morse; null without a tag. */
  halow: string | null;
  /** The image carries a board tag. */
  tagged: boolean;
  /** The firmware's version, from the `HaLowRouter/<version>` text every image carries (its update client's name), or null. */
  version: string | null;
  /** Why it cannot be stored (empty: it can). */
  problems: string[];
  /** Worth knowing (an untagged image, several version texts). */
  notes: string[];
}

const BOARD_KEY = [...new TextEncoder().encode("HLRBOARD=")];
const HALOW_KEY = [...new TextEncoder().encode("HLRHALOW=")];
const VERSION_KEY = [...new TextEncoder().encode("HaLowRouter/")];

const tagChar = (c: number) => (c >= 0x61 && c <= 0x7a) || (c >= 0x30 && c <= 0x39);
const at = (b: Uint8Array, i: number, key: number[]) => {
  if (i + key.length > b.length) return false;
  for (let k = 0; k < key.length; k++) if (b[i + k] !== key[k]) return false;
  return true;
};
/** `[a-z0-9]{1,7}` followed by ';' at b[i..]: the value, or null (as imgtag.cpp value()). */
function tagValue(b: Uint8Array, i: number): string | null {
  let k = 0;
  while (i + k < b.length && k < 8 && tagChar(b[i + k]!)) k++;
  if (k === 0 || k > 7 || i + k >= b.length || b[i + k] !== 0x3b) return null;
  return String.fromCharCode(...b.subarray(i, i + k));
}

/**
 * The board tags `HLRBOARD=<board>;HLRHALOW=<backend>;` in [b] (imgtag.cpp imgTagFind): 0 none, 1 one (or several
 * identical), -1 conflicting.
 */
export function findImageTag(b: Uint8Array): { found: 0 | 1 | -1; board: string | null; halow: string | null } {
  let found: 0 | 1 = 0;
  let board: string | null = null;
  let halow: string | null = null;
  for (let i = b.indexOf(0x48); i >= 0 && i + BOARD_KEY.length <= b.length; i = b.indexOf(0x48, i + 1)) {
    if (!at(b, i, BOARD_KEY)) continue;
    const bv = tagValue(b, i + BOARD_KEY.length);
    if (!bv) continue;
    const j = i + BOARD_KEY.length + bv.length + 1;
    if (!at(b, j, HALOW_KEY)) continue;
    const hv = tagValue(b, j + HALOW_KEY.length);
    if (!hv) continue;
    if (!found) {
      found = 1;
      board = bv;
      halow = hv;
    } else if (bv !== board || hv !== halow) {
      return { found: -1, board: null, halow: null };
    }
  }
  return { found, board, halow };
}

/** The distinct versions after `HaLowRouter/` that end a string (a NUL byte follows) in [b]. */
export function imageVersions(b: Uint8Array): string[] {
  const out = new Set<string>();
  for (let i = b.indexOf(0x48); i >= 0; i = b.indexOf(0x48, i + 1)) {
    if (!at(b, i, VERSION_KEY)) continue;
    const s = i + VERSION_KEY.length;
    let e = s;
    while (e < b.length && e - s <= 40 && b[e] !== 0) e++;
    if (e >= b.length || b[e] !== 0 || e === s) continue;
    const v = String.fromCharCode(...b.subarray(s, e));
    if (IMAGE_VERSION_RE.test(v)) out.add(v);
  }
  return [...out];
}

/**
 * Whether [version] ends a string in [b], not right after a digit or a dot (as the firmware's stage_flasher.py checks
 * an image against its FW_VERSION): the image was built as that version.
 */
export function imageHasVersion(b: Uint8Array, version: string): boolean {
  const v = [...new TextEncoder().encode(version), 0];
  for (let i = b.indexOf(v[0]!); i >= 0; i = b.indexOf(v[0]!, i + 1)) {
    if (!at(b, i, v)) continue;
    const prev = i > 0 ? b[i - 1]! : 0;
    if (!((prev >= 0x30 && prev <= 0x39) || prev === 0x2e)) return true;
  }
  return false;
}

/**
 * What [b] is: an ESP32 application image (magic 0xE9, the ESP-IDF application descriptor at offset 32; not a merged
 * image with the bootloader and partition table, which must never go to an OTA partition), its board tag (none: an
 * RC32 image of HaLowRouter 1.1.x or older; conflicting tags: refused) and its version.
 */
export function inspectImage(b: Uint8Array): ImageInfo {
  const problems: string[] = [];
  const notes: string[] = [];
  if (b.length < IMAGE_MIN_BYTES) problems.push(`too small for a HaLowRouter image (${b.length} bytes)`);
  if (b.length > IMAGE_MAX_BYTES) problems.push(`larger than ${IMAGE_MAX_BYTES / 1024 / 1024} MiB`);
  if (b[0] !== 0xe9) problems.push("not an ESP32 application image (it does not start with the image magic 0xE9)");
  else if (!(b[32] === 0x32 && b[33] === 0x54 && b[34] === 0xcd && b[35] === 0xab)) {
    problems.push(b.length > 0x8002 && b[0x8000] === 0xaa && b[0x8001] === 0x50
      ? "a merged image (bootloader, partition table and application): upload the application image (HaLowRouter-v<version>.bin, not -merged.bin)"
      : "not an application image (no ESP-IDF application descriptor): a bootloader or another file?");
  }
  const tag = findImageTag(b);
  if (tag.found === -1) problems.push("the image has conflicting board tags");
  if (tag.found === 0 && !problems.length) notes.push("the image has no board tag (HaLowRouter 1.1.x or older): only an RC32 takes it");
  if (tag.found === 1 && (tag.board === "xiao" || tag.board === "xiaoe") && tag.halow !== "morse") {
    problems.push(`a XIAO image must use the Morse HaLow backend (this one: ${tag.halow})`);
  }
  const versions = imageVersions(b);
  if (versions.length > 1) notes.push(`the image names several versions (${versions.join(", ")})`);
  return {
    board: tag.found === 1 ? tag.board : tag.found === 0 ? "rc32" : null,
    halow: tag.found === 1 ? tag.halow : null,
    tagged: tag.found === 1,
    version: versions.length === 1 ? versions[0]! : null,
    problems,
    notes,
  };
}

/**
 * Why image [img] must not go to unit [unit] (its board as its status says, `sys.board`), or null: the rules of the
 * firmware's own check (imgtag.cpp imgTagAccept), so the server refuses before anything is sent. An unknown board
 * passes (the unit checks it again itself).
 */
export function imageBoardProblem(img: Pick<FirmwareImage, "board" | "halow" | "tagged">, unit: { board: string | null }): string | null {
  const b = (unit.board ?? "").toLowerCase();
  if (!b) return null;
  if (!img.tagged) {
    return b === "rc32" ? null : `the image has no board tag (an RC32 image of HaLowRouter 1.1.x or older): this unit is a ${b}`;
  }
  if (img.board !== b) return `the image is for the ${img.board} board; this unit is a ${b}`;
  if ((b === "xiao" || b === "xiaoe") && img.halow !== "morse") return `XIAO images must use the Morse HaLow backend (image: ${img.halow})`;
  return null;
}

/** A firmware image the server keeps (GET /firmware-images). */
export interface FirmwareImage {
  id: string;
  /** The uploaded file's name (or the release asset's). */
  filename: string;
  /** The firmware version the image runs (checked against the image's own text when it has one). */
  version: string;
  /** The board it is for (its tag; `rc32` for an untagged image), and its HaLow backend tag. */
  board: string;
  halow: string | null;
  tagged: boolean;
  /** Bytes, at most IMAGE_MAX_BYTES. */
  size: number;
  /** Lowercase hex SHA-256 of the image: what a unit checks before it switches images. */
  sha256: string;
  notes: string | null;
  /** `upload` (an admin's file) or `github` (a HaLowRouter release asset, checked against its SHA256SUMS.txt). */
  source: "upload" | "github";
  /** The release asset's address (github). */
  sourceUrl: string | null;
  createdAt: string;
  user: { id: string; username: string } | null;
  /** Running jobs that install it (it can't be deleted meanwhile). */
  inUse: number;
}

/** POST /firmware-images: the image is the body (`application/octet-stream`); these come in the query. */
export const firmwareUploadQuerySchema = z.object({
  /** The file's name (shown; the UI sends it). */
  filename: z.string().trim().min(1).max(120).regex(/^[^\\/\0]+$/, "a file name").optional(),
  /** The version: the image's own (from its text) when left out; when given it must be in the image. */
  version: z.string().regex(IMAGE_VERSION_RE, "a version such as 1.10.0").optional(),
  /** The board: the image's tag decides; when given it must match (an untagged image may be named rc32 only). */
  board: z.enum(IMAGE_BOARDS).optional(),
  notes: z.string().max(500).optional(),
});

/** PATCH /firmware-images/:id: the notes only. */
export const firmwareImagePatchSchema = z.object({ notes: z.string().max(500).nullable() });

/**
 * POST /firmware-images/import (admins): the release's images for [boards] from GitHub (HaLowRouter's releases:
 * `HaLowRouter[-xiao|-xiao-elecrow]-v<version>.bin`, each checked against the release's SHA256SUMS.txt), so a site
 * without internet can be fed once.
 */
export const firmwareImportSchema = z.object({
  version: z.string().regex(IMAGE_VERSION_RE, "a version such as 1.10.0"),
  boards: z.array(z.enum(IMAGE_BOARDS)).min(1).max(IMAGE_BOARDS.length),
  notes: z.string().max(500).optional(),
});

export interface FirmwareImportResult {
  images: FirmwareImage[];
  /** Boards the release has no image for, or whose image was already stored. */
  skipped: { board: ImageBoard; reason: string }[];
}

/** POST /nodes/:id/install-image: a stored image on the unit, as a signed upload with a verify timer. */
export const nodeInstallImageSchema = z.object({
  imageId: z.string().uuid(),
  /** The verify timer (MGMT.md §9 confirm_s, default 300): the unit rolls back unless the server keeps the new firmware. */
  confirmS: z.number().int().min(60).max(900).optional(),
});

export interface NodeInstallImageResult {
  message: string;
  /** The install followed until the new firmware is kept or rolled back (NodePending). */
  pending: NodePending | null;
  node: NodeSummary;
}
