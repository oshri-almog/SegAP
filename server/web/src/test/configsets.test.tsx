// @vitest-environment jsdom
/*
 * Global config in the UI (CONFIG-SETS.md): the sidebar item and the sets list; a set's draft edited, reviewed (the
 * check's per-device effects) and saved with its base revision (409: the reload banner); the client-side checks before
 * anything is sent; a device's Config set card and its set's items locked in the editors; a unit's card with its mesh;
 * a mesh's plan, Apply with the plan's guard rules and timers ("nothing to change" when the server starts no job) and
 * the live view's Use gateway; a mesh job's and a config set job's pages; a bulk action's confirm and results; the
 * roles (viewers read, operators sync).
 */
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { beforeAll, describe, expect, it, vi } from "vitest";
import type {
  BulkResult, ConfigSetCheckResult, ConfigSetSummary, ConfigSetSyncResult, ConfigSetView, DeviceSetState, JobDetail, MeshLive, MeshSummary, MeshView, NodeSetState,
} from "@segap/shared";
import { GUARD_REASONS, SECRET_MASK } from "@segap/shared";
import { admin, phoneConfig } from "./fixtures";
import { apiError, installHarness, ok, pathOf, renderAt } from "./harness";

const h = installHarness();

beforeAll(async () => {
  await Promise.all([
    import("../App"),
    import("../pages/config/ConfigSetsPage"),
    import("../pages/config/ConfigSetPage"),
    import("../pages/config/MeshPage"),
    import("../pages/config/HalowPage"),
    import("../pages/config/BulkPage"),
    import("../pages/jobs/JobPage"),
  ]);
}, 120_000);

const SET = "5c000000-0000-4000-8000-0000000000a1";
const DEF = "5c000000-0000-4000-8000-0000000000a0";
const MESH = "3e000000-0000-4000-8000-0000000000a1";
const iso = (ago: number) => new Date(Date.now() - ago).toISOString();
const writes = (method: string, path: string) => h.requests.filter((r) => r.method === method && pathOf(r.url) === path);
const button = (name: string | RegExp) => screen.getByRole("button", { name }) as HTMLButtonElement;
const asRole = (role: "viewer" | "operator") => {
  const prev = h.read;
  h.read = (url) => (pathOf(url) === "/api/v1/auth/me" ? ok({ user: { ...admin, id: `u-${role}`, username: role, role } }) : prev(url));
};

const counts = { profiles: 1, networks: 1, blocked: 1, fixed: 0, schedules: 1, defaults: 1, halowPaths: 1 };
const summary = (o: Partial<ConfigSetSummary>): ConfigSetSummary => ({
  id: SET, name: "Park crew", description: "The park's phones", isDefault: false, rev: 2, updatedAt: iso(3_600_000), updatedBy: { id: "u1", username: "admin" },
  devices: 2, units: 1, sites: 1, status: { inSync: 1, pending: 1, syncing: 0, drift: 0, failed: 1 }, counts, ...o,
});
const view: ConfigSetView = {
  ...summary({}),
  doc: {
    profiles: [{ id: "fa00000001", name: "Park", ssid: "PARK-{device}", channel: 6, hidden: false, maxClients: 10, strictIsolation: true, band5: false, channel5: 0, txPower: 0, bandwidth40: false }],
    activeProfile: null,
    networks: [{ id: "fa00000002", name: "Staff", password: SECRET_MASK, internet: true, devicesSeeEachOther: true, dns1: "1.1.1.1", dns2: "", leaseHours: 12, tailscale: false,
      canReach: [], exitNodeIp: "", exitNodeName: "", shareSubnet: false, enabled: true, platforms: ["android", "openwrt"] }],
    clients: { blocked: [{ mac: "0E:5E:A1:00:7C:31", label: "Lost tablet" }], fixed: [] },
    defaults: { strictIsolation: true },
    schedules: [{ id: "fa00000003", name: "Hotspot by day", enabled: true, target: { kind: "hotspot" }, days: [1, 2, 3, 4, 5], start: "08:00", end: "20:00", timezone: "UTC" }],
    halow: { config: { sys: { ntp: "pool.ntp.org" } } },
  },
  members: {
    devices: [
      { deviceId: "d1", name: "Field S10", platform: "android", online: true, via: "site", siteName: "North field", status: "in-sync", message: null, problems: [], appliedRev: 2, syncedAt: iso(60_000) },
      { deviceId: "r1", name: "Depot router", platform: "openwrt", online: true, via: "device", siteName: null, status: "failed", message: "the set doesn't fit this device",
        problems: ["profile Park: the Wi-Fi name is longer than 32 bytes"], appliedRev: 1, syncedAt: iso(60_000) },
    ],
    units: [{ nodeId: "n1", name: "BASE", board: "rc32", online: true, via: "site", siteName: "North field", status: "pending", message: "a job is changing it", jobId: "7", appliedRev: 1, syncedAt: null }],
    sites: [{ id: "s1", name: "North field" }],
  },
};
const sets = [summary({ id: DEF, name: "Fleet baseline", isDefault: true, rev: 1, devices: 1, units: 2, sites: 0, counts: { ...counts, profiles: 0, networks: 0 } }), summary({})];
const check: ConfigSetCheckResult = {
  problems: [], warnings: ["a hotspot schedule starts and stops hotspots only when its window opens and closes"],
  devices: [
    { deviceId: "d1", name: "Field S10", change: "change", summary: ["adds network Guests (10.192.18.0/24)"], problems: [] },
    { deviceId: "r1", name: "Depot router", change: "problem", summary: [], problems: ["8 networks: at most 8"] },
  ],
  units: [{ nodeId: "n1", name: "BASE", change: "none", paths: [], problems: [] }],
};
const sync: ConfigSetSyncResult = {
  devices: [{ deviceId: "d1", name: "Field S10", result: "pushed", message: "adds network Guests" }, { deviceId: "r1", name: "Depot router", result: "failed", message: "8 networks" }],
  units: [{ nodeId: "n1", name: "BASE", result: "unchanged", message: null }], jobId: null,
};
const deviceState: DeviceSetState = {
  deviceId: "d1", mode: "inherit", set: { id: SET, name: "Park crew", rev: 2 }, via: "site", status: "in-sync", message: null, problems: [],
  managed: { profiles: [], networks: ["fa00000002"], blocked: ["0E:5E:A1:00:7C:31"], fixed: [] }, appliedRev: 2, syncedAt: iso(60_000),
};
const nodeState: NodeSetState = {
  nodeId: "n1", mode: "inherit", set: { id: SET, name: "Park crew", rev: 2 }, via: "site", status: "in-sync", message: null, paths: ["sys.ntp"], jobId: null, appliedRev: 2,
  syncedAt: iso(60_000), mesh: { id: MESH, name: "River mesh", role: "gateway" },
};
const meshSummary: MeshSummary = {
  id: MESH, name: "River mesh", description: "", rev: 3, appliedRev: 2, status: "changed", jobId: null, members: 3, gateways: 1, points: 2, online: 3, subnet: "192.168.160.0/24",
  region: "US", channel: 38, updatedAt: iso(3_600_000),
};
const meshView: MeshView = {
  ...meshSummary,
  doc: { region: "US", channel: 38, bw: 2, ssid: "RIVER-MESH", pass: SECRET_MASK, open: false, subnet: "192.168.160.0/24", restrictPeers: false,
    members: [{ nodeId: "n1", role: "gateway", gw: 1, prio: 3 }, { nodeId: "n2", role: "point", select: "auto" }, { nodeId: "n4", role: "point", select: "1" }] },
  plan: {
    ok: true, problems: [], warnings: [],
    units: [
      { nodeId: "n1", name: "BASE", role: "gateway", gw: 1, ip: "192.168.160.1", pool: ["192.168.160.100", "192.168.160.124"], target: {}, changes: ["halow.channel"], problems: [], warnings: [] },
      { nodeId: "n2", name: "Old relay", role: "point", gw: null, ip: null, pool: null, target: {}, changes: [], problems: [], warnings: [] },
      { nodeId: "n4", name: "Patrol", role: "point", gw: null, ip: null, pool: null, target: {}, changes: ["halow.channel", "halow.mesh_select"], problems: [], warnings: [] },
    ],
    // the plan's optional parts: the guard rules Apply acknowledges, the default timers
    ...({ guard: [{ rule: "halow-radio", paths: ["halow.channel"], reason: GUARD_REASONS["halow-radio"] }], timers: { confirmS: 240, pointConfirmS: 420 } } as object),
  },
};
const live: MeshLive = {
  readAt: iso(1000),
  units: [
    { nodeId: "n1", name: "BASE", online: true, role: "gateway", reportedMode: "mesh_gw", selectedGw: null, manual: false, heard: [], conflicts: [], rssi: null, statusAt: iso(5000) },
    { nodeId: "n4", name: "Patrol", online: true, role: "point", reportedMode: "mesh_point", selectedGw: 1, manual: false,
      heard: [{ gw: 1, ip: "192.168.160.1", internet: true, prio: 3 }, { gw: 2, ip: "192.168.160.2", internet: false, prio: 5 }], conflicts: [], rssi: -71, statusAt: iso(5000) },
  ],
};
const counts0 = { total: 2, ok: 0, failed: 0, active: 2, waiting: 0, cancelled: 0 };
const jobUnit = (nodeId: string, name: string, role: "ap" | "station" | "unit", data?: unknown) => ({
  nodeId, name, role, lane: null, wave: role === "ap" ? 1 : 0, seq: 0, state: "applying", paths: ["halow.channel"], confirmS: 240, unitRev: null, pendingId: null, deadline: null,
  message: null, fwBefore: null, fwAfter: null, relay: null, verifiedAt: null, startedAt: iso(5000), finishedAt: null, ...(data ? { data } : {}),
});
const jobBase = {
  state: "running", phase: "applying", message: null, settled: false, createdAt: iso(10_000), startedAt: iso(9000), finishedAt: null, counts: counts0, apId: null, templateId: null,
  version: null, imageId: null, waveSize: null, linkUpdate: null, pass: null, log: [],
};
const meshJob = {
  ...jobBase, id: "9", kind: "mesh", title: "Mesh River mesh: revision 3 on 3 units", user: { id: "u1", username: "admin" },
  params: { meshId: MESH, meshRev: 3, confirmS: 240, pointConfirmS: 420 },
  units: [jobUnit("n1", "BASE", "ap", { meshRole: "gateway" }), jobUnit("n4", "Patrol", "station", { meshRole: "point" })],
} as unknown as JobDetail;
const setJob = {
  ...jobBase, id: "11", kind: "template", title: "Config set Park crew rev 3 on 2 units", user: null, waveSize: 2, phase: "waves",
  params: { setId: SET, setRev: 3, setName: "Park crew", system: true, manual: false, confirmS: 180 },
  units: [jobUnit("n1", "BASE", "unit"), jobUnit("n4", "Patrol", "unit")],
} as unknown as JobDetail;

/** The config routes answered; everything else from the fixtures. */
function serve(extra: (p: string) => ReturnType<typeof ok> | null = () => null) {
  h.read = (url) => {
    const p = pathOf(url);
    const e = extra(p);
    if (e) return e;
    if (p === "/api/v1/config-sets") return ok({ sets });
    if (p === `/api/v1/config-sets/${SET}`) return ok({ set: view });
    if (p === `/api/v1/config-sets/${SET}/schedules`) return ok({ schedules: [{ scheduleId: "fa00000003", name: "Hotspot by day", enabled: true, open: true, lastEdgeAt: iso(3_600_000), nextEdgeAt: new Date(Date.now() + 3 * 3_600_000 + 60_000).toISOString(), reached: 2, waiting: 1 }] });
    if (p === `/api/v1/config-sets/${SET}/revisions`) return ok({ revisions: [{ rev: 1, name: "Park crew", createdAt: iso(86_400_000), user: null, comment: null }, { rev: 2, name: "Park crew", createdAt: iso(3_600_000), user: { id: "u1", username: "admin" }, comment: "Staff" }] });
    if (p === "/api/v1/devices/d1/config-set") return ok({ state: deviceState });
    if (p === "/api/v1/nodes/n1/config-set") return ok({ state: nodeState });
    if (p === "/api/v1/meshes") return ok({ meshes: [meshSummary] });
    if (p === `/api/v1/meshes/${MESH}`) return ok({ mesh: meshView });
    if (p === `/api/v1/meshes/${MESH}/live`) return ok(live);
    if (p === "/api/v1/halow-networks") return ok({ networks: [{ kind: "mesh", id: MESH, name: "River mesh", ssid: "RIVER-MESH", region: "US", channel: 38, bw: 2, units: [{ nodeId: "n1", name: "BASE", role: "gateway", online: true }] }] });
    if (p === "/api/v1/jobs/9") return ok({ job: meshJob });
    if (p === "/api/v1/jobs/11") return ok({ job: setJob });
    return null;
  };
}

describe("global config", { timeout: 60_000 }, () => {
  it("lists the sets from the sidebar: the default, who follows each, how they are doing, what each sets", async () => {
    serve();
    await renderAt("/config");
    expect(await screen.findByText("Park crew")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Global config" }).getAttribute("href")).toBe("/config");
    const row = (name: string) => screen.getByText(name).closest("tr")!;
    expect(within(row("Fleet baseline")).getByText("default")).toBeTruthy();
    expect(within(row("Park crew")).getByText("2 devices · 1 unit · 1 site")).toBeTruthy();
    expect(within(row("Park crew")).getByText("1 failed")).toBeTruthy();
    expect(within(row("Park crew")).getByText("1 profile")).toBeTruthy();
    expect(button("New set")).toBeTruthy();
    expect(screen.getByRole("tab", { name: /HaLow networks and meshes/ })).toBeTruthy();
    expect(h.errors).toEqual([]);
  });

  it("makes a new set", async () => {
    serve();
    h.write = (m, url) => (m === "POST" && pathOf(url) === "/api/v1/config-sets" ? ok({ set: { ...view, id: SET } }) : ok({}));
    await renderAt("/config");
    await screen.findByText("Park crew");
    fireEvent.click(button("New set"));
    const dialog = await screen.findByRole("dialog", { name: "New config set" });
    fireEvent.change(within(dialog).getByLabelText(/^Name/), { target: { value: "Event weekend" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Make set" }));
    await waitFor(() => expect(writes("POST", "/api/v1/config-sets")).toHaveLength(1));
    expect(writes("POST", "/api/v1/config-sets")[0]!.body).toEqual({ name: "Event weekend" });
  });

  it("edits a set's draft, reviews what saving does on each device, and saves with its base revision", async () => {
    serve();
    h.write = (m, url) => {
      const p = pathOf(url);
      if (p === `/api/v1/config-sets/${SET}/check`) return ok(check);
      if (m === "PUT" && p === `/api/v1/config-sets/${SET}`) return ok({ set: { ...view, rev: 3 }, sync });
      return ok({});
    };
    await renderAt(`/config/sets/${SET}/networks`);
    expect(await screen.findByText("Staff")).toBeTruthy();
    fireEvent.click(button("Add network"));
    const drawer = await screen.findByRole("dialog", { name: "New network" });
    fireEvent.change(within(drawer).getByLabelText("Name"), { target: { value: "Guests" } });
    fireEvent.click(within(drawer).getByRole("button", { name: "Add network" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "New network" })).toBeNull());
    expect(screen.getByText("Guests")).toBeTruthy();
    expect(screen.getByText("password new random one at save")).toBeTruthy();
    expect(screen.getByText("Unsaved changes")).toBeTruthy();

    fireEvent.click(button("Review changes"));
    const review = await screen.findByRole("dialog", { name: "Review changes" });
    expect(await within(review).findByText("adds network Guests (10.192.18.0/24)")).toBeTruthy();
    expect(within(review).getByText("8 networks: at most 8")).toBeTruthy();
    expect(within(review).getByText(/a hotspot schedule starts and stops/)).toBeTruthy();
    const checked = writes("POST", `/api/v1/config-sets/${SET}/check`)[0]!.body as { doc: ConfigSetView["doc"] };
    expect(checked.doc.networks.map((n) => [n.name, n.password])).toEqual([["Staff", SECRET_MASK], ["Guests", { generate: true }]]);
    fireEvent.change(within(review).getByLabelText("Comment (optional)"), { target: { value: "Guests too" } });
    fireEvent.click(within(review).getByRole("button", { name: "Save and apply" }));
    await waitFor(() => expect(writes("PUT", `/api/v1/config-sets/${SET}`)).toHaveLength(1));
    const body = writes("PUT", `/api/v1/config-sets/${SET}`)[0]!.body as { baseRev: number; comment: string; name: string; doc: ConfigSetView["doc"] };
    expect(body.baseRev).toBe(2);
    expect(body.comment).toBe("Guests too");
    expect(body.doc.networks[1]!.id).toMatch(/^f[0-9a-z]{9}$/);
    expect(await screen.findByText("Saved as revision 3")).toBeTruthy();
    expect(screen.getByText("sent")).toBeTruthy();
    expect(screen.getAllByText("failed").length).toBeGreaterThan(0);
  });

  it("checks the draft before sending anything, and shows the reload banner when someone saved first", async () => {
    serve();
    await renderAt(`/config/sets/${SET}/networks`);
    await screen.findByText("Staff");
    fireEvent.click(button("Add network"));
    const drawer = await screen.findByRole("dialog", { name: "New network" });
    fireEvent.change(within(drawer).getByLabelText("Name"), { target: { value: "Staff" } });
    expect(within(drawer).getByText("There is already a network with that name")).toBeTruthy();
    expect((within(drawer).getByRole("button", { name: "Add network" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(within(drawer).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "New network" })).toBeNull());
    // switch the network off: a valid change; the save is refused with 409
    fireEvent.click(screen.getByRole("switch", { name: "Switch Staff" }));
    h.write = (_m, url) => (pathOf(url).endsWith("/check") ? ok({ ...check, devices: [], units: [] }) : apiError(409, "conflict", "someone saved this set since you loaded it", { rev: 3 }));
    fireEvent.click(button("Review changes"));
    const review = await screen.findByRole("dialog", { name: "Review changes" });
    await within(review).findByText(/0 devices and units change/);
    fireEvent.click(within(review).getByRole("button", { name: "Save and apply" }));
    expect(await screen.findByText("Someone saved this set first, reload")).toBeTruthy();
    expect(screen.getByText(/The set changed \(revision 3\) since you opened it/)).toBeTruthy();
    expect(button("Reload (discard my edits)")).toBeTruthy();
  });

  it("refuses a fill-in that makes the Wi-Fi name too long, with a preview per member", async () => {
    serve();
    await renderAt(`/config/sets/${SET}`);
    fireEvent.click(await screen.findByRole("button", { name: "Edit Park" }));
    const drawer = await screen.findByRole("dialog", { name: "Edit Park" });
    expect(within(drawer).getByText("PARK-Field S10")).toBeTruthy();
    expect(within(drawer).getByText("PARK-Depot router")).toBeTruthy();
    fireEvent.change(within(drawer).getByLabelText(/Wi-Fi name \(SSID\)/), { target: { value: "{site}-{device}-GUESTS-WIFI" } });
    expect(within(drawer).getByText("North field-Field S10-GUESTS-WIFI")).toBeTruthy();
    expect(within(drawer).getByText("The Wi-Fi name is longer than 32 bytes on some devices once filled in")).toBeTruthy();
    expect((within(drawer).getByRole("button", { name: "Apply" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("shows the members with their state, and syncs them (operators too)", async () => {
    serve();
    asRole("operator");
    h.write = (_m, url) => (pathOf(url) === `/api/v1/config-sets/${SET}/sync` ? ok(sync) : ok({}));
    await renderAt(`/config/sets/${SET}/members`);
    expect(await screen.findByText("the set doesn't fit this device")).toBeTruthy();
    expect(screen.getByText("profile Park: the Wi-Fi name is longer than 32 bytes")).toBeTruthy();
    expect(screen.getByText("job #7")).toBeTruthy();
    expect(screen.getByText("You can look at this set and who follows it; admins change it.")).toBeTruthy();
    fireEvent.click(screen.getByRole("checkbox", { name: "Choose Depot router" }));
    fireEvent.click(button("Sync selected (1)"));
    await waitFor(() => expect(writes("POST", `/api/v1/config-sets/${SET}/sync`)).toHaveLength(1));
    expect(writes("POST", `/api/v1/config-sets/${SET}/sync`)[0]!.body).toEqual({ deviceIds: ["r1"], nodeIds: [] });
    expect(await screen.findByText("Sync now", { selector: "p" })).toBeTruthy();
  });

  it("shows each schedule's state, and the set's HaLow settings with the ones a set can't give", async () => {
    serve();
    await renderAt(`/config/sets/${SET}/schedules`);
    expect(await screen.findByText("Open now · closes in 3 h")).toBeTruthy();
    expect(screen.getByText("last change reached 2, 1 waiting (offline)")).toBeTruthy();
    expect(screen.getByText("Mon–Fri 08:00–20:00")).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: /HaLow units/ }));
    expect(await screen.findByText("NTP server")).toBeTruthy();
    fireEvent.click(button(/Show the settings a set can't give/));
    expect(await screen.findByText("halow.mesh_prio")).toBeTruthy();
  });

  it("a viewer reads a set without editing", async () => {
    serve();
    asRole("viewer");
    await renderAt(`/config/sets/${SET}/networks`);
    expect(await screen.findByText("Staff")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Add network" })).toBeNull();
    expect((screen.getByRole("switch", { name: "Switch Staff" }) as HTMLInputElement).disabled).toBe(true);
  });
});

describe("device and unit pages", { timeout: 60_000 }, () => {
  it("a device's Config set card, and its set's items locked in the editors", async () => {
    const config = {
      ...phoneConfig,
      groups: [...phoneConfig.groups, { ...phoneConfig.groups[1]!, id: "fa00000002", name: "Staff", gateway: "192.168.30.1", dhcpStart: "192.168.30.100", dhcpEnd: "192.168.30.200" }],
      blockedMacs: [...phoneConfig.blockedMacs, "0e:5e:a1:00:7c:31"],
    };
    serve((p) => (p === "/api/v1/devices/d1/config" ? ok({ rev: "c0c0", config, source: "device", createdAt: iso(60_000), user: null, comment: null }) : null));
    await renderAt("/devices/d1");
    expect(await screen.findByText("Config set")).toBeTruthy();
    expect(await screen.findByRole("link", { name: "Park crew" })).toBeTruthy();
    expect(screen.getByText(/its site's set, revision 2/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Sync now" })).toBeTruthy();
    cleanup();
    await renderAt("/devices/d1/config");
    fireEvent.click(await screen.findByRole("tab", { name: /^Networks/ }));
    const staff = (await screen.findByText("Staff")).closest("tr")!;
    expect(within(staff).getByText("From set Park crew")).toBeTruthy();
    expect(within(staff).queryByRole("button", { name: "Delete" })).toBeNull();
    expect((within(staff).getByRole("switch") as HTMLInputElement).disabled).toBe(true);
    const home = screen.getByText("Home").closest("tr")!;
    expect(within(home).getByRole("button", { name: "Delete" })).toBeTruthy();
    expect(screen.getByText(/2 items here come from the config set/)).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: /^Blocked/ }));
    const lost = (await screen.findByText("0e:5e:a1:00:7c:31")).closest("tr")!;
    expect(within(lost).getByText("From set Park crew")).toBeTruthy();
    expect(within(lost).queryByRole("button", { name: "Unblock" })).toBeNull();
  });

  it("a server without global configuration shows no card", async () => {
    await renderAt("/devices/d1");
    expect(await screen.findByText("Access policy")).toBeTruthy();
    expect(screen.queryByText("Config set")).toBeNull();
  });

  it("a unit's Config set card names the settings it manages and its mesh", async () => {
    serve();
    await renderAt("/nodes/n1");
    expect(await screen.findByText("Config set")).toBeTruthy();
    expect(await screen.findByText("sys.ntp")).toBeTruthy();
    expect(screen.getByRole("link", { name: "River mesh" }).getAttribute("href")).toBe(`/config/meshes/${MESH}`);
  });
});

describe("meshes, their jobs, and bulk actions", { timeout: 60_000 }, () => {
  it("lists the HaLow networks and meshes", async () => {
    serve();
    await renderAt("/config/halow");
    expect(await screen.findByRole("link", { name: "River mesh" })).toBeTruthy();
    expect(screen.getByText("changed, not applied")).toBeTruthy();
    expect(screen.getByText(/1 gateway · 2 points/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "New mesh" })).toBeTruthy();
  });

  it("shows a mesh's plan and applies it with the plan's guard rules and timers, then links the job", async () => {
    serve();
    h.write = (_m, url) => (pathOf(url) === `/api/v1/meshes/${MESH}/apply` ? ok({ jobId: "9" }) : ok({}));
    await renderAt(`/config/meshes/${MESH}/plan`);
    expect(await screen.findByText("The plan works")).toBeTruthy();
    expect(screen.getByText("gateway 1")).toBeTruthy();
    expect(screen.getByText("192.168.160.100 – 192.168.160.124")).toBeTruthy();
    fireEvent.click(screen.getAllByRole("button", { name: "Apply…" })[0]!);
    const dialog = await screen.findByRole("dialog", { name: "Apply revision 3 of the mesh" });
    expect((within(dialog).getByLabelText(/Gateways' revert timer/) as HTMLInputElement).value).toBe("240");
    expect((within(dialog).getByLabelText(/Points' revert timer/) as HTMLInputElement).value).toBe("420");
    const start = within(dialog).getByRole("button", { name: "Start the job" }) as HTMLButtonElement;
    expect(start.disabled).toBe(true);
    const boxes = within(dialog).getAllByRole("checkbox");
    expect(boxes).toHaveLength(1);
    fireEvent.click(boxes[0]!);
    expect(start.disabled).toBe(false);
    fireEvent.click(start);
    await waitFor(() => expect(writes("POST", `/api/v1/meshes/${MESH}/apply`)).toHaveLength(1));
    expect(writes("POST", `/api/v1/meshes/${MESH}/apply`)[0]!.body).toEqual({ confirmS: 240, pointConfirmS: 420, acknowledge: ["halow-radio"] });
    expect(await within(dialog).findByRole("link", { name: "job #9" })).toBeTruthy();
  });

  it("says there is nothing to change when the server starts no job", async () => {
    serve();
    h.write = (_m, url) => (pathOf(url) === `/api/v1/meshes/${MESH}/apply` ? ok({ jobId: null }) : ok({}));
    await renderAt(`/config/meshes/${MESH}/plan`);
    await screen.findByText("The plan works");
    fireEvent.click(screen.getAllByRole("button", { name: "Apply…" })[0]!);
    const dialog = await screen.findByRole("dialog", { name: "Apply revision 3 of the mesh" });
    fireEvent.click(within(dialog).getAllByRole("checkbox")[0]!);
    fireEvent.click(within(dialog).getByRole("button", { name: "Start the job" }));
    expect(await within(dialog).findByText("Nothing to change: the mesh is applied")).toBeTruthy();
    expect(within(dialog).queryByRole("link", { name: /job #/ })).toBeNull();
  });

  it("moves a point to another gateway from the live view", async () => {
    serve();
    asRole("operator");
    await renderAt(`/config/meshes/${MESH}/live`);
    const row = (await screen.findByRole("link", { name: "Patrol" })).closest("tr")!;
    expect(within(row).getByText("1 · p3")).toBeTruthy();
    expect(within(row).getByText("2 · p5 · no internet")).toBeTruthy();
    fireEvent.click(within(row).getByRole("button", { name: "Use gateway 2" }));
    await waitFor(() => expect(writes("POST", `/api/v1/meshes/${MESH}/units/n4/use`)).toHaveLength(1));
    expect(writes("POST", `/api/v1/meshes/${MESH}/units/n4/use`)[0]!.body).toEqual({ gw: "2" });
    expect(screen.queryByRole("button", { name: "Apply…" })).toBeNull();
  });

  it("a mesh job's units read Gateway and Point; a config set's job names its set and that the system started it", async () => {
    serve();
    await renderAt("/jobs/9");
    const base = (await screen.findByRole("link", { name: "BASE" })).closest("tr")!;
    expect(within(base).getByText("Gateway")).toBeTruthy();
    expect(within(screen.getByRole("link", { name: "Patrol" }).closest("tr")!).getByText("Point")).toBeTruthy();
    expect(screen.getByText("Points' revert timer (s)")).toBeTruthy();
    cleanup();
    await renderAt("/jobs/11");
    expect(await screen.findByText(/Config set Park crew rev 3 · started by the system/)).toBeTruthy();
    expect(screen.getAllByText("Config set Park crew rev 3").length).toBeGreaterThan(0);
    expect(screen.getByText("by the system")).toBeTruthy();
  });

  it("runs a bulk action on a set after naming how many it reaches, then lists each result", async () => {
    serve();
    const result: BulkResult = {
      action: "hotspot.start",
      results: [
        { kind: "device", id: "d1", name: "Field S10", result: "done", message: "running" },
        { kind: "device", id: "r1", name: "Depot router", result: "offline", message: "not connected now" },
        { kind: "unit", id: "n1", name: "BASE", result: "skipped", message: "not a SegAP device" },
      ],
    };
    h.write = (_m, url) => (pathOf(url) === "/api/v1/bulk" ? ok(result) : ok({}));
    await renderAt("/config/bulk");
    const setPicker = (await screen.findAllByLabelText("Config set")).find((el) => el instanceof HTMLInputElement && el.type !== "hidden") as HTMLInputElement;
    fireEvent.click(setPicker);
    await vi.waitFor(() => expect(screen.getAllByRole("option", { hidden: true }).some((o) => o.textContent === "Park crew")).toBe(true));
    fireEvent.click(screen.getAllByRole("option", { hidden: true }).find((o) => o.textContent === "Park crew")!);
    await screen.findByText("Reaches 2 devices and 1 unit.");
    const actionPicker = screen.getAllByLabelText("Action").find((el) => el instanceof HTMLInputElement && el.type !== "hidden") as HTMLInputElement;
    fireEvent.click(actionPicker);
    await vi.waitFor(() => expect(screen.getAllByRole("option", { hidden: true }).some((o) => o.textContent === "Start the hotspot")).toBe(true));
    fireEvent.click(screen.getAllByRole("option", { hidden: true }).find((o) => o.textContent === "Start the hotspot")!);
    fireEvent.click(button("Run…"));
    const confirm = await screen.findByRole("dialog", { name: "Start the hotspot on 2 devices?" });
    fireEvent.click(within(confirm).getByRole("button", { name: "Start the hotspot" }));
    await waitFor(() => expect(writes("POST", "/api/v1/bulk")).toHaveLength(1));
    expect(writes("POST", "/api/v1/bulk")[0]!.body).toEqual({ scope: { setId: SET }, action: "hotspot.start" });
    expect(await screen.findByText("Start the hotspot: results")).toBeTruthy();
    expect(screen.getByText("not connected now")).toBeTruthy();
    expect(screen.getByText("1 offline")).toBeTruthy();
  });
});
