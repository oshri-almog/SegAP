/*
 * A server from the Debian package (MGMT_INSTALL=deb): its settings and texts, its tools' own reading of server.env, the
 * page that tshelper keeps published on port 443, and the automatic login without containerboot. Docker, the default,
 * stays as it was (deploy.test.ts, localconsole.test.ts, tshelper.test.ts). No database.
 */
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONSOLE_LINK_COMMAND, CONSOLE_START, consoleCodeMessage, INSTALL_TEXTS, installTexts } from "@segap/shared";
import { afterEach, describe, expect, it } from "vitest";
import { installOf, loadConfig, loadToolConfig, withServerEnv } from "../src/config.js";
import { CONSOLE_CODE_FILE } from "../src/localConsole.js";
import { backendHost, FUNNEL_BACKEND_PORT, funnelConfigState, withFunnel } from "../src/tailscale/funnel.js";
import { createPagePublisher } from "../src/tailscale/helper.js";
import { TsHelper } from "../src/tailscale/helperclient.js";
import { LocalApi } from "../src/tailscale/localapi.js";
import { pagePublished, withPage } from "../src/tailscale/page.js";
import { runTsCheck } from "../src/tools/tscheck.js";
import { containerbootServe, startFakeTailscaled, testSocketPath, type FakeTailscaledOptions } from "./fakes/tailscaled.js";

const NAME = "segap-mgmt.tail0000.ts.net";
const open: (() => unknown)[] = [];
afterEach(async () => {
  while (open.length) await open.pop()!();
});
const env = (over: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv =>
  ({ DATABASE_URL: "postgres://segap@db/segap", MGMT_SECRET_KEY: randomBytes(32).toString("base64"), ...over });

describe("settings", () => {
  it("Docker unless MGMT_INSTALL=deb; the package has its own defaults", () => {
    for (const v of [undefined, "", "docker", "rpm"]) expect(installOf({ MGMT_INSTALL: v }), String(v)).toBe("docker");
    expect(loadConfig(env())).toMatchObject({ install: "docker", dbWatchdogS: 180, consoleCodeFile: CONSOLE_CODE_FILE });
    expect(loadConfig(env({ MGMT_INSTALL: "deb" }))).toMatchObject({ install: "deb", dbWatchdogS: 60, consoleCodeFile: "/run/segap-mgmt/console-code" });
    expect(loadConfig(env({ MGMT_INSTALL: "deb", MGMT_DB_WATCHDOG_S: "0", MGMT_CONSOLE_CODE_FILE: "/run/other" })))
      .toMatchObject({ dbWatchdogS: 0, consoleCodeFile: "/run/other" });
  });

  it("the tools read server.env only without a DATABASE_URL, and the environment wins", () => {
    const dir = mkdtempSync(join(tmpdir(), "segap-env-"));
    open.push(() => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, "server.env");
    writeFileSync(file, "# settings\nMGMT_INSTALL=deb\nDATABASE_URL=postgresql://segap@/segap?host=/run/postgresql&port=5433\n"
      + 'MGMT_SERVER_NAME="SegAP management"\nMGMT_PUBLIC_URL=https://a.example.ts.net\n');
    const e = withServerEnv({ MGMT_PUBLIC_URL: "https://b.example.ts.net" }, file);
    expect(e).toEqual({
      MGMT_INSTALL: "deb", DATABASE_URL: "postgresql://segap@/segap?host=/run/postgresql&port=5433", MGMT_SERVER_NAME: "SegAP management",
      MGMT_PUBLIC_URL: "https://b.example.ts.net",
    });
    expect(loadToolConfig(e).install).toBe("deb");
    const docker = { DATABASE_URL: "postgres://segap@db/segap" };
    expect(withServerEnv(docker, file)).toBe(docker);
    expect(withServerEnv({}, join(dir, "gone"))).toEqual({});
  });
});

describe("texts", () => {
  it("Docker's are the commands of docker-compose.yml; the package's never name Docker", () => {
    expect(installTexts(undefined)).toBe(INSTALL_TEXTS.docker);
    expect(INSTALL_TEXTS.docker).toMatchObject({ consoleStart: CONSOLE_START, consoleLink: CONSOLE_LINK_COMMAND, restart: "docker compose up -d" });
    expect(Object.keys(INSTALL_TEXTS.deb)).toEqual(Object.keys(INSTALL_TEXTS.docker));
    for (const [k, v] of Object.entries(INSTALL_TEXTS.deb)) expect(v, k).not.toMatch(/docker|container/i);
    expect(consoleCodeMessage("deb")).not.toMatch(/docker/i);
  });

  it("tscheck and the helper's client name the package's units", async () => {
    const lines: string[] = [];
    const gone = testSocketPath("inst-none");
    const cfg = loadToolConfig({ MGMT_INSTALL: "deb", MGMT_TS_HELPER: gone, MGMT_LOCAL_PORT: "8081", MGMT_LOCAL_HOST: "127.0.0.1" });
    const code = await runTsCheck({ cfg, probe: async () => false, codeFile: join(tmpdir(), "segap-inst-none"), out: (l) => lines.push(l) });
    expect(code).toBe(1);
    expect(lines[0]).toMatch(/run sudo segap-mgmt restart, and see sudo journalctl -u segap-mgmt-tshelper$/);
    expect(lines.join("\n")).not.toMatch(/docker|container/i);
    expect(lines).toContain("local console listener: 127.0.0.1:8081, not answering: see sudo journalctl -u segap-mgmt");
  });
});

describe("the page on port 443", () => {
  it("is what tailscale/serve.json publishes in Docker", () => {
    const serve = JSON.parse(readFileSync(new URL("../../tailscale/serve.json", import.meta.url), "utf8").replaceAll("${TS_CERT_DOMAIN}", NAME)) as Record<string, unknown>;
    expect(withPage(null, NAME, 8080)).toEqual(serve);
    expect(pagePublished(serve, NAME, 8080)).toBe(true);
    expect(pagePublished(serve, NAME, 8090)).toBe(false);
    expect(pagePublished(serve, "other.tail0000.ts.net", 8080)).toBe(false);
  });

  it("keeps the Funnel and drops an old name", () => {
    const old = withFunnel(containerbootServe("old.tail0000.ts.net"), NAME);
    const next = withPage(old, NAME, 8080);
    expect(next).toEqual(withFunnel(containerbootServe(NAME), NAME));
    expect(funnelConfigState(next, NAME)).toBe("on");
  });

  it("MGMT_HOST is the address with the package, and never in Docker", () => {
    expect(backendHost({ MGMT_INSTALL: "deb", MGMT_HOST: "127.0.0.77" })).toBe("127.0.0.77");
    for (const e of [{ MGMT_INSTALL: "deb" }, { MGMT_HOST: "127.0.0.77" }, {}]) expect(backendHost(e)).toBe("127.0.0.1");
  });

  async function rig(o: FakeTailscaledOptions, backendHost?: string) {
    const ts = await startFakeTailscaled({ haveNodeKey: true, ...o });
    open.push(() => ts.close());
    const logs: string[] = [];
    const round = createPagePublisher({ local: new LocalApi({ socketPath: ts.path, timeoutMs: 2000 }), backendPort: 8080, backendHost, log: (l) => logs.push(l) });
    return { ts, logs, round };
  }

  it("is published once logged in, again after a login as a new machine, and written only when it changes", async () => {
    const r = await rig({ state: "NeedsLogin", serve: null });
    await r.round();
    expect(r.ts.serveWrites).toEqual([]);
    r.ts.state = "Running";
    await r.round();
    await r.round();
    expect(r.ts.serve).toEqual(containerbootServe(NAME));
    expect(r.ts.serveWrites).toHaveLength(1);
    expect(r.logs).toEqual([`page: https://${NAME} -> 127.0.0.1:8080`]);
    // a logout takes the serve configuration with it
    r.ts.serve = null;
    await r.round();
    expect(r.ts.serve).toEqual(containerbootServe(NAME));
  });

  it("gets this server's address after a move from Docker, and so does the Funnel; one made by hand stays", async () => {
    const r = await rig({ state: "Running", serve: withFunnel(containerbootServe(NAME), NAME) }, "127.0.0.77");
    await r.round();
    await r.round();
    const moved = withFunnel(withPage(null, NAME, 8080, "127.0.0.77"), NAME, FUNNEL_BACKEND_PORT, "127.0.0.77");
    expect(r.ts.serve).toEqual(moved);
    expect(JSON.stringify(moved)).not.toContain("127.0.0.1");
    expect(funnelConfigState(moved, NAME, FUNNEL_BACKEND_PORT, "127.0.0.77")).toBe("on");
    expect(r.ts.serveWrites).toHaveLength(1);
    expect(r.logs).toEqual([`page: https://${NAME} -> 127.0.0.77:8080`]);

    const byHand = { ...withPage(null, NAME, 8080, "127.0.0.77"), AllowFunnel: { [`${NAME}:443`]: true } };
    const h = await rig({ state: "Running", serve: byHand }, "127.0.0.77");
    await h.round();
    expect(h.ts.serveWrites).toEqual([]);
  });

  it("waits without an HTTPS name, logs a failure once, and is quiet while tailscaled is away", async () => {
    const r = await rig({ state: "Running", serve: null, certDomains: null });
    await r.round();
    expect(r.ts.serveWrites).toEqual([]);
    r.ts.certDomains = [NAME];
    for (let i = 0; i < 2; i++) {
      r.ts.failNext.set("serve-config", { status: 403, text: "Access denied" });
      await r.round();
    }
    expect(r.logs).toHaveLength(1);
    expect(r.logs[0]).toMatch(/^page: could not be published: /);
    await r.ts.close();
    await r.round();
    expect(r.logs).toHaveLength(1);
  });
});

describe("messages of a tailscaled that is away", () => {
  it("say what runs it", async () => {
    const client = new TsHelper({ socketPath: testSocketPath("inst-gone"), install: "deb" });
    await expect(client.status(false)).rejects.toMatchObject({ reason: "helper", install: "deb", message: "the Tailscale helper (tshelper) is not answering" });
  });
});
