/*
 * Firmware images on the server (Phase 3) end to end, on a simulated HaLow network of HaLowRouter 1.10 units (network.ts:
 * an AP on the phone's USB and three stations, all paired; the units take signed uploads, `caps.mgmt.ota`, and report
 * `sys.boot`; the phone holds images, `node.blob`):
 * - images: an admin uploads one (its board and version read from it), lists, downloads and deletes it; files that are
 *   not HaLowRouter application images are refused; a HaLowRouter release is imported from "GitHub" (a local server),
 *   checked against its SHA256SUMS.txt, all or nothing;
 * - installing one on a unit: handed to the phone in 192 KiB pieces, uploaded signed (fields 5-7 fixed), followed by the
 *   confirmer until kept; a hash mismatch on the way is refused by the unit (nothing switched); another board's image, a
 *   unit without signed uploads, a phone without node.blob are refused before anything is sent; a bad image rolls back by
 *   itself and the server records it; a reinstall of the version it runs is followed to its end;
 * - a rollout from a server image across an AP's stations: the image handed to the phone once, reused for every unit,
 *   dropped after the lane.
 */
import { createHash } from "node:crypto";
import { createServer, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BLOB_PIECE_BYTES, type FirmwareImage, type FirmwarePlan, type JobDetail, type NodeSummary } from "@segap/shared";
import { fakeImage, fakeMergedImage } from "./fixtures/images.js";
import type { TestServer } from "./harness.js";
import { TOOK_IMAGE_WAIT } from "../src/services/images.js";
import { startNetwork, USB, type Network } from "./network.js";

let net: Network;
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");

async function upload(t: TestServer, data: Buffer, query: Record<string, string>, who = "admin") {
  const res = await fetch(`${t.base}/api/v1/firmware-images?${new URLSearchParams(query)}`, {
    method: "POST", body: data,
    headers: { "content-type": "application/octet-stream", "x-requested-with": "segap-ui", cookie: `segap_sid=${t.cookies[who]}` },
  });
  return { status: res.status, json: (await res.json()) as any };
}

/** Uploads [data] as an admin and returns the stored image. */
async function stored(data: Buffer, filename: string): Promise<FirmwareImage> {
  const r = await upload(net.t, data, { filename });
  expect(r.status, JSON.stringify(r.json)).toBe(200);
  return r.json.image as FirmwareImage;
}

/** The audit entries of [action], newest first. */
const auditOf = async (action: string) =>
  ((await net.t.api("GET", "/api/v1/audit?limit=500")).json.entries as { action: string; summary: string; targetId: string | null; details: any }[])
    .filter((e) => e.action === action);

const pendingOf = async (id: string) => (await net.node(id)).mgmt.pending;
const finished = (id: string) => net.runUntil(async () => {
  const p = await pendingOf(id);
  return p?.finishedAt ? p : null;
}, "the install finished", 60_000);

beforeAll(async () => {
  net = await startNetwork("images", { fw: "1.10.0" });
});

afterAll(async () => {
  await net?.close();
});

describe("firmware images", () => {
  let img: FirmwareImage;
  const data = fakeImage({ version: "1.10.1" });

  it("an admin uploads an image: its board and version are read from it; operators and viewers only list it", async () => {
    const { t } = net;
    expect((await upload(t, data, { filename: "HaLowRouter-v1.10.1.bin" }, "op")).status).toBe(403);
    img = await stored(data, "HaLowRouter-v1.10.1.bin");
    expect(img).toMatchObject({ filename: "HaLowRouter-v1.10.1.bin", version: "1.10.1", board: "rc32", halow: "heltec", tagged: true, size: data.length,
      sha256: sha(data), source: "upload", inUse: 0 });
    expect(img.user?.username).toBe("root");
    const list = await t.api("GET", "/api/v1/firmware-images", undefined, "view");
    expect(list.status).toBe(200);
    expect(list.json.images.map((i: FirmwareImage) => i.id)).toEqual([img.id]);
    expect((await t.api("GET", `/api/v1/firmware-images/${img.id}`, undefined, "op")).json.image.sha256).toBe(img.sha256);
    const audit = await auditOf("firmware.image.upload");
    expect(audit[0]).toMatchObject({ action: "firmware.image.upload", targetId: img.id });
  });

  it("refuses what is not a HaLowRouter application image, a wrong version or board, a duplicate, too large a file", async () => {
    const { t } = net;
    const bad = async (b: Buffer, q: Record<string, string>, status: number, re: RegExp) => {
      const r = await upload(t, b, q);
      expect(r.status, JSON.stringify(r.json)).toBe(status);
      expect(r.json.error.message).toMatch(re);
    };
    await bad(Buffer.alloc(200_000, 7), { filename: "x.bin" }, 400, /not an ESP32 application image/);
    await bad(fakeMergedImage("1.10.1"), { filename: "HaLowRouter-v1.10.1-merged.bin" }, 400, /merged image/);
    await bad(fakeImage({ version: "1.10.2", seed: 3 }), { version: "1.10.9" }, 400, /not version 1\.10\.9 \(it says 1\.10\.2\)/);
    await bad(fakeImage({ version: "1.10.2", seed: 4 }), { board: "xiao" }, 400, /for the rc32 board, not xiao/);
    await bad(data, { filename: "again.bin" }, 409, /stored already \(HaLowRouter-v1\.10\.1\.bin\)/);
    // larger than 8 MiB: refused from its Content-Length, before the body is read
    const big = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = request(`${t.base}/api/v1/firmware-images`, { method: "POST", headers: { "content-type": "application/octet-stream", "content-length": String(8 * 1024 * 1024 + 10),
        "x-requested-with": "segap-ui", cookie: `segap_sid=${t.cookies["admin"]}` } }, (res) => {
        let body = "";
        res.on("data", (c) => (body += c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
      });
      req.on("error", reject);
      req.flushHeaders();
    });
    expect(big.status).toBe(413);
    const json = await t.api("POST", "/api/v1/firmware-images", { not: "an image" });
    expect(json.status).toBe(415);
    // a failed upload is audited too
    const audit = await auditOf("firmware.image.upload");
    expect(audit.some((e) => /failed/.test(e.summary))).toBe(true);
  });

  it("admins download an image (audited); notes can change; an image no job uses is deleted", async () => {
    const { t } = net;
    const res = await fetch(`${t.base}/api/v1/firmware-images/${img.id}/download`, { headers: { cookie: `segap_sid=${t.cookies["admin"]}` } });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-disposition")).toBe('attachment; filename="HaLowRouter-v1.10.1.bin"');
    expect(sha(Buffer.from(await res.arrayBuffer()))).toBe(img.sha256);
    expect((await fetch(`${t.base}/api/v1/firmware-images/${img.id}/download`, { headers: { cookie: `segap_sid=${t.cookies["op"]}` } })).status).toBe(403);
    const p = await t.api("PATCH", `/api/v1/firmware-images/${img.id}`, { notes: "bench build" });
    expect(p.json.image.notes).toBe("bench build");
    const other = await stored(fakeImage({ version: "1.10.5", seed: 9 }), "HaLowRouter-v1.10.5.bin");
    expect((await t.api("DELETE", `/api/v1/firmware-images/${other.id}`, undefined, "op")).status).toBe(403);
    expect((await t.api("DELETE", `/api/v1/firmware-images/${other.id}`)).status).toBe(200);
    expect((await t.api("GET", `/api/v1/firmware-images/${other.id}`)).status).toBe(404);
    const actions = (await auditOf("firmware.image.download")).concat(await auditOf("firmware.image.update"), await auditOf("firmware.image.delete")).map((e) => e.action);
    expect(actions).toEqual(expect.arrayContaining(["firmware.image.download", "firmware.image.update", "firmware.image.delete"]));
  });

  describe("imported from a HaLowRouter release", () => {
    let release: Server;
    const files = new Map<string, Buffer>();
    beforeAll(async () => {
      release = createServer((req, res) => {
        const f = files.get(req.url ?? "");
        res.writeHead(f ? 200 : 404, { "content-type": "application/octet-stream" }).end(f ?? "not found");
      });
      await new Promise<void>((r) => release.listen(0, "127.0.0.1", r));
      net.t.ctx.cfg.fwReleasesUrl = `http://127.0.0.1:${(release.address() as AddressInfo).port}/releases/download`;
    });
    afterAll(() => release.close());

    const put = (version: string, assets: Record<string, Buffer>, sums: Record<string, string> = {}) => {
      const lines = Object.entries(assets).map(([name, b]) => `${sums[name] ?? sha(b)} *${name}`);
      files.set(`/releases/download/v${version}/SHA256SUMS.txt`, Buffer.from(`${lines.join("\n")}\n`));
      for (const [name, b] of Object.entries(assets)) files.set(`/releases/download/v${version}/${name}`, b);
    };

    it("imports each board's image, checked against SHA256SUMS.txt; a board the release lacks is skipped", async () => {
      const { t } = net;
      const rc32 = fakeImage({ version: "1.10.4", seed: 21 });
      const xiao = fakeImage({ version: "1.10.4", board: "xiao", seed: 22 });
      put("1.10.4", { "HaLowRouter-v1.10.4.bin": rc32, "HaLowRouter-xiao-v1.10.4.bin": xiao });
      expect((await t.api("POST", "/api/v1/firmware-images/import", { version: "1.10.4", boards: ["rc32"] }, "op")).status).toBe(403);
      const r = await t.api("POST", "/api/v1/firmware-images/import", { version: "1.10.4", boards: ["rc32", "xiao", "xiaoe"] });
      expect(r.status, JSON.stringify(r.json)).toBe(200);
      expect(r.json.images.map((i: FirmwareImage) => [i.board, i.version, i.source, i.sha256])).toEqual([
        ["rc32", "1.10.4", "github", sha(rc32)], ["xiao", "1.10.4", "github", sha(xiao)]]);
      expect(r.json.images[0].sourceUrl).toMatch(/\/v1\.10\.4\/HaLowRouter-v1\.10\.4\.bin$/);
      expect(r.json.skipped).toEqual([{ board: "xiaoe", reason: "the release has no HaLowRouter-xiao-elecrow-v1.10.4.bin" }]);
      // again: nothing new
      const again = await t.api("POST", "/api/v1/firmware-images/import", { version: "1.10.4", boards: ["rc32"] });
      expect(again.json.images).toEqual([]);
      expect(again.json.skipped[0].reason).toMatch(/stored already/);
    });

    it("a hash that does not match SHA256SUMS.txt imports nothing; an unknown release is a 502", async () => {
      const { t } = net;
      const rc32 = fakeImage({ version: "1.10.6", seed: 31 });
      const xiao = fakeImage({ version: "1.10.6", board: "xiao", seed: 32 });
      put("1.10.6", { "HaLowRouter-v1.10.6.bin": rc32, "HaLowRouter-xiao-v1.10.6.bin": xiao }, { "HaLowRouter-xiao-v1.10.6.bin": "0".repeat(64) });
      const before = (await t.api("GET", "/api/v1/firmware-images")).json.images.length;
      const r = await t.api("POST", "/api/v1/firmware-images/import", { version: "1.10.6", boards: ["rc32", "xiao"] });
      expect(r.status).toBe(502);
      expect(r.json.error.code).toBe("release_unavailable");
      expect(r.json.error.message).toMatch(/SHA-256 is not the one/);
      expect((await t.api("GET", "/api/v1/firmware-images")).json.images.length).toBe(before);
      const none = await t.api("POST", "/api/v1/firmware-images/import", { version: "9.9.9", boards: ["rc32"] });
      expect(none.status).toBe(502);
      expect(none.json.error.message).toMatch(/no SHA256SUMS\.txt/);
    });
  });
});

describe("installing a server image on a unit", () => {
  let v101: FirmwareImage;

  beforeAll(async () => {
    v101 = (await net.t.api("GET", "/api/v1/firmware-images")).json.images.find((i: FirmwareImage) => i.version === "1.10.1");
  });

  it("hands the image to the phone in pieces, uploads it signed, and keeps it once the unit runs it healthy", async () => {
    const { t, sim, ids } = net;
    const id = ids["sta2"]!;
    const ops = sim.blobOps.length;
    const calls = sim.httpCalls.length;
    const r = await t.api("POST", `/api/v1/nodes/${id}/install-image`, { imageId: v101.id, confirmS: 120 }, "op");
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json.pending).toMatchObject({ kind: "firmware", fwVersion: "1.10.1", fwBefore: "1.10.0", autoConfirm: true, confirmS: 120 });
    expect(r.json.message).toMatch(/took the image of 1\.10\.1/);
    // in order, 192 KiB each, then dropped
    const puts = sim.blobOps.slice(ops).filter((o) => o.op === "put");
    expect(puts.map((o) => o.offset)).toEqual([0, BLOB_PIECE_BYTES, 2 * BLOB_PIECE_BYTES]);
    expect(puts.map((o) => o.bytes)).toEqual([BLOB_PIECE_BYTES, BLOB_PIECE_BYTES, v101.size - 2 * BLOB_PIECE_BYTES]);
    expect(new Set(puts.map((o) => o.blobId)).size).toBe(1);
    // the upload: a signed POST /api/ota with the blob, its query sorted, no body
    const ota = sim.httpCalls.slice(calls).find((c) => c["path"] === "/api/ota")!;
    expect(ota).toMatchObject({ method: "POST", query: { confirm_s: "120", sha256: v101.sha256, size: String(v101.size) },
      bodyBlob: { blobId: puts[0]!.blobId, field: "firmware", filename: "HaLowRouter-v1.10.1.bin" } });
    expect(Object.keys(ota["query"] as object)).toEqual(["confirm_s", "sha256", "size"]);
    expect(ota["body"]).toBeUndefined();
    expect(ota["contentType"]).toBeUndefined();
    expect((ota["headers"] as Record<string, string>)["X-HLR-Auth"]).toMatch(/^v1 kid=/);
    const unit = sim.units["sta2"]!;
    expect(unit.uploads.at(-1)).toMatchObject({ size: v101.size, sha256: v101.sha256, signedSha256: v101.sha256, status: 200, version: "1.10.1" });
    await net.runUntil(async () => !sim.blobs.size || null, "the blob dropped");
    expect(sim.blobOps.slice(ops).some((o) => o.op === "drop" && o.blobId === puts[0]!.blobId)).toBe(true);
    // the confirmer keeps it once it runs
    const p = await finished(id);
    expect(p).toMatchObject({ state: "confirmed", fwVersion: "1.10.1" });
    expect(unit.fw).toBe("1.10.1");
    expect(unit.fwVerify).toBeNull();
    // (a report the phone sent before the restart may still be on its way)
    await net.runUntil(async () => (await net.node(id)).fw === "1.10.1" || null, "the unit's firmware shown");
    const audit = await auditOf("node.fwup-image");
    expect(audit[0]).toMatchObject({ targetId: id, details: expect.objectContaining({ imageId: v101.id, sha256: v101.sha256, ok: true }) });
  });

  it("an image changed on the way is refused by the unit: nothing is switched, nothing is pending", async () => {
    const { t, sim, ids } = net;
    const id = ids["sta3"]!;
    sim.uploadTamper = (b) => {
      b[100_000] = b[100_000]! ^ 0xff;
      return b;
    };
    try {
      const r = await t.api("POST", `/api/v1/nodes/${id}/install-image`, { imageId: v101.id }, "op");
      expect(r.status, JSON.stringify(r.json)).toBe(502);
      expect(r.json.error).toMatchObject({ code: "device_error" });
      expect(r.json.error.message).toMatch(/image hash mismatch; nothing was switched/);
    } finally {
      sim.uploadTamper = null;
    }
    const unit = sim.units["sta3"]!;
    expect(unit.uploads.at(-1)).toMatchObject({ status: 400, signedSha256: v101.sha256 });
    expect(unit.uploads.at(-1)!.sha256).not.toBe(v101.sha256);
    expect(unit.fw).toBe("1.10.0");
    expect(unit.fwVerify).toBeNull();
    expect((await pendingOf(id))?.finishedAt ?? null).toBe(null);
    expect((await pendingOf(id))).toBeNull();
    await net.runUntil(async () => !sim.blobs.size || null, "the blob dropped");
    const audit = await auditOf("node.fwup-image");
    expect(audit[0].details).toMatchObject({ ok: false, error: { code: "device_error" } });
  });

  it("refuses before anything is sent: another board's image, a unit without signed uploads, a phone without node.blob", async () => {
    const { t, sim, ids, deviceId } = net;
    const id = ids["sta3"]!;
    const ops = sim.blobOps.length;
    const xiao = (await t.api("GET", "/api/v1/firmware-images")).json.images.find((i: FirmwareImage) => i.board === "xiao");
    const r1 = await t.api("POST", `/api/v1/nodes/${id}/install-image`, { imageId: xiao.id }, "op");
    expect(r1.status).toBe(409);
    expect(r1.json.error.code).toBe("image_board");
    expect(r1.json.error.message).toMatch(/for the xiao board; this unit is a rc32/);
    // a phone without node.blob (as an older SegAP says in its hello)
    const conn = t.ctx.agents.get(deviceId)!;
    const caps = conn.caps;
    conn.caps = caps.filter((c) => c !== "node.blob");
    try {
      const r2 = await t.api("POST", `/api/v1/nodes/${id}/install-image`, { imageId: v101.id }, "op");
      expect(r2.status).toBe(409);
      expect(r2.json.error.code).toBe("agent_unsupported");
      expect(r2.json.error.message).toMatch(/no node\.blob/);
    } finally {
      conn.caps = caps;
    }
    // a unit whose firmware takes no signed upload (1.9)
    sim.opts.ota = false;
    try {
      await t.api("GET", `/api/v1/nodes/${id}/config`, undefined, "op");
      await t.ctx.db.query("UPDATE nodes SET caps = jsonb_set(caps, '{mgmt}', (caps->'mgmt') - 'ota') WHERE id = $1", [id]);
      const r3 = await t.api("POST", `/api/v1/nodes/${id}/install-image`, { imageId: v101.id }, "op");
      expect(r3.status).toBe(409);
      expect(r3.json.error.code).toBe("node_fw_unsupported");
      expect(r3.json.error.message).toMatch(/HaLowRouter 1\.10/);
    } finally {
      sim.opts.ota = true;
      await t.ctx.db.query("UPDATE nodes SET caps = jsonb_set(caps, '{mgmt,ota}', 'true') WHERE id = $1", [id]);
    }
    expect(sim.blobOps.length).toBe(ops);
    // viewers install nothing
    expect((await t.api("POST", `/api/v1/nodes/${id}/install-image`, { imageId: v101.id }, "view")).status).toBe(403);
  });

  it("a bad image rolls back by itself and the server records it", async () => {
    const { t, sim, ids } = net;
    const id = ids["remote"]!;
    const bad = await stored(fakeImage({ version: "1.10.2", seed: 41 }), "HaLowRouter-v1.10.2.bin");
    sim.units["remote"]!.badFirmware.add("1.10.2");
    const r = await t.api("POST", `/api/v1/nodes/${id}/install-image`, { imageId: bad.id, confirmS: 60 }, "op");
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    const p = await finished(id);
    expect(p).toMatchObject({ state: "reverted", fwVersion: "1.10.2", fwBefore: "1.10.0" });
    expect(p.message).toMatch(/rolled back/);
    expect(sim.units["remote"]!.fw).toBe("1.10.0");
  });

  it("a reinstall of the version it runs waits for the restart and reads the verify note", async () => {
    const { t, sim, ids } = net;
    const id = ids["sta2"]!;
    expect(sim.units["sta2"]!.fw).toBe("1.10.1");
    const boot = sim.units["sta2"]!.boot;
    const r = await t.api("POST", `/api/v1/nodes/${id}/install-image`, { imageId: v101.id, confirmS: 60 }, "op");
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json.pending).toMatchObject({ fwVersion: "1.10.1", fwBefore: "1.10.1" });
    const p = await finished(id);
    expect(p.state).toBe("confirmed");
    expect(sim.units["sta2"]!.boot).not.toBe(boot);
    expect(sim.units["sta2"]!.fwNote).toMatch(/^kept 1\.10\.1/);
  });
});

describe("a rollout from a server image", () => {
  it("plans it with the image's version; refuses units of another board", async () => {
    const { t, ids } = net;
    const xiao = (await t.api("GET", "/api/v1/firmware-images")).json.images.find((i: FirmwareImage) => i.board === "xiao");
    const plan = (await t.api("POST", "/api/v1/jobs/firmware/plan", { nodeIds: [ids[USB], ids["sta3"]], imageId: xiao.id }, "op")).json as FirmwarePlan;
    expect(plan.ok).toBe(false);
    expect(plan.version).toBe("1.10.4");
    expect(plan.image).toMatchObject({ id: xiao.id, board: "xiao" });
    expect(plan.lanes[0]!.units.every((u) => u.problems.some((p) => /for the xiao board/.test(p)))).toBe(true);
    const r = await t.api("POST", "/api/v1/jobs/firmware", { nodeIds: [ids["sta3"]], imageId: xiao.id, version: "1.10.9" }, "op");
    expect(r.status).toBe(400);
    expect(r.json.error.message).toMatch(/the image is version 1\.10\.4, not 1\.10\.9/);
    expect((await t.api("POST", "/api/v1/jobs/firmware/plan", { nodeIds: [ids["sta3"]] }, "op")).status).toBe(400);
  });

  it("across an AP's stations: one unit at a time, the AP last, the image handed to the phone once and dropped after the lane", async () => {
    const { t, sim, ids, settled } = net;
    const img = await stored(fakeImage({ version: "1.10.3", seed: 51 }), "HaLowRouter-v1.10.3.bin");
    const ops = sim.blobOps.length;
    const keys = [USB, "remote", "sta2", "sta3"];
    const plan = (await t.api("POST", "/api/v1/jobs/firmware/plan", { nodeIds: keys.map((k) => ids[k]), imageId: img.id }, "op")).json as FirmwarePlan;
    expect(plan.ok, JSON.stringify(plan)).toBe(true);
    expect(plan.lanes[0]!.units.map((u) => u.role)).toEqual(["station", "station", "station", "ap"]);
    expect(plan.lanes[0]!.units.every((u) => !u.force)).toBe(true);
    const r = await t.api("POST", "/api/v1/jobs/firmware", { nodeIds: keys.map((k) => ids[k]), imageId: img.id, confirmS: 90 }, "op");
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json.job).toMatchObject({ version: "1.10.3", imageId: img.id });
    expect(r.json.job.title).toMatch(/server image HaLowRouter-v1\.10\.3\.bin/);
    // in use: it can't be deleted meanwhile
    expect((await t.api("DELETE", `/api/v1/firmware-images/${img.id}`)).status).toBe(409);
    const j = (await settled(r.json.job.id)) as JobDetail;
    expect(j.state, JSON.stringify(j.log)).toBe("done");
    for (const k of keys) {
      expect(sim.units[k]!.fw).toBe("1.10.3");
      expect(j.units.find((u) => u.nodeId === ids[k])).toMatchObject({ state: "confirmed", fwAfter: "1.10.3" });
    }
    // handed over once (three pieces), used four times, dropped once the lane was over
    const mine = sim.blobOps.slice(ops);
    const puts = mine.filter((o) => o.op === "put");
    expect(puts.map((o) => o.offset)).toEqual([0, BLOB_PIECE_BYTES, 2 * BLOB_PIECE_BYTES]);
    expect(puts[0]!.blobId).toMatch(new RegExp(`^job${j.id}-`));
    expect(mine.filter((o) => o.op === "drop").map((o) => o.blobId)).toEqual([puts[0]!.blobId]);
    expect(sim.blobs.size).toBe(0);
    const uploads = sim.httpCalls.filter((c) => c["path"] === "/api/ota" && (c["bodyBlob"] as { blobId: string }).blobId === puts[0]!.blobId);
    expect(uploads).toHaveLength(4);
    // the AP last
    expect((uploads[3]!["target"] as { serial?: string }).serial).toBe(USB);
    expect((await t.api("GET", `/api/v1/firmware-images/${img.id}`)).json.image.inUse).toBe(0);
    await net.runUntil(async () => ((await t.api("GET", "/api/v1/nodes", undefined, "view")).json.nodes as NodeSummary[]).every((n) => n.fw === "1.10.3") || null,
      "every unit shown on 1.10.3");
  });

  it("an upload whose answer is lost (the unit restarted onto the image first): the server finds it on trial and keeps it", async () => {
    const { t, sim, ids } = net;
    const id = ids["sta2"]!;
    const img = await stored(fakeImage({ version: "1.10.4", seed: 61 }), "HaLowRouter-v1.10.4.bin");
    const wait = { ...TOOK_IMAGE_WAIT };
    Object.assign(TOOK_IMAGE_WAIT, { totalMs: 10_000, everyMs: 100 });
    sim.loseAnswerOf.add("/api/ota");
    try {
      const r = await t.api("POST", `/api/v1/nodes/${id}/install-image`, { imageId: img.id, confirmS: 120 }, "op");
      expect(r.status, JSON.stringify(r.json)).toBe(200);
      expect(r.json.pending).toMatchObject({ kind: "firmware", fwVersion: "1.10.4" });
    } finally {
      Object.assign(TOOK_IMAGE_WAIT, wait);
      sim.loseAnswerOf.clear();
    }
    const p = await finished(id);
    expect(p).toMatchObject({ state: "confirmed", fwVersion: "1.10.4" });
    expect(sim.units["sta2"]!.fw).toBe("1.10.4");
    // a unit that did not take it: the upload's error stands
    const other = await stored(fakeImage({ version: "1.10.5", seed: 62 }), "HaLowRouter-v1.10.5.bin");
    Object.assign(TOOK_IMAGE_WAIT, { totalMs: 1_000, everyMs: 100 });
    sim.unreachable.add("sta2");
    try {
      const r = await t.api("POST", `/api/v1/nodes/${id}/install-image`, { imageId: other.id, confirmS: 120 }, "op");
      expect(r.status).toBeGreaterThanOrEqual(500);
    } finally {
      Object.assign(TOOK_IMAGE_WAIT, wait);
      sim.unreachable.delete("sta2");
    }
    expect(sim.units["sta2"]!.fw).toBe("1.10.4");
  });
});
