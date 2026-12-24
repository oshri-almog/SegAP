/*
 * Fetch wrapper for the management API (base /api/v1): JSON in and out, the session cookie (same-origin), the
 * CSRF header on every non-GET request, and `{ error: { code, message, details } }` answers turned into ApiError.
 * A 401 calls the handler the app registers (it sends the user to /login).
 * On the local console the page also sends the console code it was opened with (CONSOLE_CODE_HEADER).
 */
import { CONSOLE_CODE_HEADER, CSRF_HEADER, CSRF_VALUE } from "@segap/shared";
import { isObj } from "../lib/json";

export const API_BASE = "/api/v1";

/** Where this tab keeps the local console's code (sessionStorage: this origin and this tab only). */
export const CONSOLE_CODE_KEY = "segap-console-code";

/** What the server makes (32 random bytes, base64url); anything else in the link is not kept. */
const CONSOLE_CODE_FORMAT = /^[A-Za-z0-9_-]{1,256}$/;

/** The local console's code this tab was opened with, or null. */
export function consoleCode(): string | null {
  try {
    return window.sessionStorage.getItem(CONSOLE_CODE_KEY) || null;
  } catch {
    return null; // no window (a unit test) or storage blocked
  }
}

/**
 * The local console's link carries its code in the fragment (`/#code=…`), which the browser never sends to the
 * server or writes to a log. main.tsx calls this before the app renders: it keeps the code in sessionStorage and
 * takes the fragment out of the address bar (and so out of the history and of copied links). Returns the code kept.
 */
export function takeConsoleCode(win: Window = window): string | null {
  const m = /^#code=(.*)$/.exec(win.location.hash);
  if (!m) return null;
  let code = "";
  try {
    code = decodeURIComponent(m[1]!).trim();
  } catch {
    code = "";
  }
  let kept: string | null = null;
  if (CONSOLE_CODE_FORMAT.test(code)) {
    try {
      win.sessionStorage.setItem(CONSOLE_CODE_KEY, code);
      kept = code;
    } catch {
      // storage blocked: login on the console then answers console_code, which says what to do
    }
  }
  win.history.replaceState(win.history.state, "", win.location.pathname + win.location.search);
  return kept;
}

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: unknown;

  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

type Unauthorized = () => void;
let unauthorizedHandler: Unauthorized | null = null;

/** Registers what happens on a 401 (the app navigates to /login). */
export function setUnauthorizedHandler(fn: Unauthorized | null): void {
  unauthorizedHandler = fn;
}

export type QueryValue = string | number | boolean | null | undefined;

export interface RequestOptions {
  query?: Record<string, QueryValue>;
  body?: unknown;
  signal?: AbortSignal;
  /** Don't redirect to /login on 401 (login, setup and the "who am I" check handle it themselves). */
  noAuthRedirect?: boolean;
}

export function buildUrl(path: string, query?: Record<string, QueryValue>): string {
  const params = new URLSearchParams();
  if (query) {
    for (const [k, v] of Object.entries(query)) {
      if (v === undefined || v === null || v === "") continue;
      params.set(k, String(v));
    }
  }
  const qs = params.toString();
  return `${API_BASE}${path}${qs ? `?${qs}` : ""}`;
}

export async function request<T>(method: string, path: string, opts: RequestOptions = {}): Promise<T> {
  const headers: Record<string, string> = { Accept: "application/json" };
  if (method !== "GET" && method !== "HEAD") headers[CSRF_HEADER] = CSRF_VALUE;
  // set only on the console's origin (the server checks it on login and setup there, and ignores it elsewhere)
  const code = consoleCode();
  if (code) headers[CONSOLE_CODE_HEADER] = code;
  let body: string | undefined;
  if (opts.body !== undefined) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(opts.body);
  }
  let res: Response;
  try {
    res = await fetch(buildUrl(path, opts.query), {
      method,
      headers,
      body,
      credentials: "same-origin",
      signal: opts.signal,
    });
  } catch (e) {
    if (e instanceof DOMException && e.name === "AbortError") throw e;
    throw new ApiError(0, "network", "Can't reach the management server");
  }

  const text = await res.text();
  let data: unknown = undefined;
  if (text !== "") {
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
  }

  if (!res.ok) {
    const err = isObj(data) && isObj(data["error"]) ? (data["error"] as Record<string, unknown>) : null;
    const code = typeof err?.["code"] === "string" ? (err["code"] as string) : `http_${res.status}`;
    const message =
      typeof err?.["message"] === "string" && err["message"] !== ""
        ? (err["message"] as string)
        : typeof data === "string" && data.length < 300 && data.trim() !== ""
          ? data
          : res.statusText || `HTTP ${res.status}`;
    const apiErr = new ApiError(res.status, code, message, err?.["details"]);
    if (res.status === 401 && !opts.noAuthRedirect) unauthorizedHandler?.();
    throw apiErr;
  }
  return (data === undefined ? {} : data) as T;
}

/**
 * Sends [body] as the raw request body (`application/octet-stream`, e.g. a firmware image) with upload progress
 * ([onProgress]: 0-1), as `request` does otherwise (CSRF header, the session cookie, ApiError, the 401 handler). Uses
 * XMLHttpRequest, which reports the upload's progress; the demo (a mock server inside the page answers fetch only) uses
 * fetch.
 */
export function uploadBinary<T>(path: string, body: Blob, query: Record<string, QueryValue>, onProgress: (fraction: number) => void,
  opts: { demo?: boolean; signal?: AbortSignal } = {}): Promise<T> {
  const url = buildUrl(path, query);
  const fail = (status: number, data: unknown, statusText: string): ApiError => {
    const err = isObj(data) && isObj(data["error"]) ? (data["error"] as Record<string, unknown>) : null;
    const code = typeof err?.["code"] === "string" ? (err["code"] as string) : `http_${status}`;
    const message = typeof err?.["message"] === "string" && err["message"] !== "" ? (err["message"] as string)
      : status === 0 ? "Can't reach the management server" : statusText || `HTTP ${status}`;
    if (status === 401) unauthorizedHandler?.();
    return new ApiError(status, status === 0 ? "network" : code, message, err?.["details"]);
  };
  const parseBody = (text: string): unknown => {
    try {
      return text ? JSON.parse(text) : undefined;
    } catch {
      return text;
    }
  };
  if (opts.demo || typeof XMLHttpRequest === "undefined") {
    return fetch(url, { method: "POST", body, credentials: "same-origin", signal: opts.signal,
      headers: { Accept: "application/json", [CSRF_HEADER]: CSRF_VALUE, "Content-Type": "application/octet-stream" } })
      .then(async (res) => {
        const data = parseBody(await res.text());
        if (!res.ok) throw fail(res.status, data, res.statusText);
        onProgress(1);
        return (data ?? {}) as T;
      });
  }
  return new Promise<T>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", url);
    xhr.setRequestHeader("Accept", "application/json");
    xhr.setRequestHeader(CSRF_HEADER, CSRF_VALUE);
    xhr.setRequestHeader("Content-Type", "application/octet-stream");
    xhr.withCredentials = true;
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable && e.total > 0) onProgress(e.loaded / e.total);
    };
    xhr.onload = () => {
      const data = parseBody(xhr.responseText);
      if (xhr.status >= 200 && xhr.status < 300) resolve((data ?? {}) as T);
      else reject(fail(xhr.status, data, xhr.statusText));
    };
    xhr.onerror = () => reject(fail(0, undefined, ""));
    xhr.onabort = () => reject(new DOMException("The upload was cancelled", "AbortError"));
    opts.signal?.addEventListener("abort", () => xhr.abort());
    xhr.send(body);
  });
}

export const api = {
  get: <T>(path: string, query?: Record<string, QueryValue>, opts: Omit<RequestOptions, "query" | "body"> = {}) =>
    request<T>("GET", path, { ...opts, query }),
  post: <T>(path: string, body?: unknown, opts: Omit<RequestOptions, "body"> = {}) =>
    request<T>("POST", path, { ...opts, body: body ?? {} }),
  put: <T>(path: string, body?: unknown, opts: Omit<RequestOptions, "body"> = {}) =>
    request<T>("PUT", path, { ...opts, body: body ?? {} }),
  patch: <T>(path: string, body?: unknown, opts: Omit<RequestOptions, "body"> = {}) =>
    request<T>("PATCH", path, { ...opts, body: body ?? {} }),
  del: <T>(path: string, opts: RequestOptions = {}) => request<T>("DELETE", path, opts),
};

/** Path segment, encoded. */
export function seg(v: string): string {
  return encodeURIComponent(v);
}
