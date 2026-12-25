/*
 * The window math of a config set's schedules (CONFIG-SETS.md section 3): whether a schedule's window is open at an
 * instant in its IANA time zone, and when it next opens or closes. Pure (Intl only), so the server's minute runner,
 * the merge (a network's state) and the UI agree.
 *
 * A window opens on each of its `days` (0 = Sunday) at `start` and closes at `end` the same day, or the next day when
 * `end` is before `start` (it runs past midnight). The wall clock decides: across a DST change a window still opens at
 * its local `start` (one that falls into the skipped hour opens when the clock jumps past it).
 */

export interface ScheduleWindow {
  days: readonly number[];
  start: string;
  end: string;
  timezone: string;
}

const formatters = new Map<string, Intl.DateTimeFormat>();
const WEEKDAYS: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
const MINUTE = 60_000;

function formatter(tz: string): Intl.DateTimeFormat {
  let f = formatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", weekday: "short", hour: "2-digit", minute: "2-digit" });
    formatters.set(tz, f);
  }
  return f;
}

/** Whether [tz] is an IANA time zone this runtime knows (such as Asia/Jerusalem or UTC). */
export function isValidTimeZone(tz: string): boolean {
  if (typeof tz !== "string" || tz.trim() === "") return false;
  try {
    formatter(tz);
    return true;
  } catch {
    return false;
  }
}

/** The weekday (0 = Sunday) and minute of the day of instant [t] on the wall clock of [tz]. */
export function localTime(tz: string, t: Date | number): { dow: number; minutes: number } {
  const parts = formatter(tz).formatToParts(typeof t === "number" ? new Date(t) : t);
  let dow = 0;
  let h = 0;
  let m = 0;
  for (const p of parts) {
    if (p.type === "weekday") dow = WEEKDAYS[p.value] ?? 0;
    else if (p.type === "hour") h = Number(p.value) % 24;
    else if (p.type === "minute") m = Number(p.value);
  }
  return { dow, minutes: h * 60 + m };
}

/** "07:30" → 450. */
export function hhmmMinutes(hhmm: string): number {
  const m = /^(\d{1,2}):(\d{2})$/.exec(hhmm.trim());
  if (!m) return NaN;
  return Number(m[1]) * 60 + Number(m[2]);
}

/** Whether [w]'s window is open at instant [t] (a window with start = end, or an unknown time zone, never is). */
export function windowOpenAt(w: ScheduleWindow, t: Date | number): boolean {
  const s = hhmmMinutes(w.start);
  const e = hhmmMinutes(w.end);
  if (!Number.isFinite(s) || !Number.isFinite(e) || s === e) return false;
  let lt: { dow: number; minutes: number };
  try {
    lt = localTime(w.timezone, t);
  } catch {
    return false;
  }
  if (e > s) return w.days.includes(lt.dow) && lt.minutes >= s && lt.minutes < e;
  return (w.days.includes(lt.dow) && lt.minutes >= s) || (w.days.includes((lt.dow + 6) % 7) && lt.minutes < e);
}

/**
 * The minutes (epoch ms) at which [w]'s state can change, in order from [from] (inclusive) towards [to]. Every time
 * zone's offset is a multiple of 15 minutes, so a local HH:MM falls on a UTC minute with the same remainder mod 15;
 * DST changes happen on a quarter hour. Only those minutes are looked at (at most 3 per quarter hour).
 */
function* candidates(w: ScheduleWindow, from: number, to: number): Generator<number> {
  const rs = [...new Set([0, hhmmMinutes(w.start) % 15, hhmmMinutes(w.end) % 15].filter(Number.isFinite))].sort((a, b) => a - b);
  const q = 15 * MINUTE;
  if (to >= from) {
    for (let base = Math.floor(from / q) * q; base <= to; base += q) {
      for (const r of rs) {
        const c = base + r * MINUTE;
        if (c >= from && c <= to) yield c;
      }
    }
  } else {
    for (let base = Math.floor(from / q) * q; base + q > to; base -= q) {
      for (const r of [...rs].reverse()) {
        const c = base + r * MINUTE;
        if (c <= from && c >= to) yield c;
      }
    }
  }
}

/** The next instant after [t] at which [w]'s window opens or closes, within [horizonDays]; null when none. */
export function nextEdge(w: ScheduleWindow, t: Date | number, horizonDays = 8): { at: Date; open: boolean } | null {
  const now = typeof t === "number" ? t : t.getTime();
  const s0 = windowOpenAt(w, now);
  const from = Math.floor(now / MINUTE) * MINUTE + MINUTE;
  for (const c of candidates(w, from, now + horizonDays * 24 * 60 * MINUTE)) {
    const s = windowOpenAt(w, c);
    if (s !== s0) return { at: new Date(c), open: s };
  }
  return null;
}

/** The last instant at or before [t] at which [w]'s window opened or closed, within [horizonDays]; null when none. */
export function lastEdge(w: ScheduleWindow, t: Date | number, horizonDays = 8): { at: Date; open: boolean } | null {
  const now = typeof t === "number" ? t : t.getTime();
  const s0 = windowOpenAt(w, now);
  for (const c of candidates(w, Math.floor(now / MINUTE) * MINUTE, now - horizonDays * 24 * 60 * MINUTE)) {
    if (windowOpenAt(w, c - MINUTE) !== s0) return { at: new Date(c), open: s0 };
  }
  return null;
}
