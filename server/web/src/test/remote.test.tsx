// @vitest-environment jsdom
/*
 * SegAP boards from a distance and the logins of HaLow boards in the UI: the admin cards on the Diagnostics tab (only
 * what the device announces), login requests with one click on the device's page and the dashboard, the switch that marks
 * a device, and what a removed device still knows.
 */
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { beforeAll, describe, expect, it } from "vitest";
import type { DeviceSummary, LoginRequest } from "@segap/shared";
import { admin, device, routerDevice } from "./fixtures";
import { apiError, installHarness, ok, pathOf, renderAt } from "./harness";

const h = installHarness();
beforeAll(async () => {
  await Promise.all([import("../App"), import("../pages/devices/DeviceSetCard")]);
}, 120_000);

const board: DeviceSummary = { ...routerDevice, name: "P4", arch: "esp32p4", appVersion: "0.2.1-1", remote: ["console", "crash", "install", "trial"] };
const request: LoginRequest = { id: "q1", deviceId: "r1", nodeId: "n1", serial: "0E5EA1000002", unit: "RC32 B", paired: true, at: new Date().toISOString() };
const writes = (method: string, path: string) => h.requests.filter((r) => r.method === method && pathOf(r.url) === path);
const reads = (d: DeviceSummary, role = "admin", more: (path: string) => ReturnType<typeof ok> | null = () => null) => (url: string) => {
  const p = pathOf(url);
  if (p === "/api/v1/auth/me") return ok({ user: { ...admin, role } });
  if (p === "/api/v1/devices/r1") return ok({ device: d, telemetry: null, telemetryAt: null });
  if (p === "/api/v1/devices") return ok({ devices: [d, device] });
  return more(p);
};

describe("remote access to a board", { timeout: 60_000 }, () => {
  it("runs a console command and shows what it answered", async () => {
    h.read = reads(board, "admin", (p) => (p.endsWith("/crash") ? ok({ size: 0, version: null, elfSha: null, task: null, pc: null, reason: null }) : null));
    h.write = () => ok({ output: "uptime 93 s\n", truncated: false });
    await renderAt("/devices/r1/diagnostics");
    fireEvent.change(await screen.findByLabelText("Command"), { target: { value: "status" } });
    fireEvent.click(screen.getByRole("button", { name: "Run" }));
    expect(await screen.findByText(/uptime 93 s/)).toBeTruthy();
    expect(writes("POST", "/api/v1/devices/r1/console")[0]!.body).toEqual({ line: "status" });
    fireEvent.click(screen.getByLabelText(/restart or disturb/));
    fireEvent.change(screen.getByLabelText("Command"), { target: { value: "restart" } });
    h.write = () => apiError(502, "device_error", "Only at the board itself", { agentCode: "forbidden" });
    fireEvent.click(screen.getByRole("button", { name: "Run" }));
    expect(await screen.findByText(/Only at the board itself/)).toBeTruthy();
    expect(writes("POST", "/api/v1/devices/r1/console")[1]!.body).toEqual({ line: "restart", dangerous: true });
    expect(screen.getByText("No crash dump is stored on this board.")).toBeTruthy();
  });

  it("shows a crash with its download, and the image's version before it is sent", async () => {
    h.read = reads(board, "admin", (p) => (p.endsWith("/crash") ? ok({ size: 90_000, version: "0.2.1-1", elfSha: "ab".repeat(32), task: "sg_usb", pc: "0x4ff01234", reason: "Load access fault" }) : null));
    const { container } = await renderAt("/devices/r1/diagnostics");
    expect(await screen.findByText("Load access fault")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Download" }).getAttribute("href")).toBe("/api/v1/devices/r1/crash?data=1");
    const img = new Uint8Array(70_000);
    img.set([0xe9], 0);
    img.set([0x12], 12);
    img.set([0x32, 0x54, 0xcd, 0xab], 32);
    img.set(new TextEncoder().encode("0.2.1-2"), 48);
    const pick = (data: Uint8Array) => {
      const f = new File([data as BlobPart], "segap.bin");
      f.arrayBuffer = async () => data.slice().buffer as ArrayBuffer;
      fireEvent.change(container.ownerDocument.querySelector("input[type=file]")!, { target: { files: [f] } });
    };
    pick(img);
    expect(await screen.findByText("SegAP 0.2.1-2")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Install" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(/goes back to 0\.2\.1-1 by itself/)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    fireEvent.click(screen.getByRole("button", { name: "Keep this firmware" }));
    await waitFor(() => expect(writes("POST", "/api/v1/devices/r1/software/confirm")).toHaveLength(1));
    pick(new Uint8Array(10));
    expect(await screen.findByText(/not a firmware image/)).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect((screen.getByRole("button", { name: "Install" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("shows nothing of it to operators, or for a device without it", async () => {
    h.read = reads(board, "operator");
    const v = await renderAt("/devices/r1/diagnostics");
    await screen.findByText(/^Ping from/);
    expect(screen.queryByLabelText("Command")).toBeNull();
    v.unmount();
    (await import("../App")).queryClient.clear();
    h.read = reads({ ...board, remote: ["crash", "trial"] });
    await renderAt("/devices/r1/diagnostics");
    expect(await screen.findByText(/switch on "Remote access for tests"/)).toBeTruthy();
    expect(screen.queryByLabelText("Command")).toBeNull();
  });
});

describe("logins of HaLow boards", { timeout: 60_000 }, () => {
  it("asks on the device's page and on the dashboard, one click answers", async () => {
    h.read = reads({ ...board, loginRequests: [request] });
    const v = await renderAt("/devices/r1");
    expect(await screen.findByText("Login asked for")).toBeTruthy();
    expect(screen.getByText("RC32 B")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Give it" }));
    await waitFor(() => expect(writes("POST", "/api/v1/login-requests/q1").map((w) => w.body)).toEqual([{ answer: "give" }]));
    fireEvent.click(screen.getByRole("switch", { name: /Gets the logins of HaLow boards/ }));
    await waitFor(() => expect(writes("PUT", "/api/v1/devices/r1/board-logins").map((w) => w.body)).toEqual([{ on: true }]));
    v.unmount();
    await renderAt("/");
    fireEvent.click(await screen.findByRole("button", { name: "Always for this device" }));
    await waitFor(() => expect(writes("POST", "/api/v1/login-requests/q1").at(-1)!.body).toEqual({ answer: "always" }));
  });

  it("removing a device lists what it still knows and offers new passwords", async () => {
    h.read = reads(board);
    h.write = (method) => (method === "DELETE"
      ? ok({ logins: [{ nodeId: "n1", name: "RC32 B", paired: true, givenAt: null }, { nodeId: "n2", name: "Old unit", paired: false, givenAt: null }], networks: ["Home", "Office"] })
      : ok({ job: { id: "7" } }));
    await renderAt("/devices/r1");
    fireEvent.click(await screen.findByRole("button", { name: "Remove" }));
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Remove router" }));
    expect(await screen.findByText(/It knows the logins of these units: RC32 B\./)).toBeTruthy();
    expect(screen.getByText(/Old unit/)).toBeTruthy();
    expect(screen.getByText(/Home, Office/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "New passwords" }));
    await waitFor(() => expect(writes("POST", "/api/v1/jobs/rotate").map((w) => w.body)).toEqual([{ nodeIds: ["n1"], secrets: ["sys.admin_pass"] }]));
  });
});
