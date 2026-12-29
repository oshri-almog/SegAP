/*
 * SegAP's two accounts on a Linux board and their passwords, set from this server (openwrt/PI-USERS-DESIGN.md section 7;
 * PROTOCOL.md "Passwords on a Linux board", API.md "SegAP passwords on Linux boards").
 *
 * `segapduser` opens the board's own web page and SegAP on its USB console, `segapmanaguser` the management server on
 * the board (USB console only). Neither opens a shell. The server makes a SHA-512-crypt hash of a password when it gets
 * one, forgets the password, and keeps the hash (encrypted) only until the board has it.
 */
import { z } from "zod";

export const LINUX_USERS = ["segapduser", "segapmanaguser"] as const;
export const linuxUserSchema = z.enum(LINUX_USERS);
export type LinuxUser = z.infer<typeof linuxUserSchema>;

/** A Linux board (hello `caps`): on the wire it is a router (platform "openwrt") with this capability. */
export const CAP_LINUX = "linux";
/**
 * The board takes `linux.passwd.set`: its helper runs, its owner's switch is on, and it reaches this server over HTTPS (or
 * the server runs on the board itself). Without it the server sends nothing.
 */
export const CAP_LINUX_PASSWD = "linux.passwd";

/* ---------------------------------------------------------------- the password */

export const LINUX_PASSWORD_MIN = 10;
export const LINUX_PASSWORD_MAX = 128;
/** A typed password at enrollment: whoever uses the code first gets its hash, so it must be harder to guess. */
export const LINUX_PASSWORD_ENROLL_MIN = 14;

/**
 * Why [p] can't be one of these passwords, or null. Printable ASCII only (space to ~): anything else is encoded
 * differently by a phone, a browser and a serial terminal, and would work on one way in and fail on another. The same
 * check runs in the board's command line, web page and app.
 */
export function linuxPasswordProblem(p: string, min: number = LINUX_PASSWORD_MIN): string | null {
  if (!/^[ -~]*$/.test(p)) return "Use English letters, digits and signs.";
  if (p.length < min) return `At least ${min} characters.`;
  if (p.length > LINUX_PASSWORD_MAX) return `At most ${LINUX_PASSWORD_MAX} characters.`;
  return null;
}

const typedPassword = (min: number) =>
  z.string().superRefine((p, ctx) => {
    const problem = linuxPasswordProblem(p, min);
    if (problem) ctx.addIssue({ code: "custom", message: problem });
  });
const choiceSchema = (min: number) =>
  z.discriminatedUnion("mode", [z.object({ mode: z.literal("generate") }), z.object({ mode: z.literal("typed"), password: typedPassword(min) })]);
const choicesSchema = (min: number) =>
  z.object({ segapduser: choiceSchema(min).optional(), segapmanaguser: choiceSchema(min).optional() });

/** What to do with one account: generate a password, or take the one typed. Left out: the account stays as it is. */
export type LinuxPasswordChoice = { mode: "generate" } | { mode: "typed"; password: string };
export type LinuxPasswordChoices = Partial<Record<LinuxUser, LinuxPasswordChoice>>;
export type LinuxPasswordKind = "generated" | "typed";

/** The accounts' part of POST /enrollments (router codes only). */
export const enrollLinuxUsersSchema = choicesSchema(LINUX_PASSWORD_ENROLL_MIN);

/** The most boards one POST /linux-passwords takes. */
export const LINUX_PASSWORD_BOARDS_MAX = 50;
/** POST /linux-passwords. "generate": every board and account gets a password of its own. Ids in the database's spelling. */
export const linuxPasswordsSchema = z.object({
  deviceIds: z.array(z.string().uuid().toLowerCase()).min(1).max(LINUX_PASSWORD_BOARDS_MAX),
  users: choicesSchema(LINUX_PASSWORD_MIN).refine((u) => !!(u.segapduser || u.segapmanaguser), { message: "choose at least one account" }),
});

/* ---------------------------------------------------------------- the board's side (protocol) */

export const LINUX_USER_STATES = ["set", "none", "missing"] as const;
export type LinuxUserState = (typeof LINUX_USER_STATES)[number];

/**
 * One account as the board reports it, never its hash. `state`: a password is set, none is (the login is locked), or the
 * account isn't on the board; left out while the board can't read it (`refused` "helper"). `n`: the change number,
 * one higher at every change. `by`: who changed it last (`board`, `web`, `console`, `server`). `op`: the server request
 * that did. `refused`: why the board takes no password from this server: `off` (its owner's switch), `http` (it reaches
 * the server without HTTPS), `helper` (its root helper doesn't run).
 */
export const linuxUserReportSchema = z.object({
  state: z.enum(LINUX_USER_STATES).nullish().catch(null),
  n: z.number().int().nonnegative().default(0),
  by: z.string().max(20).nullish().catch(null),
  /** Epoch ms by the board's clock (which may be wrong: shown, never relied on). */
  at: z.number().int().nonnegative().max(4_102_444_800_000).nullish().catch(null),
  op: z.string().max(64).nullish().catch(null),
  refused: z.string().max(20).nullish().catch("unknown"),
});
export type LinuxUserReport = z.infer<typeof linuxUserReportSchema>;

/**
 * `linuxUsers` in `hello`, in the event `linux.users.changed`, and in the answer to `linux.passwd.set`. `record`: a random
 * number the board makes when it starts its record; a change number counts only together with it, so an old request
 * can't match a board installed anew.
 */
export const linuxUsersReportSchema = z.object({
  record: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/).nullish(),
  segapduser: linuxUserReportSchema,
  segapmanaguser: linuxUserReportSchema,
});
export type LinuxUsersReport = z.infer<typeof linuxUsersReportSchema>;

/** The answer to `linux.passwd.set`, the event's data, and the `details` of a `conflict` or `forbidden` refusal. */
export const linuxUsersDataSchema = z.object({ linuxUsers: linuxUsersReportSchema });

/** `linux.passwd.set`: set [user]'s password to [hash] if its record and change number are still [record] and [ifN]. */
export interface LinuxPasswdSetArgs {
  user: LinuxUser;
  /** `$6$rounds=<5000-200000>$<salt>$<hash>` (SHA-512-crypt), nothing else. */
  hash: string;
  /** This request's id: the board reports it back, so the server knows after a lost answer whether it arrived. */
  op: string;
  record: string;
  ifN: number;
}
/** What a board accepts as `hash`; the last character holds two bits. */
export const LINUX_HASH_RE = /^\$6\$rounds=[1-9][0-9]{3,5}\$[./0-9A-Za-z]{8,16}\$[./0-9A-Za-z]{85}[./01]$/;
export const LINUX_HASH_ROUNDS = { min: 5_000, max: 200_000 } as const;

/* ---------------------------------------------------------------- what the UI gets */

/**
 * Why a password was not sent (its hash is erased): `changed` (somebody changed it on the board meanwhile), `missing` (the
 * board doesn't have the account), `not_linux` (the device isn't a Linux board), `expired`, `restart` (the server
 * restarted before the hash was made), `key` (it can't be decrypted: the server's secret key changed), `board` (the board
 * refused it), `server` (the hash could not be made).
 */
export const LINUX_PASSWORD_ERRORS = ["changed", "missing", "not_linux", "expired", "restart", "key", "board", "server"] as const;
export type LinuxPasswordError = (typeof LINUX_PASSWORD_ERRORS)[number];

export interface LinuxPasswordRequest {
  /** `preparing`: the hash is being made; `waiting`: it goes out when the board can take it; `failed`: not sent. */
  state: "preparing" | "waiting" | "failed";
  kind: LinuxPasswordKind;
  /** The admin who asked for it. */
  by: string | null;
  at: string;
  expiresAt: string;
  error: LinuxPasswordError | null;
}

export interface LinuxUserView {
  /** As the board last reported it; null: never reported. */
  state: LinuxUserState | null;
  /** Who set the present password: `board`, `web`, `console`, `server`. */
  by: string | null;
  at: string | null;
  /** The present password is one this server sent (`at` is then this server's time). */
  byThisServer: boolean;
  /** With `byThisServer`: the admin who asked for it (null: removed since). */
  byUser: string | null;
  /** Why the board takes none from this server now (linuxUserReportSchema). */
  refused: string | null;
  request: LinuxPasswordRequest | null;
}

/** A Linux board's accounts (GET /devices/:id/linux-passwords, GET /linux-passwords). */
export interface LinuxBoardView {
  deviceId: string;
  deviceName: string;
  siteId: string | null;
  online: boolean;
  /** `yes`: it reports its accounts, or why it can't; `old`: its SegAP doesn't; `new`: it hasn't connected since its enrollment. */
  support: "yes" | "old" | "new";
  reportedAt: string | null;
  users: Record<LinuxUser, LinuxUserView>;
}

export type LinuxPasswordItem =
  /** Accepted. `password`: the generated one, in this answer only; null for a typed one. */
  | { ok: true; password: string | null }
  /** Not accepted for this board and account; the message is written for people. */
  | { ok: false; code: string; message: string };

export interface LinuxPasswordsResult {
  results: { deviceId: string; deviceName: string; users: Partial<Record<LinuxUser, LinuxPasswordItem>> }[];
}
