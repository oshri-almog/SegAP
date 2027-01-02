/*
 * Firmware for SegAP's ESP32 devices from 0.4 on (caps `updates`, `things`): what a device says about its updates (its page's
 * GET updates), the files this server keeps for them and which one it offers, the fleet's default for automatic updates, and the
 * requests to a device's sensors and switches. PROTOCOL.md "ESP32 devices (0.4)", API.md "Firmware for ESP32 devices".
 */
import { z } from "zod";
import { isValidTimeZone } from "./configsets/schedule.js";
import { SEGAP_VERSION_RE, type RadioChip } from "./segapImage.js";

/* ---------------------------------------------------------------- a device's updates (`updates.get`) */

export const UPDATE_AUTOS = ["off", "github", "server"] as const;
export type UpdateAuto = (typeof UPDATE_AUTOS)[number];
export const UPDATE_SOURCES = ["github", "server"] as const;
export type UpdateSource = (typeof UPDATE_SOURCES)[number];
/** device: its firmware; radio: the firmware of its radio chip. */
export const UPDATE_WHATS = ["device", "radio"] as const;
export type UpdateWhat = (typeof UPDATE_WHATS)[number];

const ms = z.number().nonnegative().nullish();
const count = z.number().int().nonnegative();
const why = z.string().max(300).nullish();
const version = z.string().max(40);

export const updatesStateSchema = z.object({
  running: z.object({ version, board: z.string().max(64).nullish(), trial: z.boolean().default(false) }),
  /** null: no radio. */
  radio: z.object({
    chip: z.string().max(16).nullish(), version: version.nullish(), running: count.nullish(), stored: count.nullish(), wanted: count.nullish(),
    needed: z.boolean().default(false), problem: why,
  }).nullish(),
  /** What it does now, or did last. */
  now: z.object({
    /** NONE, CHECKING, LOADING, READY, FAILED. */
    state: z.string().max(16), what: z.string().max(16).nullish(), source: z.string().max(16).nullish(), automatic: z.boolean().nullish(),
    version: version.nullish(), build: count.nullish(), done: count.nullish(), size: count.nullish(), message: why,
  }),
  auto: z.object({
    mode: z.string().max(16), hour: z.number().int().min(0).max(23), test: z.boolean(),
    /** Whose clock the hour is of: server, position, utc. */
    zone: z.string().max(16).nullish(), utcOffsetMin: z.number().int().nullish(), nextAt: ms, blocked: why,
  }),
  github: z.object({
    possible: z.boolean().default(true), checkedAt: ms, error: why, newer: version.nullish(),
    versions: z.array(z.object({
      version, name: z.string().max(200).nullish(), test: z.boolean().default(false), published: z.string().max(40).nullish(),
      // becomes a link on a page here, and a device says it
      url: z.string().max(300).regex(/^https:\/\/github\.com\//).nullish().catch(null),
      newer: z.boolean().default(false), givenUp: z.boolean().default(false),
    })).max(64).default([]),
  }),
  server: z.object({
    possible: z.boolean().default(true),
    /** The switch "Firmware from the management server", which only the device's own page sets. */
    allowed: z.boolean().default(false),
    checkedAt: ms, error: why,
    device: z.object({ version, test: z.boolean().default(false), size: count.nullish(), notes: z.string().max(600).nullish(), newer: z.boolean().default(false) }).nullish(),
    radio: z.object({ build: count, version: version.nullish(), size: count.nullish() }).nullish(),
  }),
  last: z.object({
    at: ms, ok: z.boolean(), automatic: z.boolean().nullish(), what: z.string().max(16).nullish(), source: z.string().max(16).nullish(),
    from: version.nullish(), to: version.nullish(), message: why,
  }).nullish(),
  givenUp: z.array(version).max(16).default([]),
});
export type UpdatesState = z.infer<typeof updatesStateSchema>;

export const updatesCheckBodySchema = z.object({ source: z.enum(UPDATE_SOURCES) }).strict();
export const updatesInstallBodySchema = z.object({
  source: z.enum(UPDATE_SOURCES), what: z.enum(UPDATE_WHATS),
  /** Of GitHub's releases; without it the newest. */
  version: z.string().regex(SEGAP_VERSION_RE, "a version like 0.4.0-1").optional(),
}).strict();
export type UpdatesInstallBody = z.infer<typeof updatesInstallBodySchema>;

/* ---------------------------------------------------------------- what the device and this server say to each other about it */

/** evt `updates.look`: what the device runs; answered with `updates.offer`. */
export const updatesLookSchema = z.object({
  board: z.string().regex(/^[a-z0-9-]{1,32}-rev\d$/),
  project: z.string().min(1).max(32),
  version,
  /** It takes test versions by itself (`esp32.update.test`). */
  test: z.boolean().default(false),
  radio: z.object({ chip: z.string().max(16), build: count.default(0), wanted: count.default(0) }).nullish(),
});
export type UpdatesLook = z.infer<typeof updatesLookSchema>;

/** evt `updates.wanted`: it asks for the file it was offered; answered with the blob and `updates.image`. */
export const updatesWantedSchema = z.object({
  what: z.enum(UPDATE_WHATS), sha256: z.string().regex(/^[0-9a-f]{64}$/), automatic: z.boolean().default(false),
});
export type UpdatesWanted = z.infer<typeof updatesWantedSchema>;

export interface UpdatesOffer {
  device: { version: string; sha256: string; size: number; test: boolean; notes?: string } | null;
  radio: { build: number; version: string; sha256: string; size: number } | null;
  /** Why there is nothing for the device. */
  reason?: string;
  /** Of the server's time zone: the hour of automatic updates is meant in it. */
  utcOffsetMin: number;
}
export type UpdatesImage =
  | { what: UpdateWhat; blobId: string; size: number; sha256: string; version?: string; build?: number }
  | { what: UpdateWhat; error: string };

/* ---------------------------------------------------------------- the files this server keeps (GET /segap-images) */

export interface SegapImage {
  id: string;
  kind: UpdateWhat;
  filename: string;
  /** SegAP's version; of a radio's file ESP-Hosted's. */
  version: string;
  /** device: "osptek-p4c5-rev1", and the CMake project ("segap"). */
  board: string | null;
  project: string | null;
  /** radio */
  chip: RadioChip | null;
  build: number | null;
  test: boolean;
  size: number;
  sha256: string;
  notes: string | null;
  source: "upload" | "github";
  sourceUrl: string | null;
  createdAt: string;
  user: { id: string; username: string } | null;
}

/** newest; release: the newest that is no test version; fixed: `version`, for everybody who has it stored. */
export const UPDATE_OFFERS = ["newest", "release", "fixed"] as const;
export type UpdateOffer = (typeof UPDATE_OFFERS)[number];

/** `esp32.update` as the fleet's default writes it. */
export const updateDefaultsSchema = z.object({ auto: z.enum(UPDATE_AUTOS), hour: z.number().int().min(0).max(23), test: z.boolean() }).strict();
export type UpdateDefaults = z.infer<typeof updateDefaultsSchema>;

export const segapUpdateSettingsSchema = z.object({
  offer: z.enum(UPDATE_OFFERS),
  version: z.string().regex(SEGAP_VERSION_RE, "a version like 0.4.0-1").nullable(),
  /** IANA; the hour of automatic updates is meant in it. */
  timezone: z.string().max(64).refine(isValidTimeZone, "not a time zone (such as Asia/Jerusalem or UTC)"),
  /** Written into the configuration of devices that have no `esp32.update`, when they enroll; null: nothing is written. */
  defaults: updateDefaultsSchema.nullable(),
}).strict().refine((s) => s.offer !== "fixed" || s.version !== null, { path: ["version"], message: "choose the version to offer" });
export type SegapUpdateSettings = z.infer<typeof segapUpdateSettingsSchema>;

/** GET /segap-images */
export interface SegapImagesAnswer {
  images: SegapImage[];
  settings: SegapUpdateSettings;
  /** Boards of this server's devices ("osptek-p4c5-rev1"), as far as they have said it. */
  boards: string[];
  /** Devices that get the default once they are connected. */
  waiting: string[];
}

export const segapImageUploadQuerySchema = z.object({
  filename: z.string().min(1).max(160), notes: z.string().max(500).optional(), test: z.enum(["0", "1"]).default("0").transform((v) => v === "1"),
});
export const segapImagePatchSchema = z.object({ notes: z.string().max(500).nullable().optional(), test: z.boolean().optional() }).strict();

/** One of SegAP's releases for ESP32 on GitHub (GET /segap-images/releases). */
export interface SegapRelease {
  version: string;
  name: string;
  test: boolean;
  published: string | null;
  url: string | null;
  boards: string[];
  radios: RadioChip[];
}
/** The firmware for these boards, and the release's files for radios. */
export const segapImportSchema = z.object({
  version: z.string().regex(SEGAP_VERSION_RE, "a version like 0.4.0-1"), boards: z.array(z.string().regex(/^[a-z0-9-]{1,32}-rev\d$/)).max(40),
}).strict();
export interface SegapImportResult { images: SegapImage[]; skipped: { file: string; reason: string }[] }

/** POST /segap-updates/default: whose configuration got it, and who gets it at the next connection. */
export interface UpdateDefaultResult { written: string[]; waiting: string[]; failed: { name: string; reason: string }[] }

/* ---------------------------------------------------------------- sensors and switches (`things.*`) */

/** "n:0e5ea1000051": the service's letter and the address. */
const thingId = z.string().regex(/^[a-z]:[0-9a-f]{12,16}$/, "a device's id, like n:0e5ea1000051");
const thingName = z.string().trim().min(1).max(32);
const format = z.string().regex(/^[a-z]{1,11}$/);
const fields = z.string().max(160);
export const thingPairSchema = z.object({ via: z.string().regex(/^[a-z]{1,15}$/), seconds: z.number().int().min(0).max(120) }).strict();
export const thingAddSchema = z.object({ id: thingId, name: thingName, format: format.optional(), fields: fields.optional() }).strict();
export const thingSetSchema = z.object({
  id: thingId, name: thingName.optional(), format: format.optional(), fields: fields.optional(),
  /** false: no more switching from here. true is refused: only the device's own page allows it. */
  send: z.boolean().optional(),
  everyMin: z.number().int().min(0).max(65_535).optional(),
}).strict();
export const thingSendSchema = z.object({
  id: thingId, name: z.string().regex(/^[A-Za-z0-9_.-]{1,23}$/), value: z.union([z.number(), z.boolean(), z.string().max(31)]),
}).strict();
export const thingForgetSchema = z.object({ id: thingId }).strict();
