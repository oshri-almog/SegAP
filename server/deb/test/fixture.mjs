// The first step of fixture.sh: two made-up keys, and values encrypted with them as api/src/crypto.ts does it.
import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";

const out = process.argv[2];
mkdirSync(out, { recursive: true });
const [now, old] = [randomBytes(32), randomBytes(32)];
const enc = (key, text) => {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key, iv);
  const ct = Buffer.concat([c.update(text, "utf8"), c.final()]);
  return ["v1", createHash("sha256").update(key).digest("hex").slice(0, 8), ...[iv, c.getAuthTag(), ct].map((b) => b.toString("base64url"))].join(":");
};
writeFileSync(`${out}/secret.env`, `MGMT_SECRET_KEY=${now.toString("base64")}\nMGMT_SECRET_KEYS_OLD=${old.toString("base64")}\n`);
writeFileSync(`${out}/values.sql`, [1, 2, 3, 4, 5, 6].map((n) => `insert into sites (name, notes) values ('old ${n}', '${enc(n % 2 ? now : old, `made-up ${n}`)}');`).join("\n") + "\n");
