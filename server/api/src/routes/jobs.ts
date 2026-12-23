/*
 * Jobs (network changes, templates in waves, rotation, firmware rollouts) and saved templates: API.md "Jobs". The routes
 * check the role and parse; services/jobs.ts plans, starts and runs the jobs.
 */
import type { FastifyInstance } from "fastify";
import {
  firmwareJobSchema, firmwarePlanSchema, jobCancelSchema, jobListQuerySchema, networkJobSchema, rotateJobSchema, templateBodySchema, templateJobSchema,
  type FirmwarePlan, type JobCreated, type NetworkJobPlan,
} from "@segap/shared";
import { audit } from "../audit.js";
import { requireRole } from "../auth.js";
import type { Ctx } from "../context.js";
import { exec, one } from "../db.js";
import { conflict, idParam, notFound, parse } from "../http.js";
import {
  cancelJob, createFirmwareJob, createNetworkJob, createRotateJob, createTemplateJob, getJob, listJobs, planFirmware, planNetwork,
} from "../services/jobs.js";
import { getTemplate, listTemplates, saveTemplate } from "../services/templates.js";

export function jobRoutes(app: FastifyInstance, ctx: Ctx) {
  const c = () => ({ db: ctx.db, ring: ctx.ring, agents: ctx.agents, log: ctx.log, live: ctx.live });
  const jobId = (raw: unknown) => {
    const id = String((raw as { id?: string }).id ?? "");
    if (!/^\d{1,18}$/.test(id)) throw notFound("no such job");
    return id;
  };
  const created = async (id: string): Promise<JobCreated> => {
    ctx.jobs?.kick();
    return { job: (await getJob(ctx.db, id))! };
  };

  app.get("/api/v1/jobs", async (req) => {
    requireRole(req, "viewer");
    return { jobs: await listJobs(ctx.db, parse(jobListQuerySchema, req.query)) };
  });

  app.get("/api/v1/jobs/:id", async (req) => {
    requireRole(req, "viewer");
    const job = await getJob(ctx.db, jobId(req.params));
    if (!job) throw notFound("no such job");
    return { job };
  });

  /** What a network job would do: the AP, every station it lists, the problems and timers. Nothing is saved. */
  app.post("/api/v1/jobs/network/plan", async (req): Promise<NetworkJobPlan> => {
    requireRole(req, "operator");
    return (await planNetwork(c(), parse(networkJobSchema, req.body))).plan;
  });

  app.post("/api/v1/jobs/network", async (req) => {
    const me = requireRole(req, "operator");
    return created(await createNetworkJob(c(), parse(networkJobSchema, req.body), me.id));
  });

  app.post("/api/v1/jobs/template", async (req) => {
    const me = requireRole(req, "operator");
    return created(await createTemplateJob(c(), parse(templateJobSchema, req.body), me.id));
  });

  /** New random admin / rescue AP passwords per unit: admins only (the server keeps them; only admins see secrets). */
  app.post("/api/v1/jobs/rotate", async (req) => {
    const me = requireRole(req, "admin");
    return created(await createRotateJob(c(), parse(rotateJobSchema, req.body), me.id));
  });

  app.post("/api/v1/jobs/firmware/plan", async (req): Promise<FirmwarePlan> => {
    requireRole(req, "operator");
    const b = parse(firmwarePlanSchema, req.body);
    return planFirmware(c(), b.nodeIds, b.version);
  });

  app.post("/api/v1/jobs/firmware", async (req) => {
    const me = requireRole(req, "operator");
    return created(await createFirmwareJob(c(), parse(firmwareJobSchema, req.body), me.id));
  });

  app.post("/api/v1/jobs/:id/cancel", async (req) => {
    const me = requireRole(req, "operator");
    const id = jobId(req.params);
    const b = parse(jobCancelSchema, req.body ?? {});
    await cancelJob(c(), id, me.id, b.reason);
    ctx.jobs?.kick();
    return { job: await getJob(ctx.db, id) };
  });

  /* ---------------------------------------------------------------- templates */

  app.get("/api/v1/templates", async (req) => {
    requireRole(req, "viewer");
    return { templates: await listTemplates(ctx.db) };
  });

  app.get("/api/v1/templates/:id", async (req) => {
    requireRole(req, "viewer");
    const t = await getTemplate(ctx.db, idParam(req));
    if (!t) throw notFound("no such template");
    return { template: t };
  });

  app.post("/api/v1/templates", async (req) => {
    const me = requireRole(req, "operator");
    const b = parse(templateBodySchema, req.body);
    const t = await saveTemplate(ctx.db, ctx.ring, b, me.id);
    await audit(ctx.db, { userId: me.id, action: "template.create", targetType: "template", targetId: t.id, summary: `created template ${t.name}`,
      details: { paths: t.paths }, ip: req.ip });
    return { template: t };
  });

  app.put("/api/v1/templates/:id", async (req) => {
    const me = requireRole(req, "operator");
    const id = idParam(req);
    if (!(await getTemplate(ctx.db, id))) throw notFound("no such template");
    const t = await saveTemplate(ctx.db, ctx.ring, parse(templateBodySchema, req.body), me.id, id);
    await audit(ctx.db, { userId: me.id, action: "template.update", targetType: "template", targetId: t.id, summary: `changed template ${t.name}`,
      details: { paths: t.paths }, ip: req.ip });
    return { template: t };
  });

  app.delete("/api/v1/templates/:id", async (req) => {
    const me = requireRole(req, "operator");
    const id = idParam(req);
    const t = await getTemplate(ctx.db, id);
    if (!t) throw notFound("no such template");
    const busy = await one<{ id: string }>(ctx.db, "SELECT id::text AS id FROM node_jobs WHERE template_id = $1 AND state = 'running' LIMIT 1", [id]);
    if (busy) throw conflict(`job #${busy.id} is applying this template: wait until it is over`);
    await exec(ctx.db, "DELETE FROM node_templates WHERE id = $1", [id]);
    await audit(ctx.db, { userId: me.id, action: "template.delete", targetType: "template", targetId: id, summary: `deleted template ${t.name}`, ip: req.ip });
    return {};
  });
}
