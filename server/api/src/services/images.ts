/*
 * Firmware images on the server (Phase 3; shared/src/firmware.ts has the pure checks, API.md "Firmware images" the
 * routes): HaLowRouter application images kept in the database (firmware_images, migration 015), installed on units
 * as a signed upload (HaLowRouter 1.10 `caps.mgmt.ota`, MGMT.md §12) through the agent the unit is reached through:
 * - the server hands the agent the image in pieces (`node.blob.put`, in order, 192 KiB each), once per agent: a
 *   rollout reuses it for every unit behind that agent and drops it after (`node.blob.drop`);
 * - then `node.http` POST /api/ota?confirm_s=&sha256=&size= with `bodyBlob` and `X-HLR-Auth` signed with fields 5-7
 *   fixed (services/mgmt.ts signedCall `upload`); the unit checks the length and hash before it switches images;
 * - the new firmware boots on trial and is followed by the confirmer (or the rollout) as any firmware install.
 *
 * What the server knows an agent holds is kept per connection (a new connection: assume nothing), refreshed by every
 * use, and given up after 10 minutes (agents drop a blob 15 minutes after its last piece or use).
 */
import { createHash, randomBytes } from "node:crypto";
import {
  BLOB_MAX_HELD, BLOB_PIECE_BYTES, blobDropResultSchema, blobPutResultSchema, CAP_NODE_BLOB, IMAGE_BOARDS, IMAGE_MAX_BYTES, imageBoardProblem,
  imageHasVersion, inspectImage, releaseAssetName, type FirmwareImage, type ImageBoard,
} from "@segap/shared";
import type { AgentConnection, AgentHub } from "../agents/hub.js";
import type { KeyRing } from "../crypto.js";
import { iso, many, one, exec, type Queryable } from "../db.js";
import { badRequest, conflict, HttpError } from "../http.js";
import { mgmtCapsOf, mgmtState } from "./manage.js";
import { signedCall } from "./mgmt.js";
import type { NodeRow } from "./nodes.js";
import { chooseRoute } from "./routing.js";

type Log = { warn(o: unknown, msg?: string): void; info?(o: unknown, msg?: string): void };

/** An image's description without its bytes (what installs and rollouts need). */
export interface ImageMeta {
  id: string;
  filename: string;
  version: string;
  board: string;
  halow: string | null;
  tagged: boolean;
  size: number;
  sha256: string;
}

interface ImageRow extends ImageMeta {
  notes: string | null;
  source: "upload" | "github";
  source_url: string | null;
  created_at: Date;
  user_id: string | null;
  username: string | null;
  in_use: number;
}

/** Installs under way by hand (an image is not deleted meanwhile), by image id. */
const installing = new Map<string, number>();

/** Marks an install of [imageId] as under way while [fn] runs. */
export async function whileInstalling<T>(imageId: string, fn: () => Promise<T>): Promise<T> {
  installing.set(imageId, (installing.get(imageId) ?? 0) + 1);
  try {
    return await fn();
  } finally {
    const n = (installing.get(imageId) ?? 1) - 1;
    if (n > 0) installing.set(imageId, n);
    else installing.delete(imageId);
  }
}

const SELECT = `SELECT i.id, i.filename, i.version, i.board, i.halow, i.tagged, i.size, i.sha256, i.notes, i.source, i.source_url, i.created_at,
  i.user_id, u.username,
  (SELECT count(*)::int FROM node_jobs j WHERE j.kind = 'firmware' AND NOT j.settled AND j.params->>'imageId' = i.id::text) AS in_use
  FROM firmware_images i LEFT JOIN users u ON u.id = i.user_id`;

function toImage(r: ImageRow): FirmwareImage {
  return {
    id: r.id, filename: r.filename, version: r.version, board: r.board, halow: r.halow, tagged: r.tagged, size: r.size, sha256: r.sha256,
    notes: r.notes, source: r.source, sourceUrl: r.source_url, createdAt: iso(r.created_at)!,
    user: r.user_id ? { id: r.user_id, username: r.username ?? "?" } : null, inUse: r.in_use + (installing.get(r.id) ?? 0),
  };
}

export async function listImages(db: Queryable): Promise<FirmwareImage[]> {
  return (await many<ImageRow>(db, `${SELECT} ORDER BY i.created_at DESC, i.id`)).map(toImage);
}

export async function getImage(db: Queryable, id: string): Promise<FirmwareImage | null> {
  const r = await one<ImageRow>(db, `${SELECT} WHERE i.id = $1`, [id]);
  return r ? toImage(r) : null;
}

/** The image's description, or 404. */
export async function imageMeta(db: Queryable, id: string): Promise<ImageMeta> {
  const r = await one<ImageMeta>(db, "SELECT id, filename, version, board, halow, tagged, size, sha256 FROM firmware_images WHERE id = $1", [id]);
  if (!r) throw new HttpError(404, "not_found", "no such firmware image (it was deleted?)");
  return r;
}

/** The whole image (a download). */
export async function imageBytes(db: Queryable, id: string): Promise<Buffer | null> {
  return (await one<{ data: Buffer }>(db, "SELECT data FROM firmware_images WHERE id = $1", [id]))?.data ?? null;
}

/** [len] bytes of the image from [offset] (STORAGE EXTERNAL: only those chunks are read). */
async function imagePiece(db: Queryable, id: string, offset: number, len: number): Promise<Buffer> {
  const r = await one<{ piece: Buffer | null }>(db, "SELECT substring(data FROM $2::int FOR $3::int) AS piece FROM firmware_images WHERE id = $1", [id, offset + 1, len]);
  if (!r?.piece) throw new HttpError(404, "not_found", "the firmware image was deleted");
  return r.piece;
}

export interface StoreOptions {
  filename: string;
  version?: string | undefined;
  board?: ImageBoard | undefined;
  notes?: string | null | undefined;
  source: "upload" | "github";
  sourceUrl?: string | null;
  userId: string | null;
  /** A release asset: the SHA-256 its SHA256SUMS.txt names. */
  expectSha256?: string;
}

/**
 * Checks [data] (shared inspectImage: an ESP32 application image, its board tag, its version) against what the admin
 * said and stores it. 400 `invalid` for a file that is not a HaLowRouter application image, or a version or board that
 * does not match the image; 409 `conflict` when the same image (SHA-256) is stored already.
 */
export async function storeImage(db: Queryable, data: Buffer, o: StoreOptions): Promise<FirmwareImage> {
  if (!data.length) throw badRequest("no image: send the .bin file as the request body (application/octet-stream)");
  if (data.length > IMAGE_MAX_BYTES) throw new HttpError(413, "invalid", `the image is larger than ${IMAGE_MAX_BYTES / 1024 / 1024} MiB`);
  const info = inspectImage(data);
  if (info.problems.length) throw badRequest(`not a HaLowRouter application image: ${info.problems.join("; ")}`, info.problems);
  const sha256 = createHash("sha256").update(data).digest("hex");
  if (o.expectSha256 && sha256 !== o.expectSha256) throw new HttpError(502, "release_unavailable", `${o.filename}: its SHA-256 is not the one the release's SHA256SUMS.txt names`);
  let version = info.version;
  if (o.version) {
    if (!imageHasVersion(data, o.version)) {
      throw badRequest(`the image is not version ${o.version}${info.version ? ` (it says ${info.version})` : " (its own version text does not name it)"}`);
    }
    version = o.version;
  }
  if (!version) throw badRequest("the image does not say its version: give the version it runs");
  if (o.board && o.board !== info.board) {
    throw badRequest(info.tagged ? `the image is for the ${info.board} board, not ${o.board}` : `an image without a board tag is for the RC32 only, not ${o.board}`);
  }
  if (!info.board || !(IMAGE_BOARDS as readonly string[]).includes(info.board)) throw badRequest(`the image is for an unknown board (${info.board ?? "?"})`);
  const dup = await one<{ id: string; filename: string }>(db, "SELECT id, filename FROM firmware_images WHERE sha256 = $1", [sha256]);
  if (dup) throw conflict(`this image is stored already (${dup.filename})`, { imageId: dup.id });
  const row = await one<{ id: string }>(db,
    `INSERT INTO firmware_images (filename, version, board, halow, tagged, size, sha256, notes, source, source_url, data, user_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING id`,
    [o.filename, version, info.board, info.halow, info.tagged, data.length, sha256, o.notes?.trim() || null, o.source, o.sourceUrl ?? null, data, o.userId]);
  return (await getImage(db, row!.id))!;
}

/** Deletes an image; 409 while a running rollout or an install by hand uses it. */
export async function deleteImage(db: Queryable, id: string): Promise<void> {
  const img = await getImage(db, id);
  if (!img) throw new HttpError(404, "not_found", "no such firmware image");
  if (img.inUse) throw conflict("a running firmware rollout or an install uses this image: wait until it is over");
  await exec(db, "DELETE FROM firmware_images WHERE id = $1", [id]);
}

/* ---------------------------------------------------------------- import from a HaLowRouter release */

/** Where HaLowRouter's release assets are: `<base>/v<version>/<asset>`. */
export const DEFAULT_RELEASES_URL = "https://github.com/oshri-almog/HaLowRouter/releases/download";

export async function fetchLimited(url: string, max: number, timeoutMs: number): Promise<Buffer | null> {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ac.signal, redirect: "follow", headers: { "user-agent": "segap-mgmt" } });
    if (res.status === 404) return null;
    if (!res.ok) throw new HttpError(502, "release_unavailable", `${url} answered ${res.status}`);
    const len = Number(res.headers.get("content-length") ?? "0");
    if (len > max) throw new HttpError(502, "release_unavailable", `${url} is larger than ${max} bytes`);
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const c of res.body as unknown as AsyncIterable<Uint8Array>) {
      total += c.length;
      if (total > max) {
        ac.abort();
        throw new HttpError(502, "release_unavailable", `${url} is larger than ${max} bytes`);
      }
      chunks.push(Buffer.from(c));
    }
    return Buffer.concat(chunks);
  } catch (e) {
    if (e instanceof HttpError) throw e;
    throw new HttpError(502, "release_unavailable", `${url} could not be downloaded: ${(e as Error).message}`);
  } finally {
    clearTimeout(t);
  }
}

/** The `<sha256> *<name>` lines of a SHA256SUMS.txt, by name. */
export function parseSums(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    const m = /^([0-9a-fA-F]{64})\s+[ *]?(.+?)\s*$/.exec(line);
    if (m) out.set(m[2]!, m[1]!.toLowerCase());
  }
  return out;
}

/**
 * Imports release [version]'s images for [boards]: SHA256SUMS.txt first, then each board's asset, each checked against
 * it and as an upload is (shared inspectImage), then stored (source `github`). All or nothing: an asset whose hash or
 * content does not check out stores none (502 release_unavailable, 400 invalid). A board without an asset in the
 * release, or whose image is stored already, is skipped.
 */
export async function importRelease(db: Queryable, base: string, version: string, boards: ImageBoard[], userId: string | null, notes?: string):
  Promise<{ images: FirmwareImage[]; skipped: { board: ImageBoard; reason: string }[] }> {
  const root = `${base.replace(/\/+$/, "")}/v${encodeURIComponent(version)}`;
  const sumsBytes = await fetchLimited(`${root}/SHA256SUMS.txt`, 64 * 1024, 30_000);
  if (!sumsBytes) throw new HttpError(502, "release_unavailable", `HaLowRouter release v${version} has no SHA256SUMS.txt (no such release?)`);
  const sums = parseSums(sumsBytes.toString("utf8"));
  const skipped: { board: ImageBoard; reason: string }[] = [];
  const fetched: { board: ImageBoard; asset: string; url: string; data: Buffer; sha: string }[] = [];
  for (const board of [...new Set(boards)]) {
    const asset = releaseAssetName(board, version);
    const sha = sums.get(asset);
    if (!sha) {
      skipped.push({ board, reason: `the release has no ${asset}` });
      continue;
    }
    const known = await one<{ filename: string }>(db, "SELECT filename FROM firmware_images WHERE sha256 = $1", [sha]);
    if (known) {
      skipped.push({ board, reason: `stored already (${known.filename})` });
      continue;
    }
    const url = `${root}/${asset}`;
    const data = await fetchLimited(url, IMAGE_MAX_BYTES, 180_000);
    if (!data) throw new HttpError(502, "release_unavailable", `the release lists ${asset} but it could not be downloaded (404)`);
    if (createHash("sha256").update(data).digest("hex") !== sha) {
      throw new HttpError(502, "release_unavailable", `${asset}: its SHA-256 is not the one the release's SHA256SUMS.txt names: nothing was imported`);
    }
    const info = inspectImage(data);
    if (info.problems.length) throw badRequest(`${asset} is not a HaLowRouter application image: ${info.problems.join("; ")}; nothing was imported`, info.problems);
    if (info.board !== board) throw badRequest(`${asset} is tagged for the ${info.board ?? "?"} board, not ${board}: nothing was imported`);
    fetched.push({ board, asset, url, data, sha });
  }
  const images: FirmwareImage[] = [];
  for (const f of fetched) {
    images.push(await storeImage(db, f.data, { filename: f.asset, version, board: f.board, notes: notes ?? `HaLowRouter v${version} release`, source: "github",
      sourceUrl: f.url, userId, expectSha256: f.sha }));
  }
  return { images, skipped };
}

/* ---------------------------------------------------------------- what a unit and its agent need */

/** Why an image can't go to a unit: its firmware (no signed uploads), its agent (no node.blob), its board. */
export interface ImageProblem {
  code: "node_fw_unsupported" | "agent_unsupported" | "image_board";
  message: string;
}

/**
 * Why image [img] can't be installed on unit [n] now ([] when it can), besides the usual signed-management checks:
 * its firmware takes signed uploads (HaLowRouter 1.10 `caps.mgmt.ota`), the agent it is reached through holds images
 * (`node.blob`), the image is for its board.
 */
export function imageProblemList(hub: AgentHub, n: NodeRow, img: Pick<ImageMeta, "board" | "halow" | "tagged">): ImageProblem[] {
  const out: ImageProblem[] = [];
  if (!mgmtCapsOf(n)?.ota) out.push({ code: "node_fw_unsupported", message: "its firmware takes no signed firmware upload (HaLowRouter 1.10 adds it)" });
  const conn = n.via_device_id ? hub.get(n.via_device_id) : undefined;
  if (conn && !conn.caps.includes(CAP_NODE_BLOB)) {
    out.push({ code: "agent_unsupported",
      message: `${n.via_device_name ?? "the phone"} (the phone or router it is reached through) can't hold firmware images from the server yet (no node.blob): update SegAP or segapd there` });
  }
  // its board as its status says (sys.board), else as its open GET /api/mgmt said
  const board = imageBoardProblem(img, { board: n.board ?? mgmtState(n).board ?? null });
  if (board) out.push({ code: "image_board", message: board });
  return out;
}

/** [imageProblemList] as text. */
export const imageProblems = (hub: AgentHub, n: NodeRow, img: Pick<ImageMeta, "board" | "halow" | "tagged">): string[] =>
  imageProblemList(hub, n, img).map((p) => p.message);

/* ---------------------------------------------------------------- blobs on the agents */

/** What the server put on each connection: blob id → the image's hash and when it was last put or used. */
const held = new WeakMap<AgentConnection, Map<string, { sha256: string; at: number }>>();
/** Agents drop a blob 15 minutes after its last piece or use: the server counts on it for 10. */
const BLOB_FRESH_MS = 10 * 60_000;
/** One transfer per (agent, blob) at a time. */
const transfers = new Map<string, Promise<void>>();

function heldOf(conn: AgentConnection) {
  let m = held.get(conn);
  if (!m) {
    m = new Map();
    held.set(conn, m);
  }
  return m;
}

/** A blob id for [img] (unique per use unless [tag] names one to share: a rollout's per agent). */
export function blobIdFor(img: Pick<ImageMeta, "sha256">, tag?: string): string {
  return `${tag ?? `fw${randomBytes(4).toString("hex")}`}-${img.sha256.slice(0, 12)}`;
}

/** What the agent said it received (the details of an `invalid` piece), or null. */
function receivedOf(e: unknown): number | null {
  const d = e instanceof HttpError ? (e.details as { details?: { received?: unknown } } | undefined)?.details : undefined;
  return typeof d?.received === "number" && Number.isInteger(d.received) && d.received >= 0 ? d.received : null;
}

/**
 * Makes sure agent [deviceId] holds image [img] as blob [blobId]: nothing to do when the server put it on this
 * connection less than 10 minutes ago (and it was used or put since), else the pieces in order (`node.blob.put`).
 * Throws 423 offline, 409 agent_unsupported (no node.blob), or what the agent refused.
 */
export function ensureBlob(db: Queryable, hub: AgentHub, deviceId: string, img: ImageMeta, blobId: string, log?: Log): Promise<void> {
  return ensureBytes(hub, deviceId, { ...img, piece: (offset, len) => imagePiece(db, img.id, offset, len) }, blobId, log);
}

/** An image to hand over, in pieces. */
export interface ImageBytes {
  size: number;
  sha256: string;
  piece(offset: number, len: number): Promise<Buffer>;
}

/** [ensureBlob] for an image from anywhere (a device's own firmware: routes/remote.ts). */
export async function ensureBytes(hub: AgentHub, deviceId: string, img: ImageBytes, blobId: string, log?: Log): Promise<void> {
  const key = `${deviceId}|${blobId}`;
  for (;;) {
    const busy = transfers.get(key);
    if (!busy) break;
    await busy.catch(() => {});
  }
  const p = putBlob(hub, deviceId, img, blobId, log);
  const tail = p.finally(() => {
    if (transfers.get(key) === tail) transfers.delete(key);
  });
  transfers.set(key, tail);
  return tail;
}

async function putBlob(hub: AgentHub, deviceId: string, img: ImageBytes, blobId: string, log?: Log): Promise<void> {
  const conn = hub.get(deviceId);
  if (!conn) throw new HttpError(423, "offline", "the phone (or router) the unit is reached through is not connected");
  if (!conn.caps.includes(CAP_NODE_BLOB)) {
    throw new HttpError(409, "agent_unsupported", "the phone (or router) the unit is reached through can't hold firmware images from the server yet (no node.blob): update SegAP or segapd there");
  }
  const mine = heldOf(conn);
  const h = mine.get(blobId);
  if (h && h.sha256 === img.sha256 && Date.now() - h.at < BLOB_FRESH_MS) return;
  if (h) await dropBlob(hub, deviceId, blobId);
  // an agent holds at most two: make room by dropping the one the server used least recently
  while (mine.size >= BLOB_MAX_HELD) {
    const oldest = [...mine.entries()].sort((a, b) => a[1].at - b[1].at)[0]!;
    await dropBlob(hub, deviceId, oldest[0]);
  }
  let offset = 0;
  let restarted = false;
  while (offset < img.size) {
    const len = Math.min(BLOB_PIECE_BYTES, img.size - offset);
    const data = await img.piece(offset, len);
    let r: { received: number; complete: boolean };
    try {
      r = blobPutResultSchema.parse(await hub.request(deviceId, "node.blob.put",
        { blobId, size: img.size, sha256: img.sha256, offset, data: data.toString("base64") }, 30_000));
    } catch (e) {
      const got = receivedOf(e);
      if (got !== null && !restarted) {
        // the agent holds another start of this blob (a put the server lost track of): start over
        restarted = true;
        log?.info?.({ deviceId, blobId, received: got }, "an agent held part of a blob already: sending it again");
        await dropBlob(hub, deviceId, blobId);
        offset = 0;
        continue;
      }
      throw new HttpError(e instanceof HttpError ? e.status : 502, e instanceof HttpError ? e.code : "device_error",
        `handing the firmware image to the phone (or router) failed at byte ${offset}: ${(e as Error).message}`, e instanceof HttpError ? e.details : undefined);
    }
    if (r.received !== offset + len) throw new HttpError(502, "device_error", `the phone (or router) counted ${r.received} bytes of the firmware image, not ${offset + len}`);
    offset = r.received;
    if (offset >= img.size && !r.complete) {
      throw new HttpError(502, "device_error", "the phone (or router) did not take the firmware image as complete (its SHA-256 did not match)");
    }
  }
  mine.set(blobId, { sha256: img.sha256, at: Date.now() });
}

/** The agent used blob [blobId] now (its 15 minutes start again). */
export function touchBlob(hub: AgentHub, deviceId: string, blobId: string): void {
  const conn = hub.get(deviceId);
  const h = conn ? held.get(conn)?.get(blobId) : undefined;
  if (h) h.at = Date.now();
}

/** The server forgets that the agent holds [blobId] (it said it does not: it restarted, or dropped it). */
export function forgetBlob(hub: AgentHub, deviceId: string, blobId: string): void {
  const conn = hub.get(deviceId);
  if (conn) held.get(conn)?.delete(blobId);
}

/** Drops blob [blobId] on agent [deviceId] (best effort: an agent drops it after 15 minutes or a restart anyway). */
export async function dropBlob(hub: AgentHub, deviceId: string, blobId: string): Promise<void> {
  const conn = hub.get(deviceId);
  if (conn) held.get(conn)?.delete(blobId);
  if (!conn || !conn.caps.includes(CAP_NODE_BLOB)) return;
  try {
    blobDropResultSchema.parse(await hub.request(deviceId, "node.blob.drop", { blobId }, 10_000));
  } catch {
    // gone already, or the agent went away: it drops it by itself
  }
}

/* ---------------------------------------------------------------- the signed upload */

/** How long the server waits for a unit's answer to a signed upload (an agent allows up to 300 s). */
export const IMAGE_UPLOAD_TIMEOUT_MS = 240_000;

export interface UploadContext {
  db: Queryable;
  ring: KeyRing;
  agents: AgentHub;
  log?: Log;
}

/**
 * Uploads image [img] to unit [n] (MGMT.md §12): the agent the call goes through gets the image first as blob [blobId]
 * (unless it holds it: a rollout's blob is shared by every unit behind its agent; [onAgent] hears which agent), a signed
 * read keeps a fresh nonce, then the signed POST /api/ota?confirm_s=&sha256=&size= with `bodyBlob`. An agent that refuses
 * the call before sending it (`invalid`: it no longer holds the image, it restarted) gets the image again, once.
 * Returns the unit's own signed answer and the agent it went through.
 */
export async function uploadImage(c: UploadContext, n: NodeRow, img: ImageMeta, o: { confirmS: number; blobId: string; onAgent?: (deviceId: string) => Promise<void> }):
  Promise<{ status: number; json: Record<string, unknown>; deviceId: string }> {
  let used = "";
  const ensure = async (deviceId: string) => {
    used = deviceId;
    await o.onAgent?.(deviceId);
    await ensureBlob(c.db, c.agents, deviceId, img, o.blobId, c.log);
  };
  // the image on the agent before the unit's nonce is taken
  await ensure((await chooseRoute(c.db, c.agents, n)).route.deviceId);
  const query = { size: String(img.size), sha256: img.sha256, confirm_s: String(o.confirmS) };
  const upload = { blobId: o.blobId, sha256: img.sha256, size: img.size, filename: img.filename, ensure };
  for (let attempt = 0; ; attempt++) {
    // a signed read right before the upload keeps a fresh nonce (also through a tunnel, where an unknown one costs a request)
    await signedCall(c.db, c.ring, c.agents, n, { method: "GET", path: "/api/fwup", timeoutMs: 8_000 }, c.log).catch(() => null);
    try {
      const r = await signedCall(c.db, c.ring, c.agents, n, { method: "POST", path: "/api/ota", query, timeoutMs: IMAGE_UPLOAD_TIMEOUT_MS, upload }, c.log);
      touchBlob(c.agents, used, o.blobId);
      return { status: r.status, json: (r.json && typeof r.json === "object" ? r.json : {}) as Record<string, unknown>, deviceId: used };
    } catch (e) {
      if (attempt === 0 && e instanceof HttpError && e.status === 400 && e.code === "invalid" && used) {
        forgetBlob(c.agents, used, o.blobId);
        continue;
      }
      // the answer may be all that was lost: a unit that took the image restarts onto it right after answering, and
      // over a slow path the answer can miss the agent (it sees the connection cut). Nothing is on trial before an
      // upload (the install is refused otherwise): the image on trial afterwards means the unit took it
      if (e instanceof HttpError && e.status !== 400 && e.status !== 409 && (await tookImage(c, n, img))) {
        touchBlob(c.agents, used, o.blobId);
        c.log?.warn?.({ nodeId: n.id, err: e.message }, "a unit took an image but its answer was lost: it runs it on trial");
        return { status: 200, json: { ok: true, msg: "firmware updated (its answer was lost on the way: the unit runs it on trial)", reboot: true, recovered: true }, deviceId: used };
      }
      throw e;
    }
  }
}

/** How long, and how often, the server asks a unit whether it took an image whose answer was lost. */
export const TOOK_IMAGE_WAIT = { totalMs: 120_000, everyMs: 5_000 };

/** Whether unit [n] runs [img]'s version on trial now (its answer to the upload was lost): asked until it answers so, or the wait ends. */
async function tookImage(c: UploadContext, n: NodeRow, img: ImageMeta): Promise<boolean> {
  const until = Date.now() + TOOK_IMAGE_WAIT.totalMs;
  while (Date.now() < until) {
    await new Promise((r) => setTimeout(r, TOOK_IMAGE_WAIT.everyMs));
    try {
      const r = await signedCall(c.db, c.ring, c.agents, n, { method: "GET", path: "/api/fwup", timeoutMs: 8_000 }, c.log);
      const j = (r.json && typeof r.json === "object" ? r.json : {}) as Record<string, unknown>;
      if (r.status === 200 && j["pending_verify"] === true && j["installed"] === img.version) return true;
    } catch {
      // restarting: asked again
    }
  }
  return false;
}

/** The unit's refusal of an upload as an error (its own words), or null when it took the image. */
export function uploadRefusal(r: { status: number; json: Record<string, unknown> }): HttpError | null {
  if (r.status < 300 && r.json["ok"] !== false) return null;
  const error = typeof r.json["error"] === "string" ? r.json["error"] : "";
  const why = [error, typeof r.json["msg"] === "string" ? r.json["msg"] : ""].filter(Boolean).join(": ");
  if (r.status === 409) {
    // a change waiting for its confirm, a firmware on trial (MGMT.md §8, §9), an online update under way
    const pending = error === "pending_confirm" || error === "fw_pending_verify";
    return new HttpError(409, pending ? "node_pending_confirm" : "conflict", `the unit refused the image now${why ? `: ${why}` : ""}`);
  }
  return new HttpError(502, "device_error", `the unit refused the image (${r.status})${why ? `: ${why}` : ""}; nothing was switched`);
}
