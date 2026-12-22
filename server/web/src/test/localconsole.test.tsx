// @vitest-environment jsdom
/*
 * The local console (plan §4.4): the same UI served on the Docker host, where GET /setup/status says console: "local".
 * It has only login, setup and Admin → Tailscale (at /): no other page, no live socket, no password change, no
 * banner. The console code comes in the link's fragment (/#code=…); the page keeps it for the tab and sends it with
 * every request, and says where the link is when it has none.
 */
import { CONSOLE_CODE_HEADER, CONSOLE_LINK_COMMAND, CSRF_HEADER, CSRF_VALUE, type TsStatus } from "@segap/shared";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import type { Root } from "react-dom/client";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { CONSOLE_CODE_KEY, takeConsoleCode } from "../api/client";
import { CONSOLE_CODE_MESSAGE } from "../api/errors";
import { qk } from "../api/hooks";
import { admin, tsStatus } from "./fixtures";
import { apiError, installHarness, ok, pathOf, renderAt } from "./harness";

const h = installHarness();

beforeAll(async () => {
  await Promise.all([import("../App"), import("../pages/admin/TailscalePage")]);
}, 120_000);

const SETUP_STATUS = "/api/v1/setup/status";
const ME = "/api/v1/auth/me";
const LOGIN = "/api/v1/auth/login";
const LOGOUT = "/api/v1/auth/logout";
const SETUP = "/api/v1/setup";
/* A console code as the server makes them (base64url), built at run time. */
const CODE = ["c0nsole", "Code", "_", "x".repeat(8), "-", "Q9".repeat(8)].join("");

/** Answers as the local console does: setup status says so; signed in unless [signedOut] (or [needsSetup]). */
function asConsole(opts: { signedOut?: boolean; needsSetup?: boolean; status?: TsStatus } = {}) {
  h.read = (url) => {
    const p = pathOf(url);
    if (p === SETUP_STATUS) return ok({ needsSetup: !!opts.needsSetup, console: "local" });
    if (p === ME && (opts.signedOut || opts.needsSetup)) return apiError(401, "unauthenticated", "not signed in");
    if (p === "/api/v1/tailscale/status" && opts.status) return ok(opts.status);
    return null;
  };
}

const writes = (method: string, path: string) => h.requests.filter((r) => r.method === method && pathOf(r.url) === path);

/** Renders [path] from an empty cache (for a second render in one test). */
async function renderFresh(path: string) {
  cleanup();
  (await import("../App")).queryClient.clear();
  h.requests.length = 0;
  h.sockets.length = 0;
  return renderAt(path);
}

async function signIn(password = "a-long-password") {
  fireEvent.change(await screen.findByLabelText(/Username/), { target: { value: "admin" } });
  fireEvent.change(screen.getByLabelText(/Password/), { target: { value: password } });
  fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
}

const LINK_HINT = /^Open the link printed by/;

describe("local console", { timeout: 60_000 }, () => {
  it("/ is Admin → Tailscale with the console notice; the menu has only Tailscale", async () => {
    asConsole();
    await renderAt("/");
    expect(await screen.findByText("Connected")).toBeTruthy();
    expect(screen.getByText(/^Local console on the Docker host\. Only the Tailscale settings are here/)).toBeTruthy();
    // the tailnet footer is not there (the notice replaces it)
    expect(screen.queryByText(/This page is reachable over the tailnet only/)).toBeNull();

    const nav = screen.getByRole("navigation");
    const links = within(nav).getAllByRole("link");
    expect(links.map((a) => a.textContent)).toEqual(["Tailscale"]);
    expect(links[0]!.getAttribute("href")).toBe("/");
    expect(within(nav).queryByText("Admin")).toBeNull();
    // the header says where this is; no live-updates indicator (there is no live socket)
    expect(within(screen.getByRole("banner")).getByText("Local console")).toBeTruthy();
    expect(screen.queryByText("SegAP management server")).toBeNull();
    for (const s of ["live", "connecting", "offline"]) expect(screen.queryByText(s)).toBeNull();

    // phones are plain text: the rest of the app is not here
    expect(await screen.findByText("car-headunit")).toBeTruthy();
    expect(screen.getAllByText("Field S10").length).toBeGreaterThan(0);
    expect(screen.queryByRole("link", { name: "Field S10" })).toBeNull();
  });

  it("opens no live socket (the tailnet app does)", async () => {
    asConsole();
    await renderAt("/");
    expect(await screen.findByText("Connected")).toBeTruthy();
    await new Promise((r) => setTimeout(r, 100));
    expect(h.sockets).toEqual([]);

    // the same app on the tailnet: one live socket once signed in
    h.read = () => null;
    await renderFresh("/");
    expect(await screen.findByText("Devices online")).toBeTruthy();
    await waitFor(() => expect(h.sockets).toHaveLength(1));
    expect(h.sockets[0]).toMatch(/\/api\/v1\/live$/);
  });

  it("if the server does not say (setup status fails), it is the tailnet app", async () => {
    h.read = (url) => (pathOf(url) === SETUP_STATUS ? apiError(500, "internal", "database unavailable") : null);
    await renderAt("/");
    expect(await screen.findByText("Devices online")).toBeTruthy();
    expect(screen.queryByText("Local console")).toBeNull();
    await waitFor(() => expect(h.sockets).toHaveLength(1));
  });

  it("every other address leads to /", async () => {
    asConsole();
    for (const path of ["/devices", "/nodes/n1/config", "/admin/tailscale", "/admin/users", "/map"]) {
      await renderFresh(path);
      expect(await screen.findByText("Connected"), path).toBeTruthy();
      expect(window.location.pathname, path).toBe("/");
      expect(screen.queryByText("Page not found"), path).toBeNull();
    }
    // signed out: to the console's login
    asConsole({ signedOut: true });
    await renderFresh("/devices");
    expect(await screen.findByText("Local console: admins only")).toBeTruthy();
    expect(window.location.pathname).toBe("/login");
    expect(h.sockets).toEqual([]);
  });

  it("no Tailscale banner: the page itself is there", async () => {
    // on the tailnet this status puts the banner on / (tailscale.banner.test.tsx)
    const expiring = { ...tsStatus, self: { ...tsStatus.self!, keyExpiry: new Date(Date.now() + 5 * 86_400_000 + 3_600_000).toISOString(), keyExpiryDisabled: false } };
    asConsole({ status: expiring });
    await renderAt("/");
    expect(await screen.findByText(/This server's Tailscale key expires/)).toBeTruthy();
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByText(/^Tailscale: /)).toBeNull();
  });

  it("a session that is not an admin's (the console refuses those logins) gets no Tailscale page", async () => {
    h.read = (url) => {
      const p = pathOf(url);
      if (p === SETUP_STATUS) return ok({ needsSetup: false, console: "local" });
      if (p === ME) return ok({ user: { ...admin, id: "u-o", username: "olga", displayName: "Olga", role: "operator" } });
      return null;
    };
    await renderAt("/");
    expect(await screen.findByText("Admins only")).toBeTruthy();
    expect(h.requests.some((r) => pathOf(r.url).startsWith("/api/v1/tailscale/"))).toBe(false);
  });

  it("no password change; signing out leads to the console's login", async () => {
    asConsole();
    await renderAt("/");
    expect(await screen.findByText("Connected")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: new RegExp(admin.displayName) }));
    // Mantine hides a dropdown whose target jsdom cannot lay out: its items count as hidden
    const signOut = await screen.findByRole("menuitem", { name: "Sign out", hidden: true });
    expect(screen.queryByRole("menuitem", { name: "Change password", hidden: true })).toBeNull();

    // signed out, and the setup status the sign-out makes the page ask for again fails: the page still knows it
    // is the console (the server told it once)
    h.read = (url) => {
      const p = pathOf(url);
      if (p === SETUP_STATUS) return apiError(500, "internal", "database unavailable");
      if (p === ME) return apiError(401, "unauthenticated", "not signed in");
      return null;
    };
    const asked = h.requests.filter((r) => pathOf(r.url) === SETUP_STATUS).length;
    fireEvent.click(signOut);
    await waitFor(() => expect(writes("POST", LOGOUT)).toHaveLength(1));
    expect(await screen.findByText("Local console: admins only")).toBeTruthy();
    expect(screen.getByText("Sign in to change this server's Tailscale settings")).toBeTruthy();
    expect(window.location.pathname).toBe("/login");
    await waitFor(() => expect(h.requests.filter((r) => pathOf(r.url) === SETUP_STATUS).length).toBeGreaterThan(asked + 1));
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.getByText("Local console: admins only")).toBeTruthy();
    expect(h.sockets).toEqual([]);
  });

  it("takeConsoleCode: the code from /#code=… is kept for the tab and leaves the address bar", () => {
    window.history.pushState({}, "", `/?x=1#code=${CODE}`);
    expect(takeConsoleCode()).toBe(CODE);
    expect(window.sessionStorage.getItem(CONSOLE_CODE_KEY)).toBe(CODE);
    expect(window.location.hash).toBe("");
    expect(window.location.pathname + window.location.search).toBe("/?x=1");

    // percent-encoded (every character) is decoded; a code that is not one the server makes is not kept, but leaves
    // the address bar
    window.sessionStorage.clear();
    const encoded = [...CODE].map((c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`).join("");
    window.history.pushState({}, "", `/#code=${encoded}`);
    expect(takeConsoleCode()).toBe(CODE);
    for (const bad of ["", "two%20words", "%E0%A4%A", "a%22b", "x".repeat(300)]) {
      window.sessionStorage.clear();
      window.history.pushState({}, "", `/login#code=${bad}`);
      expect(takeConsoleCode(), bad).toBeNull();
      expect(window.sessionStorage.getItem(CONSOLE_CODE_KEY), bad).toBeNull();
      expect(window.location.hash, bad).toBe("");
      expect(window.location.pathname, bad).toBe("/login");
    }
    // any other fragment is not the console's: left alone
    for (const other of ["#section", "#codes=abc", "#x&code=abc"]) {
      window.history.pushState({}, "", `/${other}`);
      expect(takeConsoleCode(), other).toBeNull();
      expect(window.location.hash, other).toBe(other);
    }
    expect(window.sessionStorage.getItem(CONSOLE_CODE_KEY)).toBeNull();
    window.history.pushState({}, "", "/");
  });

  it("with the code: no link hint, and the login (and every other request) carries it", async () => {
    window.sessionStorage.setItem(CONSOLE_CODE_KEY, CODE);
    asConsole({ signedOut: true });
    h.write = (_m, url) => (pathOf(url) === LOGIN ? ok({ user: admin }) : ok({}));
    await renderAt("/");
    expect(await screen.findByText("Local console: admins only")).toBeTruthy();
    expect(screen.queryByText(LINK_HINT)).toBeNull();
    expect(screen.getByText("Sign in to change this server's Tailscale settings")).toBeTruthy();

    await signIn();
    await waitFor(() => expect(writes("POST", LOGIN)).toHaveLength(1));
    const login = writes("POST", LOGIN)[0]!;
    expect(login.headers[CONSOLE_CODE_HEADER]).toBe(CODE);
    expect(login.headers[CSRF_HEADER]).toBe(CSRF_VALUE);
    expect(login.body).toEqual({ username: "admin", password: "a-long-password" });
    expect(await screen.findByText("Connected")).toBeTruthy();
    expect(h.requests.every((r) => r.headers[CONSOLE_CODE_HEADER] === CODE)).toBe(true);
    expect(h.sockets).toEqual([]);
  });

  it("without the code: the login and setup pages say where the console's link is", async () => {
    asConsole({ signedOut: true });
    await renderAt("/login");
    expect(await screen.findByText("Local console: admins only")).toBeTruthy();
    const hint = screen.getByText(LINK_HINT);
    expect(hint.textContent).toBe(`Open the link printed by ${CONSOLE_LINK_COMMAND}: it carries the console code.`);
    expect(within(hint).getByText(CONSOLE_LINK_COMMAND).tagName).toBe("CODE");

    asConsole({ needsSetup: true });
    await renderFresh("/");
    expect(await screen.findByText("Create the first admin account")).toBeTruthy();
    expect(window.location.pathname).toBe("/setup");
    expect(screen.getByText("Local console: admins only")).toBeTruthy();
    expect(screen.getByText(LINK_HINT)).toBeTruthy();

    // the tailnet app's login says none of it
    h.read = (url) => (pathOf(url) === ME ? apiError(401, "unauthenticated", "not signed in") : null);
    await renderFresh("/login");
    expect(await screen.findByText("Sign in to manage your phones, routers and HaLow units")).toBeTruthy();
    expect(screen.queryByText("Local console: admins only")).toBeNull();
    expect(screen.queryByText(LINK_HINT)).toBeNull();
  });

  it("a login refused for its console code says how to get the link; a wrong password says admins only", async () => {
    asConsole({ signedOut: true });
    h.write = () => apiError(403, "console_code", "the console code is missing or out of date");
    await renderAt("/login");
    await signIn();
    expect(await screen.findByText(CONSOLE_CODE_MESSAGE)).toBeTruthy();
    expect(CONSOLE_CODE_MESSAGE).toContain(CONSOLE_LINK_COMMAND);

    h.write = () => apiError(401, "unauthenticated", "wrong username or password (the local console is for admins only)");
    await signIn("another-password");
    expect(await screen.findByText("Wrong username or password. The local console is for admins only.")).toBeTruthy();
    expect(window.location.pathname).toBe("/login");
  });

  it("setup on the console sends the code, and the page stays the console afterwards", async () => {
    window.sessionStorage.setItem(CONSOLE_CODE_KEY, CODE);
    asConsole({ needsSetup: true });
    h.write = (_m, url) => (pathOf(url) === SETUP ? apiError(403, "console_code", "the console code is missing or out of date") : ok({}));
    await renderAt("/setup");
    fireEvent.change(await screen.findByLabelText(/Setup token/), { target: { value: "setup-token-1234" } });
    fireEvent.change(screen.getByLabelText(/^Password/), { target: { value: "a-long-password" } });
    fireEvent.change(screen.getByLabelText(/Repeat password/), { target: { value: "a-long-password" } });
    fireEvent.click(screen.getByRole("button", { name: "Create admin and sign in" }));
    // refused: the console's own message
    expect(await screen.findByText("Console code needed")).toBeTruthy();
    expect(screen.getByText(CONSOLE_CODE_MESSAGE)).toBeTruthy();

    h.write = (_m, url) => (pathOf(url) === SETUP ? ok({ user: admin }) : ok({}));
    fireEvent.click(screen.getByRole("button", { name: "Create admin and sign in" }));
    expect(await screen.findByText("Connected")).toBeTruthy();
    expect(window.location.pathname).toBe("/");
    const setup = writes("POST", SETUP);
    expect(setup).toHaveLength(2);
    expect(setup.every((r) => r.headers[CONSOLE_CODE_HEADER] === CODE)).toBe(true);
    // the cached setup status still says local console
    const { queryClient } = await import("../App");
    expect(queryClient.getQueryData(qk.setup)).toEqual({ needsSetup: false, console: "local" });
    expect(within(screen.getByRole("navigation")).getAllByRole("link").map((a) => a.textContent)).toEqual(["Tailscale"]);
    expect(h.sockets).toEqual([]);
  });

  it("main.tsx: opening /#code=… keeps the code before the app reads the URL, and the login sends it", async () => {
    // main.tsx renders into #root with its own root: kept here to unmount it afterwards
    const roots: Root[] = [];
    vi.doMock("react-dom/client", async (importOriginal) => {
      const m = await importOriginal<typeof import("react-dom/client")>();
      return {
        ...m,
        createRoot: (...args: Parameters<typeof m.createRoot>) => {
          const r = m.createRoot(...args);
          roots.push(r);
          return r;
        },
      };
    });
    asConsole({ signedOut: true });
    h.write = (_m, url) => (pathOf(url) === LOGIN ? ok({ user: admin }) : ok({}));
    window.history.pushState({}, "", `/#code=${CODE}`);
    const el = document.createElement("div");
    el.id = "root";
    document.body.appendChild(el);
    try {
      await import("../main");
      expect(roots).toHaveLength(1);
      expect(window.sessionStorage.getItem(CONSOLE_CODE_KEY)).toBe(CODE);
      expect(window.location.hash).toBe("");
      // signed out: the console's login, which has the code
      expect(await screen.findByText("Local console: admins only")).toBeTruthy();
      expect(window.location.pathname).toBe("/login");
      expect(screen.queryByText(LINK_HINT)).toBeNull();
      await signIn();
      await waitFor(() => expect(writes("POST", LOGIN)).toHaveLength(1));
      expect(writes("POST", LOGIN)[0]!.headers[CONSOLE_CODE_HEADER]).toBe(CODE);
      expect(await screen.findByText("Connected")).toBeTruthy();
      // the very first requests carried it too: it was kept before the app started
      expect(h.requests.length).toBeGreaterThan(3);
      expect(h.requests.every((r) => r.headers[CONSOLE_CODE_HEADER] === CODE)).toBe(true);
      expect(h.sockets).toEqual([]);
    } finally {
      act(() => roots.forEach((r) => r.unmount()));
      el.remove();
      vi.doUnmock("react-dom/client");
    }
  });

  it("logged no React errors", () => {
    expect(h.errors).toEqual([]);
  });
});
