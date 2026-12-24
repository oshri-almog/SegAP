/*
 * The built UI served by the server (harness.ts with a web directory): files are looked up when asked for, a
 * missing file is a 404 (never the page), client-side routes get index.html.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spaFallback } from "../src/app.js";
import { startServer, type TestServer } from "./harness.js";

let t: TestServer;
let web = "";
const PAGE = "<!doctype html><script src=/assets/app-1111.js></script>";

beforeAll(async () => {
  web = mkdtempSync(join(tmpdir(), "segap-web-"));
  mkdirSync(join(web, "assets"));
  writeFileSync(join(web, "index.html"), PAGE);
  writeFileSync(join(web, "assets", "app-1111.js"), "console.log(1)");
  writeFileSync(join(web, "sw.js"), "self.addEventListener(\"fetch\", () => {});");
  writeFileSync(join(web, "manifest.webmanifest"), '{"name":"SegAP management"}');
  t = await startServer("web", { webDir: web });
});

afterAll(async () => {
  await t?.close();
  rmSync(web, { recursive: true, force: true });
});

const get = async (path: string, method = "GET") => {
  const r = await fetch(t.base + path, { method });
  return { status: r.status, type: r.headers.get("content-type") ?? "", cache: r.headers.get("cache-control"), text: await r.text() };
};

describe("which paths get the UI's page", () => {
  it("only extensionless GET and HEAD paths outside /api, /agent and /assets", () => {
    for (const p of ["/", "/devices", "/devices/0b6e0e2a-1f40-4c55-9d43-35b7a4f1c2aa/config", "/map/coverage?from=1.5", "/nodes#x.y"]) {
      expect(spaFallback("GET", p)).toBe(true);
    }
    expect(spaFallback("HEAD", "/devices")).toBe(true);
    for (const p of ["/assets/app-2222.js", "/assets/new", "/favicon.ico", "/x/robots.txt", "/api/v1/nope", "/api", "/agent/v1/x",
      "/%61pi/v1/nope", "/%E0%A4%A"]) {
      expect(spaFallback("GET", p)).toBe(false);
    }
    expect(spaFallback("POST", "/devices")).toBe(false);
  });
});

describe("static UI", () => {
  it("serves the service worker and the app manifest with their types, always revalidated", async () => {
    const sw = await get("/sw.js");
    expect(sw.status).toBe(200);
    expect(sw.type).toContain("javascript");
    expect(sw.cache).toBe("no-cache");
    const m = await get("/manifest.webmanifest");
    expect(m.status).toBe(200);
    expect(m.type).toContain("application/manifest+json");
    expect(m.cache).toBe("no-cache");
    expect(JSON.parse(m.text)).toEqual({ name: "SegAP management" });
  });

  it("serves the page and client-side routes with no-cache, and files present at startup", async () => {
    for (const p of ["/", "/devices", "/nodes/0b6e0e2a-1f40-4c55-9d43-35b7a4f1c2aa/config"]) {
      const r = await get(p);
      expect(r.status).toBe(200);
      expect(r.type).toContain("text/html");
      expect(r.cache).toBe("no-cache");
      expect(r.text).toBe(PAGE);
    }
    const js = await get("/assets/app-1111.js");
    expect(js.status).toBe(200);
    expect(js.type).toContain("javascript");
    expect(js.text).toBe("console.log(1)");
  });

  it("serves files of a UI rebuilt while the server runs", async () => {
    const next = "<!doctype html><script src=/assets/app-2222.js></script>";
    writeFileSync(join(web, "assets", "app-2222.js"), "console.log(2)");
    writeFileSync(join(web, "index.html"), next);
    const js = await get("/assets/app-2222.js");
    expect(js.status).toBe(200);
    expect(js.type).toContain("javascript");
    expect(js.text).toBe("console.log(2)");
    expect((await get("/devices")).text).toBe(next);
    expect((await get("/")).text).toBe(next);
  });

  it("answers a missing file with a 404, never with the page", async () => {
    for (const p of ["/assets/app-3333.js", "/assets/gone", "/favicon.ico", "/deep/path/file.css", "/api/v1/nope", "/agent/v1/nope"]) {
      const r = await get(p);
      expect(r.status, p).toBe(404);
      expect(r.type, p).toContain("application/json");
      expect(JSON.parse(r.text).error.code, p).toBe("not_found");
    }
    expect((await get("/devices", "POST")).status).toBe(404);
  });

  it("keeps the API and its checks in front of the files", async () => {
    const s = await get("/api/v1/setup/status");
    expect(s.status).toBe(200);
    expect(JSON.parse(s.text)).toEqual({ needsSetup: true });
    expect((await get("/api/v1/auth/me")).status).toBe(401);
    expect((await get("/healthz")).status).toBe(200);
  });
});
