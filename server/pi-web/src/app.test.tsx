// @vitest-environment jsdom
/* The page against the pretend Pi (mock/pi.ts): the Networks editor opens, and an edit goes through apply and keep. */
import { cleanup, configure, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { SECRET_MASK as REAL_MASK } from "../../shared/dist/api.js";
import { type Pi, createPi } from "../mock/pi";
import { SECRET_MASK } from "./shared";

let pi: Pi;
let calls: string[];

beforeAll(() => {
  configure({ asyncUtilTimeout: 10_000 });
  // what jsdom lacks and Mantine uses
  const media = { matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} };
  Object.defineProperty(window, "matchMedia", { writable: true, value: (query: string) => ({ ...media, media: query }) });
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  Element.prototype.scrollIntoView = () => {};
  vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => {
    calls.push(path.replace("/api/", ""));
    const a = pi.handle(init?.method ?? "GET", path, init?.body ? JSON.parse(String(init.body)) : {}, new Headers(init?.headers).get("x-requested-with"));
    return new Response(JSON.stringify(a.body), { status: a.status });
  });
});

beforeEach(async () => {
  pi = createPi();
  calls = [];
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

describe("the Pi's page", { timeout: 60_000 }, () => {
  it("has the mask of the real package", () => {
    expect(SECRET_MASK).toBe(REAL_MASK);
  });

  it("saves a network: validate, apply, status, keep; the masked passwords stay", async () => {
    await openHomeForGuests();
    calls = [];
    fireEvent.click(await screen.findByRole("button", { name: "Save & Apply" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Save & Apply" })).toBeNull());
    expect(calls.filter((c) => c !== "rpc/net_info")).toEqual(["rpc/validate", "rpc/apply", "rpc/status", "keep", "rpc/config_get"]);
    expect(group("g2")).toMatchObject({ uplinkLan: true, password: "guests-mock-1234" });
  });

  it("offers the choice when the settings changed meanwhile", async () => {
    await openHomeForGuests();
    pi.changeElsewhere((c) => ({ ...c, ssid: "Changed" }));
    fireEvent.click(await screen.findByRole("button", { name: "Save & Apply" }));
    expect(await screen.findByText("The settings changed meanwhile")).toBeTruthy();
    expect(group("g2")["uplinkLan"]).toBeUndefined();
    fireEvent.click(screen.getByRole("button", { name: "Load the new settings" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Save & Apply" })).toBeNull());
  });
});
