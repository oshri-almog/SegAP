import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { type Plugin, type ProxyOptions, defineConfig, runnerImport } from "vite";
import { licences } from "./bundle/licences";
import { demoPage } from "./demo/plugin";

// Only what this file reads from Node (the tsconfig has browser types only).
declare const process: { env: Record<string, string | undefined> };

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));

/** The segapd that `npm run dev` talks to: a Pi (its certificate is self-signed), e.g. SEGAP_PI=https://raspberrypi.local:8443. */
const PI = process.env["SEGAP_PI"] ?? "https://127.0.0.1:8443";

/** `npm run dev`'s way to it. segapd refuses a POST from another origin (PI-DESIGN.md, 9.3), and changeOrigin only sets the Host header. */
const TO_PI: ProxyOptions = {
  target: PI,
  secure: false,
  changeOrigin: true,
  configure: (proxy) =>
    proxy.on("proxyReq", (req) => {
      if (req.getHeader("origin")) req.setHeader("origin", new URL(PI).origin);
    }),
};

/**
 * What must not get into the page: of the management server's app only the editors, the plain components and the pure
 * code in lib are shared, and the map and chart libraries are far too big for a page inside segapd.
 */
const FOREIGN = [
  /\/web\/src\/(api|auth|demo|test)\//,
  /\/web\/src\/(App|main|pwa)\.tsx?$/,
  /\/web\/src\/components\/common\.tsx$/,
  /\/web\/src\/pages\/(?!devices\/config\/|config\/FromSetBadge\.tsx)/,
  /\/node_modules\/(maplibre-gl|recharts|@xyflow|@mantine\/charts|zod)\//,
];

/** Fails the build when an import pulls one of them in. */
function onlyShared(): Plugin {
  return {
    name: "segap-only-shared",
    apply: "build",
    generateBundle() {
      const bad = [...this.getModuleIds()].map((id) => id.replace(/\\/g, "/")).filter((id) => FOREIGN.some((re) => re.test(id)));
      if (bad.length > 0) this.error(`not for the Pi's page:\n${bad.slice(0, 10).join("\n")}`);
    },
  };
}

const alias = [
  // the management server's web app: its editors and helpers are used from where they are
  { find: /^@web\//, replacement: here("../web/src/") },
  // the real package builds its zod schemas when loaded; the editors need the configuration's rules of it (src/shared.ts)
  { find: /^@segap\/shared$/, replacement: here("./src/shared.ts") },
  { find: /^zod$/, replacement: here("./src/nozod.ts") },
  // the editors' parts for ESP32 devices
  { find: /^(\.\.\/EspAction|\.\/(BoardJob|RadioTable|ProfileRadios))$/, replacement: here("./src/noEsp.tsx") },
];

export default defineConfig(async ({ mode }) => {
  // `--mode mock`: a pretend Pi inside Vite's own server (mock/). It is never part of the built page.
  const mock = mode === "mock" ? [(await runnerImport<typeof import("./mock/plugin")>(here("./mock/plugin.ts"), { resolve: { alias } })).module.mockPi()] : [];
  // `--mode demo`: the page with the pretend Pi inside it (demo/), for GitHub Pages. In a folder of its own: dist goes into segapd.
  const demo = mode === "demo";
  const outDir = demo ? "dist-demo" : "dist";
  return {
    base: demo ? "/SegAP/raspberry-pi/" : "/",
    plugins: [react(), onlyShared(), licences(here(demo ? "./dist-demo/licences.json" : "./licences.json")), ...mock, ...(demo ? [demoPage(here("./demo/strip.html"))] : [])],
    // segapd serves only "/" and "/assets/*"
    publicDir: false as const,
    resolve: { alias },
    server: {
      port: 5610,
      proxy: mode === "mock" ? undefined : { "/api": TO_PI },
    },
    preview: { port: 5611 },
    build: { outDir, sourcemap: false, chunkSizeWarningLimit: 700 },
  };
});
