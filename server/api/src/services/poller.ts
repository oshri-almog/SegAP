/*
 * Polls the status of units beyond the phones' USB boards (GET /api/status through the phone), so their GPS
 * position, battery, temperature and factory MAC are known: the phones forward /api/status only for the RC32
 * on their USB, and the network-wide /api/clients carries no positions.
 * A paired unit with signed management (HaLowRouter 1.9) is polled signed; one that has it but is not paired yet
 * answers only the open GET /api/mgmt (its pairing state and parent-pairing window); older firmware answers only with
 * remote admin on. Units that refuse are retried rarely.
 * A paired unit's new address from a clients list is checked (a signed GET /api/mgmt there) before it is used.
 * Also asks a USB board for its status while a login is pending for it (saved with apply=0): once it has
 * restarted with that login, the call switches the server and the phone to it (nodeHttp).
 */
import type { AgentHub } from "../agents/hub.js";
import type { KeyRing } from "../crypto.js";
import { exec, many, type Db } from "../db.js";
import type { Ingestor } from "../ingest.js";
import { nodeHttp } from "./configs.js";
import { keyMismatch, mgmtCapable } from "./manage.js";
import { readMgmt, routeOf, routeSigns, signedCall, verifyCandidate } from "./mgmt.js";
import { NODE_SELECT, REPORT_WINDOW_SQL, type NodeRow } from "./nodes.js";

const NORMAL_MS = 60_000;
const WATCHED_MS = 15_000;
/** After a refusal (403/401) or an error, wait this long before trying the unit again. */
const BACKOFF_MS = 10 * 60_000;
/**
 * After an answer from another unit (the hostname or MAC does not match the node), wait this long: short, as a
 * rename shows up this way until the network list brings the new name.
 */
const MISMATCH_BACKOFF_MS = 2 * 60_000;
/** A unit with signed management that is not paired: its open GET /api/mgmt this often (its parent-pairing window shows). */
const MGMT_PROBE_MS = 60_000;
/** A paired unit's candidate address is checked at most this often. */
const CANDIDATE_MS = 15_000;

export class RemotePoller {
  private timer: NodeJS.Timeout | null = null;
  private lastPoll = new Map<string, number>();
  /**
   * Until when a unit is not asked through a phone, by `<node id> <phone id>`: a refusal or an error answered
   * through one phone (one that is not approved gets no login, so a unit asking for one refuses it) says nothing
   * about the unit through another phone that takes its route later.
   */
  private backoffUntil = new Map<string, number>();
  private running = false;

  constructor(private db: Db, private ring: KeyRing, private agents: AgentHub, private ingest: Ingestor,
    private onUpdate: (nodeIds: string[]) => void, private log: { warn(o: unknown, m?: string): void }) {}

  start() {
    this.timer = setInterval(() => void this.pollOnce().catch((e) => this.log.warn({ err: e }, "remote poll failed")), 5_000);
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
  }

  /** One pass: every due unit that a connected phone reaches by IP. Returns the ids polled successfully. */
  async pollOnce(force = false): Promise<string[]> {
    if (this.running) return [];
    this.running = true;
    try {
      const online = this.agents.onlineIds();
      if (!online.length) return [];
      const rows = await many<NodeRow>(this.db,
        `${NODE_SELECT} WHERE (n.via_device_id = ANY($1::uuid[])
            AND ((n.via_serial IS NULL AND n.ip IS NOT NULL AND n.last_seen_at > now() - greatest(interval '10 minutes', ${REPORT_WINDOW_SQL}))
                 OR (n.via_serial IS NOT NULL AND n.pending_credentials_enc IS NOT NULL)))
            OR (n.ip_candidate IS NOT NULL AND n.mgmt_key_enc IS NOT NULL AND n.ip_candidate_via = ANY($1::uuid[]))`, [online]);
      const now = Date.now();
      const done: string[] = [];
      for (const n of rows) {
        if (n.ip_candidate && n.mgmt_key_enc && (force || now - (this.lastPoll.get(`c:${n.id}`) ?? 0) >= CANDIDATE_MS)) {
          this.lastPoll.set(`c:${n.id}`, now);
          if (await verifyCandidate(this.db, this.ring, this.agents, n, this.log).catch(() => false)) done.push(n.id);
          continue;
        }
        if (!n.via_device_id || !online.includes(n.via_device_id)) continue;
        const every = this.agents.isWatched(n.via_device_id!) ? WATCHED_MS : NORMAL_MS;
        const backoffKey = `${n.id} ${n.via_device_id}`;
        if (!force && (now < (this.backoffUntil.get(backoffKey) ?? 0) || now - (this.lastPoll.get(n.id) ?? 0) < every)) continue;
        const usb = !!n.via_serial;
        if (usb && !n.via_approved) continue;
        this.lastPoll.set(n.id, now);
        try {
          if (!usb && mgmtCapable(n)) {
            const route = routeOf(n);
            if (n.mgmt_key_enc && !keyMismatch(n) && routeSigns(this.agents, route)) {
              // paired: the status over the signed path (its answer is the unit's, signed)
              const r = await signedCall(this.db, this.ring, this.agents, n, { method: "GET", path: "/api/status", timeoutMs: 8_000 }, this.log);
              if (r.status !== 200 || !r.json || typeof r.json !== "object") {
                this.log.warn({ nodeId: n.id, status: r.status }, "a unit's signed status poll got no status: tried again in 10 minutes");
                this.backoffUntil.set(backoffKey, now + BACKOFF_MS);
                continue;
              }
              const raw = r.json as Record<string, unknown>;
              const applied = await this.ingest.enqueue(n.via_device_id!, () => this.ingest.remoteStatus(n.id, n.via_device_id!, raw, new Date(), true));
              if (applied) done.push(n.id);
              continue;
            }
            // not paired yet (or by another key): the open management endpoint, then Basic only while remote admin works
            const m = await readMgmt(this.db, this.agents, n, route, null).catch(() => null);
            if (m) done.push(n.id);
            if (!n.manageable) {
              this.backoffUntil.set(backoffKey, now + (m ? MGMT_PROBE_MS : BACKOFF_MS));
              continue;
            }
          }
          const res = await nodeHttp(this.agents, this.ring, n, { method: "GET", path: "/api/status", timeoutMs: 8_000 },
            { db: this.db, log: this.log });
          // a USB board's status comes with its phone's telemetry: this call was only for its pending login
          if (usb) {
            if (res.status === 401) this.backoffUntil.set(backoffKey, now + BACKOFF_MS);
            continue;
          }
          if (res.status === 403 || res.status === 401) {
            this.backoffUntil.set(backoffKey, now + BACKOFF_MS);
            if (n.manageable) await exec(this.db, "UPDATE nodes SET manageable = false WHERE id = $1", [n.id]);
            continue;
          }
          if (res.status !== 200 || !res.body) {
            this.backoffUntil.set(backoffKey, now + BACKOFF_MS);
            continue;
          }
          const raw = JSON.parse(res.body) as Record<string, unknown>;
          const applied = await this.ingest.enqueue(n.via_device_id!, () => this.ingest.remoteStatus(n.id, n.via_device_id!, raw, new Date()));
          if (!applied) {
            // another unit answers at that address now (or the answer is not a status): not this node's news
            this.backoffUntil.set(backoffKey, now + MISMATCH_BACKOFF_MS);
            continue;
          }
          done.push(n.id);
        } catch (e) {
          this.log.warn({ nodeId: n.id, err: e instanceof Error ? e.message : String(e) }, "a unit's status poll failed: tried again in 10 minutes");
          this.backoffUntil.set(backoffKey, now + BACKOFF_MS);
        }
      }
      if (done.length) this.onUpdate(done);
      return done;
    } finally {
      this.running = false;
    }
  }
}
