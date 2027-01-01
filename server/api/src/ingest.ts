/*
 * Telemetry ingestion: a `tel` becomes the device's latest snapshot (live ones only), sample rows in the
 * hypertables, and nodes/links derived from the boards' raw /api/status and /api/clients.
 */
import type { PhoneTelemetry, Rc32Telemetry, SegmentTelemetry, Tel } from "@segap/shared";
import { exec, many, one, onePrepared, POINT_SQL, type Db, type Queryable } from "./db.js";
import { endDevices, gpsPosition, halowRole, normMac, parseClients, parseStatus, unitDetails, unitLinks, type BoardStatus,
  type ClientsUnit } from "./halow.js";
import { firstPhoneApproved, keepsRouteSql, mayIdentifySql, RECORD_REACH_SQL, REPORT_WINDOW_SQL, routeRefusedSql, samplePositionSql, sameUnit,
  unapprovedOf, withUnit } from "./services/nodes.js";
import { statusMgmtParams, statusMgmtSet } from "./services/manage.js";

export interface IngestResult {
  nodeIds: Set<string>;
  /** An ESP32 device's networks have other subnets on its further radios than in the report before (the access policy names them). */
  segmentsMoved?: boolean;
}

/** Telemetry times are the phone's clock: accept ±10 min of skew for live ones, else use the server's. */
function sampleTime(t: number, live: boolean): Date {
  const now = Date.now();
  if (live && Math.abs(t - now) > 10 * 60_000) return new Date(now);
  if (!live && (t > now + 10 * 60_000 || t < now - 40 * 24 * 3600_000)) return new Date(NaN);
  return new Date(t);
}

/** A unit's own position, passed on by another's clients list, is used up to this age. */
const SHARED_FIX_MAX_S = 120;
/** Positions from the phone that are older than this are not used for a node on its USB. */
const PHONE_FIX_MAX_AGE_MS = 5 * 60_000;
/** One link sample per link per this window when several boards or phones report the same network. */
const LINK_DEDUPE_MS = 4_000;
/** A board answer older than this (relative to its report) is not used for new readings. */
const STALE_MS = 3 * 60_000;

/** SQL for a point from two float8 parameters (latitude, longitude), NULL when they are null. */
const optPoint = (latParam: number, lonParam: number) =>
  `CASE WHEN $${latParam}::float8 IS NULL THEN NULL ELSE ${POINT_SQL(lonParam, latParam)} END`;

/**
 * SET items of an UPDATE of `nodes n` for the identity a board's own status gives its node: factory MAC
 * $[fm] (set once, when no other node has it) and HaLow MAC $[hm]. Written only when phone $[dev] may set them
 * (mayIdentifySql: approved for the unit, or no phone is yet), else left as they are, so that a phone that is not
 * approved cannot make the unit's own status stop matching it (sameUnit) or split it into a new node.
 */
const boardIdentitySet = (fm: number, hm: number, dev: number) => {
  const may = mayIdentifySql("n", `$${dev}::uuid`);
  return `factory_mac = CASE WHEN n.factory_mac IS NULL AND $${fm}::text IS NOT NULL AND ${may}
                              AND NOT EXISTS (SELECT 1 FROM nodes o WHERE o.factory_mac = $${fm}::text AND o.id <> n.id)
                         THEN $${fm}::text ELSE n.factory_mac END,
          halow_mac = CASE WHEN ${may} THEN coalesce($${hm}::text, n.halow_mac) ELSE n.halow_mac END`;
};

/**
 * SQL for where the RC32 on the phone's USB ($[node]) was when a buffered item was recorded, from the item
 * itself (never the node's current position): its own GPS fix, else its fixed position, else the phone's
 * location. Parameters: [node], then GPS lat/lon at [gps], phone lat/lon at [phone].
 */
const itemPositionSql = (node: number, gps: number, phone: number) =>
  `coalesce(${optPoint(gps, gps + 1)}, (SELECT fixed_position FROM nodes WHERE id = $${node}), ${optPoint(phone, phone + 1)})`;

/** Which network has which subnet where: what else a report says of its segments (devices, channels) doesn't count. */
const subnetsKey = (s: SegmentTelemetry[] | null | undefined) =>
  (Array.isArray(s) ? s : []).map((x) => `${x.group} ${x.on} ${x.cidr}`).sort().join("\n");

export class Ingestor {
  /** Last link sample time per link key (in memory: duplicates across reports of the same tick). */
  private lastLink = new Map<string, number>();
  /** Serialises ingestion per device. */
  private queues = new Map<string, Promise<unknown>>();

  constructor(private db: Db) {}

  /** Queues [fn] behind the device's earlier ingestion. */
  enqueue<T>(deviceId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.queues.get(deviceId) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    this.queues.set(deviceId, next.catch(() => {}));
    return next;
  }

  async ingest(deviceId: string, tel: Omit<Tel, "t">, live: boolean): Promise<IngestResult> {
    const t = sampleTime(tel.time, live);
    const out: IngestResult = { nodeIds: new Set() };
    if (Number.isNaN(t.getTime())) return out;
    const db = this.db;

    if (!live) {
      // buffered while offline: skip what is already stored (a resend after a broken upload)
      const dup = await one(db, "SELECT 1 FROM phone_samples WHERE device_id = $1 AND time = $2 LIMIT 1", [deviceId, t]);
      if (dup) return out;
    }

    const phone = tel.phone;
    const loc = phone.location && (!phone.location.time || Math.abs(t.getTime() - phone.location.time) < PHONE_FIX_MAX_AGE_MS)
      ? phone.location : null;
    await this.phoneSample(db, deviceId, t, phone, loc);

    const usbNodeIds: string[] = [];
    // the phone's clock → the server's (sampleTime may have replaced a skewed time)
    const skewMs = t.getTime() - tel.time;
    for (const r of tel.rc32) {
      const id = await this.board(db, deviceId, t, skewMs, r, loc, live, out);
      if (id) usbNodeIds.push(id);
    }

    if (live) {
      if (tel.router?.segments) {
        const before = await one<{ s: SegmentTelemetry[] | null }>(db, "SELECT last_tel->'router'->'segments' AS s FROM devices WHERE id = $1", [deviceId]);
        out.segmentsMoved = subnetsKey(before?.s) !== subnetsKey(tel.router.segments);
      }
      await exec(db,
        `UPDATE devices SET last_tel = $2, last_tel_at = $3, last_seen_at = now(), config_rev = coalesce($4, config_rev),
                location = CASE WHEN $5::float8 IS NULL THEN location ELSE ${POINT_SQL(6, 5)} END,
                location_acc = CASE WHEN $5::float8 IS NULL THEN location_acc ELSE $7 END,
                location_at = CASE WHEN $5::float8 IS NULL THEN location_at ELSE $3 END,
                location_source = CASE WHEN $5::float8 IS NULL THEN location_source ELSE $8 END,
                location_from = CASE WHEN $5::float8 IS NULL THEN location_from ELSE $9 END
          WHERE id = $1`,
        // a router's own parts (P5) only when it sends them (undefined keys are left out of the JSON); never a node's
        // login link: whoever has it puts the node in their own tailnet (tsnodes.ts keeps it in memory, for admins)
        [deviceId, JSON.stringify({ time: tel.time, phone: tel.phone, rc32: tel.rc32, router: tel.router ?? undefined,
          uplinks: tel.uplinks ?? undefined, ts: tel.ts?.map(({ authUrl: _link, ...n }) => n), acl: tel.acl ?? undefined }), t, phone.configRev ?? null,
          loc?.lat ?? null, loc?.lon ?? null, loc?.accM ?? null, loc?.source ?? null, loc?.from ?? null]);
      // boards no longer on this phone's USB: their route stays with this phone, now by IP. One statement outside
      // the units' transactions (withUnit; the report does not name these units): it waits for each row like any
      // UPDATE and checks the route is still this phone's on the row as it then is
      const gone = await many<{ id: string }>(db,
        `UPDATE nodes SET via_serial = NULL WHERE via_device_id = $1 AND via_serial IS NOT NULL AND NOT (id = ANY($2::uuid[]))
         RETURNING id`, [deviceId, usbNodeIds]);
      for (const g of gone) out.nodeIds.add(g.id);
    }
    return out;
  }

  private async phoneSample(db: Queryable, deviceId: string, t: Date, p: PhoneTelemetry, loc: PhoneTelemetry["location"]) {
    const clients = p.clients ?? [];
    const rx = clients.reduce((s, c) => s + (c.uploadRate ?? 0), 0);
    const tx = clients.reduce((s, c) => s + (c.downloadRate ?? 0), 0);
    await exec(db,
      `INSERT INTO phone_samples (time, device_id, engine_state, clients, rx_bps, tx_bps, battery_pct, battery_temp, charging, location)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, CASE WHEN $10::float8 IS NULL THEN NULL ELSE ${POINT_SQL(11, 10)} END)`,
      [t, deviceId, p.engine?.state ?? null, clients.length, rx, tx, p.battery?.pct ?? null, p.battery?.tempC ?? null,
        p.battery?.charging ?? null, loc?.lat ?? null, loc?.lon ?? null]);
    if (clients.length) {
      const cols = ["time", "device_id", "mac", "group_id", "rssi", "down_kbps", "up_kbps", "rx_bytes", "tx_bytes"];
      const values: unknown[] = [];
      const rows = clients.slice(0, 256).map((c, i) => {
        values.push(t, deviceId, c.mac.toUpperCase(), c.groupId ?? null, c.rssi ?? null, c.linkDownKbps ?? null, c.linkUpKbps ?? null,
          c.uploadBytes ?? null, c.downloadBytes ?? null);
        return `(${cols.map((_, j) => `$${i * cols.length + j + 1}`).join(",")})`;
      });
      await exec(db, `INSERT INTO client_samples (${cols.join(",")}) VALUES ${rows.join(",")}`, values);
    }
  }

  /**
   * One RC32 entry: its own node (from status) and its network (from clients). Returns the board's node id.
   * Each unit it names is found (or created) and written in a transaction of its own ([withUnit]): what this
   * report says about the unit's route, approval, reach, identity and status is decided on, and written over,
   * what every report of the unit that came first committed.
   */
  private async board(db: Queryable, deviceId: string, t: Date, skewMs: number, r: Rc32Telemetry, loc: PhoneTelemetry["location"],
    live: boolean, out: IngestResult): Promise<string | null> {
    // When the board's answers came: after a failed poll the phone re-sends its last answer, which is not news.
    const at = (v: number | null | undefined) => (v ? new Date(Math.min(v + skewMs, t.getTime())) : t);
    const statusT = at(r.statusAt);
    const clientsT = at(r.clientsAt);
    const st = parseStatus(r.status);
    const statusStale = t.getTime() - statusT.getTime() > STALE_MS;
    let selfId: string | null = null;
    // the units this report is refused: nothing it says about them is used. Live: routeRefusedSql. Buffered: the
    // phone is not approved for the unit while another phone is (unapprovedOf)
    const refused = new Set<string>();
    if (st?.hostname) {
      // the board on this phone's USB takes the unit's route, except while a phone approved for the unit is online
      // and reaches it and this one is not approved (any phone can repeat a unit's MACs and name): then nothing
      // this phone reports for the board is used
      const self = await withUnit(this.db, { factoryMac: st.factoryMac, halowMac: st.halow.mac, hostname: st.hostname }, deviceId,
        (c, id) => this.updateBoardNode(c, id, deviceId, statusT, statusStale, r, st, loc, live));
      selfId = self.id;
      out.nodeIds.add(selfId);
      if (!self.out) refused.add(selfId);
    } else if (live && r.up === true && r.serial) {
      // up on this phone's USB, but its status unread: a login the phone does not have yet (a new admin password
      // waiting for its confirm, which the phone is told once confirmed) or a board that just restarted. The unit
      // routed through this phone by that serial (its factory MAC) keeps the route, so signed calls, which need no
      // login, still reach it. Never a route another phone holds: only a unit already routed through this phone
      const hex = r.serial.replace(/[^0-9A-Fa-f]/g, "").toUpperCase();
      const kept = hex.length === 12
        ? await one<{ id: string }>(db,
          `UPDATE nodes SET via_serial = $3, via_seen_at = now()
            WHERE id = (SELECT id FROM nodes WHERE via_device_id = $1 AND (via_serial = $3 OR (via_serial IS NULL AND factory_mac = $2))
                         ORDER BY (via_serial = $3) DESC NULLS LAST LIMIT 1)
            RETURNING id`, [deviceId, normMac(hex), r.serial])
        : null;
      if (kept) {
        selfId = kept.id;
        out.nodeIds.add(selfId);
      }
    }
    // the board's own GPS fix at the time of this report (for buffered items, which never use nodes.position)
    const gps = st && !statusStale ? gpsPosition(st) : null;

    const cv = parseClients(r.clients);
    if (!cv || t.getTime() - clientsT.getTime() > STALE_MS) return selfId;
    t = clientsT;
    const ids = new Map<string, string>();
    if (st?.hostname && selfId) ids.set(st.hostname.toLowerCase(), selfId);
    // the reporting board's own entry (`self`, or the list's `self` name): it is [selfId] whatever its name says
    // (after a rename the status and the list can disagree for a while); its address is its USB/uplink side
    const isSelf = (u: ClientsUnit) => !!selfId && (u.self || (!!cv.self && u.name.toLowerCase() === cv.self.toLowerCase()));
    for (const u of cv.units) {
      const self = isSelf(u);
      const known = self ? selfId! : ids.get(u.name.toLowerCase());
      // HaLowRouter 1.9 shares each unit's factory MAC (`fm`): units are keyed by it (a hint like the rest of the list:
      // it decides which node an entry is, never a route or approval on its own, see listedUnit)
      const listed = await withUnit(this.db, { hostname: u.name, halowMac: u.mac, factoryMac: self ? undefined : u.fm }, deviceId,
        (c, id) => (live ? this.listedUnit(c, id, deviceId, u, self, t, statusT, selfId) : this.mayAddSamples(c, id, deviceId)), known);
      const id = listed.id;
      if (!ids.has(u.name.toLowerCase()) || self) ids.set(u.name.toLowerCase(), id);
      out.nodeIds.add(id);
      if (!listed.out) refused.add(id);
    }
    // what the list says about a link (the child's parent, its link, link samples) is used only when this phone may
    // report both ends: neither the child nor the parent is refused it. Else a phone could hang a unit of its own
    // under an AP it is not approved for and add samples to that AP's coverage
    const mayLink = (child: string, parent: string | null) => !refused.has(child) && (!parent || !refused.has(parent));
    for (const u of cv.units) {
      const child = ids.get(u.name.toLowerCase())!;
      const parent = u.parent ? ids.get(u.parent.toLowerCase()) ?? null : null;
      // a parent this list doesn't have (a mesh point on another router's gateway): the one known stays, that router's
      // list names it
      if (u.parent && !parent) continue;
      // a unit without a parent (a root, or its uplink is down) has no link either
      if (live && mayLink(child, parent)) {
        await exec(db,
          `UPDATE nodes SET parent_id = $2, link = CASE WHEN $2::uuid IS NULL THEN NULL ELSE link END
            WHERE id = $1 AND (parent_id IS DISTINCT FROM $2::uuid OR ($2::uuid IS NULL AND link IS NOT NULL))`, [child, parent]);
      }
    }
    for (const l of unitLinks(cv)) {
      const child = ids.get(l.child.toLowerCase());
      const parent = ids.get(l.parent.toLowerCase()) ?? null;
      if (!child || !parent || !mayLink(child, parent)) continue;
      if (live) {
        await exec(db, "UPDATE nodes SET link = $2 WHERE id = $1",
          [child, JSON.stringify({ kind: l.kind, upRssi: l.upRssi, apRssi: l.apRssi, rttMs: l.rttMs, loss: l.loss, at: t.toISOString() })]);
      }
      if (this.dedupe(`u:${child}`, t, live, deviceId)) {
        // where the child was then: live, its recent position (else its fixed one); buffered, what the item says
        const where = live ? samplePositionSql("$2", "$1")
          : child === selfId ? itemPositionSql(2, 9, 11)
          : "(SELECT fixed_position FROM nodes WHERE id = $2)";
        const params: unknown[] = [t, child, parent, l.kind, l.upRssi, l.apRssi, l.rttMs, l.loss];
        if (!live && child === selfId) params.push(gps?.lat ?? null, gps?.lon ?? null, loc?.lat ?? null, loc?.lon ?? null);
        await exec(db,
          `INSERT INTO link_samples (time, child_id, parent_id, kind, up_rssi, ap_rssi, rtt_ms, loss, location)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, ${where})`, params);
      }
    }
    for (const d of endDevices(cv)) {
      if (!d.unit || d.active === false) continue;
      const parent = ids.get(d.unit.toLowerCase());
      if (!parent || refused.has(parent) || (d.rssi == null && d.rttMs == null && d.loss == null)) continue;
      if (!this.dedupe(`d:${d.mac}`, t, live, deviceId)) continue;
      await exec(db,
        `INSERT INTO link_samples (time, child_mac, parent_id, kind, ap_rssi, rtt_ms, loss) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [t, d.mac, parent, d.iface ?? "unknown", d.rssi, d.rttMs, d.loss]);
    }
    return selfId;
  }

  /**
   * Buffered telemetry (not live) about unit [id]: whether its samples may be kept, which is not when phone
   * [deviceId] is not approved for the unit while another phone is (unapprovedOf). Run in withUnit of the unit.
   */
  private async mayAddSamples(c: Queryable, id: string, deviceId: string): Promise<boolean> {
    return !(await unapprovedOf(c, [id], deviceId)).has(id);
  }

  /**
   * Unit [id] in the network list ([u]) of a live report (run in withUnit of the unit, on [c]): the phone reaches
   * it, and the list entry updates it unless the phone is refused it. Returns false when refused.
   * [t]: when the list was fetched; [statusT]: when the board's own status was ([self]: the entry is that board);
   * [listedBy]: the board whose list it is.
   */
  private async listedUnit(c: Queryable, id: string, deviceId: string, u: ClientsUnit, self: boolean, t: Date, statusT: Date,
    listedBy: string | null): Promise<boolean> {
    // how long ago the list's board heard from the unit (server time: the phone's clock may be off)
    const ageS = Math.max(0, u.ageS ?? 0);
    const seenAt = new Date(t.getTime() - (u.ageS ?? 0) * 1000);
    const details = unitDetails(u, t);
    // 1.8.1+ units also share battery % and their HaLow role (a unit's own /api/status, when one is recent, is
    // fresher), and their interfaces, GPS state and uptime (nodes.details: an entry without them, from older
    // firmware, leaves the stored ones). Routing: a phone that is not approved for the unit, while an approved phone that is online reaches
    // it, changes nothing of it (routeRefusedSql). Otherwise the phone the unit is reached through keeps it when
    // keepsRouteSql says so (it still reaches the unit and has it on its USB, or is approved for it while this
    // phone is not), else this phone takes it over (and reaches it by IP). Both are decided on the row, approvals
    // and reach as every report that came first left them (withUnit). The first phone that reaches a unit is
    // approved for it (firstPhoneApproved). The HaLow MAC is filled in only by a phone that may set it
    // (mayIdentifySql).
    const changed = await onePrepared<{ n: number }>(c, firstPhoneApproved(
      `UPDATE nodes n SET last_seen_at = greatest(n.last_seen_at, $2), fw = coalesce($3, n.fw),
              halow_mac = CASE WHEN ${mayIdentifySql("n", "$6::uuid")} THEN coalesce(n.halow_mac, $5) ELSE n.halow_mac END,
              factory_mac = CASE WHEN n.factory_mac IS NULL AND $14::text IS NOT NULL AND ${mayIdentifySql("n", "$6::uuid")}
                                      AND NOT EXISTS (SELECT 1 FROM nodes o WHERE o.factory_mac = $14::text AND o.id <> n.id)
                                 THEN $14::text ELSE n.factory_mac END,
              mgmt_hint = coalesce($15::smallint, n.mgmt_hint),
              -- its own uplink gateway (a station's via unit reaches the AP above it there: services/routing.ts)
              uplink_gw = coalesce($16::text, n.uplink_gw),
              halow_mode = coalesce($8, n.halow_mode),
              hostname = CASE WHEN $11::boolean THEN n.hostname ELSE $7 END,
              battery_pct = CASE WHEN $9::real IS NOT NULL AND (n.last_status_at IS NULL OR n.last_status_at < now() - ${REPORT_WINDOW_SQL})
                                 THEN $9 ELSE n.battery_pct END,
              details = coalesce($13::jsonb, n.details),
              -- a paired unit's address moves only once a signed GET /api/mgmt from the new one proves the unit answers
              -- there (services/mgmt.ts verifyCandidates): until then the new address is a candidate
              (via_device_id, via_serial, via_seen_at, ip, ip_candidate, ip_candidate_via, ip_candidate_at) = (
                SELECT x.via, x.serial, x.seen,
                       CASE WHEN x.hold THEN n.ip ELSE x.ip END,
                       CASE WHEN x.hold THEN x.ip WHEN x.ip IS NOT DISTINCT FROM n.ip THEN NULL ELSE n.ip_candidate END,
                       CASE WHEN x.hold THEN x.via WHEN x.ip IS NOT DISTINCT FROM n.ip THEN NULL ELSE n.ip_candidate_via END,
                       CASE WHEN x.hold THEN coalesce(CASE WHEN n.ip_candidate IS NOT DISTINCT FROM x.ip THEN n.ip_candidate_at END, now())
                            WHEN x.ip IS NOT DISTINCT FROM n.ip THEN NULL ELSE n.ip_candidate_at END
                  FROM (SELECT y.*, (n.mgmt_key_enc IS NOT NULL AND y.ip IS NOT NULL AND y.ip IS DISTINCT FROM n.ip) AS hold
                          FROM (SELECT CASE WHEN k.keep THEN n.via_device_id ELSE $6::uuid END AS via,
                                       CASE WHEN k.keep OR n.via_device_id = $6::uuid THEN n.via_serial ELSE NULL END AS serial,
                                       CASE WHEN k.keep THEN n.via_seen_at
                                            WHEN n.via_device_id = $6::uuid THEN greatest(n.via_seen_at, now() - make_interval(secs => $12))
                                            ELSE now() - make_interval(secs => $12) END AS seen,
                                       CASE WHEN k.keep OR $10::boolean THEN n.ip
                                            -- taken over: the address this phone lists, never one another phone reported
                                            WHEN n.via_device_id IS DISTINCT FROM $6::uuid THEN $4
                                            ELSE coalesce($4, n.ip) END AS ip
                                  FROM (SELECT ${keepsRouteSql("n", "$6::uuid", false)} AS keep) k) y) x)
        WHERE n.id = $1 AND NOT ${routeRefusedSql("n", "$6::uuid")}`, "n.id, n.via_device_id, n.site_id, n.halow_mac"),
      [id, seenAt, u.fw, u.ip, u.mac, deviceId, u.name, halowRole(u), u.battery, self,
        // the board's own status names it, unless this list is the fresher of the two
        self && statusT.getTime() > t.getTime(),
        ageS, details && JSON.stringify(details), self ? null : u.fm, u.mg, u.gw]);
    // this phone reaches the unit, whether or not that gave it the route
    await exec(c, RECORD_REACH_SQL, [id, deviceId, ageS]);
    // its own receiver's position, as the list passes it on (not signed: only from a device that may say which unit is
    // which), unless a status of its own says it better
    if (changed?.n && !self && u.pos && u.pos.fixS <= SHARED_FIX_MAX_S) {
      await exec(c,
        `UPDATE nodes n SET position = ${POINT_SQL(3, 2)}, position_source = 'shared', position_at = $4, position_from = $5
          WHERE n.id = $1 AND ${mayIdentifySql("n", "$6::uuid")}
            AND NOT coalesce(n.position_source = 'gps' AND n.position_at > now() - ${REPORT_WINDOW_SQL}, false)`,
        [id, u.pos.lat, u.pos.lon, new Date(t.getTime() - u.pos.fixS * 1000), listedBy ?? deviceId, deviceId]);
    }
    return !!changed?.n;
  }

  /**
   * The board on this phone's USB, unit [id] (from its own status [st]), run in withUnit of the unit, on [c]:
   * live, the phone reaches the unit, and the board takes the unit's route and its status is stored, unless this
   * phone is refused the unit (routeRefusedSql: a phone that is not approved for it, while an approved phone that
   * is online reaches it; it could be any phone repeating the unit's factory MAC, after the unit's login and
   * passwords). The check is part of the UPDATE, which decides on the row as every report that came first left it
   * (withUnit), so a route another phone took or an approval made meanwhile is never overwritten. The unit's
   * factory MAC and HaLow MAC come only from a phone that may set them (boardIdentitySet). Returns false when
   * refused: then nothing of the report is used. Buffered items (not [live]) add only samples, and only from a
   * phone approved for the unit or while no phone is (unapprovedOf).
   */
  private async updateBoardNode(c: Queryable, id: string, deviceId: string, t: Date, stale: boolean, r: Rc32Telemetry,
    st: BoardStatus, loc: PhoneTelemetry["location"], live: boolean): Promise<boolean> {
    const gps = gpsPosition(st);
    if (live) await exec(c, RECORD_REACH_SQL, [id, deviceId, 0]);
    else if (!(await this.mayAddSamples(c, id, deviceId))) return false;
    if (live && stale) {
      // still on this phone's USB, but not answering: keep the last status, no new readings
      const took = await onePrepared<{ n: number }>(c, firstPhoneApproved(
        `UPDATE nodes n SET via_device_id = $2, via_serial = $3, via_seen_at = now(), manageable = true
          WHERE n.id = $1 AND NOT ${routeRefusedSql("n", "$2::uuid")}`),
        [id, deviceId, r.serial ?? null]);
      return !!took?.n;
    }
    if (stale) return true;
    if (live) {
      const took = await onePrepared<{ n: number }>(c, firstPhoneApproved(
        `UPDATE nodes n SET hostname = $2, board = coalesce($3, board), backend = coalesce($4, backend), fw = coalesce($5, fw),
                halow_mode = coalesce($6, halow_mode), ${boardIdentitySet(17, 7, 9)}, ip = coalesce($8, ip),
                via_device_id = $9, via_serial = $10, via_seen_at = now(), manageable = true, last_seen_at = greatest(last_seen_at, $11),
                last_status = $12, last_status_at = $13, battery_pct = $14, battery_v = $15, temp_c = $16, ${statusMgmtSet(18, 19, 20)}
          WHERE n.id = $1 AND NOT ${routeRefusedSql("n", "$9::uuid")}`),
        [id, st.hostname, st.board, st.backend, st.fw, st.halow.mode, st.halow.mac, st.halow.ip, deviceId, r.serial ?? null,
          t, JSON.stringify(r.status), t,
          st.battery?.pct ?? null, st.battery?.voltage ?? null, st.tempC, st.factoryMac, ...statusMgmtParams(st, t)]);
      if (!took?.n) return false;
      // position: own GPS, else a fixed one set in the UI, else that of the device it is plugged into (live, or typed there)
      if (gps) {
        await exec(c, `UPDATE nodes SET position = ${POINT_SQL(3, 2)}, position_source = 'gps', position_at = $4, position_from = NULL WHERE id = $1`,
          [id, gps.lat, gps.lon, t]);
      } else if (loc) {
        await exec(c,
          `UPDATE nodes SET position = ${POINT_SQL(3, 2)}, position_source = $5, position_at = $4, position_from = $6
            WHERE id = $1 AND fixed_position IS NULL`, [id, loc.lat, loc.lon, t, loc.source === "fixed" ? "host-fixed" : "phone", deviceId]);
      }
    }
    if (this.dedupe(`n:${id}`, t, live, deviceId)) {
      // live: the position just stored when recent, else the fixed one; buffered: what the item itself says
      await exec(c,
        `INSERT INTO node_samples (time, node_id, uptime_s, heap_kb, temp_c, battery_pct, battery_v, halow_clients, gps_fix, sats, hdop, location)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, ${live ? samplePositionSql("$2", "$1") : itemPositionSql(2, 12, 14)})`,
        [t, id, st.uptimeS, st.heapKb, st.tempC, st.battery?.pct ?? null, st.battery?.voltage ?? null, st.halow.clients.length,
          st.gps?.fix ?? null, st.gps?.sats ?? null, st.gps?.hdop ?? null,
          ...(live ? [] : [gps?.lat ?? null, gps?.lon ?? null, loc?.lat ?? null, loc?.lon ?? null])]);
    }
    return true;
  }

  /**
   * A remote unit's own /api/status, polled through the phone by IP (services/poller.ts; [signed]: over the signed path,
   * which leaves the Basic path's `manageable` as it is). Applied only when the
   * answer is from that unit (an address can belong to another unit by now): returns whether it was. Its factory
   * MAC and HaLow MAC are taken only through a phone that may set them (mayIdentifySql): a phone that is not
   * approved may carry the route to read the status, but what it answers never decides which unit is which.
   * Checked and written in withUnit of the unit, with the status's identity: on the row as every report of the
   * unit that came first left it, and never at the same time as a report of that identity.
   */
  async remoteStatus(nodeId: string, deviceId: string, raw: Record<string, unknown>, t: Date, signed = false): Promise<boolean> {
    const st = parseStatus(raw);
    if (!st?.hostname) return false;
    const r = await withUnit(this.db, { factoryMac: st.factoryMac, halowMac: st.halow.mac, hostname: st.hostname }, deviceId, async (c) => {
      const row = await one<{ hostname: string; factory_mac: string | null; halow_mac: string | null }>(c,
        "SELECT hostname, factory_mac, halow_mac FROM nodes WHERE id = $1", [nodeId]);
      if (!row || !sameUnit(row, st)) return false;
      if (st.factoryMac) {
        await exec(c,
          `UPDATE nodes n SET factory_mac = $2 WHERE n.id = $1 AND n.factory_mac IS NULL
              AND NOT EXISTS (SELECT 1 FROM nodes o WHERE o.factory_mac = $2 AND o.id <> $1) AND ${mayIdentifySql("n", "$3::uuid")}`,
          [nodeId, st.factoryMac, deviceId]);
      }
      // a status read, not a route: the route stays as the phones' reports left it (another phone may have taken
      // it meanwhile); the phone polled through still reaches the unit
      await exec(c, RECORD_REACH_SQL, [nodeId, deviceId, 0]);
      await exec(c,
        `UPDATE nodes n SET board = coalesce($2, board), backend = coalesce($3, backend), fw = coalesce($4, fw),
                halow_mode = coalesce($5, halow_mode),
                halow_mac = CASE WHEN ${mayIdentifySql("n", "$12::uuid")} THEN coalesce($6, n.halow_mac) ELSE n.halow_mac END,
                manageable = CASE WHEN $13::boolean THEN n.manageable ELSE true END,
                last_status = $7, last_status_at = $8, battery_pct = $9, battery_v = $10, temp_c = $11,
                last_seen_at = greatest(last_seen_at, $8),
                via_seen_at = CASE WHEN via_device_id = $12::uuid THEN now() ELSE via_seen_at END, ${statusMgmtSet(14, 15, 16)}
          WHERE n.id = $1`,
        [nodeId, st.board, st.backend, st.fw, st.halow.mode, st.halow.mac, JSON.stringify(raw), t,
          st.battery?.pct ?? null, st.battery?.voltage ?? null, st.tempC, deviceId, signed, ...statusMgmtParams(st, t)]);
      const gps = gpsPosition(st);
      if (gps) {
        await exec(c, `UPDATE nodes SET position = ${POINT_SQL(3, 2)}, position_source = 'gps', position_at = $4, position_from = NULL WHERE id = $1`,
          [nodeId, gps.lat, gps.lon, t]);
      }
      return true;
    }, nodeId);
    if (!r.out) return false;
    if (this.dedupe(`n:${nodeId}`, t, true, deviceId)) {
      await exec(this.db,
        `INSERT INTO node_samples (time, node_id, uptime_s, heap_kb, temp_c, battery_pct, battery_v, halow_clients, gps_fix, sats, hdop, location)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, ${samplePositionSql("$2", "$1")})`,
        [t, nodeId, st.uptimeS, st.heapKb, st.tempC, st.battery?.pct ?? null, st.battery?.voltage ?? null, st.halow.clients.length,
          st.gps?.fix ?? null, st.gps?.sats ?? null, st.gps?.hdop ?? null]);
    }
    return true;
  }

  /**
   * One sample per key per [LINK_DEDUPE_MS], moving forward only: a repeat of the same reading (several boards or
   * phones reporting one network, or a board's last answer sent again) is skipped. Live telemetry shares one clock
   * per key across phones. Buffered (offline) telemetry has a clock per key and phone: buffered items are older
   * than the live ones that arrived first, and another phone's upload may cover hours this one did not.
   */
  private dedupe(key: string, t: Date, live: boolean, deviceId: string): boolean {
    const k = live ? `l:${key}` : `b:${deviceId}:${key}`;
    const last = this.lastLink.get(k);
    const now = t.getTime();
    if (last !== undefined && now - last < LINK_DEDUPE_MS) return false;
    this.lastLink.set(k, now);
    if (this.lastLink.size > 50_000) {
      const cutoff = now - 3600_000;
      for (const [k, v] of this.lastLink) if (v < cutoff) this.lastLink.delete(k);
    }
    return true;
  }
}
