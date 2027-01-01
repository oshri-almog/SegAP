/* PostgreSQL access: a pool and small typed helpers over parameterised SQL. */
import { createHash } from "node:crypto";
import pg from "pg";

// timestamptz as Date, bigint (int8) as number when safe, numeric left as string
pg.types.setTypeParser(20, (v) => {
  const n = Number(v);
  return Number.isSafeInteger(n) ? n : v;
});

export type Db = pg.Pool;
export type Queryable = pg.Pool | pg.PoolClient;

/**
 * A pool. An idle connection that breaks (PostgreSQL restarting, a terminated backend, a network reset) makes
 * the pool emit "error"; with no listener that would end the process, so [onError] gets it instead (the pool
 * has already dropped the broken connection).
 */
export function createPool(url: string, onError: (err: Error) => void = (err) => console.warn("idle database connection lost:", err.message),
  opts: Pick<pg.PoolConfig, "max" | "connectionTimeoutMillis"> = {}): Db {
  const pool = new pg.Pool({ connectionString: url, max: 15, idleTimeoutMillis: 30_000, ...opts });
  pool.on("error", onError);
  return pool;
}

export async function many<T>(db: Queryable, text: string, params: unknown[] = []): Promise<T[]> {
  const r = await db.query(text, params as unknown[]);
  return r.rows as T[];
}

export async function one<T>(db: Queryable, text: string, params: unknown[] = []): Promise<T | null> {
  const r = await db.query(text, params as unknown[]);
  return (r.rows[0] as T | undefined) ?? null;
}

const statementNames = new Map<string, string>();

/**
 * As [one], with the statement prepared once per connection. For a large one that runs with every report and that
 * PostgreSQL plans longer than it runs (on a small board 123 ms against 2 ms). [text] must be the same every time.
 */
export async function onePrepared<T>(db: Queryable, text: string, params: unknown[] = []): Promise<T | null> {
  let name = statementNames.get(text);
  if (!name) statementNames.set(text, name = `segap_${createHash("sha256").update(text).digest("hex").slice(0, 16)}`);
  const r = await db.query({ name, text, values: params });
  return (r.rows[0] as T | undefined) ?? null;
}

export async function exec(db: Queryable, text: string, params: unknown[] = []): Promise<number> {
  const r = await db.query(text, params as unknown[]);
  return r.rowCount ?? 0;
}

/** Runs [fn] in a transaction. */
export async function tx<T>(db: Db, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await db.connect();
  try {
    await c.query("BEGIN");
    const out = await fn(c);
    await c.query("COMMIT");
    return out;
  } catch (e) {
    await c.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

/** A geography point for parameters: use as `ST_SetSRID(ST_MakePoint($n, $m), 4326)::geography`. */
export const POINT_SQL = (lonParam: number, latParam: number) =>
  `ST_SetSRID(ST_MakePoint($${lonParam}::float8, $${latParam}::float8), 4326)::geography`;

export function iso(d: Date | string | null | undefined): string | null {
  if (d == null) return null;
  return (d instanceof Date ? d : new Date(d)).toISOString();
}
