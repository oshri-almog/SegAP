/*
 * The two SegAP accounts of a simulated Linux board (PROTOCOL.md "Passwords on a Linux board"): its record with a change
 * number per account, what it reports, and `linux.passwd.set`, taken or refused by the record and change number the server
 * names, as the board's root helper does. A hash is kept in memory for the tests, never printed.
 */
import { randomBytes } from "node:crypto";
import { LINUX_HASH_RE, LINUX_HASH_ROUNDS, LINUX_USERS, type LinuxPasswdSetArgs, type LinuxUser, type LinuxUserState } from "@segap/shared";

interface Account {
  state: LinuxUserState;
  n: number;
  by: string | null;
  at: number | null;
  op: string | null;
}
export type LinuxAnswer = { ok: Record<string, unknown> } | { err: { code: string; message: string; details?: unknown } };

export class LinuxBoard {
  record = randomBytes(16).toString("hex");
  accounts: Record<LinuxUser, Account>;
  /** Why it takes no password from the server: its owner's switch ("off"), no HTTPS ("http"), no helper ("helper"). */
  refused: string | null = null;
  /** The hashes the server set (tests compare them; never printed). */
  hashes: Partial<Record<LinuxUser, string>> = {};

  constructor(opts: { managesServer?: boolean } = {}) {
    const none = (state: LinuxUserState): Account => ({ state, n: 0, by: null, at: null, op: null });
    this.accounts = { segapduser: none("none"), segapmanaguser: none(opts.managesServer ? "none" : "missing") };
  }

  report(): Record<string, unknown> {
    const out: Record<string, unknown> = { record: this.record };
    for (const u of LINUX_USERS) {
      // without its helper the board can't read the record
      out[u] = this.refused === "helper" ? { n: 0, refused: "helper" } : { ...this.accounts[u], ...(this.refused ? { refused: this.refused } : {}) };
    }
    return out;
  }

  /** A change on the board itself: `sudo segapd passwd` ("board"), its web page ("web") or its console ("console"). */
  change(user: LinuxUser, by = "board", at = Date.now()): void {
    const a = this.accounts[user];
    this.accounts[user] = { state: "set", n: a.n + 1, by, at, op: null };
    delete this.hashes[user];
  }

  set(args: LinuxPasswdSetArgs): LinuxAnswer {
    const linuxUsers = this.report();
    const err = (code: string, message: string, details?: unknown): LinuxAnswer => ({ err: { code, message, ...(details ? { details } : {}) } });
    const a = this.accounts[args.user];
    if (!a) return err("invalid", "no such account");
    const rounds = Number(/^\$6\$rounds=(\d+)\$/.exec(args.hash)?.[1] ?? 0);
    if (!LINUX_HASH_RE.test(args.hash) || rounds < LINUX_HASH_ROUNDS.min || rounds > LINUX_HASH_ROUNDS.max) return err("invalid", "not a hash this board takes");
    if (a.op !== null && a.op === args.op) return { ok: { linuxUsers } };
    if (this.refused) return err("forbidden", "this board takes no passwords from the server", { linuxUsers });
    if (a.state === "missing" || args.record !== this.record || args.ifN !== a.n) return err("conflict", "the password was changed on the board", { linuxUsers });
    this.accounts[args.user] = { state: "set", n: a.n + 1, by: "server", at: Date.now(), op: args.op };
    this.hashes[args.user] = args.hash;
    return { ok: { linuxUsers: this.report() } };
  }
}
