/*
 * tscheck: this server's Tailscale wiring at a glance, and the local console's link. On the Docker host:
 *
 *   docker compose exec server node api/dist/tools/tscheck.js
 *
 * With the package (MGMT_INSTALL=deb) it runs as segapmanaguser and reads /etc/segap-mgmt/server.env itself.
 *
 * One line per check. Exit code 1 when tshelper or tailscaled is not answering, or no helper is set up. Needs no
 * database. While logged out it prints the real login link: only someone who can run `docker compose exec`,
 * and so controls the whole stack anyway, sees it.
 */
import net from "node:net";
import type os from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { installTexts, TS_MACHINES_URL } from "@segap/shared";
import { loadToolConfig, withServerEnv, type ToolConfig } from "../config.js";
import { localConsoleAddress, readConsoleCode } from "../localConsole.js";
import { TsHelper, TsUnavailable } from "../tailscale/helperclient.js";
import { prefsDrift } from "../tailscale/logic.js";
import { redactSecrets, type IpnStatus } from "../tailscale/types.js";

export interface TsCheckOptions {
  cfg: ToolConfig;
  /** Default: a client for cfg.tsHelper (none when it is empty). */
  helper?: TsHelper | null;
  /** Default: cfg.consoleCodeFile. */
  codeFile?: string;
  /** Default: os.networkInterfaces(). */
  ifaces?: NodeJS.Dict<os.NetworkInterfaceInfo[]>;
  /** Whether something answers on host:port (default: a TCP connection within 2 s). */
  probe?: (host: string, port: number) => Promise<boolean>;
  /** TS_HOSTNAME when it is known, to tell a machine name changed by hand; null: not compared. */
  hostname?: string | null;
  out: (line: string) => void;
}

/** Runs the checks, printing a line each through [out]; resolves with the exit code. */
export async function runTsCheck(o: TsCheckOptions): Promise<number> {
  const { cfg, out } = o;
  const t = installTexts(cfg.install);
  const helper = o.helper !== undefined ? o.helper : cfg.tsHelper ? new TsHelper({ socketPath: cfg.tsHelper }) : null;
  const errText = (err: unknown) => redactSecrets(err instanceof Error ? err.message : String(err));
  let failed = false;
  let st: IpnStatus | null = null;

  if (!helper) {
    failed = true;
    out("helper: not configured (MGMT_TS_HELPER is empty, so Admin -> Tailscale shows \"Not connected to Tailscale\")");
  } else {
    try {
      st = await helper.status(false);
      out(`helper ${cfg.tsHelper}: ok`);
      out(`tailscaled: ok (Tailscale ${st.Version})`);
    } catch (err) {
      failed = true;
      if (err instanceof TsUnavailable && err.reason === "tailscaled") {
        out(`helper ${cfg.tsHelper}: ok`);
        out(`tailscaled: not answering (${err.detail}): it is starting or restarting; see ${t.tailscaleLog}`);
      } else if (err instanceof TsUnavailable) {
        const fix = err.detail === "EACCES" && cfg.install !== "deb"
          ? "the image's /run/segap-tshelper must be root:node 0750: rebuild the image (docker compose up -d --build)"
          : `run ${t.restart}, and see ${t.helperLog}`;
        out(`helper ${cfg.tsHelper}: not answering (${err.detail}): ${fix}`);
      } else {
        out(`helper ${cfg.tsHelper}: ok`);
        out(`tailscaled: refused the status request (${errText(err)}): see ${t.helperLog}`);
      }
    }
  }

  if (helper && st) {
    out(`state: ${stateLine(st, t.tailscaleLog)}`);
    // only containerboot resets settings at a login
    if (cfg.install !== "deb") {
      try {
        const drift = prefsDrift(await helper.prefs(), o.hostname ?? null);
        out(`settings changed by hand (reset at the next login): ${drift.length ? drift.join(", ") : "none"}`);
      } catch (err) {
        out(`settings changed by hand: could not read them (${errText(err)})`);
      }
    }
    const domain = st.CertDomains?.[0];
    if (domain) {
      const own = `https://${domain}`;
      out(sameOrigin(cfg.publicUrl, own)
        ? "MGMT_PUBLIC_URL matches the HTTPS address: yes"
        : `MGMT_PUBLIC_URL matches the HTTPS address: no: MGMT_PUBLIC_URL is ${cfg.publicUrl}, but this server's address is ${own}`);
    } else {
      out(`MGMT_PUBLIC_URL matches the HTTPS address: unknown (${st.BackendState === "Running"
        ? "no HTTPS address: turn on HTTPS certificates in the Tailscale admin console"
        : "no HTTPS address while not logged in"})`);
    }
  }

  if (cfg.localPort <= 0) {
    out("local console listener: off (MGMT_LOCAL_PORT is 0)");
  } else {
    const at = localConsoleAddress(cfg, o.ifaces);
    if ("error" in at) {
      out(`local console listener: none (${at.error})`);
    } else {
      const where = `${at.host.includes(":") ? `[${at.host}]` : at.host}:${cfg.localPort}`;
      out(await (o.probe ?? tcpProbe)(at.host, cfg.localPort)
        ? `local console listener: ${where} (${cfg.install === "deb" ? "from another computer" : "publish it with"}: ${t.consoleStart})`
        : `local console listener: ${where}, not answering: see ${t.serverLog}`);
      try {
        const code = await readConsoleCode(o.codeFile ?? cfg.consoleCodeFile);
        out(code ? `local console: ${cfg.localUrl}/#code=${code}` : "local console: no console code (the server writes one when it starts the console)");
      } catch (err) {
        out(`local console: could not read the console code (${errText(err)})`);
      }
    }
  }
  return failed ? 1 : 0;
}

function stateLine(st: IpnStatus, log: string): string {
  switch (st.BackendState) {
    case "Running": {
      const name = st.CertDomains?.[0] ?? (st.Self?.DNSName ?? "").replace(/\.$/, "");
      const ips = (st.TailscaleIPs ?? st.Self?.TailscaleIPs ?? []).join(", ");
      return `Running (${[name, ips].filter(Boolean).join(", ")})`;
    }
    case "NeedsLogin":
      return st.AuthURL ? `NeedsLogin: log in at ${st.AuthURL}` : `NeedsLogin: no login link yet (see ${log})`;
    case "NeedsMachineAuth":
      return `NeedsMachineAuth: waiting for approval in the Tailscale admin console (${TS_MACHINES_URL})`;
    case "Stopped":
      return "Stopped: Tailscale is turned off on this server: turn it on in Admin -> Tailscale (the local console works meanwhile)";
    default:
      return st.BackendState;
  }
}

function sameOrigin(a: string, b: string): boolean {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}

function tcpProbe(host: string, port: number, ms = 2000): Promise<boolean> {
  return new Promise((done) => {
    const s = net.connect({ host, port });
    const finish = (ok: boolean) => {
      clearTimeout(timer);
      s.destroy();
      done(ok);
    };
    const timer = setTimeout(() => finish(false), ms);
    s.once("connect", () => finish(true));
    s.once("error", () => finish(false));
  });
}

/** Whether this file is the program being run (not imported by a test). */
function isEntry(): boolean {
  const arg = process.argv[1];
  if (!arg) return false;
  const norm = (p: string) => {
    const s = resolve(p).replace(/\.[cm]?[jt]s$/, "");
    return process.platform === "win32" ? s.toLowerCase() : s;
  };
  return norm(arg) === norm(fileURLToPath(import.meta.url));
}

if (isEntry()) {
  let cfg: ToolConfig | null = null;
  try {
    cfg = loadToolConfig(withServerEnv());
  } catch (err) {
    console.log(`settings: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 2;
  }
  if (cfg) {
    runTsCheck({ cfg, hostname: process.env.TS_HOSTNAME || null, out: (l) => console.log(l) }).then(
      (code) => (process.exitCode = code),
      (err) => {
        console.log(`tscheck failed: ${err instanceof Error ? err.message : String(err)}`);
        process.exitCode = 1;
      },
    );
  }
}
