// @vitest-environment jsdom
/*
 * The address plan in the UI (ADDRESS-PLAN.md): Admin → Settings → Address plan with the pool, what turning it on
 * does, a confirm and then what moved device by device; the devices' blocks and networks with their issues;
 * "Renumber now" for one device and for all; read-only for viewers at /address-plan; the line on a device's page;
 * and the configuration editor's new network taking the next free /24 of the device's block.
 */
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { beforeAll, describe, expect, it } from "vitest";
import type { AddressPlanView, RenumberResult } from "@segap/shared";
import { addressPlan, admin, phoneConfig } from "./fixtures";
import { installHarness, ok, pathOf, renderAt } from "./harness";

const h = installHarness();

beforeAll(async () => {
  await Promise.all([import("../App"), import("../pages/admin/SettingsPage"), import("../pages/addressing/AddressPlanPage")]);
}, 120_000);

const writes = (method: string, path: string) => h.requests.filter((r) => r.method === method && pathOf(r.url) === path);
const off: AddressPlanView = {
  ...addressPlan,
  settings: { ...addressPlan.settings, enabled: false },
  devices: addressPlan.devices.map((d) => ({ ...d, block: null, networks: d.networks.map((n) => ({ ...n, issues: [] })) })),
  issues: 0,
};
const moved: RenumberResult = {
  devices: [
    { deviceId: "r1", name: "Depot router", result: "unchanged", moves: [], message: null },
    { deviceId: "d1", name: "Field S10", result: "renumbered", moves: [{ groupId: "g1", name: "Home", from: "192.168.10.0/24", to: "10.192.8.0/24" }], message: "the hotspot restarted with the new subnets" },
    { deviceId: "d2", name: "Spare A52", result: "pending", moves: [{ groupId: "g1", name: "Spare", from: "192.168.50.0/24", to: "10.192.16.0/24" }], message: "offline: renumbered when it connects" },
  ],
  policyReapplied: true,
};

describe("address plan", { timeout: 60_000 }, () => {
  it("is in Admin → Settings: on, the pool, the blocks, and each network with its issues", async () => {
    await renderAt("/admin/settings");
    expect(await screen.findByText("Raw samples (days)")).toBeTruthy();
    expect(await screen.findByText("Address plan")).toBeTruthy();
    expect(screen.getByText("on")).toBeTruthy();
    expect(screen.getAllByText("10.192.0.0/12").length).toBeGreaterThan(0);
    expect(screen.getByText("a /21: 8 networks of /24")).toBeTruthy();
    expect(screen.getByText("2 of 3")).toBeTruthy();
    const row = (name: string) => screen.getByRole("link", { name }).closest("tr")!;
    expect(within(row("Field S10")).getByText("10.192.8.0/21")).toBeTruthy();
    expect(within(row("Field S10")).getByText("older SegAP: the server moves its networks")).toBeTruthy();
    expect(within(row("Field S10")).getByText("Home on Field S10 (192.168.10.0/24) is outside the device's block 10.192.8.0/21")).toBeTruthy();
    expect(within(row("Field S10")).getByText("1 issue")).toBeTruthy();
    expect(within(row("Depot router")).getByText("no issues")).toBeTruthy();
    expect(within(row("Depot router")).getByText("(off)")).toBeTruthy();
    expect(within(row("Spare A52")).getByText("none yet")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Renumber Field S10 now" })).toBeTruthy();
    expect(h.errors).toEqual([]);
  });

  it("turns on after a confirm that says what happens, then shows what moved on each device", async () => {
    h.read = (url) => (pathOf(url) === "/api/v1/addressing" ? ok(off) : null);
    h.write = (_m, url) => (pathOf(url) === "/api/v1/addressing" ? ok({ result: moved, view: addressPlan }) : ok({}));
    await renderAt("/admin/settings");
    expect(await screen.findByText("Turning it on:")).toBeTruthy();
    const pool = screen.getByLabelText("Pool");
    fireEvent.change(pool, { target: { value: "10.192.0.0/24" } });
    expect(await screen.findByText("a pool like 10.192.0.0/12 (a /8 to a /21)")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Turn on…" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(pool, { target: { value: "10.192.0.0/12" } });
    fireEvent.click(screen.getByRole("button", { name: "Turn on…" }));
    const dialog = await screen.findByRole("dialog", { name: "Turn on the address plan?" });
    expect(within(dialog).getByText(/Every connected device's networks move into its block now/)).toBeTruthy();
    expect(within(dialog).getByText(/A phone's hotspot restarts/)).toBeTruthy();
    expect(within(dialog).getByText(/Devices that are offline move when they connect/)).toBeTruthy();
    expect(within(dialog).getByText(/approve it in the Tailscale admin console/)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Turn on" }));
    await waitFor(() => expect(writes("PUT", "/api/v1/addressing")).toHaveLength(1));
    expect(writes("PUT", "/api/v1/addressing")[0]!.body).toEqual({ enabled: true, pool: "10.192.0.0/12" });
    expect(await screen.findByText("The address plan is on: what moved")).toBeTruthy();
    expect(screen.getByText("Home 192.168.10.0/24 → 10.192.8.0/24")).toBeTruthy();
    expect(screen.getByText("moved")).toBeTruthy();
    expect(screen.getByText("moves when it connects")).toBeTruthy();
    expect(screen.getByText("no change")).toBeTruthy();
    expect(screen.getByText("the hotspot restarted with the new subnets")).toBeTruthy();
    expect(screen.getByText(/The access policy was applied again with the new subnets/)).toBeTruthy();
  });

  it("renumbers one device and every device, each after a confirm", async () => {
    h.write = (_m, url, body) =>
      pathOf(url) === "/api/v1/addressing/renumber"
        ? ok({ result: (body as { deviceId?: string }).deviceId ? { devices: [moved.devices[1]], policyReapplied: false } : moved, view: addressPlan })
        : ok({});
    await renderAt("/admin/settings");
    fireEvent.click(await screen.findByRole("button", { name: "Renumber Field S10 now" }));
    fireEvent.click(within(await screen.findByRole("dialog", { name: "Renumber Field S10 now?" })).getByRole("button", { name: "Renumber now" }));
    await waitFor(() => expect(writes("POST", "/api/v1/addressing/renumber")).toHaveLength(1));
    expect(writes("POST", "/api/v1/addressing/renumber")[0]!.body).toEqual({ deviceId: "d1" });
    expect(await screen.findByText("Renumbered Field S10")).toBeTruthy();
    expect(screen.getByText(/The access policy wasn't applied again/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Renumber all now…" }));
    fireEvent.click(within(await screen.findByRole("dialog", { name: "Renumber every device now?" })).getByRole("button", { name: "Renumber now" }));
    await waitFor(() => expect(writes("POST", "/api/v1/addressing/renumber")).toHaveLength(2));
    expect(writes("POST", "/api/v1/addressing/renumber")[1]!.body).toEqual({});
    expect(await screen.findByText("Renumbered every device")).toBeTruthy();
  });

  it("turns off after a confirm, and changes the pool", async () => {
    await renderAt("/admin/settings");
    const pool = await screen.findByLabelText("Pool");
    expect((screen.getByRole("button", { name: "Change the pool…" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(pool, { target: { value: "10.200.0.0/16" } });
    fireEvent.click(screen.getByRole("button", { name: "Change the pool…" }));
    const change = await screen.findByRole("dialog", { name: "Change the pool to 10.200.0.0/16?" });
    expect(within(change).getByText(/Every device gets a new block from 10.200.0.0\/16/)).toBeTruthy();
    fireEvent.click(within(change).getByRole("button", { name: "Cancel" }));
    fireEvent.click(screen.getByRole("button", { name: "Turn off…" }));
    const dialog = await screen.findByRole("dialog", { name: "Turn off the address plan?" });
    expect(within(dialog).getByText(/every network keeps the subnet it has now/)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Turn off" }));
    await waitFor(() => expect(writes("PUT", "/api/v1/addressing")).toHaveLength(1));
    expect(writes("PUT", "/api/v1/addressing")[0]!.body).toEqual({ enabled: false, pool: "10.192.0.0/12" });
  });

  it("is read-only for viewers, at /address-plan", async () => {
    h.read = (url) => (pathOf(url) === "/api/v1/auth/me" ? ok({ user: { ...admin, id: "u-v", username: "vic", role: "viewer" } }) : null);
    await renderAt("/address-plan");
    expect(await screen.findByRole("heading", { name: "Address plan" })).toBeTruthy();
    expect(await screen.findByText("Home on Field S10 (192.168.10.0/24) is outside the device's block 10.192.8.0/21")).toBeTruthy();
    expect(screen.getByText("You can look at the address plan; admins change it.")).toBeTruthy();
    expect(screen.getByText("Admins turn the address plan on and change its pool.")).toBeTruthy();
    expect(screen.queryByLabelText("Pool")).toBeNull();
    expect(screen.queryByRole("button", { name: /Turn|Change the pool|Renumber/ })).toBeNull();
  });

  it("shows a device's block and its networks' issues on its page", async () => {
    await renderAt("/devices/d1");
    expect(await screen.findByText("Address plan:")).toBeTruthy();
    const line = screen.getByText("Address plan:").parentElement!;
    expect(within(line).getByText("10.192.8.0/21")).toBeTruthy();
    expect(within(line).getByText("1 issue")).toBeTruthy();
    expect(within(line).getByRole("link", { name: "Open the address plan" }).getAttribute("href")).toBe("/address-plan");
  });

  it("gives a new network the next free /24 of the device's block in the configuration editor, and shows addressing as managed", async () => {
    const planned = {
      ...phoneConfig,
      groups: phoneConfig.groups.map((g, i) => ({ ...g, gateway: `10.192.${8 + i}.1`, dhcpStart: `10.192.${8 + i}.100`, dhcpEnd: `10.192.${8 + i}.200` })),
      addressing: { managed: true, block: "10.192.8.0/21", prefix: 24 },
    };
    h.read = (url) => (pathOf(url) === "/api/v1/devices/d1/config" ? ok({ rev: "a1a1a1a1a1a1", config: planned, source: "device", createdAt: new Date().toISOString(), user: null, comment: null }) : null);
    await renderAt("/devices/d1/config");
    fireEvent.click(await screen.findByRole("tab", { name: /^Networks/ }));
    // the USB link's board subnet (192.168.150.0/24) is outside the block: the next free /24 after Home and Guest
    expect(await screen.findByText("A new network takes the next free /24 of the block: 10.192.10.0/24.")).toBeTruthy();
    expect(screen.getByText(/addressing: block 10.192.8.0\/21 from the address plan/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Add network" }));
    const dialog = await screen.findByRole("dialog", { name: "New network" });
    expect((within(dialog).getByLabelText("Gateway (phone) IP") as HTMLInputElement).value).toBe("10.192.10.1");
  });
});
