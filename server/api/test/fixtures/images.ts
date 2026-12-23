/*
 * Fictional HaLowRouter application images for the tests: an ESP32 image header (magic 0xE9, the flash mode/size of
 * the real images), the ESP-IDF application descriptor's magic at offset 32, a board tag (HLRBOARD=…;HLRHALOW=…;) and
 * the firmware's version text (`HaLowRouter/<version>`, its update client's name), in pseudo-random filler.
 */
export interface FakeImageOptions {
  version: string;
  board?: string;
  halow?: string;
  /** No board tag (an image of HaLowRouter 1.1.x or older). */
  untagged?: boolean;
  size?: number;
  seed?: number;
}

export function fakeImage(o: FakeImageOptions): Buffer {
  const size = o.size ?? 450_000;
  const b = Buffer.alloc(size);
  let x = (o.seed ?? 7) >>> 0;
  for (let i = 0; i < size; i++) {
    x = (Math.imul(x, 1103515245) + 12345) >>> 0;
    // no 'H' (0x48): the filler never starts a tag or a version text
    const v = (x >>> 16) & 0xff;
    b[i] = v === 0x48 ? 0x47 : v;
  }
  b[0] = 0xe9;
  b[1] = 0x07;
  b[2] = 0x02;
  b[3] = 0x3f;
  b.writeUInt32LE(0xabcd5432, 32);
  if (!o.untagged) b.write(`HLRBOARD=${o.board ?? "rc32"};HLRHALOW=${o.halow ?? (o.board && o.board !== "rc32" ? "morse" : "heltec")};\0`, 4096, "latin1");
  b.write(`\0HaLowRouter/${o.version}\0`, 8192, "latin1");
  return b;
}

/** A merged image (bootloader, partition table, application): the bootloader's header at 0, the partition table at 0x8000. */
export function fakeMergedImage(version: string): Buffer {
  const app = fakeImage({ version, size: 300_000 });
  const b = Buffer.concat([Buffer.alloc(0x10000, 0xff), app]);
  b[0] = 0xe9;
  b[1] = 0x04;
  b[0x8000] = 0xaa;
  b[0x8001] = 0x50;
  return b;
}
