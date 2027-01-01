// @vitest-environment jsdom
/*
 * P5: SegAP routers next to phones in the UI. "Phones" became "Devices" (menu, title, dashboard, breadcrumb), the
 * list has a Type column and filter, a router's page shows its own sections (router, radios, uplinks, per-network
 * Tailscale with its login link and actions) instead of the phone's battery and Android, the config editor shows
 * the router fields (bands, 5 GHz width, uplink per network, location, storage) and hides the Android-only ones
 * with segapd's checks, the Topology draws routers with the router icon, and the Enrollment page gives the router's
 * enroll command.
 */
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { Topology } from "@segap/shared";
import { allProblems, readPhoneConfig, validateRouterConfig } from "../lib/phoneConfig";
import { formatDateTime } from "../lib/format";
import { routerEnrollCommand } from "../pages/admin/EnrollmentPage";
import { phoneConfig, routerConfig, routerDevice, routerTelemetry, topology } from "./fixtures";
import { installHarness, ok, pathOf, renderAt } from "./harness";

const h = installHarness();

beforeAll(async () => {
  vi.stubGlobal(
    "DOMMatrixReadOnly",
    class {
      m22 = 1;
    },
  );
  // the app and the pages it loads lazily, up front (the first transform is slow)
  await Promise.all([import("../App"), import("../pages/TopologyPage"), import("../pages/admin/TailscalePage"), import("../pages/admin/EnrollmentPage")]);
}, 120_000);

const writes = (method: string, path: string) => h.requests.filter((r) => r.method === method && pathOf(r.url) === path);

/** The data rows of the table that holds [text]. */
function rows(text: string): HTMLElement[] {
  const table = screen.getAllByText(text).map((el) => el.closest("table")).find((t) => t !== null)!;
  return within(table).getAllByRole("row").slice(1);
}

describe("routers", { timeout: 60_000 }, () => {
  it("calls the list Devices, with a Type column and filter", async () => {
    await renderAt("/devices");
    expect(await screen.findByRole("heading", { name: "Devices" })).toBeTruthy();
    expect(screen.getAllByRole("link", { name: /Devices/ }).length).toBeGreaterThan(0);
    expect(screen.queryByText("Phones", { selector: "a *, a" })).toBeNull();
    await screen.findByText("Depot router");
    expect(screen.getByRole("columnheader", { name: /Type/ })).toBeTruthy();
    const router = rows("Depot router").find((r) => within(r).queryByText("Depot router"))!;
    expect(within(router).getByText("Router")).toBeTruthy();
    expect(within(router).getByText(/GL\.iNet GL-MT1300 · OpenWrt 22\.03\.4/)).toBeTruthy();
    expect(rows("Depot router")).toHaveLength(3);
    fireEvent.click(screen.getByRole("radio", { name: "Routers" }));
    await waitFor(() => expect(rows("Depot router")).toHaveLength(1));
    fireEvent.click(screen.getByRole("radio", { name: "Phones" }));
    await waitFor(() => expect(screen.queryByText("Depot router")).toBeNull());
    expect(screen.getByText("Field S10")).toBeTruthy();
  });

  it("says Devices on the dashboard", async () => {
    await renderAt("/");
    expect(await screen.findByText("Devices online")).toBeTruthy();
    expect(screen.queryByText("Phones online")).toBeNull();
  });

  it("shows a router's own page: router, radios, uplinks and its networks' Tailscale nodes, without battery or Android", async () => {
    await renderAt("/devices/r1");
    expect(await screen.findByText("Tailscale per network (1)")).toBeTruthy();
    // the breadcrumb back to the list (and the menu), and the type
    expect(screen.getAllByRole("link", { name: /Devices/ }).length).toBeGreaterThan(1);
    expect(screen.getAllByText("Router").length).toBeGreaterThan(0);
    expect(screen.getByText("mipsel_24kc")).toBeTruthy();
    expect(screen.getByText("/mnt/sda1")).toBeTruthy();
    expect(screen.getByText("Radios (2)")).toBeTruthy();
    // its status page's warnings
    expect(screen.getByText(/^Guest: its devices are not kept apart/)).toBeTruthy();
    expect(screen.getByText("Uplinks (2)")).toBeTruthy();
    expect(screen.getByText("apcli0")).toBeTruthy();
    expect(screen.queryByText("Android")).toBeNull();
    expect(screen.queryByText("Battery")).toBeNull();
    expect(screen.queryByText("Root")).toBeNull();
    // the node waits for a login: its link and QR code (admins: from GET /devices/r1/ts, never in the telemetry), and the actions
    expect(screen.getByText("waiting for a login")).toBeTruthy();
    expect((await screen.findByRole("link", { name: /Open the login link/ })).getAttribute("href")).toBe("https://login.tailscale.com/a/f4k3r0u73r");
    expect(screen.getByText("waiting for approval")).toBeTruthy();
    expect(await screen.findByText("the server logs it in")).toBeTruthy();
    expect(screen.getByText(/single-use key tagged tag:segap-node/)).toBeTruthy();
  });

  // blocked: a Linux board that can't run Tailscale for a network
  it.each([[undefined, "normal internet", "no internet"], [true, "no internet", "normal internet"]])("says where a network's internet goes while its exit node isn't in use (blocked: %s)", async (blocked, goes, not) => {
    const node = routerTelemetry.ts[0] as { exit: unknown };
    node.exit = { ip: "100.64.0.9", name: "office", online: false, active: false, blocked };
    try {
      await renderAt("/devices/r1");
      expect(await screen.findByText(`not in use: ${goes}`)).toBeTruthy();
      expect(screen.queryByText(`not in use: ${not}`)).toBeNull();
    } finally {
      node.exit = null;
    }
  });

  it("logs a node in automatically and with a pasted key (POST /ts/authkey), and switches automatic login", async () => {
    h.write = (method, url) => {
      if (pathOf(url) === "/api/v1/devices/r1/ts/authkey") return ok({ state: "Running", method: "auto", tag: "tag:segap-node" });
      if (method === "PATCH") return ok({ device: { ...routerDevice, tsAutoLogin: false } });
      return ok({});
    };
    await renderAt("/devices/r1");
    const autoButton = await screen.findByRole("button", { name: /Log in automatically/ });
    // enabled once the server said it can create keys (GET /devices/r1/ts)
    await waitFor(() => expect((autoButton as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(autoButton);
    await waitFor(() => expect(writes("POST", "/api/v1/devices/r1/ts/authkey")).toHaveLength(1));
    expect(writes("POST", "/api/v1/devices/r1/ts/authkey")[0]!.body).toEqual({ group: "g2", auto: true });

    fireEvent.click(screen.getByRole("button", { name: /Log in with a one-off key/ }));
    const dialog = await screen.findByRole("dialog");
    const input = within(dialog).getByLabelText("Auth key");
    fireEvent.change(input, { target: { value: "tskey-client-abc-def" } });
    expect(within(dialog).getByText("An auth key starts with tskey-auth-")).toBeTruthy();
    fireEvent.change(input, { target: { value: "tskey-auth-kTEST1CNTRL-0123456789abcdef" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Log in" }));
    await waitFor(() => expect(writes("POST", "/api/v1/devices/r1/ts/authkey")).toHaveLength(2));
    expect(writes("POST", "/api/v1/devices/r1/ts/authkey")[1]!.body).toEqual({ group: "g2", key: "tskey-auth-kTEST1CNTRL-0123456789abcdef" });

    fireEvent.click(screen.getByRole("switch", { name: /Log nodes in automatically/ }));
    await waitFor(() => expect(writes("PATCH", "/api/v1/devices/r1")).toHaveLength(1));
    expect(writes("PATCH", "/api/v1/devices/r1")[0]!.body).toEqual({ tsAutoLogin: false });
  });

  it("explains why Log in automatically is off when the server cannot create keys", async () => {
    const reason = "The OAuth client lacks the scope Keys → Auth Keys (write): add it to the client in the admin console and store it again";
    h.read = (url) =>
      pathOf(url) === "/api/v1/devices/r1/ts"
        ? ok({ nodeKeys: { tag: "tag:segap-node", source: "default", canMint: false, reason }, autoLogin: true, paused: [], attempts: [], links: [], mintsLastHour: 0, mintsPerHour: 6 })
        : null;
    await renderAt("/devices/r1");
    const button = await screen.findByRole("button", { name: /Log in automatically/ });
    await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(true));
    expect(screen.getAllByText(reason).length).toBeGreaterThan(0);
    expect(screen.queryByText("the server logs it in")).toBeNull();
  });

  it("shows viewers no login link (only admins may ask for it) and no actions", async () => {
    h.read = (url) => {
      const p = pathOf(url);
      if (p === "/api/v1/auth/me") return ok({ user: { id: "u-v", username: "vic", displayName: "Vic", role: "viewer", disabled: false, createdAt: "", lastLoginAt: null } });
      return null;
    };
    await renderAt("/devices/r1");
    expect(await screen.findByText("Tailscale per network (1)")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Log in automatically/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /one-off/ })).toBeNull();
    expect(h.requests.some((r) => pathOf(r.url) === "/api/v1/devices/r1/ts")).toBe(false);
    expect(screen.queryByRole("link", { name: /Open the login link/ })).toBeNull();
    expect(screen.queryByText("Login link")).toBeNull();
  });

  it("offers the OAuth client's tags for SegAP network nodes, and shows the server's warning", async () => {
    await renderAt("/admin/tailscale");
    expect(await screen.findByText("SegAP network nodes")).toBeTruthy();
    expect(await screen.findByText(/tag:segap-node is not one of the OAuth client's tags/)).toBeTruthy();
    const picker = screen.getAllByLabelText("Tag for SegAP network nodes").find((el) => el instanceof HTMLInputElement && el.type !== "hidden") as HTMLInputElement;
    expect(picker.value).toBe("tag:segap-node");
    fireEvent.click(picker);
    const options = (await screen.findAllByRole("option", { hidden: true })).map((o) => o.textContent);
    expect(options).toEqual(["Default (tag:segap-node, once the OAuth client carries it)", "tag:segap-mgmt", "tag:segap-node"]);
  });

  it("edits a router's config with its router fields, without the Android-only ones", async () => {
    await renderAt("/devices/r1/config");
    expect(await screen.findByText("Wi-Fi name (SSID)")).toBeTruthy();
    expect(screen.getByRole("radio", { name: "Both" })).toBeTruthy();
    expect((screen.getByRole("radio", { name: "Both" }) as HTMLInputElement).checked).toBe(true);
    expect(screen.getByText("Channel width (5 GHz)")).toBeTruthy();
    for (const androidOnly of ["Engine", "Wi-Fi adapter for the hotspot", "Access point MAC address (BSSID)", "Phone's own Wi-Fi while the hotspot runs"]) {
      expect(screen.queryByText(androidOnly), androidOnly).toBeNull();
    }
    // 5 GHz only: the 2.4 GHz channels go away
    fireEvent.click(screen.getByRole("radio", { name: "5 GHz" }));
    await waitFor(() => expect(screen.queryByText(/^Channel \(2\.4 GHz\)/)).toBeNull());

    // a network's uplink: automatic, the router's uplinks from its telemetry
    fireEvent.click(screen.getByRole("tab", { name: /Networks/ }));
    fireEvent.click(await screen.findByText("Guest"));
    const drawer = await screen.findByRole("dialog");
    expect(within(drawer).getByText("Uplink")).toBeTruthy();
    expect((within(drawer).getByLabelText("Uplink") as HTMLInputElement).value).toBe("wwan (apcli0)");
    expect(within(drawer).getByRole("switch", { name: "Only this uplink" })).toBeTruthy();
    expect(within(drawer).getByText("Gateway (router) IP")).toBeTruthy();
    fireEvent.click(within(drawer).getByRole("button", { name: "Cancel" }));

    // the Router tab: location and storage, checked as segapd does
    fireEvent.click(screen.getByRole("tab", { name: "Router" }));
    const storage = await screen.findByLabelText("SegAP storage (SD card or USB drive)");
    expect((storage as HTMLInputElement).value).toBe("/mnt/sda1");
    fireEvent.change(storage, { target: { value: "/etc/segap" } });
    expect(await screen.findByText(/not the router's own flash or memory/)).toBeTruthy();
    expect(screen.getByText(/Now 32\.0861/)).toBeTruthy();
    // the save bar counts the new problem
    expect(await screen.findByText(/problem/)).toBeTruthy();
  });

  it("lets a phone's hotspot use a USB Wi-Fi adapter", async () => {
    const adapter = "usb:0e:5e:a1:00:7c:31";
    const config = structuredClone(phoneConfig);
    config.iface = config.profiles[0]!.iface = adapter;
    h.read = (url) => (pathOf(url) === "/api/v1/devices/d1/config" ? ok({ rev: "a1a1a1a1a1a1", config, source: "device", createdAt: new Date().toISOString(), user: null, comment: null }) : null);
    h.write = () => ok({ rev: "b2b2b2b2b2b2", applied: true });
    await renderAt("/devices/d1/config");
    const radio = (name: string | RegExp) => screen.getByRole("radio", { name }) as HTMLInputElement;
    expect(await screen.findByText("Wi-Fi adapter for the hotspot")).toBeTruthy();
    const saved = "USB Wi-Fi adapter 0e:5e:a1:00:7c:31";
    expect(radio(saved).checked).toBe(true);
    fireEvent.click(radio("Built-in Wi-Fi"));
    await waitFor(() => expect(radio("Built-in Wi-Fi").checked).toBe(true));
    // the saved adapter stays a choice; wlan0 turns the phone's Wi-Fi off, the others give it back
    fireEvent.click(radio(/wlan0/));
    await waitFor(() => expect(radio("Turn Wi-Fi off").checked).toBe(true));
    fireEvent.click(radio(saved));
    await waitFor(() => expect(radio("Keep as is").checked).toBe(true));
    fireEvent.click(radio("Any USB Wi-Fi adapter"));
    await waitFor(() => expect(radio("Any USB Wi-Fi adapter").checked).toBe(true));
    expect(screen.queryByText(/Unknown radio interface/)).toBeNull();
    // it saves
    fireEvent.click(screen.getByRole("button", { name: "Review and save" }));
    fireEvent.click(await screen.findByRole("button", { name: "Save to phone" }));
    await waitFor(() => expect(writes("PUT", "/api/v1/devices/d1/config")).toHaveLength(1));
    const put = writes("PUT", "/api/v1/devices/d1/config")[0]!.body as { config: typeof config };
    expect([put.config.iface, put.config.profiles[0]!.iface, put.config.wifiMode]).toEqual(["usb", "usb", "KEEP"]);
  });

  it("checks router configs as segapd does", () => {
    const ok = readPhoneConfig(structuredClone(routerConfig) as Record<string, unknown>);
    expect(allProblems(ok, "openwrt")).toEqual([]);
    // the Android-only checks are not a router's
    for (const iface of ["wlan9", "usb", "usb:0e:5e:a1:00:7c:31"]) expect(allProblems({ ...ok, bssid: "", iface }, "openwrt")).toEqual([]);
    expect(allProblems({ ...ok, bssid: "" }, "android")).toContain("Invalid BSSID");
    const bad = readPhoneConfig({
      ...structuredClone(routerConfig),
      bands: ["2g", "2g"],
      width5: 60,
      location: { lat: 95, lon: 0 },
      tailscaleStorage: "relative/path",
      groups: [
        { ...routerConfig.groups[0]!, uplink: "lan" },
        { ...routerConfig.groups[1]!, uplink: "usb:u9" },
      ],
    });
    expect(validateRouterConfig(bad)).toEqual([
      'Bands must be "2g", "5g" or both',
      "5 GHz width must be 20, 40 or 80 MHz",
      "Home: lan can't be an uplink",
      "Guest: the uplink USB link u9 doesn't exist",
      "Tailscale storage must be an absolute folder path of letters, digits and . _ - / (such as /mnt/sda1)",
      "Location must be {lat, lon} in degrees, or null",
    ]);
    expect(validateRouterConfig(readPhoneConfig({ ...structuredClone(routerConfig), bands: "2g", groups: [{ ...routerConfig.groups[0]!, uplinkStrict: "yes" }] })))
      .toEqual(['Bands must be a list such as ["2g","5g"]', "uplinkStrict must be true or false"]);
    const off = readPhoneConfig({ ...structuredClone(routerConfig), groups: routerConfig.groups.map((g) => ({ ...g, enabled: false })) });
    expect(allProblems(off, "openwrt")[0]).toBe("All networks are switched off - switch one on (Networks tab)");
    // an RC32 that is the router and an internet source may be a network's uplink
    const usb = readPhoneConfig({
      ...structuredClone(routerConfig),
      usbLinks: [{ id: "u1", name: "RC32", serial: "0E5EA100DD60", mode: "RC32_ROUTER", internetSource: true }],
      groups: [{ ...routerConfig.groups[0]!, uplink: "usb:u1" }],
    });
    expect(validateRouterConfig(usb)).toEqual([]);
  });

  it("draws a router in the Topology with the router icon and calls it Router", async () => {
    const t: Topology = structuredClone(topology);
    t.nodes.push({ ...t.nodes.find((n) => n.kind === "phone")!, id: "phone:r1", label: "Depot router", refId: "r1",
      phone: { batteryPct: null, charging: null, appVersion: "0.5.0", model: "GL.iNet GL-MT1300", platform: "openwrt" } });
    t.edges.push({ from: "internet", to: "phone:r1", kind: "uplink", upRssi: null, apRssi: null, rttMs: null, loss: null, at: null });
    h.read = (url) => (pathOf(url) === "/api/v1/topology" ? ok(t) : null);
    await renderAt("/topology");
    await screen.findAllByText("Depot router");
    const card = await waitFor(() => {
      const c = document.querySelector<HTMLElement>('.react-flow [data-kind="phone"][data-platform="openwrt"]');
      expect(c).toBeTruthy();
      return c!;
    });
    expect(within(card).getByText(/router · SegAP 0\.5\.0/)).toBeTruthy();
    expect(card.querySelector('[aria-label="router"], svg.tabler-icon-router')).toBeTruthy();
    const row = rows("Depot router").find((r) => within(r).queryAllByText("Depot router").length > 0)!;
    expect(within(row).getByText("Router")).toBeTruthy();
  });

  it("creates a router code on the Enrollment page (1 h by default) and gives the router's enroll command", async () => {
    expect(routerEnrollCommand("https://segap-mgmt.example.ts.net", "K7Q2-M9XD-4H")).toBe(
      `segapd ctl mgmt_enroll '{"server":"https://segap-mgmt.example.ts.net","code":"K7Q2-M9XD-4H"}'`,
    );
    h.write = (_method, url, body) =>
      pathOf(url) === "/api/v1/enrollments"
        ? ok({ enrollment: { id: "e2", kind: (body as { kind: string }).kind, name: null, siteId: null, createdAt: new Date().toISOString(),
            expiresAt: new Date(Date.now() + 3_600_000).toISOString(), usedAt: null, deviceId: null, createdBy: "admin" },
            code: "K7Q2-M9XD-4H", link: "segap://mgmt/enroll?s=x&c=K7Q2-M9XD-4H", serverUrl: "https://segap-mgmt.example.ts.net", publicEnrollUrl: null })
        : ok({});
    await renderAt("/admin/enrollment");
    fireEvent.click(await screen.findByRole("button", { name: /New code|Create/ }));
    const form = await screen.findByRole("dialog");
    fireEvent.click(within(form).getByLabelText("Router or Linux board"));
    expect(within(form).getByTestId("enroll-kind-help").textContent).toMatch(/A router code also works through public enrollment/);
    expect((within(form).getByLabelText("Valid for (hours)") as HTMLInputElement).value).toBe("1");
    fireEvent.click(within(form).getByRole("button", { name: /Create code/ }));
    await waitFor(() => expect(writes("POST", "/api/v1/enrollments")).toHaveLength(1));
    expect(writes("POST", "/api/v1/enrollments")[0]!.body).toEqual({ kind: "router", hours: 1 });
    expect((await screen.findByTestId("router-enroll-command")).textContent).toBe(
      `segapd ctl mgmt_enroll '{"server":"https://segap-mgmt.example.ts.net","code":"K7Q2-M9XD-4H"}'`,
    );
    expect(screen.getByText(/SegAP → Management/)).toBeTruthy();
    expect(screen.queryByTestId("router-public-note")).toBeNull();
    expect(screen.getByTestId("router-tailnet-note").textContent).toMatch(/Public enrollment \(for a router without Tailscale\) is not available on this server/);
  });

  it("creates a phone code (24 h) by default: the QR code, no router command", async () => {
    h.write = (_method, url, body) =>
      pathOf(url) === "/api/v1/enrollments"
        ? ok({ enrollment: { id: "e4", kind: (body as { kind: string }).kind, name: null, siteId: null, createdAt: new Date().toISOString(),
            expiresAt: new Date(Date.now() + 86_400_000).toISOString(), usedAt: null, deviceId: null, createdBy: "admin" },
            code: "P7Q2-M9XD-4H", link: "segap://mgmt/enroll?u=x&c=P7Q2-M9XD-4H", serverUrl: "https://segap-mgmt.example.ts.net", publicEnrollUrl: null })
        : ok({});
    await renderAt("/admin/enrollment");
    fireEvent.click(await screen.findByRole("button", { name: /New code|Create/ }));
    const form = await screen.findByRole("dialog");
    expect((within(form).getByLabelText("Valid for (hours)") as HTMLInputElement).value).toBe("24");
    fireEvent.click(within(form).getByRole("button", { name: /Create code/ }));
    await waitFor(() => expect(writes("POST", "/api/v1/enrollments")).toHaveLength(1));
    expect(writes("POST", "/api/v1/enrollments")[0]!.body).toEqual({ kind: "device", hours: 24 });
    expect(await screen.findByText("P7Q2-M9XD-4H")).toBeTruthy();
    expect(screen.queryByTestId("router-enroll-command")).toBeNull();
  });

  it("gives the public enrollment URL in a router code's command while public enrollment (Tailscale Funnel) is on", async () => {
    const pub = "https://segap-mgmt.example.ts.net:8443/api/v1/agent/enroll";
    expect(routerEnrollCommand("https://segap-mgmt.example.ts.net", "K7Q2-M9XD-4H", pub)).toBe(
      `segapd ctl mgmt_enroll '{"server":"https://segap-mgmt.example.ts.net","code":"K7Q2-M9XD-4H","publicUrl":"${pub}"}'`,
    );
    h.write = (_method, url) =>
      pathOf(url) === "/api/v1/enrollments"
        ? ok({ enrollment: { id: "e3", kind: "router", name: null, siteId: null, createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
            usedAt: null, deviceId: null, createdBy: "admin" }, code: "K7Q2-M9XD-4H",
            link: `segap://mgmt/enroll?u=x&c=K7Q2-M9XD-4H&p=${encodeURIComponent(pub)}`, serverUrl: "https://segap-mgmt.example.ts.net", publicEnrollUrl: pub,
            publicEnroll: { mode: "on", state: "on", error: null } })
        : ok({});
    await renderAt("/admin/enrollment");
    fireEvent.click(await screen.findByRole("button", { name: /New code|Create/ }));
    const form = await screen.findByRole("dialog");
    fireEvent.click(within(form).getByLabelText("Router or Linux board"));
    fireEvent.click(within(form).getByRole("button", { name: /Create code/ }));
    expect((await screen.findByTestId("router-enroll-command")).textContent).toContain(`"publicUrl":"${pub}"`);
    expect(screen.getByText(pub)).toBeTruthy();
    expect(screen.getByTestId("router-public-note").textContent).toMatch(/Public enrollment is on \(always\)\. A router without Tailscale enrolls through the public address/);
  });

  /** Creates a router code whose answer carries [publicEnroll]; returns the dialog. */
  async function routerCodeWith(publicEnroll: unknown, publicEnrollUrl: string | null) {
    const expiresAt = new Date(Date.now() + 3_600_000).toISOString();
    h.write = (_method, url) =>
      pathOf(url) === "/api/v1/enrollments"
        ? ok({ enrollment: { id: "e5", kind: "router", name: null, siteId: null, createdAt: new Date().toISOString(), expiresAt, usedAt: null, deviceId: null,
            createdBy: "admin" }, code: "R7Q2-M9XD-4H", link: "segap://mgmt/enroll?u=x&c=R7Q2-M9XD-4H", serverUrl: "https://segap-mgmt.example.ts.net",
            publicEnrollUrl, publicEnroll })
        : ok({});
    await renderAt("/admin/enrollment");
    fireEvent.click(await screen.findByRole("button", { name: /New code|Create/ }));
    const form = await screen.findByRole("dialog");
    fireEvent.click(within(form).getByLabelText("Router or Linux board"));
    fireEvent.click(within(form).getByRole("button", { name: /Create code/ }));
    await screen.findByTestId("router-enroll-command");
    return expiresAt;
  }

  it("Automatic: the router dialog says public enrollment opens now and closes when the code is used or expires, and the first-time DNS delay", async () => {
    const pub = "https://segap-mgmt.example.ts.net:8443/api/v1/agent/enroll";
    const expiresAt = await routerCodeWith({ mode: "auto", state: "on", error: null }, pub);
    const note = screen.getByTestId("router-public-note").textContent!;
    expect(note).toContain(`Public enrollment opens now and closes when this code is used or at ${formatDateTime(expiresAt)}.`);
    expect(note).toMatch(/can take a few minutes to work the first time/);
    expect(screen.queryByTestId("router-public-problem")).toBeNull();
    expect((await screen.findByTestId("router-enroll-command")).textContent).toContain(`"publicUrl":"${pub}"`);
  });

  it("Automatic but not published (the tailnet policy): the dialog says why, with a link to the setting", async () => {
    await routerCodeWith({ mode: "auto", state: "error", error: "The tailnet policy does not allow Funnel for this server: add nodeAttrs funnel for tag:segap-mgmt" }, null);
    const problem = screen.getByTestId("router-public-problem");
    expect(problem.textContent).toMatch(/Not published yet: The tailnet policy does not allow Funnel/);
    expect(within(problem).getByRole("link").getAttribute("href")).toBe("/admin/tailscale");
  });

  it("Off: the router dialog says the code works only over the tailnet and links to the setting", async () => {
    await routerCodeWith({ mode: "off", state: "off", error: null }, null);
    const note = screen.getByTestId("router-tailnet-note");
    expect(note.textContent).toMatch(/^Public enrollment is off: this code works only over the tailnet/);
    expect(within(note).getByRole("link", { name: /Public enrollment/ }).getAttribute("href")).toBe("/admin/tailscale");
    expect(screen.queryByTestId("router-public-note")).toBeNull();
  });

  it("removing a router offers (on by default) to remove its Tailscale machines too; a phone is not asked", async () => {
    h.write = (_method, url) =>
      pathOf(url) === "/api/v1/devices/r1" ? ok({ tailnet: { removed: [{ group: "router", nodeId: "nR1", name: "depot-router" }], failed: [], skipped: null } }) : ok({});
    await renderAt("/devices/r1");
    fireEvent.click(await screen.findByRole("button", { name: /^Remove/ }));
    const dialog = await screen.findByRole("dialog");
    const box = within(dialog).getByLabelText("Also remove its Tailscale machines from the tailnet") as HTMLInputElement;
    expect(box.checked).toBe(true);
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove router" }));
    await waitFor(() => expect(writes("DELETE", "/api/v1/devices/r1")).toHaveLength(1));
    expect(writes("DELETE", "/api/v1/devices/r1")[0]!.url).toMatch(/[?&]removeTailnet=1/);
    expect(await screen.findByText(/Removed from the tailnet: depot-router/)).toBeTruthy();
  });

  it("removing a router without its Tailscale machines when unticked", async () => {
    await renderAt("/devices/r1");
    fireEvent.click(await screen.findByRole("button", { name: /^Remove/ }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByLabelText("Also remove its Tailscale machines from the tailnet"));
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove router" }));
    await waitFor(() => expect(writes("DELETE", "/api/v1/devices/r1")).toHaveLength(1));
    expect(writes("DELETE", "/api/v1/devices/r1")[0]!.url).not.toMatch(/removeTailnet/);
  });

  it("chooses the tag of SegAP network nodes and creates a one-off key on Admin → Tailscale", async () => {
    h.write = (_method, url) => {
      if (pathOf(url) === "/api/v1/tailscale/keys/one-off") {
        return ok({ key: "tskey-auth-kONE1CNTRL-abcdef0123456789", id: "kONE1CNTRL", expiresAt: new Date(Date.now() + 3_600_000).toISOString(), tags: ["tag:segap-node"] });
      }
      return ok({});
    };
    await renderAt("/admin/tailscale");
    expect(await screen.findByText("SegAP network nodes")).toBeTruthy();
    expect(await screen.findByText("Nodes get")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Create a one-off login key/ }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: /Create the key/ }));
    expect((await screen.findByTestId("one-off-key")).textContent).toBe("tskey-auth-kONE1CNTRL-abcdef0123456789");
    expect(writes("POST", "/api/v1/tailscale/keys/one-off")[0]!.body).toEqual({ description: "segap one-off key" });
  });

  it("logged no React errors", () => {
    expect(h.errors).toEqual([]);
  });
});
