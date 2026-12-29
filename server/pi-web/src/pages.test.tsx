// @vitest-environment jsdom
/* The other flows: setup, login, first steps, passwords, devices, boards, Tailscale, management, updates. */
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { PASSWORD, SETUP_CODE } from "../mock/pi";
import { NASTY } from "../mock/world";
import { group, installHarness, press, type } from "./test/harness";

const h = installHarness();
const field = (label: string) => screen.getByLabelText(label, { selector: "input" });
const fill = (label: string, value: string) => fireEvent.change(field(label), { target: { value } });

describe("the first visit and the login", { timeout: 120_000 }, () => {
  it("sets the first password with the code, then goes to the first steps and starts the Wi-Fi", async () => {
    await h.open("new");
    await screen.findByText("Welcome");
    fireEvent.click(screen.getByText("No code, or it doesn't work?"));
    expect(screen.getByText("sudo segapd webui setup-code")).toBeTruthy();
    type("Setup code", "0000");
    fill("New password", "short");
    fill("The password again", "short");
    await press("Set the password");
    expect(screen.getByText("Use at least 10 characters.")).toBeTruthy();
    expect(h.calls).not.toContain("setup");
    fill("New password", "a-new-password");
    fill("The password again", "a-new-password");
    await press("Set the password");
    expect(await screen.findByText("Wrong setup code. 4 tries left with this code.")).toBeTruthy();
    type("Setup code", SETUP_CODE);
    await press("Set the password");

    // the pages are loaded only now
    expect(await screen.findByText("First steps", {}, { timeout: 60_000 })).toBeTruthy();
    await press("Next");
    expect(await screen.findByText("Now: USB Wi-Fi adapter (wlan1)")).toBeTruthy();
    await press("Next");
    fireEvent.click(await screen.findByRole("switch", { name: "Guest may reach the home network" }));
    await press("Start the Wi-Fi");
    expect(await screen.findByText("Your Wi-Fi is on", {}, { timeout: 30_000 })).toBeTruthy();
    // 5 GHz beside the Pi's own Wi-Fi on 2.4 GHz
    expect(h.pi.stored()).toMatchObject({ bands: ["5g"], ssid: "SegAP" });
    expect(h.pi.platform()).toEqual({ country: "DE", radios: {} });
    expect(group(h, "g2")["uplinkLan"]).toBe(false);
    expect(group(h, "g1")["uplinkLan"]).toBeUndefined();
  });

  it("says what to do without a suitable radio", async () => {
    await h.open("firstradio");
    await press("Next");
    expect(await screen.findByText("No suitable Wi-Fi")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Next" })).toBeNull();
  });

  it("logs in, and waits as long as the Pi says after wrong passwords", async () => {
    await h.open("login");
    await screen.findByLabelText("Password", { selector: "input" });
    expect(h.calls).toEqual(["session"]);
    for (let i = 0; i < 5; i++) {
      fill("Password", "wrong");
      await press("Log in");
      await waitFor(() => expect(h.calls.filter((c) => c === "login")).toHaveLength(i + 1));
      await waitFor(() => expect(screen.queryByText(/Wrong password/)).toBeTruthy());
      await waitFor(() => expect((field("Password") as HTMLInputElement).value).toBe(""));
    }
    expect((await screen.findByRole("button", { name: /^Wait \d s$/ }) as HTMLButtonElement).disabled).toBe(true);
    h.ahead += 5;
    fill("Password", PASSWORD);
    fireEvent.click(await screen.findByRole("button", { name: "Log in" }));
    expect(await screen.findByText("9 devices on the Wi-Fi")).toBeTruthy();
  });

  it("asks for the password when the session ends, and still has the edits", async () => {
    await h.open("normal", "networks");
    fireEvent.click(await screen.findByRole("switch", { name: "Switch Guests" }));
    await screen.findByText("Unsaved changes");
    h.pi.endSession();
    expect(await screen.findByText("Log in again")).toBeTruthy();
    const calls = h.calls.length;
    await new Promise((r) => setTimeout(r, 6000));
    expect(h.calls.length).toBe(calls); // nothing is asked without a session
    fill("Password", PASSWORD);
    await press("Log in");
    await waitFor(() => expect(screen.queryByText("Log in again")).toBeNull());
    expect(screen.getByText("Unsaved changes")).toBeTruthy();
  });
});

describe("the pages", { timeout: 120_000 }, () => {
  it("asks for one password only when it is shown, and stores nothing", async () => {
    await h.open("normal", "networks");
    const button = await screen.findByRole("button", { name: "Password and QR code of Guests" });
    expect(h.calls).not.toContain("rpc/secret_get");
    fireEvent.click(button);
    expect((await screen.findByTestId("password")).textContent).toBe("guests-mock-1234");
    expect(h.bodies[h.calls.indexOf("rpc/secret_get")]).toEqual({ kind: "network", id: "g2" });
    expect(JSON.stringify([{ ...localStorage }, { ...sessionStorage }, window.location.href])).not.toContain("mock-1234");
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    await waitFor(() => expect(document.body.textContent).not.toContain("guests-mock-1234"));
  });

  it("gives a paused network other addresses", async () => {
    await h.open("suspended", "networks");
    expect(await screen.findByText("Cameras is paused")).toBeTruthy();
    await press("Give it other addresses");
    expect(await screen.findByText(/New addresses: 192\.168\.10\.0\/24/)).toBeTruthy();
  });

  it("refuses a network with the addresses of the home network", async () => {
    await h.open("normal", "networks");
    await press("Add network");
    const form = within(await screen.findByRole("dialog"));
    fireEvent.click(form.getByRole("button", { name: "Addresses" }));
    fireEvent.change(await form.findByLabelText("The Pi's address here (gateway)"), { target: { value: "192.168.1.200" } });
    fireEvent.click(form.getByRole("button", { name: "Add network" }));
    expect(await form.findByText(/overlaps 192\.168\.1\.0\/24, the network the Pi itself is connected to/)).toBeTruthy();
  });

  it("finds devices, shows their names as text, and blocks one from its row", async () => {
    await h.open("normal", "devices");
    expect((await screen.findAllByText(NASTY)).length).toBe(2); // in the list and the map
    expect(document.querySelector("main img")).toBeNull();
    fireEvent.change(screen.getByRole("textbox", { name: "Search" }), { target: { value: "bens" } });
    expect(await screen.findByText("1 of 11 devices")).toBeTruthy();
    await press("Actions for Bens-Laptop");
    fireEvent.click(await screen.findByText("Block it in all networks"));
    expect(await screen.findByText("Unsaved changes")).toBeTruthy();
    expect(screen.getByText("blocked")).toBeTruthy();
    await press("Actions for Bens-Laptop");
    fireEvent.click(await screen.findByText("Give it a fixed IP"));
    await press("Add");
    expect(await screen.findByText("fixed IP")).toBeTruthy();
  });

  it("adds a HaLow board at once, but not over unsaved changes", async () => {
    await h.open("normal", "usb");
    fireEvent.click((await screen.findAllByRole("button", { name: "Add" }))[0]!);
    const form = within(await screen.findByRole("dialog"));
    fireEvent.click(form.getByRole("button", { name: "Fill in from the board" }));
    fireEvent.click(form.getByRole("button", { name: "Add board" }));
    await waitFor(() => expect((h.pi.stored()["usbLinks"] as unknown[]).length).toBe(2));
    expect(h.bodies[h.calls.indexOf("rpc/usb_link_save")]).toMatchObject({ link: { serial: "020000000002", mode: "RC32_ROUTER", remoteSubnets: ["192.168.151.0/24"] }, reachFrom: [] });
    fireEvent.click(await screen.findByText("Networks", { selector: ".mantine-NavLink-label" }));
    fireEvent.click(await screen.findByRole("switch", { name: "Switch Guests" }));
    fireEvent.click(screen.getByText("USB", { selector: ".mantine-NavLink-label" }));
    expect(await screen.findByText(/Boards can be changed after/)).toBeTruthy();
    expect((screen.getAllByRole("button", { name: "Edit" })[0] as HTMLButtonElement).disabled).toBe(true);
  });

  it("shows the board's own USB port only where there is one", async () => {
    await h.open("usbport", "usb");
    expect(await screen.findByText("USB port")).toBeTruthy();
  });

  it("asks before Stop, and starts again", async () => {
    await h.open("normal", "status");
    await press("Stop");
    expect(h.calls).not.toContain("rpc/stop");
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Stop" }));
    expect(await screen.findByText("Stopped")).toBeTruthy();
    await press("Start");
    expect(await screen.findByText("Running")).toBeTruthy();
  });

  it("changes the password with the present one", async () => {
    await h.open("normal", "system");
    await screen.findByText("Why the browser warns");
    fill("Present password", "wrong");
    fill("New password", "another-password");
    fill("New password again", "another-password");
    await press("Change the password");
    expect(await screen.findByText("Wrong password.")).toBeTruthy();
    fill("Present password", PASSWORD);
    await press("Change the password");
    expect(await screen.findByText(/^The password is changed/)).toBeTruthy();
    expect(h.bodies.at(-1)).toEqual({ current: PASSWORD, new: "another-password" });
  });

  it("installs an update after saying that the Wi-Fi goes off, and waits while the Pi is gone", async () => {
    await h.open("normal", "system");
    await press("Look for updates");
    await press("Install");
    const dialog = within(await screen.findByRole("dialog"));
    expect(dialog.getByText(/The Wi-Fi is off while SegAP is replaced/)).toBeTruthy();
    fireEvent.click(dialog.getByRole("button", { name: "Install" }));
    expect(await screen.findByText("Updating to 1.1.0-1")).toBeTruthy();
    expect(h.bodies[h.calls.indexOf("rpc/upgrade_release")]).toEqual({ version: "1.1.0-1" });
    h.ahead += 6;
    expect(await screen.findByText(/SegAP is being replaced/)).toBeTruthy();
    h.ahead += 6;
    expect(await screen.findByText("SegAP 1.1.0-1 is installed")).toBeTruthy();
  });

  it("leaves the management server and connects again with a link", async () => {
    await h.open("normal", "management");
    await press("Leave this server");
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Leave" }));
    expect(await screen.findByText("Not connected to a server")).toBeTruthy();
    type("Address or link", "segap://mgmt/enroll?u=https%3A%2F%2Fsegap-mgmt.example.ts.net&c=CODE");
    await press("Connect");
    expect(await screen.findByText(/^Connected to Example server/)).toBeTruthy();
    expect(Object.keys(h.bodies[h.calls.indexOf("rpc/mgmt_enroll")]!)).toEqual(["link"]);
  });

  it("signs a network in to Tailscale with a key, which it forgets", async () => {
    await h.open("normal", "tailscale");
    expect((await screen.findByRole("link", { name: "Sign in" })).getAttribute("href")).toMatch(/^https:/);
    await press("Use a key instead");
    fill("Auth key", "tskey-auth-mock12345");
    await press("Sign in with the key");
    await waitFor(() => expect(screen.getAllByText("Signed in")).toHaveLength(2));
    expect(document.body.innerHTML).not.toContain("tskey-auth-mock");
  });

  it("filters the log", async () => {
    await h.open("normal", "logs");
    expect(await screen.findByText("200 lines")).toBeTruthy();
    fireEvent.click(screen.getByRole("switch", { name: "Only problems" }));
    expect(await screen.findByText(/^\d+ of 200 lines$/)).toBeTruthy();
    expect(within(screen.getByRole("log")).queryByText(/apply confirmed/)).toBeNull();
  });

  it.each(["empty", "many", "trouble", "stopped", "failed", "noradio", "builtin"] as const)("opens every page on a Pi in the state %s", async (scenario) => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    await h.open(scenario, "status");
    for (const label of ["Status", "Devices", "Networks", "USB", "Wi-Fi", "Profiles", "Fixed IPs", "Tailscale", "Management", "System", "Logs"]) {
      fireEvent.click(await screen.findByText(label, { selector: ".mantine-NavLink-label" }));
      await screen.findByRole("heading", { level: 2, name: label });
    }
    expect(errors.mock.calls.filter(([m]) => !String(m).includes("not wrapped in act"))).toEqual([]);
    errors.mockRestore();
  });
});
