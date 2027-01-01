/*
 * The server's client for tshelper (tailscale/helper.ts), over the helper's unix socket in the tshelper-sock
 * volume (MGMT_TS_HELPER). The server never reaches tailscaled itself: this is all it can read or change.
 *
 * Errors: the helper not answering (no socket, refused, reset, no permission, too slow) and tailscaled not
 * answering behind it are TsUnavailable. The helper answers within HELPER_ANSWER_MS and this client waits
 * longer (HELPER_WAIT_MS), so a tailscaled that does not answer is reported as tailscaled, not as the helper.
 * A change refused in the current state (or while another change runs) is TsStateError; anything else is an
 * Error whose message has keys and login links redacted. An auth key travels only in a request body over the
 * socket, never in a log line or an error.
 */
import http from "node:http";
import { installTexts, type InstallKind } from "@segap/shared";
import type { FunnelView } from "./funnel.js";
import { HELPER_ANSWER_MS, redactSecrets, type FunnelChange, type IpnStatus, type KeyLoginResult, type WhoIs } from "./types.js";

/** tshelper (reason "helper") or tailscaled behind it ("tailscaled") is not answering. */
export class TsUnavailable extends Error {
  /** [install]: how this server was installed, for the message. */
  constructor(public reason: "helper" | "tailscaled", public detail: string, public install: InstallKind = "docker") {
    super(reason === "helper" ? "the Tailscale helper (tshelper) is not answering" : `${installTexts(install).tailscaled} is not answering`);
  }
}

/** The change is not possible in Tailscale's current state ([state]), or "busy": another change is running. */
export class TsStateError extends Error {
  constructor(public state: string) {
    super(`not possible while Tailscale is ${state}`);
  }
}

/** How long the server waits for the helper: its answer limit (HELPER_ANSWER_MS) and a margin. */
export const HELPER_WAIT_MS = {
  status: HELPER_ANSWER_MS.read + 1_000,
  /** whois, prefs and the changes other than a key login (the default timeoutMs). */
  other: HELPER_ANSWER_MS.change + 2_000,
  keyLogin: HELPER_ANSWER_MS.keyLogin + 5_000,
} as const;

export class TsHelper {
  private socketPath: string;
  private timeoutMs: number;
  /** How this server was installed, for the messages of TsUnavailable. */
  readonly install: InstallKind;

  constructor(opts: { socketPath: string; timeoutMs?: number; install?: InstallKind }) {
    this.install = opts.install ?? "docker";
    this.socketPath = opts.socketPath;
    this.timeoutMs = opts.timeoutMs ?? HELPER_WAIT_MS.other;
  }

  status(peers: boolean): Promise<IpnStatus> {
    return this.request<IpnStatus>("GET", `/v1/status?peers=${peers ? 1 : 0}`, undefined, Math.min(HELPER_WAIT_MS.status, this.timeoutMs));
  }

  /** The machine with [ip]; null when none has it. */
  async whois(ip: string): Promise<WhoIs | null> {
    try {
      return await this.request<WhoIs>("GET", "/v1/whois?addr=" + encodeURIComponent(ip));
    } catch (err) {
      if (err instanceof TsHelperError && err.status === 404) return null;
      throw err;
    }
  }

  prefs(): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>("GET", "/v1/prefs");
  }

  /** Asks for a login link (NeedsLogin only); [fresh]: a new one. The link then shows in status().AuthURL. */
  async loginLink(fresh: boolean): Promise<void> {
    await this.request("POST", "/v1/login/link", { fresh });
  }

  /** Logs in with an auth key (NeedsLogin only). A refused key is a result ({ok: false}), not an error. */
  loginWithKey(key: string): Promise<KeyLoginResult> {
    return this.request<KeyLoginResult>("POST", "/v1/login/key", { key }, HELPER_WAIT_MS.keyLogin);
  }

  /** Logs this server out of the tailnet (Running only). */
  async logout(): Promise<void> {
    await this.request("POST", "/v1/logout", {});
  }

  /** Turns Tailscale back on after `tailscale down` (Stopped only). */
  async resume(): Promise<void> {
    await this.request("POST", "/v1/resume", {});
  }

  /** The public enrollment Funnel as tailscaled has it. */
  funnel(): Promise<FunnelView> {
    return this.request<FunnelView>("GET", "/v1/funnel", undefined, Math.min(HELPER_WAIT_MS.status, this.timeoutMs));
  }

  /** Publishes POST /api/v1/agent/enroll on 8443 through Funnel (Running only); the helper builds the configuration. */
  funnelOn(): Promise<FunnelChange> {
    return this.request<FunnelChange>("POST", "/v1/funnel/on", {});
  }

  /** Removes the Funnel (and anything on 8443). */
  funnelOff(): Promise<FunnelChange> {
    return this.request<FunnelChange>("POST", "/v1/funnel/off", {});
  }

  private request<T>(method: "GET" | "POST", path: string, body?: unknown, timeoutMs = this.timeoutMs): Promise<T> {
    const data = body === undefined ? undefined : JSON.stringify(body);
    return new Promise<T>((resolve, reject) => {
      const req = http.request(
        {
          socketPath: this.socketPath,
          method,
          path,
          agent: false,
          headers: data !== undefined ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) } : {},
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("error", (err) => fail(err));
          res.on("end", () => {
            clearTimeout(timer);
            const status = res.statusCode ?? 0;
            const text = Buffer.concat(chunks).toString("utf8");
            let json: unknown;
            try {
              json = text.trim() === "" ? undefined : JSON.parse(text);
            } catch {
              json = undefined;
            }
            if (status >= 200 && status <= 299) {
              if (json === undefined && status !== 204 && text.trim() !== "") reject(new Error(`tshelper answered ${method} ${path.split("?")[0]} with something that is not JSON`));
              else resolve(json as T);
              return;
            }
            reject(helperError(status, json, text, this.install));
          });
        },
      );
      const fail = (err: unknown) => {
        clearTimeout(timer);
        reject(err instanceof TsUnavailable ? err : new TsUnavailable("helper", socketErrorCode(err), this.install));
      };
      const timer = setTimeout(() => req.destroy(new TsUnavailable("helper", "timeout", this.install)), timeoutMs);
      req.on("error", fail);
      req.end(data);
    });
  }
}

/** Any other refusal by the helper: [status] and [code] as it answered (400 invalid, 502 localapi, ...). */
export class TsHelperError extends Error {
  constructor(public status: number, public code: string, message: string) {
    super(message);
  }
}

function helperError(status: number, json: unknown, text: string, install: InstallKind): Error {
  const b = json && typeof json === "object" ? (json as Record<string, unknown>) : {};
  const code = typeof b["error"] === "string" ? b["error"] : "";
  const str = (v: unknown) => (typeof v === "string" ? redactSecrets(v) : "");
  if (status === 503 && code === "tailscaled") return new TsUnavailable("tailscaled", str(b["detail"]) || str(b["message"]) || "not answering", install);
  if (status === 409 && code === "state") return new TsStateError(typeof b["state"] === "string" ? b["state"] : "unknown");
  if (status === 409 && code === "busy") return new TsStateError("busy");
  const message = str(b["message"]) || redactSecrets(text.trim().slice(0, 300)) || `HTTP ${status}`;
  return new TsHelperError(status, code, `tshelper: ${message}`);
}

function socketErrorCode(err: unknown): string {
  const e = err as { code?: unknown; message?: unknown } | null;
  return typeof e?.code === "string" ? e.code : redactSecrets(String(e?.message ?? err));
}
