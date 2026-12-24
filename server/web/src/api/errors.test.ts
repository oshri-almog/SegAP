/* humanize(): the server's coded errors (API.md, Errors) worded for people. */
import { describe, expect, it } from "vitest";
import { ApiError } from "./client";
import { CONSOLE_CODE_MESSAGE, humanize, invalidRefusedBy, isRoleCheck, refusalProblems, sentence, tsChecksOf, unitSaveRefusalTitle } from "./errors";

const UNAPPROVED =
  "the phone this unit is reached through now (Field S10) is not approved for it: the server neither sends it the unit's login " +
  "nor reads or changes the unit through it. To allow it, an admin approves the phone on the unit's page, or puts the phone and " +
  "the unit in the same site";

const ROLE = "Your role doesn't allow this. Ask an admin.";

describe("humanize", () => {
  it("shows the server's message for a 403 node_unapproved, naming the phone and the fix", () => {
    const h = humanize(new ApiError(403, "node_unapproved", UNAPPROVED));
    expect(h.title).toBe("Phone not approved for this unit");
    expect(h.message).toBe(sentence(UNAPPROVED));
    expect(h.message).toContain("(Field S10) is not approved for it");
    expect(h.message).not.toBe(ROLE);
  });

  it("shows the server's message for the unit's own refusals (node_auth, node_forbidden)", () => {
    const auth = humanize(new ApiError(403, "node_auth", "the unit refused the login: set its admin login on the node page"));
    expect(auth.title).toBe("The unit refused the login");
    expect(auth.message).toBe("The unit refused the login: set its admin login on the node page.");
    const off = humanize(new ApiError(403, "node_forbidden", "this unit refuses admin calls from its uplink side (remote admin off)"));
    expect(off.title).toBe("The unit refuses admin calls");
    expect(off.message).toBe("This unit refuses admin calls from its uplink side (remote admin off)");
  });

  it("gives only the plain role check the fixed role sentence", () => {
    for (const m of ["needs the operator role", "needs the admin role", "not allowed for your role"]) {
      const e = new ApiError(403, "forbidden", m);
      expect(isRoleCheck(e)).toBe(true);
      expect(humanize(e)).toMatchObject({ title: "Not allowed", message: ROLE });
    }
  });

  it("shows every other forbidden as the server words it (a site change, CSRF, the tailnet, setup)", () => {
    const site = new ApiError(403, "forbidden", "only admins move units between sites (a unit's site approves that site's phones for the unit)");
    expect(isRoleCheck(site)).toBe(false);
    expect(humanize(site).message).toBe("Only admins move units between sites (a unit's site approves that site's phones for the unit)");
    expect(humanize(new ApiError(403, "forbidden", "connect through the tailnet")).message).toBe("Connect through the tailnet.");
    expect(humanize(new ApiError(403, "forbidden", "missing X-Requested-With header")).message).toBe("Missing X-Requested-With header.");
    expect(humanize(new ApiError(403, "forbidden", "only admins see secrets")).message).toBe("Only admins see secrets.");
  });

  it("shows the server's message for 504, 423 and 409", () => {
    const t = humanize(new ApiError(504, "device_timeout", "the device did not answer config.get in 20 s"));
    expect(t).toMatchObject({ title: "No answer from the device", message: "The device did not answer config.get in 20 s." });
    const u = humanize(new ApiError(504, "node_unreachable", "the phone cannot open this unit's web API at 192.168.150.20"));
    expect(u).toMatchObject({ title: "Can't reach the unit", message: "The phone cannot open this unit's web API at 192.168.150.20." });
    const o = humanize(new ApiError(423, "offline", "no phone reaches this unit"));
    expect(o).toMatchObject({ title: "Offline", message: "No phone reaches this unit." });
    // the server's words for a device not connected, and the fallback without a message: device, not phone
    expect(humanize(new ApiError(423, "offline", "the device is not connected")).message).toBe("The device is not connected.");
    expect(humanize(new ApiError(423, "", ""))).toMatchObject({ title: "Device offline", message: expect.stringMatching(/^The device is not connected/) });
    const c = humanize(new ApiError(409, "conflict", "the unit's configuration changed since you loaded it; reload and try again", { rev: "abc" }));
    expect(c).toMatchObject({ title: "Changed meanwhile", message: "The unit's configuration changed since you loaded it; reload and try again." });
  });

  it("words the phone's refusals by its agentCode (unavailable, busy) and keeps the app's message", () => {
    const un = humanize(new ApiError(502, "device_error", "changing a USB link needs root on this phone", { agentCode: "unavailable" }));
    expect(un).toMatchObject({ title: "Not available on this device", message: "Changing a USB link needs root on this phone." });
    const busy = humanize(new ApiError(502, "device_error", "the engine is starting", { agentCode: "busy" }));
    expect(busy.title).toBe("The device is busy");
    const unit = humanize(new ApiError(502, "device_error", "the unit answered 500: oops"));
    expect(unit).toMatchObject({ title: "Refused", message: "The unit answered 500: oops." });
  });

  it("shows the rest of the coded errors with their message", () => {
    expect(humanize(new ApiError(429, "rate_limited", "too many attempts; wait a minute")).message).toBe("Too many attempts; wait a minute.");
    expect(humanize(new ApiError(404, "not_found", "no such revision")).message).toBe("No such revision.");
    expect(humanize(new ApiError(503, "query_too_large", "narrow the time window")).message).toBe("Narrow the time window.");
    // a code this UI doesn't know yet still shows what the server said
    expect(humanize(new ApiError(418, "teapot", "short and stout"))).toMatchObject({ title: "Request failed", message: "Short and stout." });
  });

  it("falls back to the status when the server sent no error body", () => {
    expect(humanize(new ApiError(0, "network", "Can't reach the management server")).title).toBe("Server unreachable");
    expect(humanize(new ApiError(403, "http_403", "Forbidden")).message).toBe(ROLE);
    expect(humanize(new ApiError(504, "http_504", "Gateway Timeout")).title).toBe("No answer");
    expect(humanize(new ApiError(502, "http_502", "Bad Gateway")).title).toBe("Bad gateway");
  });

  it("titles the Tailscale codes and keeps the server's message (API.md, Errors)", () => {
    const cases: [number, string, string, string][] = [
      [503, "tailscale_unavailable", "the Tailscale helper is not answering", "Tailscale not available"],
      [409, "tailscale_no_credentials", "needs Tailscale API access that can approve machines", "Needs Tailscale API access"],
      [409, "tailscale_state", "this server is already logged in", "Not possible right now"],
      [409, "tailscale_self", "renaming this server changes its HTTPS address: confirm it", "This server's own machine"],
      [400, "tailscale_credential", "the OAuth client failed its checks", "Check failed"],
      [502, "tailscale_api", "Tailscale answered 500: internal error", "Tailscale API error"],
    ];
    for (const [status, code, message, title] of cases) {
      const h = humanize(new ApiError(status, code, message));
      expect(h.title).toBe(title);
      expect(h.message).toBe(sentence(message));
      expect(h.title).not.toBe("Request failed");
    }
  });

  it("appends the Tailscale request ID to a tailscale_api error", () => {
    const h = humanize(new ApiError(502, "tailscale_api", "Tailscale answered 403: calling actor does not have enough permissions.", { status: 403, requestId: "a1b2c3" }));
    expect(h.message).toBe("Tailscale answered 403: calling actor does not have enough permissions (Tailscale request a1b2c3)");
    // no ID: the message alone
    expect(humanize(new ApiError(502, "tailscale_api", "no answer from the Tailscale API", { status: null })).message).toBe("No answer from the Tailscale API.");
  });

  it("lists the failed checks of a tailscale_credential", () => {
    const checks = [
      { name: "Format", ok: true, message: "an OAuth client" },
      { name: "Scopes", ok: false, message: "the client cannot read devices (needs Devices: Core, read or write)" },
      { name: "Same tailnet", ok: null, message: "could not check: this server is not logged in" },
    ];
    const e = new ApiError(400, "tailscale_credential", "the OAuth client failed its checks", { checks });
    expect(tsChecksOf(e.details)).toEqual(checks);
    expect(humanize(e).problems).toEqual(["The client cannot read devices (needs Devices: Core, read or write)"]);
    // malformed entries are dropped
    expect(tsChecksOf({ checks: [{ name: "x" }, "y", null, { name: "z", ok: "yes", message: "m" }] })).toEqual([]);
    expect(tsChecksOf(undefined)).toEqual([]);
  });

  it("tells the local console's 403 console_code how to get a fresh link", () => {
    const h = humanize(new ApiError(403, "console_code", "the console code is missing or wrong"));
    expect(h).toMatchObject({ title: "Console code needed", message: CONSOLE_CODE_MESSAGE });
    expect(h.message).toContain("docker compose exec server node api/dist/tools/tscheck.js");
  });

  it("keeps the zod problems", () => {
    const h = humanize(new ApiError(400, "invalid", "bases: too big", [{ path: "bases", message: "too big" }]));
    expect(h).toMatchObject({ title: "Not accepted", message: "Bases: too big.", problems: ["bases: too big"] });
  });
});

describe("sentence", () => {
  it("capitalizes and ends a phrase once", () => {
    expect(sentence("the unit is offline")).toBe("The unit is offline.");
    expect(sentence("Done.")).toBe("Done.");
    expect(sentence("only admins see secrets (audited)")).toBe("Only admins see secrets (audited)");
    expect(sentence("")).toBe("");
  });
});

describe("invalidRefusedBy", () => {
  it("tells the server's own checks from the refusal of the phone or unit it passes on", () => {
    // the server's schema (zod issues) and its other checks (no details)
    expect(invalidRefusedBy(new ApiError(400, "invalid", "comment: too big", [{ path: "comment", message: "too big" }]))).toBe("server");
    expect(invalidRefusedBy(new ApiError(400, "invalid", "no stored value for the masked secret at sys.admin_pass"))).toBe("server");
    expect(invalidRefusedBy(new ApiError(400, "invalid", "groups is not a list"))).toBe("server");
    // the app's own list of problems (PROTOCOL.md config.put), or its agentCode when it sent no list
    expect(invalidRefusedBy(new ApiError(400, "invalid", "Home: bad gateway", ["Home: bad gateway"]))).toBe("phone");
    expect(invalidRefusedBy(new ApiError(400, "invalid", "config is missing", { agentCode: "invalid" }))).toBe("phone");
    // the board's own 400, as pushNodeConfig words it
    expect(invalidRefusedBy(new ApiError(400, "invalid", "the unit refused the configuration: bad channel"))).toBe("unit");
  });

  it("titles a unit's save by where it failed: the unit's own answer, the phone or the board on its USB, the server", () => {
    // the unit answered: its refusal (400) or another error status (502 without the app's code)
    expect(unitSaveRefusalTitle(new ApiError(400, "invalid", "the unit refused the configuration: bad channel"))).toBe("The unit refused the configuration");
    expect(unitSaveRefusalTitle(new ApiError(502, "device_error", "the unit answered 500: flash write failed"))).toBe("The unit refused the configuration");
    // the app refused the node.http request itself: the unit never saw it
    expect(unitSaveRefusalTitle(new ApiError(400, "invalid", "body is larger than 256 KB", { agentCode: "invalid" })))
      .toBe("The device refused to send the configuration");
    // the phone could not get it to the board on its USB, or failed otherwise
    expect(unitSaveRefusalTitle(new ApiError(502, "device_error", "the board does not answer", { agentCode: "unavailable" })))
      .toBe("The device can't reach the board");
    expect(unitSaveRefusalTitle(new ApiError(502, "device_error", "wait until the hotspot has finished starting", { agentCode: "busy" })))
      .toBe("The device is busy");
    expect(unitSaveRefusalTitle(new ApiError(502, "device_error", "IOException", { agentCode: "failed" }))).toBe("The device could not send the configuration");
    // the server's own checks
    expect(unitSaveRefusalTitle(new ApiError(400, "invalid", "no stored value for the masked secret at sys.admin_pass"))).toBe("The server rejected the configuration");
  });

  it("lists the problems in the details, else the message", () => {
    expect(refusalProblems(new ApiError(400, "invalid", "a; b", ["a", "b"]))).toEqual(["a", "b"]);
    expect(refusalProblems(new ApiError(400, "invalid", "comment: too big", [{ path: "comment", message: "too big" }]))).toEqual(["comment: too big"]);
    expect(refusalProblems(new ApiError(400, "invalid", "groups is not a list"))).toEqual(["Groups is not a list."]);
    expect(refusalProblems(new ApiError(400, "invalid", "config is missing", { agentCode: "invalid" }))).toEqual(["Config is missing."]);
  });
});
