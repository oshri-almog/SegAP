/*
 * The whole page against the pretend Pi (mock/pi.ts), for tests that click through it. Call installHarness() once at the
 * top of a test file; open() starts the page on a Pi in a state of its own.
 */
import { cleanup, configure, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, vi } from "vitest";
import { type Pi, createPi } from "../../mock/pi";
import type { Scenario } from "../../mock/world";

export interface Harness {
  pi: Pi;
  /** The requests, without "/api/". */
  calls: string[];
  /** The bodies of the POSTs, in the same order. */
  bodies: Record<string, unknown>[];
  /** The next request to each of these breaks: before it reaches the Pi, or the Pi's answer to it. */
  broken: Record<string, "request" | "answer">;
  /** Seconds the Pi's clock is ahead. */
  ahead: number;
  open: (scenario?: Scenario, page?: string) => Promise<void>;
}

export function installHarness(): Harness {
  const h: Harness = {
    pi: createPi(), calls: [], bodies: [], broken: {}, ahead: 0,
    async open(scenario = "normal", page = "") {
      h.pi = createPi({ scenario, now: () => Date.now() + h.ahead * 1000 });
      h.calls = [];
      h.bodies = [];
      h.broken = {};
      h.ahead = 0;
      // fresh modules: the query client and the session start empty
      vi.resetModules();
      window.location.hash = page && `#/${page}`;
      const { App } = await import("../App");
      render(<App />);
    },
  };
  beforeAll(() => {
    configure({ asyncUtilTimeout: 15_000 });
    // what jsdom lacks and Mantine uses
    const media = { matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} };
    Object.defineProperty(window, "matchMedia", { writable: true, value: (query: string) => ({ ...media, media: query }) });
    vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
    vi.stubGlobal("scrollTo", () => {});
    Element.prototype.scrollIntoView = () => {};
    vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => {
      const name = path.replace("/api/", "");
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      h.calls.push(name);
      h.bodies.push(body);
      const how = h.broken[name];
      delete h.broken[name];
      if (how === "request") throw new TypeError("Failed to fetch");
      const a = h.pi.handle(init?.method ?? "GET", path, body, new Headers(init?.headers).get("x-requested-with"));
      if (how === "answer" || a.status === 0) throw new TypeError("Failed to fetch");
      return new Response(JSON.stringify(a.body), { status: a.status });
    });
  });
  afterEach(cleanup);
  return h;
}

export const press = async (name: string | RegExp) => fireEvent.click(await screen.findByRole("button", { name }));
export const type = (label: string | RegExp, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
/** Save & Apply, and the yes to what it shows. */
export async function saveAndApply(): Promise<void> {
  await press("Save & Apply");
  await screen.findByText("Apply these changes?");
  await press("Apply");
}
export const group = (h: Harness, id: string) => (h.pi.stored()["groups"] as Record<string, unknown>[]).find((g) => g["id"] === id)!;
export const gone = (text: string | RegExp) => waitFor(() => { if (screen.queryByText(text)) throw new Error(`still there: ${String(text)}`); }, { timeout: 30_000 });
