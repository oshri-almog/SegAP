/*
 * Link quality, as HaLowRouter's network map shows it: signal "remote/AP dBm" (the RSSI at the child, then at its
 * AP), ping RTT and loss. Thresholds: RSSI ≥ -65 good, ≥ -75 fair, else poor; RTT < 20 ms good, < 100 ms fair,
 * else poor; any loss is poor; loss 100 % is "no reply".
 */

export type Quality = "good" | "fair" | "poor" | "unknown";

export interface LinkValues {
  upRssi?: number | null;
  apRssi?: number | null;
  rttMs?: number | null;
  loss?: number | null;
}

const RANK: Record<Quality, number> = { unknown: -1, good: 0, fair: 1, poor: 2 };

function known(v: number | null | undefined): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

export function rssiQuality(rssi: number | null | undefined): Quality {
  if (!known(rssi)) return "unknown";
  if (rssi >= -65) return "good";
  if (rssi >= -75) return "fair";
  return "poor";
}

export function rttQuality(ms: number | null | undefined): Quality {
  if (!known(ms)) return "unknown";
  if (ms < 20) return "good";
  if (ms < 100) return "fair";
  return "poor";
}

export function lossQuality(loss: number | null | undefined): Quality {
  if (!known(loss)) return "unknown";
  return loss > 0 ? "poor" : "good";
}

/** The worse of two qualities ("unknown" only when both are unknown). */
export function worst(a: Quality, b: Quality): Quality {
  if (a === "unknown") return b;
  if (b === "unknown") return a;
  return RANK[a] >= RANK[b] ? a : b;
}

export function isNoReply(loss: number | null | undefined): boolean {
  return known(loss) && loss >= 100;
}

/** Overall quality of a link: the worst of its signal (weaker side), RTT and loss. */
export function linkQuality(l: LinkValues): Quality {
  let q: Quality = "unknown";
  q = worst(q, rssiQuality(l.upRssi));
  q = worst(q, rssiQuality(l.apRssi));
  // A link that does not answer has no meaningful RTT.
  if (!isNoReply(l.loss)) q = worst(q, rttQuality(l.rttMs));
  q = worst(q, lossQuality(l.loss));
  return q;
}

export function qualityColor(q: Quality): string {
  switch (q) {
    case "good":
      return "teal";
    case "fair":
      return "yellow";
    case "poor":
      return "red";
    default:
      return "gray";
  }
}

/** CSS colour for SVG strokes (Mantine palette variables, so both themes work). */
export function qualityCssColor(q: Quality): string {
  switch (q) {
    case "good":
      return "var(--mantine-color-teal-6)";
    case "fair":
      return "var(--mantine-color-yellow-6)";
    case "poor":
      return "var(--mantine-color-red-6)";
    default:
      return "var(--mantine-color-gray-5)";
  }
}

/** "-61/-58 dBm" (remote/AP; "—" for an unknown side), or "" when neither side is known. */
export function signalLabel(l: LinkValues): string {
  const up = known(l.upRssi) ? Math.round(l.upRssi) : null;
  const ap = known(l.apRssi) ? Math.round(l.apRssi) : null;
  if (up === null && ap === null) return "";
  if (up !== null && ap !== null) return `${up}/${ap} dBm`;
  return `${up ?? "—"}/${ap ?? "—"} dBm`;
}

/** "12 ms", "12 ms · 25% loss", "no reply", or "" when nothing is known. */
export function pingLabel(l: LinkValues): string {
  if (isNoReply(l.loss)) return "no reply";
  const parts: string[] = [];
  if (known(l.rttMs)) parts.push(`${l.rttMs < 10 ? Math.round(l.rttMs * 10) / 10 : Math.round(l.rttMs)} ms`);
  if (known(l.loss) && l.loss > 0) parts.push(`${Math.round(l.loss)}% loss`);
  return parts.join(" · ");
}

/** The edge label of the map: "-61/-58 dBm · 12 ms". */
export function linkLabel(l: LinkValues): string {
  return [signalLabel(l), pingLabel(l)].filter((s) => s !== "").join(" · ");
}
