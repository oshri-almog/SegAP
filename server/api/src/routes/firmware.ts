/*
 * Firmware images on the server (API.md "Firmware images"; services/images.ts): list (viewers), upload, import from a
 * HaLowRouter release, download, notes and delete (admins), and installing one on a unit (operators: a signed upload
 * through the agent, followed until the new firmware is kept or rolled back). Everything audited, failures included.
 */
import type { FastifyInstance, FastifyRequest } from "fastify";
import {
  firmwareImagePatchSchema, firmwareImportSchema, firmwareUploadQuerySchema, IMAGE_MAX_BYTES, nodeInstallImageSchema, type FirmwareImportResult,
  type NodeInstallImageResult,
} from "@segap/shared";
import { audit } from "../audit.js";
import { requireRole } from "../auth.js";
import type { Ctx } from "../context.js";
import { exec } from "../db.js";
import { HttpError, idParam, notFound, parse } from "../http.js";
import { parseFwup } from "../halow.js";
import { bootNow } from "../services/boot.js";
import { callPath, pendingBlock, requireApprovedRoute } from "../services/configs.js";
import { openFirmwarePending } from "../services/confirmer.js";
import {
  blobIdFor, deleteImage, DEFAULT_RELEASES_URL, dropBlob, getImage, imageBytes, imageMeta, imageProblemList, importRelease, listImages, storeImage,
  uploadImage, uploadRefusal, whileInstalling,
} from "../services/images.js";
import { toPending } from "../services/manage.js";
import { recordMgmt, signedCall } from "../services/mgmt.js";
import { getNodeRow, nodeSummary, type NodeRow } from "../services/nodes.js";

/** Units an image is being installed on now (one install per unit at a time; the server is one process). */
const installingOn = new Set<string>();

const errInfo = (e: unknown) => (e instanceof HttpError ? { code: e.code, message: e.message } : { code: "internal", message: (e as Error)?.message ?? String(e) });
const unitName = (n: Pick<NodeRow, "name" | "hostname">) => n.name ?? n.hostname;
const sizeText = (n: number) => `${(n / 1024 / 1024).toFixed(2)} MiB`;

export function firmwareRoutes(app: FastifyInstance, ctx: Ctx) {
  // the image is the request body as it is (its bytes are hashed and inspected, never parsed)
  app.addContentTypeParser("application/octet-stream", { parseAs: "buffer", bodyLimit: IMAGE_MAX_BYTES + 1 }, (_req, body, done) => done(null, body));

  app.get("/api/v1/firmware-images", async (req) => {
    requireRole(req, "viewer");
    return { images: await listImages(ctx.db) };
  });

  app.get("/api/v1/firmware-images/:id", async (req) => {
    requireRole(req, "viewer");
    const img = await getImage(ctx.db, idParam(req));
    if (!img) throw notFound("no such firmware image");
    return { image: img };
  });

  /** Uploads an image (admins): the .bin as the body (application/octet-stream), its name, version, board and notes in the query. */
  app.post("/api/v1/firmware-images", { bodyLimit: IMAGE_MAX_BYTES + 1 }, async (req: FastifyRequest) => {
    const me = requireRole(req, "admin");
    const q = parse(firmwareUploadQuerySchema, req.query);
    const ct = String(req.headers["content-type"] ?? "").split(";")[0]!.trim().toLowerCase();
    if (ct !== "application/octet-stream") throw new HttpError(415, "invalid", "send the image as the body, Content-Type: application/octet-stream");
    const data = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    const filename = q.filename ?? "firmware.bin";
    try {
      const image = await storeImage(ctx.db, data, { filename, version: q.version, board: q.board, notes: q.notes, source: "upload", userId: me.id });
      await audit(ctx.db, { userId: me.id, action: "firmware.image.upload", targetType: "firmware_image", targetId: image.id,
        summary: `uploaded firmware image ${image.filename} (${image.version}, ${image.board}, ${sizeText(image.size)})`,
        details: { version: image.version, board: image.board, sha256: image.sha256, size: image.size, ok: true }, ip: req.ip });
      return { image };
    } catch (e) {
      await audit(ctx.db, { userId: me.id, action: "firmware.image.upload", targetType: "firmware_image", targetId: null,
        summary: `uploading firmware image ${filename} failed: ${errInfo(e).message}`, details: { size: data.length, ok: false, error: errInfo(e) }, ip: req.ip });
      throw e;
    }
  });

  /** Imports a HaLowRouter release's images from GitHub (admins), each checked against the release's SHA256SUMS.txt. */
  app.post("/api/v1/firmware-images/import", async (req): Promise<FirmwareImportResult> => {
    const me = requireRole(req, "admin");
    const b = parse(firmwareImportSchema, req.body);
    try {
      const r = await importRelease(ctx.db, ctx.cfg.fwReleasesUrl ?? DEFAULT_RELEASES_URL, b.version, b.boards, me.id, b.notes);
      await audit(ctx.db, { userId: me.id, action: "firmware.image.import", targetType: "firmware_image", targetId: r.images[0]?.id ?? null,
        summary: `imported HaLowRouter v${b.version} from GitHub: ${r.images.map((i) => i.board).join(", ") || "nothing new"}`,
        details: { version: b.version, boards: b.boards, images: r.images.map((i) => ({ id: i.id, board: i.board, sha256: i.sha256 })), skipped: r.skipped, ok: true },
        ip: req.ip });
      return r;
    } catch (e) {
      await audit(ctx.db, { userId: me.id, action: "firmware.image.import", targetType: "firmware_image", targetId: null,
        summary: `importing HaLowRouter v${b.version} from GitHub failed: ${errInfo(e).message}`, details: { version: b.version, boards: b.boards, ok: false, error: errInfo(e) },
        ip: req.ip });
      throw e;
    }
  });

  /** The image's bytes (admins). */
  app.get("/api/v1/firmware-images/:id/download", async (req, reply) => {
    const me = requireRole(req, "admin");
    const id = idParam(req);
    const img = await getImage(ctx.db, id);
    const data = img ? await imageBytes(ctx.db, id) : null;
    if (!img || !data) throw notFound("no such firmware image");
    await audit(ctx.db, { userId: me.id, action: "firmware.image.download", targetType: "firmware_image", targetId: id,
      summary: `downloaded firmware image ${img.filename}`, details: { sha256: img.sha256 }, ip: req.ip });
    const name = img.filename.replace(/[^A-Za-z0-9._-]/g, "_");
    return reply.header("content-type", "application/octet-stream").header("content-disposition", `attachment; filename="${name}"`)
      .header("cache-control", "no-store").header("x-content-sha256", img.sha256).send(data);
  });

  app.patch("/api/v1/firmware-images/:id", async (req) => {
    const me = requireRole(req, "admin");
    const id = idParam(req);
    const b = parse(firmwareImagePatchSchema, req.body);
    const img = await getImage(ctx.db, id);
    if (!img) throw notFound("no such firmware image");
    await exec(ctx.db, "UPDATE firmware_images SET notes = $2 WHERE id = $1", [id, b.notes?.trim() || null]);
    await audit(ctx.db, { userId: me.id, action: "firmware.image.update", targetType: "firmware_image", targetId: id,
      summary: `changed the notes of firmware image ${img.filename}`, ip: req.ip });
    return { image: await getImage(ctx.db, id) };
  });

  app.delete("/api/v1/firmware-images/:id", async (req) => {
    const me = requireRole(req, "admin");
    const id = idParam(req);
    const img = await getImage(ctx.db, id);
    if (!img) throw notFound("no such firmware image");
    await deleteImage(ctx.db, id);
    await audit(ctx.db, { userId: me.id, action: "firmware.image.delete", targetType: "firmware_image", targetId: id,
      summary: `deleted firmware image ${img.filename} (${img.version}, ${img.board})`, details: { sha256: img.sha256 }, ip: req.ip });
    return {};
  });

  /**
   * Installs a stored image on a unit (operators): signed management, HaLowRouter 1.10 (`caps.mgmt.ota`), through an
   * agent with `node.blob`, the image's board; nothing pending, in no job. The agent gets the image, the unit gets a
   * signed upload with a verify timer; the confirmer then keeps the new firmware once it runs (or records its roll back).
   */
  app.post("/api/v1/nodes/:id/install-image", async (req): Promise<NodeInstallImageResult> => {
    const me = requireRole(req, "operator");
    const id = idParam(req);
    const b = parse(nodeInstallImageSchema, req.body);
    const n = await getNodeRow(ctx.db, id);
    if (!n) throw notFound("no such unit");
    const img = await imageMeta(ctx.db, b.imageId);
    const confirmS = b.confirmS ?? 300;
    const details: Record<string, unknown> = { imageId: img.id, version: img.version, sha256: img.sha256, size: img.size, confirmS,
      route: { viaDeviceId: n.via_device_id, viaDevice: n.via_device_name, relay: n.relay_node_id } };
    const summary = `install the server image of firmware ${img.version} (${img.filename}) on ${unitName(n)}`;
    try {
      requireApprovedRoute(n);
      if (n.job) throw new HttpError(409, "node_in_job", `this unit is in job #${n.job.id} (${n.job.kind}): no firmware install until it is over`, { jobId: n.job.id });
      const blocked = pendingBlock(n);
      if (blocked) throw blocked;
      if (callPath(ctx.agents, n) !== "signed") throw new HttpError(409, "node_unpaired", "installing an image needs signed management (HaLowRouter 1.10, paired)");
      const problems = imageProblemList(ctx.agents, n, img);
      if (problems.length) {
        throw new HttpError(409, problems[0]!.code, `${unitName(n)}: ${problems.map((p) => p.message).join("; ")}`, { problems: problems.map((p) => p.message) });
      }
      if (installingOn.has(n.id)) throw new HttpError(409, "conflict", "an image is being installed on this unit already");
      installingOn.add(n.id);
      const out = await whileInstalling(img.id, async () => {
        // its update state and boot now: idle, nothing on trial; a restart since shows as another boot id
        const f = await signedCall(ctx.db, ctx.ring, ctx.agents, n, { method: "GET", path: "/api/fwup", timeoutMs: 8_000 }, ctx.log);
        const fw = f.status === 200 ? parseFwup(f.json) : null;
        if (fw) await recordMgmt(ctx.db, n.id, { fwup: { ...fw, at: new Date().toISOString() } });
        if (fw?.state && fw.state !== "idle") throw new HttpError(409, "conflict", `the unit's updater is busy (${fw.state})`);
        if (fw?.pendingVerify) throw new HttpError(409, "node_pending_confirm", "the unit's firmware still waits for its verify: no install until it is kept or rolled back");
        const before = fw?.installed ?? n.fw;
        const boot = await bootNow(ctx.db, ctx.ring, ctx.agents, n, ctx.log);
        // the image is handed to the agent for this install only: dropped after it, whatever the unit answered
        const blobId = blobIdFor(img);
        const agents = new Set<string>();
        try {
          const r = await uploadImage(ctx, n, img, { confirmS, blobId, onAgent: async (d) => { agents.add(d); } });
          const refused = uploadRefusal(r);
          if (refused) throw refused;
          const p = await openFirmwarePending(ctx.db, n, me.id, img.version, confirmS, before, boot);
          return { pending: p, before };
        } finally {
          for (const d of agents) void dropBlob(ctx.agents, d, blobId);
        }
      }).finally(() => installingOn.delete(n.id));
      await audit(ctx.db, { userId: me.id, action: "node.fwup-image", targetType: "node", targetId: n.id, summary,
        details: { ...details, fwBefore: out.before, pending: out.pending?.id ?? null, ok: true }, ip: req.ip });
      void ctx.live.pushNodes([n.id]);
      return {
        message: `${unitName(n)} took the image of ${img.version}: it restarts into it, and keeps it once the server reads it back healthy ` +
          `(else it rolls back to ${out.before ?? "the version before"} by itself within ${Math.max(confirmS, 600)} s)`,
        pending: out.pending ? toPending(out.pending) : null,
        node: (await nodeSummary(ctx.db, n.id))!,
      };
    } catch (e) {
      await audit(ctx.db, { userId: me.id, action: "node.fwup-image", targetType: "node", targetId: n.id, summary: `${summary} (failed: ${errInfo(e).message})`,
        details: { ...details, ok: false, error: errInfo(e) }, ip: req.ip });
      throw e;
    }
  });
}
