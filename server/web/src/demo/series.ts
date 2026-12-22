/*
 * Chart data for the Statistics tabs: GET /devices/:id/series and /nodes/:id/series. Each point is a smooth,
 * deterministic function of the phone or unit, the metric and the time, so a chart looks the same each time it is
 * drawn and moves on as time passes. Gaps: nothing after a phone or unit went offline.
 */
import type { SeriesPoint } from "@segap/shared";
import { clamp, jitter, round1, slowWave, unit, wave } from "./random";
import type { PhoneModel, UnitModel, World } from "./world";

const BUCKET = /^(\d+)\s*(s|m|h|d)$/;
const SCALE: Record<string, number> = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };

/** A bucket ("5m") in ms; 5 minutes when it does not parse. */
export function bucketMs(bucket: string | null | undefined): number {
  const m = BUCKET.exec((bucket ?? "").trim());
  return m ? Number(m[1]) * SCALE[m[2]!]! : 300_000;
}

/** The bucket starts in [from, to], at most [max] of them (the latest kept). */
function times(from: number, to: number, step: number, max = 600): number[] {
  const out: number[] = [];
  let t = Math.ceil(from / step) * step;
  if (to - t > max * step) t = to - max * step - ((to - max * step) % step);
  for (; t <= to; t += step) out.push(t);
  return out;
}

const iso = (t: number) => new Date(t).toISOString();

/** Seconds since the last restart at [t]: restarts every [periodMs] (offset by [key]) before the last one, [lastBoot]. */
function uptimeAt(key: string, t: number, lastBoot: number, periodMs: number): number {
  if (t >= lastBoot) return (t - lastBoot) / 1000;
  const phase = unit(`${key}:boot`) * periodMs;
  const since = (((t - lastBoot - phase) % periodMs) + periodMs) % periodMs;
  return since / 1000;
}

/**
 * A phone's battery over time: discharges from 100 to 15 % over 9 hours, charges back over 2, and is at [now]
 * where the phone says it is now.
 */
function phoneBattery(t: number, now: { at: number; pct: number; charging: boolean }): number {
  const H = 3_600_000;
  const cycle = 11 * H;
  const pct = clamp(now.pct, 15, 100);
  // where in the cycle the phone is now
  const pos0 = now.charging ? 9 * H + ((pct - 15) / 85) * 2 * H : ((100 - pct) / 85) * 9 * H;
  const pos = ((((t - now.at + pos0) % cycle) + cycle) % cycle);
  return pos > 9 * H ? 15 + ((pos - 9 * H) / (2 * H)) * 85 : 100 - (pos / (9 * H)) * 85;
}

export function phoneSeries(_w: World, p: PhoneModel, metric: string, from: number, to: number, bucket: string): SeriesPoint[] {
  const step = bucketMs(bucket);
  const end = p.online ? to : Math.min(to, p.lastSeenAt);
  const start = Math.max(from, p.enrolledAt);
  const pts = times(start, end, step);
  const key = `${p.id}:${metric}`;
  const clients = Math.max(1, p.clients.length);
  if (metric === "clients") {
    return pts.map((t) => ({ t: iso(t), count: Math.max(0, Math.round(clients + 1.4 * slowWave(key, t))) }));
  }
  if (metric === "rate") {
    return pts.map((t) => {
      const busy = 0.5 + 0.5 * wave(key, t);
      const rx = Math.round(clients * (60_000 + 260_000 * busy) * (0.75 + 0.5 * unit(`${key}:${Math.floor(t / step)}`)));
      return { t: iso(t), rx, tx: Math.round(rx * (0.12 + 0.08 * unit(`${key}:tx:${Math.floor(t / step)}`))) };
    });
  }
  if (metric === "battery") {
    if (!p.battery) return [];
    const anchor = { at: p.online ? Date.now() : p.lastSeenAt, pct: p.battery.pct, charging: p.battery.charging };
    return pts.map((t) => ({ t: iso(t), pct: Math.round(phoneBattery(t, anchor)), tempC: round1(p.battery!.tempC - 1 + 2.5 * slowWave(`${key}:temp`, t) + 0.3 * jitter(key, t, step)) }));
  }
  if (metric.startsWith("client:")) {
    const mac = metric.slice("client:".length).toUpperCase().replace(/-/g, ":");
    const c = p.clients.find((x) => x.mac.toUpperCase() === mac);
    if (!c) return [];
    return pts
      .filter((t) => t >= c.connectedSince - 6 * 3_600_000)
      .map((t) => ({
        t: iso(t),
        rssi: Math.round(c.rssi + 4 * wave(`${key}:rssi`, t) + 2 * jitter(key, t, step)),
        down: Math.round(clamp(c.linkDownKbps * (0.8 + 0.25 * wave(`${key}:down`, t)), 6500, 144_400)),
        up: Math.round(clamp(c.linkUpKbps * (0.8 + 0.25 * wave(`${key}:up`, t)), 6500, 144_400)),
      }));
  }
  return [];
}

export function unitSeries(w: World, u: UnitModel, metric: string, from: number, to: number, bucket: string): SeriesPoint[] {
  const step = bucketMs(bucket);
  const end = u.online ? to : Math.min(to, u.lastSeenAt);
  const start = Math.max(from, w.t0 - 60 * 86_400_000);
  const pts = times(start, end, step);
  const key = `${u.id}:${metric}`;
  if (metric === "link") {
    const b = u.linkBase;
    if (!b || !u.parentId) return [];
    return pts.map((t) => {
      // the patrol's signal follows where it drives; the others drift a little through the day
      const swing = u.moving ? 6 * slowWave(`${key}:drive`, t) : 3 * wave(key, t);
      const spike = jitter(`${key}:spike`, t, step) > 0.93;
      const up = b.upRssi === null ? null : Math.round(b.upRssi + swing + 1.5 * jitter(`${key}:up`, t, step));
      const ap = b.apRssi === null ? null : Math.round(b.apRssi + swing + 1.5 * jitter(`${key}:ap`, t, step));
      const rtt = b.rttMs === null ? null : round1(Math.max(0.5, b.rttMs * (1 + 0.25 * wave(`${key}:rtt`, t)) + (spike ? b.rttMs * 2 : 0)));
      const loss = b.loss === null ? null : round1(Math.max(0, b.loss + (spike ? 6 + 10 * unit(`${key}:${t}`) : 0) - 0.5 + jitter(`${key}:l`, t, step) * 0.5));
      return { t: iso(t), upRssi: up, apRssi: ap, rttMs: rtt, loss };
    });
  }
  if (metric === "clients") {
    // stations and devices on its HaLow (a station itself has none)
    const n = u.devices.filter((d) => d.iface === "halow").length + w.units.filter((x) => x.parentId === u.id && x.link?.kind === "halow").length;
    return pts.map((t) => ({ t: iso(t), count: n === 0 ? 0 : Math.max(0, Math.round(n + 1.2 * slowWave(key, t))) }));
  }
  if (metric === "system") {
    if (!u.manageable) return [];
    const temp = u.temperatureC ?? 40;
    return pts.map((t) => ({
      t: iso(t),
      tempC: round1(temp + 3.5 * wave(`${key}:temp`, t) + 0.3 * jitter(key, t, step)),
      heapKb: Math.round(100 + 6 * wave(`${key}:heap`, t) + 2 * jitter(`${key}:h`, t, step)),
      uptimeS: Math.round(uptimeAt(u.id, t, u.bootAt, 3.3 * 86_400_000)),
    }));
  }
  if (metric === "battery") {
    if (!u.battery) return [];
    const pct = u.battery.pct;
    const now = u.online ? Date.now() : u.lastSeenAt;
    return pts.map((t) => {
      // on USB power: full; on a battery: a slow daily swing (solar), ending near today's charge
      const v = pct >= 100 ? 100 : clamp(pct + 8 * (slowWave(`${key}:bat`, t) - slowWave(`${key}:bat`, now)) + ((now - t) / 86_400_000) * 3, 1, 100);
      return { t: iso(t), pct: Math.round(v) };
    });
  }
  return [];
}
