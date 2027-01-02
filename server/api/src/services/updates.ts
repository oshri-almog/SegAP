/*
 * Firmware for SegAP's ESP32 devices (0.4, cap `updates`; API.md "Firmware for ESP32 devices", PROTOCOL.md "ESP32 devices (0.4)"):
 * - the files the server keeps (segap_images, migration 024): uploaded by an admin, or taken from SegAP's releases on GitHub, each
 *   checked against the release's SHA256SUMS. A file says itself which board and chip revision, or which radio chip, it is for;
 * - what a device is offered (`updates.offer`): only what its own `updates.look` fits. The device decides whether it takes it;
 * - handing a file over when the device asks for it (`updates.wanted`): in pieces as any blob, then `updates.image`. The device
 *   takes it only while its user allows firmware from this server, and only the file it asked for;
 * - the fleet's default for automatic updates, written into the configuration of devices that have none.
 */
import { createHash } from "node:crypto";
import {
  CAP_UPDATES, IMAGE_MAX_BYTES, inspectSegapFile, localTime, segapUpdateSettingsSchema, segapVersionCmp, updatesLookSchema, updatesWantedSchema, type RadioChip,
  type SegapImage, type SegapImportResult, type SegapRelease, type SegapUpdateSettings, type UpdateDefaultResult, type UpdatesImage, type UpdatesLook,
  type UpdatesOffer, type UpdateWhat,
} from "@segap/shared";
import type { AgentConnection } from "../agents/hub.js";
import { audit } from "../audit.js";
import type { Ctx } from "../context.js";
import { decryptSecrets, SEGAP_SECRET_PATHS } from "../crypto.js";
import { exec, iso, many, one, type Queryable } from "../db.js";
import { badRequest, conflict, HttpError, notFound } from "../http.js";
import { latestRow, pushDeviceConfig } from "./configs.js";
import { getDeviceRow } from "./devices.js";
import { blobIdFor, dropBlob, ensureBytes, fetchLimited, parseSums } from "./images.js";

/* ---------------------------------------------------------------- settings */

const SETTINGS_KEY = "segap-updates";
const ownZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";

export async function updateSettings(db: Queryable): Promise<SegapUpdateSettings> {
  const row = await one<{ value: unknown }>(db, "SELECT value FROM settings WHERE key = $1", [SETTINGS_KEY]);
  const r = segapUpdateSettingsSchema.safeParse(row?.value);
  return r.success ? r.data : { offer: "newest", version: null, timezone: ownZone(), defaults: null };
}

export async function saveUpdateSettings(db: Queryable, s: SegapUpdateSettings): Promise<void> {
  await exec(db, "INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value", [SETTINGS_KEY, JSON.stringify(s)]);
}

/** How far the wall clock of [tz] is ahead of UTC at [t], in minutes. */
export function utcOffsetMin(tz: string, t: Date): number {
  const [here, utc] = [localTime(tz, t), localTime("UTC", t)];
  const days = (here.dow - utc.dow + 7) % 7; // 0, 1 or 6
  return (days === 6 ? -1 : days) * 1440 + here.minutes - utc.minutes;
}

/* ---------------------------------------------------------------- the files */

interface ImageRow {
  id: string;
  kind: UpdateWhat;
  filename: string;
  version: string;
  board: string | null;
  project: string | null;
  chip: RadioChip | null;
  build: number | null;
  test: boolean;
  size: number;
  sha256: string;
  notes: string | null;
  source: "upload" | "github";
  source_url: string | null;
  created_at: Date;
  user_id: string | null;
  username?: string | null;
}

// without `data`
const SELECT = `SELECT i.id, i.kind, i.filename, i.version, i.board, i.project, i.chip, i.build, i.test, i.size, i.sha256, i.notes, i.source, i.source_url,
  i.created_at, i.user_id, u.username FROM segap_images i LEFT JOIN users u ON u.id = i.user_id`;

const toImage = (r: ImageRow): SegapImage => ({
  id: r.id, kind: r.kind, filename: r.filename, version: r.version, board: r.board, project: r.project, chip: r.chip, build: r.build, test: r.test, size: r.size,
  sha256: r.sha256, notes: r.notes, source: r.source, sourceUrl: r.source_url, createdAt: iso(r.created_at)!,
  user: r.user_id ? { id: r.user_id, username: r.username ?? "?" } : null,
});

export async function listSegapImages(db: Queryable): Promise<SegapImage[]> {
  return (await many<ImageRow>(db, `${SELECT} ORDER BY i.created_at DESC, i.id`)).map(toImage);
}

export async function getSegapImage(db: Queryable, id: string): Promise<SegapImage> {
  const r = await one<ImageRow>(db, `${SELECT} WHERE i.id = $1`, [id]);
  if (!r) throw notFound("no such file (it was deleted?)");
  return toImage(r);
}

export interface StoreSegap { filename: string; test: boolean; notes?: string | null | undefined; source: "upload" | "github"; sourceUrl?: string | null; userId: string | null }

/** Checks [data] and stores it. 400 `invalid`: not a file for these devices, or it doesn't say for which; 409: stored already. */
export async function storeSegapImage(db: Queryable, data: Buffer, o: StoreSegap): Promise<SegapImage> {
  if (!data.length) throw badRequest("no file: send it as the request body (application/octet-stream)");
  if (data.length > IMAGE_MAX_BYTES) throw new HttpError(413, "invalid", `the file is larger than ${IMAGE_MAX_BYTES / 1024 / 1024} MiB`);
  const f = inspectSegapFile(data, o.filename);
  if (f.problems.length) throw badRequest(f.problems.join("; "), f.problems);
  if (f.kind === "radio" && createHash("sha256").update(data.subarray(f.imageAt)).digest("hex") !== f.imageSha) {
    throw badRequest("the file for the radio is damaged: its SHA-256 is wrong");
  }
  const sha256 = createHash("sha256").update(data).digest("hex");
  const dup = await one<{ id: string; filename: string }>(db, "SELECT id, filename FROM segap_images WHERE sha256 = $1", [sha256]);
  if (dup) throw conflict(`this file is stored already (${dup.filename})`, { imageId: dup.id });
  const dev = f.kind === "device" ? f : null;
  const radio = f.kind === "radio" ? f : null;
  const row = await one<{ id: string }>(db,
    `INSERT INTO segap_images (kind, filename, version, board, project, chip, build, test, size, sha256, notes, source, source_url, data, user_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15) RETURNING id`,
    [f.kind, o.filename, f.version, dev?.board ?? null, dev?.project ?? null, radio?.chip ?? null, radio?.build ?? null, dev !== null && o.test, data.length, sha256,
      o.notes?.trim() || null, o.source, o.sourceUrl ?? null, data, o.userId]);
  return getSegapImage(db, row!.id);
}

/* ---------------------------------------------------------------- SegAP's releases on GitHub */

/** GitHub's list of releases: those for the ESP32 have the tag esp32-v<version>. */
export const SEGAP_RELEASES_URL = "https://api.github.com/repos/oshri-almog/SegAP/releases";
const LIST_MAX = 8 * 1024 * 1024;
/** GitHub answers 60 questions an hour without a login. */
const LIST_KEEP_MS = 60_000;

interface Release extends SegapRelease { files: Map<string, string> }
let listed: { url: string; at: number; releases: Release[] } | null = null;

const BOARD_FILE = /^segap_(\d+\.\d+\.\d+-\d+)_([a-z0-9-]{1,32}-rev[13])\.bin$/;
const RADIO_FILE = /^segap-radio_(\d{1,5})_(esp32c5|esp32c6)\.bin$/;

async function releases(url: string): Promise<Release[]> {
  if (listed && listed.url === url && Date.now() - listed.at < LIST_KEEP_MS) return listed.releases;
  const body = await fetchLimited(`${url}?per_page=100`, LIST_MAX, 30_000);
  let json: unknown;
  try {
    json = JSON.parse(body?.toString("utf8") ?? "");
  } catch {
    json = null;
  }
  if (!Array.isArray(json)) throw new HttpError(502, "release_unavailable", "GitHub's list of releases can't be read");
  const out: Release[] = [];
  for (const r of json as Record<string, unknown>[]) {
    const version = /^esp32-v(\d{1,3}\.\d{1,3}\.\d{1,3}-\d{1,3})$/.exec(String(r["tag_name"]))?.[1];
    if (!version || r["draft"] === true) continue;
    const files = new Map<string, string>();
    for (const a of (Array.isArray(r["assets"]) ? r["assets"] : []) as Record<string, unknown>[]) {
      if (typeof a["name"] === "string" && typeof a["browser_download_url"] === "string") files.set(a["name"], a["browser_download_url"]);
    }
    const names = [...files.keys()];
    const url_ = String(r["html_url"] ?? "");
    out.push({
      version, name: String(r["name"] || `SegAP ${version}`).slice(0, 200), test: r["prerelease"] === true, published: typeof r["published_at"] === "string" ? r["published_at"] : null,
      url: url_.startsWith("https://github.com/") ? url_ : null, files,
      boards: names.flatMap((n) => { const m = BOARD_FILE.exec(n); return m && m[1] === version ? [m[2]!] : []; }).sort(),
      radios: names.flatMap((n) => { const m = RADIO_FILE.exec(n); return m ? [m[2] as RadioChip] : []; }).sort(),
    });
  }
  out.sort((a, b) => segapVersionCmp(b.version, a.version));
  listed = { url, at: Date.now(), releases: out };
  return out;
}

export async function listSegapReleases(url = SEGAP_RELEASES_URL): Promise<SegapRelease[]> {
  return (await releases(url)).map(({ files: _files, ...r }) => r);
}

/**
 * Stores a release's firmware for [boards] and its files for radios, each checked against the release's SHA256SUMS and as an upload is. A file
 * whose hash is wrong ends it (502); one that is stored already, or isn't what its name says, is skipped with the reason.
 */
export async function importSegapRelease(db: Queryable, version: string, boards: string[], userId: string | null, url = SEGAP_RELEASES_URL): Promise<SegapImportResult> {
  const rel = (await releases(url)).find((r) => r.version === version);
  if (!rel) throw new HttpError(502, "release_unavailable", `SegAP has no release esp32-v${version}`);
  const sumsUrl = rel.files.get("SHA256SUMS");
  const sumsBytes = sumsUrl ? await fetchLimited(sumsUrl, 64 * 1024, 30_000) : null;
  if (!sumsBytes) throw new HttpError(502, "release_unavailable", `the release esp32-v${version} has no SHA256SUMS`);
  const sums = parseSums(sumsBytes.toString("utf8"));
  const out: SegapImportResult = { images: [], skipped: [] };
  const wanted = [...new Set(boards)].map((b) => `segap_${version}_${b}.bin`);
  for (const file of [...wanted, ...[...rel.files.keys()].filter((n) => RADIO_FILE.test(n))]) {
    const skip = (reason: string) => out.skipped.push({ file, reason });
    const from = rel.files.get(file);
    const sha = sums.get(file);
    if (!from || !sha) {
      skip(from ? "the release's SHA256SUMS doesn't name it" : "the release has no such file");
      continue;
    }
    if (await one(db, "SELECT 1 FROM segap_images WHERE sha256 = $1", [sha])) {
      skip("stored already");
      continue;
    }
    const data = await fetchLimited(from, IMAGE_MAX_BYTES, 180_000);
    if (!data) throw new HttpError(502, "release_unavailable", `${file} could not be downloaded (404)`);
    if (createHash("sha256").update(data).digest("hex") !== sha) throw new HttpError(502, "release_unavailable", `${file}: its SHA-256 is not the one the release's SHA256SUMS names`);
    const info = inspectSegapFile(data, file);
    const radio = RADIO_FILE.exec(file);
    const asNamed = info.kind === "radio" ? !!radio && info.chip === radio[2] && info.build === Number(radio[1]) : !radio && info.version === version;
    if (!info.problems.length && !asNamed) {
      skip("it isn't what its name says");
      continue;
    }
    try {
      out.images.push(await storeSegapImage(db, data, { filename: file, test: rel.test, source: "github", sourceUrl: rel.url, userId }));
    } catch (e) {
      if (!(e instanceof HttpError)) throw e;
      skip(e.message);
    }
  }
  return out;
}

/* ---------------------------------------------------------------- what a device is offered */

/** What is known of a connection that has looked: gone with it. */
interface Session { look: UpdatesLook; offer: UpdatesOffer | null }
const sessions = new WeakMap<AgentConnection, Session>();
/** Connections a file is on its way over. Not the device: after a lost connection it asks again at once, while the old hand-over still fails. */
const handing = new WeakSet<AgentConnection>();

/**
 * The files for a device out of [rows]. "newest" means: the newest that the device takes by itself, and a newer test version only when there is
 * no such one that is newer than what it runs (somebody there can still install it by hand).
 */
export function chooseFiles(rows: readonly SegapImage[], look: UpdatesLook, s: Pick<SegapUpdateSettings, "offer" | "version">): { device: SegapImage | null; radio: SegapImage | null; reason?: string } {
  const mine = rows.filter((r) => r.kind === "device" && r.board === look.board && r.project === look.project).sort((a, b) => segapVersionCmp(b.version, a.version) || (a.createdAt < b.createdAt ? 1 : -1));
  const radio = rows.filter((r) => r.kind === "radio" && !!look.radio && r.chip === look.radio.chip).sort((a, b) => b.build! - a.build! || (a.createdAt < b.createdAt ? 1 : -1))[0] ?? null;
  const releases = mine.filter((r) => !r.test);
  let device: SegapImage | undefined;
  if (s.offer === "fixed") device = mine.find((r) => r.version === s.version);
  else if (s.offer === "release") device = releases[0];
  else device = !look.test && releases[0] && segapVersionCmp(releases[0].version, look.version) > 0 ? releases[0] : mine[0];
  if (device) return { device, radio };
  const what = look.project === "segap" ? "SegAP" : look.project;
  return { device: null, radio, reason: mine.length ? (s.offer === "fixed" ? `This server offers ${what} ${s.version}, and doesn't have it for ${look.board}` : `This server has only test versions for ${look.board}`)
    : `This server has no firmware of ${what} for ${look.board}` };
}

async function offerFor(ctx: Ctx, look: UpdatesLook): Promise<UpdatesOffer> {
  const s = await updateSettings(ctx.db);
  const rows = (await many<ImageRow>(ctx.db, `${SELECT} WHERE i.board = $1 OR i.chip = $2`, [look.board, look.radio?.chip ?? null])).map(toImage);
  const { device: d, radio: r, reason } = chooseFiles(rows, look, s);
  return {
    device: d && { version: d.version, sha256: d.sha256, size: d.size, test: d.test, ...(d.notes ? { notes: d.notes.slice(0, 300) } : {}) },
    radio: r && { build: r.build!, version: r.version, sha256: r.sha256, size: r.size },
    ...(reason ? { reason } : {}), utcOffsetMin: utcOffsetMin(s.timezone, ctx.now?.() ?? new Date()),
  };
}

async function sendOffer(ctx: Ctx, conn: AgentConnection, s: Session, always: boolean): Promise<void> {
  const offer = await offerFor(ctx, s.look);
  if (!always && JSON.stringify(offer) === JSON.stringify(s.offer)) return;
  s.offer = offer;
  await conn.request("updates.offer", { ...offer }, 15_000);
}

/** evt `updates.look`: after each welcome, and when somebody looks at the device. */
export async function onUpdatesLook(ctx: Ctx, conn: AgentConnection, data: unknown): Promise<void> {
  const r = updatesLookSchema.safeParse(data);
  if (!r.success || !conn.caps.includes(CAP_UPDATES)) return;
  const s: Session = { look: r.data, offer: null };
  sessions.set(conn, s);
  await sendOffer(ctx, conn, s, true);
}

/** The files, the settings or the clock have changed: every connected device whose offer is another one now hears it. */
export async function offerAgain(ctx: Ctx): Promise<void> {
  await Promise.all(ctx.agents.onlineIds().map(async (id) => {
    const conn = ctx.agents.get(id);
    const s = conn && sessions.get(conn);
    if (!s) return;
    await sendOffer(ctx, conn, s, false).catch((e) => ctx.log.warn({ deviceId: id, message: (e as Error).message }, "a device didn't take the offer of firmware"));
  }));
}

/** Boards of connected devices, and of those that said theirs in their last report. */
export async function fleetBoards(ctx: Ctx): Promise<string[]> {
  const rows = await many<{ b: string }>(ctx.db,
    "SELECT DISTINCT last_tel->'router'->'update'->>'board' AS b FROM devices WHERE deleted_at IS NULL AND last_tel->'router'->'update'->>'board' IS NOT NULL");
  const live = ctx.agents.onlineIds().flatMap((id) => sessions.get(ctx.agents.get(id)!)?.look.board ?? []);
  return [...new Set([...rows.map((r) => r.b), ...live])].sort();
}

/** evt `updates.wanted`: the device (by itself, or somebody there or here) wants what it was offered. */
export async function onUpdatesWanted(ctx: Ctx, conn: AgentConnection, data: unknown): Promise<void> {
  const r = updatesWantedSchema.safeParse(data);
  if (!r.success || !conn.caps.includes(CAP_UPDATES)) return;
  const { what, sha256, automatic } = r.data;
  const id = conn.deviceId;
  const answer = (a: UpdatesImage, ms: number) => conn.request("updates.image", { ...a }, ms);
  const refuse = (error: string) => answer({ what, error }, 15_000).catch(() => undefined);
  if (sessions.get(conn)?.offer?.[what]?.sha256 !== sha256) return void (await refuse("This server doesn't offer that file any more: look for updates again"));
  if (handing.has(conn)) return void (await refuse("A file is on its way to this device already"));
  handing.add(conn);
  const d = await getDeviceRow(ctx.db, id);
  const name = d?.name ?? id;
  let done = "";
  let failed: string | null = null;
  let img: SegapImage | null = null;
  try {
    const row = await one<ImageRow>(ctx.db, `${SELECT} WHERE i.sha256 = $1`, [sha256]);
    if (!row) return void (await refuse("This server doesn't have that file any more: look for updates again"));
    const file = (img = toImage(row));
    done = what === "device" ? `SegAP ${d?.app_version ?? "?"} → ${file.version}` : `firmware ${file.version} build ${file.build} for its radio`;
    const blobId = blobIdFor(file, "upd");
    try {
      await ensureBytes(ctx.agents, id, {
        size: file.size, sha256, piece: async (at, n) => {
          const p = await one<{ piece: Buffer }>(ctx.db, "SELECT substring(data FROM $2::int FOR $3::int) AS piece FROM segap_images WHERE id = $1", [file.id, at + 1, n]);
          if (!p) throw new HttpError(404, "not_found", "the file was deleted");
          return p.piece;
        },
      }, blobId, ctx.log);
    } catch (e) {
      failed = (e as Error).message;
      // not awaited: a lost connection never answers
      void refuse(`The server couldn't hand the file over: ${failed}`.slice(0, 200));
      return;
    }
    try {
      await answer({ what, blobId, size: file.size, sha256, ...(what === "device" ? { version: file.version } : { build: file.build! }) }, 120_000);
    } catch (e) {
      failed = (e as Error).message;
      await dropBlob(ctx.agents, id, blobId);
    }
  } finally {
    handing.delete(conn);
    if (img) {
      await audit(ctx.db, { userId: null, action: "device.update.server", targetType: "device", targetId: id,
        summary: `${name}: ${done} from this server${automatic ? ", by itself" : ""}${failed ? `: failed (${failed})` : ""}`,
        details: { what, version: img.version, build: img.build, sha256, automatic, ok: !failed } });
    }
  }
}

/* ---------------------------------------------------------------- the fleet's default for automatic updates */

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Writes the fleet's default into the configuration of [deviceId] when it waits for that and has none of its own. It stays in the configuration like
 * anything typed there: changing the fleet's default later changes no device. Nothing is written over what somebody chose.
 */
export async function writeUpdateDefault(ctx: Ctx, deviceId: string, userId: string | null = null): Promise<"written" | "waiting" | "has"> {
  const conn = ctx.agents.get(deviceId);
  const row = await one<{ waits: boolean }>(ctx.db, "SELECT update_default_waits AS waits FROM devices WHERE id = $1 AND deleted_at IS NULL", [deviceId]);
  if (!row?.waits) return "has";
  if (!conn?.caps.includes(CAP_UPDATES)) return "waiting";
  const { defaults } = await updateSettings(ctx.db);
  const latest = await latestRow(ctx.db, "device", deviceId);
  if (defaults && !latest) return "waiting";
  const config = (latest ? decryptSecrets(ctx.ring, latest.config, SEGAP_SECRET_PATHS) : {}) as Record<string, unknown>;
  const esp32 = isObj(config["esp32"]) ? config["esp32"] : {};
  const write = defaults && !isObj(esp32["update"]);
  if (write) await pushDeviceConfig(ctx.db, ctx.ring, ctx.agents, deviceId, { ...config, esp32: { ...esp32, update: defaults } }, latest!.rev, userId, "automatic updates: the server's default");
  await exec(ctx.db, "UPDATE devices SET update_default_waits = false WHERE id = $1", [deviceId]);
  if (write) {
    await audit(ctx.db, { userId, action: "device.update.default", targetType: "device", targetId: deviceId,
      summary: `automatic updates set to this server's default (${defaults.auto}, ${defaults.hour}:00${defaults.test ? ", also test versions" : ""})`, details: defaults });
  }
  return write ? "written" : "has";
}

/** An admin's "Write it to every device": those without a choice of their own; an offline one gets it at its next connection. */
export async function writeUpdateDefaults(ctx: Ctx, userId: string): Promise<UpdateDefaultResult> {
  if (!(await updateSettings(ctx.db)).defaults) throw badRequest("choose the default first");
  const rows = await many<{ id: string; name: string }>(ctx.db,
    "UPDATE devices SET update_default_waits = true WHERE deleted_at IS NULL AND 'esp32' = ANY(caps) RETURNING id, name");
  const out: UpdateDefaultResult = { written: [], waiting: [], failed: [] };
  for (const d of rows) {
    try {
      const r = await writeUpdateDefault(ctx, d.id, userId);
      if (r !== "has") out[r].push(d.name);
    } catch (e) {
      // it waits: at the next connection once more
      out.failed.push({ name: d.name, reason: (e as Error).message });
    }
  }
  return out;
}

/** The devices that wait for the default, by name. */
export async function waitingForDefault(db: Queryable): Promise<string[]> {
  return (await many<{ name: string }>(db, "SELECT name FROM devices WHERE deleted_at IS NULL AND update_default_waits AND 'esp32' = ANY(caps) ORDER BY lower(name)")).map((r) => r.name);
}
