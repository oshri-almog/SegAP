/* Server settings from the environment (see server/.env.example). */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import type { InstallKind } from "@segap/shared";
import { z } from "zod";

const bool = z.union([z.boolean(), z.string()]).transform((v) => v === true || v === "1" || v === "true" || v === "yes");
/** An empty value (`KEY=` in .env, `${KEY:-}` in compose) counts as not set. */
const blank = (v: unknown) => (v === "" ? undefined : v);

/** MGMT_INSTALL: "deb" for the Debian package, anything else is Docker (shared/src/install.ts has their commands). */
export const installOf = (env: NodeJS.ProcessEnv): InstallKind => (env["MGMT_INSTALL"]?.trim() === "deb" ? "deb" : "docker");

/** The package's settings (without the secret key), read by its tools themselves: they start with an empty environment. */
export const SERVER_ENV_FILE = "/etc/segap-mgmt/server.env";

/**
 * [env], and when it has no DATABASE_URL also the settings in [file] (what [env] has wins). In Docker the container has
 * them all, so nothing is read there. A file that isn't there or can't be read adds nothing.
 */
export function withServerEnv(env: NodeJS.ProcessEnv = process.env, file = SERVER_ENV_FILE): NodeJS.ProcessEnv {
  if (env["DATABASE_URL"]) return env;
  try {
    return { ...parseEnv(readFileSync(file, "utf8")), ...env };
  } catch {
    return env;
  }
}

/** What the tools (tscheck) read as well: no database and no secret key needed. */
const toolEnv = {
  /** The URL phones and browsers use (the tailnet HTTPS name), for enrollment links. */
  MGMT_PUBLIC_URL: z.string().url().default("http://127.0.0.1:8080"),
  /** tshelper's socket (the tshelper-sock volume); empty: no Tailscale control (Admin -> Tailscale shows "not connected"). */
  MGMT_TS_HELPER: z.string().default(""),
  /** The Tailscale API's base URL: for tests only. */
  MGMT_TS_API_URL: z.preprocess(blank, z.string().url().default("https://api.tailscale.com")),
  /**
   * The local console's port inside the shared network namespace (0: off). Compose sets it to 8081; the
   * MGMT_LOCAL_PORT in .env is the port on the Docker host, which reaches the server only inside MGMT_LOCAL_URL.
   */
  MGMT_LOCAL_PORT: z.coerce.number().int().min(0).max(65535).default(0),
  /** The local console's address: "auto" is eth0's IPv4 address (never loopback or tailscale0). */
  MGMT_LOCAL_HOST: z.preprocess(blank, z.string().default("auto")),
  /** Where the console is opened on the Docker host: the base of the link the log and tscheck print. */
  MGMT_LOCAL_URL: z.preprocess(blank, z.string().url().default("http://127.0.0.1:8081")),
  /** Where the server leaves the console code for tscheck; empty: as the installation has it (localConsole.ts). */
  MGMT_CONSOLE_CODE_FILE: z.preprocess(blank, z.string().optional()),
};

const envSchema = z.object({
  DATABASE_URL: z.string().min(1),
  /** 32 bytes, base64: encrypts secrets at rest. */
  MGMT_SECRET_KEY: z.string().min(1),
  /** Old keys still readable during a rotation: "id:base64,id:base64". */
  MGMT_SECRET_KEYS_OLD: z.string().default(""),
  MGMT_HOST: z.string().default("127.0.0.1"),
  MGMT_PORT: z.coerce.number().int().min(1).max(65535).default(8080),
  ...toolEnv,
  MGMT_SERVER_NAME: z.string().default("SegAP management"),
  /**
   * Who may connect: "loopback" (only the local tailscale serve proxy; the default in Docker),
   * "tailnet" (also direct connections from 100.64.0.0/10 and fd7a:115c:a1e0::/48), or "any" (development).
   */
  MGMT_ALLOW_SOURCES: z.enum(["loopback", "tailnet", "any"]).default("loopback"),
  /** Mark cookies Secure (on behind HTTPS). */
  MGMT_SECURE_COOKIES: bool.default(true),
  MGMT_WEB_DIR: z.string().default(""),
  MGMT_LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace"]).default("info"),
  MGMT_SESSION_HOURS: z.coerce.number().int().min(1).max(24 * 90).default(24 * 7),
  /**
   * Exit when the database has not answered for this many seconds (0: never), so the restart policy starts the
   * server again inside the tailscale container's current network namespace (watchdog.ts). Default: 180, with the
   * package 60: there systemd starts the database again together with the server.
   */
  MGMT_DB_WATCHDOG_S: z.preprocess(blank, z.coerce.number().int().min(0).max(24 * 3600).optional()),
  /** Where HaLowRouter's release assets are (`<url>/v<version>/<asset>`), for importing firmware images: tests only. */
  MGMT_FW_RELEASES_URL: z.preprocess(blank, z.string().url().optional()),
  /** GitHub's list of SegAP's releases (`GET /repos/<owner>/<repo>/releases`), for the firmware of ESP32 devices: tests only. */
  MGMT_SEGAP_RELEASES_URL: z.preprocess(blank, z.string().url().optional()),
});

export type AppConfig = {
  databaseUrl: string;
  secretKey: { id: string; key: Buffer };
  oldSecretKeys: { id: string; key: Buffer }[];
  host: string;
  port: number;
  publicUrl: string;
  serverName: string;
  allowSources: "loopback" | "tailnet" | "any";
  secureCookies: boolean;
  webDir: string;
  logLevel: string;
  sessionHours: number;
  /** MGMT_DB_WATCHDOG_S: seconds without the database before the process exits (0: never). */
  dbWatchdogS: number;
  /** MGMT_INSTALL: how this server was installed (missing: Docker). */
  install?: InstallKind;
  // Optional, so configs built by hand (the tests) need not name them; loadConfig always sets them.
  /** MGMT_TS_HELPER: tshelper's socket; "" (or missing): no Tailscale control. */
  tsHelper?: string;
  /** MGMT_TS_API_URL (tests only). */
  tsApiUrl?: string;
  /** MGMT_LOCAL_PORT: the local console's port (0 or missing: off). */
  localPort?: number;
  /** MGMT_LOCAL_HOST: the local console's address, "auto" for eth0's IPv4 address. */
  localHost?: string;
  /** MGMT_LOCAL_URL: the local console's address on the Docker host (no trailing slash). */
  localUrl?: string;
  /** MGMT_CONSOLE_CODE_FILE, or the installation's default. */
  consoleCodeFile?: string;
  /** MGMT_FW_RELEASES_URL: HaLowRouter's release downloads (missing: GitHub's; tests point it elsewhere). */
  fwReleasesUrl?: string;
  /** MGMT_SEGAP_RELEASES_URL: the list of SegAP's releases (missing: GitHub's; tests point it elsewhere). */
  segapReleasesUrl?: string;
};

/** The settings the tools (tscheck) use. */
export type ToolConfig = Pick<AppConfig, "publicUrl" | "install" | "consoleCodeFile">
  & Required<Pick<AppConfig, "tsHelper" | "tsApiUrl" | "localPort" | "localHost" | "localUrl">>;

const noSlash = (u: string) => u.replace(/\/+$/, "");

/** In Docker a container's /tmp is its own; the package's service has a private /tmp that tscheck doesn't see. */
const CODE_FILES: Record<InstallKind, string> = { docker: "/tmp/segap-console-code", deb: "/run/segap-mgmt/console-code" };

function toolConfig(e: z.infer<z.ZodObject<typeof toolEnv>>, install: InstallKind): ToolConfig {
  return {
    install,
    consoleCodeFile: e.MGMT_CONSOLE_CODE_FILE ?? CODE_FILES[install],
    publicUrl: noSlash(e.MGMT_PUBLIC_URL),
    tsHelper: e.MGMT_TS_HELPER.trim(),
    tsApiUrl: noSlash(e.MGMT_TS_API_URL),
    localPort: e.MGMT_LOCAL_PORT,
    localHost: e.MGMT_LOCAL_HOST.trim() || "auto",
    localUrl: noSlash(e.MGMT_LOCAL_URL),
  };
}

/** The settings the tools need, without DATABASE_URL or MGMT_SECRET_KEY (tscheck runs without a database). */
export function loadToolConfig(env: NodeJS.ProcessEnv = process.env): ToolConfig {
  return toolConfig(z.object(toolEnv).parse(env), installOf(env));
}

function parseKey(b64: string, what: string): Buffer {
  const key = Buffer.from(b64.trim(), "base64");
  if (key.length !== 32) throw new Error(`${what} must be 32 bytes in base64 (got ${key.length} bytes)`);
  return key;
}

/** The id of the current key: the first 8 hex chars of its SHA-256, so values say which key made them. */
export function keyId(key: Buffer): string {
  return createHash("sha256").update(key).digest("hex").slice(0, 8);
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const e = envSchema.parse(env);
  const key = parseKey(e.MGMT_SECRET_KEY, "MGMT_SECRET_KEY");
  const old = e.MGMT_SECRET_KEYS_OLD.split(",").map((s) => s.trim()).filter(Boolean).map((s) => {
    const k = parseKey(s.includes(":") ? s.slice(s.indexOf(":") + 1) : s, "MGMT_SECRET_KEYS_OLD");
    return { id: keyId(k), key: k };
  });
  const install = installOf(env);
  return {
    ...toolConfig(e, install),
    databaseUrl: e.DATABASE_URL,
    secretKey: { id: keyId(key), key },
    oldSecretKeys: old,
    host: e.MGMT_HOST,
    port: e.MGMT_PORT,
    serverName: e.MGMT_SERVER_NAME,
    allowSources: e.MGMT_ALLOW_SOURCES,
    secureCookies: e.MGMT_SECURE_COOKIES,
    webDir: e.MGMT_WEB_DIR,
    logLevel: e.MGMT_LOG_LEVEL,
    sessionHours: e.MGMT_SESSION_HOURS,
    dbWatchdogS: e.MGMT_DB_WATCHDOG_S ?? (install === "deb" ? 60 : 180),
    ...(e.MGMT_FW_RELEASES_URL ? { fwReleasesUrl: noSlash(e.MGMT_FW_RELEASES_URL) } : {}),
    ...(e.MGMT_SEGAP_RELEASES_URL ? { segapReleasesUrl: noSlash(e.MGMT_SEGAP_RELEASES_URL) } : {}),
  };
}
