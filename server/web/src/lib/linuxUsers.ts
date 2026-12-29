/*
 * SegAP's accounts on a Linux board in words: what each opens, the state of its password, and what happens to a new one
 * the server has for it.
 */
import { LINUX_USERS, linuxPasswordProblem, type LinuxBoardView, type LinuxPasswordChoices, type LinuxPasswordError, type LinuxPasswordsResult, type LinuxUser,
  type LinuxUserView } from "@segap/shared";
import { formatDate, formatDateTime } from "./format";

export const LINUX_USER_USE: Record<LinuxUser, string> = {
  segapduser: "SegAP: the board's web page and its USB console",
  segapmanaguser: "Management server on the board: USB console only",
};

export interface StateText {
  text: string;
  color?: string;
}

/** Why the board takes no password from this server. */
const REFUSED: Record<string, string> = {
  off: "Switched off on the board",
  http: "This board reaches the server without HTTPS. Set up HTTPS on the server first",
  helper: "SegAP's helper isn't running on the board",
};
export const refusedText = (refused: string) => REFUSED[refused] ?? "The board doesn't take passwords from this server";

const FAILED: Record<LinuxPasswordError, string> = {
  changed: "it was changed on the board meanwhile",
  missing: "the board doesn't have this account",
  not_linux: "this isn't a Linux board",
  expired: "the board didn't connect in time",
  restart: "the server restarted while preparing it",
  key: "the server can't read it any more",
  board: "the board refused it",
  server: "the server could not prepare it",
};

/** The password the board has now. */
export function passwordText(user: LinuxUser, v: LinuxUserView, support: LinuxBoardView["support"]): StateText {
  if (v.state === null) {
    if (support === "new") return { text: "The board hasn't connected yet", color: "dimmed" };
    // it can't say (requestText has the reason)
    if (support === "yes") return { text: "Not known yet", color: "dimmed" };
    return { text: v.request?.error === "not_linux" ? "Not a Linux board" : "Needs a newer SegAP on the board", color: "dimmed" };
  }
  if (v.state === "missing") return { text: user === "segapmanaguser" ? "This board doesn't run the management server" : "Not on this board", color: "dimmed" };
  if (v.state === "none") return { text: "Not set. This login is locked", color: "orange" };
  const on = v.at ? ` on ${formatDateTime(v.at)}` : "";
  switch (v.by) {
    case "server": return { text: v.byThisServer ? `Set by this server${v.byUser ? ` (asked for by ${v.byUser})` : ""}${on}` : `Set by a management server${on}` };
    case "web": return { text: `Changed on the board's web page${on}` };
    case "console": return { text: `Changed over the board's USB console${on}` };
    default: return { text: `Changed on the board${on}` };
  }
}

/** The new password the server has for it, or why there is none; null: nothing to say. */
export function requestText(v: LinuxUserView, online: boolean, support: LinuxBoardView["support"]): StateText | null {
  const r = v.request;
  if (!r) return v.refused && v.state !== "missing" ? { text: `${refusedText(v.refused)}.`, color: "dimmed" } : null;
  if (r.state === "failed") return { text: `Not sent: ${r.error ? FAILED[r.error] : "it failed"}.`, color: "red" };
  if (r.state === "preparing") return { text: "Preparing the new password…", color: "blue" };
  const until = `until ${formatDate(r.expiresAt)}`;
  if (v.refused) return { text: `Waiting, ${until}. ${refusedText(v.refused)}.`, color: "orange" };
  if (support === "old") return { text: `Waiting, ${until}. The board needs a newer SegAP first.`, color: "orange" };
  if (!online) return { text: `Waiting for the board. Goes out when it connects, ${until}.`, color: "blue" };
  return { text: "Sending the new password to the board…", color: "blue" };
}

/** Whether an admin can set [v]'s password now. */
export const canSet = (v: LinuxUserView) => (v.state === "set" || v.state === "none") && !v.refused;
/** A password is on its way to the board [b]. */
export const openRequest = (b: LinuxBoardView) => LINUX_USERS.some((u) => b.users[u].request && b.users[u].request!.state !== "failed");

/* ---------------------------------------------------------------- choosing passwords */

export type ChoiceMode = "keep" | "generate" | "typed";
export type ChoiceForm = Record<LinuxUser, { mode: ChoiceMode; password: string }>;
export const emptyChoices = (over: Partial<Record<LinuxUser, ChoiceMode>> = {}): ChoiceForm => ({
  segapduser: { mode: over.segapduser ?? "keep", password: "" },
  segapmanaguser: { mode: over.segapmanaguser ?? "keep", password: "" },
});

/** The request's `users`, or null while nothing is chosen or a typed password isn't good yet. */
export function choicesBody(f: ChoiceForm, min: number): LinuxPasswordChoices | null {
  const out: LinuxPasswordChoices = {};
  for (const u of LINUX_USERS) {
    const { mode, password } = f[u];
    if (mode === "generate") out[u] = { mode };
    if (mode === "typed") {
      if (linuxPasswordProblem(password, min)) return null;
      out[u] = { mode, password };
    }
  }
  return Object.keys(out).length ? out : null;
}

/** The generated passwords as a table to paste into a spreadsheet or a password manager (tab-separated). */
export function passwordsText(r: LinuxPasswordsResult): string {
  const rows = r.results.flatMap((d) => LINUX_USERS.flatMap((u) => {
    const x = d.users[u];
    return x?.ok && x.password ? [`${d.deviceName}\t${u}\t${x.password}`] : [];
  }));
  return ["Board\tAccount\tPassword", ...rows].join("\n");
}
