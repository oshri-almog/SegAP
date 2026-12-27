/* What every route needs. */
import type { AgentHub } from "./agents/hub.js";
import type { AppConfig } from "./config.js";
import type { KeyRing } from "./crypto.js";
import type { Db } from "./db.js";
import type { Ingestor } from "./ingest.js";
import type { LiveHub } from "./live.js";
import type { Confirmer } from "./services/confirmer.js";
import type { JobRunner } from "./services/jobs.js";
import type { RemotePoller } from "./services/poller.js";
import type { TailscaleService } from "./tailscale/service.js";

export interface Ctx {
  db: Db;
  cfg: AppConfig;
  ring: KeyRing;
  agents: AgentHub;
  live: LiveHub;
  ingest: Ingestor;
  poller?: RemotePoller;
  /** Moves the changes waiting for their confirm (services/confirmer.ts); absent in tests unless a test makes one. */
  confirmer?: Confirmer;
  /** Runs the jobs (network changes, templates in waves, rotations, rollouts: services/jobs.ts); absent in tests unless a test makes one. */
  jobs?: JobRunner;
  /** Admin -> Tailscale (tailscale/service.ts); absent: the /api/v1/tailscale routes answer 503. */
  tailscale?: TailscaleService;
  /** The clock of config sets and their schedules (services/configsets.ts, schedules.ts); tests inject one. Default: the system's. */
  now?: () => Date;
  /** One-time setup token while no user exists (printed to the log), else null. */
  setup: { token: string | null };
  log: {
    info(o: unknown, msg?: string): void;
    warn(o: unknown, msg?: string): void;
    error(o: unknown, msg?: string): void;
    /** Optional, so the test loggers that leave it out still fit. */
    debug?(o: unknown, msg?: string): void;
  };
}
