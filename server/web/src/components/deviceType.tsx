/*
 * Enrolled SegAP devices are phones (the app, platform "android") or routers (segapd on OpenWrt, "openwrt"): their
 * type's name, icon and the noun the pages use ("the phone is offline", "the router is offline").
 */
import { Badge } from "@mantine/core";
import { IconDeviceMobile, IconRouter } from "@tabler/icons-react";
import type { Platform } from "@segap/shared";

type WithPlatform = { platform?: Platform | null } | null | undefined;

export const isRouter = (d: WithPlatform): boolean => d?.platform === "openwrt";

/** "phone" or "router", for sentences. */
export const deviceNoun = (d: WithPlatform): "phone" | "router" => (isRouter(d) ? "router" : "phone");

/** "Phone" or "Router": the Type column and filter. */
export const typeLabel = (d: WithPlatform): "Phone" | "Router" => (isRouter(d) ? "Router" : "Phone");

export function DeviceTypeIcon({ platform, size = 16 }: { platform?: Platform | null; size?: number }) {
  return platform === "openwrt" ? <IconRouter size={size} aria-label="router" /> : <IconDeviceMobile size={size} aria-label="phone" />;
}

export function DeviceTypeBadge({ platform }: { platform?: Platform | null }) {
  const router = platform === "openwrt";
  return (
    // never shrunk: a cramped cell must not cut it to "PHO…"
    <Badge variant="light" color={router ? "grape" : "blue"} size="sm" tt="none" style={{ flexShrink: 0, overflow: "visible" }}
      styles={{ label: { overflow: "visible" } }}>
      {router ? "Router" : "Phone"}
    </Badge>
  );
}
