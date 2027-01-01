/*
 * The whole app against a mocked API, for UI tests that click through a flow: GETs are answered from fixtures.ts
 * unless a test overrides them, writes are recorded and answered by the test. Call installHarness() once at the
 * top of a test file (it registers the hooks).
 */
import { notifications } from "@mantine/notifications";
import { cleanup, configure, render } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, vi } from "vitest";
import { respond } from "./fixtures";

export interface Answer {
  status: number;
  body: unknown;
}

export interface Harness {
  /** Every request the app made (GETs included), in order, with the headers it set. */
  requests: { method: string; url: string; body: unknown; headers: Record<string, string> }[];
  /** Answers a GET before the fixtures do; null leaves it to them. A promise holds the answer back until it settles. */
  read: (url: string) => Answer | null | Promise<Answer | null>;
  /** Answers a write (POST, PUT, PATCH, DELETE). */
  write: (method: string, url: string, body: unknown) => Answer;
  /** console.error output that is an app error (not one of jsdom's layout gaps). */
  errors: string[];
  /** The URL of every WebSocket the app opened (the live socket), in order. */
  sockets: string[];
}

export function installHarness(): Harness {
  const h: Harness = { requests: [], read: () => null, write: () => ({ status: 200, body: {} }), errors: [], sockets: [] };

  // jsdom renders slowly; the first test also loads every module.
  configure({ asyncUtilTimeout: 20_000 });

  beforeAll(() => {
    // What jsdom lacks and Mantine uses.
    Object.defineProperty(window, "matchMedia", {
      writable: true,
      value: (query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addListener: () => {},
        removeListener: () => {},
        addEventListener: () => {},
        removeEventListener: () => {},
        dispatchEvent: () => false,
      }),
    });
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    Element.prototype.scrollIntoView = () => {};
    vi.stubGlobal(
      "WebSocket",
      class {
        static OPEN = 1;
        readyState = 0;
        constructor(url: string | URL) {
          h.sockets.push(String(url));
        }
        onopen: (() => void) | null = null;
        onclose: (() => void) | null = null;
        onmessage: (() => void) | null = null;
        onerror: (() => void) | null = null;
        send() {}
        close() {}
      },
    );
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string, init?: RequestInit) => {
        const method = init?.method ?? "GET";
        const url = String(input);
        const body = init?.body ? JSON.parse(String(init.body)) : undefined;
        h.requests.push({ method, url, body, headers: { ...((init?.headers ?? {}) as Record<string, string>) } });
        const a = method === "GET" ? ((await h.read(url)) ?? respond(method, url)) : h.write(method, url, body);
        return new Response(JSON.stringify(a.body), { status: a.status, headers: { "Content-Type": "application/json" } });
      }),
    );
    const orig = console.error;
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      const msg = args.map(String).join(" ");
      if (/Not implemented|getComputedStyle|width\(0\) and height\(0\)|act\(/.test(msg)) return;
      h.errors.push(msg.slice(0, 400));
      orig(...args);
    });
  });

  afterEach(async () => {
    cleanup();
    // each test starts with an empty cache, so its own answers are the ones the app shows
    const { queryClient } = await import("../App");
    queryClient.clear();
    notifications.clean();
    h.requests.length = 0;
    h.sockets.length = 0;
    // the local console's code (client.ts): a test that sets one does not leak it into the next
    window.sessionStorage.clear();
    // and table settings kept in this browser (ColumnChooser)
    window.localStorage.clear();
    h.read = () => null;
    h.write = () => ({ status: 200, body: {} });
  });
  afterAll(() => vi.unstubAllGlobals());
  return h;
}

/** Renders the app at [path]. */
export async function renderAt(path: string) {
  window.history.pushState({}, "", path);
  const { App } = await import("../App");
  return render(<App />);
}

/** An answer the test releases when it wants: `read` returns [promise] until [release] is called. */
export function held(answer: Answer): { promise: Promise<Answer>; release: () => void } {
  let release = () => {};
  const promise = new Promise<Answer>((resolve) => (release = () => resolve(answer)));
  return { promise, release };
}

/** A JSON error answer as the server sends it. */
export const apiError = (status: number, code: string, message: string, details?: unknown): Answer => ({
  status,
  body: { error: { code, message, ...(details !== undefined ? { details } : {}) } },
});

export const ok = (body: unknown): Answer => ({ status: 200, body });

/** The path of a request URL (no query). */
export const pathOf = (url: string) => url.replace(/\?.*$/, "");
