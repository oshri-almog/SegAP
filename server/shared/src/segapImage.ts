/*
 * A SegAP firmware image for an ESP32 board (POST /devices/:id/software/image): what the server reads from the file's
 * head before it sends it. The board checks the same again, and the hash, its chip's revision and the whole image.
 */
import { BLOB_MAX_BYTES } from "./protocol.js";

/** A release or test version: 0.2.1-1, 0.3.0-101. */
export const SEGAP_VERSION_RE = /^\d{1,3}\.\d{1,3}\.\d{1,3}-\d{1,3}$/;
/** esp_image_header_t.chip_id by the architecture a board names in its hello. */
const CHIP_IDS: Record<string, number> = { esp32p4: 0x12 };

export interface SegapImageInfo {
  version: string;
  project: string;
  /** SHA-256 of the .elf file it was made from: the key to decode its crash dumps. */
  elfSha: string;
  problems: string[];
}

export function inspectSegapImage(b: Uint8Array, arch: string | null): SegapImageInfo {
  const text = (at: number, n: number) => {
    const s = b.subarray(at, at + n);
    const end = s.indexOf(0);
    return String.fromCharCode(...s.subarray(0, end < 0 ? n : end));
  };
  // esp_image_header_t (24 bytes), esp_image_segment_header_t (8), esp_app_desc_t
  const DESC = 32;
  const none = { version: "", project: "", elfSha: "" };
  if (b.length > BLOB_MAX_BYTES) return { ...none, problems: [`the file is larger than ${BLOB_MAX_BYTES / 1024 / 1024} MiB`] };
  if (b.length < 64 * 1024 || b[0] !== 0xe9) return { ...none, problems: ["this file is not a firmware image: choose the .bin file of a build or release"] };
  if (!(b[DESC] === 0x32 && b[DESC + 1] === 0x54 && b[DESC + 2] === 0xcd && b[DESC + 3] === 0xab)) {
    return { ...none, problems: ["this is not an application image (a boot loader, or a merged image for flashing by cable?): choose the image for updates"] };
  }
  const problems: string[] = [];
  const version = text(DESC + 16, 32);
  const chip = b[12]! | (b[13]! << 8);
  const want = CHIP_IDS[arch ?? ""];
  if (want !== undefined && chip !== want) problems.push("the image is for another chip than this board's");
  if (!SEGAP_VERSION_RE.test(version)) problems.push(`the image's version "${version}" is not one like 0.2.1-1`);
  return { version, project: text(DESC + 48, 32), elfSha: [...b.subarray(DESC + 144, DESC + 176)].map((x) => x.toString(16).padStart(2, "0")).join(""), problems };
}
