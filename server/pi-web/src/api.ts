/*
 * segapd's web interface (PI-DESIGN.md, 9.2): JSON in and out, the session cookie, and the header every POST needs.
 * A daemon method is `POST /api/rpc/<method>`; its answer is the method's result, or `{ error }`. The answers' shapes
 * are in types.ts.
 */
import type { ConfigGet, Method, Session } from "./types";

export type { Checked, ConfigGet, NetInfo, Problem, Session, Status } from "./types";

/** What a refusal says besides its text. */
export interface ErrorInfo {
  /** login (the session ended), conflict, busy, invalid, failed; wrong_password, wait, no_password, already_set… */
  code?: string;
  /** Tries left before the first wait. */
  triesLeft?: number;
  /** Seconds until the next try. */
  waitS?: number;
}

export class PiError extends Error {
  /** The HTTP status; 0: no answer came, which does not say whether the Pi did what was asked. */
  readonly status: number;
  readonly info: ErrorInfo;

  constructor(status: number, message: string, info: ErrorInfo = {}) {
    super(message);
    this.name = "PiError";
    this.status = status;
    this.info = info;
  }
}

/** Whether [e] is a lost answer. */
export const isLost = (e: unknown): boolean => e instanceof PiError && e.status === 0;
/** Whether [e] says that the settings changed meanwhile. */
export const isConflict = (e: unknown): boolean => e instanceof PiError && (e.info.code ? e.info.code === "conflict" : e.status === 409);
/** The text of anything thrown. */
export const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** The session ended: until the next login no method is called. */
let ended = false;
let loggedOut: (() => void) | null = null;
/** [f] is called when an answer says that the session has ended; it says when there is a new one (loggedIn). */
export function onLoggedOut(f: () => void): void {
  loggedOut = f;
}
export function loggedIn(): void {
  ended = false;
}

const text = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);
const seconds = (v: unknown): number | undefined => (typeof v === "number" && v > 0 ? Math.ceil(v) : undefined);

/** `{ error: "text", code, … }`, or the same inside `error`. */
function refusal(status: number, body: unknown, headers: Headers): PiError {
  const outer = (body ?? {}) as Record<string, unknown>;
  const inner = (typeof outer["error"] === "object" && outer["error"] !== null ? outer["error"] : outer) as Record<string, unknown>;
  const message = text(inner["message"]) ?? text(outer["error"]) ?? `The Pi answered with status ${status}.`;
  const tries = inner["triesLeft"];
  return new PiError(status, message, {
    code: text(inner["code"]),
    triesLeft: typeof tries === "number" ? tries : undefined,
    waitS: seconds(inner["waitS"]) ?? seconds(Number(headers.get("retry-after"))),
  });
}

/** [timeoutMs]: how long to wait for the answer; without it as long as the browser does. */
async function request<T>(path: string, init?: RequestInit, timeoutMs?: number): Promise<T> {
  let res: Response;
  let answer: string;
  try {
    res = await fetch(path, { credentials: "same-origin", ...init, ...(timeoutMs ? { signal: AbortSignal.timeout(timeoutMs) } : {}) });
    answer = await res.text();
  } catch {
    throw new PiError(0, "The Pi does not answer.");
  }
  let body: unknown = null;
  try {
    body = JSON.parse(answer);
  } catch {
    // no JSON: the status tells
  }
  if (!res.ok) {
    const e = refusal(res.status, body, res.headers);
    // a wrong password is another thing
    if (loggedOut && res.status === 401 && (e.info.code === "login" || path.startsWith("/api/rpc/"))) {
      ended = true;
      loggedOut();
    }
    throw e;
  }
  return body as T;
}

export const post = <T>(path: string, body: unknown = {}, timeoutMs?: number): Promise<T> =>
  request<T>(path, { method: "POST", headers: { "Content-Type": "application/json", "X-Requested-With": "segap-ui" }, body: JSON.stringify(body) }, timeoutMs);

/** Calls a daemon method of the allow-list. */
export const rpc = async <T>(method: Method, params: unknown = {}, timeoutMs?: number): Promise<T> => {
  if (ended) throw new PiError(401, "Log in again.");
  return post<T>(`/api/rpc/${method}`, params, timeoutMs);
};

export const getSession = (): Promise<Session> => request<Session>("/api/session", undefined, 15_000);
export const getConfig = (timeoutMs?: number): Promise<ConfigGet> => rpc<ConfigGet>("config_get", {}, timeoutMs);
