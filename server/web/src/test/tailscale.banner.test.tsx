// @vitest-environment jsdom
/*
 * The admin banner (plan §4.5): on every page but Admin → Tailscale, an admin sees the first of these that applies to
 * this server: its key expires soon, automatic re-login is paused, MGMT_PUBLIC_URL does not match its address. Viewers
 * and operators see nothing and never ask; nothing shows while Tailscale is not set up or not answering.
 */
import type { TsStatus, User } from "@segap/shared";
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { beforeAll, describe, expect, it } from "vitest";
import { admin, tsStatus } from "./fixtures";
import { type Answer, apiError, installHarness, ok, pathOf, renderAt } from "./harness";

const h = installHarness();

beforeAll(async () => {
  await Promise.all([import("../App"), import("../pages/admin/TailscalePage")]);
}, 120_000);

const STATUS = "/api/v1/tailscale/status";
const DAY = 86_400_000;
const PAUSED = "this server's machine was removed in the Tailscale admin console";

const status = (over: Partial<TsStatus>): TsStatus => ({ ...tsStatus, ...over });
/** Connected, its key expiring [ms] from now (expiry on). */
const expiringIn = (ms: number, over: Partial<TsStatus> = {}): TsStatus =>
  status({ self: { ...tsStatus.self!, keyExpiry: new Date(Date.now() + ms).toISOString(), keyExpiryDisabled: false }, ...over });
const paused = (over: Partial<TsStatus> = {}): TsStatus =>
  status({ relogin: { ...tsStatus.relogin, paused: { reason: PAUSED, at: new Date(Date.now() - 600_000).toISOString() } }, ...over });

/** Answers the status with [st] (an Answer as is), and the signed-in user with [me]; the rest from the fixtures. */
function answer(st: TsStatus | Answer | null, me?: User) {
  h.read = (url) => {
    const p = pathOf(url);
    if (p === STATUS && st) return "status" in st && "body" in st ? st : ok(st);
    if (p === "/api/v1/auth/me" && me) return ok({ user: me });
    return null;
  };
}

/** Renders [path] from an empty cache (for a second render in one test). */
async function renderFresh(path: string) {
  cleanup();
  (await import("../App")).queryClient.clear();
  h.requests.length = 0;
  return renderAt(path);
}

const statusReads = () => h.requests.filter((r) => r.method === "GET" && pathOf(r.url) === STATUS);
const bannerText = () => screen.queryByText(/^Tailscale: /);

/** The banner's alert (it holds the text and the link). */
async function findBanner(text: string): Promise<HTMLElement> {
  const t = await screen.findByText(text);
  return t.closest<HTMLElement>("[role='alert']")!;
}

/** Waits until the status was asked for and answered, then for the render after it: then nothing must show. */
async function settled() {
  await waitFor(() => expect(statusReads().length).toBeGreaterThan(0));
  await new Promise((r) => setTimeout(r, 50));
}

describe("Tailscale banner", { timeout: 60_000 }, () => {
  it("on the dashboard: the key expiring within 14 days, yellow, with a link to the Tailscale page", async () => {
    answer(expiringIn(5 * DAY + 3_600_000));
    await renderAt("/");
    const alert = await findBanner("Tailscale: this server's key expires in 5 days.");
    expect(alert.getAttribute("style")).toMatch(/yellow/);
    expect(screen.getByText("Devices online")).toBeTruthy();
    // the banner's own read, every 60 s, not the page's (which holds off the automatic re-login)
    expect(statusReads().every((r) => !r.url.includes("page=1"))).toBe(true);

    const link = within(alert).getByRole("link", { name: "Open Tailscale settings" });
    expect(link.getAttribute("href")).toBe("/admin/tailscale");
    fireEvent.click(link);
    // the page says it itself (and more); the banner is gone
    expect(await screen.findByText("This server")).toBeTruthy();
    expect(window.location.pathname).toBe("/admin/tailscale");
    await waitFor(() => expect(bannerText()).toBeNull());
  });

  it("under 3 days it is red", async () => {
    answer(expiringIn(2 * DAY + 3_600_000));
    await renderAt("/devices");
    const alert = await findBanner("Tailscale: this server's key expires in 2 days.");
    expect(alert.getAttribute("style")).toMatch(/red/);
  });

  it("automatic re-login paused, with the reason", async () => {
    answer(paused());
    await renderAt("/nodes");
    const alert = await findBanner(`Tailscale: automatic re-login is paused (${PAUSED}).`);
    expect(alert.getAttribute("style")).toMatch(/yellow/);
  });

  it("MGMT_PUBLIC_URL not matching this server's address", async () => {
    answer(status({ publicUrlMatches: false }));
    await renderAt("/admin/users");
    expect(await findBanner("Tailscale: MGMT_PUBLIC_URL does not match this server's address.")).toBeTruthy();
  });

  it("only the first that applies: the key, then the pause, then the address", async () => {
    answer(expiringIn(5 * DAY + 3_600_000, { relogin: paused().relogin, publicUrlMatches: false }));
    await renderAt("/");
    await findBanner("Tailscale: this server's key expires in 5 days.");
    expect(screen.queryByText(/automatic re-login is paused/)).toBeNull();
    expect(screen.queryByText(/MGMT_PUBLIC_URL/)).toBeNull();

    answer(paused({ publicUrlMatches: false }));
    await renderFresh("/");
    await findBanner(`Tailscale: automatic re-login is paused (${PAUSED}).`);
    expect(screen.queryByText(/MGMT_PUBLIC_URL/)).toBeNull();
    expect(screen.getAllByText(/^Tailscale: /)).toHaveLength(1);
  });

  it("not on Admin → Tailscale itself, which shows the expiry its own way", async () => {
    answer(expiringIn(5 * DAY + 3_600_000));
    await renderAt("/admin/tailscale");
    expect(await screen.findByText(/This server's Tailscale key expires/)).toBeTruthy();
    await settled();
    expect(bannerText()).toBeNull();
    // only the page asked (page=1): the banner was not there to poll
    expect(statusReads().every((r) => r.url.includes("page=1"))).toBe(true);
  });

  it("nothing for viewers and operators, who never ask for the Tailscale status", async () => {
    for (const role of ["viewer", "operator"] as const) {
      answer(expiringIn(5 * DAY + 3_600_000), { ...admin, id: `u-${role}`, username: role, role });
      await renderFresh("/");
      expect(await screen.findByText("Devices online")).toBeTruthy();
      await new Promise((r) => setTimeout(r, 50));
      expect(bannerText()).toBeNull();
      expect(h.requests.some((r) => pathOf(r.url).startsWith("/api/v1/tailscale/"))).toBe(false);
    }
  });

  it("nothing while Tailscale is not set up or not answering, nor when all is well", async () => {
    const expiring = expiringIn(5 * DAY + 3_600_000);
    const quiet: [string, TsStatus | Answer][] = [
      ["not set up", { ...expiring, state: "not_configured", relogin: paused().relogin, publicUrlMatches: false }],
      ["not answering", { ...expiring, state: "unavailable", unavailable: { reason: "tailscaled", detail: "starting" }, relogin: paused().relogin }],
      ["no Tailscale control on this server", apiError(503, "tailscale_unavailable", "Tailscale control is not set up on this server")],
      ["all is well", tsStatus],
    ];
    for (const [what, st] of quiet) {
      answer(st);
      await renderFresh("/");
      expect(await screen.findByText("Devices online"), what).toBeTruthy();
      await settled();
      expect(bannerText(), what).toBeNull();
      // a failed check is not reported either
      expect(screen.queryByText("Tailscale not available"), what).toBeNull();
    }
  });

  it("logged no React errors", () => {
    expect(h.errors).toEqual([]);
  });
});
