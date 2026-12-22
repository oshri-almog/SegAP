import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// Only what this file reads from Node (the web tsconfig has browser types only).
declare const process: { env: Record<string, string | undefined> };

// The backend (server/api) serves web/dist at "/" with an SPA fallback. In development, Vite proxies the REST
// API and the live WebSocket to the backend: 127.0.0.1:8080, or SEGAP_API (e.g. SEGAP_API=http://127.0.0.1:18080).
const API = process.env["SEGAP_API"] ?? "http://127.0.0.1:8080";

export default defineConfig({
  base: "/",
  plugins: [react()],
  server: {
    // 5173 (Vite's default) is inside a port range Windows reserves for Hyper-V on some machines.
    port: 5600,
    proxy: {
      "/api": { target: API, ws: true },
    },
  },
  build: {
    outDir: "dist",
    sourcemap: true,
    chunkSizeWarningLimit: 1200,
  },
});
