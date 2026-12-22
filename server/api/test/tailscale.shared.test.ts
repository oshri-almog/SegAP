/*
 * The shared Tailscale contract (shared/src/tailscale.ts): request schemas and the pure helpers the server and the
 * web UI both use. No database.
 */
import { describe, expect, it } from "vitest";
import * as shared from "@segap/shared";
import {
  expiryLevel, machineLabel, machineNameSchema, parseTsKey, tailnetNodeIdSchema, TS_STATES, tsApiCredentialSchema,
  tsAuthKeySchema, tsKeyExpirySchema, tsLoginSchema, tsLogoutSchema, tsRenameSchema, tsSettingsPatchSchema,
  tsSettingsSchema, tsTagSchema, tsTagSelfSchema,
} from "@segap/shared";

const DAY = 86_400_000;
const NOW = Date.parse("2026-06-01T12:00:00.000Z");
const at = (ms: number) => new Date(NOW + ms).toISOString();

// Synthetic keys in Tailscale's format (tskey-<kind>-<id>-<secret>); none of them is real. Built at run time so
// that secret scanners do not take the file for a leak.
const tskey = (kind: string, id: string, secret: string) => ["tskey", kind, id, secret].join("-");
const AUTH_KEY = tskey("auth", "kTest123CNTRL", "abcDEF0123456789");
const CLIENT_SECRET = tskey("client", "kClient42CNTRL", "sEcReT0123456789");
const API_TOKEN = tskey("api", "kToken7CNTRL", "ToKeN0123456789");

/** The first issue's message of a failed parse. */
const issue = (r: { success: boolean; error?: { issues: { message: string }[] } }) => r.error?.issues[0]?.message;

describe("exports", () => {
  it("are reachable from @segap/shared", () => {
    const values = [
      "TS_STATES", "TS_MACHINES_URL", "TS_KEYS_URL", "TS_TRUST_URL", "TS_ACL_URL", "TS_DEFAULT_TAG", "CONSOLE_CODE_HEADER",
      "CONSOLE_START", "CONSOLE_LINK_COMMAND", "machineNameSchema", "tailnetNodeIdSchema", "tsTagSchema", "machineLabel",
      "parseTsKey", "expiryLevel", "tsSettingsSchema", "tsSettingsPatchSchema", "tsApiCredentialSchema", "tsAuthKeySchema",
      "tsLoginSchema", "tsLogoutSchema", "tsRenameSchema", "tsKeyExpirySchema", "tsTagSelfSchema",
    ];
    for (const name of values) expect(shared, name).toHaveProperty(name);
    // the key schema stays private: callers use tsAuthKeySchema or tsLoginSchema
    expect(shared).not.toHaveProperty("authKey");
  });

  it("names the states and the console header", () => {
    expect(TS_STATES).toEqual(["not_configured", "unavailable", "NoState", "NeedsLogin", "NeedsMachineAuth", "Stopped",
      "Starting", "Running", "InUseOtherUser"]);
    expect(shared.CONSOLE_CODE_HEADER).toBe("x-segap-console-code");
    expect(shared.TS_DEFAULT_TAG).toBe("tag:segap-mgmt");
    expect(tsTagSchema.safeParse(shared.TS_DEFAULT_TAG).success).toBe(true);
  });
});

describe("machineNameSchema", () => {
  it("accepts one DNS label of 1-63 characters", () => {
    for (const ok of ["a", "7", "segap-mgmt", "car-headunit-2", "a".repeat(63), "a" + "-".repeat(61) + "b"]) {
      expect(machineNameSchema.safeParse(ok).success, ok).toBe(true);
    }
  });

  it("trims and lowercases before checking", () => {
    expect(machineNameSchema.parse("  Segap-MGMT ")).toBe("segap-mgmt");
    expect(tsRenameSchema.parse({ name: " Car-HeadUnit " })).toEqual({ name: "car-headunit" });
  });

  it("refuses dashes at either end, other characters, empty and over-long names", () => {
    for (const bad of ["", "   ", "-segap", "segap-", "-", "segap_mgmt", "segap.mgmt", "segap mgmt", "ségap", "a".repeat(64)]) {
      const r = machineNameSchema.safeParse(bad);
      expect(r.success, JSON.stringify(bad)).toBe(false);
      expect(issue(r)).toBe("use 1-63 lowercase letters, digits and dashes, not starting or ending with a dash");
    }
  });
});

describe("tailnet IDs and tags", () => {
  it("node IDs are 1-64 letters and digits", () => {
    for (const ok of ["n1234CNTRL", "123456789", "x".repeat(64)]) expect(tailnetNodeIdSchema.safeParse(ok).success, ok).toBe(true);
    for (const bad of ["", "x".repeat(65), "n123-CNTRL", "../device", "n1%2F"]) {
      expect(tailnetNodeIdSchema.safeParse(bad).success, bad).toBe(false);
    }
  });

  it("tags are tag:<letter><letters, digits, dashes>", () => {
    for (const ok of ["tag:segap-mgmt", "tag:a", "tag:Server2", "tag:" + "a".repeat(63)]) {
      expect(tsTagSchema.safeParse(ok).success, ok).toBe(true);
    }
    for (const bad of ["segap-mgmt", "tag:", "tag:1abc", "tag:-a", "tag:a_b", "tag:" + "a".repeat(64), "TAG:a"]) {
      const r = tsTagSchema.safeParse(bad);
      expect(r.success, bad).toBe(false);
      expect(issue(r)).toBe("a tag such as tag:segap-mgmt");
    }
  });
});

describe("machineLabel", () => {
  it("takes the first label of a MagicDNS name", () => {
    expect(machineLabel("segap-mgmt.tail1234.ts.net.")).toBe("segap-mgmt");
    expect(machineLabel("segap-mgmt.tail1234.ts.net")).toBe("segap-mgmt");
    expect(machineLabel("phone")).toBe("phone");
    expect(machineLabel("")).toBe("");
    expect(machineLabel(null)).toBe("");
    expect(machineLabel(undefined)).toBe("");
  });
});

describe("parseTsKey", () => {
  it("reads the kind and the key ID", () => {
    expect(parseTsKey(AUTH_KEY)).toEqual({ kind: "auth", id: "kTest123CNTRL" });
    expect(parseTsKey(CLIENT_SECRET)).toEqual({ kind: "client", id: "kClient42CNTRL" });
    expect(parseTsKey(API_TOKEN)).toEqual({ kind: "api", id: "kToken7CNTRL" });
    expect(parseTsKey(`  ${AUTH_KEY}\n`)).toEqual({ kind: "auth", id: "kTest123CNTRL" });
  });

  it("returns null for anything else", () => {
    for (const bad of [
      "", "tskey-auth-", "tskey-auth-kTest123CNTRL", "tskey-auth-kTest123CNTRL-", "tskey-auth--secret",
      "tskey-scim-kX-secret", "tskey-auth-k_X-secret", "tskey-auth-kX-sec-ret", "xtskey-auth-kX-secret", "TSKEY-AUTH-kX-secret",
    ]) {
      expect(parseTsKey(bad), bad).toBeNull();
    }
  });
});

describe("expiryLevel", () => {
  it("is none without a date, with expiry off, or for a date that does not parse", () => {
    expect(expiryLevel(null, false, NOW)).toBe("none");
    expect(expiryLevel(null, null, NOW)).toBe("none");
    expect(expiryLevel(at(-DAY), true, NOW)).toBe("none");
    expect(expiryLevel(at(DAY), true, NOW)).toBe("none");
    expect(expiryLevel("", false, NOW)).toBe("none");
    expect(expiryLevel("not a date", false, NOW)).toBe("none");
  });

  it("switches at now, 3 days and 14 days", () => {
    const cases: [number, string][] = [
      [-30 * DAY, "expired"],
      [-1, "expired"],
      [0, "expired"],
      [1, "urgent"],
      [3 * DAY - 1, "urgent"],
      [3 * DAY, "soon"],
      [14 * DAY - 1, "soon"],
      [14 * DAY, "ok"],
      [365 * DAY, "ok"],
    ];
    for (const [ms, level] of cases) {
      expect(expiryLevel(at(ms), false, NOW), `${ms} ms`).toBe(level);
      expect(expiryLevel(at(ms), null, NOW), `${ms} ms, disabled unknown`).toBe(level);
    }
  });

  it("uses the clock by default", () => {
    expect(expiryLevel(new Date(Date.now() + 30 * DAY).toISOString(), false)).toBe("ok");
    expect(expiryLevel(new Date(Date.now() - DAY).toISOString(), false)).toBe("expired");
  });
});

describe("tsApiCredentialSchema", () => {
  it("accepts an OAuth client with tags, with or without a typed client ID, and trims", () => {
    expect(tsApiCredentialSchema.parse({ kind: "oauth", secret: ` ${CLIENT_SECRET} `, tags: ["tag:segap-mgmt"] }))
      .toEqual({ kind: "oauth", secret: CLIENT_SECRET, tags: ["tag:segap-mgmt"] });
    expect(tsApiCredentialSchema.parse({ kind: "oauth", clientId: " kClient42CNTRL ", secret: CLIENT_SECRET, tags: ["tag:a", "tag:b"] }))
      .toEqual({ kind: "oauth", clientId: "kClient42CNTRL", secret: CLIENT_SECRET, tags: ["tag:a", "tag:b"] });
  });

  it("refuses an OAuth client without tags, with too many or bad ones, or with the wrong secret", () => {
    const base = { kind: "oauth", secret: CLIENT_SECRET };
    expect(tsApiCredentialSchema.safeParse(base).success).toBe(false);
    expect(tsApiCredentialSchema.safeParse({ ...base, tags: [] }).success).toBe(false);
    expect(tsApiCredentialSchema.safeParse({ ...base, tags: Array.from({ length: 11 }, (_, i) => `tag:t${i}`) }).success).toBe(false);
    expect(tsApiCredentialSchema.safeParse({ ...base, tags: Array.from({ length: 10 }, (_, i) => `tag:t${i}`) }).success).toBe(true);
    expect(tsApiCredentialSchema.safeParse({ ...base, tags: ["segap-mgmt"] }).success).toBe(false);
    expect(tsApiCredentialSchema.safeParse({ ...base, tags: ["tag:a"], clientId: "k-1" }).success).toBe(false);

    for (const secret of [API_TOKEN, AUTH_KEY, "", "tskey-client-kX"]) {
      const r = tsApiCredentialSchema.safeParse({ kind: "oauth", secret, tags: ["tag:a"] });
      expect(r.success, secret).toBe(false);
      expect(issue(r)).toBe("an OAuth client secret starts with tskey-client-");
    }
  });

  it("accepts an API access token and refuses other secrets in its place", () => {
    expect(tsApiCredentialSchema.parse({ kind: "token", token: `${API_TOKEN}\n` })).toEqual({ kind: "token", token: API_TOKEN });
    for (const token of [CLIENT_SECRET, AUTH_KEY, ""]) {
      const r = tsApiCredentialSchema.safeParse({ kind: "token", token });
      expect(r.success, token).toBe(false);
      expect(issue(r)).toBe("an API access token starts with tskey-api-");
    }
  });

  it("refuses an unknown kind or a missing secret", () => {
    expect(tsApiCredentialSchema.safeParse({ kind: "password", token: API_TOKEN }).success).toBe(false);
    expect(tsApiCredentialSchema.safeParse({ token: API_TOKEN }).success).toBe(false);
    expect(tsApiCredentialSchema.safeParse({ kind: "token" }).success).toBe(false);
    expect(tsApiCredentialSchema.safeParse({ kind: "oauth", tags: ["tag:a"] }).success).toBe(false);
  });
});

describe("tsAuthKeySchema and tsLoginSchema", () => {
  it("takes an auth key, trimmed, and an optional expiry date", () => {
    expect(tsAuthKeySchema.parse({ key: ` ${AUTH_KEY} ` })).toEqual({ key: AUTH_KEY });
    expect(tsAuthKeySchema.parse({ key: AUTH_KEY, expiresAt: "2026-09-01T00:00:00Z" }))
      .toEqual({ key: AUTH_KEY, expiresAt: "2026-09-01T00:00:00Z" });
    expect(tsAuthKeySchema.safeParse({ key: AUTH_KEY, expiresAt: "soon" }).success).toBe(false);
    for (const key of [CLIENT_SECRET, API_TOKEN, "tskey-auth-kX", ""]) {
      const r = tsAuthKeySchema.safeParse({ key });
      expect(r.success, key).toBe(false);
      expect(issue(r)).toBe("an auth key starts with tskey-auth-");
    }
  });

  it("knows the four login methods", () => {
    expect(tsLoginSchema.parse({ method: "link" })).toEqual({ method: "link" });
    expect(tsLoginSchema.parse({ method: "link", fresh: true })).toEqual({ method: "link", fresh: true });
    expect(tsLoginSchema.parse({ method: "oauth" })).toEqual({ method: "oauth" });
    expect(tsLoginSchema.parse({ method: "stored-key" })).toEqual({ method: "stored-key" });
    expect(tsLoginSchema.parse({ method: "key", key: AUTH_KEY })).toEqual({ method: "key", key: AUTH_KEY });
    expect(tsLoginSchema.safeParse({ method: "key" }).success).toBe(false);
    expect(tsLoginSchema.safeParse({ method: "key", key: CLIENT_SECRET }).success).toBe(false);
    expect(tsLoginSchema.safeParse({ method: "password" }).success).toBe(false);
    expect(tsLoginSchema.safeParse({}).success).toBe(false);
  });
});

describe("action bodies", () => {
  it("tsTagSelfSchema: confirm must be true", () => {
    expect(tsTagSelfSchema.parse({ confirm: true })).toEqual({ confirm: true });
    expect(tsTagSelfSchema.parse({ confirm: true, tags: ["tag:segap-mgmt"] })).toEqual({ confirm: true, tags: ["tag:segap-mgmt"] });
    expect(tsTagSelfSchema.safeParse({}).success).toBe(false);
    expect(tsTagSelfSchema.safeParse({ confirm: false }).success).toBe(false);
    expect(tsTagSelfSchema.safeParse({ confirm: "true" }).success).toBe(false);
    expect(tsTagSelfSchema.safeParse({ confirm: true, tags: [] }).success).toBe(false);
    expect(tsTagSelfSchema.safeParse({ confirm: true, tags: ["segap-mgmt"] }).success).toBe(false);
  });

  it("tsLogoutSchema: a typed name, autoRelogin off by default", () => {
    expect(tsLogoutSchema.parse({ confirm: "segap-mgmt" })).toEqual({ confirm: "segap-mgmt", autoRelogin: false });
    expect(tsLogoutSchema.parse({ confirm: "segap-mgmt", autoRelogin: true })).toEqual({ confirm: "segap-mgmt", autoRelogin: true });
    expect(tsLogoutSchema.safeParse({ confirm: "" }).success).toBe(false);
    expect(tsLogoutSchema.safeParse({ confirm: "a".repeat(64) }).success).toBe(false);
    expect(tsLogoutSchema.safeParse({}).success).toBe(false);
  });

  it("tsRenameSchema and tsKeyExpirySchema", () => {
    expect(tsRenameSchema.parse({ name: "car-headunit", confirmSelf: true })).toEqual({ name: "car-headunit", confirmSelf: true });
    expect(tsRenameSchema.safeParse({ name: "-bad" }).success).toBe(false);
    expect(tsKeyExpirySchema.parse({ disabled: true })).toEqual({ disabled: true });
    expect(tsKeyExpirySchema.parse({ disabled: false, confirm: true })).toEqual({ disabled: false, confirm: true });
    expect(tsKeyExpirySchema.safeParse({}).success).toBe(false);
  });
});

describe("settings", () => {
  it("tsSettingsSchema needs both switches", () => {
    expect(tsSettingsSchema.parse({ autoRelogin: true, reclaimName: false })).toEqual({ autoRelogin: true, reclaimName: false });
    expect(tsSettingsSchema.safeParse({ autoRelogin: true }).success).toBe(false);
  });

  it("tsSettingsPatchSchema: any subset, plus unpause: true", () => {
    expect(tsSettingsPatchSchema.parse({})).toEqual({});
    expect(tsSettingsPatchSchema.parse({ autoRelogin: false })).toEqual({ autoRelogin: false });
    expect(tsSettingsPatchSchema.parse({ reclaimName: true, unpause: true })).toEqual({ reclaimName: true, unpause: true });
    expect(tsSettingsPatchSchema.parse({ unpause: true })).toEqual({ unpause: true });
    expect(tsSettingsPatchSchema.safeParse({ unpause: false }).success).toBe(false);
    expect(tsSettingsPatchSchema.safeParse({ unpause: "yes" }).success).toBe(false);
    expect(tsSettingsPatchSchema.safeParse({ autoRelogin: "on" }).success).toBe(false);
    // unknown keys are dropped, as everywhere else in the API
    expect(tsSettingsPatchSchema.parse({ autoRelogin: true, paused: null })).toEqual({ autoRelogin: true });
  });
});
