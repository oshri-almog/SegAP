/*
 * The small line icons of HaLowRouter's network map (firmware/web/index.html): HaLow, Wi-Fi, Ethernet, USB,
 * battery, GPS pin and clock. Drawn on a 10 × 10 grid, stroke only, in the colour they are given.
 */
const PATHS = {
  halow: "M5 9.5V4.5M3.2 6.3a2.6 2.6 0 0 1 0-3.6M6.8 2.7a2.6 2.6 0 0 1 0 3.6M1.6 7.9a4.9 4.9 0 0 1 0-6.8M8.4 1.1a4.9 4.9 0 0 1 0 6.8",
  wifi: "M.8 4a6 6 0 0 1 8.4 0M2.4 5.7a3.7 3.7 0 0 1 5.2 0M4.4 7.6a1 1 0 0 1 1.2 0",
  eth: "M1 1.5h8v5.5H7v2H3V7H1zM3.5 3.5v1.5M5 3.5v1.5M6.5 3.5v1.5",
  usb: "M5 .8v8M3.4 2.4 5 .8l1.6 1.6M5 6.2 2.5 4.6V3.3M5 5.2l2.5-1.6V2.4M2 3.3h1M7 2.4h1M4.2 9.2h1.6",
  battery: "M.8 2.5h7.4v5H.8zM8.2 4h1v2h-1",
  gps: "M5 9.4S1.8 6.2 1.8 4a3.2 3.2 0 0 1 6.4 0C8.2 6.2 5 9.4 5 9.4zM5 3.2v1.4",
  clock: "M5 .9a4.1 4.1 0 1 0 .01 0M5 2.8V5l1.6 1",
} as const;

export type NetIconName = keyof typeof PATHS;

export function isNetIcon(name: string): name is NetIconName {
  return name in PATHS;
}

export function NetIcon({ name, color = "currentColor", size = 10 }: { name: NetIconName; color?: string; size?: number }) {
  return (
    <svg
      viewBox="0 0 10 10"
      width={size}
      height={size}
      fill="none"
      stroke={color}
      strokeWidth={1.3}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      style={{ flexShrink: 0, display: "block" }}
    >
      <path d={PATHS[name]} />
    </svg>
  );
}
