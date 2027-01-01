/*
 * The passwords of segapduser and segapmanaguser from the management server to a board, end to end (README.md): the real
 * server with a database of its own, and a container with systemd as the board, where the real root helper and the real
 * segapd run. Everything it starts is called segap-pwtest-* and is removed at the end.
 *
 *   node test/linux/users/server.mjs [--keep]
 *
 * The board reaches the server over HTTPS as in real life: in front of the server stands a TLS end with a certificate of a
 * test CA, which the board's Debian is told to trust. segapd's own rule isn't touched.
 */
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { request } from "node:https";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const openwrt = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const NAME = "segap-pwtest";
const [DB, SERVER, BOARD] = ["db", "server", "board"].map((x) => `${NAME}-${x}`);
const HOST = "segap-mgmt.test";
const env = { ...process.env, MSYS_NO_PATHCONV: "1" };
const typed = { user: "test-only typed: $\"\\ ~ 1", manager: "test-only-Manager-2", passwd: "test-only-Passwd-3", late: "test-only-Late-4",
  web: "test-only-Web-5", console: "test-only-Console-6" };
/** What must be in no log: every password and hash that was used. */
const secrets = new Set(Object.values(typed));

let failed = 0;
const ok = (what) => console.log(`ok   ${what}`);
function check(what, good, seen) {
  if (good) return ok(what);
  failed++;
  console.log(`FAIL ${what}${seen === undefined ? "" : `: ${typeof seen === "string" ? seen : JSON.stringify(seen)}`}`);
}

/* ---------------------------------------------------------------- docker, the board */

function docker(args, { input, may } = {}) {
  const r = spawnSync("docker", args, { env, input, encoding: "utf8", maxBuffer: 1 << 28 });
  if (r.status !== 0 && !may) throw new Error(`docker ${args.slice(0, 3).join(" ")} … (${r.status}): ${r.stderr.trim().slice(-600)}`);
  return { code: r.status, out: r.stdout.trim(), err: r.stderr.trim() };
}
const sh = (script, opts) => docker(["exec", "-i", BOARD, "sh", "-c", script], opts);
const right = (user, password) => sh(`/usr/sbin/unix_chkpwd ${user} nonull`, { input: `${password}\0`, may: true }).code === 0;
/** The stored hash, which is a secret from now on. */
function stored(user) {
  const hash = sh(`getent shadow ${user} | cut -d: -f2`).out;
  if (hash.includes("$")) secrets.add(hash);
  return hash;
}
const setsBy = (who, user) => Number(sh(`journalctl -u segap-root --no-pager | grep -c "password of ${user}: set (${who})" || true`).out);

/* ---------------------------------------------------------------- the server's API */

let ca = "", port = 0, cookie = "";
function api(method, path, body) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    const req = request({ host: "127.0.0.1", port, servername: HOST, ca, method, path: `/api/v1${path}`, timeout: 60_000,
      headers: { host: HOST, "x-requested-with": "segap-ui", ...(cookie ? { cookie } : {}), ...(data ? { "content-type": "application/json", "content-length": Buffer.byteLength(data) } : {}) } }, (res) => {
      let text = "";
      res.on("data", (d) => (text += d));
      res.on("end", () => {
        for (const c of res.headers["set-cookie"] ?? []) cookie = c.split(";")[0];
        resolve({ status: res.statusCode, body: text.startsWith("{") ? JSON.parse(text) : text });
      });
    });
    req.on("timeout", () => req.destroy(new Error(`${method} ${path} timed out`)));
    req.on("error", reject);
    req.end(data);
  });
}
async function call(method, path, body) {
  for (;;) {
    const r = await api(method, path, body);
    if (r.status === 200) return r.body;
    if (r.status !== 429) throw new Error(`${method} ${path}: ${r.status} ${JSON.stringify(r.body)}`);
    await sleep(10_000); // the server's limit for a minute
  }
}

let board = "";
const view = async () => (await call("GET", `/devices/${board}/linux-passwords`)).board;
/** Waits until the board's view is as [good] says, and returns it. */
async function until(what, good, seconds = 60) {
  const end = Date.now() + seconds * 1000;
  let v;
  for (;;) {
    v = await view().catch((e) => String(e));
    if (typeof v === "object" && v && good(v)) {
      ok(what);
      return v;
    }
    if (Date.now() > end) {
      check(what, false, v);
      return v;
    }
    await sleep(500);
  }
}
const ours = (v, user) => v.users[user].byThisServer && v.users[user].request === null;
/** Asks for new passwords; the answer's items. */
async function ask(users) {
  const r = await call("POST", "/linux-passwords", { deviceIds: [board], users });
  for (const x of Object.values(r.results[0].users)) if (x.password) secrets.add(x.password);
  return r.results[0].users;
}
const type = (password) => ({ mode: "typed", password });

async function waitFor(what, seconds, good) {
  const end = Date.now() + seconds * 1000;
  for (;;) {
    const r = await good();
    if (r) return r;
    if (Date.now() > end) throw new Error(`${what} takes longer than ${seconds} s`);
    await sleep(500);
  }
}

/* ---------------------------------------------------------------- the three containers */

const BOARD_IMAGE = `FROM debian:trixie
RUN apt-get update && apt-get install -y --no-install-recommends systemd systemd-sysv dbus ca-certificates openssl iproute2 nftables iw && rm -rf /var/lib/apt/lists
CMD ["/sbin/init"]
`;
/** The TLS end, in the server's container: what tailscale serve does for a real server. Port 8088 is the same without TLS. */
const TLS_END = `
import { readFileSync } from "node:fs";
import net from "node:net";
import tls from "node:tls";
const on = (c) => {
  const s = net.connect(8080, "127.0.0.1");
  for (const [a, b] of [[c, s], [s, c]]) a.on("error", () => b.destroy()).on("close", () => b.destroy()).pipe(b);
};
tls.createServer({ cert: readFileSync("/tmp/tls/cert.pem"), key: readFileSync("/tmp/tls/key.pem") }, on).listen(8443, "0.0.0.0");
net.createServer(on).listen(8088, "0.0.0.0");
`;
const CERTS = `set -e
cd /root
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -keyout ca.key -out ca.crt -days 2 -subj "/CN=SegAP test CA" 2>/dev/null
openssl req -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -keyout srv.key -out srv.csr -subj "/CN=${HOST}" 2>/dev/null
printf 'subjectAltName=DNS:${HOST}\\nbasicConstraints=CA:FALSE\\n' > ext
openssl x509 -req -in srv.csr -CA ca.crt -CAkey ca.key -CAcreateserial -days 2 -extfile ext -out srv.crt 2>/dev/null
install -m 644 ca.crt /usr/local/share/ca-certificates/segap-test.crt
update-ca-certificates >/dev/null 2>&1`;

function cleanup() {
  for (const c of [BOARD, SERVER, DB]) docker(["rm", "-fv", c], { may: true });
  docker(["network", "rm", NAME], { may: true });
}

async function start() {
  cleanup();
  docker(["build", "-q", "-t", `${NAME}-server`, join(openwrt, "../server")]);
  docker(["build", "-q", "-t", `${NAME}-board`, "-"], { input: BOARD_IMAGE });
  docker(["network", "create", NAME]);
  const dbPassword = randomBytes(12).toString("hex");
  docker(["run", "-d", "--name", DB, "--network", NAME, "--shm-size", "256m", "-e", "POSTGRES_USER=segap", "-e", "POSTGRES_DB=segap",
    "-e", `POSTGRES_PASSWORD=${dbPassword}`, "timescale/timescaledb-ha:pg17"]);
  docker(["run", "-d", "--name", BOARD, "--network", NAME, "--hostname", "test-board", "--cgroupns=private", "--cap-add", "SYS_ADMIN", "--cap-add", "NET_ADMIN",
    "--security-opt", "apparmor=unconfined", "--security-opt", "writable-cgroups=true", "--tmpfs", "/run", "--tmpfs", "/tmp", "-v", `${openwrt}:/src:ro`, `${NAME}-board`]);
  await waitFor("systemd", 60, () => /running|degraded/.test(sh("systemctl is-system-running", { may: true }).out));
  sh(CERTS);
  ca = sh("cat /root/ca.crt").out;
  await waitFor("the database", 180, () => docker(["exec", DB, "psql", "-h", "127.0.0.1", "-U", "segap", "-d", "segap", "-c", "SELECT 1"], { may: true }).code === 0);
  docker(["run", "-d", "--name", SERVER, "--network", NAME, "--network-alias", HOST, "-p", "127.0.0.1::8443",
    "-e", `DATABASE_URL=postgres://segap:${dbPassword}@${DB}/segap`, "-e", `MGMT_SECRET_KEY=${randomBytes(32).toString("base64")}`, "-e", `MGMT_PUBLIC_URL=https://${HOST}:8443`,
    `${NAME}-server`]);
  const put = (file, text) => docker(["exec", "-i", SERVER, "sh", "-c", `umask 077; mkdir -p /tmp/tls; cat > /tmp/tls/${file}`], { input: text });
  put("cert.pem", sh("cat /root/srv.crt").out);
  put("key.pem", sh("cat /root/srv.key").out);
  put("end.mjs", TLS_END);
  startTlsEnd();
  port = Number(docker(["port", SERVER, "8443"]).out.split("\n")[0].split(":").at(-1));
  const token = await waitFor("the server", 120, () => /setup token: ([\w-]+)/.exec(logsOf(SERVER))?.[1]);
  await waitFor("the TLS end", 30, () => api("GET", "/setup/status").then((r) => r.status === 200, () => false));
  await call("POST", "/setup", { token, username: "admin", displayName: "Admin", password: randomBytes(12).toString("hex") });
}
const logsOf = (c) => {
  const r = docker(["logs", c]);
  return `${r.out}\n${r.err}`;
};

async function enroll(url, linuxUsers) {
  const e = await call("POST", "/enrollments", { kind: "router", ...(linuxUsers ? { linuxUsers } : {}) });
  for (const p of Object.values(e.linuxPasswords ?? {})) secrets.add(p);
  const r = JSON.parse(sh("segapd ctl mgmt_enroll", { input: JSON.stringify({ serverUrl: url, code: e.code }), may: true }).out || "{}");
  if (!r.ok) throw new Error(`the enrollment: ${JSON.stringify(r)}`);
  board = r.deviceId;
  return e.linuxPasswords ?? {};
}

/* ---------------------------------------------------------------- the test */

/** Holds the lock of the system's password files for [seconds], so that chpasswd has to wait. */
function holdPasswd(seconds) {
  return spawn("docker", ["exec", BOARD, "perl", "-MFcntl", "-e", `$l = pack("s s x4 q q i x4", F_WRLCK, 0, 0, 0, 0); open(F, "+>>", "/etc/.pwd.lock") or die;
    fcntl(F, F_SETLK, $l) or die; open(G, ">", "/tmp/held"); sleep ${seconds}; unlink "/tmp/held"`], { env, stdio: "ignore" });
}

async function locked(seconds) {
  const holder = holdPasswd(seconds);
  const free = new Promise((r) => holder.on("exit", r));
  await waitFor("the lock", 20, () => sh("test -e /tmp/held", { may: true }).code === 0);
  return { free };
}
const chpasswdRuns = () => waitFor("chpasswd", 5, () => sh("grep -qs chpasswd /proc/[0-9]*/comm", { may: true }).code === 0);
const chpasswdGaveUp = () => waitFor("chpasswd's wait for the lock", 20, () => sh("grep -qs chpasswd /proc/[0-9]*/comm", { may: true }).code === 1);

/** One request to the root helper, as segapd's web page and the USB console make it. */
const helper = (action, params) => JSON.parse(sh(`perl -MIO::Socket::UNIX -e '$s = IO::Socket::UNIX->new(Peer => "/run/segap-root/helper.sock") or die $!;
  print $s scalar <STDIN>; $s->flush; print scalar <$s>'`, { input: `${JSON.stringify({ action, params })}\n` }).out);

const startTlsEnd = () => docker(["exec", "-d", SERVER, "node", "/tmp/tls/end.mjs"]);
function restartTlsEnd() {
  docker(["exec", SERVER, "sh", "-c", "for p in /proc/[0-9]*; do grep -qs 'end[.]mjs' $p/cmdline && kill -9 ${p#/proc/}; done; true"]);
  startTlsEnd();
}

async function test() {
  const F = "/src/package/linux/root/files", UNITS = "usr/lib/systemd/system";
  console.log("== a board without the accounts");
  sh(`install -m 755 /src/segapd/dist/segapd-pi-amd64 /usr/sbin/segapd
    install -D -m 755 ${F}/usr/lib/segap/account.sh /usr/lib/segap/account.sh
    install -D -m 644 ${F}/usr/lib/tmpfiles.d/segap-root.conf /usr/lib/tmpfiles.d/segap-root.conf
    install -m 755 /src/package/linux/files/usr/lib/segap/ap-off /usr/lib/segap/ap-off
    install -m 644 ${F}/${UNITS}/segap-root.service /src/package/linux/files/${UNITS}/segap.service /src/package/linux/files/${UNITS}/segap-teardown.service /${UNITS}/
    systemd-tmpfiles --create segap-root.conf; systemctl daemon-reload; systemctl start segap`);
  await waitFor("segapd", 30, () => sh("segapd ctl mgmt_status", { may: true }).code === 0);
  const chosen = await enroll(`https://${HOST}:8443`, { segapduser: { mode: "generate" }, segapmanaguser: { mode: "generate" } });
  const none = await until("the board says that its helper doesn't run, and the passwords wait", (v) => v.support === "yes" && v.users.segapduser.refused === "helper" &&
    v.users.segapduser.request?.state === "waiting" && v.users.segapmanaguser.request?.state === "waiting");
  check("it reports no state it doesn't know", none.users.segapduser.state === null, none.users.segapduser);
  const refusal = (await ask({ segapduser: { mode: "generate" } })).segapduser;
  check("a new password is refused with the reason", !refusal.ok && refusal.message === "SegAP's helper isn't running on the board.", refusal);

  console.log("== the password chosen with the code");
  sh("/usr/lib/segap/account.sh segapduser; systemctl reset-failed segap-root; systemctl enable --now segap-root");
  let v = await until("arrives once the account and the helper are there", (x) => ours(x, "segapduser"));
  check("Debian accepts it", right("segapduser", chosen.segapduser));
  check("and no other", !right("segapduser", typed.user));
  check("made with 5,000 rounds", stored("segapduser").startsWith("$6$rounds=5000$"));
  check("the account that isn't there is named so", v.users.segapmanaguser.state === "missing" && v.users.segapmanaguser.request?.error === "missing", v.users.segapmanaguser);

  console.log("== set later, for both accounts");
  sh("/usr/lib/segap/account.sh segapmanaguser");
  await until("the new account is reported", (x) => x.users.segapmanaguser.state === "none");
  await ask({ segapduser: type(typed.user), segapmanaguser: type(typed.manager) });
  v = await until("both arrive", (x) => ours(x, "segapduser") && ours(x, "segapmanaguser"));
  check("Debian accepts both", right("segapduser", typed.user) && right("segapmanaguser", typed.manager));
  check("made with 25,000 rounds", stored("segapduser").startsWith("$6$rounds=25000$") && stored("segapmanaguser").startsWith("$6$rounds=25000$"));
  check("the page says who asked", v.users.segapduser.by === "server" && v.users.segapduser.byUser === "admin", v.users.segapduser);
  check("the board says so too", /^segapduser +set by the management server, /.test(sh("segapd passwd --status").out), sh("segapd passwd --status").out);

  console.log("== the owner's switch");
  sh("segapd passwd --server off");
  await until("the server hears of it", (x) => x.users.segapduser.refused === "off" && x.users.segapmanaguser.refused === "off", 15);
  const off = (await ask({ segapduser: { mode: "generate" } })).segapduser;
  check("refused with the reason", !off.ok && off.message === "Switched off on the board.", off);
  check("nothing changed", right("segapduser", typed.user));
  sh("segapd passwd --server on");
  await until("on again", (x) => x.users.segapduser.refused === null, 15);
  const gen = (await ask({ segapduser: { mode: "generate" } })).segapduser.password;
  await until("and a password arrives", (x) => ours(x, "segapduser"));
  check("Debian accepts it", right("segapduser", gen));
  stored("segapduser");

  console.log("== the helper stopped and started");
  sh("systemctl stop segap-root");
  await until("the server hears of it", (x) => x.users.segapduser.refused === "helper" && x.users.segapduser.state === "set", 15);
  sh("systemctl start segap-root");
  await until("back", (x) => x.users.segapduser.refused === null, 15);

  console.log("== changed on the web page and over the USB console");
  let done = helper("password_set", { user: "segapduser", by: "web", password: typed.web, old: gen, from: "198.51.100.7" });
  check("the helper takes the web page's", !done.error, done.error);
  await until("the server hears who", (x) => x.users.segapduser.by === "web" && !x.users.segapduser.byThisServer, 15);
  done = helper("password_set", { user: "segapmanaguser", by: "console", password: typed.console, old: typed.manager, from: "cable" });
  check("and the console's", !done.error, done.error);
  await until("the server hears who", (x) => x.users.segapmanaguser.by === "console" && !x.users.segapmanaguser.byThisServer, 15);
  for (const user of ["segapduser", "segapmanaguser"]) stored(user);

  console.log("== changed with plain passwd");
  sh("passwd -s segapduser", { input: `${typed.passwd}\n` });
  stored("segapduser");
  await until("the server hears of it", (x) => x.users.segapduser.by === "board" && !x.users.segapduser.byThisServer, 15);
  // The agent stands still: the server's request is on its way when the password changes.
  sh("systemctl kill -s STOP segap");
  await ask({ segapduser: { mode: "generate" } });
  await sleep(2000);
  sh("passwd -s segapduser", { input: `${typed.late}\n` });
  sh("systemctl kill -s CONT segap");
  await until("between the request and its delivery: not sent, and an admin is told why", (x) => x.users.segapduser.request?.error === "changed");
  check("the board's password stays", right("segapduser", typed.late));
  stored("segapduser");

  console.log("== segapd killed between setting and answering");
  let n = setsBy("server", "segapmanaguser");
  let files = await locked(6);
  const killed = (await ask({ segapmanaguser: { mode: "generate" } })).segapmanaguser.password;
  await chpasswdRuns();
  sh("systemctl kill -s KILL segap");
  await files.free;
  await until("known as this server's after the restart", (x) => ours(x, "segapmanaguser"));
  check("Debian accepts it", right("segapmanaguser", killed));
  check("segapd was started again", Number(sh("systemctl show -P NRestarts segap").out) >= 1);
  check("set once", setsBy("server", "segapmanaguser") === n + 1, setsBy("server", "segapmanaguser") - n);
  stored("segapmanaguser");

  console.log("== the connection replaced during a change");
  files = await locked(14);
  const replaced = (await ask({ segapduser: { mode: "generate" } })).segapduser.password;
  await chpasswdRuns();
  restartTlsEnd();
  await until("the new connection is there before the change is done", (x) => x.online && x.users.segapduser.refused === "helper", 20);
  await files.free;
  await until("the server hears how it ended", (x) => ours(x, "segapduser") && !x.users.segapduser.refused, 20);
  check("Debian accepts it", right("segapduser", replaced));
  stored("segapduser");

  console.log("== the password files locked by another program");
  n = setsBy("server", "segapduser");
  files = await locked(25);
  const patient = (await ask({ segapduser: { mode: "generate" } })).segapduser.password;
  await chpasswdRuns();
  await chpasswdGaveUp(); // after 15 s. The server asks again every minute, which can be at once when the lock is free
  v = await view();
  check("the password still waits", v.users.segapduser.request?.state === "waiting", v.users.segapduser);
  check("and the files are still locked", sh("test -e /tmp/held", { may: true }).code === 0);
  await files.free;
  await until("it arrives when the server asks again", (x) => ours(x, "segapduser"), 120);
  check("Debian accepts it", right("segapduser", patient));
  check("set once", setsBy("server", "segapduser") === n + 1);
  stored("segapduser");

  console.log("== the board offline, then back");
  n = setsBy("server", "segapduser");
  docker(["network", "disconnect", NAME, BOARD]);
  const later = (await ask({ segapduser: { mode: "generate" } })).segapduser.password;
  v = await until("the server sees it offline and keeps the password", (x) => !x.online && x.users.segapduser.request?.state === "waiting", 180);
  check("the board has the old one", right("segapduser", patient));
  docker(["network", "connect", NAME, BOARD]);
  await until("it arrives when the board is back", (x) => ours(x, "segapduser"), 240);
  check("Debian accepts it", right("segapduser", later));
  check("set once", setsBy("server", "segapduser") === n + 1);
  stored("segapduser");

  console.log("== without HTTPS");
  await enroll(`http://${HOST}:8088`);
  await until("the board takes no password, and says why", (x) => x.users.segapduser.refused === "http" && x.users.segapmanaguser.refused === "http");
  const http = (await ask({ segapduser: { mode: "generate" } })).segapduser;
  check("refused with the next step", !http.ok && http.message === "This board reaches the server without HTTPS. Set up HTTPS on the server first.", http);

  console.log("== secrets");
  const sql = (q) => docker(["exec", DB, "psql", "-U", "segap", "-d", "segap", "-Atc", q]).out;
  check("no hash waits in the database", sql("SELECT (SELECT count(*) FROM device_linux_users WHERE req_hash IS NOT NULL) + (SELECT count(*) FROM enrollments WHERE linux_users IS NOT NULL)") === "0");
  const logs = {
    "the server's log": logsOf(SERVER), "the database's log": logsOf(DB), "the board's journal": sh("journalctl --no-pager -o json").out + sh("journalctl --no-pager").out,
    "segapd's own log": sh("segapd ctl logs").out, "the audit log": sql("SELECT a::text FROM audit_log a"),
    "the helper's record": sh("cat /var/lib/segap-root/passwd.json").out,
  };
  check("the logs were really read", /linux password set/.test(logs["the server's log"]) && /set \(server\)/.test(logs["the board's journal"]) &&
    /the server set the password/.test(logs["segapd's own log"]) && /has the new password/.test(logs["the audit log"]));
  for (const [what, text] of Object.entries(logs)) {
    const seen = [...secrets, "$6$", "$y$"].filter((s) => text.includes(s) || text.includes(JSON.stringify(s).slice(1, -1)));
    check(`none of ${secrets.size} passwords and hashes in ${what}`, !seen.length, `${seen.length} of them`); // never which
  }
}

try {
  await start();
  await test();
} catch (e) {
  failed++;
  console.log(`FAIL ${e.message}`);
  for (const [c, args] of [[SERVER, ["logs", "--tail", "15", SERVER]], [BOARD, ["exec", BOARD, "journalctl", "--no-pager", "-n", "25", "-u", "segap", "-u", "segap-root"]]]) {
    const r = docker(args, { may: true });
    console.log(`-- ${c}\n${[...secrets].reduce((t, s) => t.replaceAll(s, "..."), `${r.out}\n${r.err}`)}`);
  }
} finally {
  if (!process.argv.includes("--keep")) cleanup();
}
console.log(failed ? `${failed} FAILED` : "ALL GOOD");
process.exit(failed ? 1 : 0);
