#!/usr/bin/env node
/*
 * segap-agent-sim: a simulated SegAP phone for demos and manual tests.
 *   npm start -w tools/agent-sim -- --server http://127.0.0.1:8080 --code K7Q2-M9XD-4H [--name "Sim 1"] [--state sim.json]
 *     [--stations 6] [--platform openwrt|linux|esp32] [--fw 1.9.0] [--scale-ms 1000]
 * With --state the device id and token are kept, so later runs reconnect without a new code. --stations: how
 * many stations the AP on the phone's USB lists (default 1). --platform openwrt: a SegAP router (segapd) instead of a
 * phone; linux: a Linux board that also runs a management server, reports SegAP's accounts and takes passwords for
 * them; esp32: a SegAP device with an ESP32-P4 and four HaLow boards on its USB (esp32.ts). --fw 1.9.0: the boards run
 * HaLowRouter 1.9 signed management, and the phone relays signed calls (node.sign);
 * --scale-ms: milliseconds per second of the boards' revert and verify timers (default 1000).
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { Esp32Sim } from "./esp32.js";
import { SimAgent } from "./sim.js";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
}

async function main() {
  const server = arg("server") ?? "http://127.0.0.1:8080";
  const stateFile = arg("state");
  const saved = stateFile && existsSync(stateFile) ? (JSON.parse(readFileSync(stateFile, "utf8")) as { token: string; deviceId: string }) : null;
  const interval = arg("interval");
  const stations = arg("stations");
  const platform = arg("platform");
  const fw = arg("fw");
  const scale = arg("scale-ms");
  if (platform && !["android", "openwrt", "linux", "esp32"].includes(platform)) throw new Error("--platform android|openwrt|linux|esp32");
  const linux = platform === "linux";
  const esp32 = platform === "esp32";
  const sim = new (esp32 ? Esp32Sim : SimAgent)({
    server, name: arg("name") ?? (esp32 ? "Simulated P4" : linux ? "Simulated Linux board" : platform === "openwrt" ? "Simulated router" : "Simulated phone"), token: saved?.token, deviceId: saved?.deviceId,
    ...(interval ? { intervalS: Number(interval) } : {}),
    ...(stations ? { stations: Number(stations) } : {}),
    ...(linux ? { platform: "openwrt", linux: "server" } : platform && !esp32 ? { platform: platform as "android" | "openwrt" } : {}),
    ...(fw ? { fw } : {}),
    ...(scale ? { scaleMs: Number(scale) } : {}),
    log: (m) => console.log(m),
  });
  if (!saved) {
    const code = arg("code");
    if (!code) throw new Error("--code <enrollment code> (or --state with a saved token)");
    const r = await sim.enroll(code);
    console.log(`enrolled as ${r.deviceId}`);
    if (stateFile) writeFileSync(stateFile, JSON.stringify({ token: r.token, deviceId: r.deviceId }));
  }
  const w = await sim.connect();
  console.log(`connected as "${w.name}", telemetry every ${w.telemetry.intervalS} s`);
  process.on("SIGINT", () => {
    sim.close();
    process.exit(0);
  });
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
