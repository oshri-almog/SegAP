/*
 * The demo's mock server: every route the UI calls answers, and its answers pass the UI's own parsers; writes
 * change the world; what the demo refuses comes back in the server's error format.
 */
import {
  ESP32_PORTS, SECRET_MASK, esp32Schema, firstCarrier, linkHalowSchema, profileRadioSchema, roleOf, routerTelemetrySchema, uplinkTelemetrySchema, type DeviceSummary, type FirmwareImage, type FirmwarePlan, type JobDetail, type JobSummary, type NetworkJobPlan, type NodeSummary, type NodeTemplate, type Topology,
  type AddressPlanView, type DeviceAclView, type MachinesView, type Policy, type TidyResult, type PolicyApplyResult, type RenumberResult, type PolicyCheckResult, type PolicyRevisionSummary, type PolicyTargetOption, type PolicyTestResult, type PolicyView,
} from "@segap/shared";
import { describe, expect, it } from "vitest";
import { ApiError } from "../api/client";
import { humanize } from "../api/errors";
import { bestApFeatures, coverageFeatures, linkFeatures, topologyFeatures, apColors } from "../lib/geo";
import { parseBoardClients, parseBoardDevice, parseBoardStatus } from "../lib/halowStatus";
import { parentEdges } from "../lib/netmap";
import { allProblems, readPhoneConfig } from "../lib/phoneConfig";
import { parseDeviceTelemetry } from "../lib/telemetry";
import { DemoBackend } from "./backend";
import { P4_SERIALS } from "./esp32";
import { createSimulation } from "./simulate";
import type { LinuxBoardView, LinuxPasswordsResult } from "@segap/shared";
import {
  BOARD_PI, DEVICE_P4, PHONE_CAR, PHONE_FIELD, PHONE_SPARE, PHONE_VAN, ROUTER_DEPOT, UNIT_BASE, UNIT_DEPOT, UNIT_GATE, UNIT_OLD, UNIT_P4_B, UNIT_P4_LINK, UNIT_PATROL, UNIT_PIER,
} from "./world";

type Json = Record<string, unknown>;

function get(b: DemoBackend, url: string): Json {
  const a = b.handle("GET", `/api/v1${url}`);
  if (a.status !== 200) throw new Error(`GET ${url}: ${a.status} ${JSON.stringify(a.body)}`);
  return a.body as Json;
}

function errorOf(a: { status: number; body: unknown }): ApiError {
  const e = (a.body as { error: { code: string; message: string; details?: unknown } }).error;
  return new ApiError(a.status, e.code, e.message, e.details);
}

const range = () => {
  const to = Date.now();
  return `from=${new Date(to - 86_400_000).toISOString()}&to=${new Date(to).toISOString()}&bucket=5m`;
};

describe("demo backend: reads", () => {
  const b = new DemoBackend();

  it("signs the visitor in as the demo admin", () => {
    expect(get(b, "/setup/status")).toEqual({ needsSetup: false });
    const me = get(b, "/auth/me")["user"] as { username: string; role: string };
    expect(me.role).toBe("admin");
  });

  it("lists four phones (one offline), two routers (one an ESP32 device), a Linux board and thirteen units (one offline, one without details)", () => {
    const devices = get(b, "/devices")["devices"] as DeviceSummary[];
    expect(devices).toHaveLength(7);
    expect(devices.filter((d) => !d.online).map((d) => d.name)).toEqual(["Spare A52"]);
    expect(devices.filter((d) => d.platform === "openwrt").map((d) => d.name)).toEqual(["Depot router", "Workshop P4", "Workshop Pi"]);
    expect((get(b, "/devices?platform=openwrt")["devices"] as DeviceSummary[]).map((d) => d.id)).toEqual([ROUTER_DEPOT, DEVICE_P4, BOARD_PI]);
    expect((get(b, "/devices?platform=android")["devices"] as DeviceSummary[])).toHaveLength(4);
    const nodes = get(b, "/nodes")["nodes"] as NodeSummary[];
    expect(nodes).toHaveLength(13);
    expect(nodes.filter((n) => !n.online)).toHaveLength(1);
    expect(nodes.filter((n) => n.details === null).map((n) => n.name)).toEqual(["Old relay"]);
    expect(new Set(nodes.map((n) => n.halowMode))).toEqual(new Set(["ap", "sta", "mesh_gw", "mesh_point"]));
    expect(nodes.filter((n) => n.usbAttached)).toHaveLength(7);
    expect(nodes.find((n) => n.id === UNIT_DEPOT)!.via?.deviceName).toBe("Depot router");
    const ov = get(b, "/overview") as { devices: { online: number }; nodes: { online: number }; clients: number; weakLinks: unknown[]; recentEvents: unknown[] };
    expect(ov.devices.online).toBe(6);
    expect(ov.nodes.online).toBe(12);
    expect(ov.clients).toBeGreaterThan(4);
    expect(ov.weakLinks.length).toBeGreaterThan(0);
    expect(ov.recentEvents.length).toBe(10);
  });

  it("gives each phone's telemetry in the shape the phone page parses", () => {
    for (const d of get(b, "/devices")["devices"] as DeviceSummary[]) {
      const detail = get(b, `/devices/${d.id}`);
      const tel = parseDeviceTelemetry(detail["telemetry"]);
      if (d.online) expect(tel.engine?.state).toBe("RUNNING");
      expect(tel.clients.length).toBe(d.clientCount);
      for (const l of tel.rc32) {
        expect(l.status?.fw).toBe(d.board ? "1.11.0" : "1.8.1");
        // the router's board is alone in its HaLow network; the phones' boards have units behind them
        expect(l.clients?.units.length).toBeGreaterThan(d.platform === "openwrt" ? 0 : 1);
        expect(l.clients?.devices.every((x) => x.mac && x.unit)).toBe(true);
      }
    }
    expect(parseDeviceTelemetry(get(b, `/devices/${PHONE_FIELD}`)["telemetry"]).rc32).toHaveLength(1);
  });

  it("runs the router on the current SegAP for OpenWrt release and lists the latest releases; nothing newer to upgrade to", () => {
    const sw = get(b, `/devices/${ROUTER_DEPOT}/software`);
    expect(sw["version"]).toBe("0.9.4-1");
    const rel = sw["releases"] as { current: string; releases: { version: string }[]; newer?: string };
    expect(rel.releases.map((r) => r.version)).toEqual(["0.9.4-1", "0.9.2-1", "0.9.1-1"]);
    expect(rel.newer).toBeUndefined();
    const down = b.handle("POST", `/api/v1/devices/${ROUTER_DEPOT}/software/upgrade`, { version: "0.9.1-1" });
    expect(down.status).toBe(400);
    expect(b.handle("POST", `/api/v1/devices/${ROUTER_DEPOT}/software/upgrade`, { version: "0.6.0-1" }).status).toBe(400);
    expect(b.handle("POST", `/api/v1/devices/${PHONE_FIELD}/software/upgrade`, { version: "0.9.4-1" }).status).toBe(400);
  });

  it("has a Linux board with one password from this server and one changed on the board, and sets new ones for show", () => {
    const b = new DemoBackend();
    const board = () => get(b, `/devices/${BOARD_PI}/linux-passwords`)["board"] as LinuxBoardView;
    expect(board()).toMatchObject({ deviceName: "Workshop Pi", users: { segapduser: { by: "server", byThisServer: true }, segapmanaguser: { by: "board", byThisServer: false } } });
    expect(get(b, `/devices/${ROUTER_DEPOT}/linux-passwords`)).toEqual({ board: null });
    expect(get(b, "/linux-passwords")["boards"]).toHaveLength(1);
    const r = b.handle("POST", "/api/v1/linux-passwords", { deviceIds: [BOARD_PI, ROUTER_DEPOT], users: { segapmanaguser: { mode: "generate" } } }).body as LinuxPasswordsResult;
    expect(r.results[0]!.users.segapmanaguser).toEqual({ ok: true, password: expect.stringMatching(/^[0-9a-z]{4}(-[0-9a-z]{4}){3}$/) });
    expect(r.results[1]!.users.segapmanaguser).toMatchObject({ ok: false, code: "not_linux" });
    expect(board().users.segapmanaguser.request).toMatchObject({ state: "waiting" });
    expect(b.handle("DELETE", `/api/v1/devices/${BOARD_PI}/linux-passwords/segapmanaguser`).status).toBe(200);
    expect(board().users.segapmanaguser).toMatchObject({ by: "board", request: null });
    expect(b.handle("POST", "/api/v1/linux-passwords", { deviceIds: [BOARD_PI], users: { segapduser: { mode: "typed", password: "short" } } }).status).toBe(400);
    const e = b.handle("POST", "/api/v1/enrollments", { kind: "router", linuxUsers: { segapduser: { mode: "generate" } } }).body as { linuxPasswords: Record<string, string>; link: string };
    expect(e.link).not.toContain(e.linuxPasswords["segapduser"]);
  });

  it("gives the router its own parts: no battery, a fixed position, radios, uplinks and a Tailscale node", () => {
    const d = get(b, `/devices/${ROUTER_DEPOT}`);
    const dev = d["device"] as DeviceSummary;
    expect(dev).toMatchObject({ platform: "openwrt", model: "GL.iNet GL-MT1300", os: expect.stringMatching(/^OpenWrt/), arch: "mipsel_24kc", android: null,
      battery: null, tsAutoLogin: true });
    const tel = parseDeviceTelemetry(d["telemetry"]);
    expect(tel.battery).toBeNull();
    expect(tel.router?.radios.map((r) => r.band)).toEqual(["2g", "5g"]);
    expect(tel.router?.storage?.path).toBe("/mnt/sda1");
    expect(tel.uplinks.map((u) => u.name)).toEqual(["wan", "wwan", "tethering"]);
    expect(tel.ts).toEqual([expect.objectContaining({ group: "g2", groupName: "Cameras", state: "Running", subnet: { cidr: "10.192.9.0/24", approved: true } })]);
    expect(tel.rc32.map((l) => l.nodeId)).toEqual([UNIT_DEPOT]);
    const cfg = readPhoneConfig(get(b, `/devices/${ROUTER_DEPOT}/config?secrets=1`)["config"] as Json);
    expect(cfg).toMatchObject({ bands: ["2g", "5g"], width5: 80, tailscaleStorage: "/mnt/sda1" });
    expect(cfg.groups.map((g) => g.uplink)).toEqual(["auto", "wan"]);
    const geo = get(b, "/geo/map") as { phones: { id: string; platform: string }[] };
    expect(geo.phones.find((p) => p.id === ROUTER_DEPOT)!.platform).toBe("openwrt");
    expect(get(b, `/devices/${ROUTER_DEPOT}/ts`)).toMatchObject({ autoLogin: true, nodeKeys: { canMint: true, tag: "tag:segap-node" }, links: [] });
  });

  it("has an ESP32 device with four boards: abilities, networks on several radios, ports, logins, masked passwords", () => {
    const d = get(b, `/devices/${DEVICE_P4}`);
    const dev = d["device"] as DeviceSummary;
    expect(dev.board).toEqual({ kind: "esp32", carriers: true, multinet: false, routes: true, bands: ["2g"], chip: "ESP32-C6", gps: true, storage: true, remote: true, updates: true, things: true, espnow: true });
    expect(dev.loginRequests).toMatchObject([{ serial: P4_SERIALS[2], nodeId: UNIT_P4_B, unit: "RC32 B" }]);
    expect(dev.location).toMatchObject({ source: "board", from: P4_SERIALS[3] });
    // what it reports is what the server takes from a device (times of the server's own copy are ISO texts)
    const tel = d["telemetry"] as { router: unknown; uplinks: unknown[]; rc32: Json[] };
    const router = routerTelemetrySchema.parse(tel.router);
    expect(router).toEqual(tel.router);
    for (const u of tel.uplinks) expect(uplinkTelemetrySchema.parse(u)).toEqual(u);
    expect(tel.rc32.map((l) => [l["mode"], l["where"], l["login"]])).toEqual([
      ["RC32_ROUTER", "hub 1", "ok"], ["PHONE_ROUTER", "hub 2", "ok"], ["PHONE_ROUTER", "hub 3", "asked"], ["PHONE_ROUTER", "main", "ok"],
    ]);
    // its configuration: the schemas take it, and every segment is a radio of its network, one of them with the network's own addresses
    const cfg = get(b, `/devices/${DEVICE_P4}/config?secrets=1`)["config"] as Json;
    expect(esp32Schema.parse(cfg["esp32"])).toEqual(cfg["esp32"]);
    const clear = readPhoneConfig(cfg);
    for (const l of clear.usbLinks) expect(linkHalowSchema.parse(l.halow)).toEqual(l.halow);
    for (const p of clear.profiles) for (const r of Object.values(p.radios ?? {})) expect(profileRadioSchema.parse(r)).toEqual(r);
    expect("radios" in cfg).toBe(false);
    for (const g of clear.groups) {
      const mine = router.segments!.filter((x) => x.group === g.id);
      expect(mine.map((x) => x.on).sort()).toEqual([...g.on!].sort());
      expect(mine.filter((x) => x.first).map((x) => [x.on, x.gateway])).toEqual([[firstCarrier(cfg, g.on!), g.gateway]]);
    }
    expect(router.ports!.map((p) => [p.name, p.role])).toEqual(ESP32_PORTS.map((p) => [p, roleOf(cfg, p)]));
    // masked like the networks' passwords, and a save of the masked text keeps them
    const masked = get(b, `/devices/${DEVICE_P4}/config`);
    expect(JSON.stringify(masked)).not.toMatch(/demo-(secret|1122)/);
    const put = b.handle("PUT", `/api/v1/devices/${DEVICE_P4}/config`, { config: { ...(masked["config"] as Json), blockedMacs: ["0E:5E:A1:00:00:99"] }, baseRev: masked["rev"] });
    expect(put.status).toBe(200);
    expect(get(b, `/devices/${DEVICE_P4}/config?secrets=1`)["config"]).toEqual({ ...cfg, blockedMacs: ["0E:5E:A1:00:00:99"] });
    // the board that is also in the depot's HaLow network has a second edge; what the device sets on it is locked
    const topo = get(b, "/topology") as unknown as Topology;
    expect(topo.edges.filter((e) => e.to === `node:${UNIT_P4_LINK}`).map((e) => [e.from, e.kind, e.role ?? null, !!e.extra])).toEqual([
      [`phone:${DEVICE_P4}`, "usb", "wan", false], [`node:${UNIT_DEPOT}`, "halow", null, true],
    ]);
    expect((get(b, `/nodes/${UNIT_P4_LINK}`)["node"] as NodeSummary).owns).toEqual({ deviceId: DEVICE_P4, deviceName: "Workshop P4", parts: ["usb", "halow"] });
  });

  it("gives phone configurations the editors read, masked unless asked", () => {
    for (const d of get(b, "/devices")["devices"] as DeviceSummary[]) {
      const masked = get(b, `/devices/${d.id}/config`);
      expect(masked["rev"]).toBe(d.configRev);
      const cfg = readPhoneConfig(masked["config"] as Json);
      expect(cfg.groups.length).toBeGreaterThan(0);
      expect(cfg.groups.every((g) => g.password === SECRET_MASK)).toBe(true);
      const clear = readPhoneConfig(get(b, `/devices/${d.id}/config?secrets=1`)["config"] as Json);
      expect(clear.groups.every((g) => g.password.length >= 8 && g.password !== SECRET_MASK)).toBe(true);
      expect(allProblems(clear, d.platform)).toEqual([]);
      const revs = get(b, `/devices/${d.id}/config/history`)["revisions"] as { id: string; rev: string }[];
      expect(revs[0]!.rev).toBe(d.configRev);
      for (const r of revs) expect(get(b, `/devices/${d.id}/config/history/${r.id}`)["rev"]).toBe(r.rev);
    }
    // four of its own, and the one its config set (Park crew) brought
    expect((get(b, `/devices/${PHONE_FIELD}/config/history`)["revisions"] as unknown[]).length).toBe(5);
  });

  it("charts every phone metric, and stops where an offline phone went away", () => {
    const tel = parseDeviceTelemetry(get(b, `/devices/${PHONE_FIELD}`)["telemetry"]);
    for (const metric of ["clients", "rate", "battery", `client:${tel.clients[0]!.mac}`]) {
      const pts = get(b, `/devices/${PHONE_FIELD}/series?metric=${encodeURIComponent(metric)}&${range()}`)["points"] as Json[];
      // a client's samples start a while before it connected this time
      expect(pts.length, metric).toBeGreaterThan(metric.startsWith("client:") ? 50 : 200);
      expect(pts.every((p) => typeof p["t"] === "string")).toBe(true);
    }
    const again = get(b, `/devices/${PHONE_FIELD}/series?metric=rate&${range()}`);
    expect(get(b, `/devices/${PHONE_FIELD}/series?metric=rate&${range()}`)).toEqual(again);
    const spare = get(b, `/devices/${PHONE_SPARE}/series?metric=battery&${range()}`)["points"] as { t: string }[];
    const lastSeen = Date.parse((get(b, `/devices/${PHONE_SPARE}`)["device"] as DeviceSummary).lastSeenAt!);
    expect(Date.parse(spare[spare.length - 1]!.t)).toBeLessThanOrEqual(lastSeen);
  });

  it("gives each unit's status and devices in the board's own shapes", () => {
    for (const n of get(b, "/nodes")["nodes"] as NodeSummary[]) {
      const d = get(b, `/nodes/${n.id}`);
      if (n.id === UNIT_OLD) expect(d["status"]).toBeNull();
      else {
        const s = parseBoardStatus(d["status"]);
        expect(s?.hostname).toBeTruthy();
        expect(s?.halow?.mode).toBe(n.halowMode);
      }
      for (const raw of d["devices"] as unknown[]) expect(parseBoardDevice(raw)?.host).toBeTruthy();
    }
    expect((get(b, `/nodes/${UNIT_BASE}`)["devices"] as unknown[]).length).toBe(3);
    const clients = parseBoardClients((get(b, `/devices/${PHONE_FIELD}`)["telemetry"] as { rc32: { clients: unknown }[] }).rc32[0]!.clients);
    expect(clients?.self).toBe("halow-base");
  });

  it("gives unit configurations, refuses a read-only one, and shows an offline one's stored copy", () => {
    const cfg = get(b, `/nodes/${UNIT_BASE}/config`);
    expect((cfg["config"] as { sys: { admin_pass: string } }).sys.admin_pass).toBe(SECRET_MASK);
    expect((get(b, `/nodes/${UNIT_BASE}/config?secrets=1`)["config"] as { sys: { admin_pass: string } }).sys.admin_pass).not.toBe(SECRET_MASK);
    expect((get(b, `/nodes/${UNIT_BASE}/config/history`)["revisions"] as unknown[]).length).toBe(3);
    const ro = b.handle("GET", `/api/v1/nodes/${UNIT_OLD}/config`);
    expect(ro.status).toBe(403);
    expect(errorOf(ro).code).toBe("node_forbidden");
    expect(get(b, `/nodes/${UNIT_PIER}/config`)["fetchError"]).toMatch(/offline/);
  });

  it("charts every unit metric that applies", () => {
    for (const metric of ["link", "clients", "system", "battery"]) {
      expect((get(b, `/nodes/${UNIT_PATROL}/series?metric=${metric}&${range()}`)["points"] as unknown[]).length, metric).toBeGreaterThan(200);
    }
    // the AP on USB has no link to a parent
    expect(get(b, `/nodes/${UNIT_BASE}/series?metric=link&${range()}`)["points"]).toEqual([]);
    const track = get(b, `/nodes/${UNIT_PATROL}/track?${range()}`);
    expect((track["points"] as unknown[]).length).toBeGreaterThan(10);
    expect(track["telemetryIntervalS"]).toBe(60);
  });

  it("builds a consistent topology that the map's layers can draw", () => {
    const topo = get(b, "/topology") as unknown as Topology;
    const ids = new Set(topo.nodes.map((n) => n.id));
    expect(ids.size).toBe(topo.nodes.length);
    for (const e of topo.edges) {
      expect(ids.has(e.from), e.from).toBe(true);
      expect(ids.has(e.to), e.to).toBe(true);
    }
    expect(topo.nodes.filter((n) => n.kind === "unit")).toHaveLength(13);
    expect(topo.nodes.filter((n) => n.kind === "phone")).toHaveLength(7);
    expect(topo.nodes.find((n) => n.refId === ROUTER_DEPOT)!.phone!.platform).toBe("openwrt");
    expect(topo.nodes.filter((n) => n.kind === "device").length).toBeGreaterThan(10);
    expect(new Set(topo.edges.map((e) => e.kind))).toEqual(new Set(["uplink", "wifi", "usb", "halow", "mesh", "eth"]));
    // every node but the internet has exactly one parent
    expect(parentEdges(topo).size).toBe(topo.nodes.length - 1);
    const geo = get(b, "/geo/map") as never;
    expect(linkFeatures(geo).features.length).toBeGreaterThan(4);
    const fc = topologyFeatures(topo, geo, "light");
    expect(fc.links.features.length).toBeGreaterThan(5);
    expect(fc.devices.features.length).toBeGreaterThan(5);
    // one phone, one site
    const one = get(b, `/topology?deviceId=${PHONE_FIELD}`) as unknown as Topology;
    expect(one.nodes.filter((n) => n.kind === "phone")).toHaveLength(1);
  });

  it("gives coverage, best AP and recommendations", () => {
    const q = `cellM=25&minSamples=3&${range().replace("&bucket=5m", "")}`;
    const cov = get(b, `/geo/coverage?ap=${UNIT_BASE}&${q}`)["cells"] as never[];
    expect(cov.length).toBeGreaterThan(50);
    expect(coverageFeatures(cov).features).toHaveLength(cov.length);
    expect(get(b, `/geo/coverage?ap=${UNIT_GATE}&${q}`)["cells"]).not.toHaveLength(0);
    const best = get(b, `/geo/best-ap?${q}`)["cells"] as { ap: string; runnerUp: unknown }[];
    expect(new Set(best.map((c) => c.ap)).size).toBeGreaterThanOrEqual(4);
    expect(best.some((c) => c.runnerUp !== null)).toBe(true);
    expect(bestApFeatures(best as never, apColors(best.map((c) => c.ap))).features).toHaveLength(best.length);
    const recs = get(b, "/geo/recommendations")["recommendations"] as { nodeId: string; manageable: boolean }[];
    expect(recs.map((r) => [r.nodeId, r.manageable])).toEqual([
      [UNIT_PATROL, true],
      [UNIT_OLD, false],
    ]);
  });

  it("answers the admin pages", () => {
    expect((get(b, "/users")["users"] as unknown[]).length).toBe(4);
    const sites = get(b, "/sites")["sites"] as { deviceCount: number; nodeCount: number }[];
    expect(sites.map((s) => [s.deviceCount, s.nodeCount])).toEqual([
      [2, 4],
      [2, 5],
    ]);
    expect((get(b, "/enrollments")["enrollments"] as unknown[]).length).toBe(3);
    const page1 = get(b, "/audit?limit=10")["entries"] as { id: string }[];
    const page2 = get(b, `/audit?limit=10&before=${page1[9]!.id}`)["entries"] as { id: string }[];
    expect(page1).toHaveLength(10);
    expect(page2[0]!.id).not.toBe(page1[9]!.id);
    expect(get(b, "/settings")["telemetry"]).toEqual({ intervalS: 60, watchIntervalS: 5, location: true });
    expect(get(b, "/tailscale/status")["state"]).toBe("Running");
    const ts = get(b, "/tailscale/devices") as { devices: { authorized: boolean | null; isSelf: boolean; phone: unknown }[] };
    expect(ts.devices).toHaveLength(19);
    expect(ts.devices.filter((d) => d.isSelf)).toHaveLength(1);
    expect(ts.devices.filter((d) => d.authorized === false)).toHaveLength(1);
    expect(ts.devices.filter((d) => d.phone).length).toBe(7);
    expect((get(b, "/tailscale/credentials")["api"] as { kind: string }).kind).toBe("oauth");
    // SegAP's machines: the router's own node to rename, its Cameras node named right, a stale node, an old one of the demo account
    const machines = get(b, "/tailscale/segap-machines") as unknown as MachinesView;
    expect([machines.available, machines.canAct, machines.canWritePolicy, machines.pool, machines.autoApprover]).toEqual([true, true, true, "10.192.0.0/12", null]);
    const by = Object.fromEntries(machines.rows.map((r) => [r.name, r]));
    expect(by["depot-router"]).toMatchObject({ status: "rename", expectedName: "segap-depot-router-0e5e", deviceId: ROUTER_DEPOT, kind: "device", tagged: true });
    expect(by["segap-depot-router-0e5e-cameras"]).toMatchObject({ status: "ok", network: "Cameras", kind: "network" });
    expect(by["segap-depot-router-0e5e-staff"]).toMatchObject({ status: "stale", deviceId: null, online: false });
    expect(by["segap-field-crew"]).toMatchObject({ status: "legacy", tagged: false, owner: "demo@example.org" });
    expect(by["field-s10"]).toMatchObject({ status: "ok", tagged: false, expectedName: null, deviceId: PHONE_FIELD });
    expect(machines.rows.filter((r) => r.status !== "ok")).toHaveLength(3);
    // the access policy: revision 2 saved and applied, the tailnet block written by it
    const policy = get(b, "/policy") as unknown as PolicyView;
    expect([policy.rev, policy.appliedRev, policy.policy.rules.length]).toEqual([2, 2, 6]);
    expect(policy.tailnet).toMatchObject({ canRead: true, canWrite: true, writtenRev: 2, lastError: null, canRollback: true });
    const revs = get(b, "/policy/revisions")["revisions"] as PolicyRevisionSummary[];
    expect(revs.map((r) => [r.rev, r.rules, r.applied])).toEqual([[2, 6, true], [1, 3, false]]);
    expect((get(b, "/policy/revisions/1")["policy"] as Policy).rules.map((r) => r.id)).toEqual(["r1", "r2", "r4"]);
    const targets = get(b, "/policy/targets")["targets"] as PolicyTargetOption[];
    expect(targets.map((t) => t.value)).toEqual(expect.arrayContaining([
      "internet", "tailnet", "network:Crew", "network:Cameras", `network:${ROUTER_DEPOT}/g2`, "client:0e:5e:a1:00:00:10", `segap:${ROUTER_DEPOT}`,
      "board:7C9EBD3A7A30", "tag:segap-node", "tag:infra", "group:ops", "user:demo@example.org", "autogroup:member",
    ]));
    // every client the policy can name has the demo's fictional MAC prefix
    expect(targets.filter((t) => t.value.startsWith("client:")).every((t) => t.value.startsWith("client:0e:5e:a1:"))).toBe(true);
    // each device's share: the field phone enforces its rules, the van has no firewall, the spare can't take them
    const field = get(b, `/devices/${PHONE_FIELD}/acl`) as unknown as DeviceAclView;
    expect(field.capable).toBe(true);
    expect(field.share?.rules.map((r) => r.id)).toEqual(["r1", "r2"]);
    expect(field.pushedRev).toBe(field.share?.rev);
    expect(field.status).toMatchObject({ applied: true, rules: 2, skipped: [] });
    expect(Date.parse(field.statusAt ?? "")).toBeLessThan(Date.now());
    expect((get(b, `/devices/${PHONE_VAN}/acl`) as unknown as DeviceAclView).status).toMatchObject({ applied: false, error: "no firewall" });
    const spare = get(b, `/devices/${PHONE_SPARE}/acl`) as unknown as DeviceAclView;
    expect([spare.capable, spare.pushedRev, spare.status]).toEqual([false, null, null]);
    // a phone's configuration carries its share as `acl`
    expect((get(b, `/devices/${PHONE_FIELD}/config`)["config"] as { acl?: { rev: string } }).acl?.rev).toBe(field.share?.rev);
    // the address plan: on, a /21 per device in name order, every network in its block but the spare phone's
    const plan = get(b, "/addressing") as unknown as AddressPlanView;
    expect(plan.settings).toEqual({ enabled: true, pool: "10.192.0.0/12", blockPrefix: 21 });
    expect(plan.devices.map((d) => [d.name, d.block, d.managesItself])).toEqual([
      ["Car head unit", "10.192.0.0/21", true], ["Depot router", "10.192.8.0/21", true], ["Field S10", "10.192.16.0/21", true],
      ["Spare A52", "10.192.24.0/21", false], ["Van Tab S8", "10.192.32.0/21", true], ["Workshop P4", "10.192.40.0/21", false],
      ["Workshop Pi", "10.192.48.0/21", true],
    ]);
    expect(plan.issues).toBe(1);
    expect(plan.devices.find((d) => d.deviceId === PHONE_SPARE)!.networks[0]!.issues).toEqual(["Spare on Spare A52 (192.168.50.0/24) is outside the device's block 10.192.24.0/21"]);
    expect((get(b, `/devices/${ROUTER_DEPOT}/config`)["config"] as { addressing?: unknown }).addressing).toEqual({ managed: true, block: "10.192.8.0/21", prefix: 24 });
    expect((get(b, `/devices/${PHONE_SPARE}/config`)["config"] as { addressing?: unknown }).addressing).toBeUndefined();
  });

  it("answers 404 in the server's error format for what it does not know", () => {
    const a = b.handle("GET", "/api/v1/devices/nope");
    expect(a.status).toBe(404);
    expect(errorOf(a).code).toBe("not_found");
  });
});

describe("demo backend: writes", () => {
  it("renames a phone and a unit", () => {
    const b = new DemoBackend();
    const sent: string[] = [];
    b.emit = (m) => sent.push(m.type);
    expect(b.handle("PATCH", `/api/v1/devices/${PHONE_FIELD}`, { name: "Field phone" }).status).toBe(200);
    expect((get(b, `/devices/${PHONE_FIELD}`)["device"] as DeviceSummary).name).toBe("Field phone");
    expect(b.handle("PATCH", `/api/v1/nodes/${UNIT_PATROL}`, { name: "Patrol car" }).status).toBe(200);
    expect((get(b, "/nodes")["nodes"] as NodeSummary[]).some((n) => n.name === "Patrol car")).toBe(true);
    expect(sent).toContain("device");
    expect(sent).toContain("node");
    expect(sent).toContain("audit");
  });

  it("saves a phone configuration as a new revision, keeping masked passwords", () => {
    const b = new DemoBackend();
    const cur = get(b, `/devices/${PHONE_FIELD}/config`);
    const config = structuredClone(cur["config"]) as { groups: { leaseHours: number; password: string }[] };
    config.groups[0]!.leaseHours = 6;
    const stale = b.handle("PUT", `/api/v1/devices/${PHONE_FIELD}/config`, { config, baseRev: "0000" });
    expect(stale.status).toBe(409);
    expect((errorOf(stale).details as { rev: string }).rev).toBe(cur["rev"]);
    const saved = b.handle("PUT", `/api/v1/devices/${PHONE_FIELD}/config`, { config, baseRev: cur["rev"], comment: "shorter" });
    expect(saved.status).toBe(200);
    const rev = (saved.body as { rev: string }).rev;
    expect(rev).not.toBe(cur["rev"]);
    const clear = get(b, `/devices/${PHONE_FIELD}/config?secrets=1`)["config"] as typeof config;
    expect(clear.groups[0]!.leaseHours).toBe(6);
    expect(clear.groups[0]!.password).toBe("crew-demo-1234");
    expect((get(b, `/devices/${PHONE_FIELD}/config/history`)["revisions"] as unknown[]).length).toBe(6);
    // a password the phone refuses
    config.groups[0]!.password = "short";
    const bad = b.handle("PUT", `/api/v1/devices/${PHONE_FIELD}/config`, { config, baseRev: rev });
    expect(bad.status).toBe(400);
    expect(errorOf(bad).details).toEqual(["Crew: the password needs 8-63 characters"]);
  });

  it("saves and rolls back a unit configuration", () => {
    const b = new DemoBackend();
    const cur = get(b, `/nodes/${UNIT_BASE}/config`);
    const config = structuredClone(cur["config"]) as { wifi: { ap_channel: number } };
    config.wifi.ap_channel = 1;
    const r = b.handle("PUT", `/api/v1/nodes/${UNIT_BASE}/config`, { config, baseRev: cur["rev"], apply: true });
    expect(r.status).toBe(200);
    const hist = get(b, `/nodes/${UNIT_BASE}/config/history`)["revisions"] as { id: string; rev: string }[];
    expect(hist).toHaveLength(4);
    const back = b.handle("POST", `/api/v1/nodes/${UNIT_BASE}/config/rollback`, { rev: hist[1]!.id });
    expect(back.status).toBe(200);
    expect(get(b, `/nodes/${UNIT_BASE}/config`)["rev"]).toBe(hist[1]!.rev);
  });

  it("applies a recommended BASE order, after which it is no longer recommended", () => {
    const b = new DemoBackend();
    const rec = (get(b, "/geo/recommendations")["recommendations"] as { nodeId: string; proposedBases: string[] }[])[0]!;
    const cfg = get(b, `/nodes/${rec.nodeId}/config`);
    expect(b.handle("POST", `/api/v1/nodes/${rec.nodeId}/bases`, { bases: rec.proposedBases, apply: true, baseRev: cfg["rev"] }).status).toBe(200);
    expect((get(b, "/geo/recommendations")["recommendations"] as { nodeId: string }[]).map((r) => r.nodeId)).toEqual([UNIT_OLD]);
  });

  it("runs the harmless actions and refuses the risky ones in the server's error format", () => {
    const b = new DemoBackend();
    const ping = b.handle("POST", `/api/v1/nodes/${UNIT_PATROL}/action`, { action: "ping", args: { host: "192.168.150.1", count: 4 } });
    expect((ping.body as { sent: number }).sent).toBe(4);
    const scan = b.handle("POST", `/api/v1/nodes/${UNIT_PATROL}/action`, { action: "scan" });
    expect(((scan.body as { results: unknown[] }).results).length).toBeGreaterThan(0);
    const phonePing = b.handle("POST", `/api/v1/devices/${PHONE_FIELD}/ping`, { target: "1.1.1.1", count: 3 });
    expect((phonePing.body as { sent: number }).sent).toBe(3);
    expect((get(b, `/devices/${PHONE_FIELD}/logs?kind=app&lines=50`)["text"] as string).split("\n").length).toBeGreaterThan(40);
    for (const [method, url, body] of [
      ["POST", `/nodes/${UNIT_BASE}/action`, { action: "reboot" }],
      ["POST", `/nodes/${UNIT_BASE}/action`, { action: "fwup-install", args: { version: "1.8.1" } }],
      ["POST", "/tailscale/logout", { confirm: "segap-mgmt" }],
      ["DELETE", `/devices/${PHONE_SPARE}`, undefined],
      ["DELETE", "/tailscale/devices/nCi1CNTRL", undefined],
      ["PUT", "/tailscale/credentials/api", { kind: "token", token: "tskey-api-x-y" }],
      ["PUT", "/tailscale/funnel", { mode: "on" }],
      ["PUT", "/tailscale/funnel", { mode: "off" }],
      ["POST", "/auth/password", { current: "x", password: "y".repeat(12) }],
    ] as const) {
      const a = b.handle(method, `/api/v1${url}`, body);
      expect(a.status, url).toBe(403);
      const h = humanize(errorOf(a));
      expect(h.title).toBe("Not allowed");
      expect(h.message).toMatch(/^Not available in the demo: /);
    }
    // a read-only unit and an offline one answer as the server does
    expect(errorOf(b.handle("POST", `/api/v1/nodes/${UNIT_OLD}/action`, { action: "ping", args: { host: "1.1.1.1" } })).code).toBe("node_forbidden");
    expect(b.handle("POST", `/api/v1/nodes/${UNIT_PIER}/action`, { action: "scan" }).status).toBe(423);
  });

  it("starts and stops a hotspot, and switches profile", () => {
    const b = new DemoBackend();
    expect((b.handle("POST", `/api/v1/devices/${PHONE_FIELD}/hotspot`, { action: "stop" }).body as { state: string }).state).toBe("STOPPED");
    expect((get(b, `/devices/${PHONE_FIELD}`)["device"] as DeviceSummary).clientCount).toBe(0);
    b.handle("POST", `/api/v1/devices/${PHONE_FIELD}/hotspot`, { action: "start" });
    expect(b.handle("POST", `/api/v1/devices/${PHONE_FIELD}/profile`, { profileId: "p2" }).status).toBe(200);
    expect((get(b, `/devices/${PHONE_FIELD}`)["device"] as DeviceSummary).engine?.profileName).toBe("Event day");
  });

  it("logs the router's network node out and back in, switches its automatic login, and refuses one-off keys", () => {
    const b = new DemoBackend();
    const node = () => parseDeviceTelemetry(get(b, `/devices/${ROUTER_DEPOT}`)["telemetry"]).ts[0]!;
    expect(b.handle("POST", `/api/v1/devices/${ROUTER_DEPOT}/ts/logout`, { group: "g2" }).status).toBe(200);
    expect(node().state).toBe("NeedsLogin");
    // its login link: not in the telemetry, only from /ts
    expect(node().authUrl).toBeNull();
    expect((get(b, `/devices/${ROUTER_DEPOT}/ts`)["links"] as { group: string }[]).map((l) => l.group)).toEqual(["g2"]);
    expect((get(b, `/devices/${ROUTER_DEPOT}`)["device"] as DeviceSummary).tsLoginPaused).toEqual(["g2"]);
    const r = b.handle("POST", `/api/v1/devices/${ROUTER_DEPOT}/ts/authkey`, { group: "g2", auto: true });
    expect(r.body).toEqual({ state: "Running", method: "auto", tag: "tag:segap-node" });
    expect(node().state).toBe("Running");
    expect(b.handle("POST", `/api/v1/devices/${ROUTER_DEPOT}/ts/authkey`, { group: "g2", key: "nope" }).status).toBe(400);
    expect(b.handle("POST", `/api/v1/devices/${PHONE_FIELD}/ts/authkey`, { group: "g1", auto: true }).status).toBe(400);
    expect((b.handle("PATCH", `/api/v1/devices/${ROUTER_DEPOT}`, { tsAutoLogin: false }).body as { device: DeviceSummary }).device.tsAutoLogin).toBe(false);
    expect(b.handle("POST", "/api/v1/tailscale/keys/one-off", {}).status).toBe(403);
    expect((b.handle("PATCH", "/api/v1/tailscale/settings", { nodeTag: "tag:segap-mgmt" }).body as { nodeKeys: { tag: string; reason: string } }).nodeKeys.reason)
      .toMatch(/this server's own tag/);
  });

  it("manages users, sites, enrollment codes, settings and tailnet machines", () => {
    const b = new DemoBackend();
    const u = b.handle("POST", "/api/v1/users", { username: "nina", displayName: "Nina", role: "viewer", password: "long-enough-pass" });
    const id = (u.body as { user: { id: string } }).user.id;
    expect(b.handle("PATCH", `/api/v1/users/${id}`, { role: "operator" }).status).toBe(200);
    expect(b.handle("DELETE", `/api/v1/users/${id}`).status).toBe(200);
    expect(b.handle("PATCH", `/api/v1/users/${b.world.me.id}`, { role: "viewer" }).status).toBe(400);
    const s = b.handle("POST", "/api/v1/sites", { name: "Harbour" });
    const sid = (s.body as { site: { id: string } }).site.id;
    expect(b.handle("DELETE", `/api/v1/sites/${sid}`).status).toBe(200);
    const e = b.handle("POST", "/api/v1/enrollments", { name: "New tablet", hours: 2 }).body as { code: string; link: string; publicEnrollUrl: string | null };
    expect(e.link).toContain(e.code);
    // public enrollment (Tailscale Funnel) is off in the demo, and stays off
    expect(e.publicEnrollUrl).toBeNull();
    expect(e.link).not.toContain("&p=");
    expect(get(b, "/tailscale/funnel")).toMatchObject({ mode: "auto", enabled: false, auto: { open: false }, state: "off", publicUrl: null, port: 8443,
      path: "/api/v1/agent/enroll" });
    expect(b.handle("PUT", "/api/v1/tailscale/funnel", { mode: "auto" }).status).toBe(200);
    expect(b.handle("PUT", "/api/v1/tailscale/funnel", { mode: "sometimes" }).status).toBe(400);
    expect(get(b, "/tailscale/funnel")["mode"]).toBe("auto");
    // router codes: 1 h by default, at most 24 h; device codes as before
    const rc = b.handle("POST", "/api/v1/enrollments", { kind: "router" }).body as { enrollment: { kind: string; createdAt: string; expiresAt: string };
      publicEnroll: { mode: string; state: string } | null; publicEnrollUrl: string | null };
    expect(rc.enrollment.kind).toBe("router");
    // automatic, but the demo publishes nothing
    expect(rc.publicEnroll).toMatchObject({ mode: "auto", state: "unavailable" });
    expect(rc.publicEnrollUrl).toBeNull();
    expect(Math.round((Date.parse(rc.enrollment.expiresAt) - Date.parse(rc.enrollment.createdAt)) / 3_600_000)).toBe(1);
    expect(b.handle("POST", "/api/v1/enrollments", { kind: "router", hours: 25 }).status).toBe(400);
    expect((b.handle("POST", "/api/v1/enrollments", {}).body as { enrollment: { kind: string } }).enrollment.kind).toBe("device");
    const settings = { retention: { rawDays: 14, fiveMinDays: 60, hourDays: 365 }, telemetry: { intervalS: 30, watchIntervalS: 5, location: true } };
    expect(b.handle("PUT", "/api/v1/settings", settings).body).toEqual(settings);
    expect(b.handle("PUT", "/api/v1/settings", { ...settings, retention: { rawDays: 1, fiveMinDays: 1, hourDays: 1 } }).status).toBe(400);
    expect(b.handle("POST", "/api/v1/tailscale/devices/nPending1CNTRL/approve", {}).status).toBe(200);
    expect(b.handle("POST", "/api/v1/tailscale/devices/nMac1CNTRL/name", { name: "olga-mba" }).status).toBe(200);
    const ts = get(b, "/tailscale/devices") as { devices: { nodeId: string; name: string; authorized: boolean | null }[] };
    expect(ts.devices.find((d) => d.nodeId === "nPending1CNTRL")?.authorized).toBe(true);
    expect(ts.devices.find((d) => d.nodeId === "nMac1CNTRL")?.name).toBe("olga-mba");
  });

  it("signs out and in again with any login", () => {
    const b = new DemoBackend();
    b.handle("POST", "/api/v1/auth/logout", {});
    expect(b.handle("GET", "/api/v1/auth/me").status).toBe(401);
    expect(b.handle("GET", "/api/v1/devices").status).toBe(401);
    expect(b.handle("POST", "/api/v1/auth/login", { username: "anyone", password: "anything" }).status).toBe(200);
    expect(b.handle("GET", "/api/v1/auth/me").status).toBe(200);
  });
});

describe("demo access policy", () => {
  const post = (b: DemoBackend, url: string, body: unknown) => b.handle("POST", `/api/v1${url}`, body);

  it("checks the policy: no problems, the warnings, each device's share and enforcement, the tailnet block and its diff", () => {
    const b = new DemoBackend();
    const policy = (get(b, "/policy") as unknown as PolicyView).policy;
    const c = post(b, "/policy/check", { policy }).body as PolicyCheckResult;
    expect(c.problems).toEqual([]);
    expect(c.warnings.map((w) => w.message).join("\n")).toMatch(/Tailscale's policy can't deny/);
    expect(c.warnings.map((w) => w.message).join("\n")).toMatch(/Van Tab S8 runs the Shizuku engine/);
    expect(c.warnings.map((w) => w.message).join("\n")).toMatch(/Spare A52 doesn't enforce access rules yet/);
    const by = Object.fromEntries(c.devices.map((d) => [d.deviceId, d]));
    expect(by[PHONE_FIELD]).toMatchObject({ enforcement: "yes", changed: false, online: true });
    expect(by[PHONE_VAN]!.enforcement).toBe("no-firewall");
    expect(by[PHONE_CAR]!.enforcement).toBe("yes");
    expect(by[PHONE_SPARE]).toMatchObject({ enforcement: "no-cap", online: false });
    expect(by[ROUTER_DEPOT]).toMatchObject({ enforcement: "yes", platform: "openwrt" });
    expect(by[ROUTER_DEPOT]!.share!.rules.map((r) => r.id)).toEqual(["r1", "r3", "r4", "r5"]);
    expect(c.tailnet).toMatchObject({ managed: true, canWrite: true, error: null });
    expect(c.tailnet.grants).toEqual([{ src: ["group:ops"], dst: ["10.192.9.0/24"], ip: ["tcp:554", "tcp:80"] }]);
    expect(c.tailnet.block).toMatch(/^\/\/ >>> SegAP access policy rev 3 /);
    expect(c.tailnet.current).toMatch(/^\/\/ >>> SegAP access policy rev 2 /);
    // the saved revision previewed as itself: the same block as in the policy file
    expect((post(b, "/policy/check", { policy, rev: 2 }).body as PolicyCheckResult).tailnet.block).toBe(c.tailnet.current);
    // a target that isn't one, a missing set and a bad port are problems (which stop an apply)
    const bad = { ...policy, rules: [...policy.rules, { id: "r9", name: "", enabled: true, action: "allow", src: ["nowhere"], dst: ["set:nope"], ports: ["tcp:99999"], comment: "" }] };
    expect((post(b, "/policy/check", { policy: bad }).body as PolicyCheckResult).problems.map((p) => p.path)).toEqual(["rules[6].src[0]", "rules[6].dst[0]", "rules[6].ports[0]"]);
  });

  it("answers who reaches what, by the deciding rule or the networks' settings", () => {
    const b = new DemoBackend();
    const test = (src: string, dst: string, port: string) => post(b, "/policy/test", { src, dst, port }).body as PolicyTestResult;
    expect(test("network:Crew", "client:0e:5e:a1:00:00:10", "tcp:631")).toMatchObject({ decision: "allow", rule: { id: "r1" }, enforcedBy: ["Field S10"] });
    expect(test("network:Cameras", "internet", "*")).toMatchObject({ decision: "deny", rule: { id: "r4" }, enforcedBy: ["Depot router"] });
    expect(test("user:olga@example.org", "network:Cameras", "tcp:554").enforcedBy).toEqual(["Depot router", "the tailnet policy"]);
    const s = test("network:Crew", "network:Guests", "tcp:22");
    expect(s.decision).toBe("settings");
    expect(s.explanation).toMatch(/Crew can reach Guests/);
    // a draft is tested as it is
    const policy = (get(b, "/policy") as unknown as PolicyView).policy;
    const off = { ...policy, rules: policy.rules.map((r) => (r.id === "r4" ? { ...r, enabled: false } : r)) };
    expect((post(b, "/policy/test", { src: "network:Cameras", dst: "internet", port: "*", policy: off }).body as PolicyTestResult).decision).toBe("settings");
  });

  it("saves (409 on a stale base), applies to devices and the tailnet, keeps a share on a config save, and rolls back", () => {
    const b = new DemoBackend();
    const policy = (get(b, "/policy") as unknown as PolicyView).policy;
    const next: Policy = { ...policy, rules: [...policy.rules, { id: "r7", name: "Crew reaches the depot Pi", enabled: true, action: "allow", src: ["network:Crew"], dst: ["tag:infra"], ports: ["tcp:22"], comment: "" }] };
    const stale = b.handle("PUT", "/api/v1/policy", { policy: next, baseRev: 1 });
    expect(stale.status).toBe(409);
    expect(errorOf(stale).details).toEqual({ rev: 2 });
    const saved = b.handle("PUT", "/api/v1/policy", { policy: next, baseRev: 2, comment: "Crew reaches the Pi" }).body as PolicyView;
    expect([saved.rev, saved.appliedRev, saved.comment]).toEqual([3, 2, "Crew reaches the Pi"]);

    const r = post(b, "/policy/apply", { rev: 3, tailnet: true }).body as PolicyApplyResult;
    const result = Object.fromEntries(r.devices.map((d) => [d.deviceId, d.result]));
    // the spare phone can't enforce its share, which didn't change since it was last given: unchanged
    expect(result).toEqual({ [PHONE_FIELD]: "pushed", [PHONE_VAN]: "unchanged", [PHONE_CAR]: "unchanged", [PHONE_SPARE]: "unchanged", [ROUTER_DEPOT]: "unchanged",
      [DEVICE_P4]: "unchanged", [BOARD_PI]: "unchanged" });
    expect(r.tailnet).toEqual({ result: "written", message: null });
    expect(b.tailnet.policyFile).toMatch(/SegAP access policy rev 3 /);
    expect(b.tailnet.policyFile).toMatch(/"dst":\["tag:infra"\],"ip":\["tcp:22"\]\}, \/\/ Crew reaches the depot Pi/);
    expect((get(b, "/policy") as unknown as PolicyView).appliedRev).toBe(3);
    const field = get(b, `/devices/${PHONE_FIELD}/acl`) as unknown as DeviceAclView;
    expect(field.share?.rules.map((x) => x.id)).toEqual(["r1", "r2", "r7"]);
    expect(field.status?.rules).toBe(3);
    const cfg = get(b, `/devices/${PHONE_FIELD}/config`);
    expect((cfg["config"] as { acl: { rev: string } }).acl.rev).toBe(field.share!.rev);
    expect((get(b, `/devices/${PHONE_FIELD}/config/history`)["revisions"] as { comment: string | null }[])[0]!.comment).toBe("access policy rev 3");

    // an admin's save of the phone's configuration keeps the share, whatever the draft says
    const { acl: _acl, ...without } = cfg["config"] as Record<string, unknown>;
    expect(b.handle("PUT", `/api/v1/devices/${PHONE_FIELD}/config`, { config: without, baseRev: cfg["rev"] }).status).toBe(200);
    expect((get(b, `/devices/${PHONE_FIELD}/config`)["config"] as { acl?: { rev: string } }).acl?.rev).toBe(field.share!.rev);

    // the previous tailnet block back, then revision 1 saved again as revision 4
    expect(post(b, "/policy/tailnet/rollback", {}).body).toEqual({ result: "written", message: null });
    expect(b.tailnet.policyFile).toMatch(/SegAP access policy rev 2 /);
    // once per write: a second rollback would swap it back
    expect((get(b, "/policy") as unknown as PolicyView).tailnet.canRollback).toBe(false);
    expect(post(b, "/policy/tailnet/rollback", {}).status).toBe(409);
    const back = post(b, "/policy/rollback", { rev: 1 }).body as PolicyView;
    expect([back.rev, back.policy.rules.length, back.comment]).toEqual([4, 3, "back to rev 1"]);
    expect(b.world.audit.slice(0, 6).map((e) => e.action)).toEqual(expect.arrayContaining(["policy.save", "policy.tailnet.write", "device.config.put", "policy.apply"]));
  });
});

describe("demo address plan", () => {
  type Answer = { result: RenumberResult; view: AddressPlanView };

  it("renumbers: the offline spare waits, a new pool moves everyone and applies the access policy again", () => {
    const b = new DemoBackend();
    const one = b.handle("POST", "/api/v1/addressing/renumber", { deviceId: PHONE_SPARE }).body as Answer;
    expect(one.result.devices).toEqual([{ deviceId: PHONE_SPARE, name: "Spare A52", result: "pending",
      moves: [{ groupId: "g1", name: "Spare", from: "192.168.50.0/24", to: "10.192.24.0/24" }], message: "offline: renumbered when it connects" }]);
    expect(one.result.policyReapplied).toBe(false);
    expect((b.handle("POST", "/api/v1/addressing/renumber", { deviceId: PHONE_FIELD }).body as Answer).result.devices[0]!.result).toBe("unchanged");
    expect(b.handle("PUT", "/api/v1/addressing", { enabled: true, pool: "10.192.0.0/24" }).status).toBe(400);

    const moved = b.handle("PUT", "/api/v1/addressing", { enabled: true, pool: "10.200.0.0/16" }).body as Answer;
    const field = moved.result.devices.find((d) => d.deviceId === PHONE_FIELD)!;
    expect(field).toMatchObject({ result: "renumbered", message: "the hotspot restarted with the new subnets" });
    expect(field.moves.map((m) => `${m.name} ${m.from} → ${m.to}`)).toEqual(["Crew 10.192.16.0/24 → 10.200.16.0/24", "Guests 10.192.17.0/24 → 10.200.17.0/24"]);
    expect(moved.result.policyReapplied).toBe(true);
    expect(moved.view.devices.find((d) => d.deviceId === PHONE_FIELD)!.block).toBe("10.200.16.0/21");
    // the configuration, its fixed IP and the connected devices moved with it
    const cfg = get(b, `/devices/${PHONE_FIELD}/config`)["config"] as { groups: { gateway: string }[]; staticLeases: { ip: string }[]; addressing: { block: string } };
    expect([cfg.groups[0]!.gateway, cfg.staticLeases[0]!.ip, cfg.addressing.block]).toEqual(["10.200.16.1", "10.200.16.60", "10.200.16.0/21"]);
    expect(b.world.phones.find((p) => p.id === PHONE_FIELD)!.clients.map((c) => c.ip)).toContain("10.200.16.104");
    // the access policy follows: the cameras' grant names their new subnet
    expect(b.tailnet.policyFile).toMatch(/"dst":\["10\.200\.9\.0\/24"\]/);
    expect(b.world.audit.slice(0, 12).map((e) => e.action)).toEqual(expect.arrayContaining(["addressing.update", "addressing.renumber", "policy.apply"]));

    // an admin's save keeps the block; turning the plan off moves nothing
    const cur = get(b, `/devices/${PHONE_CAR}/config`);
    const { addressing: _a, ...without } = cur["config"] as Record<string, unknown>;
    expect(b.handle("PUT", `/api/v1/devices/${PHONE_CAR}/config`, { config: without, baseRev: cur["rev"] }).status).toBe(200);
    expect((get(b, `/devices/${PHONE_CAR}/config`)["config"] as { addressing?: { block: string } }).addressing?.block).toBe("10.200.0.0/21");
    const offPlan = b.handle("PUT", "/api/v1/addressing", { enabled: false, pool: "10.200.0.0/16" }).body as Answer;
    expect([offPlan.result.devices, offPlan.view.settings.enabled, offPlan.view.issues]).toEqual([[], false, 0]);
  });
});

describe("demo SegAP machines", () => {
  it("tidies: renames, removes the stale node and the legacy one picked, writes the auto-approver; then nothing is left to do", () => {
    const b = new DemoBackend();
    const tidy = (body: unknown) => b.handle("POST", "/api/v1/tailscale/segap-machines/tidy", body).body as { result: TidyResult; view: MachinesView };
    const first = tidy({ removeLegacy: ["nFieldNet1CNTRL"] });
    expect(first.result).toEqual({
      renamed: [{ name: "depot-router", to: "segap-depot-router-0e5e" }], migrated: [], approved: [],
      removed: ["segap-depot-router-0e5e-staff", "segap-field-crew"], autoApprover: "written", errors: [],
    });
    expect(first.view.rows.every((r) => r.status === "ok")).toBe(true);
    expect(first.view.autoApprover).toBe("10.192.0.0/12");
    expect(b.tailnet.policyFile).toMatch(/\/\/ >>> SegAP address plan[^\n]*\n\s*"10\.192\.0\.0\/12": \["tag:segap-node"\]/);
    expect((get(b, "/tailscale/devices")["devices"] as { name: string }[]).map((d) => d.name)).toContain("segap-depot-router-0e5e");
    expect(b.world.audit[0]!.action).toBe("tailscale.segap.tidy");
    const again = tidy({});
    expect(again.result).toMatchObject({ renamed: [], removed: [], approved: [], autoApprover: "unchanged", errors: [] });

    // a new pool moves the Cameras subnet: its new route waits for approval, the auto-approver follows the pool
    b.handle("PUT", "/api/v1/addressing", { enabled: true, pool: "10.200.0.0/16" });
    const cams = (get(b, "/tailscale/segap-machines") as unknown as MachinesView).rows.find((r) => r.network === "Cameras")!;
    expect(cams.unapproved).toEqual(["10.200.9.0/24"]);
    const third = tidy({});
    expect(third.result.approved).toEqual([{ name: "segap-depot-router-0e5e-cameras", routes: ["10.200.9.0/24"] }]);
    expect(third.result.autoApprover).toBe("written");
    expect(third.view.autoApprover).toBe("10.200.0.0/16");
    expect(b.world.phones.find((p) => p.id === ROUTER_DEPOT)!.ts![0]!.subnet).toEqual({ cidr: "10.200.9.0/24", approved: true });
  });
});

describe("demo simulation", () => {
  it("moves the network a little at every tick, and the patrol along its loop", () => {
    const b = new DemoBackend();
    const sim = createSimulation(b);
    const before = (get(b, "/nodes")["nodes"] as NodeSummary[]).find((n) => n.id === UNIT_PATROL)!;
    const t = Date.now();
    const msgs = sim.tick(t + 240_000);
    expect(msgs.filter((m) => m.type === "node")).toHaveLength(12);
    expect(msgs.filter((m) => m.type === "device")).toHaveLength(6);
    expect(msgs.filter((m) => m.type === "telemetry")).toHaveLength(6);
    const after = (get(b, "/nodes")["nodes"] as NodeSummary[]).find((n) => n.id === UNIT_PATROL)!;
    expect(after.position).not.toEqual(before.position);
    for (let i = 0; i < 60; i++) sim.tick(t + 243_000 + i * 3000);
    for (const n of get(b, "/nodes")["nodes"] as NodeSummary[]) {
      if (!n.link?.upRssi) continue;
      expect(n.link.upRssi).toBeGreaterThan(-100);
      expect(n.link.upRssi).toBeLessThan(-40);
    }
    // the visitor's phone came and went: the Field S10's client count changed at some point
    const counts = new Set<number>();
    for (let i = 0; i < 45; i++) {
      sim.tick(t + 500_000 + i * 3000);
      counts.add((get(b, `/devices/${PHONE_FIELD}`)["device"] as DeviceSummary).clientCount);
    }
    expect(counts.size).toBe(2);
  });
});

describe("demo jobs and templates", () => {
  const post = (b: DemoBackend, url: string, body: unknown) => b.handle("POST", `/api/v1${url}`, body);

  it("lists four fictional jobs: a running template in waves, a failed rollout, a done network change and rotation", () => {
    const b = new DemoBackend();
    const jobs = get(b, "/jobs")["jobs"] as JobSummary[];
    expect(jobs.map((j) => [j.id, j.kind, j.state])).toEqual([
      ["4", "template", "running"], ["3", "firmware", "failed"], ["2", "network", "done"], ["1", "rotate", "done"],
    ]);
    expect((get(b, "/jobs?state=running")["jobs"] as JobSummary[]).map((j) => j.id)).toEqual(["4"]);
    expect((get(b, `/jobs?nodeId=${UNIT_BASE}`)["jobs"] as JobSummary[]).map((j) => j.id)).toEqual(["2"]);
    const fw = get(b, "/jobs/3")["job"] as JobDetail;
    expect(fw.units.map((u) => u.state)).toEqual(["reverted", "cancelled"]);
    expect(fw.counts).toMatchObject({ total: 2, failed: 1, cancelled: 1 });
    expect(fw.log.length).toBeGreaterThan(2);
    // the unit page knows the job it is in
    expect((get(b, `/nodes/${UNIT_PATROL}`)["node"] as NodeSummary).job).toEqual({ id: "4", kind: "template", state: "running" });
    expect((get(b, `/nodes/${UNIT_BASE}`)["node"] as NodeSummary).job).toBeNull();
  });

  it("the running template job moves with time: wave 1 confirms, wave 2's offline unit fails it", () => {
    const b = new DemoBackend();
    const now = Date.now();
    const j = b.jobs.jobs.find((x) => x.id === "4")!;
    expect(b.jobs.detail(j, now).units.map((u) => u.state)).toEqual(["verifying", "waiting"]);
    const later = b.jobs.detail(j, now + 5 * 60_000);
    expect(later.state).toBe("failed");
    expect(later.units.map((u) => u.state)).toEqual(["confirmed", "failed"]);
    expect(later.message).toMatch(/Pier is offline/);
  });

  it("plans honestly from the world: units before 1.9 or not paired can't be in a network job", () => {
    const b = new DemoBackend();
    const a = post(b, "/jobs/network/plan", { apId: UNIT_BASE, change: { channel: 28 } });
    expect(a.status).toBe(200);
    const plan = a.body as NetworkJobPlan;
    expect(plan.ok).toBe(false);
    expect(plan.ap.problems.join(" ")).toMatch(/1\.9/);
    expect(plan.stations.map((s) => s.name)).toEqual(["Old relay", "Patrol"]);
    expect(plan.ap.paths).toEqual(["halow.channel"]);
    expect(plan.stations[0]!.paths).toEqual([]);
    expect(plan.guard.map((g) => g.rule)).toEqual(["halow-radio"]);
    const start = post(b, "/jobs/network", { apId: UNIT_BASE, change: { channel: 28 }, acknowledge: ["halow-radio"] });
    expect(start.status).toBe(409);
    expect(errorOf(start).code).toBe("job_refused");
    expect(post(b, "/jobs/network/plan", { apId: UNIT_PATROL, change: { channel: 28 } }).status).toBe(400);
    const fw = post(b, "/jobs/firmware/plan", { nodeIds: [UNIT_PATROL, UNIT_PIER, UNIT_BASE], version: "1.9.1" }).body as FirmwarePlan;
    expect(fw.lanes.map((l) => l.name)).toEqual(["BASE", "Pier"]);
    expect(fw.lanes[0]!.units.map((u) => [u.name, u.role])).toEqual([["Patrol", "station"], ["BASE", "ap"]]);
    expect(fw.ok).toBe(false);
    expect(post(b, "/jobs/firmware", { nodeIds: [UNIT_PATROL], version: "1.9.1" }).status).toBe(403);
  });

  it("starts a template job on units that qualify, refuses the others, and cancels", () => {
    const b = new DemoBackend();
    const t = (get(b, "/templates")["templates"] as NodeTemplate[]).find((x) => x.name === "Updates by the server")!;
    const busy = post(b, "/jobs/template", { templateId: t.id, nodeIds: [UNIT_PATROL] });
    expect(busy.status).toBe(409);
    expect(errorOf(busy).code).toBe("job_refused");
    // once job #4 is over, Patrol can take a new one
    b.jobs.jobs = b.jobs.jobs.filter((j) => j.id !== "4");
    const a = post(b, "/jobs/template", { templateId: t.id, nodeIds: [UNIT_PATROL], waveSize: 1 });
    expect(a.status).toBe(200);
    const job = (a.body as { job: JobDetail }).job;
    expect(job).toMatchObject({ kind: "template", state: "running", waveSize: 1 });
    expect(job.units[0]!.paths).toEqual(["sys.auto_update"]);
    const c = post(b, `/jobs/${job.id}/cancel`, {});
    expect(c.status).toBe(200);
    expect((c.body as { job: JobDetail }).job.state).toBe("cancelled");
  });

  it("keeps templates: refuses keys a template may not set, masks secrets, keeps a masked one", () => {
    const b = new DemoBackend();
    const bad = post(b, "/templates", { name: "Radio", config: { halow: { channel: 12 } } });
    expect(bad.status).toBe(400);
    expect(humanize(errorOf(bad)).problems.join(" ")).toMatch(/network job/);
    const uplink = (get(b, "/templates")["templates"] as NodeTemplate[]).find((x) => x.name === "Depot Wi-Fi uplink")!;
    expect((uplink.config["wifi"] as Json)["sta_pass"]).toBe(SECRET_MASK);
    const put = b.handle("PUT", `/api/v1/templates/${uplink.id}`, { name: uplink.name, config: uplink.config });
    expect(put.status).toBe(200);
    expect(b.jobs.templates.find((x) => x.id === uplink.id)!.config).toEqual({ wifi: { sta_ssid: "DEPOT-UPLINK", sta_pass: "depot-uplink-demo" } });
    const made = post(b, "/templates", { name: "Display", config: { sys: { ntp: "time.example.org" } } });
    expect(made.status).toBe(200);
    expect(b.handle("DELETE", `/api/v1/templates/${(made.body as { template: NodeTemplate }).template.id}`).status).toBe(200);
  });
});

describe("demo firmware images", () => {
  it("lists fictional images; notes and delete work; uploads, imports, downloads and installs are refused; a rollout plan says why", () => {
    const b = new DemoBackend();
    const list = get(b, "/firmware-images")["images"] as FirmwareImage[];
    expect(list.map((i) => [i.version, i.board, i.source])).toEqual([["1.10.1", "rc32", "github"], ["1.10.1", "xiao", "github"], ["1.10.1-bench", "rc32", "upload"]]);
    expect(list.every((i) => /^[0-9a-f]{64}$/.test(i.sha256))).toBe(true);
    const bench = list[2]!;
    expect(b.handle("PATCH", `/api/v1/firmware-images/${bench.id}`, { notes: "for the rig" }).status).toBe(200);
    expect((get(b, `/firmware-images/${bench.id}`)["image"] as FirmwareImage).notes).toBe("for the rig");
    for (const [m, url] of [["POST", "/firmware-images"], ["POST", "/firmware-images/import"], ["GET", `/firmware-images/${bench.id}/download`],
      ["POST", `/nodes/${UNIT_BASE}/install-image`]] as const) {
      const a = b.handle(m, `/api/v1${url}`, {});
      expect(a.status, url).toBe(403);
      expect(humanize(errorOf(a)).message).toMatch(/demo/);
    }
    const plan = b.handle("POST", "/api/v1/jobs/firmware/plan", { nodeIds: [UNIT_BASE], imageId: list[0]!.id }).body as FirmwarePlan;
    expect(plan.version).toBe("1.10.1");
    expect(plan.image?.id).toBe(list[0]!.id);
    expect(plan.ok).toBe(false);
    expect(plan.lanes[0]!.units[0]!.problems).toContain("its firmware takes no signed firmware upload (HaLowRouter 1.10 adds it)");
    expect(b.handle("DELETE", `/api/v1/firmware-images/${bench.id}`).status).toBe(200);
    expect((get(b, "/firmware-images")["images"] as FirmwareImage[]).length).toBe(2);
  });
});
