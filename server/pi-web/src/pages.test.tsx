// @vitest-environment jsdom
/* The other flows: setup, login, first steps, passwords, devices, boards, Tailscale, management, updates. */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { PASSWORD, SETUP_CODE } from "../mock/pi";
import { NASTY } from "../mock/world";
import type { PlatformInfo } from "./types";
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
    // another program holds the password files: nothing is lost, and the same button does it later
    const handle = h.pi.handle;
    const busy = { error: "Another program is changing the board's accounts. Try again in a moment.", code: "busy" };
    h.pi = { ...h.pi, handle: (m, path, body, by) => (path.endsWith("/setup") ? { status: 423, body: busy } : handle(m, path, body, by)) };
    await press("Set the password");
    expect(await screen.findByText(busy.error)).toBeTruthy();
    expect((screen.getByLabelText("Setup code") as HTMLInputElement).value).toBe(SETUP_CODE);
    h.pi = { ...h.pi, handle };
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

  it("offers 5 GHz also on a Pi that never had a country", async () => {
    await h.open("nocountry");
    const next = (await screen.findByRole("button", { name: "Next" })) as HTMLButtonElement;
    expect(next.disabled).toBe(true);
    fireEvent.click(screen.getByRole("combobox", { name: "Country" }));
    fireEvent.click(await screen.findByText("Austria (AT)"));
    await press("Next");
    expect(await screen.findByText("Now: USB Wi-Fi adapter (wlan1)")).toBeTruthy();
    expect(screen.queryByText(/not allowed for an access point/)).toBeNull();
    await press("Next");
    await press("Start the Wi-Fi");
    expect(await screen.findByText("Your Wi-Fi is on", {}, { timeout: 30_000 })).toBeTruthy();
    expect(h.pi.stored()).toMatchObject({ bands: ["5g"] });
    expect(h.pi.platform().country).toBe("AT");
  });

  it("doesn't say that the Wi-Fi is on when it is not, and says why", async () => {
    await h.open("first");
    const handle = h.pi.handle;
    h.pi = {
      ...h.pi,
      handle: (m, path, body, by) => {
        const a = handle(m, path, body, by);
        return path.endsWith("/status") && a.status === 200 ? { ...a, body: { ...(a.body as object), radios: [], warnings: ["SegAP's 5 GHz access point is down: hostapd ended at once"] } } : a;
      },
    };
    await press("Next");
    await screen.findByText("Now: USB Wi-Fi adapter (wlan1)");
    await press("Next");
    await press("Start the Wi-Fi");
    expect(await screen.findByText("The Wi-Fi is not on yet", {}, { timeout: 30_000 })).toBeTruthy();
    expect(screen.getByText("SegAP's 5 GHz access point is down: hostapd ended at once.")).toBeTruthy();
    expect(screen.queryByText("Your Wi-Fi is on")).toBeNull();
  });

  it("shows what the Pi says when it can't let anybody in", async () => {
    await h.open("login");
    cleanup();
    h.pi = { ...h.pi, handle: () => ({ status: 503, body: { error: "This device has no account segapduser: install SegAP's package again.", code: "missing" } }) };
    const { App } = await import("./App");
    render(<App />);
    expect(await screen.findByText("This device has no account segapduser: install SegAP's package again.")).toBeTruthy();
  });

  it("warns of a weak adapter where the radio is chosen", async () => {
    await h.open("first");
    const handle = h.pi.handle;
    const weak = "often starts badly as an access point. Another USB Wi-Fi adapter is better";
    h.pi = {
      ...h.pi,
      handle: (m, path, body, by) => {
        const a = handle(m, path, body, by);
        const info = a.body as PlatformInfo;
        return Array.isArray(info?.countries) ? { ...a, body: { ...info, radios: info.radios.map((r) => (r.bus === "usb" ? { ...r, weak } : r)) } } : a;
      },
    };
    cleanup();
    vi.resetModules(); // what was loaded before is forgotten
    const { App } = await import("./App");
    render(<App />);
    await press("Next");
    expect(await screen.findByText("Now: USB Wi-Fi adapter (wlan1)")).toBeTruthy();
    expect(screen.getAllByText(`This Wi-Fi ${weak}.`)).toHaveLength(1);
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
  it.each(["wifi", "profiles"])("offers only the channel widths the adapter has: %s", async (page) => {
    await h.open("normal", page);
    const handle = h.pi.handle;
    h.pi = {
      ...h.pi,
      handle: (m, path, body, by) => {
        const a = handle(m, path, body, by);
        if (!path.endsWith("/platform_get")) return a;
        const info = a.body as PlatformInfo;
        return { ...a, body: { ...info, radios: info.radios.map((r) => ({ ...r, widths: { "2g": [20], "5g": [20, 40] } })) } };
      },
    };
    if (page === "profiles") fireEvent.click((await screen.findAllByRole("button", { name: "Edit" }))[0]!);
    const options = async (label: string) => {
      const list = (await screen.findByRole("combobox", { name: label })) as HTMLInputElement;
      fireEvent.click(list);
      const box = await waitFor(() => document.getElementById(list.getAttribute("aria-controls")!)!);
      return within(box).getAllByRole("option", { hidden: true }).map((o) => o.textContent);
    };
    expect(await options("Channel width (5 GHz)")).toEqual(["As wide as possible", "20 MHz", "40 MHz"]);
    fireEvent.click(screen.getByRole("radio", { name: "2.4 GHz" }));
    expect(await options("Channel width (2.4 GHz)")).toEqual(["20 MHz"]);
  });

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

  it("says when nobody can join with the code", async () => {
    await h.open("normal", "networks");
    await press("Password and QR code of Field");
    expect(await screen.findByText(/^This network is switched off/)).toBeTruthy();
    // and the password is gone when the login ends
    expect(screen.getByTestId("password").textContent).toBe("field-mock-1234");
    h.pi.endSession();
    await screen.findByText("Log in again");
    await waitFor(() => expect(document.body.textContent).not.toContain("field-mock-1234"));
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
    fill("New password", "a-third-password");
    fill("New password again", "a-third-password");
    for (let i = 1; i <= 6; i++) {
      fill("Present password", "wrong");
      await press("Change the password");
      await waitFor(() => expect(h.calls.filter((c) => c === "password")).toHaveLength(2 + i));
      await waitFor(() => expect(screen.getByRole("button", { name: "Change the password" }).hasAttribute("data-loading")).toBe(false));
    }
    // the wait once, not twice
    expect(screen.getByText(/^Too many tries\. Try again in \d+ s\.$/)).toBeTruthy();
  });

  it("installs an update after saying that the Wi-Fi goes off, and waits while the Pi is gone", async () => {
    await h.open("normal", "system");
    // an earlier try with the same version failed
    const { handle } = h.pi;
    let before = true;
    h.pi = { ...h.pi, handle: (m, path, body, by) => {
      if (path.endsWith("/upgrade_release")) before = false;
      const a = handle(m, path, body, by);
      return before && path.endsWith("/upgrade_status") ? { status: 200, body: { ...(a.body as object), result: { ok: false, to: "1.1.0-1", message: "no space left" } } } : a;
    } };
    // the answers take a while, as over a real network
    const { fetch } = globalThis;
    vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => {
      if (path.endsWith("/upgrade_status")) await new Promise((r) => setTimeout(r, 200));
      return fetch(path, init);
    });
    const failed = vi.fn();
    const seen = new MutationObserver(() => screen.queryByText("The update failed") && failed());
    seen.observe(document.body, { childList: true, subtree: true });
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
    seen.disconnect();
    vi.stubGlobal("fetch", fetch);
    expect(failed).not.toHaveBeenCalled();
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

  it("says where a network's internet goes while its exit node isn't in use", async () => {
    await h.open("normal", "tailscale");
    const handle = h.pi.handle;
    const exit = (as: string) => {
      h.pi = { ...h.pi, handle: (...args) => JSON.parse(JSON.stringify(handle(...args)).replace(/"active":true/g, as)) as ReturnType<typeof handle> };
    };
    exit('"active":false');
    expect(await screen.findByText(/The network uses the Pi's normal internet meanwhile/)).toBeTruthy();
    expect(document.body.textContent).not.toContain("has no internet");
    exit('"active":false,"blocked":true');
    expect(await screen.findByText(/The network has no internet\. To use/, {}, { timeout: 10_000 })).toBeTruthy();
    expect(document.body.textContent).not.toContain("normal internet meanwhile");
  });

  it("filters the log", async () => {
    await h.open("normal", "logs");
    expect(await screen.findByText("230 lines")).toBeTruthy();
    fireEvent.click(screen.getByRole("switch", { name: "Only problems" }));
    expect(await screen.findByText(/^\d+ of 230 lines$/)).toBeTruthy();
    expect(within(screen.getByRole("log")).queryByText(/apply confirmed/)).toBeNull();
  });

  it("shows the log from before the last restart, below what came after it", async () => {
    await h.open("normal", "logs");
    await screen.findByText("230 lines");
    const rows = () => [...screen.getByRole("log").children].map((e) => e.textContent ?? "");
    const times = () => rows().map((r) => /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d/.exec(r)?.[0] ?? r);
    expect(times().indexOf("Before the last restart")).toBe(200);
    expect(times()[199]! > times()[201]!).toBe(true);
    fireEvent.click(screen.getByText("Oldest first"));
    expect(times().indexOf("After the last restart")).toBe(30);
    expect(times()[29]! < times()[31]!).toBe(true);
  });

  it("has no such part where nothing was kept", async () => {
    await h.open("empty", "logs");
    await screen.findByText("200 lines");
    expect(screen.queryByText(/last restart/)).toBeNull();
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
