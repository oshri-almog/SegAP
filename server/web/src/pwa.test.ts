/*
 * Installing the UI as an app: the service worker's registration (never on the local console's loopback names), the
 * manifest Chrome reads, and the worker itself.
 */
import { describe, expect, it, vi } from "vitest";
import manifestText from "../public/manifest.webmanifest?raw";
import swText from "../public/sw.js?raw";
import { isLoopbackHost, registerServiceWorker } from "./pwa";

const TAILNET_HOST = "segap-mgmt.tail0e1d2c.ts.net";

function fakeWindow(secure: boolean, register?: () => Promise<unknown>, hostname = TAILNET_HOST) {
  const reg = vi.fn(register ?? (() => Promise.resolve({})));
  // a worker this origin registered on an earlier visit
  const unregister = vi.fn(() => Promise.resolve(true));
  const getRegistrations = vi.fn(() => Promise.resolve([{ unregister }]));
  const navigator = register === undefined && !secure ? {} : { serviceWorker: { register: reg, getRegistrations } };
  return { win: { isSecureContext: secure, navigator, location: { hostname } } as unknown as Window, reg, getRegistrations, unregister };
}

describe("registerServiceWorker", () => {
  it("registers /sw.js in a production build in a secure context", () => {
    const { win, reg } = fakeWindow(true);
    expect(registerServiceWorker(win, true)).toBe(true);
    expect(reg).toHaveBeenCalledWith("/sw.js");
  });

  it("does nothing in development, over plain HTTP, or where there are no service workers", () => {
    const dev = fakeWindow(true);
    expect(registerServiceWorker(dev.win, false)).toBe(false);
    expect(dev.reg).not.toHaveBeenCalled();
    const http = fakeWindow(false, () => Promise.resolve({}));
    expect(registerServiceWorker(http.win, true)).toBe(false);
    expect(http.reg).not.toHaveBeenCalled();
    expect(registerServiceWorker({ isSecureContext: true, navigator: {} } as unknown as Window, true)).toBe(false);
  });

  it("not on the local console's names: nothing registered, and a worker from an earlier visit is removed", async () => {
    for (const host of ["127.0.0.1", "localhost", "[::1]", "LocalHost"]) {
      const { win, reg, unregister } = fakeWindow(true, undefined, host);
      expect(registerServiceWorker(win, true), host).toBe(false);
      expect(reg, host).not.toHaveBeenCalled();
      await vi.waitFor(() => expect(unregister, host).toHaveBeenCalledOnce());
    }
    // a server's tailnet name (and a name that only starts like a loopback one) still gets the worker
    for (const host of [TAILNET_HOST, "localhost.example.org", "127.0.0.1.nip.io"]) {
      const { win, reg, getRegistrations } = fakeWindow(true, undefined, host);
      expect(registerServiceWorker(win, true), host).toBe(true);
      expect(reg, host).toHaveBeenCalledWith("/sw.js");
      expect(getRegistrations, host).not.toHaveBeenCalled();
    }
  });

  it("a failed lookup or removal of an old worker on a loopback name is caught", async () => {
    // plain functions, not vi.fn: a spy handles the promises it returns, which would hide a missing catch
    let removals = 0;
    const loopback = (getRegistrations: () => Promise<unknown>) =>
      ({ isSecureContext: true, navigator: { serviceWorker: { register: vi.fn(), getRegistrations } }, location: { hostname: "localhost" } }) as unknown as Window;
    expect(registerServiceWorker(loopback(() => Promise.reject(new Error("blocked"))), true)).toBe(false);
    const refuses = { unregister: () => (removals++, Promise.reject(new Error("blocked"))) };
    expect(registerServiceWorker(loopback(() => Promise.resolve([refuses, refuses])), true)).toBe(false);
    await vi.waitFor(() => expect(removals).toBe(2));
    await new Promise((r) => setTimeout(r, 10));
    // a browser without getRegistrations: nothing to remove
    const bare = { isSecureContext: true, navigator: { serviceWorker: { register: vi.fn() } }, location: { hostname: "localhost" } } as unknown as Window;
    expect(registerServiceWorker(bare, true)).toBe(false);
  });

  it("isLoopbackHost: exactly the names the local console answers", () => {
    for (const h of ["127.0.0.1", "localhost", "LOCALHOST", "[::1]", "::1"]) expect(isLoopbackHost(h), h).toBe(true);
    for (const h of ["", "127.0.0.2", "0.0.0.0", "localhost.", "mylocalhost", TAILNET_HOST, "[::2]", "100.64.0.1"]) expect(isLoopbackHost(h), h).toBe(false);
  });

  it("a failed registration is caught (vitest fails the run on an unhandled rejection)", async () => {
    const { win, reg } = fakeWindow(true, () => Promise.reject(new Error("blocked")));
    expect(registerServiceWorker(win, true)).toBe(true);
    expect(reg).toHaveBeenCalledOnce();
    await new Promise((r) => setTimeout(r, 0));
  });
});

describe("manifest.webmanifest", () => {
  const m = JSON.parse(manifestText) as Record<string, unknown> & { icons: { src: string; sizes: string; purpose?: string }[] };

  it("has what Chrome needs to offer Install app", () => {
    expect(m["name"]).toBe("SegAP management");
    expect(m["short_name"]).toBeTruthy();
    expect(m["start_url"]).toBe("/");
    expect(m["scope"]).toBe("/");
    expect(m["display"]).toBe("standalone");
    expect(m.icons.some((i) => i.sizes === "192x192")).toBe(true);
    expect(m.icons.some((i) => i.sizes === "512x512" && i.purpose !== "maskable")).toBe(true);
    expect(m.icons.some((i) => i.purpose === "maskable")).toBe(true);
  });
});

/** Runs sw.js with a fake worker scope; returns its listeners. */
function loadWorker(fetchImpl: (r: unknown) => Promise<Response>) {
  const listeners: Record<string, (e: unknown) => void> = {};
  const self = { addEventListener: (t: string, f: (e: unknown) => void) => (listeners[t] = f), skipWaiting: vi.fn(), clients: { claim: vi.fn() } };
  new Function("self", "fetch", "Response", swText)(self, fetchImpl, Response);
  return listeners;
}

describe("sw.js", () => {
  it("leaves everything but page loads to the network, and caches nothing", () => {
    const fetchImpl = vi.fn(() => Promise.resolve(new Response("x")));
    const on = loadWorker(fetchImpl);
    const respondWith = vi.fn();
    for (const mode of ["cors", "same-origin", "no-cors"]) on["fetch"]!({ request: { mode, url: "/api/v1/devices" }, respondWith });
    expect(respondWith).not.toHaveBeenCalled();
    expect(swText).not.toMatch(/caches\s*\./);
  });

  it("passes page loads through, and answers its own page only when the server can't be reached", async () => {
    const page = new Response("live page");
    const ok = loadWorker(() => Promise.resolve(page));
    let answer: Promise<Response> | undefined;
    ok["fetch"]!({ request: { mode: "navigate" }, respondWith: (p: Promise<Response>) => (answer = p) });
    expect(await answer).toBe(page);

    const down = loadWorker(() => Promise.reject(new TypeError("Failed to fetch")));
    down["fetch"]!({ request: { mode: "navigate" }, respondWith: (p: Promise<Response>) => (answer = p) });
    const r = await answer!;
    expect(r.status).toBe(503);
    expect(await r.text()).toContain("Can't reach the SegAP management server");
  });
});
