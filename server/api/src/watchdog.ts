/*
 * The server shares the tailscale container's network namespace (docker-compose.yml). When the container
 * runtime restarts that container (tailscaled or containerboot exited, an OOM kill), it gets a new namespace
 * and the server is left in the old one: no route to the database, nothing reaches it, yet the process runs
 * on. Compose's `depends_on.restart` covers only restarts Compose itself makes. So the server ends itself when
 * the database has been unreachable for minutes: its restart policy starts it again inside the current
 * namespace (and a server that cannot reach its database is of no use anyway). The package (MGMT_INSTALL=deb) has no
 * such namespace; there the restart by systemd also starts a database that ended and wasn't started again.
 */

export interface DbWatchdogOptions {
  /** One database round trip (e.g. SELECT 1). */
  check: () => Promise<unknown>;
  /** How often to check. */
  everyMs: number;
  /** A check that has not answered after this long counts as failed (a dead connection can hang for minutes). */
  timeoutMs: number;
  /** Unreachable for this long → [onDead]. */
  maxDownMs: number;
  /** Called once, when the database has been unreachable for [maxDownMs] (main.ts: log and exit). */
  onDead: (downMs: number, err: unknown) => void;
  log: { warn(o: unknown, msg?: string): void; info(o: unknown, msg?: string): void };
  now?: () => number;
}

/** Rejects when [p] has not settled after [ms]. */
function within<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer from the database within ${ms} ms`)), ms);
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

export class DbWatchdog {
  private downSince: number | null = null;
  private busy = false;
  private dead = false;
  private timer: NodeJS.Timeout | null = null;

  constructor(private o: DbWatchdogOptions) {}

  start() {
    this.timer = setInterval(() => void this.tick(), this.o.everyMs);
    this.timer.unref();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** One check. Returns whether the database answered (null: skipped, a check still runs or it gave up). */
  async tick(): Promise<boolean | null> {
    if (this.busy || this.dead) return null;
    this.busy = true;
    const now = this.o.now ?? Date.now;
    try {
      await within(Promise.resolve().then(this.o.check), this.o.timeoutMs);
      if (this.downSince !== null) this.o.log.info({ downS: Math.round((now() - this.downSince) / 1000) }, "the database answers again");
      this.downSince = null;
      return true;
    } catch (err) {
      const t = now();
      this.downSince ??= t;
      const down = t - this.downSince;
      if (down >= this.o.maxDownMs) {
        this.dead = true;
        this.stop();
        this.o.onDead(down, err);
      } else {
        this.o.log.warn({ err, downS: Math.round(down / 1000) }, "the database does not answer");
      }
      return false;
    } finally {
      this.busy = false;
    }
  }
}
