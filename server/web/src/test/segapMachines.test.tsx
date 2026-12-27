// @vitest-environment jsdom
/*
 * Admin → Tailscale → SegAP machines (NODE-NAMING.md): the machines with the name they should have, their device and
 * network, whose they are and what the next tidy does with them in words; the auto-approver line; the missing
 * credential abilities; Tidy now with a confirm that says what happens and then what happened; removing old machines
 * of a person's account picked by hand; admins only (viewers and operators see nothing); and a router's page naming
 * its network nodes as SegAP names them.
 */
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { beforeAll, describe, expect, it } from "vitest";
import type { TidyResult } from "@segap/shared";
import { admin, segapMachines } from "./fixtures";
import { installHarness, ok, pathOf, renderAt } from "./harness";

const h = installHarness();
const MACHINES = "/api/v1/tailscale/segap-machines";
const TIDY = "/api/v1/tailscale/segap-machines/tidy";

beforeAll(async () => {
  await Promise.all([import("../App"), import("../pages/admin/TailscalePage")]);
}, 120_000);

const writes = (path: string) => h.requests.filter((r) => r.method === "POST" && pathOf(r.url) === path);
const card = async () => (await screen.findByText("SegAP machines", { selector: "p" })).closest(".mantine-Paper-root") as HTMLElement;
const row = (c: HTMLElement, name: string) => within(c).getByText(name).closest("tr")!;
const tidied: TidyResult = {
  renamed: [{ name: "depot-router", to: "segap-depot-router-7c33" }],
  migrated: [],
  approved: [{ name: "segap-guest", routes: ["10.192.1.0/24"] }],
  removed: ["segap-depot-router-7c33-staff"],
  autoApprover: "skipped",
  errors: ["renaming segap-guest to segap-depot-router-7c33-guest: another machine has that name"],
};

describe("SegAP machines", { timeout: 60_000 }, () => {
  it("lists SegAP's machines with their names, devices, owners and status in words", async () => {
    await renderAt("/admin/tailscale");
    const c = await card();
    expect(await within(c).findByText("depot-router")).toBeTruthy();
    expect(within(row(c, "depot-router")).getByText("→ segap-depot-router-7c33")).toBeTruthy();
    expect(within(row(c, "depot-router")).getByText("will be renamed to segap-depot-router-7c33")).toBeTruthy();
    expect(within(row(c, "depot-router")).getByRole("link", { name: "Depot router" }).getAttribute("href")).toBe("/devices/r1");
    expect(within(row(c, "depot-router")).getByText("its own node")).toBeTruthy();
    expect(within(row(c, "depot-router")).getByText("tag:segap-node")).toBeTruthy();
    expect(within(row(c, "segap-guest")).getByText("network Guest")).toBeTruthy();
    expect(within(row(c, "segap-guest")).getByText("routes waiting for approval: 10.192.1.0/24")).toBeTruthy();
    expect(within(row(c, "segap-depot-router-7c33-staff")).getByText("removed at the next round")).toBeTruthy();
    expect(within(row(c, "segap-depot-router-7c33-staff")).getByText("no device")).toBeTruthy();
    expect(within(row(c, "segap-depot-router-7c33-staff")).getByText(/^seen 3 days ago$/)).toBeTruthy();
    expect(within(row(c, "segap-depot-router-7c33-iot")).getByText("no device uses it: removed after a day offline")).toBeTruthy();
    expect(within(row(c, "segap-home")).getByText("an old machine of your account")).toBeTruthy();
    expect(within(row(c, "segap-home")).getByText("your account")).toBeTruthy();
    expect(within(row(c, "field-s10")).getByText("its own Tailscale: SegAP leaves its name")).toBeTruthy();
    // the auto-approver and the credential's missing ability
    expect(within(c).getByText(/no auto-approver for 10\.192\.0\.0\/12, and the API access can't write the policy file/)).toBeTruthy();
    expect(within(c).getByText(/give its OAuth client the\s+Policy File: Write scope/)).toBeTruthy();
    expect(within(c).queryByText(/Devices → Core: Write scope/)).toBeNull();
    expect(h.errors).toEqual([]);
  });

  it("tidies after a confirm that lists what happens, and shows what happened", async () => {
    h.write = (_m, url) => (pathOf(url) === TIDY ? ok({ result: tidied, view: { ...segapMachines, rows: segapMachines.rows.slice(1) } }) : ok({}));
    await renderAt("/admin/tailscale");
    const c = await card();
    fireEvent.click(await within(c).findByRole("button", { name: "Tidy now…" }));
    const dialog = await screen.findByRole("dialog", { name: "Tidy SegAP's machines now?" });
    expect(within(dialog).getByText("Rename depot-router to segap-depot-router-7c33")).toBeTruthy();
    expect(within(dialog).getByText("Rename segap-guest to segap-depot-router-7c33-guest")).toBeTruthy();
    expect(within(dialog).getByText("Remove segap-depot-router-7c33-staff (no SegAP device uses it, offline for over a day)")).toBeTruthy();
    expect(within(dialog).getByText("Approve 10.192.1.0/24 on segap-guest")).toBeTruthy();
    expect(within(dialog).getByText(/Machines of your account are never removed unless you pick them below/)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Tidy now" }));
    await waitFor(() => expect(writes(TIDY)).toHaveLength(1));
    expect(writes(TIDY)[0]!.body).toEqual({ removeLegacy: [] });
    expect(await within(c).findByText("Renamed: depot-router → segap-depot-router-7c33")).toBeTruthy();
    expect(within(c).getByText("Routes approved: segap-guest (10.192.1.0/24)")).toBeTruthy();
    expect(within(c).getByText("Removed from the tailnet: segap-depot-router-7c33-staff")).toBeTruthy();
    expect(within(c).getByText("The auto-approver wasn't touched.")).toBeTruthy();
    expect(within(c).getByText("Not everything went through")).toBeTruthy();
    expect(within(c).getByText(/another machine has that name/)).toBeTruthy();
    // the view the tidy answered with
    await waitFor(() => expect(within(c).queryByText("depot-router")).toBeNull());
  });

  it("removes the old machines of your account an admin picks, after a confirm", async () => {
    h.write = (_m, url) =>
      pathOf(url) === TIDY ? ok({ result: { ...tidied, renamed: [], approved: [], removed: ["segap-home"], errors: [] }, view: segapMachines }) : ok({});
    await renderAt("/admin/tailscale");
    const c = await card();
    const remove = (await within(c).findByRole("button", { name: /Remove the selected/ })) as HTMLButtonElement;
    expect(remove.disabled).toBe(true);
    // only the legacy rows can be picked
    expect(within(c).getAllByRole("checkbox")).toHaveLength(2);
    fireEvent.click(within(c).getByRole("checkbox", { name: "Select segap-home" }));
    expect(within(c).getByRole("button", { name: "Remove the selected (1)" })).toBeTruthy();
    fireEvent.click(within(c).getByRole("button", { name: "Remove the selected (1)" }));
    const dialog = await screen.findByRole("dialog", { name: "Remove 1 machine of your account?" });
    expect(within(dialog).getByText("This removes these machines of your account from the tailnet:")).toBeTruthy();
    expect(within(dialog).getByText("segap-home")).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(writes(TIDY)).toHaveLength(1));
    expect(writes(TIDY)[0]!.body).toEqual({ removeLegacy: ["nLeg1"] });
    expect(await within(c).findByText("Removed from the tailnet: segap-home")).toBeTruthy();
  });

  it("says what's missing when the API access can't change machines or there is none", async () => {
    h.read = (url) => (pathOf(url) === MACHINES ? ok({ ...segapMachines, canAct: false, canWritePolicy: true, autoApprover: "10.192.0.0/12" }) : null);
    await renderAt("/admin/tailscale");
    const c = await card();
    expect(await within(c).findByText(/give its OAuth client the Devices → Core: Write scope/)).toBeTruthy();
    expect(within(c).getByText(/New SegAP subnets are approved automatically: the tailnet policy file's auto-approver covers 10\.192\.0\.0\/12/)).toBeTruthy();
    expect((within(c).getByRole("button", { name: /Remove the selected/ }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("isn't available without Tailscale API access", async () => {
    h.read = (url) => (pathOf(url) === MACHINES ? ok({ ...segapMachines, available: false, rows: [], error: "the server has no Tailscale API access" }) : null);
    await renderAt("/admin/tailscale");
    const c = await card();
    expect(await within(c).findByText("Not available")).toBeTruthy();
    expect(within(c).getByText(/the server has no Tailscale API access\. The server lists SegAP's machines through the Tailscale API/)).toBeTruthy();
  });

  it.each(["operator", "viewer"] as const)("is for admins only: a %s sees nothing, and the router's page doesn't ask", async (role) => {
    h.read = (url) => (pathOf(url) === "/api/v1/auth/me" ? ok({ user: { ...admin, id: `u-${role}`, username: role, role } }) : null);
    await renderAt("/admin/tailscale");
    expect(await screen.findByText("Admins only")).toBeTruthy();
    expect(screen.queryByText("SegAP machines")).toBeNull();
    cleanup();
    await renderAt("/devices/r1");
    expect(await screen.findByText("Tailscale per network (1)")).toBeTruthy();
    expect(screen.queryByText("SegAP's name")).toBeNull();
    expect(h.requests.some((r) => pathOf(r.url) === MACHINES)).toBe(false);
  });

  it("names a router's network node as SegAP names it, on the router's page", async () => {
    await renderAt("/devices/r1");
    expect(await screen.findByText("SegAP's name")).toBeTruthy();
    expect(screen.getByText("segap-depot-router-7c33-guest")).toBeTruthy();
    expect(screen.getByText("renamed at the next tidy")).toBeTruthy();
  });
});
