/*
 * Routing through a unit's tunnel (S18; the HaLowRouter tunnel draft, PROTOCOL.md "Tunnels") end to end: an AP on the
 * phone's USB that opens tunnels (caps.mgmt.tunnel), a phone that relays through them (node.tunnel) and that routes
 * node.http by address only inside the subnets of its USB link. When the phone stops routing the HaLow LAN, the
 * stations are reached through the AP's tunnel: one lease per (phone, AP), reused, renewed once after a token
 * refusal; the UI is told "through <AP>"; changes with commit-confirm and a network job work through it; a direct call
 * the phone refuses falls back to the tunnel.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NodeSummary } from "@segap/shared";
import { getNodeRow } from "../src/services/nodes.js";
import { tunnelFor } from "../src/services/routing.js";
import { sleep, waitFor } from "./harness.js";
import { startNetwork, USB, type Network } from "./network.js";

let net: Network;

beforeAll(async () => {
  net = await startNetwork("tunnel", { managedStations: 1, tunnel: true, enforceRoutes: true });
});

afterAll(async () => {
  await net?.close();
});

/** The phone's USB link with [subnets] behind the RC32, told to the server as a change made in the app. */
async function setRemoteSubnets(subnets: string[], tellServer = true) {
  const { sim, t, deviceId } = net;
  const links = sim.config["usbLinks"] as { remoteSubnets: string[] }[];
  links[0]!.remoteSubnets = subnets;
  if (!tellServer) return;
  sim.event("config.changed", { rev: sim.configRev, config: sim.config });
  await waitFor(async () => {
    const r = await t.ctx.db.query("SELECT config FROM device_configs WHERE device_id = $1 ORDER BY id DESC LIMIT 1", [deviceId]);
    return JSON.stringify(r.rows[0]?.config?.usbLinks?.[0]?.remoteSubnets) === JSON.stringify(subnets) ? true : null;
  }, "the phone's configuration stored");
}

describe("through the AP's tunnel", () => {
  it("the stations are reached directly while the phone routes their subnet", async () => {
    const { t, ids, sim } = net;
    const ap = await net.node(ids[USB]!);
    expect(ap.mgmt.caps?.tunnel).toBe(true);
    const r = await t.api("GET", `/api/v1/nodes/${ids["remote"]}/config`, undefined, "op");
    expect(r.json.fetchError).toBeUndefined();
    expect(sim.tunnelCalls).toHaveLength(0);
    expect((await net.node(ids["remote"]!)).relay).toBeNull();
  });

  it("once the phone no longer routes the HaLow LAN, the server goes through the tunnel: one lease, reused, the UI says through the AP", async () => {
    const { t, ids, sim } = net;
    await setRemoteSubnets([]);
    const r = await t.api("GET", `/api/v1/nodes/${ids["remote"]}/config`, undefined, "op");
    expect(r.status).toBe(200);
    expect(r.json.fetchError).toBeUndefined();
    expect(sim.units[USB]!.leasesIssued).toBe(1);
    const through = sim.tunnelCalls.filter((c) => c["path"] === "/api/config");
    expect(through.length).toBeGreaterThanOrEqual(1);
    const target = through[0]!["target"] as { via: { serial: string; port: number; token: string }; ip: string; port: number };
    expect(target).toMatchObject({ via: { serial: USB, port: 8080 }, ip: "192.168.150.100", port: 80 });
    expect(target.via.token).toMatch(/^[0-9a-f]{32}$/);
    // the lease request itself is signed, to the AP on the USB
    const lease = sim.httpCalls.find((c) => c["path"] === "/api/mgmt/tunnel")!;
    expect(lease["target"]).toEqual({ serial: USB });
    expect((lease["headers"] as Record<string, string>)["X-HLR-Auth"]).toMatch(/^v1 /);
    // every tunnelled request is signed, never with a Basic login
    expect(sim.tunnelCalls.every((c) => typeof (c["headers"] as Record<string, string> | undefined)?.["X-HLR-Auth"] === "string" && !c["auth"])).toBe(true);
    const n = await net.node(ids["remote"]!);
    expect(n.relay).toEqual({ nodeId: ids[USB], name: "halow-router-dd60" });
    expect(n.manage.path).toBe("signed");
    // the next call reuses the lease
    expect((await t.api("POST", `/api/v1/nodes/${ids["sta2"]}/action`, { action: "fwup-status" }, "op")).status).toBe(200);
    expect(sim.units[USB]!.leasesIssued).toBe(1);
    expect((await net.node(ids["sta2"]!)).relay?.nodeId).toBe(ids[USB]);
  });

  it("a token refusal (the lease ended) drops the lease and tries once more with a new one", async () => {
    const { t, ids, sim } = net;
    sim.units[USB]!.lease!.expiresAt = 0;
    const r = await t.api("POST", `/api/v1/nodes/${ids["remote"]}/action`, { action: "log" }, "op");
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(sim.units[USB]!.leasesIssued).toBe(2);
  });

  it("a change with a revert timer goes through the tunnel and is confirmed through it", async () => {
    const { t, ids, boards } = net;
    const c = (await t.api("GET", `/api/v1/nodes/${ids["remote"]}/config`, undefined, "op")).json;
    const edited = structuredClone(c.config);
    edited.sys.ntp = "tunnel.example.org";
    const r = await t.api("PUT", `/api/v1/nodes/${ids["remote"]}/config`, { config: edited, baseRev: c.rev, confirmS: 60 }, "op");
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json.pending).toMatchObject({ confirmS: 60 });
    // no open GET /api/mgmt through a tunnel: the restart (if any) shows in the uptime
    expect((await getNodeRow(t.ctx.db, ids["remote"]!))!.relay_node_id).toBe(ids[USB]);
    await net.runUntil(async () => ((await net.node(ids["remote"]!)).mgmt.pending?.state === "confirmed" ? true : null), "confirmed through the tunnel");
    expect(boards()["remote"].sys.ntp).toBe("tunnel.example.org");
  });

  it("a network job runs through the tunnel", async () => {
    const { t, ids, boards } = net;
    const r = await t.api("POST", "/api/v1/jobs/network", { apId: ids[USB], change: { ssid: "halow-tunnel" }, acknowledge: ["halow-radio"] }, "op");
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json.job.units.filter((u: { role: string }) => u.role === "station").every((u: { relay: { nodeId: string } | null }) => u.relay?.nodeId === ids[USB])).toBe(true);
    const j = await net.settled(r.json.job.id);
    expect(j.state, JSON.stringify(j.log)).toBe("done");
    for (const k of [USB, "remote", "sta2"]) expect(boards()[k].halow.ssid).toBe("halow-tunnel");
  });

  it("a direct call the phone refuses falls back to the tunnel", async () => {
    const { t, ids, sim } = net;
    // the server believes the phone routes the HaLow LAN (its stored configuration), the phone does not
    await setRemoteSubnets(["192.168.150.0/24"]);
    await setRemoteSubnets([], false);
    await t.ctx.db.query("UPDATE nodes SET relay_node_id = NULL WHERE id = $1", [ids["sta2"]]);
    const before = sim.httpCalls.length;
    const r = await t.api("POST", `/api/v1/nodes/${ids["sta2"]}/action`, { action: "log-clear" }, "op");
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    const calls = sim.httpCalls.slice(before).filter((c) => c["path"] === "/api/log/clear");
    expect(calls).toHaveLength(2);
    expect(calls[0]!["target"]).toEqual({ ip: "192.168.150.102" });
    expect((calls[1]!["target"] as { via?: unknown }).via).toBeTruthy();
    expect((await net.node(ids["sta2"]!)).relay?.nodeId).toBe(ids[USB]);
    // the same signature went both ways (the phone refused the first: nothing reached the unit)
    expect((calls[0]!["headers"] as Record<string, string>)["X-HLR-Auth"]).toBe((calls[1]!["headers"] as Record<string, string>)["X-HLR-Auth"]);
    const n = (await t.api("GET", "/api/v1/nodes", undefined, "view")).json.nodes as NodeSummary[];
    expect(n.find((x) => x.id === ids["sta2"])!.relay?.name).toBe("halow-router-dd60");
  });
});

describe("a mesh point that two routers' gateways list", () => {
  it("keeps its parent when a list names one it doesn't have, and is reached through any gateway of its mesh", async () => {
    const { t, ids, sim } = net;
    const remote = ids["remote"]!, usb = ids[USB]!;
    const db = t.ctx.db;
    expect((await getNodeRow(db, remote))!.parent_id).toBe(usb);
    const hook = sim.telHook;
    sim.telHook = (snap) => {
      const s = hook ? hook(snap) : snap;
      const c = (s["rc32"] as { clients?: { units?: { name: string; parent: string }[] } }[])[0]?.clients;
      for (const u of c?.units ?? []) if (u.parent) u.parent = "the-other-routers-gateway";
      return s;
    };
    await sleep(3500);
    expect((await getNodeRow(db, remote))!.parent_id).toBe(usb);
    // without a parent: the gateway of its mesh, for its address and for a new one
    await waitFor(async () => {
      await db.query("UPDATE nodes SET parent_id = NULL WHERE id = $1", [remote]);
      await db.query("UPDATE nodes SET halow_mode = 'mesh_gw', ip = '192.168.150.1' WHERE id = $1", [usb]);
      const n = (await getNodeRow(db, remote))!;
      const [own, moved, other] = [await tunnelFor(db, t.ctx.agents, n), await tunnelFor(db, t.ctx.agents, n, "192.168.150.77"), await tunnelFor(db, t.ctx.agents, n, "192.168.99.5")];
      return own?.via.id === usb && moved?.ip === "192.168.150.77" && other === null ? true : null;
    }, "the tunnel through the mesh's gateway");
    sim.telHook = hook;
  });
});

describe("a router that lost its report counter (its flash was full)", () => {
  it("is still heard: a lower number with a newer time is not a repeat", async () => {
    const { t, sim, deviceId } = net;
    const db = t.ctx.db;
    const last = async () => (await db.query("SELECT last_seq, (last_tel->>'time')::float8 AS time FROM devices WHERE id = $1", [deviceId])).rows[0] as { last_seq: number; time: number };
    await waitFor(async () => ((await last()).last_seq > 6 ? true : null), "some reports");
    const before = await last();
    (sim as unknown as { seq: number }).seq = 1;
    await waitFor(async () => {
      const now = await last();
      return now.time > before.time + 1 && now.last_seq < before.last_seq ? true : null;
    }, "a report with the lower number", 8000);
  });
});
