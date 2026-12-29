// @vitest-environment jsdom
/*
 * SegAP's accounts on Linux boards in the UI: the card on a board's page (none on other devices; read only for
 * operators), setting one password, several boards from the device list with the passwords shown once, and the
 * choices of a new enrollment code. Made-up passwords only.
 */
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { beforeAll, describe, expect, it } from "vitest";
import type { LinuxBoardView, LinuxUserView } from "@segap/shared";
import { apiError, installHarness, ok, pathOf, renderAt } from "./harness";

const h = installHarness();
beforeAll(async () => {
  await Promise.all([import("../App"), import("../pages/admin/EnrollmentPage")]);
}, 120_000);

const user = (over: Partial<LinuxUserView> = {}): LinuxUserView => ({ state: "set", by: "server", at: "2027-01-03T14:02:00.000Z", byThisServer: true, byUser: null, refused: null, request: null, ...over });
const board = (over: Partial<LinuxBoardView> = {}): LinuxBoardView => ({ deviceId: "r1", deviceName: "Pi A", siteId: null, online: true, support: "yes", reportedAt: null,
  users: { segapduser: user(), segapmanaguser: user({ by: "board", byThisServer: false }) }, ...over });
const writes = (method: string, path: string) => h.requests.filter((r) => r.method === method && pathOf(r.url) === path);
const serve = (...boards: LinuxBoardView[]) => {
  h.read = (url) => {
    const p = pathOf(url);
    if (p === "/api/v1/linux-passwords") return ok({ boards });
    if (p.endsWith("/linux-passwords")) return ok({ board: boards.find((b) => p.includes(`/${b.deviceId}/`)) ?? null });
    return null;
  };
};

describe("SegAP passwords on Linux boards", { timeout: 60_000 }, () => {
  it("shows no card on an OpenWrt router and no action without a Linux board", async () => {
    await renderAt("/devices/r1");
    await screen.findByText("Tailscale per network (1)");
    await waitFor(() => expect(h.requests.some((r) => r.url.includes("/r1/linux-passwords"))).toBe(true));
    expect(screen.queryByText("SegAP passwords on this board")).toBeNull();
  });

  it("shows who set each password, sets one and shows it once", async () => {
    serve(board());
    h.write = () => ok({ results: [{ deviceId: "r1", deviceName: "Pi A", users: { segapduser: { ok: true, password: "fake-pass-word-0001" } } }] });
    await renderAt("/devices/r1");
    const card = await screen.findByTestId("linux-segapduser");
    expect(within(card).getByText(/^Set by this server on /)).toBeTruthy();
    expect(within(screen.getByTestId("linux-segapmanaguser")).getByText(/^Changed on the board on /)).toBeTruthy();
    fireEvent.click(within(card).getByRole("button", { name: "Set password" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Set password" }));
    expect(await screen.findByText("fake-pass-word-0001")).toBeTruthy();
    expect(writes("POST", "/api/v1/linux-passwords")[0]!.body).toEqual({ deviceIds: ["r1"], users: { segapduser: { mode: "generate" } } });
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    await waitFor(() => expect(screen.queryByText("fake-pass-word-0001")).toBeNull());
    expect(h.errors).toEqual([]);
  });

  it.each([
    ["the board's accounts", (p: string) => p.endsWith("/linux-passwords")],
    ["the device", (p: string) => p === "/api/v1/devices/r1"],
    ["everything (the server restarts)", () => true],
  ])("keeps the new password on the screen while reading %s fails", async (_what, fails) => {
    serve(board());
    h.write = () => ok({ results: [{ deviceId: "r1", deviceName: "Pi A", users: { segapduser: { ok: true, password: "fake-pass-word-0003" } } }] });
    await renderAt("/devices/r1");
    fireEvent.click(within(await screen.findByTestId("linux-segapduser")).getByRole("button", { name: "Set password" }));
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Set password" }));
    await screen.findByText("fake-pass-word-0003");
    const read = h.read;
    h.read = (url) => (fails(pathOf(url)) ? apiError(400, "failed", "made-up failure") : read(url));
    const { queryClient } = await import("../App");
    await queryClient.invalidateQueries();
    const failed = queryClient.getQueryCache().getAll().filter((q) => q.state.status === "error").map((q) => JSON.stringify(q.queryKey));
    expect(failed.length).toBeGreaterThan(0);
    // time for the page to show what failed
    await new Promise((r) => setTimeout(r, 300));
    expect(screen.queryByText("fake-pass-word-0003")).toBeTruthy();
    h.read = read;
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    await waitFor(() => expect(screen.queryByText("fake-pass-word-0003")).toBeNull());
  });

  it("offers Set again and Dismiss for one that was not sent, Cancel for one that waits", async () => {
    const r = { kind: "generated", by: "root", at: "2027-01-03T14:02:00.000Z", expiresAt: "2027-01-10T14:02:00.000Z" } as const;
    serve(board({ online: false, users: { segapduser: user({ by: "board", request: { ...r, state: "failed", error: "changed" } }), segapmanaguser: user({ request: { ...r, state: "waiting", error: null } }) } }));
    await renderAt("/devices/r1");
    const a = await screen.findByTestId("linux-segapduser");
    expect(within(a).getByText("Not sent: it was changed on the board meanwhile.")).toBeTruthy();
    expect(within(a).getByRole("button", { name: "Set again" })).toBeTruthy();
    expect(within(a).getByRole("button", { name: "Dismiss" })).toBeTruthy();
    const b = screen.getByTestId("linux-segapmanaguser");
    expect(within(b).getByText(/^Waiting for the board\. Goes out when it connects, until /)).toBeTruthy();
    fireEvent.click(within(b).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(writes("DELETE", "/api/v1/devices/r1/linux-passwords/segapmanaguser")).toHaveLength(1));
  });

  it("is read only for an operator", async () => {
    serve(board());
    const read = h.read;
    h.read = (url) => (pathOf(url) === "/api/v1/auth/me"
      ? ok({ user: { id: "u2", username: "op", displayName: "Op", role: "operator", disabled: false, createdAt: "2026-01-01T00:00:00.000Z", lastLoginAt: null } }) : read(url));
    await renderAt("/devices/r1");
    const card = await screen.findByTestId("linux-segapduser");
    expect(within(card).queryByRole("button")).toBeNull();
  });

  it("sets passwords on several boards from the device list, with a warning for the same typed one", async () => {
    const off = user({ refused: "off" });
    serve(board(), board({ deviceId: "r2", deviceName: "Pi B", online: false }), board({ deviceId: "r3", deviceName: "Pi C", users: { segapduser: off, segapmanaguser: off } }));
    h.write = (_m, _u, body) => ok({ results: (body as { deviceIds: string[] }).deviceIds.map((id, i) => ({ deviceId: id, deviceName: `Pi ${"AB"[i]}`,
      users: { segapduser: i ? { ok: false, code: "busy", message: "Try again in a moment." } : { ok: true, password: null } } })) });
    await renderAt("/devices");
    fireEvent.click(await screen.findByRole("button", { name: "Set SegAP passwords…" }));
    const dialog = await screen.findByRole("dialog");
    expect((within(dialog).getByLabelText("Pi C") as HTMLInputElement).disabled).toBe(true);
    expect(within(dialog).getByText("Switched off on the board.")).toBeTruthy();
    const submit = within(dialog).getByRole("button", { name: "Set passwords" }) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    fireEvent.click(within(dialog).getByRole("button", { name: "Select all" }));
    expect(submit.disabled).toBe(false);
    fireEvent.click(within(within(dialog).getByRole("radiogroup", { name: "segapduser" })).getByLabelText("Type"));
    expect(within(dialog).getByText(/All these boards get the same password/)).toBeTruthy();
    const input = within(dialog).getByLabelText("New password for segapduser");
    fireEvent.change(input, { target: { value: "contraseña larga" } });
    expect(within(dialog).getByText("Use English letters, digits and signs.")).toBeTruthy();
    expect(submit.disabled).toBe(true);
    fireEvent.change(input, { target: { value: "made-up password" } });
    fireEvent.click(submit);
    expect(await screen.findByText("Not set: Try again in a moment.")).toBeTruthy();
    expect(writes("POST", "/api/v1/linux-passwords")[0]!.body).toEqual({ deviceIds: ["r1", "r2"], users: { segapduser: { mode: "typed", password: "made-up password" } } });
  });

  it("offers them with a code for a router or Linux board: 14 characters at least, shown beside the code, not in the command", async () => {
    h.write = () => ok({ enrollment: { id: "e9", kind: "router", name: null, siteId: null, createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 3_600_000).toISOString(), usedAt: null, deviceId: null, createdBy: "root" },
      code: "K7Q2-M9XD-4H", link: "segap://mgmt/enroll?u=x&c=K7Q2-M9XD-4H", serverUrl: "https://segap-mgmt.example.ts.net", publicEnrollUrl: null, linuxPasswords: { segapduser: "fake-pass-word-0002" } });
    await renderAt("/admin/enrollment");
    fireEvent.click((await screen.findAllByRole("button", { name: "New code" }))[0]!);
    const form = await screen.findByRole("dialog");
    expect(within(form).queryByTestId("enroll-linux")).toBeNull();
    fireEvent.click(within(form).getByLabelText("Router or Linux board"));
    const part = await within(form).findByTestId("enroll-linux");
    fireEvent.click(within(within(part).getByRole("radiogroup", { name: "segapduser" })).getByLabelText("Generate"));
    fireEvent.click(within(within(part).getByRole("radiogroup", { name: "segapmanaguser" })).getByLabelText("Type"));
    expect(within(part).getByText(/Whoever uses this code first gets a scrambled copy/)).toBeTruthy();
    const create = within(form).getByRole("button", { name: "Create code" }) as HTMLButtonElement;
    fireEvent.change(within(part).getByLabelText("New password for segapmanaguser"), { target: { value: "thirteen-char" } });
    expect(create.disabled).toBe(true);
    fireEvent.change(within(part).getByLabelText("New password for segapmanaguser"), { target: { value: "fourteen-chars" } });
    fireEvent.click(create);
    const shown = await screen.findByTestId("enroll-linux-passwords");
    expect(within(shown).getByText("fake-pass-word-0002")).toBeTruthy();
    expect(screen.getByTestId("router-enroll-command").textContent).not.toContain("fake-pass-word");
    expect(writes("POST", "/api/v1/enrollments")[0]!.body).toEqual({ kind: "router", hours: 1,
      linuxUsers: { segapduser: { mode: "generate" }, segapmanaguser: { mode: "typed", password: "fourteen-chars" } } });
    expect(screen.getByText(/^The code and the passwords are shown only now/)).toBeTruthy();
  });

  it("promises no password beside the code when all were typed", async () => {
    h.write = () => ok({ enrollment: { id: "e9", kind: "router", name: null, siteId: null, createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 3_600_000).toISOString(), usedAt: null, deviceId: null, createdBy: "root" },
      code: "K7Q2-M9XD-4H", link: "segap://mgmt/enroll?u=x&c=K7Q2-M9XD-4H", serverUrl: "https://segap-mgmt.example.ts.net", publicEnrollUrl: null, linuxPasswords: {} });
    await renderAt("/admin/enrollment");
    fireEvent.click((await screen.findAllByRole("button", { name: "New code" }))[0]!);
    const form = await screen.findByRole("dialog");
    fireEvent.click(within(form).getByLabelText("Router or Linux board"));
    const part = await within(form).findByTestId("enroll-linux");
    fireEvent.click(within(within(part).getByRole("radiogroup", { name: "segapduser" })).getByLabelText("Type"));
    fireEvent.change(within(part).getByLabelText("New password for segapduser"), { target: { value: "fourteen-chars" } });
    fireEvent.click(within(form).getByRole("button", { name: "Create code" }));
    expect((await screen.findByTestId("enroll-linux-passwords")).textContent).toMatch(/The board gets what you typed when it first connects/);
    expect(screen.getByText(/^The code is shown only now/)).toBeTruthy();
    expect(screen.queryByText(/passwords are shown only now/)).toBeNull();
  });
});
