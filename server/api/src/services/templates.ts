/*
 * Saved templates (S15): partial HaLowRouter configurations by key path that a template job applies to chosen units in
 * waves (services/jobs.ts). A template may not set a HaLow network's keys (a network job changes those, every station
 * with its AP), nor what must differ per unit (the hostname; the admin and rescue AP passwords: a rotation job makes
 * one per unit). The secrets it may carry (the Wi-Fi uplink password, the LoRa link key) are kept encrypted like the
 * other node secrets and shown masked.
 */
import { leafPaths, SECRET_MASK, sendablePath, setPath, templatePathProblem, TEMPLATE_SECRET_PATHS, type NodeTemplate } from "@segap/shared";
import { decryptSecrets, encryptSecrets, maskSecrets, unmaskSecrets, type KeyRing, type SecretPath } from "../crypto.js";
import { iso, many, one, type Queryable } from "../db.js";
import { badRequest } from "../http.js";

type J = Record<string, unknown>;

const PATHS: SecretPath[] = TEMPLATE_SECRET_PATHS.map((p) => p.split("."));

interface TemplateRow {
  id: string;
  name: string;
  description: string | null;
  config: J;
  paths: string[];
  user_id: string | null;
  username: string | null;
  created_at: Date;
  updated_at: Date;
}

const SELECT = "SELECT t.*, u.username FROM node_templates t LEFT JOIN users u ON u.id = t.user_id";

const toTemplate = (r: TemplateRow): NodeTemplate => ({
  id: r.id, name: r.name, description: r.description, config: maskSecrets(r.config, PATHS) as J, paths: r.paths ?? [],
  createdAt: iso(r.created_at)!, updatedAt: iso(r.updated_at)!, user: r.user_id ? { id: r.user_id, username: r.username ?? "?" } : null,
});

/** Why [config] cannot be a template (each "<path>: <why>"), or []. */
export function templateProblems(config: J): string[] {
  const out: string[] = [];
  const leaves = [...leafPaths(config).keys()];
  if (!leaves.length) out.push("the template sets nothing");
  for (const p of leaves) {
    const why = templatePathProblem(p) ?? (sendablePath(p) ? null : "never sent to a unit");
    if (why) out.push(`${p}: ${why}`);
  }
  return out;
}

export async function listTemplates(db: Queryable): Promise<NodeTemplate[]> {
  return (await many<TemplateRow>(db, `${SELECT} ORDER BY lower(t.name)`)).map(toTemplate);
}

export async function getTemplate(db: Queryable, id: string): Promise<NodeTemplate | null> {
  const r = await one<TemplateRow>(db, `${SELECT} WHERE t.id = $1`, [id]);
  return r ? toTemplate(r) : null;
}

/** The template with its secrets in clear (for a job), or null. */
export async function templateClear(db: Queryable, ring: KeyRing, id: string): Promise<{ id: string; name: string; config: J; paths: string[] } | null> {
  const r = await one<TemplateRow>(db, `${SELECT} WHERE t.id = $1`, [id]);
  return r ? { id: r.id, name: r.name, config: decryptSecrets(ring, r.config, PATHS) as J, paths: r.paths ?? [] } : null;
}

/** Creates or replaces a template ([id] given: replaces; masked secrets keep the stored ones). */
export async function saveTemplate(db: Queryable, ring: KeyRing, body: { name: string; description?: string | null; config: J }, userId: string, id?: string): Promise<NodeTemplate> {
  // nested form: a dotted key is the same setting, and the secrets' paths only see nested ones
  let config: J = {};
  for (const [path, v] of leafPaths(body.config)) setPath(config, path, v);
  if (id) {
    const prev = await templateClear(db, ring, id);
    if (!prev) throw badRequest("no such template");
    config = unmaskSecrets(config, prev.config, PATHS) as J;
  } else if (JSON.stringify(config).includes(SECRET_MASK)) {
    throw badRequest("a new template has no stored secret to keep: type the value");
  }
  const problems = templateProblems(config);
  if (problems.length) throw badRequest(`the template can't set: ${problems.join("; ")}`, problems);
  const paths = [...leafPaths(config).keys()].sort();
  const enc = JSON.stringify(encryptSecrets(ring, config, PATHS));
  const row = id
    ? await one<{ id: string }>(db, `UPDATE node_templates SET name = $2, description = $3, config = $4, paths = $5, user_id = $6, updated_at = now() WHERE id = $1 RETURNING id`,
      [id, body.name.trim(), body.description ?? null, enc, paths, userId])
    : await one<{ id: string }>(db, `INSERT INTO node_templates (name, description, config, paths, user_id) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [body.name.trim(), body.description ?? null, enc, paths, userId]);
  return (await getTemplate(db, row!.id))!;
}
