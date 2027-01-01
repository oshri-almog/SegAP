/*
 * API errors worded for people, and the notifications that show them. The server's `code` says what happened and
 * its `message` is written for people (API.md, Errors): it is shown for every coded error, except the plain role
 * check, which gets a fixed sentence. Errors without a server body (a proxy, the network) fall back to the status.
 */
import { notifications } from "@mantine/notifications";
import { installTexts, type InstallKind, type TsCheck } from "@segap/shared";
import { isObj } from "../lib/json";
import { ApiError } from "./client";

export interface HumanError {
  title: string;
  message: string;
  problems: string[];
}

/** The problem strings in an error's details (the phone's `invalid` list, or zod issues from the server). */
export function problemsOf(details: unknown): string[] {
  if (Array.isArray(details)) {
    return details
      .map((d) => {
        if (typeof d === "string") return d;
        if (isObj(d)) {
          const msg = typeof d["message"] === "string" ? d["message"] : null;
          const path = Array.isArray(d["path"]) ? d["path"].join(".") : typeof d["path"] === "string" ? d["path"] : "";
          if (msg) return path ? `${path}: ${msg}` : msg;
        }
        return null;
      })
      .filter((x): x is string => x !== null);
  }
  if (isObj(details)) {
    for (const k of ["problems", "issues", "errors", "details"]) {
      const inner = problemsOf(details[k]);
      if (inner.length > 0) return inner;
    }
    if (isObj(details["error"])) return problemsOf(details["error"]["details"]);
  }
  return [];
}

/** The phone's own error message inside a 502 `device_error`. */
function deviceMessage(details: unknown): string | null {
  if (!isObj(details)) return null;
  const e = details["error"];
  if (isObj(e) && typeof e["message"] === "string" && e["message"] !== "") return e["message"];
  if (typeof e === "string") return e;
  if (typeof details["message"] === "string") return details["message"];
  return null;
}

/** The phone's code inside a 502 `device_error` (`details.agentCode`, e.g. "unavailable", "busy"). */
function agentCodeOf(details: unknown): string | null {
  return isObj(details) && typeof details["agentCode"] === "string" ? details["agentCode"] : null;
}

/**
 * Who refused a save that failed with 400 `invalid`: "phone", the phone's app, "unit", the unit, or "server", the
 * server's own checks (its schema, whose `details` are zod issues `{ path, message }`; a masked password with
 * nothing stored behind it; a phone configuration it can't read). The server passes the app's refusal on with the
 * app's own list of problem strings as `details` (PROTOCOL.md, config.put), or with the app's `agentCode` when the
 * app sent no list (for a unit's save: the app refused the node.http request itself, which never reached the
 * unit), and words the unit's own refusal "the unit refused the configuration: …" (pushNodeConfig).
 */
export function invalidRefusedBy(err: ApiError): "phone" | "unit" | "server" {
  const d = err.details;
  if (Array.isArray(d) && d.every((x) => typeof x === "string")) return "phone";
  if (agentCodeOf(d) !== null) return "phone";
  return /^the unit refused\b/i.test(err.message.trim()) ? "unit" : "server";
}

/**
 * The title of a unit's save that failed with 400 `invalid` (invalidRefusedBy) or 502 `device_error`. A 502 with
 * the app's `agentCode` failed at the phone: "unavailable", the board (on its USB, or the unit relayed over HaLow) does not answer; "busy", the
 * phone is busy. A 502 without one is the unit's own answer, an error status the server passes on ("the unit
 * answered 500: …").
 */
export function unitSaveRefusalTitle(err: ApiError): string {
  const code = agentCodeOf(err.details);
  const by = err.code === "device_error" ? (code !== null ? "phone" : "unit") : invalidRefusedBy(err);
  if (by === "server") return "The server rejected the configuration";
  if (by === "unit") return "The unit refused the configuration";
  if (code === "unavailable") return "The device can't reach the board";
  if (code === "busy") return "The device is busy";
  if (code === null || code === "invalid") return "The device refused to send the configuration";
  return "The device could not send the configuration";
}

/** What a refused save lists: the problems in its details, else its message. */
export function refusalProblems(err: ApiError): string[] {
  const p = problemsOf(err.details);
  return p.length > 0 ? p : [sentence(err.message)];
}

/** The server's messages are lowercase phrases ("the unit is offline"): shown as a sentence. */
export function sentence(s: string): string {
  const t = s.trim();
  if (t === "") return t;
  const first = t.charAt(0).toUpperCase() + t.slice(1);
  return /[.!?)]$/.test(first) ? first : `${first}.`;
}

const ROLE_MESSAGE = "Your role doesn't allow this. Ask an admin.";

/** A 403 `console_code` on the local console: the page has no console code, or an old one (the server restarted). */
const consoleCodeMessage = (kind: InstallKind) => {
  const t = installTexts(kind);
  return `The console code is missing or out of date. On ${t.host} run: ${t.consoleLink}, and open the link it prints.`;
};
export const CONSOLE_CODE_MESSAGE = consoleCodeMessage("docker");

/** The checks of a Tailscale credential save that failed (400 `tailscale_credential`, `details.checks`). */
export function tsChecksOf(details: unknown): TsCheck[] {
  const list = isObj(details) && Array.isArray(details["checks"]) ? details["checks"] : Array.isArray(details) ? details : [];
  return list.filter(
    (c): c is TsCheck =>
      isObj(c) && typeof c["name"] === "string" && typeof c["message"] === "string" && (c["ok"] === true || c["ok"] === false || c["ok"] === null),
  );
}

/** The Tailscale API's request ID in a 502 `tailscale_api` (`details.requestId`): what Tailscale support asks for. */
function tsRequestIdOf(details: unknown): string | null {
  return isObj(details) && typeof details["requestId"] === "string" && details["requestId"] !== "" ? details["requestId"] : null;
}

/**
 * A `forbidden` from the plain role check (requireRole: "needs the operator role", or the default "not allowed for
 * your role"). Every other `forbidden` says something specific (only admins move units between sites, a missing
 * CSRF header, not through the tailnet, a wrong setup token…) and is shown as the server words it.
 */
export function isRoleCheck(err: ApiError): boolean {
  if (err.status !== 403 || err.code !== "forbidden") return false;
  const m = err.message.trim();
  return m === "" || /^needs the \w+ role$/.test(m) || m === "not allowed for your role";
}

/** Whether the request reached the server and it answered with its own `{ error: { code, message } }`. */
const fromServer = (err: ApiError) => err.code !== "network" && !err.code.startsWith("http_");

export function humanize(err: unknown): HumanError {
  if (!(err instanceof ApiError)) {
    const message = err instanceof Error ? err.message : String(err);
    return { title: "Something went wrong", message, problems: [] };
  }
  const problems = problemsOf(err.details);
  const said = sentence(err.message);
  const h = (title: string, message: string = said): HumanError => ({ title, message: message || said, problems });

  if (err.status === 0 || err.code === "network") {
    return h("Server unreachable", "Can't reach the management server. Check the connection and try again.");
  }
  if (fromServer(err)) {
    switch (err.code) {
      case "invalid":
        return h("Not accepted", said || "The request was not valid.");
      case "unauthenticated":
        return h("Signed out", "Your session has ended. Please sign in again.");
      case "forbidden":
        return isRoleCheck(err) ? h("Not allowed", ROLE_MESSAGE) : h("Not allowed");
      case "node_unapproved":
        return h("Phone not approved for this unit");
      case "node_auth":
        return h("The unit refused the login");
      case "node_forbidden":
        return h("The unit refuses admin calls");
      case "node_unreachable":
        return h("Can't reach the unit");
      case "node_unpaired":
        return h("The unit is not paired");
      case "node_fw_unsupported":
        return h("Needs HaLowRouter 1.9");
      case "node_signature":
        return h("Not signed by the unit");
      case "node_pair_refused":
        return h("The unit refused to pair");
      case "node_pending_confirm":
        return h("A change is waiting for its confirm");
      case "config_conflict":
        return h("Changed on the unit", said || "The unit's configuration changed meanwhile. Reload and edit again.");
      case "guard_unacknowledged":
        return h("Needs your acknowledgement");
      case "job_refused":
        return h("The job can't start");
      case "agent_unsigned":
        return h("The phone can't relay signed calls");
      case "agent_unsupported":
        return h("Not possible through this phone");
      case "not_found":
        return h("Not found", said || "It may have been deleted meanwhile.");
      case "conflict":
        return h("Changed meanwhile", said || "Someone changed this meanwhile. Reload and try again.");
      case "offline":
        return h("Offline");
      case "rate_limited":
        return h("Too many attempts", said || "Wait a minute and try again.");
      case "device_timeout":
        return h("No answer from the device");
      case "device_error": {
        const agent = agentCodeOf(err.details);
        const m = deviceMessage(err.details);
        if (agent === "unavailable") return h("Not available on this device", m ? sentence(m) : said);
        if (agent === "busy") return h("The device is busy", m ? sentence(m) : said);
        return h(agent ? "The device refused" : "Refused", m ? `The device answered with an error: ${m}` : said);
      }
      case "query_too_large":
        return h("Too much to analyse");
      case "tailscale_unavailable":
        return h("Tailscale not available");
      case "tailscale_no_credentials":
        return h("Needs Tailscale API access");
      case "tailscale_state":
        return h("Not possible right now");
      case "tailscale_self":
        return h("This server's own machine");
      case "tailscale_credential": {
        // the failed checks are the problems (the others passed or were skipped)
        const failed = tsChecksOf(err.details).filter((c) => c.ok === false);
        return { title: "Check failed", message: said, problems: failed.length > 0 ? failed.map((c) => sentence(c.message)) : problems };
      }
      case "tailscale_api": {
        const id = tsRequestIdOf(err.details);
        const m = err.message.trim().replace(/\.$/, "");
        return h("Tailscale API error", id ? sentence(`${m} (Tailscale request ${id})`) : said);
      }
      case "console_code":
        // details.install: a server from the Debian package says so
        return h("Console code needed", consoleCodeMessage(isObj(err.details) && err.details["install"] === "deb" ? "deb" : "docker"));
      case "internal":
        return h("Server error");
      default:
        // a code this UI does not know yet: the server's message still says what happened
        if (said) return h(err.status >= 500 ? "Server error" : "Request failed");
    }
  }
  // no error body from the server (a proxy, a restart): the status says what kind of failure it was
  switch (err.status) {
    case 400:
      return h("Not accepted", "The request was not valid.");
    case 401:
      return h("Signed out", "Your session has ended. Please sign in again.");
    case 403:
      return h("Not allowed", ROLE_MESSAGE);
    case 404:
      return h("Not found", "It may have been deleted meanwhile.");
    case 409:
      return h("Changed meanwhile", "Someone changed this meanwhile. Reload and try again.");
    case 423:
      return h("Device offline", "The device is not connected to the management server right now, so it can't do this. Try again when it is back online.");
    case 429:
      return h("Too many attempts", "Wait a minute and try again.");
    case 502:
      return h("Bad gateway", said || "The server answered through a proxy with an error.");
    case 504:
      return h("No answer", "The answer did not come in time. Try again in a moment.");
    default:
      return h(err.status >= 500 ? "Server error" : "Request failed", said);
  }
}

export function notifyError(err: unknown, title?: string): void {
  const h = humanize(err);
  notifications.show({
    color: "red",
    title: title ?? h.title,
    message: h.problems.length > 0 ? `${h.message} ${h.problems.slice(0, 5).join("; ")}` : h.message,
    autoClose: 8000,
  });
}

export function notifySuccess(message: string, title?: string): void {
  notifications.show({ color: "teal", title, message, autoClose: 4000 });
}

export function isApiError(err: unknown, status?: number): err is ApiError {
  return err instanceof ApiError && (status === undefined || err.status === status);
}
