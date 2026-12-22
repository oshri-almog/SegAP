/* The compose stack's wiring (docker-compose.yml, the Dockerfile, .env.example) and the database login it relies on
   (needs the dev database). */
import { readFileSync } from "node:fs";
import pg from "pg";
import { describe, expect, it } from "vitest";
import { createPool } from "../src/db.js";

const ADMIN_URL = process.env["TEST_DATABASE_URL"] ?? "postgres://segap:segap-dev@127.0.0.1:55432/segap";
const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8").replace(/\r\n/g, "\n");
const compose = read("../../docker-compose.yml");
const dockerfile = read("../../Dockerfile");
const envExample = read("../../.env.example");

/** [text] without its comment lines, so that a comment naming a volume or a setting never passes for one. */
const settings = (text: string) => text.split("\n").filter((l) => !/^\s*#/.test(l)).join("\n");

/** The compose services' names, in file order (the keys under `services:`). */
function serviceNames(): string[] {
  const lines = compose.split("\n");
  const names: string[] = [];
  for (let i = lines.indexOf("services:") + 1; i > 0 && i < lines.length && !/^\S/.test(lines[i]!); i++) {
    const m = /^ {2}([\w.-]+):$/.exec(lines[i]!);
    if (m) names.push(m[1]!);
  }
  return names;
}

/** The block of the compose service [name] (its lines under `  name:`), without comment lines. */
function service(name: string): string {
  const lines = compose.split("\n");
  const start = lines.indexOf(`  ${name}:`, lines.indexOf("services:"));
  expect(start, name).toBeGreaterThan(-1);
  const out: string[] = [];
  for (let i = start + 1; i < lines.length && (lines[i] === "" || lines[i]!.startsWith("    ")); i++) out.push(lines[i]!);
  return settings(out.join("\n"));
}

describe("compose stack", () => {
  it("gives the server the database password apart from the URL", () => {
    const s = service("server");
    expect(s).toMatch(/^ +DATABASE_URL: postgres:\/\/segap@db:5432\/segap$/m);
    expect(s).toMatch(/^ +PGPASSWORD: \$\{POSTGRES_PASSWORD\}$/m);
    expect(s).not.toContain(":${POSTGRES_PASSWORD}@");
    // the database container still gets it as its own setting
    expect(service("db")).toMatch(/POSTGRES_PASSWORD: \$\{POSTGRES_PASSWORD:\?/);
  });

  it("keeps the network namespace in a holder that publishes nothing, which tailscale and the server join", () => {
    const n = service("netns");
    expect(n).toMatch(/^ {4}image: alpine(:[\w.-]+)?$/m);
    expect(n).toMatch(/^ {4}command: \["sleep", "infinity"\]$/m);
    expect(n).toMatch(/^ {4}hostname: \$\{TS_HOSTNAME:-segap-mgmt\}$/m);
    expect(n).toMatch(/^ {4}restart: unless-stopped$/m);
    expect(n).not.toMatch(/^ {4}(ports|expose|network_mode|volumes):/m);
    for (const name of ["tailscale", "server"]) {
      const s = service(name);
      expect(s, name).toMatch(/^ {4}network_mode: service:netns$/m);
      // Docker refuses a hostname on a container that joins another's network; and the namespace publishes nothing
      expect(s, name).not.toMatch(/^ {4}(hostname|ports|expose):/m);
    }
    // the console forwarder is the only service that publishes a port
    expect(serviceNames().filter((name) => /^ {4}ports:/m.test(service(name)))).toEqual(["console"]);
  });

  it("runs tailscale with its socket in a shared volume, a single waiting login and --reset", () => {
    const s = service("tailscale");
    expect(s).toMatch(/^ {6}TS_SOCKET: \/var\/run\/tailscale\/tailscaled\.sock$/m);
    expect(s).toMatch(/^ {6}TS_AUTH_ONCE: "true"$/m);
    expect(s).toMatch(/^ {6}TS_BOOT_TIMEOUT: 8760h$/m);
    expect(s).toMatch(/^ {6}TS_DISABLE_SSH_SERVER: "1"$/m);
    expect(s).toMatch(/^ {6}TS_DISABLE_TAILDROP: "1"$/m);
    // a setting changed by hand must not stop the next login; the owner's own flags follow
    expect(s).toMatch(/^ {6}TS_EXTRA_ARGS: --reset \$\{TS_EXTRA_ARGS:-\}$/m);
    expect(s).toMatch(/^ {6}TS_AUTHKEY: \$\{TS_AUTHKEY:-\}$/m);
    // containerboot as shipped: no operator (tshelper is root), no wrapper command
    expect(settings(compose)).not.toContain("--operator");
    expect(s).not.toMatch(/^ {4}(command|entrypoint|user):/m);
    expect(s).toMatch(/^ {6}- tailscale-state:\/var\/lib\/tailscale$/m);
    expect(s).toMatch(/^ {6}- tailscale-sock:\/var\/run\/tailscale$/m);
    expect(s).toMatch(/^ {4}restart: unless-stopped$/m);
  });

  it("confines tshelper: root towards tailscaled, but no network, no capabilities and a read-only filesystem", () => {
    const h = service("tshelper");
    // the server's image, built once for both
    expect(h).toMatch(/^ {4}build: \.$/m);
    expect(h).toMatch(/^ {4}image: segap-mgmt:latest$/m);
    expect(service("server")).toMatch(/^ {4}image: segap-mgmt:latest$/m);
    expect(h).toMatch(/^ {4}user: "0:0"$/m);
    expect(h).toMatch(/^ {4}command: \["node", "api\/dist\/tools\/tshelper\.js"\]$/m);
    expect(h).toMatch(/^ {4}network_mode: none$/m);
    expect(h).toMatch(/^ {4}read_only: true$/m);
    expect(h).toMatch(/^ {4}cap_drop: \[ALL\]$/m);
    expect(h).toMatch(/^ {4}security_opt: \["no-new-privileges:true"\]$/m);
    expect(h).not.toMatch(/^ {4}(cap_add|privileged|devices|ports|pid|ipc):/m);
    expect(h).toMatch(/^ {4}healthcheck:\n {6}disable: true$/m);
    expect(h).toMatch(/^ {6}- tailscale-sock:\/var\/run\/tailscale:ro$/m);
    expect(h).toMatch(/^ {6}- tshelper-sock:\/run\/segap-tshelper$/m);
    expect(h).toMatch(/^ {4}restart: unless-stopped$/m);
  });

  it("gives the server tshelper's socket and the local console's settings, and nothing of tailscaled", () => {
    const s = service("server");
    expect(s).toMatch(/^ {6}- tshelper-sock:\/run\/segap-tshelper:ro$/m);
    expect(s).toMatch(/^ {6}MGMT_TS_HELPER: \/run\/segap-tshelper\/helper\.sock$/m);
    expect(s).toMatch(/^ {6}MGMT_LOCAL_PORT: "8081"$/m);
    expect(s).toMatch(/^ {6}MGMT_LOCAL_URL: http:\/\/127\.0\.0\.1:\$\{MGMT_LOCAL_PORT:-8081\}$/m);
    expect(s).not.toContain("tailscale-sock");
    expect(s).not.toContain("/var/run/tailscale");
    // started after tailscale and tshelper, but no longer restarted with tailscale: netns keeps the network
    expect(s).toMatch(/\n {6}tailscale:\n {8}condition: service_started\n/);
    expect(s).toMatch(/\n {6}tshelper:\n {8}condition: service_started\n/);
    expect(s).toMatch(/\n {6}db:\n {8}condition: service_healthy\n/);
    expect(s).not.toMatch(/^ +restart: true$/m);
    // a restart by Docker (not Compose) is still covered by the server exiting without its database
    expect(s).toMatch(/^ {6}MGMT_DB_WATCHDOG_S: \$\{MGMT_DB_WATCHDOG_S:-180\}$/m);
    expect(s).toMatch(/^ {4}restart: unless-stopped$/m);
    // the main listener is unchanged: loopback, behind tailscale serve
    expect(s).toMatch(/^ {6}MGMT_HOST: 127\.0\.0\.1$/m);
    expect(s).toMatch(/^ {6}MGMT_ALLOW_SOURCES: loopback$/m);
  });

  it("publishes the local console only in its profile, on loopback, forwarding to the server's console port", () => {
    const c = service("console");
    expect(c).toMatch(/^ {4}profiles: \["console"\]$/m);
    // the server's image as built for the server; nothing is built for the console
    expect(c).toMatch(/^ {4}image: segap-mgmt:latest$/m);
    expect(c).not.toMatch(/^ {4}build:/m);
    expect(c).toMatch(/^ {4}ports:\n {6}- "127\.0\.0\.1:\$\{MGMT_LOCAL_PORT:-8081\}:8081"$/m);
    expect(c).toMatch(/^ {4}restart: "no"$/m);
    expect(c).toMatch(/^ {4}read_only: true$/m);
    expect(c).toMatch(/^ {4}cap_drop: \[ALL\]$/m);
    expect(c).toMatch(/^ {4}security_opt: \["no-new-privileges:true"\]$/m);
    expect(c).toMatch(/^ {4}healthcheck:\n {6}disable: true$/m);
    expect(c).not.toMatch(/^ {4}(network_mode|volumes|cap_add|privileged):/m);
    // it forwards netns:<the server's MGMT_LOCAL_PORT>, and publishes that same port
    const port = /^ {6}MGMT_LOCAL_PORT: "(\d+)"$/m.exec(service("server"))?.[1];
    expect(port).toBeDefined();
    expect(c).toContain(`    command: ["node", "api/dist/tools/consoleproxy.js", "netns", "${port}"]`);
    expect(c).toContain(`:${port}"`);
  });

  it("mounts tailscaled's socket only in tailscale and tshelper, and tshelper's only in tshelper and server", () => {
    const names = serviceNames();
    expect(names).toEqual(expect.arrayContaining(["netns", "tailscale", "tshelper", "db", "server", "console"]));
    // the one-time login helper is gone for good: it must never share the state volume with a running sidecar
    expect(names).not.toContain("tailscale-login");
    const using = (text: string) => names.filter((name) => service(name).includes(text));
    expect(using("tailscale-sock")).toEqual(["tailscale", "tshelper"]);
    expect(using("/var/run/tailscale")).toEqual(["tailscale", "tshelper"]);
    expect(using("tshelper-sock")).toEqual(["tshelper", "server"]);
    expect(using("/run/segap-tshelper")).toEqual(["tshelper", "server"]);
    // and no way around it: no service takes another's volumes
    expect(settings(compose)).not.toContain("volumes_from");
    const volumes = compose.slice(compose.indexOf("\nvolumes:\n"));
    expect(volumes).toMatch(/^ {2}tailscale-sock:$/m);
    expect(volumes).toMatch(/^ {2}tshelper-sock:$/m);
    // the console is the only optional service
    expect(settings(compose).match(/^ *profiles:.*$/gm)).toEqual(['    profiles: ["console"]']);
  });

  it("logs in with a password of any characters through PGPASSWORD, where a URL cannot carry it", async () => {
    const admin = new pg.Client({ connectionString: ADMIN_URL });
    await admin.connect();
    const role = `segap_pw_${Date.now()}`;
    const pass = "ab/cd#ef?gh@ij:kl+mn=op%qr";
    await admin.query(`CREATE ROLE ${role} LOGIN PASSWORD '${pass}'`);
    const u = new URL(ADMIN_URL);
    const saved = process.env["PGPASSWORD"];
    try {
      // the old compose way: the URL does not even parse
      expect(() => new pg.Client({ connectionString: `postgres://${role}:${pass}@${u.host}${u.pathname}` })).toThrow(/Invalid URL/);
      process.env["PGPASSWORD"] = pass;
      const pool = createPool(`postgres://${role}@${u.host}${u.pathname}`);
      try {
        expect((await pool.query("SELECT current_user AS u")).rows[0].u).toBe(role);
      } finally {
        await pool.end();
      }
      process.env["PGPASSWORD"] = "not-the-password";
      const wrong = createPool(`postgres://${role}@${u.host}${u.pathname}`);
      try {
        await expect(wrong.query("SELECT 1")).rejects.toThrow(/password authentication failed/);
      } finally {
        await wrong.end();
      }
    } finally {
      if (saved === undefined) delete process.env["PGPASSWORD"];
      else process.env["PGPASSWORD"] = saved;
      await admin.query(`DROP ROLE IF EXISTS ${role}`);
      await admin.end();
    }
  });
});

describe("image and .env.example", () => {
  it("makes tshelper's socket directory in the final image, root and the node group only, before USER node", () => {
    const final = dockerfile.slice(dockerfile.lastIndexOf("\nFROM "));
    const install = final.indexOf("\nRUN install -d -o root -g node -m 0750 /run/segap-tshelper\n");
    expect(install).toBeGreaterThan(-1);
    expect(install).toBeLessThan(final.indexOf("\nUSER node\n"));
  });

  it("leaves TS_AUTHKEY empty and names every variable the compose file reads", () => {
    expect(envExample).toMatch(/^TS_AUTHKEY=$/m);
    expect(envExample).toMatch(/^MGMT_LOCAL_PORT=8081$/m);
    const used = new Set([...settings(compose).matchAll(/\$\{([A-Z][A-Z0-9_]*)/g)].map((m) => m[1]!));
    expect(used.size).toBeGreaterThan(5);
    for (const name of used) expect(envExample, name).toMatch(new RegExp(`^(?:# )?${name}=`, "m"));
  });
});
