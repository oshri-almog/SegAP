/*
 * A server image through a tunnel, and restarts told by the unit's boot id (`sys.boot`, HaLowRouter 1.10), end to end:
 * an AP on the phone's USB that opens tunnels, a station the phone does not route to (reached only through the AP's
 * tunnel, where the open GET /api/mgmt does not go). The image goes to the phone, the signed upload through the tunnel;
 * the station's uptime is made to keep counting across its restarts, so only its boot id tells them: a bad image that
 * rolls back, and a change that restarts the unit, are still followed to their end.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FirmwareImage } from "@segap/shared";
import { getNodeRow } from "../src/services/nodes.js";
import { fakeImage } from "./fixtures/images.js";
import { waitFor } from "./harness.js";
import { startNetwork, USB, type Network } from "./network.js";

let net: Network;

beforeAll(async () => {
  net = await startNetwork("imgtunnel", { fw: "1.10.0", managedStations: 1, tunnel: true, enforceRoutes: true });
  // the phone no longer routes the HaLow LAN: the stations are reached through the AP's tunnel only
  const { sim, t, deviceId } = net;
  (sim.config["usbLinks"] as { remoteSubnets: string[] }[])[0]!.remoteSubnets = [];
  sim.event("config.changed", { rev: sim.configRev, config: sim.config });
  await waitFor(async () => {
    const r = await t.ctx.db.query("SELECT config FROM device_configs WHERE device_id = $1 ORDER BY id DESC LIMIT 1", [deviceId]);
    return JSON.stringify(r.rows[0]?.config?.usbLinks?.[0]?.remoteSubnets) === "[]" ? true : null;
  }, "the phone's configuration stored");
  // a unit that restarts keeps counting its uptime: only sys.boot tells a restart
  sim.units["remote"]!.stickyUptime = true;
});

afterAll(async () => {
  await net?.close();
});

async function stored(version: string, seed: number): Promise<FirmwareImage> {
  const { t } = net;
  const res = await fetch(`${t.base}/api/v1/firmware-images?filename=HaLowRouter-v${version}.bin`, {
    method: "POST", body: fakeImage({ version, seed }),
    headers: { "content-type": "application/octet-stream", "x-requested-with": "segap-ui", cookie: `segap_sid=${t.cookies["admin"]}` },
  });
  const j = (await res.json()) as { image: FirmwareImage };
  expect(res.status, JSON.stringify(j)).toBe(200);
  return j.image;
}

const finished = (id: string) => net.runUntil(async () => {
  const p = (await net.node(id)).mgmt.pending;
  return p?.finishedAt ? p : null;
}, "the install finished", 60_000);

describe("a server image through a tunnel", () => {
  it("the phone holds the image; the signed upload goes through the AP's tunnel; kept once it runs", async () => {
    const { t, sim, ids } = net;
    const img = await stored("1.10.1", 61);
    const r = await t.api("POST", `/api/v1/nodes/${ids["remote"]}/install-image`, { imageId: img.id, confirmS: 60 }, "op");
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(sim.blobOps.filter((o) => o.op === "put").map((o) => o.offset)).toEqual([0, 196_608, 393_216]);
    const through = sim.tunnelCalls.filter((c) => c["path"] === "/api/ota");
    expect(through).toHaveLength(1);
    expect(through[0]).toMatchObject({ target: { via: { serial: USB, port: 8080 }, ip: "192.168.150.100", port: 80 },
      bodyBlob: { field: "firmware", filename: "HaLowRouter-v1.10.1.bin" }, query: { confirm_s: "60", sha256: img.sha256, size: String(img.size) } });
    expect((await getNodeRow(t.ctx.db, ids["remote"]!))!.relay_node_id).toBe(ids[USB]);
    const p = await finished(ids["remote"]!);
    expect(p).toMatchObject({ state: "confirmed", fwVersion: "1.10.1" });
    expect(sim.units["remote"]!.fw).toBe("1.10.1");
  });

  it("a bad image rolls back: the restart is told by sys.boot (the uptime kept counting, no downtime seen)", async () => {
    const { t, sim, ids } = net;
    const unit = sim.units["remote"]!;
    const img = await stored("1.10.2", 62);
    unit.badFirmware.add("1.10.2");
    const up = unit.uptimeS();
    const boot = unit.boot;
    // restarts too quick for the server to see the unit gone
    unit.opts.rebootMs = 0;
    const r = await t.api("POST", `/api/v1/nodes/${ids["remote"]}/install-image`, { imageId: img.id, confirmS: 60 }, "op");
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    const p = await finished(ids["remote"]!).finally(() => {
      unit.opts.rebootMs = 100;
    });
    expect(p).toMatchObject({ state: "reverted", fwVersion: "1.10.2", fwBefore: "1.10.1" });
    expect(unit.fw).toBe("1.10.1");
    expect(unit.boot).not.toBe(boot);
    expect(unit.uptimeS()).toBeGreaterThanOrEqual(up);
  });
});

describe("restarts told by the boot id (sys.boot)", () => {
  it("a rollout from a server image through the tunnel tells a roll back by the boot id", async () => {
    const { t, sim, ids } = net;
    const unit = sim.units["remote"]!;
    const img = await stored("1.10.7", 63);
    unit.badFirmware.add("1.10.7");
    unit.opts.rebootMs = 0;
    try {
      const r = await t.api("POST", "/api/v1/jobs/firmware", { nodeIds: [ids["remote"]], imageId: img.id, confirmS: 60 }, "op");
      expect(r.status, JSON.stringify(r.json)).toBe(200);
      const j = await net.settled(r.json.job.id);
      expect(j.state).toBe("failed");
      expect(j.units[0]).toMatchObject({ state: "reverted", fwBefore: "1.10.1", fwAfter: "1.10.1" });
      expect(j.units[0]!.message).toMatch(/rolled back/);
    } finally {
      unit.opts.rebootMs = 100;
    }
    expect(unit.fw).toBe("1.10.1");
    expect(sim.tunnelCalls.filter((c) => c["path"] === "/api/ota")).toHaveLength(3);
    expect(sim.blobs.size).toBe(0);
  });

  it("a change that restarts a unit reached through a tunnel is confirmed once its boot id changed", async () => {
    const { t, sim, ids, boards } = net;
    const unit = sim.units["remote"]!;
    const c = (await t.api("GET", `/api/v1/nodes/${ids["remote"]}/config`, undefined, "op")).json;
    const edited = structuredClone(c.config);
    edited.wifi.ap_ssid = "remote-rescue";
    const boot = unit.boot;
    const r = await t.api("PUT", `/api/v1/nodes/${ids["remote"]}/config`, { config: edited, baseRev: c.rev, confirmS: 60 }, "op");
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json.pending).toMatchObject({ state: "rebooting", reboot: true });
    // the boot it ran when the change was sent came from a signed status (no open GET /api/mgmt through a tunnel)
    const row = await t.ctx.db.query("SELECT boot_before FROM node_config_pending WHERE id = $1::bigint", [r.json.pending.id]);
    expect(row.rows[0].boot_before).toBe(boot);
    const p = await net.runUntil(async () => {
      const x = (await net.node(ids["remote"]!)).mgmt.pending;
      return x?.finishedAt ? x : null;
    }, "the change finished", 60_000);
    expect(p).toMatchObject({ state: "confirmed", reboots: 0 });
    expect(unit.boot).not.toBe(boot);
    expect(boards()["remote"].wifi.ap_ssid).toBe("remote-rescue");
  });
});
