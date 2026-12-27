// @vitest-environment jsdom
/*
 * Admin → Tailscale (plan §4.2, §4.3, §5.5): the page in each of this server's states, the machine actions with
 * their confirmations (approve, rename, key expiry, remove: never this server, never while it cannot tell which
 * machine is its own), logging out, API access saved without the secret ever showing again, and the server's
 * Tailscale errors as they are shown.
 */
import { CSRF_HEADER, CSRF_VALUE, SECRET_MASK, type TsDevice, type TsDevicesResponse, type TsFunnelStatus, type TsStatus, type User } from "@segap/shared";
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { formatDateTime } from "../lib/format";
import { admin, tsCredentials, tsDevice, tsDevices, tsFunnel, tsStatus } from "./fixtures";
import { apiError, installHarness, ok, pathOf, renderAt } from "./harness";

const h = installHarness();

beforeAll(async () => {
  await Promise.all([import("../App"), import("../pages/admin/TailscalePage")]);
}, 120_000);

const STATUS = "/api/v1/tailscale/status";
const DEVICES = "/api/v1/tailscale/devices";
const CREDENTIALS = "/api/v1/tailscale/credentials";
const LOGIN_URL = "https://login.tailscale.com/a/1a2b3c4d5e6f";

/* Synthetic secrets, built at run time so no secret scanner takes them for real ones. */
const clientSecret = ["tskey", "client", "kTest1CNTRL", "Q7".repeat(12)].join("-");
const authKey = ["tskey", "auth", "kAuth1CNTRL", "Z9".repeat(12)].join("-");

const writes = (method: string, path: string) => h.requests.filter((r) => r.method === method && pathOf(r.url) === path);

/** Answers the Tailscale GETs with these (the rest from the fixtures). */
function answer(over: { status?: TsStatus; devices?: TsDevicesResponse; credentials?: unknown; me?: User }) {
  h.read = (url) => {
    const p = pathOf(url);
    if (p === STATUS && over.status) return ok(over.status);
    if (p === DEVICES && over.devices) return ok(over.devices);
    if (p === CREDENTIALS && over.credentials) return ok(over.credentials);
    if (p === "/api/v1/auth/me" && over.me) return ok({ user: over.me });
    return null;
  };
}

const status = (over: Partial<TsStatus>): TsStatus => ({ ...tsStatus, ...over });
const needsLogin = (over: Partial<TsStatus> = {}): TsStatus =>
  status({
    state: "NeedsLogin",
    loginUrl: LOGIN_URL,
    self: null,
    selfTagged: null,
    relogin: { ...tsStatus.relogin, cause: "key-expired" },
    ...over,
  });
const devicesWith = (over: Partial<TsDevicesResponse>): TsDevicesResponse => ({ ...tsDevices, ...over });

/*
 * Mantine hides a popover whose target it cannot see (jsdom lays nothing out) with display: none, so the open menu
 * and its items count as hidden for the role queries: they are looked up with `hidden: true`.
 */

/** Opens a machine's action menu; returns the menu. */
async function openMenu(name: string): Promise<HTMLElement> {
  fireEvent.click(await screen.findByRole("button", { name: `Actions for ${name}` }));
  return screen.findByRole("menu", { hidden: true });
}

async function closeMenu() {
  fireEvent.keyDown(screen.getByRole("menu", { hidden: true }), { key: "Escape" });
  await waitFor(() => expect(screen.queryByRole("menu", { hidden: true })).toBeNull());
}

const item = (menu: HTMLElement, name: RegExp) => within(menu).getByRole("menuitem", { name, hidden: true });

const isDisabled = (el: HTMLElement) => (el as HTMLButtonElement).disabled || el.getAttribute("data-disabled") === "true";

describe("Admin → Tailscale", { timeout: 60_000 }, () => {
  it("is in the admin menu and shows this server, connected, with its machines", async () => {
    await renderAt("/admin/tailscale");
    expect(await screen.findByText("Connected")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Tailscale" }).getAttribute("href")).toBe("/admin/tailscale");
    expect(await screen.findByText("car-headunit")).toBeTruthy();
    expect(screen.getByText("segap-mgmt", { selector: "span" })).toBeTruthy();
    // the phone matched by its node links to the phone; the network match names the network and the phone
    // (the SegAP machines card further down links the phone too)
    expect(screen.getAllByRole("link", { name: "Field S10" })[0]!.getAttribute("href")).toBe("/devices/d1");
    expect(screen.getByText("Network 'Car Wi-Fi' on Field S10")).toBeTruthy();
    expect(screen.getByText(/Enrolled phones not seen in the tailnet: Spare A52/)).toBeTruthy();
    // the server asks for the page's view of the status (the login-link hold)
    expect(h.requests.some((r) => pathOf(r.url) === STATUS && r.url.includes("page=1"))).toBe(true);
  });

  it("is for admins only", async () => {
    answer({ me: { ...admin, id: "u-v", username: "vera", role: "viewer" } });
    await renderAt("/admin/tailscale");
    expect(await screen.findByText("Admins only")).toBeTruthy();
    expect(h.requests.some((r) => pathOf(r.url).startsWith("/api/v1/tailscale/"))).toBe(false);
  });

  it("logged out: the login link, its QR code, why, and a fresh link", async () => {
    answer({ status: needsLogin() });
    const fresh = "https://login.tailscale.com/a/9f8e7d6c5b4a";
    h.write = (_m, url) =>
      pathOf(url) === "/api/v1/tailscale/login" ? ok({ status: needsLogin({ loginUrl: fresh }), loginUrl: fresh, message: "a new login link" }) : ok({});
    await renderAt("/admin/tailscale");
    const link = await screen.findByRole("link", { name: /Open the login link/ });
    expect(link.getAttribute("href")).toBe(LOGIN_URL);
    expect(link.getAttribute("target")).toBe("_blank");
    expect(screen.getByText(/Its key expired\./)).toBeTruthy();
    expect(screen.getByText("Needs login")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Show QR code" }));
    expect(await screen.findByAltText("QR code")).toBeTruthy();
    // the OAuth client can mint: offered; no stored key: not offered
    expect(screen.getByRole("button", { name: "Log in with the OAuth client…" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Log in with the stored auth key" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Get a new link" }));
    await waitFor(() => expect(writes("POST", "/api/v1/tailscale/login")).toHaveLength(1));
    expect(writes("POST", "/api/v1/tailscale/login")[0]!.body).toEqual({ method: "link", fresh: true });
    await waitFor(() => expect(screen.getByRole("link", { name: /Open the login link/ }).getAttribute("href")).toBe(fresh));
  });

  it("logged out after a logout here: the pause and its reason, and Resume", async () => {
    answer({ status: needsLogin({ relogin: { ...tsStatus.relogin, cause: "unknown", paused: { reason: "logged out by admin", at: new Date().toISOString() } } }) });
    h.write = (_m, url) => (pathOf(url) === "/api/v1/tailscale/settings" ? ok(tsCredentials) : ok({}));
    await renderAt("/admin/tailscale");
    expect(await screen.findByText("Automatic re-login is paused: logged out by admin.")).toBeTruthy();
    expect(screen.getByText(/log it in by hand/)).toBeTruthy();
    const resume = screen.getAllByRole("button", { name: "Resume" });
    expect(resume).toHaveLength(1);
    fireEvent.click(resume[0]!);
    await waitFor(() => expect(writes("PATCH", "/api/v1/tailscale/settings")).toHaveLength(1));
    expect(writes("PATCH", "/api/v1/tailscale/settings")[0]!.body).toEqual({ unpause: true });
  });

  it("logged out, OAuth login on a server that was logged in before: confirms the tag ownership first", async () => {
    answer({ status: needsLogin() });
    h.write = () => ok({ status: tsStatus, loginUrl: null, message: "logged in" });
    await renderAt("/admin/tailscale");
    fireEvent.click(await screen.findByRole("button", { name: "Log in with the OAuth client…" }));
    const dialog = await screen.findByRole("dialog", { name: "Log in with the OAuth client?" });
    expect(within(dialog).getByText(/This server becomes tag-owned \(tag:segap-mgmt\)/)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Log in" }));
    await waitFor(() => expect(writes("POST", "/api/v1/tailscale/login")).toHaveLength(1));
    expect(writes("POST", "/api/v1/tailscale/login")[0]!.body).toEqual({ method: "oauth" });
  });

  it("helper not answering: says to run docker compose up -d", async () => {
    answer({ status: status({ state: "unavailable", unavailable: { reason: "helper", detail: "connect ENOENT /run/segap-tshelper/helper.sock" }, self: null }) });
    await renderAt("/admin/tailscale");
    expect(await screen.findByText("The Tailscale helper is not answering")).toBeTruthy();
    expect(screen.getByText("Run docker compose up -d on the Docker host.")).toBeTruthy();
    expect(screen.getByText("connect ENOENT /run/segap-tshelper/helper.sock")).toBeTruthy();
    expect(screen.getByText("Not answering")).toBeTruthy();
  });

  it("turned off: Turn Tailscale on, confirmed, posts resume", async () => {
    answer({ status: status({ state: "Stopped" }) });
    h.write = () => ok(status({ state: "Starting" }));
    await renderAt("/admin/tailscale");
    expect(await screen.findByText("Tailscale is turned off on this server")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Turn Tailscale on" }));
    const dialog = await screen.findByRole("dialog", { name: "Turn Tailscale on?" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Turn Tailscale on" }));
    await waitFor(() => expect(writes("POST", "/api/v1/tailscale/resume")).toHaveLength(1));
  });

  it("not tagged yet: Tag this server…, confirmed, posts {confirm: true}", async () => {
    answer({ status: status({ selfTagged: false, self: { ...tsStatus.self!, tags: [] } }) });
    h.write = () => ok(tsStatus);
    await renderAt("/admin/tailscale");
    expect(await screen.findByText("Not tagged tag:segap-mgmt yet")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Tag this server…" }));
    const dialog = await screen.findByRole("dialog", { name: "Tag this server tag:segap-mgmt?" });
    expect(within(dialog).getByText(/its key expiry is turned off/)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Tag this server" }));
    await waitFor(() => expect(writes("POST", "/api/v1/tailscale/self/tags")).toHaveLength(1));
    expect(writes("POST", "/api/v1/tailscale/self/tags")[0]!.body).toEqual({ confirm: true });
  });

  it("approves a machine waiting for approval after showing its OS and owner, with the CSRF header", async () => {
    h.write = () => ok({});
    await renderAt("/admin/tailscale");
    expect(await screen.findByText("1 waiting for approval")).toBeTruthy();
    const menu = await openMenu("laptop-new");
    fireEvent.click(item(menu, /Approve…/));
    const dialog = await screen.findByRole("dialog", { name: "Approve laptop-new?" });
    expect(within(dialog).getByText("windows")).toBeTruthy();
    expect(within(dialog).getByText("olga@example.org")).toBeTruthy();
    expect(within(dialog).getByText("1.88.1")).toBeTruthy();
    expect(within(dialog).getByText(/a known account does not prove the device is yours/)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Approve" }));
    const path = "/api/v1/tailscale/devices/nLaptop1CNTRL/approve";
    await waitFor(() => expect(writes("POST", path)).toHaveLength(1));
    const call = vi.mocked(fetch).mock.calls.find(([u, init]) => pathOf(String(u)) === path && init?.method === "POST");
    expect((call![1]!.headers as Record<string, string>)[CSRF_HEADER]).toBe(CSRF_VALUE);
  });

  it("never offers removing this server, and offers no removal while it cannot tell which machine is its own", async () => {
    await renderAt("/admin/tailscale");
    let menu = await openMenu("segap-mgmt");
    expect(within(menu).queryByRole("menuitem", { name: /Remove/, hidden: true })).toBeNull();
    expect(item(menu, /Rename…/)).toBeTruthy();
    await closeMenu();
    menu = await openMenu("car-headunit");
    expect(isDisabled(item(menu, /Remove…/))).toBe(false);
    await closeMenu();
  });

  it("with selfKnown false, every Remove… is disabled", async () => {
    answer({ devices: devicesWith({ selfKnown: false }) });
    await renderAt("/admin/tailscale");
    expect(await screen.findByText(/Removing machines is off until this server can tell which machine is its own/)).toBeTruthy();
    for (const name of ["field-s10", "car-headunit", "laptop-new", "segap-car-wi-fi"]) {
      const menu = await openMenu(name);
      expect(isDisabled(item(menu, /Remove…/))).toBe(true);
      await closeMenu();
    }
  });

  it("removing a phone's machine needs its name typed", async () => {
    h.write = () => ok({});
    await renderAt("/admin/tailscale");
    const menu = await openMenu("field-s10");
    fireEvent.click(item(menu, /Remove…/));
    const dialog = await screen.findByRole("dialog", { name: "Remove field-s10 from the tailnet?" });
    expect(within(dialog).getByText(/This is the phone Field S10/)).toBeTruthy();
    const remove = within(dialog).getByRole("button", { name: "Remove" }) as HTMLButtonElement;
    expect(remove.disabled).toBe(true);
    const field = within(dialog).getByLabelText("Type the name to confirm");
    fireEvent.change(field, { target: { value: "field-s1" } });
    expect(remove.disabled).toBe(true);
    fireEvent.change(field, { target: { value: "field-s10" } });
    expect(remove.disabled).toBe(false);
    fireEvent.click(remove);
    await waitFor(() => expect(writes("DELETE", "/api/v1/tailscale/devices/nPhone1CNTRL")).toHaveLength(1));
  });

  it("renaming this server needs the box ticked and sends confirmSelf", async () => {
    h.write = () => ok({});
    await renderAt("/admin/tailscale");
    fireEvent.click(await screen.findByRole("button", { name: "Rename…" }));
    const dialog = await screen.findByRole("dialog", { name: "Rename segap-mgmt" });
    fireEvent.change(within(dialog).getByLabelText("New machine name"), { target: { value: "segap-hq" } });
    expect(within(dialog).getByText(/https:\/\/segap-hq\.tail0e1d2c\.ts\.net/)).toBeTruthy();
    const rename = within(dialog).getByRole("button", { name: "Rename" }) as HTMLButtonElement;
    expect(rename.disabled).toBe(true);
    fireEvent.click(within(dialog).getByLabelText("I will enroll the phones again and update MGMT_PUBLIC_URL"));
    expect(rename.disabled).toBe(false);
    fireEvent.click(rename);
    await waitFor(() => expect(writes("POST", "/api/v1/tailscale/devices/nSelf1CNTRL/name")).toHaveLength(1));
    expect(writes("POST", "/api/v1/tailscale/devices/nSelf1CNTRL/name")[0]!.body).toEqual({ name: "segap-hq", confirmSelf: true });
  });

  it("an invalid machine name shows the schema's message and is not sent", async () => {
    await renderAt("/admin/tailscale");
    const menu = await openMenu("car-headunit");
    fireEvent.click(item(menu, /Rename…/));
    const dialog = await screen.findByRole("dialog", { name: "Rename car-headunit" });
    // not this server: no address warning, no box to tick
    expect(within(dialog).queryByLabelText("I will enroll the phones again and update MGMT_PUBLIC_URL")).toBeNull();
    const field = within(dialog).getByLabelText("New machine name");
    fireEvent.change(field, { target: { value: "car_unit!" } });
    expect(within(dialog).getByText("Use 1-63 lowercase letters, digits and dashes, not starting or ending with a dash.")).toBeTruthy();
    const rename = within(dialog).getByRole("button", { name: "Rename" }) as HTMLButtonElement;
    expect(rename.disabled).toBe(true);
    fireEvent.submit(field.closest("form")!);
    // a valid one is lowercased as Tailscale would and sent without confirmSelf
    fireEvent.change(field, { target: { value: "Car-Unit" } });
    expect(rename.disabled).toBe(false);
    fireEvent.click(rename);
    await waitFor(() => expect(writes("POST", "/api/v1/tailscale/devices/nCar1CNTRL/name")).toHaveLength(1));
    expect(writes("POST", "/api/v1/tailscale/devices/nCar1CNTRL/name")[0]!.body).toEqual({ name: "car-unit" });
  });

  it("turning key expiry back on with an unknown original date: refused for this server, allowed for another machine", async () => {
    const car = tsDevices.devices.find((d) => d.name === "car-headunit")!;
    const carOff: TsDevice = { ...car, keyExpiry: null, keyExpiryOriginal: null, keyExpiryDisabled: true };
    answer({ devices: devicesWith({ devices: tsDevices.devices.map((d) => (d.nodeId === car.nodeId ? carOff : d)) }) });
    h.write = () => ok({});
    await renderAt("/admin/tailscale");
    fireEvent.click(await screen.findByRole("button", { name: "Turn key expiry back on…" }));
    let dialog = await screen.findByRole("dialog", { name: "Turn key expiry back on for segap-mgmt?" });
    expect(within(dialog).getByText(/The original expiry date is unknown/)).toBeTruthy();
    expect((within(dialog).getByRole("button", { name: "Turn key expiry on" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    const menu = await openMenu("car-headunit");
    fireEvent.click(item(menu, /Turn key expiry back on…/));
    dialog = await screen.findByRole("dialog", { name: "Turn key expiry back on for car-headunit?" });
    const confirm = within(dialog).getByRole("button", { name: "Turn key expiry on" }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(false);
    fireEvent.click(confirm);
    await waitFor(() => expect(writes("POST", "/api/v1/tailscale/devices/nCar1CNTRL/key-expiry")).toHaveLength(1));
    expect(writes("POST", "/api/v1/tailscale/devices/nCar1CNTRL/key-expiry")[0]!.body).toEqual({ disabled: false, confirm: true });
  });

  it("turning key expiry off is confirmed with the plan's warning", async () => {
    h.write = () => ok({});
    await renderAt("/admin/tailscale");
    const menu = await openMenu("field-s10");
    fireEvent.click(item(menu, /Turn off key expiry…/));
    const dialog = await screen.findByRole("dialog", { name: "Turn off key expiry for field-s10?" });
    expect(within(dialog).getByText(/even if the device is lost or stolen/)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Turn off key expiry" }));
    await waitFor(() => expect(writes("POST", "/api/v1/tailscale/devices/nPhone1CNTRL/key-expiry")).toHaveLength(1));
    expect(writes("POST", "/api/v1/tailscale/devices/nPhone1CNTRL/key-expiry")[0]!.body).toEqual({ disabled: true });
  });

  it("logging out needs the exact machine name and sends autoRelogin false", async () => {
    h.write = () => ok(needsLogin({ relogin: { ...tsStatus.relogin, cause: "unknown", paused: { reason: "logged out by admin", at: new Date().toISOString() } } }));
    await renderAt("/admin/tailscale");
    fireEvent.click(await screen.findByRole("button", { name: "Log out…" }));
    const dialog = await screen.findByRole("dialog", { name: "Log this server out of Tailscale?" });
    expect(within(dialog).getByText(/every phone and browser loses it, this page included/)).toBeTruthy();
    const out = within(dialog).getByRole("button", { name: "Log out" }) as HTMLButtonElement;
    expect(out.disabled).toBe(true);
    const field = within(dialog).getByLabelText("Type the machine name to confirm");
    fireEvent.change(field, { target: { value: "segap-mgm" } });
    expect(out.disabled).toBe(true);
    fireEvent.change(field, { target: { value: "SEGAP-MGMT" } });
    expect(out.disabled).toBe(true);
    fireEvent.change(field, { target: { value: "segap-mgmt" } });
    expect(out.disabled).toBe(false);
    // the OAuth client can log it back in: the box is offered, and off
    expect((within(dialog).getByLabelText("Log back in automatically right away") as HTMLInputElement).checked).toBe(false);
    fireEvent.click(out);
    await waitFor(() => expect(writes("POST", "/api/v1/tailscale/logout")).toHaveLength(1));
    expect(writes("POST", "/api/v1/tailscale/logout")[0]!.body).toEqual({ confirm: "segap-mgmt", autoRelogin: false });
    expect(await screen.findByText("Logged out of Tailscale")).toBeTruthy();
  });

  it("an ambiguous network match names the candidates and links to none", async () => {
    const amb = tsDevice({
      nodeId: "nAmb1CNTRL",
      name: "segap-guest",
      ips: ["100.64.0.20"],
      phoneCandidates: [
        { deviceId: "d1", name: "Field S10", network: "Guest" },
        { deviceId: "d2", name: "Spare A52", network: "Guest" },
      ],
    });
    answer({ devices: devicesWith({ devices: [...tsDevices.devices, amb] }) });
    await renderAt("/admin/tailscale");
    const cell = await screen.findByText("Network 'Guest' on one of: Field S10, Spare A52");
    expect(cell.closest("a")).toBeNull();
    expect(within(cell.closest("tr")!).queryByRole("link")).toBeNull();
  });

  it("saves API access: the secret is sent once and never shown again; the blast-radius notice shows", async () => {
    let creds: unknown = { api: null, authKey: null, settings: tsCredentials.settings };
    h.read = (url) => (pathOf(url) === CREDENTIALS ? ok(creds) : null);
    h.write = (method, url) => {
      if (method === "PUT" && pathOf(url) === "/api/v1/tailscale/credentials/api") {
        creds = tsCredentials;
        return ok({
          credentials: tsCredentials,
          checks: [
            { name: "Format", ok: true, message: "an OAuth client, ID kTest1CNTRL" },
            { name: "Same tailnet", ok: true, message: "this server is in the client's tailnet" },
          ],
          warnings: ["this client can add machines to your tailnet that skip device approval and carry tag:segap-mgmt"],
        });
      }
      return ok({});
    };
    await renderAt("/admin/tailscale");
    fireEvent.click(await screen.findByRole("button", { name: "Add API access…" }));
    const dialog = await screen.findByRole("dialog", { name: "Tailscale API access" });
    fireEvent.change(within(dialog).getByLabelText("Client secret", { selector: "input" }), { target: { value: clientSecret } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Check and save" }));
    expect(await within(dialog).findByText(/This server is in the client's tailnet/)).toBeTruthy();
    expect(within(dialog).getByText(/This client can add machines to your tailnet/)).toBeTruthy();
    // saved: the secret is gone from the dialog as well as from the page
    expect(document.body.innerHTML).not.toContain(clientSecret);
    const puts = writes("PUT", "/api/v1/tailscale/credentials/api");
    expect(puts).toHaveLength(1);
    expect(puts[0]!.body).toEqual({ kind: "oauth", secret: clientSecret, tags: ["tag:segap-mgmt"] });
    fireEvent.click(within(dialog).getByRole("button", { name: "Done" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(await screen.findByText(SECRET_MASK)).toBeTruthy();
    expect(screen.getByText(/Whoever has this client can add machines to your tailnet that skip device approval/)).toBeTruthy();
    expect(screen.getByText("kOauth1CNTRL")).toBeTruthy();
    expect(document.body.innerHTML).not.toContain(clientSecret);
    expect(document.body.textContent).not.toContain(clientSecret);
    expect(writes("PUT", "/api/v1/tailscale/credentials/api")).toHaveLength(1);
  });

  it("a 400 tailscale_credential shows the failed checks and keeps the dialog open", async () => {
    answer({ credentials: { api: null, authKey: null, settings: tsCredentials.settings } });
    h.write = () =>
      apiError(400, "tailscale_credential", "the OAuth client failed its checks", {
        checks: [
          { name: "Format", ok: true, message: "an OAuth client" },
          { name: "Scopes", ok: false, message: "the client cannot read devices (needs Devices: Core, read or write)" },
        ],
      });
    await renderAt("/admin/tailscale");
    fireEvent.click(await screen.findByRole("button", { name: "Add API access…" }));
    const dialog = await screen.findByRole("dialog", { name: "Tailscale API access" });
    fireEvent.change(within(dialog).getByLabelText("Client secret", { selector: "input" }), { target: { value: clientSecret } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Check and save" }));
    expect(await within(dialog).findByText("Not saved")).toBeTruthy();
    expect(within(dialog).getByText("The client cannot read devices (needs Devices: Core, read or write)")).toBeTruthy();
    expect(within(dialog).getByRole("button", { name: "Check and save" })).toBeTruthy();
    expect(screen.getByRole("dialog", { name: "Tailscale API access" })).toBeTruthy();
  });

  it("a malformed secret is caught before it is sent", async () => {
    answer({ credentials: { api: null, authKey: null, settings: tsCredentials.settings } });
    await renderAt("/admin/tailscale");
    fireEvent.click(await screen.findByRole("button", { name: "Add API access…" }));
    const dialog = await screen.findByRole("dialog", { name: "Tailscale API access" });
    fireEvent.change(within(dialog).getByLabelText("Client secret", { selector: "input" }), { target: { value: "not-a-secret" } });
    expect(within(dialog).getByText("An OAuth client secret starts with tskey-client-.")).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Check and save" }));
    expect(writes("PUT", "/api/v1/tailscale/credentials/api")).toHaveLength(0);
  });

  it("asks for a stored key's expiry when the API access cannot read keys (an OAuth client with only Devices)", async () => {
    const devicesOnly = { ...tsCredentials.api!, scopes: ["devices:core"], canMint: false, canReadKeys: false };
    answer({ credentials: { api: devicesOnly, authKey: null, settings: tsCredentials.settings } });
    await renderAt("/admin/tailscale");
    fireEvent.click(await screen.findByRole("button", { name: /Store an auth key…|Store a fallback key…/ }));
    const dialog = await screen.findByRole("dialog", { name: "Stored auth key" });
    expect(within(dialog).getByText("Expires")).toBeTruthy();
  });

  it("does not ask for a stored key's expiry when the API access can read keys", async () => {
    answer({ credentials: { api: { ...tsCredentials.api!, canReadKeys: true }, authKey: null, settings: tsCredentials.settings } });
    await renderAt("/admin/tailscale");
    fireEvent.click(await screen.findByRole("button", { name: /Store an auth key…|Store a fallback key…/ }));
    const dialog = await screen.findByRole("dialog", { name: "Stored auth key" });
    expect(within(dialog).queryByText("Expires")).toBeNull();
  });

  it("stores an auth key without API access: asks for its expiry, sends the key once, then shows only its ID and warnings", async () => {
    const warning = "could not read the key's settings (no API access): make sure it is reusable, pre-approved and not ephemeral";
    const stored = {
      api: null,
      settings: tsCredentials.settings,
      authKey: {
        keyId: "kAuth1CNTRL",
        key: SECRET_MASK,
        expiresAt: null,
        reusable: null,
        ephemeral: null,
        preauthorized: null,
        tags: null,
        savedAt: new Date().toISOString(),
        savedBy: "admin",
        lastUsedAt: null,
        lastResult: null,
        failed: false,
        warnings: [warning],
      },
    };
    const noApi = { configured: false, canRead: false, canAct: false, canMint: false, tags: [] };
    let creds: unknown = { api: null, authKey: null, settings: tsCredentials.settings };
    h.read = (url) => {
      const p = pathOf(url);
      if (p === STATUS) return ok(status({ api: noApi, selfTagged: null }));
      return p === CREDENTIALS ? ok(creds) : null;
    };
    h.write = (method, url) => {
      if (method === "PUT" && pathOf(url) === "/api/v1/tailscale/credentials/authkey") {
        creds = stored;
        return ok({ credentials: stored, checks: [{ name: "Format", ok: true, message: "an auth key, ID kAuth1CNTRL" }], warnings: [warning] });
      }
      return ok({});
    };
    await renderAt("/admin/tailscale");
    fireEvent.click(await screen.findByRole("button", { name: "Store an auth key…" }));
    const dialog = await screen.findByRole("dialog", { name: "Stored auth key" });
    // the server cannot read the key's expiry without API access: the admin may enter it
    expect(within(dialog).getByText("Expires")).toBeTruthy();
    expect(within(dialog).getByText("Stored encrypted. It is never shown again.")).toBeTruthy();
    // an access token pasted here says where it goes, and nothing is sent
    const apiToken = ["tskey", "api", "kApi1CNTRL", "Y8".repeat(12)].join("-");
    fireEvent.change(within(dialog).getByLabelText("Auth key", { selector: "input" }), { target: { value: apiToken } });
    expect(within(dialog).getByText(
      "This is an API access token (tskey-api-…). Add it under Tailscale API access → Add API access… → Access token.")).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    expect(writes("PUT", "/api/v1/tailscale/credentials/authkey")).toEqual([]);
    fireEvent.change(within(dialog).getByLabelText("Auth key", { selector: "input" }), { target: { value: authKey } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    expect(await within(dialog).findByText(/Could not read the key's settings \(no API access\)/)).toBeTruthy();
    expect(document.body.innerHTML).not.toContain(authKey);
    expect(writes("PUT", "/api/v1/tailscale/credentials/authkey").map((r) => r.body)).toEqual([{ key: authKey }]);
    fireEvent.click(within(dialog).getByRole("button", { name: "Done" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(await screen.findByText("kAuth1CNTRL")).toBeTruthy();
    expect(screen.getAllByText("Unknown (could not read it)").length).toBeGreaterThan(0);
    expect(screen.getByText(/Could not read the key's settings \(no API access\)/)).toBeTruthy();
    expect(document.body.innerHTML).not.toContain(authKey);
  });

  it("a 502 tailscale_api shows Tailscale's message and its request ID", async () => {
    h.write = () => apiError(502, "tailscale_api", "Tailscale answered 403: calling actor does not have enough permissions", { status: 403, requestId: "a1b2c3" });
    await renderAt("/admin/tailscale");
    const menu = await openMenu("laptop-new");
    fireEvent.click(item(menu, /Approve…/));
    const dialog = await screen.findByRole("dialog", { name: "Approve laptop-new?" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Approve" }));
    expect(await screen.findByText("Tailscale API error")).toBeTruthy();
    expect(screen.getByText("Tailscale answered 403: calling actor does not have enough permissions (Tailscale request a1b2c3)")).toBeTruthy();
  });

  it("without API access: the local view's notice, and every action disabled", async () => {
    const noApi = { configured: false, canRead: false, canAct: false, canMint: false, tags: [] };
    answer({
      status: status({ api: noApi, selfTagged: null }),
      devices: devicesWith({ source: "local", devices: tsDevices.devices.filter((d) => d.authorized !== false) }),
      credentials: { api: null, authKey: null, settings: tsCredentials.settings },
    });
    await renderAt("/admin/tailscale");
    expect(await screen.findByText(/Only the machines this server can see/)).toBeTruthy();
    const menu = await openMenu("car-headunit");
    expect(within(menu).getByText("Needs Tailscale API access (below)")).toBeTruthy();
    const items = within(menu).getAllByRole("menuitem", { hidden: true });
    expect(items.length).toBeGreaterThan(0);
    for (const entry of items) expect(isDisabled(entry)).toBe(true);
    await closeMenu();
    // this server: no key-expiry button; rename explains the other ways
    expect(screen.queryByRole("button", { name: "Turn key expiry back on…" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Rename…" }));
    expect(await screen.findByText(/set TS_HOSTNAME in \.env/)).toBeTruthy();
    // no stored key and no OAuth client: the auth key card explains how to make one
    expect(screen.getByRole("button", { name: "Store an auth key…" })).toBeTruthy();
  });

  /** The tailnet devices table, and which of the fixture's machines it shows. (Its popovers count as hidden: see above.) */
  const MACHINES = ["segap-mgmt", "field-s10", "car-headunit", "laptop-new", "segap-car-wi-fi"];
  const deviceTable = async () => {
    await screen.findByText("laptop-new");
    return screen.getAllByRole("table").find((t) => within(t).queryByText("Machine") !== null)!;
  };
  const shown = (table: HTMLElement) => MACHINES.filter((n) => within(table).queryByText(n) !== null);

  it("filters the machines like Excel: each column's values with counts, Only, and Clear filters", async () => {
    await renderAt("/admin/tailscale");
    const table = await deviceTable();
    expect(shown(table)).toHaveLength(5);
    fireEvent.click(within(table).getByRole("button", { name: "Filter Status" }));
    const status = await screen.findByRole("dialog", { name: "Filter Status", hidden: true });
    // the values the column shows, in their order, with how many machines show each
    const labels = within(status).getAllByRole("checkbox", { hidden: true }).map((c) => c.getAttribute("aria-label") ?? c.closest("label, .mantine-Checkbox-root")?.textContent);
    expect(labels).toEqual(["Select all", "Online", "Offline", "Waiting for approval"]);
    expect(within(status).getByRole("button", { name: "Only Online", hidden: true }).closest(".mantine-Group-root")!.textContent).toContain("3");
    // hide the online machines
    fireEvent.click(within(status).getByLabelText("Online"));
    await waitFor(() => expect(shown(table)).toEqual(["car-headunit", "laptop-new"]));
    expect(screen.getByText("Showing 2 of 5 machines (1 column filter)")).toBeTruthy();
    expect(within(table).getByRole("button", { name: "Filter Status (on)" })).toBeTruthy();
    // another column offers only what the Status filter leaves; Only keeps one value
    fireEvent.click(within(table).getByRole("button", { name: "Filter Machine" }));
    const machine = await screen.findByRole("dialog", { name: "Filter Machine", hidden: true });
    expect(within(machine).queryByLabelText("field-s10")).toBeNull();
    fireEvent.click(within(machine).getByRole("button", { name: "Only laptop-new", hidden: true }));
    await waitFor(() => expect(shown(table)).toEqual(["laptop-new"]));
    expect(screen.getByText("Showing 1 of 5 machines (2 column filters)")).toBeTruthy();
    // a search in the list, then Select all results adds what it finds
    fireEvent.change(within(machine).getByRole("textbox", { name: "Search the Machine values", hidden: true }), { target: { value: "car" } });
    expect(within(machine).getByLabelText("Select all results")).toBeTruthy();
    fireEvent.click(within(machine).getByLabelText("Select all results"));
    await waitFor(() => expect(shown(table)).toEqual(["car-headunit", "laptop-new"]));
    fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
    await waitFor(() => expect(shown(table)).toHaveLength(5));
    expect(screen.queryByText(/column filter/)).toBeNull();
  });

  it("a filter that leaves nothing keeps the headers, to change it", async () => {
    await renderAt("/admin/tailscale");
    const table = await deviceTable();
    fireEvent.click(within(table).getByRole("button", { name: "Filter Status" }));
    const status = await screen.findByRole("dialog", { name: "Filter Status", hidden: true });
    fireEvent.click(within(status).getByLabelText("Select all"));
    await waitFor(() => expect(shown(table)).toEqual([]));
    expect(within(table).getByText("Nothing matches the column filters.")).toBeTruthy();
    expect(within(table).getByText("Machine")).toBeTruthy();
    fireEvent.click(within(status).getByRole("button", { name: "Clear filter", hidden: true }));
    await waitFor(() => expect(shown(table)).toHaveLength(5));
  });

  it("adds columns from Columns, keeps them in this browser, and goes back to the default columns", async () => {
    await renderAt("/admin/tailscale");
    let table = await deviceTable();
    expect(within(table).queryByText("Owner")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Columns" }));
    const cols = await screen.findByRole("dialog", { name: "Columns", hidden: true });
    fireEvent.click(within(cols).getByLabelText("Owner"));
    fireEvent.click(within(cols).getByLabelText("Path"));
    await waitFor(() => expect(within(table).getByText("Owner")).toBeTruthy());
    expect(within(table).getByText("olga@example.org")).toBeTruthy();
    expect(within(table).queryByText("Path")).toBeNull();
    // the new column has its own filter
    fireEvent.click(within(table).getByRole("button", { name: "Filter Owner" }));
    const owner = await screen.findByRole("dialog", { name: "Filter Owner", hidden: true });
    expect(within(owner).getByLabelText("(Blank)")).toBeTruthy();
    fireEvent.click(within(owner).getByRole("button", { name: "Only olga@example.org", hidden: true }));
    await waitFor(() => expect(shown(table)).toEqual(["laptop-new"]));
    expect(JSON.parse(window.localStorage.getItem("segap.tailscale.devices.columns")!)).toEqual(["machine", "phone", "os", "status", "ip", "owner", "expiry"]);
    // after a reload the columns stay (the filters do not)
    cleanup();
    await renderAt("/admin/tailscale");
    table = await deviceTable();
    expect(within(table).getByText("Owner")).toBeTruthy();
    expect(shown(table)).toHaveLength(5);
    fireEvent.click(screen.getByRole("button", { name: "Columns" }));
    fireEvent.click(within(await screen.findByRole("dialog", { name: "Columns", hidden: true })).getByRole("button", { name: "Default columns", hidden: true }));
    await waitFor(() => expect(within(table).queryByText("Owner")).toBeNull());
    expect(within(table).getByText("Path")).toBeTruthy();
    expect(window.localStorage.getItem("segap.tailscale.devices.columns")).toBeNull();
  });

  it("public enrollment (Tailscale Funnel): Automatic and closed, its three modes, On only after a confirmation, why it is not published, then its URL", async () => {
    const FUNNEL = "/api/v1/tailscale/funnel";
    const pub = "https://segap-mgmt.example.ts.net:8443/api/v1/agent/enroll";
    const policy = "The tailnet policy does not allow Funnel for this server: add nodeAttrs funnel for tag:segap-mgmt";
    let current: TsFunnelStatus = tsFunnel;
    h.read = (url) => (pathOf(url) === FUNNEL ? ok(current) : null);
    h.write = (_method, url, body) => {
      if (pathOf(url) !== FUNNEL) return ok({});
      const mode = (body as { mode: TsFunnelStatus["mode"] }).mode;
      current = mode === "on" ? { ...tsFunnel, mode, enabled: true, auto: null, state: "error", error: policy } : { ...tsFunnel, mode, auto: mode === "auto" ? tsFunnel.auto : null };
      return ok(current);
    };
    const card = async () => (await screen.findByText("Public enrollment (Tailscale Funnel)")).closest<HTMLElement>(".mantine-Paper-root")!;
    await renderAt("/admin/tailscale");
    const c = await card();
    expect(((await within(c).findByLabelText("Automatic")) as HTMLInputElement).checked).toBe(true);
    expect(within(c).getByTestId("funnel-auto").textContent).toBe("Closed: no router code open.");
    expect(within(c).getByText("Closed")).toBeTruthy();
    // Off: no confirmation
    fireEvent.click(within(c).getByLabelText("Off"));
    await waitFor(() => expect(writes("PUT", FUNNEL)).toHaveLength(1));
    expect(writes("PUT", FUNNEL)[0]!.body).toEqual({ mode: "off" });
    await waitFor(() => expect(within(c).queryByTestId("funnel-auto")).toBeNull());
    expect(within(c).getByTestId("funnel-mode-help").textContent).toMatch(/^Never published/);
    // On (always): confirmed first
    fireEvent.click(within(c).getByLabelText("On"));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(/Publish the enrollment endpoint to the internet all the time/)).toBeTruthy();
    expect(writes("PUT", FUNNEL)).toHaveLength(1);
    fireEvent.click(within(dialog).getByRole("button", { name: "Publish" }));
    await waitFor(() => expect(writes("PUT", FUNNEL)).toHaveLength(2));
    expect(writes("PUT", FUNNEL)[1]!.body).toEqual({ mode: "on" });
    expect((await screen.findByTestId("funnel-error")).textContent).toContain("add nodeAttrs funnel for tag:segap-mgmt");
    expect(within(await card()).getByText("Not published")).toBeTruthy();
    // Automatic, open for a router code: until when, and for which code, with the public URL
    const until = new Date(Date.now() + 3_600_000).toISOString();
    current = { ...tsFunnel, mode: "auto", enabled: true, state: "on", publicUrl: pub,
      auto: { open: true, until, code: { id: "e9", name: "Depot router", expiresAt: until } } };
    cleanup();
    (await import("../App")).queryClient.clear();
    await renderAt("/admin/tailscale");
    expect((await screen.findByTestId("funnel-url")).textContent).toBe(pub);
    expect(within(await card()).getByText("Published")).toBeTruthy();
    expect(screen.getByTestId("funnel-auto").textContent).toBe(`Open until ${formatDateTime(until)} (router code for Depot router).`);
  });

  it("logged no React errors", () => {
    expect(h.errors).toEqual([]);
  });
});

