/*
 * SQL migrations: api/migrations/NNN_name.sql, applied in order, each once, recorded in schema_migrations.
 * A file whose first line is "-- migrate:no-transaction" runs statement by statement outside a transaction
 * (TimescaleDB continuous aggregates require that); every other file runs in one transaction.
 */
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Db } from "./db.js";

export function splitStatements(sql: string): string[] {
  const out: string[] = [];
  let cur = "";
  let i = 0;
  let inStr = false;
  let dollar: string | null = null;
  while (i < sql.length) {
    const ch = sql[i]!;
    if (!inStr && !dollar && ch === "-" && sql[i + 1] === "-") {
      const nl = sql.indexOf("\n", i);
      i = nl < 0 ? sql.length : nl + 1;
      cur += "\n";
      continue;
    }
    if (!inStr && ch === "$") {
      const m = /^\$[a-zA-Z_]*\$/.exec(sql.slice(i));
      if (m) {
        if (dollar === m[0]) dollar = null;
        else if (!dollar) dollar = m[0];
        cur += m[0];
        i += m[0].length;
        continue;
      }
    }
    if (!dollar && ch === "'") inStr = !inStr;
    if (!inStr && !dollar && ch === ";") {
      if (cur.trim()) out.push(cur.trim());
      cur = "";
      i++;
      continue;
    }
    cur += ch;
    i++;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

export async function migrate(db: Db, dir: string, log: (msg: string) => void = () => {}): Promise<string[]> {
  await db.query(`CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`);
  // one server at a time
  const lock = await db.connect();
  try {
    await lock.query("SELECT pg_advisory_lock(727274)");
    const done = new Set((await lock.query("SELECT name FROM schema_migrations")).rows.map((r) => r.name as string));
    const files = (await readdir(dir)).filter((f) => /^\d+_.*\.sql$/.test(f)).sort();
    const applied: string[] = [];
    for (const f of files) {
      if (done.has(f)) continue;
      const sql = await readFile(join(dir, f), "utf8");
      const noTx = /^\s*--\s*migrate:no-transaction/.test(sql);
      log(`migration ${f}${noTx ? " (no transaction)" : ""}`);
      if (noTx) {
        for (const stmt of splitStatements(sql)) await lock.query(stmt);
        await lock.query("INSERT INTO schema_migrations (name) VALUES ($1)", [f]);
      } else {
        await lock.query("BEGIN");
        try {
          await lock.query(sql);
          await lock.query("INSERT INTO schema_migrations (name) VALUES ($1)", [f]);
          await lock.query("COMMIT");
        } catch (e) {
          await lock.query("ROLLBACK").catch(() => {});
          throw new Error(`migration ${f} failed: ${(e as Error).message}`);
        }
      }
      applied.push(f);
    }
    return applied;
  } finally {
    await lock.query("SELECT pg_advisory_unlock(727274)").catch(() => {});
    lock.release();
  }
}
