/*
 * A pretend Pi behind the web interface of PI-DESIGN.md, 9.2, for working on the page and for its tests: made-up
 * settings in memory (world.ts), passwords masked, the page's own checks in place of segapd's, and the apply that goes
 * back by itself unless it is kept. A scenario (world.ts) starts it in a difficult state. Like segapd it refuses methods
 * and arguments that are not on the list.
 */
import { SECRET_MASK } from "@segap/shared";
import { allProblems, readPhoneConfig } from "../../web/src/lib/phoneConfig";
import { overlaps, parseCidr, parseIpv4 } from "../../web/src/lib/ipv4";
import { type ConfigGet, type Json, METHODS, type Method, type NetworkStatus, type PlatformSettings, type RadioStatus, type Session, type Status, type UpgradeStatus } from "../src/types";
import { createUsbPort } from "./usbPort";
import * as world from "./world";
import type { Scenario } from "./world";

export interface Answer {
  /** 0: no answer comes at all. */
  status: number;
  body: unknown;
}

const ROLLBACK_S = 60;
/** How long the Pi checks its own connection after a change, and after one of the country (PI-DESIGN.md, 8.2). */
const GUARD_S = 60;
const GUARD_COUNTRY_S = 150;
/** The first password, and the code for setting it. */
export const PASSWORD = "mock-password";
export const SETUP_CODE = "1234-5678";
const VERSION = "1.0.1-1";

const groupsOf = (c: Json) => (c["groups"] ?? []) as Json[];
const linksOf = (c: Json) => (c["usbLinks"] ?? []) as Json[];
const cidr = (g: Json) => `${String(g["gateway"]).replace(/\.\d+$/, ".0")}/${String(g["prefix"])}`;

/** [config] with every Wi-Fi password replaced by the mask. */
const masked = (config: Json): Json => ({ ...config, groups: groupsOf(config).map((g) => ({ ...g, password: SECRET_MASK })) });

/** A refusal with the code the page tells it by. */
class Refusal extends Error {
  readonly status: number;
  readonly more: Json;

  constructor(status: number, message: string, more: Json = {}) {
    super(message);
    this.status = status;
    this.more = more;
  }
}

export interface Pi {
  handle: (method: string, path: string, body: Json, requestedWith?: unknown) => Answer;
  /** The stored settings, passwords included (tests). */
  stored: () => Json;
  platform: () => PlatformSettings;
  /** Another change of the settings, as the management server makes one (tests: the conflict). */
  changeElsewhere: (change: (c: Json) => Json) => void;
  /** The session ends, as after 12 hours or a changed password. */
  endSession: () => void;
}

interface Waiting {
  id: string;
  prev: { config: Json; rev: number; platform: PlatformSettings; running: boolean };
  /** When it goes back unless it is kept. */
  end: number;
  /** When the connection check ends. */
  guard: number;
  confirmed: boolean;
}

export function createPi({ scenario = "normal", now = Date.now, version: installed = VERSION }: { scenario?: Scenario; now?: () => number; version?: string } = {}): Pi {
  const start = now();
  /** The manual shows no device that calls itself a piece of HTML. */
  const tidy = (t: string) => (scenario === "manual" ? t.replaceAll(world.NASTY, "kitchen-radio") : t);
  const fresh = world.isFresh(scenario);
  let config = world.config(scenario);
  const info = world.platformInfo(scenario);
  let platform = info.platform;
  let rev = 1;
  let revs = 1;
  let changes = 0;
  let running = !fresh && scenario !== "stopped" && scenario !== "failed";
  let error = scenario === "failed" ? 'start failed: segap-5g: channel 100 can\'t be used in DE. Choose another channel, or check the Wi-Fi country' : "";
  let pending: Waiting | null = null;
  let rolledBack = "";
  /** No answer until then. */
  let silentUntil = 0;

  let session: Session["state"] = scenario === "new" ? "setup" : scenario === "login" ? "login" : "ok";
  let password = PASSWORD;
  let wrong = 0;
  let waitUntil = 0;
  let codeTries = 5;

  const signedIn = new Set(["g1"]);
  let mgmt = world.mgmtStatus(start);
  if (fresh) mgmt = { enrolled: false, enabled: false, phase: "off", buffered: 0, running: true };
  /** What is being done with a board, by link id or serial. */
  const ops = new Map<string, { text: string; end: number; then?: () => void }>();
  let board = world.boardConfig();
  let firmware = { installed: "1.9.1", state: "idle", latest: "", newer: false };
  let upgrade: { to: string; at: number } | null = null;
  let version = installed;
  const usbPort = createUsbPort({ board: scenario === "usbport" ? "mangopi" : "pi3", now });

  const put = (next: Json) => {
    config = next;
    rev = ++revs;
  };
  /** The old settings with their old revision: segapd's is the file's checksum. */
  const rollback = (why = "") => {
    if (!pending) return;
    ({ config, rev, platform, running } = pending.prev);
    rolledBack = pending.id;
    error = why ? `The last change was undone: ${why}` : "";
    pending = null;
    silentUntil = 0;
  };
  /** What happens by itself. */
  const pass = () => {
    const t = now();
    if (pending && !pending.confirmed && t > pending.end) rollback();
    if (pending?.confirmed && scenario === "undone" && t > pending.guard - (GUARD_S - 8) * 1000) rollback("the gateway 192.168.1.1 on eth0 does not answer any more");
    if (pending?.confirmed && t > pending.guard) pending = null;
    for (const [key, op] of ops) {
      if (t < op.end) continue;
      ops.delete(key);
      op.then?.();
    }
    if (upgrade && t > upgrade.at + 12_000) version = upgrade.to;
  };

  const ok = (body: unknown = { ok: true }): Answer => ({ status: 200, body });
  const need = <T,>(v: T | undefined, what: string): T => {
    if (v === undefined) throw new Refusal(400, what);
    return v;
  };
  const text = (p: Json, key: string) => String(p[key] ?? "");
  /** The stored password in place of each mask, by the network's id; a mask with nothing behind it is an error. */
  const unmasked = (next: Json): Json => ({
    ...next,
    groups: groupsOf(next).map((g) => {
      if (g["password"] !== SECRET_MASK) return g;
      const old = groupsOf(config).find((x) => x["id"] === g["id"]);
      if (!old) throw new Refusal(400, `${String(g["name"])}: no stored password`);
      return { ...g, password: old["password"] };
    }),
  });

  const bands = (c: Json) => (c["bands"] ?? ["2g"]) as string[];
  const usable = (band: string) => info.radios.filter((r) => r.ap && (r.bands[band as "2g"] ?? []).length > 0);
  /** The radio that runs [band], as segapd picks it. */
  const radioFor = (band: string, p = platform) => {
    const named = p.radios[band as "2g"];
    return usable(band).find((r) => (named ? r.permMac === named : r.bus === "usb" && r.apVlan && r.inUse === ""));
  };
  const check = (next: Json, p: PlatformSettings) => {
    const problems = allProblems(readPhoneConfig(next), "openwrt").map((message) => ({ path: "", message }));
    const warnings: string[] = [];
    if (!p.country) problems.push({ path: "platform.country", message: "Set the Wi-Fi country in the Raspberry Pi's web page" });
    const on = groupsOf(next).filter((g) => g["enabled"]).length;
    for (const b of bands(next)) {
      const r = radioFor(b, p);
      if (!r) warnings.push(`There is no Wi-Fi radio for SegAP on ${b === "5g" ? "5 GHz" : "2.4 GHz"}: connect a USB Wi-Fi adapter with AP/VLAN support, or choose a radio on the Wi-Fi page.`);
      else if (!r.apVlan && on > 1) problems.push({ path: "groups", message: "The built-in Wi-Fi can run one network. Use a USB Wi-Fi adapter for more, or switch the others off." });
    }
    return { ok: problems.length === 0, problems, ...(warnings.length > 0 ? { warnings } : {}) };
  };

  const suspended = (): Record<string, string> => {
    const out: Record<string, string> = {};
    if (!running) return out;
    for (const g of groupsOf(config)) {
      const gw = parseIpv4(String(g["gateway"]));
      const home = world.netInfo(scenario).subnets.find((s) => {
        const c = parseCidr(s)!;
        return gw !== null && overlaps(gw, Number(g["prefix"]), c[0], c[1]);
      });
      if (home && g["enabled"]) out[String(g["id"])] = `its subnet ${cidr(g)} overlaps the network on eth0 (${home})`;
    }
    return out;
  };

  const usbNow = () => {
    const st = world.usbStatus(scenario, linksOf(config), running);
    const opOf = (key: string) => (ops.has(key) ? { op: ops.get(key)!.text } : {});
    return { ...st, links: st.links.map((l) => ({ ...l, ...opOf(l.id) })), boards: st.boards.map((b) => ({ ...b, ...opOf(b.serial) })) };
  };

  const status = (): Status => {
    const paused = suspended();
    const live = groupsOf(config).filter((g) => running && g["enabled"] && !paused[String(g["id"])]);
    const band = bands(config)[0] ?? "2g";
    const n = scenario === "many" ? 60 : scenario === "empty" || scenario === "noradio" ? 0 : 9;
    const list = world.clients(n, live.map((g) => [String(g["id"]), String(g["gateway"]).replace(/\.\d+$/, "")]), scenario === "many", band).map((c) => ({ ...c, hostname: tidy(c.hostname) }));
    const groups: NetworkStatus[] = live.map((g) => {
      const id = String(g["id"]);
      const node = (g["exitNodeIp"] && g["internet"]) || g["shareSubnet"];
      return {
        id, name: String(g["name"]), bridge: `br-sg-${id}`, up: true, clients: list.filter((c) => c.group === id).length, subnet: cidr(g),
        uplink: String(g["uplink"] ?? "auto"), uplinkUp: true, ...(g["tailscale"] ? { tailnet: true } : {}), ...(node ? { ts: world.tsNode(g, signedIn.has(id)) } : {}),
      };
    });
    const radios: RadioStatus[] = !running ? [] : bands(config).flatMap((b) => {
      const r = radioFor(b);
      const channel = Number(b === "5g" ? config["channel5"] : config["channel"]) || (b === "5g" ? 36 : 6);
      return r ? [{ radio: r.netdev, band: b, channel, sharedWithUplink: false, up: true, mode: r.apVlan ? "vlan" : "single", segmented: r.apVlan, ...(r.clientLimit ? { clientLimit: r.clientLimit } : {}) }] : [];
    });
    return {
      running: true, state: running ? "running" : error ? "error" : "stopped", ...(error ? { error } : {}), applied: running ? String(rev) : "", pendingApply: pending !== null,
      groups, clients: list, radios,
      warnings: [
        ...(running ? (check(config, platform).warnings ?? []) : []),
        ...Object.entries(paused).map(([id, why]) => `${String(groupsOf(config).find((g) => g["id"] === id)?.["name"])} is suspended: ${why}`),
        ...(scenario === "trouble" ? ["The Wi-Fi adapter seemed deaf (4 devices went silent at the same time): its driver was loaded again at 14:05"] : []),
      ],
      usb: usbNow(), tailscale: world.tsInfo(groups.filter((g) => g.ts?.state === "Running").length), platform: "linux",
      ...(pending ? { pending: { id: pending.id, secondsLeft: Math.max(0, Math.ceil(((pending.confirmed ? pending.guard : pending.end) - now()) / 1000)), confirmed: pending.confirmed } } : {}),
      ...(Object.keys(paused).length > 0 ? { suspended: paused } : {}),
    };
  };

  const notWaiting = () => {
    if (!pending) return;
    const left = Math.ceil((pending.guard - now()) / 1000);
    throw new Refusal(423, pending.confirmed ? `Still checking the connection (${left} s) after the last change: try again then` : "new settings are waiting for confirmation: keep them or roll them back first", { code: "busy" });
  };
  const busy = (key: string, what: string, then?: () => void) => {
    if (ops.has(key)) throw new Refusal(423, `wait until the board has finished: ${ops.get(key)!.text.replace(/\.\.\..*/, "").toLowerCase()}`, { code: "busy" });
    ops.set(key, { text: what, end: now() + 6000, then });
    return ok();
  };
  const link = (id: string) => need(linksOf(config).find((l) => l["id"] === id), `there is no USB link "${id}"`);
  const setLinks = (links: Json[]) => put({ ...config, usbLinks: links });

  const apply = (p: Json): Answer => {
    notWaiting();
    if (scenario === "conflict" && changes++ === 0) put({ ...config, ssid: "Changed-by-server" });
    if (p["baseRev"] !== undefined && p["baseRev"] !== String(rev)) {
      throw new Refusal(409, "The config on the Raspberry Pi changed since that revision", { code: "conflict", details: { config: masked(config), rev: String(rev) } });
    }
    const next = unmasked(p["config"] as Json);
    const plat = (p["platform"] as PlatformSettings | undefined) ?? platform;
    const checked = check(next, plat);
    if (!checked.ok) return ok(checked);
    if (scenario === "refused") throw new Refusal(400, "apply failed (the previous config is back): segap-5g: hostapd ended at once", { code: "failed" });
    const t = now();
    const other = plat.country !== platform.country;
    pending = { id: `a${revs}`, prev: { config, rev, platform, running }, end: t + ROLLBACK_S * 1000, guard: t + (other ? GUARD_COUNTRY_S : GUARD_S) * 1000, confirmed: false };
    put(next);
    platform = plat;
    [running, error] = scenario === "unsure" ? [false, "SegAP stopped: segap-5g: its network interface disappeared"] : [true, ""];
    if (scenario === "lost") silentUntil = t + 12_000;
    if (scenario === "gone") silentUntil = t + ROLLBACK_S * 1000 + 2000;
    return scenario === "lost" || scenario === "gone" ? { status: 0, body: null } : ok(checked);
  };

  const boardSet = (p: Json) => {
    link(text(p, "id"));
    const changed = p["changes"] as Record<string, Json>;
    for (const [part, values] of Object.entries(changed)) board = { ...board, [part]: { ...(board[part] as Json), ...values } };
    return ok({ ok: true, reboot: true });
  };

  const boardFw = (p: Json) => {
    if (p["action"] === "check") firmware = { ...firmware, latest: "1.9.2", newer: firmware.installed !== "1.9.2" };
    if (p["action"] === "install") firmware = { ...firmware, state: "downloading", newer: false };
    return ok(firmware);
  };

  const enroll = (p: Json) => {
    const url = text(p, "serverUrl") || text(p, "publicUrl") || (text(p, "link") ? "https://segap-mgmt.example.ts.net" : "");
    if (!url) throw new Refusal(400, "Enter the server's address, like https://segap-mgmt.your-tailnet.ts.net");
    if (!text(p, "link") && text(p, "code").length < 4) throw new Refusal(400, "Enter the enrollment code the server shows");
    if (text(p, "code") === "WRONG") throw new Refusal(400, "The server doesn't know this code. Create a new one on its Enrollment page");
    mgmt = { ...world.mgmtStatus(now()), serverUrl: url, since: now() };
    return ok({ ok: true, serverUrl: url, serverName: mgmt.serverName, deviceId: mgmt.deviceId, via: "tailnet" });
  };

  const upgradeStatus = (): UpgradeStatus => {
    const base = { current: version, edition: "linux" };
    if (!upgrade) return { ...base, running: false };
    const t = now() - upgrade.at;
    const fetch = { phase: t < 4000 ? "fetching" : "started", version: upgrade.to, from: installed, files: [{}], done: t < 3000 ? 0 : 1 };
    if (t < 12_000) return { ...base, running: true, fetch, log: ["Reading package lists...", `Unpacking segap (${upgrade.to})`] };
    return { ...base, running: false, fetch, result: { ok: true, from: installed, to: upgrade.to, message: `SegAP ${upgrade.to} is installed` } };
  };

  const rpc = (method: Method, p: Json): Answer => {
    const id = text(p, "id");
    switch (method) {
      case "config_get":
        return ok({ config: masked(config), rev: String(rev), applied: running } satisfies ConfigGet);
      case "validate":
        return ok(check(unmasked(p["config"] as Json), (p["platform"] as PlatformSettings | undefined) ?? platform));
      case "apply":
        return apply(p);
      case "rollback":
        if (!pending) throw new Refusal(400, "there is no previous config");
        rollback();
        return ok();
      case "start": {
        const c = check(config, platform);
        if (!c.ok) throw new Refusal(400, `the config has problems: ${c.problems.map((x) => x.message).join("; ")}`);
        if (scenario === "failed") throw new Refusal(400, error);
        [running, error] = [true, ""];
        return ok();
      }
      case "stop":
        [running, error, pending] = [false, "", null];
        return ok();
      case "status":
        return ok(status());
      case "net_info":
        return ok(world.netInfo(scenario));
      case "platform_get":
        // the radios as the country in force lets them
        return ok({ ...info, platform, ...(platform.country || info.systemCountry ? {} : { radios: world.worldwide(info.radios) }) });
      case "secret_get": {
        const g = p["kind"] === "network" ? groupsOf(config).find((x) => x["id"] === id) : undefined;
        return ok({ secret: need(g, "there is no such network")["password"] });
      }
      case "logs":
        return ok({ lines: world.logLines(now()).slice(-(Number(p["lines"]) || 200)).map(tidy) });
      case "logs_before": // 30 lines that end an hour before the others begin
        return ok({ lines: scenario === "empty" ? [] : world.logLines(now() - 400 * 47_000 - 3_600_000).slice(-Math.min(30, Number(p["lines"]) || 200)).map(tidy) });
      case "watch":
        return ok({ ok: true, watching: p["on"] !== false });

      case "usb_status":
        return ok(usbNow());
      case "usb_link_save": {
        notWaiting();
        const l = p["link"] as Json;
        const reach = p["reachFrom"] as string[] | undefined;
        const next = {
          ...config,
          usbLinks: [...linksOf(config).filter((x) => x["id"] !== l["id"]), l],
          groups: groupsOf(config).map((g) => {
            const rest = (g["canReach"] as string[]).filter((x) => x !== l["id"]);
            return reach ? { ...g, canReach: reach.includes(String(g["id"])) ? [...rest, l["id"]] : rest } : g;
          }),
        };
        const c = check(next, { ...platform, country: platform.country || "DE" });
        if (!c.ok) return ok({ ok: false, id: l["id"], problems: c.problems });
        put(next);
        return ok({ ok: true, id: l["id"] });
      }
      case "usb_link_delete":
        notWaiting();
        link(id);
        setLinks(linksOf(config).filter((l) => l["id"] !== id));
        put({ ...config, groups: groupsOf(config).map((g) => ({ ...g, canReach: (g["canReach"] as string[]).filter((x) => x !== id) })) });
        return ok({ ok: true, id });
      case "usb_direction":
        notWaiting();
        link(id);
        return busy(id, `Switching the board to ${p["mode"] === "PHONE_ROUTER" ? "uplink" : "LAN"} mode... (about 15 s)`, () => setLinks(linksOf(config).map((l) => (l["id"] === id ? { ...l, mode: p["mode"] } : l))));
      case "usb_enable_networking":
        return busy(text(p, "serial"), "Switching the board to LAN mode... (about 15 s)");
      case "usb_move_subnet":
        return busy(id, "Moving the board's subnet... (about 15 s)");
      case "board_get":
        link(id);
        return ok({
          data: { ...board, halow: { ...(board["halow"] as Json), pass: SECRET_MASK }, wifi: { ...(board["wifi"] as Json), ...((board["wifi"] as Json)["ap_pass"] ? { ap_pass: SECRET_MASK } : {}) } },
          user: "admin", pendingPassword: false,
        });
      case "board_set":
        return boardSet(p);
      case "board_reboot":
        link(id);
        return ok({ ok: true });
      case "board_fw":
        return boardFw(p);
      case "board_login":
        if (p["pass"] === "wrong") throw new Refusal(400, "Wrong board password");
        return ok();
      case "board_password_reset":
        return busy(id || text(p, "serial"), "Setting the board's password... (it restarts, about 15 s)");

      case "ts_info":
        return ok(status().tailscale);
      case "ts_exit_nodes":
        if (!signedIn.has(id)) throw new Refusal(400, "this network's Tailscale node isn't signed in");
        return ok(world.exitNodes());
      case "ts_auth_key":
        signedIn.add(id);
        return ok();
      case "ts_logout":
        signedIn.delete(id);
        return ok();
      case "ts_login":
      case "ts_restart":
      case "ts_install":
        return ok();
      case "ts_gc":
        return ok({ ok: true, removed: ["g9"] });

      case "mgmt_status":
        return ok(mgmt);
      case "mgmt_enroll":
        return enroll(p);
      case "mgmt_connect":
      case "mgmt_disconnect":
        mgmt = { ...mgmt, enabled: method === "mgmt_connect", phase: method === "mgmt_connect" ? "connected" : "paused" };
        return ok();
      case "mgmt_remove":
        mgmt = { enrolled: false, enabled: false, phase: "off", buffered: 0, running: true };
        return ok();

      case "upgrade_status":
        return ok(upgradeStatus());
      case "upgrade_releases":
        return ok(world.releases(version));
      case "upgrade_release":
        upgrade = { to: text(p, "version"), at: now() };
        return ok(upgradeStatus().fetch);
      default:
        return usbPort.rpc(method, p) ?? { status: 400, body: { error: `unknown method "${method}"` } };
    }
  };

  /** A try with a password: right, or a refusal with the tries left or the wait (linux/roothelper). */
  const tryPassword = (given: unknown) => {
    const wait = Math.ceil((waitUntil - now()) / 1000);
    if (wait > 0) throw new Refusal(429, `Too many tries. Try again in ${wait} s.`, { code: "wait", waitS: wait });
    if (given === password) {
      wrong = 0;
      return;
    }
    wrong++;
    const triesLeft = 5 - wrong;
    const waitS = triesLeft > 0 ? 0 : 2 ** (wrong - 4);
    waitUntil = now() + waitS * 1000;
    throw new Refusal(403, "Wrong password.", { code: "wrong_password", ...(triesLeft > 0 ? { triesLeft } : { waitS }) });
  };
  const rule = (v: unknown) => {
    const p = String(v ?? "");
    if (/[^ -~]/.test(p)) throw new Refusal(400, "Use English letters, digits and signs.", { code: "bad_password" });
    if (p.length < 10 || p.length > 128) throw new Refusal(400, "Use 10 to 128 characters.", { code: "bad_password" });
    return p;
  };

  const page = (path: string, body: Json): Answer => {
    switch (path) {
      case "/api/setup": {
        if (session !== "setup") throw new Refusal(403, "There is a password already: log in.", { code: "already_set" });
        const next = rule(body["password"]);
        if (codeTries <= 0 || body["code"] !== SETUP_CODE) {
          codeTries--;
          if (codeTries > 0) throw new Refusal(403, "Wrong setup code.", { code: "wrong_code", triesLeft: codeTries });
          throw new Refusal(403, "This setup code is no longer valid. Get a new one on the device: sudo segapd webui setup-code", { code: "no_code" });
        }
        password = next;
        session = "ok";
        return ok();
      }
      case "/api/login":
        tryPassword(body["password"]);
        session = "ok";
        return ok();
      case "/api/logout":
        session = "login";
        return ok();
    }
    if (session !== "ok") throw new Refusal(401, "Log in first.", { code: "login" });
    switch (path) {
      case "/api/password":
        tryPassword(body["current"]);
        password = rule(body["new"]);
        return ok();
      case "/api/keep":
        if (body["id"] === rolledBack) throw new Refusal(410, "too late: that change was rolled back", { code: "too_late" });
        if (pending && pending.id !== body["id"]) throw new Refusal(400, "unknown change");
        if (pending) pending.confirmed = true;
        return ok();
    }
    const method = path.replace("/api/rpc/", "") as Method;
    if (!path.startsWith("/api/rpc/")) return { status: 404, body: { error: "not found" } };
    if (!Object.hasOwn(METHODS, method)) throw new Refusal(403, `the method ${method} is not on the list`);
    const extra = Object.keys(body).find((k) => !(METHODS[method] as readonly string[]).includes(k));
    if (extra) throw new Refusal(400, `${method}: unknown argument ${extra}`);
    return rpc(method, body);
  };

  return {
    handle(method, path, body, requestedWith) {
      pass();
      const restarting = upgrade && now() > upgrade.at + 6000 && now() < upgrade.at + 11_000;
      if (now() < silentUntil || restarting) return { status: 0, body: null };
      if (method === "GET") {
        if (path !== "/api/session") return { status: 404, body: { error: "not found" } };
        const more = { hostname: world.netInfo(scenario).hostname, fingerprint: Array.from({ length: 32 }, (_, i) => ((i * 37 + 11) & 255).toString(16).padStart(2, "0").toUpperCase()).join(":") };
        return ok({ state: session, version, ...(session === "ok" ? more : {}) } satisfies Session);
      }
      if (requestedWith !== "segap-ui") return { status: 403, body: { error: "the header X-Requested-With is missing" } };
      try {
        return page(path, body);
      } catch (e) {
        if (e instanceof Refusal) return { status: e.status, body: { error: e.message, ...e.more } };
        return { status: 400, body: { error: e instanceof Error ? e.message : String(e) } };
      }
    },
    stored: () => config,
    platform: () => platform,
    changeElsewhere: (change) => put(change(config)),
    endSession: () => {
      session = "login";
    },
  };
}
