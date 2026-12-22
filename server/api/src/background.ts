/*
 * Work nobody awaits must never become an unhandled rejection (Node ends the process on one by default), and
 * the process-level backstops for anything that slips through.
 */

export interface BgLog {
  warn(o: unknown, msg?: string): void;
  error(o: unknown, msg?: string): void;
}

/** Runs [p] without waiting for it: a rejection is logged as [what], never left unhandled. */
export function background(log: Pick<BgLog, "warn">, what: string, p: Promise<unknown>, extra: Record<string, unknown> = {}): void {
  p.catch((err: unknown) => log.warn({ err, ...extra }, what));
}

/** Network errors that end one connection, not the server. */
const TRANSIENT_CODES = new Set([
  "ECONNRESET", "EPIPE", "ETIMEDOUT", "ECONNREFUSED", "ECONNABORTED", "ENOTCONN", "EHOSTUNREACH", "ENETUNREACH", "ENETDOWN",
  "EAI_AGAIN", "ERR_STREAM_DESTROYED", "ERR_STREAM_WRITE_AFTER_END", "ERR_STREAM_PREMATURE_CLOSE",
  // PostgreSQL: the server shut down or restarts (57P01-03); class 08 is a lost connection
  "57P01", "57P02", "57P03",
]);

/**
 * Whether an uncaught exception leaves the process in an unknown state, so it should exit (Docker restarts
 * it). A lost network or database connection does not: the server logs it and goes on.
 */
export function isFatal(err: unknown): boolean {
  if (!err || typeof err !== "object") return true;
  const code = (err as { code?: unknown }).code;
  if (typeof code === "string" && (TRANSIENT_CODES.has(code) || /^08[0-9A-Z]{3}$/.test(code))) return false;
  const message = (err as { message?: unknown }).message;
  if (typeof message === "string" && /^Connection terminated( unexpectedly)?$/.test(message)) return false;
  return true;
}

/**
 * Backstops: an unhandled rejection is logged and the server goes on; an uncaught exception is logged and
 * ends the process only when it is fatal ([isFatal]).
 */
export function installProcessHandlers(log: () => BgLog, exit: (code: number) => void = (c) => process.exit(c),
  proc: Pick<NodeJS.EventEmitter, "on"> = process) {
  proc.on("unhandledRejection", (reason: unknown) => {
    log().error({ err: reason }, "unhandled promise rejection (ignored)");
  });
  proc.on("uncaughtException", (err: unknown, origin: unknown) => {
    if (isFatal(err)) {
      log().error({ err, origin }, "uncaught exception: exiting");
      exit(1);
    } else {
      log().warn({ err, origin }, "uncaught connection error (ignored)");
    }
  });
}
