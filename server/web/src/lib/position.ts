/* Where a unit's position comes from, in words; typed places are diamonds on the maps, live ones circles. */
import type { PositionSource } from "@segap/shared";

export const POSITION_TEXT: Record<PositionSource, string> = {
  gps: "the unit's GPS", phone: "the device it is on", fixed: "its fixed position", "host-fixed": "the typed place of the device it is on", shared: "what another unit or device says",
};
/** With the name of the device or unit it is from, when the server knows it. */
export const positionText = (p: { source: PositionSource; from?: string | null }): string =>
  `${POSITION_TEXT[p.source] ?? p.source}${p.from && p.source !== "gps" && p.source !== "fixed" ? ` (${p.from})` : ""}`;
export const isTyped = (source: string): boolean => source === "fixed" || source === "host-fixed";
