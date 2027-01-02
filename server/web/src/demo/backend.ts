/*
 * The demo's mock management server: answers every /api/v1 request the web UI makes from the in-memory world,
 * with the real server's shapes and error format (`{ error: { code, message, details } }`). Cheap writes change the
 * world (names, sites, users, enrollment codes, settings, configurations with a new history revision, hotspot on
 * and off, notes on and deleting a firmware image, the access policy saved, applied and rolled back, the address
 * plan turned on and off and devices renumbered); what needs real hardware or would break the demo (restart,
 * firmware installs and uploads, Tailscale logout, publishing public enrollment through Tailscale Funnel, deleting
 * server things) is refused with a friendly 403.
 *
 * Synchronous on purpose: index.ts adds a little latency, and the tests call it directly.
 */
import {
  type AuditEntry,
  type DeviceSummary,
  type Enrollment,
  type EnrollmentKind,
  type LiveMessage,
  type NodeSummary,
  type PingResult,
  type Role,
  type Settings,
  type Site,
  type TsFunnelStatus,
  type User,
  CONFIRM_S_DEFAULT,
  ENROLLMENT_HOURS,
  PUBLIC_ENROLL_PATH,
  diffConfig,
  esp32FactsOf,
  guardHits,
  partialDocument,
  regionChannels,
  sendablePath,
  unacknowledged,
  validateUnitConfig,
  PUBLIC_ENROLL_PORT,
  ROLES,
  machineNameSchema,
  retentionProblem,
  settingsSchema,
  autoUpgradeDecision,
  newerVersion,
  readEsp32,
  type SoftwareAuto,
} from "@segap/shared";
import { bestAp, coverage, recommendations, track } from "./geo";
import { answerLoginRequest, esp32Api } from "./esp32Api";
import { allProblems, readPhoneConfig } from "../lib/phoneConfig";
import { DemoJobs } from "./jobs";
import { DemoAddressing } from "./addressing";
import { DemoConfigSets } from "./configsets";
import { DemoMachines } from "./machines";
import { DemoLinuxUsers } from "./linuxusers";
import { DemoPolicy } from "./policy";
import { hash32, unit } from "./random";
import { phoneSeries, unitSeries } from "./series";
import { type Tailnet, createTailnet, tailnetDevices, tailnetStatus } from "./tailnet";
import {
  deviceDetail,
  deviceSummary,
  deviceTelemetry,
  geoMap,
  masked,
  nodeDetail,
  nodeSummary,
  overview,
  revisionSummary,
  revisionView,
  topology,
  unmasked,
} from "./views";
import { type DemoPending, type PhoneModel, type Revision, type UnitModel, type World, addAudit, clone, countSites, createWorld, storeRevision } from "./world";

export interface Answer {
  status: number;
  body: unknown;
}


const ok = (body: unknown): Answer => ({ status: 200, body });
const fail = (status: number, code: string, message: string, details?: unknown): Answer => ({
  status,
  body: { error: { code, message, ...(details !== undefined ? { details } : {}) } },
});
const notFound = (what = "not found") => fail(404, "not_found", what);
const invalid = (message: string, details?: unknown) => fail(400, "invalid", message, details);

/** What the demo will not do: shown by the UI as "Not allowed" with this message. */
export const demoRefusal = (what: string): Answer => fail(403, "forbidden", `not available in the demo: ${what}`);

type Q = URLSearchParams;
type Body = Record<string, unknown>;

const isObj = (v: unknown): v is Body => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (b: Body, k: string): string | undefined => (typeof b[k] === "string" ? (b[k] as string) : undefined);
const time = (v: string | null, dflt: number): number => {
  if (!v) return dflt;
  const n = Number(v);
  if (Number.isFinite(n) && v.trim() !== "") return n;
  const t = Date.parse(v);
  return Number.isNaN(t) ? dflt : t;
};
const uuid = (seed: string) => {
  const h = (k: string) => hash32(`${seed}:${k}`).toString(16).padStart(8, "0");
  return `${h("a")}-${h("b").slice(0, 4)}-4${h("c").slice(0, 3)}-8${h("d").slice(0, 3)}-${h("e")}${h("f").slice(0, 4)}`;
};

export class DemoBackend {
  world: World;
  tailnet: Tailnet;
  /** Live messages the backend's changes produce (index.ts sends them on the fake live socket). */
  emit: (msg: LiveMessage) => void = () => {};
  private seq = 0;

  jobs: DemoJobs;
  /** The fleet-wide access policy (its revisions, each device's share, the tailnet block). */
  policy: DemoPolicy;
  /** The address plan (the pool, each device's block, renumbering). */
  addressing: DemoAddressing;
  /** SegAP's machines in the tailnet (names, cleanup, routes). */
  machines: DemoMachines;
  /** The global configuration: config sets, HaLow meshes, schedules, bulk actions. */
  configSets: DemoConfigSets;
  /** SegAP's accounts on the Linux board and their passwords. */
  linuxUsers: DemoLinuxUsers;

  constructor(now: number = Date.now()) {
    this.world = createWorld(now);
    this.tailnet = createTailnet(this.world, now);
    this.jobs = new DemoJobs(this.world, now);
    const audit = (a: string, tt: string | null, ti: string | null, summary: string, details?: unknown) => void this.audit(a, tt, ti, summary, details ?? null);
    this.linuxUsers = new DemoLinuxUsers(this.world, audit, now);
    this.addressing = new DemoAddressing(this.world, audit, (p) => void this.pushPhone(p), () => this.policy.reapply());
    // before the access policy: the devices already carry their set's items when the policy's shares are worked out
    this.configSets = new DemoConfigSets(
      this.world,
      this.jobs,
      audit,
      (p, config, comment) => {
        const next = this.addressing.keepAddressing(p.id, this.policy.keepShare(p.id, config));
        storeRevision(this.world, p, next, "server", comment, "from its config set");
        this.pushPhone(p);
      },
      (x) => void this.pushUnit(x),
      now,
    );
    this.policy = new DemoPolicy(this.world, this.tailnet, audit, (p) => void this.pushPhone(p), now);
    this.machines = new DemoMachines(this.world, this.tailnet, () => (this.addressing.settings.enabled ? this.addressing.settings.pool : null), audit);
    this.world.jobOf = (id) => this.jobs.jobOf(id);
  }

  /** Answers [method] [url] (a path under /api/v1, with its query) with [body] (parsed JSON). */
  handle(method: string, url: string, body?: unknown): Answer {
    const u = new URL(url, "http://demo.invalid");
    const path = u.pathname.replace(/^.*?\/api\/v1/, "");
    const seg = path.split("/").filter(Boolean).map((s) => decodeURIComponent(s));
    const b = isObj(body) ? body : {};
    const m = method.toUpperCase();
    try {
      // the session: open without signing in
      if (path === "/setup/status" && m === "GET") return ok({ needsSetup: false });
      if (path === "/setup" && m === "POST") return demoRefusal("this server is already set up");
      if (path === "/auth/login" && m === "POST") {
        this.world.signedIn = true;
        this.world.me.lastLoginAt = new Date().toISOString();
        this.audit("auth.login", "user", this.world.me.id, `${this.world.me.username} signed in`);
        return ok({ user: this.world.me });
      }
      if (!this.world.signedIn) return fail(401, "unauthenticated", "log in first");
      if (path === "/auth/me" && m === "GET") return ok({ user: this.world.me });
      if (path === "/auth/logout" && m === "POST") {
        this.world.signedIn = false;
        return ok({});
      }
      if (path === "/auth/password" && m === "POST") return demoRefusal("the demo account's password stays as it is");

      switch (seg[0]) {
        case "overview":
          return ok(overview(this.world));
        case "topology":
          return ok(topology(this.world, { siteId: u.searchParams.get("siteId"), deviceId: u.searchParams.get("deviceId") }));
        case "devices":
          return this.devices(m, seg, u.searchParams, b);
        case "login-requests":
          return m === "POST" && seg[1] ? answerLoginRequest(this, seg[1], b["answer"]) : notFound();
        case "nodes":
          return this.nodes(m, seg, u.searchParams, b);
        case "geo":
          return this.geo(seg, u.searchParams);
        case "users":
          return this.users(m, seg, b);
        case "sites":
          return this.sites(m, seg, b);
        case "enrollments":
          return this.enrollments(m, seg, b);
        case "audit":
          return m === "GET" ? ok({ entries: this.auditList(u.searchParams) }) : notFound();
        case "settings":
          return this.settings(m, b);
        case "tailscale":
          return this.tailscale(m, seg, b);
        case "jobs":
        case "templates":
          return this.jobs.handle(m, seg, u.searchParams, b);
        case "firmware-images":
          return this.images(m, seg, b);
        case "policy":
          return this.policy.handle(m, seg.slice(1), b);
        case "addressing":
          return this.addressing.handle(m, seg.slice(1), b);
        case "config-sets":
          return this.configSets.handleSets(m, seg.slice(1), b);
        case "meshes":
          return this.configSets.handleMeshes(m, seg.slice(1), b);
        case "halow-networks":
          return m === "GET" ? this.configSets.halowNetworks() : notFound();
        case "linux-passwords":
          return seg.length === 1 ? this.linuxUsers.handle(m, b) : notFound();
        case "bulk":
          return m === "POST"
            ? this.configSets.bulk(b, (p, change, what) => {
                const next = clone(p.config);
                change(next);
                storeRevision(this.world, p, next, "device", null, what);
                this.pushPhone(p);
              })
            : notFound();
      }
      return notFound(`no route ${m} ${path}`);
    } catch (e) {
      return fail(500, "internal", e instanceof Error ? e.message : String(e));
    }
  }

  /* ---------------------------------------------------------------- firmware images */

  /** The fictional images: listed, annotated, deleted; never uploaded, imported, downloaded or installed (no bytes, no hardware). */
  private images(m: string, seg: string[], b: Body): Answer {
    const w = this.world;
    if (seg.length === 1 && m === "GET") return ok({ images: w.images });
    if (seg.length === 1 && m === "POST") return demoRefusal("uploading a firmware image needs a real server");
    if (seg[1] === "import" && m === "POST") return demoRefusal("importing a release downloads it from GitHub, which the demo does not");
    const img = w.images.find((i) => i.id === seg[1]);
    if (!img) return notFound("no such firmware image");
    if (seg.length === 2 && m === "GET") return ok({ image: img });
    if (seg[2] === "download" && m === "GET") return demoRefusal("the demo's images are fictional: there is nothing to download");
    if (seg.length === 2 && m === "PATCH") {
      img.notes = typeof b["notes"] === "string" && b["notes"].trim() ? b["notes"].trim().slice(0, 500) : null;
      this.audit("firmware.image.update", "firmware_image", img.id, `changed the notes of firmware image ${img.filename}`);
      return ok({ image: img });
    }
    if (seg.length === 2 && m === "DELETE") {
      w.images = w.images.filter((i) => i.id !== img.id);
      this.audit("firmware.image.delete", "firmware_image", img.id, `deleted firmware image ${img.filename} (${img.version}, ${img.board})`);
      return ok({});
    }
    return notFound(`no route ${m} /firmware-images/${seg.slice(1).join("/")}`);
  }

  /* ---------------------------------------------------------------- helpers */

  /** GET /software `auto` of an ESP32 device: its `esp32.update`, and the server's last look as the decision gives it now. */
  private softwareAuto(p: PhoneModel): SoftwareAuto {
    const u = readEsp32(p.config).update;
    const a = p.esp32!.autoUpdate;
    const d = autoUpgradeDecision({ update: u, current: p.appVersion, running: false, releases: p.esp32!.releases, rolledBack: a.rolledBack, now: Date.now() });
    const note = "skip" in d ? d.skip : `upgrading to ${d.upgrade}`;
    return { source: u.auto, checkH: u.checkH, window: u.window, pre: u.pre, timeZone: "UTC", checkedAt: u.auto === "server" ? a.checkedAt : null,
      note: u.auto === "server" ? note : null, lastTry: a.lastTry, rolledBack: a.rolledBack };
  }

  private audit(action: string, targetType: string | null, targetId: string | null, summary: string, details: unknown = null): AuditEntry {
    const e = addAudit(this.world, action, targetType, targetId, summary, details);
    this.emit({ type: "audit", entry: e });
    return e;
  }

  /** For esp32Api.ts: an entry about a device. */
  note(action: string, deviceId: string, summary: string): void {
    this.audit(action, "device", deviceId, summary);
  }

  phone(id: string | undefined): PhoneModel | undefined {
    return this.world.phones.find((p) => p.id === id);
  }

  unit(id: string | undefined): UnitModel | undefined {
    return this.world.units.find((x) => x.id === id);
  }

  /** The phone's summary as the live socket sends it after a change. */
  pushPhone(p: PhoneModel): DeviceSummary {
    const d = deviceSummary(this.world, p);
    this.emit({ type: "device", device: d });
    return d;
  }

  pushUnit(x: UnitModel): NodeSummary {
    const n = nodeSummary(this.world, x);
    this.emit({ type: "node", node: n });
    return n;
  }

  private revision(list: Revision[], key: string): Revision | undefined {
    return list.find((r) => r.id === key) ?? list.find((r) => r.rev === key);
  }

  /* ---------------------------------------------------------------- phones */

  private devices(m: string, seg: string[], q: Q, b: Body): Answer {
    const w = this.world;
    if (seg.length === 1) {
      if (m !== "GET") return notFound();
      const site = q.get("siteId");
      const platform = q.get("platform");
      if (platform && platform !== "android" && platform !== "openwrt") return invalid("platform: android or openwrt");
      return ok({
        devices: w.phones
          .filter((p) => (!site || p.siteId === site) && (!platform || (p.platform ?? "android") === platform))
          .map((p) => deviceSummary(w, p)),
      });
    }
    const p = this.phone(seg[1]);
    if (!p) return notFound("no such device");
    const sub = seg.slice(2).join("/");
    const own = esp32Api(this, p, m, seg, q, b);
    if (own) return own;
    if (sub === "") {
      if (m === "GET") return ok(deviceDetail(w, p));
      if (m === "PATCH") {
        if (typeof b["name"] === "string") {
          const name = b["name"].trim();
          if (!name) return invalid("the name can't be empty");
          p.name = name.slice(0, 80);
        }
        if (b["siteId"] !== undefined) {
          if (b["siteId"] !== null && !w.sites.some((s) => s.id === b["siteId"])) return invalid("no such site");
          p.siteId = (b["siteId"] as string | null) ?? null;
          countSites(w);
        }
        if (typeof b["notes"] === "string") p.notes = b["notes"].slice(0, 4000);
        if (typeof b["tsAutoLogin"] === "boolean") {
          if (b["tsAutoLogin"] && p.platform !== "openwrt") return invalid("automatic Tailscale login is for routers only");
          p.tsAutoLogin = b["tsAutoLogin"];
        }
        this.audit("device.patch", "device", p.id, `changed ${p.platform === "openwrt" ? "router" : "phone"} ${p.name}`);
        return ok({ device: this.pushPhone(p) });
      }
      if (m === "DELETE") return demoRefusal("devices can't be removed from the demo");
    }
    if (sub === "board-logins" && m === "PUT") {
      const on = b["on"] === true;
      if (p.esp32) p.esp32.boardLogins = on;
      else p.boardLogins = on;
      this.audit("device.boardlogins", "device", p.id, on ? `${p.name} gets the login of every paired unit that is plugged into it`
        : `${p.name} gets a unit's login only when an admin gives it`);
      return ok({ device: this.pushPhone(p) });
    }
    if (sub === "config" && m === "GET") {
      const cur = p.history[0];
      if (!cur) return fail(423, "offline", "no configuration is stored yet");
      return ok(revisionView("device", cur, q.get("secrets") === "1"));
    }
    if (sub === "config" && m === "PUT") {
      if (!p.online) return fail(423, "offline", `the phone is offline (last seen ${new Date(p.lastSeenAt).toISOString()})`);
      const cur = p.history[0]!;
      if (str(b, "baseRev") !== cur.rev) return fail(409, "conflict", "the configuration changed on the phone; reload and edit again", { rev: cur.rev });
      if (!isObj(b["config"])) return invalid("config must be an object");
      // the access policy's share, the address plan's block and the config set's items stay as the server set them (not edited per device)
      const next = this.addressing.keepAddressing(p.id, this.policy.keepShare(p.id, this.configSets.keepSet(p, unmasked("device", b["config"], p.config))));
      const problems: string[] = [];
      for (const g of Array.isArray(next["groups"]) ? (next["groups"] as Body[]) : []) {
        const pw = String(g["password"] ?? "");
        if (pw.length < 8 || pw.length > 63) problems.push(`${String(g["name"] ?? "a network")}: the password needs 8-63 characters`);
      }
      if (p.esp32) problems.push(...allProblems(readPhoneConfig(next), "openwrt", esp32FactsOf(deviceSummary(w, p).board, (deviceTelemetry(w, p) as { rc32: [] }).rc32)));
      if (problems.length) return invalid(problems.join("; "), problems);
      const comment = str(b, "comment") ?? null;
      const r = storeRevision(w, p, next, "server", comment, "changed from the server");
      this.audit("device.config.put", "device", p.id, `changed the configuration of ${p.name}${comment ? `: ${comment}` : ""}`, { rev: r.rev });
      this.pushPhone(p);
      return ok({ rev: r.rev, applied: p.engine?.state !== "RUNNING" });
    }
    if (sub === "config/history" && m === "GET") return ok({ revisions: p.history.map(revisionSummary) });
    if (seg[2] === "linux-passwords" && seg.length <= 4) return this.linuxUsers.device(m, p.id, seg[3]);
    if (sub === "acl" && m === "GET") return this.policy.deviceShare(p);
    if (sub === "config-set" && (m === "GET" || m === "PUT")) return this.configSets.deviceSet(m, p, b);
    if (seg[2] === "config" && seg[3] === "history" && seg[4] && m === "GET") {
      const r = this.revision(p.history, seg[4]);
      return r ? ok(revisionView("device", r, q.get("secrets") === "1")) : notFound("no such revision");
    }
    if (sub === "config/rollback" && m === "POST") {
      if (!p.online) return fail(423, "offline", "the phone is offline");
      const target = this.revision(p.history, str(b, "rev") ?? "");
      if (!target) return notFound("no such revision");
      const r = storeRevision(w, p, target.config, "server", str(b, "comment") ?? `rollback to ${target.rev.slice(0, 8)}`, `rollback to ${target.rev.slice(0, 8)}`);
      this.audit("device.config.rollback", "device", p.id, `rolled ${p.name} back to ${target.rev.slice(0, 8)}`);
      this.pushPhone(p);
      return ok({ rev: r.rev, applied: p.engine?.state !== "RUNNING" });
    }
    if (sub === "profile" && m === "POST") {
      if (!p.online) return fail(423, "offline", "the phone is offline");
      const id = str(b, "profileId");
      const list = Array.isArray(p.config["profiles"]) ? (p.config["profiles"] as Body[]) : [];
      if (!list.some((x) => x["id"] === id)) return invalid("no such profile");
      const next = clone(p.config);
      next["activeProfile"] = id;
      const r = storeRevision(w, p, next, "device", null, "activeProfile");
      this.audit("device.profile", "device", p.id, `chose profile ${String(list.find((x) => x["id"] === id)?.["name"])} on ${p.name}`);
      this.pushPhone(p);
      return ok({ rev: r.rev, config: masked("device", next) });
    }
    if (sub === "hotspot" && m === "POST") {
      if (!p.online || !p.engine) return fail(423, "offline", "the phone is offline");
      const action = str(b, "action");
      if (action !== "start" && action !== "stop") return invalid("action must be start or stop");
      p.engine.state = action === "start" ? "RUNNING" : "STOPPED";
      this.audit(`device.hotspot`, "device", p.id, `${action === "start" ? "started" : "stopped"} the hotspot of ${p.name}`);
      this.pushPhone(p);
      this.emit({ type: "telemetry", deviceId: p.id, at: new Date().toISOString() });
      return ok({ state: p.engine.state });
    }
    if (sub === "network" && m === "POST") {
      if (!p.online) return fail(423, "offline", "the phone is offline");
      const next = clone(p.config);
      const g = (Array.isArray(next["groups"]) ? (next["groups"] as Body[]) : []).find((x) => x["id"] === b["groupId"]);
      if (!g) return invalid("no such network");
      g["enabled"] = b["on"] === true;
      const r = storeRevision(w, p, next, "device", null, `groups[${String(g["id"])}].enabled`);
      this.audit("device.network", "device", p.id, `switched network ${String(g["name"])} ${b["on"] ? "on" : "off"} on ${p.name}`);
      this.pushPhone(p);
      return ok({ rev: r.rev, config: masked("device", next) });
    }
    if (sub === "ping" && m === "POST") {
      if (!p.online) return fail(423, "offline", "the phone is offline");
      const target = str(b, "target") ?? "1.1.1.1";
      const count = Math.max(1, Math.min(10, Number(b["count"]) || 4));
      return ok(this.ping(`${p.id}:${target}`, target, count, p.usb.some((l) => l.boardIp === target) ? 1.4 : 18));
    }
    if (sub === "logs" && m === "GET") {
      if (!p.online) return fail(423, "offline", "the phone is offline");
      return ok({ text: phoneLog(p, q.get("kind") ?? "app", Number(q.get("lines")) || 300) });
    }
    if (sub === "software" || sub === "software/status" || sub === "software/upgrade") {
      // a router's SegAP software (routes/software.ts): the demo's routers list the latest releases (newest first, as
      // GitHub does) and upgrade to a newer one at once
      if (p.platform !== "openwrt") return invalid("only routers upgrade SegAP from a release (phones update the app)");
      if (!p.online) return fail(423, "offline", "the device is not connected");
      const releases = p.esp32 ? p.esp32.releases : [
        { version: "0.9.4-1", name: "SegAP for OpenWrt 0.9.4-1", prerelease: true, published: "2026-12-29T13:00:00Z" },
        { version: "0.9.2-1", name: "SegAP for OpenWrt 0.9.2-1", prerelease: true, published: "2026-12-25T13:45:41Z" },
        { version: "0.9.1-1", name: "SegAP for OpenWrt 0.9.1-1", prerelease: true, published: "2026-12-24T20:46:28Z" },
      ];
      const newer = releases.find((r) => newerVersion(r.version, p.appVersion));
      const edition = p.esp32 ? "esp32" : "full";
      const lastResult = p.lastUpgrade ?? (p.esp32?.autoUpdate.lastTry?.outcome === "rolled-back"
        ? { ok: false, from: p.esp32.autoUpdate.lastTry.from ?? "", to: p.esp32.autoUpdate.lastTry.version, rolledBack: true, message: p.esp32.autoUpdate.lastTry.message ?? "" } : undefined);
      const status = { running: false, current: p.appVersion, edition, ...(lastResult ? { result: lastResult } : {}) };
      if (sub === "software" && m === "GET")
        return ok({ supported: true, version: p.appVersion, status, releasesError: null,
          releases: { current: p.appVersion, edition, releases, ...(newer ? { newer: newer.version } : {}) }, ...(p.esp32 ? { auto: this.softwareAuto(p) } : {}) });
      if (sub === "software/status" && m === "GET") return ok(status);
      if (sub === "software/upgrade" && m === "POST") {
        const v = str(b, "version") ?? "";
        if (!releases.some((r) => r.version === v)) return invalid(`there is no release ${v}`);
        if (!newerVersion(v, p.appVersion)) return invalid(`${v} is not newer than ${p.appVersion}`);
        p.lastUpgrade = { ok: true, from: p.appVersion, to: v, message: p.esp32 ? `SegAP ${v} runs` : `segap ${p.appVersion} -> ${v}: done` };
        p.appVersion = v;
        return ok({ phase: "started", version: v, from: p.lastUpgrade.from, edition, files: [] });
      }
    }
    if (sub === "ts" && m === "GET") {
      // the login links, as the server keeps them (in memory, admins only, never in the telemetry)
      const links = (p.ts ?? []).filter((n) => n.state === "NeedsLogin" && n.authUrl).map((n) => ({ group: n.group, authUrl: n.authUrl!, at: new Date().toISOString() }));
      return ok({ nodeKeys: this.tailnet.credentials.nodeKeys, autoLogin: p.tsAutoLogin ?? false, paused: [...(p.tsLoginPaused ?? [])], attempts: [], links,
        mintsLastHour: 0, mintsPerHour: 6 });
    }
    if ((sub === "ts/authkey" || sub === "ts/logout") && m === "POST") {
      if (!p.online) return fail(423, "offline", "the device is not connected");
      if (p.platform !== "openwrt") return invalid(`${p.name} does not run Tailscale nodes per network (it does not report the capability tailscale-nodes)`);
      const node = (p.ts ?? []).find((n) => n.group === b["group"]);
      if (!node) return fail(502, "device_error", `network ${String(b["group"])} has no Tailscale node`, { agentCode: "invalid" });
      const groupName = String((Array.isArray(p.config["groups"]) ? (p.config["groups"] as Body[]) : []).find((g) => g["id"] === node.group)?.["name"] ?? node.group);
      if (sub === "ts/logout") {
        node.state = "NeedsLogin";
        node.ip = null;
        node.authUrl = "https://login.tailscale.com/a/" + "d3m0n0d3";
        p.tsLoginPaused = [...new Set([...(p.tsLoginPaused ?? []), node.group])];
        this.audit("device.ts.logout", "device", p.id, `${p.name}: logged out the Tailscale node of ${groupName} (automatic login paused for it)`, { group: node.group });
        this.pushPhone(p);
        return ok({ state: node.state });
      }
      const auto = b["auto"] === true;
      const key = str(b, "key");
      if (auto === !!key) return invalid("give either key (a one-off auth key) or auto: true");
      if (key && !/^tskey-auth-[A-Za-z0-9]+-[A-Za-z0-9]+$/.test(key.trim())) return invalid("key: not an auth key (tskey-auth-…)");
      const tag = this.tailnet.credentials.nodeKeys.tag;
      if (auto && !this.tailnet.credentials.nodeKeys.canMint) return fail(409, "tailscale_no_credentials", this.tailnet.credentials.nodeKeys.reason ?? "no tag");
      node.state = "Running";
      node.ip = "100.64.0.21";
      node.authUrl = null;
      p.tsLoginPaused = (p.tsLoginPaused ?? []).filter((g) => g !== node.group);
      this.audit("device.ts.login", "device", p.id, `${p.name}: logged in the Tailscale node of ${groupName} ${auto ? `with a key the server created (${tag})` : "with a one-off key"}`,
        { group: node.group, method: auto ? "auto" : "key", ok: true });
      this.pushPhone(p);
      this.emit({ type: "telemetry", deviceId: p.id, at: new Date().toISOString() });
      return ok({ state: "Running", method: auto ? "auto" : "key", tag: auto ? tag : null });
    }
    if (sub === "series" && m === "GET") {
      const to = time(q.get("to"), Date.now());
      const from = time(q.get("from"), to - 86_400_000);
      return ok({ points: phoneSeries(w, p, q.get("metric") ?? "", from, to, q.get("bucket") ?? "5m") });
    }
    return notFound(`no route ${m} /devices/:id/${sub}`);
  }

  private ping(key: string, target: string, count: number, baseMs: number): PingResult {
    const lost = unit(`${key}:${++this.seq}`) > 0.85 ? 1 : 0;
    const received = Math.max(0, count - lost);
    const avg = Math.round(baseMs * (0.8 + 0.4 * unit(`${key}:a:${this.seq}`)) * 10) / 10;
    const lines = Array.from({ length: received }, (_, i) => `64 bytes from ${target}: icmp_seq=${i + 1} ttl=57 time=${(avg + (i % 3) - 1).toFixed(1)} ms`);
    return {
      sent: count,
      received,
      lossPct: Math.round(((count - received) / count) * 1000) / 10,
      rttMinMs: received ? Math.max(0.3, avg - 1.2) : null,
      rttAvgMs: received ? avg : null,
      rttMaxMs: received ? avg + 2.3 : null,
      output: `PING ${target} 56(84) bytes of data.\n${lines.join("\n")}\n\n--- ${target} ping statistics ---\n${count} packets transmitted, ${received} received`,
    };
  }

  /* ---------------------------------------------------------------- units */

  private nodes(m: string, seg: string[], q: Q, b: Body): Answer {
    const w = this.world;
    if (seg.length === 1) {
      if (m !== "GET") return notFound();
      const site = q.get("siteId");
      const dev = q.get("deviceId");
      return ok({ nodes: w.units.filter((x) => (!site || x.siteId === site) && (!dev || x.phoneId === dev)).map((x) => nodeSummary(w, x)) });
    }
    const x = this.unit(seg[1]);
    if (!x) return notFound("no such unit");
    const sub = seg.slice(2).join("/");
    const phone = this.phone(x.phoneId);
    const reachable = (): Answer | null => {
      if (!x.online) return fail(423, "offline", `the unit is offline (last seen ${new Date(x.lastSeenAt).toISOString()})`);
      if (!x.manageable) return fail(403, "node_forbidden", "this unit refuses admin calls from its uplink side: it needs HaLowRouter 1.9 (signed management; then pair it here), or remote admin on (for bench units only)");
      if (!phone?.online) return fail(423, "offline", "the phone it is reached through is offline");
      return null;
    };
    if (sub === "" && m === "GET") return ok(nodeDetail(w, x));
    if (sub === "config-set" && (m === "GET" || m === "PUT")) return this.configSets.nodeSet(m, x, b);
    if (sub === "" && m === "DELETE") return demoRefusal("units can't be forgotten in the demo");
    if (sub === "" && m === "PATCH") {
      if (isObj(b["credentials"])) {
        this.audit("node.credentials", "node", x.id, `set the admin login of ${x.name}`);
        return ok({ node: this.pushUnit(x) });
      }
      if (b["approveVia"] === true) {
        x.approved = true;
        this.audit("node.approve", "node", x.id, `approved ${phone?.name ?? "its phone"} for ${x.name}`);
        return ok({ node: this.pushUnit(x) });
      }
      if (typeof b["name"] === "string") {
        const name = b["name"].trim();
        if (!name) return invalid("the name can't be empty");
        x.name = name.slice(0, 80);
      }
      if (b["siteId"] !== undefined) {
        if (b["siteId"] !== null && !w.sites.some((s) => s.id === b["siteId"])) return invalid("no such site");
        x.siteId = (b["siteId"] as string | null) ?? null;
        countSites(w);
      }
      if (b["fixedPosition"] !== undefined) {
        const fp = b["fixedPosition"];
        if (fp === null) {
          x.fixedPosition = null;
          if (x.position?.source === "fixed") x.position = null;
        } else if (isObj(fp) && typeof fp["lat"] === "number" && typeof fp["lon"] === "number") {
          x.fixedPosition = { lat: fp["lat"], lon: fp["lon"] };
          if (!x.position || x.position.source !== "gps") x.position = { lat: fp["lat"], lon: fp["lon"], source: "fixed", at: Date.now() };
        } else return invalid("fixedPosition needs lat and lon");
      }
      this.audit("node.patch", "node", x.id, `changed unit ${x.name}`);
      return ok({ node: this.pushUnit(x) });
    }
    if (sub === "config" && m === "GET") {
      const cur = x.history[0];
      if (!x.manageable && !cur) {
        return fail(403, "node_forbidden", "this unit refuses admin calls from its uplink side: it needs HaLowRouter 1.9 (signed management; then pair it here), or remote admin on (for bench units only)");
      }
      if (!cur) return fail(423, "offline", "the unit is not reachable and no configuration is stored yet");
      const view = revisionView("node", cur, q.get("secrets") === "1");
      if (!x.online) return ok({ ...view, fetchError: `the unit is offline (last seen ${new Date(x.lastSeenAt).toISOString()})` });
      return ok(view);
    }
    if (sub === "config" && m === "PUT") {
      const refused = reachable();
      if (refused) return refused;
      const cur = x.history[0]!;
      const baseRev = str(b, "baseRev");
      if (baseRev && baseRev !== cur.rev) return fail(409, "conflict", "the unit's configuration changed since you loaded it; reload and edit again", { rev: cur.rev });
      if (!isObj(b["config"])) return invalid("config must be an object");
      const next = unmasked("node", b["config"], x.config ?? {});
      const halow = next["halow"];
      if (isObj(halow) && typeof halow["channel"] === "number" && (halow["channel"] < 1 || halow["channel"] > 51)) {
        return invalid("the unit refused the configuration: halow.channel out of range");
      }
      if (x.mgmt?.pending && !x.mgmt.pending.finishedAt) return fail(409, "node_pending_confirm", "a change is waiting for its confirm on this unit: confirm it or revert it first");
      // the guard rules (shared): acknowledged, or refused as the server does
      const before = x.config ?? {};
      const d = diffConfig(before, next);
      const changed = d.changed.filter(sendablePath);
      const hits = guardHits(changed, { board: x.board, before, after: next });
      const missing = unacknowledged(hits, Array.isArray(b["acknowledge"]) ? b["acknowledge"].map(String) : []);
      if (missing.length) {
        return fail(409, "guard_unacknowledged", `this change needs an acknowledgement: send it again with acknowledge: [${missing.map((h) => `"${h.rule}"`).join(", ")}]`, { guard: missing });
      }
      const apply = b["apply"] !== false;
      const comment = str(b, "comment") ?? null;
      const r = storeRevision(w, x, next, "server", comment, "changed from the server");
      this.applyUnitConfig(x, next);
      this.audit("node.config.put", "node", x.id, `changed the configuration of ${x.name}${comment ? `: ${comment}` : ""}`, { rev: r.rev, apply, paths: changed });
      let pending: DemoPending | null = null;
      if (x.mgmt?.paired && (hits.length || typeof b["confirmS"] === "number")) {
        pending = this.startPending(x, before, changed, typeof b["confirmS"] === "number" ? b["confirmS"] : CONFIRM_S_DEFAULT, b["autoConfirm"] !== false);
      }
      if (x.mgmt) x.mgmt.restartPending = !apply;
      const n = this.pushUnit(x);
      return ok({
        rev: r.rev, paths: x.mgmt?.paired ? changed : d.changed, restartPending: !apply, pending: pending ? n.mgmt.pending : null,
        message: (apply ? "Saved: the unit applies it now." : "Saved: it takes effect at the unit's next restart.") +
          (pending ? ` It reverts by itself in ${pending.confirmS} s unless confirmed${pending.autoConfirm ? " (the server confirms once it reads it back)" : ""}.` : ""),
      });
    }
    if (sub === "config/check" && m === "POST") {
      if (!isObj(b["config"])) return invalid("config must be an object");
      const next = unmasked("node", b["config"], x.config ?? {});
      const before = x.config ?? {};
      const d = diffConfig(before, next);
      const changed = d.changed.filter(sendablePath);
      const hits = guardHits(changed, { board: x.board, before, after: next });
      const signed = !!x.mgmt?.paired && !!phone?.online;
      const halow = next["halow"];
      const errors = isObj(halow) && typeof halow["channel"] === "number" && (halow["channel"] < 1 || halow["channel"] > 51) ? ["halow.channel out of range"] : [];
      return ok({
        ok: signed ? errors.length === 0 : null, errors: signed ? errors : [], warnings: [],
        unitSkipped: signed ? null : "the unit's own check needs signed management (HaLowRouter 1.9, paired)",
        changed: d.changed, removed: d.removed, sends: signed ? "partial" : "whole", sent: signed ? partialDocument(next, changed).paths : changed, guard: hits,
        confirmS: signed && hits.length ? CONFIRM_S_DEFAULT : null, local: validateUnitConfig(next, { fw: x.fw, board: x.board, masked: !!x.mgmt }),
      });
    }
    if (sub === "config/confirm" && m === "POST") {
      const p = x.mgmt?.pending;
      if (!p || p.finishedAt) return fail(409, "node_pending_confirm", "no change is waiting for its confirm on this unit");
      Object.assign(p, { state: "confirmed", finishedAt: Date.now(), message: "confirmed by an operator", verified: true });
      this.audit("node.config.confirmed", "node", x.id, `${x.name}: confirmed the change of ${p.paths.join(", ")}`);
      return ok({ node: this.pushUnit(x) });
    }
    if (sub === "config/revert" && m === "POST") {
      if (b["confirm"] !== true) return invalid("confirm: true is required");
      const p = x.mgmt?.pending;
      if (!p || p.finishedAt) return fail(409, "node_pending_confirm", "no change is waiting for its confirm on this unit");
      this.revertPending(x, p, "reverted by an operator");
      return ok({ node: this.pushUnit(x) });
    }
    if (sub === "pair" && m === "POST") {
      if (!x.mgmt) return fail(409, "node_fw_unsupported", "this unit has no signed management (HaLowRouter 1.9 adds it)");
      const refused = reachable();
      if (refused) return refused;
      const kid = (hash32(`${x.id}:${Date.now()}`) >>> 0).toString(16).padStart(8, "0") + (hash32(x.name) >>> 0).toString(16).padStart(8, "0");
      Object.assign(x.mgmt, { paired: true, kid, pairedAt: Date.now(), parentOpen: false });
      this.audit("node.mgmt.pair", "node", x.id, `paired ${x.name} with this server`, { kid, method: "basic" });
      return ok({ node: this.pushUnit(x), kid, method: "basic", login: "kept", message: `paired: key ${kid}` });
    }
    if (sub === "unpair" && m === "POST") {
      if (!x.mgmt?.paired) return fail(409, "node_unpaired", "the server holds no key for this unit");
      if (str(b, "confirm")?.trim() !== x.name) return invalid(`type the unit's name (${x.name}) to unpair it`);
      Object.assign(x.mgmt, { paired: false, kid: null, pairedAt: null });
      this.audit("node.mgmt.unpair", "node", x.id, `unpaired ${x.name}`);
      return ok({ node: this.pushUnit(x) });
    }
    if ((sub === "login" || sub === "prepare") && m === "POST") return demoRefusal(sub === "login" ? "setting a unit's admin password needs the real hardware" : "preparing a board over USB needs the real hardware");
    if (sub === "channels" && m === "GET") {
      const region = q.get("region") ?? "US";
      return ok({ region, source: "table", channels: (regionChannels(region) ?? []).map((c) => ({ ch: c.ch, bw: c.bw, freqKhz: null, eirpDbm: null })) });
    }
    if (sub === "config/history" && m === "GET") return ok({ revisions: x.history.map(revisionSummary) });
    if (seg[2] === "config" && seg[3] === "history" && seg[4] && m === "GET") {
      const r = this.revision(x.history, seg[4]);
      return r ? ok(revisionView("node", r, q.get("secrets") === "1")) : notFound("no such revision");
    }
    if (sub === "config/rollback" && m === "POST") {
      const refused = reachable();
      if (refused) return refused;
      const target = this.revision(x.history, str(b, "rev") ?? "");
      if (!target) return notFound("no such revision");
      const label = target.rev.slice(0, 8);
      const r = storeRevision(w, x, target.config, "server", str(b, "comment") ?? `rollback to ${label}`, `rollback to ${label}`);
      this.applyUnitConfig(x, target.config);
      this.audit("node.config.rollback", "node", x.id, `rolled ${x.name} back to ${label}`);
      return ok({ rev: r.rev, message: "Rolled back: the unit applies the old configuration now." });
    }
    if (sub === "bases" && m === "POST") {
      const refused = reachable();
      if (refused) return refused;
      const cur = x.history[0]!;
      const baseRev = str(b, "baseRev");
      if (baseRev && baseRev !== cur.rev) return fail(409, "conflict", "the unit's configuration changed since the recommendation was made", { rev: cur.rev });
      const bases = Array.isArray(b["bases"]) ? b["bases"].map(String) : [];
      if (bases.length === 0) return invalid("bases needs at least one BSSID");
      const next = clone(x.config ?? {});
      next["halow"] = { ...(isObj(next["halow"]) ? next["halow"] : {}), bases };
      const comment = str(b, "comment") ?? "BASE order from the recommendation";
      const r = storeRevision(w, x, next, "server", comment, "halow.bases");
      this.audit("node.bases", "node", x.id, `changed the BASE order of ${x.name}`, { bases });
      const apply = b["apply"] !== false;
      return ok({ rev: r.rev, message: apply ? `${x.name} uses the new BASE order now.` : `${x.name} uses the new BASE order after its next restart.` });
    }
    if (sub === "install-image" && m === "POST") return demoRefusal("installing firmware needs the real hardware");
    if (sub === "action" && m === "POST") {
      const action = str(b, "action");
      if (action === "reboot") return demoRefusal("restarting a unit needs the real hardware");
      if (action === "fwup-install") return demoRefusal("installing firmware needs the real hardware");
      const refused = reachable();
      if (refused) return refused;
      const args = isObj(b["args"]) ? b["args"] : {};
      if (action === "ping") {
        const host = String(args["host"] ?? "");
        if (!host) return invalid("ping needs args.host");
        const count = Math.max(1, Math.min(10, Number(args["count"]) || 4));
        const p = this.ping(`${x.id}:${host}`, host, count, host.startsWith("192.168.") ? 6 + (x.link?.rttMs ?? 4) : 24 + (x.link?.rttMs ?? 4));
        this.audit("node.ping", "node", x.id, `ping on ${x.name}`, { host });
        return ok({ ok: true, ip: host, sent: p.sent, recv: p.received, min: p.rttMinMs, avg: p.rttAvgMs, max: p.rttMaxMs });
      }
      if (action === "scan") {
        this.audit("node.scan", "node", x.id, `scan on ${x.name}`);
        return ok({ ok: true, results: scanResults(w, x) });
      }
      if (action === "log") return ok({ lines: unitLog(x) });
      if (action === "fwup-check" || action === "fwup-status") {
        const latest = "1.10.1"; // the release channel's newest, HaLowRouter v1.10.1
        return ok({ ok: true, installed: x.fw, current: x.fw, latest, newer: x.fw !== latest, checked_s: 4, state: "idle", done: 0, total: 0, error: "", installing: "",
          pending_verify: false, remaining_s: 0 });
      }
      if (action === "factory-reset" || action === "fwup-confirm") return demoRefusal(action === "factory-reset" ? "a factory reset needs the real hardware" : "there is no firmware waiting for a verify");
      if (action === "wifi-scan") return ok({ ok: true, results: [{ ssid: "PARK-GUEST", bssid: "02:00:5E:10:00:01", rssi: -61, channel: 6 }, { ssid: "CAFE-NET", bssid: "02:00:5E:10:00:02", rssi: -78, channel: 11 }] });
      if (action === "scan-start") return ok({ state: "scanning", results: [] });
      if (action === "scan-results") return ok({ state: "done", results: scanResults(w, x) });
      if (action === "uplink-use") return ok({ ok: true, active: String(args["iface"] ?? "auto") });
      if (action === "mesh-use") return ok({ ok: true, msg: `gateway ${String(args["gw"] ?? "auto")}` });
      if (["halow-switch", "gps-probe", "display", "lora-cmd", "lora-advert", "log-clear"].includes(action ?? "")) return ok({ ok: true, msg: "done" });
      if (action === "lora-ping") return ok({ ok: true, sent: Number(args["count"] ?? 1), received: Number(args["count"] ?? 1), rssi: -92, snr: 6.5 });
      return invalid("unknown action");
    }
    if (sub === "series" && m === "GET") {
      const to = time(q.get("to"), Date.now());
      const from = time(q.get("from"), to - 86_400_000);
      return ok({ points: unitSeries(w, x, q.get("metric") ?? "", from, to, q.get("bucket") ?? "5m") });
    }
    if (sub === "track" && m === "GET") {
      const to = time(q.get("to"), Date.now());
      const from = time(q.get("from"), to - 86_400_000);
      return ok({ points: track(w, x, from, to), telemetryIntervalS: w.settings.telemetry.intervalS });
    }
    return notFound(`no route ${m} /nodes/:id/${sub}`);
  }

  /**
   * A change applied with a revert timer on a paired 1.9 unit: "verified" after a moment, then confirmed by the server
   * (auto) or waiting for an operator; nobody confirms in time, and it reverts.
   */
  private startPending(x: UnitModel, before: Record<string, unknown>, paths: string[], confirmS: number, autoConfirm: boolean): DemoPending {
    const now = Date.now();
    const p: DemoPending = { id: String(now), state: "verifying", autoConfirm, confirmS, deadline: now + confirmS * 1000, paths, createdAt: now, finishedAt: null,
      message: "the server is reading the change back", verified: false, before: clone(before) };
    x.mgmt!.pending = p;
    setTimeout(() => {
      if (x.mgmt?.pending !== p || p.finishedAt) return;
      p.verified = true;
      if (autoConfirm) {
        Object.assign(p, { state: "confirmed", finishedAt: Date.now(), message: "the server read the change back over the signed path and confirmed it" });
        this.audit("node.config.confirmed", "node", x.id, `${x.name}: the change of ${paths.join(", ")} confirmed`);
      } else p.message = "verified on the unit: waiting for an operator to confirm it";
      this.pushUnit(x);
    }, 2500);
    if (!autoConfirm) {
      setTimeout(() => {
        if (x.mgmt?.pending === p && !p.finishedAt) {
          this.revertPending(x, p, "the unit went back to the previous configuration (its revert timer ran out)");
          this.pushUnit(x);
        }
      }, confirmS * 1000);
    }
    return p;
  }

  private revertPending(x: UnitModel, p: DemoPending, why: string) {
    storeRevision(this.world, x, p.before, "device", null, "reverted");
    this.applyUnitConfig(x, p.before);
    Object.assign(p, { state: "reverted", finishedAt: Date.now(), message: why });
    this.audit("node.config.reverted", "node", x.id, `${x.name}: the change of ${p.paths.join(", ")} reverted: ${why}`);
  }

  /** What a saved configuration changes in what the unit reports. */
  private applyUnitConfig(x: UnitModel, c: Record<string, unknown>): void {
    const h = c["halow"];
    if (isObj(h)) {
      if (typeof h["ssid"] === "string") x.halowSsid = h["ssid"];
      if (typeof h["channel"] === "number") x.halowChannel = h["channel"];
    }
    const wf = c["wifi"];
    if (isObj(wf)) x.wifiSsid = wf["mode"] === "off" ? null : typeof wf["ap_ssid"] === "string" ? wf["ap_ssid"] : x.wifiSsid;
    this.pushUnit(x);
  }

  /* ---------------------------------------------------------------- map */

  private geo(seg: string[], q: Q): Answer {
    const w = this.world;
    const to = time(q.get("to"), Date.now());
    const from = time(q.get("from"), to - 7 * 86_400_000);
    const cellM = Math.min(200, Math.max(10, Number(q.get("cellM")) || 25));
    const minSamples = Math.max(1, Number(q.get("minSamples")) || 3);
    switch (seg[1]) {
      case "map":
        return ok(geoMap(w));
      case "coverage":
        return ok({ cells: coverage(w, { ap: q.get("ap") ?? "", cellM, minSamples, from, to }) });
      case "best-ap":
        return ok({ cells: bestAp(w, { cellM, minSamples, from, to }) });
      case "recommendations":
        return ok({ recommendations: recommendations(w, { marginDb: Number(q.get("marginDb")) || 6 }) });
    }
    return notFound();
  }

  /* ---------------------------------------------------------------- admin */

  private users(m: string, seg: string[], b: Body): Answer {
    const w = this.world;
    if (seg.length === 1 && m === "GET") return ok({ users: w.users });
    if (seg.length === 1 && m === "POST") {
      const username = str(b, "username")?.trim() ?? "";
      if (!/^[a-zA-Z0-9._-]{2,40}$/.test(username)) return invalid("the username needs 2-40 letters, digits, . _ -");
      if (w.users.some((x) => x.username.toLowerCase() === username.toLowerCase())) return fail(409, "conflict", "that username is taken");
      const role = ROLES.includes(b["role"] as Role) ? (b["role"] as Role) : "viewer";
      if ((str(b, "password") ?? "").length < 10) return invalid("the password needs at least 10 characters");
      const user: User = { id: uuid(`user:${username}:${Date.now()}`), username, displayName: str(b, "displayName")?.trim() || username, role, disabled: false, createdAt: new Date().toISOString(), lastLoginAt: null };
      w.users.push(user);
      this.audit("user.create", "user", user.id, `created ${username} (${role})`);
      return ok({ user });
    }
    const user = w.users.find((x) => x.id === seg[1]);
    if (!user) return notFound("no such user");
    if (m === "PATCH") {
      const self = user.id === w.me.id;
      if (self && ((b["role"] !== undefined && b["role"] !== user.role) || b["disabled"] === true)) return invalid("you can't change your own role or disable yourself");
      if (typeof b["displayName"] === "string" && b["displayName"].trim()) user.displayName = b["displayName"].trim().slice(0, 80);
      if (ROLES.includes(b["role"] as Role)) user.role = b["role"] as Role;
      if (typeof b["disabled"] === "boolean") user.disabled = b["disabled"];
      if (typeof b["password"] === "string" && b["password"].length < 10) return invalid("the password needs at least 10 characters");
      this.audit("user.patch", "user", user.id, `changed ${user.username}`);
      return ok({ user });
    }
    if (m === "DELETE") {
      if (user.id === w.me.id) return invalid("you can't delete yourself");
      w.users = w.users.filter((x) => x.id !== user.id);
      this.audit("user.delete", "user", user.id, `deleted ${user.username}`);
      return ok({});
    }
    return notFound();
  }

  private sites(m: string, seg: string[], b: Body): Answer {
    const w = this.world;
    countSites(w);
    if (seg.length === 1 && m === "GET") return ok({ sites: w.sites });
    if (seg.length === 1 && m === "POST") {
      const name = str(b, "name")?.trim() ?? "";
      if (!name) return invalid("a site needs a name");
      const site: Site = { id: uuid(`site:${name}:${Date.now()}`), name: name.slice(0, 80), notes: str(b, "notes") ?? "", deviceCount: 0, nodeCount: 0 };
      w.sites.push(site);
      this.audit("site.create", "site", site.id, `created site ${site.name}`);
      return ok({ site });
    }
    const site = w.sites.find((s) => s.id === seg[1]);
    if (!site) return notFound("no such site");
    if (seg[2] === "config-set" && m === "PUT") return this.configSets.siteSetRoute(site.id, b);
    if (m === "PATCH") {
      if (typeof b["name"] === "string" && b["name"].trim()) site.name = b["name"].trim().slice(0, 80);
      if (typeof b["notes"] === "string") site.notes = b["notes"].slice(0, 2000);
      this.audit("site.patch", "site", site.id, `changed site ${site.name}`);
      return ok({ site });
    }
    if (m === "DELETE") {
      if (site.deviceCount > 0 || site.nodeCount > 0) return demoRefusal("sites with phones or units stay (move them out first, or try a new empty site)");
      w.sites = w.sites.filter((s) => s.id !== site.id);
      this.audit("site.delete", "site", site.id, `deleted site ${site.name}`);
      return ok({});
    }
    return notFound();
  }

  private enrollments(m: string, seg: string[], b: Body): Answer {
    const w = this.world;
    if (seg.length === 1 && m === "GET") return ok({ enrollments: w.enrollments });
    if (seg.length === 1 && m === "POST") {
      const kind: EnrollmentKind = b["kind"] === "router" ? "router" : "device";
      const lim = ENROLLMENT_HOURS[kind];
      if (b["hours"] !== undefined && Number(b["hours"]) > lim.max) return invalid(`hours: a router code is valid at most ${lim.max} h`);
      const hours = Math.max(1, Math.min(lim.max, Number(b["hours"]) || lim.default));
      if (b["linuxUsers"] !== undefined && kind !== "router") return invalid("linuxUsers: only a code for a router or Linux board sets SegAP passwords");
      const linux = this.linuxUsers.enrollment(b["linuxUsers"]);
      if (linux.problem) return invalid(linux.problem);
      const now = Date.now();
      const e: Enrollment = {
        id: uuid(`enrollment:${now}:${w.enrollments.length}`),
        kind,
        name: str(b, "name")?.trim() || null,
        siteId: str(b, "siteId") ?? null,
        createdAt: new Date(now).toISOString(),
        expiresAt: new Date(now + hours * 3_600_000).toISOString(),
        usedAt: null,
        deviceId: null,
        createdBy: w.me.username,
      };
      w.enrollments.unshift(e);
      const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
      const code = Array.from({ length: 10 }, (_, i) => alphabet[hash32(`${e.id}:${i}`) % alphabet.length]).join("");
      const serverUrl = tailnetStatus(this.tailnet).publicUrl;
      this.audit("enrollment.create", "enrollment", e.id, `created an enrollment code${e.name ? ` for ${e.name}` : ""}`);
      // public enrollment (Tailscale Funnel) is automatic in the demo but publishes nothing: no p= and no public URL
      const publicEnroll = kind === "router"
        ? { mode: "auto" as const, state: "unavailable" as const, error: "the demo tailnet is made up: nothing is published to the internet" }
        : null;
      return ok({ enrollment: e, code, link: `segap://mgmt/enroll?u=${encodeURIComponent(serverUrl)}&c=${code}`, serverUrl, publicEnrollUrl: null, publicEnroll,
        ...(linux.generated ? { linuxPasswords: linux.generated } : {}) });
    }
    const e = w.enrollments.find((x) => x.id === seg[1]);
    if (!e) return notFound("no such enrollment code");
    if (m === "DELETE") {
      w.enrollments = w.enrollments.filter((x) => x.id !== e.id);
      this.audit("enrollment.delete", "enrollment", e.id, "deleted an enrollment code");
      return ok({});
    }
    return notFound();
  }

  private auditList(q: Q): AuditEntry[] {
    const limit = Math.max(1, Math.min(500, Number(q.get("limit")) || 100));
    const before = q.get("before");
    let list = this.world.audit;
    if (before) {
      const i = list.findIndex((e) => e.id === before);
      list = i >= 0 ? list.slice(i + 1) : list;
    }
    const userId = q.get("userId");
    const targetType = q.get("targetType");
    const targetId = q.get("targetId");
    return list
      .filter((e) => (!userId || e.user?.id === userId) && (!targetType || e.targetType === targetType) && (!targetId || e.targetId === targetId))
      .slice(0, limit);
  }

  private settings(m: string, b: Body): Answer {
    if (m === "GET") return ok(this.world.settings);
    if (m === "PUT") {
      const parsed = settingsSchema.safeParse(b);
      if (!parsed.success) return invalid("invalid settings", parsed.error.issues.map((i) => ({ path: i.path, message: i.message })));
      const problem = retentionProblem(parsed.data.retention);
      if (problem) return invalid(problem);
      this.world.settings = parsed.data as Settings;
      this.audit("settings.put", null, null, "changed the settings");
      return ok(this.world.settings);
    }
    return notFound();
  }

  /* ---------------------------------------------------------------- Tailscale */

  /** Public enrollment (Tailscale Funnel): automatic, and closed (the demo publishes nothing); changes are refused. */
  private funnelStatus(): TsFunnelStatus {
    return {
      mode: "auto", enabled: false, auto: { open: false, until: null, code: null }, state: "off", publicUrl: null, error: null, checkedAt: new Date().toISOString(), changedAt: null, changedBy: null,
      port: PUBLIC_ENROLL_PORT, path: PUBLIC_ENROLL_PATH,
      stats: { since: new Date(this.world.t0).toISOString(), requests: 0, enrolled: 0, failed: 0, rateLimited: 0, lastFailureAt: null },
    };
  }

  private tailscale(m: string, seg: string[], b: Body): Answer {
    const t = this.tailnet;
    const path = seg.slice(1).join("/");
    if (m === "GET") {
      if (path === "status") return ok(tailnetStatus(t));
      if (path === "devices") return ok(tailnetDevices(this.world, t));
      if (path === "credentials") return ok(t.credentials);
      if (path === "funnel") return ok(this.funnelStatus());
      if (path === "segap-machines") return ok(this.machines.view());
      return notFound();
    }
    if (path === "segap-machines/tidy" && m === "POST") return this.machines.tidy(b);
    if (path === "funnel" && m === "PUT") {
      if (!["off", "on", "auto"].includes(String(b["mode"]))) return invalid("mode: expected off, on or auto");
      if (b["mode"] !== "auto") return demoRefusal("public enrollment (Tailscale Funnel) stays automatic in the demo");
      return ok(this.funnelStatus());
    }
    if (path === "login") return demoRefusal("this server is already logged in to its tailnet");
    if (path === "logout") return demoRefusal("logging the server out of its tailnet would end the demo");
    if (path === "resume" || path === "self/approve") return ok(tailnetStatus(t));
    if (path === "self/tags") return demoRefusal("this server is tagged already");
    if (path === "keys/one-off") return demoRefusal("the demo tailnet is made up: it has no keys to give out");
    if (path.startsWith("credentials")) {
      if (m === "PATCH") return notFound();
      return demoRefusal("Tailscale API access and auth keys stay as they are in the demo");
    }
    if (path === "settings" && m === "PATCH") {
      if (typeof b["autoRelogin"] === "boolean") t.credentials.settings.autoRelogin = b["autoRelogin"];
      if (typeof b["reclaimName"] === "boolean") t.credentials.settings.reclaimName = b["reclaimName"];
      if (b["nodeTag"] === null || typeof b["nodeTag"] === "string") {
        const tag = b["nodeTag"] as string | null;
        if (tag !== null && !/^tag:[A-Za-z][A-Za-z0-9-]{0,62}$/.test(tag)) return invalid("nodeTag: a tag such as tag:segap-mgmt");
        t.credentials.settings.nodeTag = tag;
        const own = t.credentials.api?.tags ?? [];
        // as the server: the setting, else tag:segap-node when the client carries it, else none (never the server's own)
        const chosen = tag ?? (own.includes("tag:segap-node") ? "tag:segap-node" : null);
        const reasons = [
          ...(chosen === "tag:segap-mgmt" ? [`Router nodes then carry this server's own tag (${chosen}): they share its identity in the access policy`] : []),
          ...(tag && !own.includes(tag) ? [`${tag} is not one of the OAuth client's tags (${own.join(", ")}): Tailscale accepts it only when one of them owns it (tagOwners in the access policy)`] : []),
        ];
        t.credentials.nodeKeys = chosen
          ? { tag: chosen, source: tag ? "setting" : "default", canMint: true, reason: reasons.length ? reasons.join(". ") : null }
          : { tag: null, source: null, canMint: false, reason: "No tag for SegAP network nodes: add tag:segap-node to the OAuth client's tags, or choose a tag" };
      }
      t.status.relogin = { ...t.status.relogin, enabled: t.credentials.settings.autoRelogin, paused: null };
      this.audit("tailscale.settings", "tailscale", null, "changed the Tailscale re-login settings");
      return ok(t.credentials);
    }
    if (seg[1] === "devices" && seg[2]) {
      const d = t.devices.find((x) => x.nodeId === seg[2]);
      if (!d) return notFound("no such machine");
      const action = seg[3];
      if (m === "DELETE") return demoRefusal("machines stay on the demo tailnet");
      if (action === "approve") {
        d.authorized = true;
        this.audit("tailscale.device.approve", "tailscale", d.nodeId, `approved ${d.name} on the tailnet`);
        return ok({});
      }
      if (action === "name") {
        if (d.isSelf) return demoRefusal("this server's machine name stays as it is (its address would change)");
        const parsed = machineNameSchema.safeParse(b["name"]);
        if (!parsed.success) return invalid(parsed.error.issues[0]?.message ?? "not a valid name");
        if (t.devices.some((x) => x !== d && x.name === parsed.data)) return fail(409, "conflict", "another machine has that name");
        const old = d.name;
        d.name = parsed.data;
        d.fqdn = d.fqdn ? d.fqdn.replace(/^[^.]+/, parsed.data) : null;
        this.audit("tailscale.device.rename", "tailscale", d.nodeId, `renamed ${old} to ${d.name}`);
        return ok({});
      }
      if (action === "key-expiry") {
        if (b["disabled"] === false && b["confirm"] !== true) return invalid("turning key expiry back on needs confirm");
        d.keyExpiryDisabled = b["disabled"] === true;
        d.keyExpiry = d.keyExpiryDisabled ? null : (d.keyExpiryOriginal ?? new Date(Date.now() + 180 * 86_400_000).toISOString());
        this.audit("tailscale.device.key-expiry", "tailscale", d.nodeId, `key expiry ${d.keyExpiryDisabled ? "off" : "on"} for ${d.name}`);
        return ok({});
      }
    }
    return notFound();
  }
}

/* ---------------------------------------------------------------- made-up logs and scans */

function stamp(t: number): string {
  return new Date(t).toISOString().replace("T", " ").slice(0, 19);
}

function phoneLog(p: PhoneModel, kind: string, lines: number): string {
  const now = Date.now();
  const msgs: Record<string, string[]> = {
    app: [
      "I/Agent: telemetry sent (seq {n})",
      "I/Agent: watch: fast telemetry for 60 s",
      "D/Engine: clients {c}, upstream {u}",
      "I/Rc32: status ok, clients list ok",
      "D/Agent: ping to the server 41 ms",
    ],
    radio: ["I/Wifi: beacon interval 100 TU", "D/Hostapd: STA {m} associated", "D/Hostapd: STA {m} authorized", "I/Wifi: channel {ch} busy 23 %"],
    usb: ["I/Usb: rndis0 up, 10.48.2.1/24", "D/Usb: board answered /api/status in 31 ms", "D/Usb: board answered /api/clients in 44 ms"],
  };
  const list = msgs[kind] ?? msgs["app"]!;
  const out: string[] = [];
  const n = Math.min(lines, 120);
  for (let i = n; i > 0; i--) {
    const tpl = list[i % list.length]!;
    out.push(
      `${stamp(now - i * 7000)} ${tpl
        .replace("{n}", String(1000 + n - i))
        .replace("{c}", String(p.clients.length))
        .replace("{u}", p.engine?.upstream ?? "-")
        .replace("{m}", p.clients[i % Math.max(1, p.clients.length)]?.mac ?? "02:00:00:00:00:01")
        .replace("{ch}", "6")}`,
    );
  }
  return out.join("\n") + "\n";
}

function unitLog(x: UnitModel): string[] {
  const now = Date.now();
  const lines = [
    `boot: HaLowRouter ${x.fw} on ${x.board?.toUpperCase() ?? "RC32"}`,
    `halow: ${x.halowMode} "${x.halowSsid}" ch ${x.halowChannel} started`,
    x.wifiSsid ? `wifi: AP "${x.wifiSsid}" up` : "wifi: off",
    x.parentId ? "halow: connected to its BASE" : "halow: beaconing",
    "dhcp: lease 192.168.150.x renewed",
    "clients: list refreshed",
    "gps: fix 3d",
    "telemetry: sent",
  ];
  return lines.map((l, i) => `${stamp(now - (lines.length - i) * 45_000)} ${l}`);
}

function scanResults(w: World, x: UnitModel) {
  const aps = w.units.filter((u) => (u.halowMode === "ap" || u.halowMode.startsWith("mesh")) && u.online && u.id !== x.id);
  const near = aps.filter((u) => u.siteId === x.siteId);
  return near.map((u, i) => ({
    ssid: u.halowSsid,
    bssid: u.halowMac,
    channel: u.halowChannel,
    rssi: Math.round(-58 - 9 * i - 6 * unit(`scan:${x.id}:${u.id}`)),
    noise: -96,
    security: "sae",
  }));
}

