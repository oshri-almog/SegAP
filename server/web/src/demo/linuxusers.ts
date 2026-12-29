/*
 * SegAP's accounts on the demo's Linux board (API.md "SegAP passwords on Linux boards"): segapduser's password was set by this
 * server, segapmanaguser's was changed on the board. Setting one shows a made-up password once and the board "gets" it a
 * few seconds later; nothing is hashed, sent or kept.
 */
import { LINUX_PASSWORD_ENROLL_MIN, LINUX_USERS, linuxPasswordsSchema, linuxUserSchema, type LinuxBoardView, type LinuxPasswordChoices, type LinuxPasswordKind,
  type LinuxPasswordsResult, type LinuxUser, type LinuxUserView, enrollLinuxUsersSchema } from "@segap/shared";
import { BOARD_PI, type World } from "./world";

type Answer = { status: number; body: unknown };
const ok = (body: unknown): Answer => ({ status: 200, body });
const fail = (status: number, code: string, message: string): Answer => ({ status, body: { error: { code, message } } });

const DAY = 86_400_000;
/** How long the demo's board takes to get a password. */
const DELIVERY_MS = 4_000;

/** A made-up password in the server's form. */
export function demoPassword(): string {
  const alphabet = "0123456789abcdefghjkmnpqrstvwxyz";
  const s = Array.from({ length: 16 }, () => alphabet[Math.floor(Math.random() * alphabet.length)]).join("");
  return s.match(/.{4}/g)!.join("-");
}

export class DemoLinuxUsers {
  private boards = new Map<string, { users: Record<LinuxUser, LinuxUserView> }>();

  constructor(private w: World, private audit: (action: string, targetType: string | null, targetId: string | null, summary: string, details?: unknown) => void, now: number) {
    const iso = (ago: number) => new Date(now - ago).toISOString();
    this.boards.set(BOARD_PI, { users: {
      segapduser: { state: "set", by: "server", at: iso(5 * DAY), byThisServer: true, byUser: w.me.username, refused: null, request: null },
      segapmanaguser: { state: "set", by: "board", at: iso(3 * DAY), byThisServer: false, byUser: null, refused: null, request: null },
    } });
  }

  /** /linux-passwords. */
  handle(m: string, body: unknown): Answer {
    if (m === "GET") return ok({ boards: this.w.phones.flatMap((p) => this.view(p.id) ?? []) });
    if (m !== "POST") return fail(404, "not_found", "not found");
    const b = linuxPasswordsSchema.safeParse(body);
    if (!b.success) return fail(400, "invalid", b.error.issues[0]!.message);
    const r: LinuxPasswordsResult = { results: b.data.deviceIds.map((id) => ({ deviceId: id, deviceName: this.nameOf(id), users: this.request(id, b.data.users) })) };
    return ok(r);
  }

  /** /devices/:id/linux-passwords[/:user]. */
  device(m: string, id: string, user: string | undefined): Answer {
    if (m === "GET" && !user) return ok({ board: this.view(id) });
    const u = linuxUserSchema.safeParse(user);
    const v = u.success ? this.boards.get(id)?.users[u.data] : undefined;
    if (m !== "DELETE" || !v?.request) return fail(404, "not_found", "nothing is waiting for this account");
    v.request = null;
    this.audit("device.linux.password.cancel", "device", id, `${this.nameOf(id)}: cancelled the new password for ${user}`);
    return ok({});
  }

  /** The accounts' part of a new enrollment code: the generated passwords, or why it is refused. */
  enrollment(users: unknown): { generated?: Partial<Record<LinuxUser, string>>; problem?: string } {
    if (users === undefined) return {};
    const c = enrollLinuxUsersSchema.safeParse(users);
    if (!c.success) return { problem: c.error.issues[0]?.message ?? `At least ${LINUX_PASSWORD_ENROLL_MIN} characters.` };
    return { generated: Object.fromEntries(LINUX_USERS.filter((u) => c.data[u]?.mode === "generate").map((u) => [u, demoPassword()])) };
  }

  private nameOf(id: string): string {
    return this.w.phones.find((p) => p.id === id)?.name ?? "?";
  }

  private view(id: string): LinuxBoardView | null {
    const p = this.w.phones.find((x) => x.id === id);
    const b = this.boards.get(id);
    if (!p || !b) return null;
    // the simulated board got what was on its way
    for (const u of LINUX_USERS) {
      const v = b.users[u];
      if (p.online && v.request && Date.now() - Date.parse(v.request.at) > DELIVERY_MS) {
        Object.assign(v, { state: "set", by: "server", at: new Date().toISOString(), byThisServer: true, byUser: v.request.by, request: null });
        this.audit("device.linux.password.set", "device", id, `${p.name}: the board has the new password of ${u}`);
      }
    }
    return { deviceId: id, deviceName: p.name, siteId: p.siteId, online: p.online, support: "yes", reportedAt: new Date(p.lastSeenAt).toISOString(),
      users: { segapduser: { ...b.users.segapduser }, segapmanaguser: { ...b.users.segapmanaguser } } };
  }

  private request(id: string, users: LinuxPasswordChoices): LinuxPasswordsResult["results"][number]["users"] {
    const out: LinuxPasswordsResult["results"][number]["users"] = {};
    for (const u of LINUX_USERS) {
      const c = users[u];
      if (!c) continue;
      const v = this.boards.get(id)?.users[u];
      if (!v) {
        out[u] = { ok: false, code: "not_linux", message: "This isn't a Linux board with SegAP." };
        continue;
      }
      const kind: LinuxPasswordKind = c.mode === "generate" ? "generated" : "typed";
      const at = Date.now();
      v.request = { state: "waiting", kind, by: this.w.me.username, at: new Date(at).toISOString(), expiresAt: new Date(at + 7 * DAY).toISOString(), error: null };
      this.audit("device.linux.password.request", "device", id, `${this.nameOf(id)}: a new password for ${u} (${kind})`);
      out[u] = { ok: true, password: kind === "generated" ? demoPassword() : null };
    }
    return out;
  }
}
