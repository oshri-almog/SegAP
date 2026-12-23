/*
 * Live updates: one WebSocket to /api/v1/live while signed in. `device` and `node` messages update the cached
 * lists and details, `telemetry` refetches the open device page, `audit` refreshes the event lists. A page that
 * shows one phone or unit asks the server to watch it (faster telemetry) with useWatch().
 * Reconnects with exponential backoff (1 s doubling to 30 s, ±20 % jitter), resending the current watch.
 *
 * A phone connecting or dropping changes what the server says about the units reached through it (`usbAttached`
 * and `manageable` are worked out with the phone's state when they are read), but the server pushes only the
 * phone, so its cached units are fetched again. A unit page tells "no admin calls" (turn on remote admin) for a
 * unit that is not manageable while its phone is connected, so the UI must never pair a connected phone with a
 * not-manageable summary from a time it was not connected:
 * - a phone that connects is applied once its cached units were fetched again (at most PHONE_SYNC_MS later), and
 *   its later messages wait behind it. Until then it shows as not connected, next to each unit's old summary or,
 *   for the queries that answered first, the new one (a manageable unit next to a phone not connected: no text).
 * - a phone that drops is applied at once. Its units' summaries from while it was connected (manageable) show no
 *   read-only text next to it (their actions stay offered until the new summary is in; the server answers one
 *   with 423 offline meanwhile), and each new one (not manageable) says "its phone is not connected" as soon as
 *   its own query answers. Held back like a connect, the first unit query to answer would show its new summary
 *   next to the phone still connected: "turn on remote admin" until the slowest query answered.
 * A phone no cached query holds (a unit page opened directly) is compared with its last message; its first
 * message counts as a connect or drop.
 */
import type { DeviceDetail, DeviceSummary, JobSummary, LiveMessage, NodeSummary, Overview } from "@segap/shared";
import { type Query, type QueryClient, useQueryClient } from "@tanstack/react-query";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { isObj } from "../lib/json";
import { API_BASE } from "./client";
import { type NodeDetail, qk } from "./hooks";

export type LiveStatus = "connecting" | "open" | "closed";
/** What the server keeps fast while a page is open: one phone, the phone a unit is reached through, or a list of up to 16 phones. */
export type WatchTarget = { deviceId: string } | { nodeId: string } | { deviceIds: string[] } | null;

interface LiveContextValue {
  status: LiveStatus;
  setWatch: (target: WatchTarget) => void;
}

const LiveContext = createContext<LiveContextValue>({ status: "closed", setWatch: () => {} });

export function useLive(): LiveContextValue {
  return useContext(LiveContext);
}

function liveUrl(): string {
  const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${proto}//${window.location.host}${API_BASE}/live`;
}

/** Calls `fn` at most once per `ms` per key (trailing call included). */
function makeThrottle(ms: number) {
  const timers = new Map<string, number>();
  return (key: string, fn: () => void) => {
    if (timers.has(key)) return;
    timers.set(
      key,
      window.setTimeout(() => {
        timers.delete(key);
        fn();
      }, ms),
    );
  };
}

function upsert<T extends { id: string }>(list: T[], item: T): { list: T[]; found: boolean } {
  let found = false;
  const next = list.map((x) => {
    if (x.id !== item.id) return x;
    found = true;
    return item;
  });
  return { list: next, found };
}

/** The longest a phone's connect waits for its units to be fetched again (a slow or hung answer). */
export const PHONE_SYNC_MS = 5_000;

/** Per query cache: the `device` messages of a phone behind its connect that waits for its units, in the order they came. */
const phoneQueues = new WeakMap<QueryClient, Map<string, Promise<void>>>();

/** Per query cache: whether each phone was connected, by the last `device` message about it that was applied. */
const lastConnected = new WeakMap<QueryClient, Map<string, boolean>>();

/**
 * Whether phone [d]'s connection changed: a cached copy of it (in a list or its page) says otherwise about it
 * being connected. With no cached copy (a unit page opened directly loads no phones list while its unit is
 * manageable), its last message did, or none came yet: the units cached may then be from either state.
 */
function connectionChanged(qc: QueryClient, d: DeviceSummary): boolean {
  let last = lastConnected.get(qc);
  if (!last) lastConnected.set(qc, (last = new Map()));
  const before = last.get(d.id);
  last.set(d.id, d.online);
  const seen: boolean[] = [];
  const page = qc.getQueryData<DeviceDetail>(qk.device(d.id));
  if (page) seen.push(page.device.online);
  for (const [, data] of qc.getQueriesData<{ devices: DeviceSummary[] }>({ queryKey: qk.deviceLists })) {
    const x = data?.devices.find((y) => y.id === d.id);
    if (x) seen.push(x.online);
  }
  if (seen.length === 0) return before !== d.online;
  return seen.some((online) => online !== d.online);
}

/** A cached units list or unit page that shows a unit reached through phone [deviceId]. */
function showsUnitOf(q: Query, deviceId: string): boolean {
  const [root, kind] = q.queryKey;
  if (root !== "nodes") return false;
  const data: unknown = q.state.data;
  const via = (n: unknown) => (isObj(n) && isObj(n["via"]) ? n["via"]["deviceId"] : undefined);
  if (kind === "list") return isObj(data) && Array.isArray(data["nodes"]) && data["nodes"].some((n) => via(n) === deviceId);
  if (kind === "detail") return isObj(data) && via(data["node"]) === deviceId;
  return false;
}

function setDevice(qc: QueryClient, d: DeviceSummary, throttle: (key: string, fn: () => void) => void): void {
  let missing = false;
  qc.setQueriesData<{ devices: DeviceSummary[] }>({ queryKey: qk.deviceLists }, (old) => {
    if (!old) return old;
    const r = upsert(old.devices, d);
    if (!r.found) missing = true;
    return { ...old, devices: r.list };
  });
  qc.setQueryData<DeviceDetail>(qk.device(d.id), (old) => (old ? { ...old, device: d } : old));
  if (missing) throttle("devices", () => void qc.invalidateQueries({ queryKey: qk.deviceLists }));
  throttle("overview", () => void qc.invalidateQueries({ queryKey: qk.overview }));
  throttle("topology", () => void qc.invalidateQueries({ queryKey: ["topology"] }));
}

/**
 * Applies [d]: at once, and when it drops its units are fetched again; when it connects, after its units are
 * fetched again (the promise of that).
 */
function applyDevice(qc: QueryClient, d: DeviceSummary, throttle: (key: string, fn: () => void) => void): Promise<void> | undefined {
  if (!connectionChanged(qc, d)) {
    setDevice(qc, d, throttle);
    return undefined;
  }
  // recommendations carry `manageable` and `online` worked out the same way (only their Apply button follows them)
  void qc.invalidateQueries({ queryKey: qk.recommendationsAll });
  const units = qc.refetchQueries({ predicate: (q) => showsUnitOf(q, d.id) }).catch(() => undefined);
  if (!d.online) {
    // a drop: at once (see the top of this file); each unit query is written when it answers
    setDevice(qc, d, throttle);
    return undefined;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cap = new Promise<void>((resolve) => (timer = setTimeout(resolve, PHONE_SYNC_MS)));
  return Promise.race([units, cap]).then(() => {
    clearTimeout(timer);
    setDevice(qc, d, throttle);
  });
}

export function applyLiveMessage(qc: QueryClient, msg: LiveMessage, throttle: (key: string, fn: () => void) => void): void {
  switch (msg.type) {
    case "device": {
      const d = msg.device;
      let queues = phoneQueues.get(qc);
      if (!queues) phoneQueues.set(qc, (queues = new Map()));
      // behind this phone's message that waits for its units, if there is one, so its messages keep their order
      const waiting = queues.get(d.id);
      const apply = () => applyDevice(qc, d, throttle);
      const applied = waiting ? waiting.then(apply) : apply();
      if (applied) {
        // a message that failed to apply does not hold up the phone's later ones
        const done = applied.catch(() => undefined);
        queues.set(d.id, done);
        void done.then(() => {
          if (queues.get(d.id) === done) queues.delete(d.id);
        });
      }
      break;
    }
    case "node": {
      const nd = msg.node;
      let missing = false;
      qc.setQueriesData<{ nodes: NodeSummary[] }>({ queryKey: qk.nodeLists }, (old) => {
        if (!old) return old;
        const r = upsert(old.nodes, nd);
        if (!r.found) missing = true;
        return { ...old, nodes: r.list };
      });
      qc.setQueryData<NodeDetail>(qk.node(nd.id), (old) => (old ? { ...old, node: nd } : old));
      if (missing) throttle("nodes", () => void qc.invalidateQueries({ queryKey: qk.nodeLists }));
      throttle("overview", () => void qc.invalidateQueries({ queryKey: qk.overview }));
      throttle("topology", () => void qc.invalidateQueries({ queryKey: ["topology"] }));
      throttle("geo-map", () => void qc.invalidateQueries({ queryKey: qk.geoMap }));
      break;
    }
    case "telemetry": {
      // Only queries on screen refetch; the rest are just marked stale.
      throttle(`tel:${msg.deviceId}`, () => {
        void qc.invalidateQueries({ queryKey: qk.device(msg.deviceId) });
        void qc.invalidateQueries({ queryKey: ["nodes", "detail"] });
      });
      break;
    }
    case "job": {
      // the lists hold summaries: update the one that changed (a new job: fetch the lists again); its page has the units
      const j = msg.job;
      let missing = false;
      qc.setQueriesData<{ jobs: JobSummary[] }>({ queryKey: qk.jobLists }, (old) => {
        if (!old) return old;
        const r = upsert(old.jobs, j);
        if (!r.found) missing = true;
        return { ...old, jobs: r.list };
      });
      if (missing) throttle("jobs", () => void qc.invalidateQueries({ queryKey: qk.jobLists }));
      throttle(`job:${j.id}`, () => void qc.invalidateQueries({ queryKey: qk.job(j.id) }));
      break;
    }
    case "audit": {
      qc.setQueryData<Overview>(qk.overview, (old) =>
        old ? { ...old, recentEvents: [msg.entry, ...old.recentEvents.filter((e) => e.id !== msg.entry.id)].slice(0, 20) } : old,
      );
      throttle("audit", () => void qc.invalidateQueries({ queryKey: qk.auditAll }));
      break;
    }
  }
}

function parseMessage(data: unknown): LiveMessage | null {
  if (typeof data !== "string") return null;
  try {
    const m: unknown = JSON.parse(data);
    if (!isObj(m) || typeof m["type"] !== "string") return null;
    if (m["type"] === "device" && isObj(m["device"])) return m as unknown as LiveMessage;
    if (m["type"] === "node" && isObj(m["node"])) return m as unknown as LiveMessage;
    if (m["type"] === "telemetry" && typeof m["deviceId"] === "string") return m as unknown as LiveMessage;
    if (m["type"] === "audit" && isObj(m["entry"])) return m as unknown as LiveMessage;
    if (m["type"] === "job" && isObj(m["job"]) && typeof m["job"]["id"] === "string") return m as unknown as LiveMessage;
    return null;
  } catch {
    return null;
  }
}

export function LiveProvider({ enabled, children }: { enabled: boolean; children: ReactNode }) {
  const qc = useQueryClient();
  const [status, setStatus] = useState<LiveStatus>("closed");
  const wsRef = useRef<WebSocket | null>(null);
  const watchRef = useRef<WatchTarget>(null);
  const throttle = useMemo(() => makeThrottle(1500), []);

  const send = useCallback((msg: unknown) => {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
  }, []);

  const setWatch = useCallback(
    (target: WatchTarget) => {
      watchRef.current = target;
      send({ watch: target });
    },
    [send],
  );

  useEffect(() => {
    if (!enabled) {
      setStatus("closed");
      return;
    }
    let stopped = false;
    let attempt = 0;
    let timer: number | undefined;
    let openedAt = 0;

    const connect = () => {
      if (stopped) return;
      setStatus("connecting");
      let ws: WebSocket;
      try {
        ws = new WebSocket(liveUrl());
      } catch {
        schedule();
        return;
      }
      wsRef.current = ws;
      ws.onopen = () => {
        openedAt = Date.now();
        setStatus("open");
        if (watchRef.current) ws.send(JSON.stringify({ watch: watchRef.current }));
        // Catch up on anything missed while disconnected.
        if (attempt > 0) void qc.invalidateQueries();
      };
      ws.onmessage = (ev) => {
        const msg = parseMessage(ev.data);
        if (msg) applyLiveMessage(qc, msg, throttle);
      };
      ws.onclose = () => {
        if (wsRef.current === ws) wsRef.current = null;
        if (stopped) return;
        setStatus("closed");
        // A connection that stayed up a minute starts the backoff over.
        if (openedAt && Date.now() - openedAt > 60_000) attempt = 0;
        openedAt = 0;
        schedule();
      };
      ws.onerror = () => {
        // onclose follows and reconnects.
      };
    };

    const schedule = () => {
      const base = Math.min(30_000, 1000 * 2 ** attempt);
      attempt++;
      const delay = base * (0.8 + Math.random() * 0.4);
      timer = window.setTimeout(connect, delay);
    };

    connect();
    return () => {
      stopped = true;
      if (timer !== undefined) window.clearTimeout(timer);
      const ws = wsRef.current;
      wsRef.current = null;
      if (ws) ws.close();
      setStatus("closed");
    };
  }, [enabled, qc, throttle]);

  const value = useMemo(() => ({ status, setWatch }), [status, setWatch]);
  return <LiveContext.Provider value={value}>{children}</LiveContext.Provider>;
}

/** Keeps the server watching this phone or unit while the calling page is open. */
export function useWatch(target: WatchTarget): void {
  const { setWatch } = useLive();
  const key = target ? JSON.stringify(target) : "";
  useEffect(() => {
    if (!key) return;
    setWatch(JSON.parse(key) as WatchTarget);
    return () => setWatch(null);
  }, [key, setWatch]);
}
