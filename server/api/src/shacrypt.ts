/*
 * SHA-512-crypt ("$6$", Ulrich Drepper's "Unix crypt using SHA-256 and SHA-512"), the strongest password format of Linux
 * that Node's crypto can make, in a worker thread: one hash is thousands of SHA-512 rounds and would hold up the server.
 *
 * This file is also the worker's own program, so it imports nothing but Node's modules and uses only types a Node that
 * strips types can drop (tests and `npm run dev` run the .ts file itself).
 */
import { createHash, randomInt } from "node:crypto";
import { fileURLToPath } from "node:url";
import { parentPort, Worker, workerData } from "node:worker_threads";

const B64 = "./0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const ROUNDS_MIN = 1_000;
const ROUNDS_MAX = 999_999_999;
const SALT_MAX = 16;

const sha512 = (...parts: Buffer[]) => {
  const h = createHash("sha512");
  for (const p of parts) h.update(p);
  return h.digest();
};

/** [src] repeated to [len] bytes. */
function repeat(src: Buffer, len: number): Buffer {
  const out = Buffer.alloc(len);
  for (let i = 0; i < len; i += src.length) src.copy(out, i, 0, Math.min(src.length, len - i));
  return out;
}

/** crypt(3)'s own base64 of a SHA-512 digest: 86 characters, its bytes in the order the format prescribes. */
function encode(d: Buffer): string {
  let out = "";
  const put = (b2: number, b1: number, b0: number, n: number) => {
    let w = (b2 << 16) | (b1 << 8) | b0;
    for (let i = 0; i < n; i++, w >>= 6) out += B64[w & 0x3f];
  };
  let [a, b, c] = [0, 21, 42];
  for (let i = 0; i < 21; i++) {
    put(d[a]!, d[b]!, d[c]!, 4);
    [a, b, c] = [b + 1, c + 1, a + 1];
  }
  put(0, 0, d[63]!, 2);
  return out;
}

/** crypt(3) of [password] with [salt] (its first 16 characters) and [rounds]; written with `rounds=` always. */
export function sha512crypt(password: string, salt: string, rounds: number): string {
  const p = Buffer.from(password, "utf8");
  const s = Buffer.from(salt, "utf8").subarray(0, SALT_MAX);
  const n = Math.min(ROUNDS_MAX, Math.max(ROUNDS_MIN, rounds));

  const b = sha512(p, s, p);
  const first: Buffer[] = [p, s, repeat(b, p.length)];
  for (let len = p.length; len > 0; len >>= 1) first.push(len & 1 ? b : p);
  let digest = sha512(...first);

  const pBytes = repeat(sha512(...Array.from({ length: p.length }, () => p)), p.length);
  const sBytes = repeat(sha512(...Array.from({ length: 16 + digest[0]! }, () => s)), s.length);

  for (let i = 0; i < n; i++) {
    const h = createHash("sha512");
    h.update(i & 1 ? pBytes : digest);
    if (i % 3) h.update(sBytes);
    if (i % 7) h.update(pBytes);
    h.update(i & 1 ? digest : pBytes);
    digest = h.digest();
  }
  return `$6$rounds=${n}$${s.toString("utf8")}$${encode(digest)}`;
}

/** A new salt: 16 random characters (96 bits). */
export function newSalt(): string {
  let s = "";
  for (let i = 0; i < SALT_MAX; i++) s += B64[randomInt(64)];
  return s;
}

/* ---------------------------------------------------------------- the worker */

const WORKER_MARK = "segap-shacrypt";
interface Job { id: number; password: string; salt: string; rounds: number }
interface Done { id: number; hash?: string }

if (parentPort && workerData === WORKER_MARK) {
  const port = parentPort;
  port.on("message", (j: Job) => {
    let out: Done = { id: j.id };
    try {
      out = { id: j.id, hash: sha512crypt(j.password, j.salt, j.rounds) };
    } catch {
      // answered without a hash; never the reason, which could quote the password
    }
    port.postMessage(out);
  });
}

/** Makes hashes one after the other in a worker of its own, started at the first and ended after [idleMs] without work. */
export class ShaCryptWorker {
  private worker: Worker | null = null;
  private jobs = new Map<number, { resolve: (hash: string) => void; reject: (e: Error) => void }>();
  private seq = 0;
  private idle: NodeJS.Timeout | null = null;
  private idleMs: number;

  constructor(idleMs = 60_000) {
    this.idleMs = idleMs;
  }

  hash(password: string, rounds: number): Promise<string> {
    if (this.idle) clearTimeout(this.idle);
    this.idle = null;
    const w = this.worker ?? this.start();
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.jobs.set(id, { resolve, reject });
      const job: Job = { id, password, salt: newSalt(), rounds };
      w.postMessage(job);
    });
  }

  private start(): Worker {
    const file = fileURLToPath(import.meta.url);
    const w = new Worker(file, { workerData: WORKER_MARK, execArgv: file.endsWith(".ts") ? ["--experimental-strip-types", "--no-warnings"] : [] });
    this.worker = w;
    // a hash being made never keeps the server from stopping
    w.unref();
    w.on("message", (d: Done) => {
      if (this.worker !== w) return;
      const j = this.jobs.get(d.id);
      this.jobs.delete(d.id);
      if (d.hash) j?.resolve(d.hash);
      else j?.reject(new Error("the password hash could not be made"));
      if (!this.jobs.size) {
        this.idle = setTimeout(() => this.stop(), this.idleMs);
        this.idle.unref();
      }
    });
    const gone = () => {
      if (this.worker === w) this.drop();
    };
    w.on("error", gone);
    w.on("exit", gone);
    return w;
  }

  /** Ends the worker. The next hash() starts another one, also while this one is still ending. */
  stop(): void {
    void this.drop()?.terminate();
  }

  /** Lets go of the worker at once and answers what it still owed. */
  private drop(): Worker | null {
    if (this.idle) clearTimeout(this.idle);
    this.idle = null;
    const w = this.worker;
    this.worker = null;
    for (const j of this.jobs.values()) j.reject(new Error("the password hash worker stopped"));
    this.jobs.clear();
    return w;
  }
}
