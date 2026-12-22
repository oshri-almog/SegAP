/* Errors as API.md describes them, and request helpers. */
import type { FastifyReply, FastifyRequest } from "fastify";
import pg from "pg";
import { z } from "zod";

export class HttpError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public details?: unknown,
  ) {
    super(message);
  }
}

export const badRequest = (message: string, details?: unknown) => new HttpError(400, "invalid", message, details);
export const notFound = (what = "not found") => new HttpError(404, "not_found", what);
export const forbidden = (message = "not allowed for your role") => new HttpError(403, "forbidden", message);
export const conflict = (message: string, details?: unknown) => new HttpError(409, "conflict", message, details);

/** Parses [data] with [schema] or throws a 400 listing the problems. */
export function parse<T extends z.ZodType>(schema: T, data: unknown): z.infer<T> {
  const r = schema.safeParse(data);
  if (!r.success) {
    const issues = r.error.issues.map((i) => ({ path: i.path.join("."), message: i.message }));
    throw badRequest(issues.map((i) => (i.path ? `${i.path}: ${i.message}` : i.message)).join("; "), issues);
  }
  return r.data;
}

/**
 * PostgreSQL refusals a client can cause (an id of something deleted meanwhile, a duplicate name, a value
 * of the wrong type) as API errors instead of 500; null for anything else.
 */
export function dbErrorToHttp(err: unknown): HttpError | null {
  if (!(err instanceof pg.DatabaseError)) return null;
  switch (err.code) {
    case "23503": return badRequest("unknown referenced item");
    case "23505": return conflict("that already exists");
    case "22P02": return badRequest("invalid input value");
    default: return null;
  }
}

export function sendError(reply: FastifyReply, e: HttpError) {
  const body: { error: { code: string; message: string; details?: unknown } } = { error: { code: e.code, message: e.message } };
  if (e.details !== undefined) body.error.details = e.details;
  return reply.status(e.status).send(body);
}

export const uuidSchema = z.string().uuid();
export function idParam(req: FastifyRequest, name = "id"): string {
  const v = (req.params as Record<string, string>)[name];
  if (!v || !uuidSchema.safeParse(v).success) throw notFound();
  return v;
}

/** Epoch ms or ISO string → Date; [fallback] when missing. */
export function parseTime(v: unknown, fallback: Date): Date {
  if (v === undefined || v === null || v === "") return fallback;
  const n = typeof v === "number" ? v : /^\d+$/.test(String(v)) ? Number(v) : NaN;
  const d = Number.isFinite(n) ? new Date(n) : new Date(String(v));
  if (Number.isNaN(d.getTime())) throw badRequest(`bad time: ${String(v)}`);
  return d;
}
