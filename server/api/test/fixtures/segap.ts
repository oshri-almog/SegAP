/* Made-up files for ESP32 devices: a board's firmware as ESP-IDF's image has it, and a file for the radio as tools/mkradio.py makes it. */
import { createHash, randomBytes } from "node:crypto";

export function segapImage(o: { version?: string; board?: string | null; project?: string; minRev?: number; size?: number } = {}): Buffer {
  const b = randomBytes(o.size ?? 250_000);
  b.fill(0, 0, 400);
  b[0] = 0xe9;
  b.writeUInt16LE(0x12, 12);
  b.writeUInt16LE(o.minRev ?? (o.board?.endsWith("-rev3") ? 300 : 100), 15);
  Buffer.from([0x32, 0x54, 0xcd, 0xab]).copy(b, 32);
  b.write(o.version ?? "0.4.0-1", 48, "latin1");
  b.write(o.project ?? "segap", 80, "latin1");
  if (o.board !== null) b.write(`SEGAP-BOARD:${o.board ?? "firebeetle2-p4-rev1"}\0`, 288, "latin1");
  return b;
}

export function radioFile(o: { chip?: number; build?: number; version?: string; size?: number } = {}): Buffer {
  const image = randomBytes(o.size ?? 80_000);
  image[0] = 0xe9;
  image.writeUInt16LE(o.chip ?? 13, 12);
  const head = Buffer.alloc(4096, 0xff);
  head.write("SGRADIO1", 0, "latin1");
  head.writeUInt32LE(image.length, 8);
  head.writeUInt32LE(o.chip ?? 13, 12);
  createHash("sha256").update(image).digest().copy(head, 16);
  head.fill(0, 48, 68);
  head.write(o.version ?? "2.13.1", 48, "latin1");
  head.writeUInt32LE(o.build ?? 1, 68);
  return Buffer.concat([head, image]);
}

export const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
