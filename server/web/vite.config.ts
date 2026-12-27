import { copyFileSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import react from "@vitejs/plugin-react";
import { type Plugin, defineConfig } from "vite";

// Only what this file reads from Node (the web tsconfig has browser types only).
declare const process: { env: Record<string, string | undefined>; cwd(): string };

// The backend (server/api) serves web/dist at "/" with an SPA fallback. In development, Vite proxies the REST
// API and the live WebSocket to the backend: 127.0.0.1:8080, or SEGAP_API (e.g. SEGAP_API=http://127.0.0.1:18080).
const API = process.env["SEGAP_API"] ?? "http://127.0.0.1:8080";

/**
 * The public demo (`vite build --mode demo`, `npm run build:demo`): the UI with a mock server inside the page
 * (src/demo), for GitHub Pages at /SegAP/. DEMO_BASE overrides the path.
 */
const DEMO_BASE = process.env["DEMO_BASE"] ?? "/SegAP/";

/**
 * Demo mode only. The page starts at src/demo/main.ts, which installs the mock server and then runs src/main.tsx
 * (the normal build never sees src/demo). On build: GitHub Pages serves 404.html for any path it has no file for,
 * so a copy of index.html there opens deep links (/SegAP/topology) in the app; the manifest's paths are moved under
 * the demo's base; and the service worker, which the demo never registers, is left out.
 */
function demoPages(outDir: string, base: string): Plugin {
  return {
    name: "segap-demo-pages",
    transformIndexHtml: {
      order: "pre",
      handler: (html) =>
        html
          .replace('src="/src/main.tsx"', 'src="/src/demo/main.ts"')
          .replace("<title>SegAP management</title>", "<title>SegAP management · live demo</title>")
          .replace(
            '<meta name="color-scheme"',
            '<meta name="description" content="Live demo of the SegAP management server web UI, with fictional phones, a router and HaLow units." />\n    <meta name="color-scheme"',
          ),
    },
    closeBundle() {
      if (!existsSync(join(process.cwd(), outDir, "index.html"))) return;
      const dir = join(process.cwd(), outDir);
      copyFileSync(join(dir, "index.html"), join(dir, "404.html"));
      const manifest = join(dir, "manifest.webmanifest");
      if (existsSync(manifest)) {
        const m = JSON.parse(readFileSync(manifest, "utf8")) as Record<string, unknown> & { icons?: { src: string }[] };
        m["id"] = base;
        m["start_url"] = base;
        m["scope"] = base;
        m["name"] = "SegAP management (demo)";
        m.icons = (m.icons ?? []).map((i) => ({ ...i, src: base + i.src.replace(/^\//, "") }));
        writeFileSync(manifest, JSON.stringify(m, null, 2) + "\n");
      }
      rmSync(join(dir, "sw.js"), { force: true });
    },
  };
}

export default defineConfig(({ mode }) => {
  const demo = mode === "demo";
  const outDir = demo ? "dist-demo" : "dist";
  return {
    base: demo ? DEMO_BASE : "/",
    plugins: [react(), ...(demo ? [demoPages(outDir, DEMO_BASE)] : [])],
    // A build-time constant (src/demo/flag.ts): "false" outside the demo, so the demo's code is dropped.
    define: { "import.meta.env.VITE_DEMO": JSON.stringify(demo ? "true" : "false") },
    server: {
      // 5173 (Vite's default) is inside a port range Windows reserves for Hyper-V on some machines.
      port: 5600,
      proxy: demo ? undefined : { "/api": { target: API, ws: true } },
    },
    build: {
      outDir,
      sourcemap: !demo,
      // the main chunk (the eagerly loaded pages) is about 1.2 MB; the maps, charts and admin pages load when opened
      chunkSizeWarningLimit: 1250,
    },
  };
});
