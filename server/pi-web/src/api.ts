/*
 * segapd's web interface (PI-DESIGN.md, 9.2): JSON in and out, the session cookie, and the header every POST needs.
 * A daemon method is `POST /api/rpc/<method>`; its answer is the method's result, or `{ error }`.
 */

export class PiError extends Error {
  /** The HTTP status; 0: the Pi did not answer. */
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "PiError";
    this.status = status;
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, { credentials: "same-origin", ...init });
  } catch {
    throw new PiError(0, "The Pi does not answer.");
  }
  const body = (await res.json().catch(() => null)) as { error?: unknown } | null;
  if (!res.ok) throw new PiError(res.status, typeof body?.error === "string" ? body.error : `The Pi answered with status ${res.status}.`);
  return body as T;
}

export const post = <T>(path: string, body: unknown = {}): Promise<T> =>
  request<T>(path, { method: "POST", headers: { "Content-Type": "application/json", "X-Requested-With": "segap-ui" }, body: JSON.stringify(body) });

/** Calls a daemon method of the allow-list. */
export const rpc = <T>(method: string, params: unknown = {}): Promise<T> => post<T>(`/api/rpc/${method}`, params);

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
