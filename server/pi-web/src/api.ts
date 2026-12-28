/*
 * segapd's web interface (PI-DESIGN.md, 9.2): JSON in and out, the session cookie, and the header every POST needs.
 * A daemon method is `POST /api/rpc/<method>`; its answer is the method's result, or `{ error }`.
 */

export class PiError extends Error {
  /** The HTTP status; 0: no answer came, which does not say whether the Pi did what was asked. */
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "PiError";
    this.status = status;
  }
}

/** Whether [e] is a lost answer. */
export const isLost = (e: unknown): boolean => e instanceof PiError && e.status === 0;

/** [timeoutMs]: how long to wait for the answer; without it as long as the browser does. */
async function request<T>(path: string, init?: RequestInit, timeoutMs?: number): Promise<T> {
  let res: Response;
  let text: string;
  try {
    res = await fetch(path, { credentials: "same-origin", ...init, ...(timeoutMs ? { signal: AbortSignal.timeout(timeoutMs) } : {}) });
    text = await res.text();
  } catch {
    throw new PiError(0, "The Pi does not answer.");
  }
  let body: { error?: unknown } | null = null;
  try {
    body = JSON.parse(text) as { error?: unknown } | null;
  } catch {
    // no JSON: the status tells
  }
  if (!res.ok) throw new PiError(res.status, typeof body?.error === "string" ? body.error : `The Pi answered with status ${res.status}.`);
  return body as T;
}

export const post = <T>(path: string, body: unknown = {}, timeoutMs?: number): Promise<T> =>
  request<T>(path, { method: "POST", headers: { "Content-Type": "application/json", "X-Requested-With": "segap-ui" }, body: JSON.stringify(body) }, timeoutMs);

/** Calls a daemon method of the allow-list. */
export const rpc = <T>(method: string, params: unknown = {}, timeoutMs?: number): Promise<T> => post<T>(`/api/rpc/${method}`, params, timeoutMs);

export const getSession = (): Promise<Session> => request<Session>("/api/session");

export interface Session {
  state: "setup" | "login" | "ok";
  version: string;
  /** Only when logged in. */
  hostname?: string;
}

/** config_get: passwords are masked; `rev` goes back as apply's `baseRev`. */
export interface ConfigGet {
  config: Record<string, unknown>;
  rev: string;
  applied: boolean;
}

export interface Problem {
  path: string;
  message: string;
}

/** The answer of validate and apply. */
export interface Checked {
  ok: boolean;
  problems?: Problem[];
  warnings?: string[];
}

/** The part of `status` this page reads. */
export interface Status {
  running: boolean;
  state: "stopped" | "running" | "error";
  error?: string;
  pending?: { id: string; secondsLeft: number; confirmed: boolean } | null;
}

/** net_info: the Pi's own connections. */
export interface NetInfo {
  hostname: string;
  uplinks: { name: string; up: boolean; ip?: string }[];
}
