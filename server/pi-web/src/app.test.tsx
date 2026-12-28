// @vitest-environment jsdom
/* The page against the pretend Pi (mock/pi.ts): the Networks editor opens, and an edit goes through apply and keep. */
import { cleanup, configure, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { SECRET_MASK as REAL_MASK } from "../../shared/dist/api.js";
import { type Pi, createPi } from "../mock/pi";
import { SECRET_MASK } from "./shared";

let pi: Pi;
let calls: string[];
/** The next request to each of these breaks: before it reaches the Pi, or the Pi's answer to it. */
let broken: Record<string, "request" | "answer">;

beforeAll(() => {
  configure({ asyncUtilTimeout: 10_000 });
  // what jsdom lacks and Mantine uses
  const media = { matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} };
  Object.defineProperty(window, "matchMedia", { writable: true, value: (query: string) => ({ ...media, media: query }) });
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  Element.prototype.scrollIntoView = () => {};
  vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => {
    const name = path.replace("/api/", "");
    calls.push(name);
    const how = broken[name];
    delete broken[name];
    if (how === "request") throw new TypeError("Failed to fetch");
    const a = pi.handle(init?.method ?? "GET", path, init?.body ? JSON.parse(String(init.body)) : {}, new Headers(init?.headers).get("x-requested-with"));
    if (how === "answer") throw new TypeError("Failed to fetch");
    return new Response(JSON.stringify(a.body), { status: a.status });
  });
});

beforeEach(async () => {
  pi = createPi();
  calls = [];
  broken = {};
  // a fresh module: its query client starts empty
  vi.resetModules();
  window.location.hash = "#/networks";
  const { App } = await import("./App");
  render(<App />);
}, 120_000);
afterEach(cleanup);

const group = (id: string) => (pi.stored()["groups"] as Record<string, unknown>[]).find((g) => g["id"] === id)!;

/** Opens Guests, switches its home network on, applies the form. */
async function openHomeForGuests() {
  fireEvent.click(await screen.findByText("Guests"));
  const form = within(await screen.findByRole("dialog"));
  fireEvent.click(form.getByRole("switch", { name: "May reach the home network" }));
  fireEvent.click(form.getByRole("button", { name: "Apply" }));
}

/** Save & Apply while [requests] break. */
async function save(requests: typeof broken = {}) {
  calls = [];
  broken = requests;
  fireEvent.click(await screen.findByRole("button", { name: "Save & Apply" }));
}
const saved = () => waitFor(() => expect(screen.queryByRole("button", { name: "Save & Apply" })).toBeNull(), { timeout: 20_000 });
/** The calls since, without the page's own refreshes. */
const saveCalls = () => calls.filter((c) => c !== "rpc/net_info");

describe("the Pi's page", { timeout: 60_000 }, () => {
  it("has the mask of the real package", () => {
    expect(SECRET_MASK).toBe(REAL_MASK);
  });

  it("saves a network: validate, apply, status, keep; the masked passwords stay", async () => {
    await openHomeForGuests();
    await save();
    await saved();
    expect(saveCalls()).toEqual(["rpc/validate", "rpc/apply", "rpc/status", "keep", "rpc/config_get"]);
    expect(group("g2")).toMatchObject({ uplinkLan: true, password: "guests-mock-1234" });
  });

  it.each([
    ["the request to keep it is lost", { keep: "request" }, ["rpc/status", "keep", "rpc/status", "keep", "rpc/config_get"]],
    ["it was kept, but the answer is lost", { keep: "answer" }, ["rpc/status", "keep", "rpc/status", "rpc/config_get", "rpc/config_get"]],
    ["it was applied, but the answer is lost", { "rpc/apply": "answer" }, ["rpc/status", "keep", "rpc/config_get"]],
    ["the status is lost once", { "rpc/status": "request" }, ["rpc/status", "rpc/status", "keep", "rpc/config_get"]],
  ] as const)("keeps a good change when %s", async (_, requests, then) => {
    await openHomeForGuests();
    await save({ ...requests });
    await saved();
    expect(saveCalls()).toEqual(["rpc/validate", "rpc/apply", ...then]);
    expect(group("g2")["uplinkLan"]).toBe(true);
    expect(pi.handle("POST", "/api/rpc/status", {}, "segap-ui").body).toMatchObject({ pending: null });
  });

  it("says so when the change did not reach the Pi, and saves at the next try", async () => {
    await openHomeForGuests();
    await save({ "rpc/apply": "request" });
    expect(await screen.findByText(/the Pi still has the old settings/)).toBeTruthy();
    expect(group("g2")["uplinkLan"]).toBe(false);
    await save();
    await saved();
    expect(group("g2")["uplinkLan"]).toBe(true);
  });

  it("offers the choice when the settings changed meanwhile", async () => {
    await openHomeForGuests();
    pi.changeElsewhere((c) => ({ ...c, ssid: "Changed" }));
    await save();
    expect(await screen.findByText("The settings changed meanwhile")).toBeTruthy();
    expect(group("g2")["uplinkLan"]).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Load the new settings" }));
    await saved();
  });
});
