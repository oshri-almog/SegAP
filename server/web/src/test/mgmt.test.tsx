// @vitest-environment jsdom
/*
 * HaLowRouter 1.9 signed management in the UI: the Management card (paired with its key, the admin's actions; an
 * unpaired unit's Pair waiting for an admin's approval of its phone), the read-only reason the server gives, the
 * banner of a change waiting for its confirm (Confirm, Revert), the settings form with the review (what the save sends,
 * the unit's check, the guard rules to acknowledge, the revert timer), and the factory reset (the unit's name typed).
 */
import type { NodeConfigCheck, NodeSummary } from "@segap/shared";
import { fireEvent, screen, within } from "@testing-library/react";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { mgmtNone, nodeConfig, nodes } from "./fixtures";
import { type Answer, installHarness, ok, pathOf, renderAt } from "./harness";

const h = installHarness();

beforeAll(async () => {
  await import("../App");
}, 120_000);

const at = new Date(Date.now() - 3_600_000).toISOString();
const caps = { api: 1, sign: true, enc: true, confirm: true, check: true, rev: true, mask: true, fwVerify: true, tunnel: false, ota: false };
const KID = "ba7d4e6aec199216";
const base = nodes[0]!;
const signed: NodeSummary = {
  ...base, fw: "1.9.0", manage: { path: "signed", reason: null, message: null }, via: { ...base.via!, adminApproved: true, signs: true, usbPair: true },
  mgmt: { ...mgmtNone, capable: true, caps, paired: true, kid: KID, pairedAt: at, unit: { paired: true, kid: KID, at }, defaultPass: false },
};
const UNPAIRED_MSG = "This unit has signed management (HaLowRouter 1.9) but is not paired with this server yet: an admin pairs it on its page.";
const unpaired: NodeSummary = {
  ...nodes[1]!, fw: "1.9.0", manageable: false, manage: { path: null, reason: "unpaired", message: UNPAIRED_MSG },
  via: { ...nodes[1]!.via!, adminApproved: false, signs: true, usbPair: false },
  mgmt: { ...mgmtNone, capable: true, caps, parentPair: { enabled: true, open: true, remainingS: 1200 } },
};
const detail = (node: NodeSummary): Answer => ok({ node, status: null, statusAt: null, devices: [] });
const writes = (method: string, path: string) => h.requests.filter((r) => r.method === method && pathOf(r.url) === path);
const serve = (node: NodeSummary) => {
  h.read = (url) => (pathOf(url) === `/api/v1/nodes/${node.id}` ? detail(node) : null);
};

describe("signed management in the UI", { timeout: 60_000 }, () => {
  it("the Management card: a paired unit's key, signed calls, and the admin's unpair with the name typed", async () => {
    serve(signed);
    await renderAt("/nodes/n1");
    expect(await screen.findByText(KID)).toBeTruthy();
    expect(screen.getByText("signed")).toBeTruthy();
    expect(screen.getByText("signed with the unit's key")).toBeTruthy();
    expect(screen.getByRole("button", { name: "New admin password" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Unpair" }));
    const dialog = await screen.findByRole("dialog", { name: "Unpair BASE?" });
    const go = within(dialog).getByRole("button", { name: "Unpair" }) as HTMLButtonElement;
    expect(go.disabled).toBe(true);
    fireEvent.change(within(dialog).getByLabelText(/Type the unit's name/), { target: { value: "BASE" } });
    expect(go.disabled).toBe(false);
    fireEvent.click(go);
    await vi.waitFor(() => expect(writes("POST", "/api/v1/nodes/n1/unpair")).toHaveLength(1));
    expect(writes("POST", "/api/v1/nodes/n1/unpair")[0]!.body).toEqual({ confirm: "BASE", forgetOnly: false });
  });

  it("an offline unit that is gone: an admin forgets it with its name typed, and the units list opens", async () => {
    const gone: NodeSummary = { ...base, online: false, manageable: false, fw: "1.6.0", mgmt: mgmtNone };
    serve(gone);
    await renderAt("/nodes/n1/actions");
    fireEvent.click(await screen.findByRole("button", { name: "Forget unit…" }));
    const dialog = await screen.findByRole("dialog", { name: "Forget BASE?" });
    const go = within(dialog).getByRole("button", { name: "Forget unit" }) as HTMLButtonElement;
    expect(go.disabled).toBe(true);
    fireEvent.change(within(dialog).getByLabelText(/Type the unit's name/), { target: { value: "BASE" } });
    fireEvent.click(go);
    await vi.waitFor(() => expect(writes("DELETE", "/api/v1/nodes/n1")).toHaveLength(1));
    await vi.waitFor(() => expect(window.location.pathname).toBe("/nodes"));
  });

  it("an offline unit still paired is unpaired first: Forget says where", async () => {
    serve({ ...signed, online: false });
    await renderAt("/nodes/n1/actions");
    expect(await screen.findByText(/unpair it first \(Overview tab, Management, Unpair/)).toBeTruthy();
    expect((screen.getByRole("button", { name: "Forget unit…" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("an online unit has no Forget", async () => {
    serve(signed);
    await renderAt("/nodes/n1/actions");
    await screen.findByRole("button", { name: "Restart unit" });
    expect(screen.queryByRole("button", { name: "Forget unit…" })).toBeNull();
  });

  it("an unpaired 1.9 unit: read-only until it is paired, and Pair waits for an admin to approve its phone", async () => {
    serve(unpaired);
    await renderAt("/nodes/n2");
    expect(await screen.findByText("Read-only until it is paired")).toBeTruthy();
    expect(screen.getByText(/open for/)).toBeTruthy();
    const pair = screen.getByRole("button", { name: "Pair with this server" }) as HTMLButtonElement;
    expect(pair.disabled).toBe(true);
    expect(screen.getByText(/it goes only through a phone an admin approved for the unit/)).toBeTruthy();
  });

  it("a phone approved only because it reached the unit first: the admin approves it for pairing from the Management card", async () => {
    serve(unpaired);
    await renderAt("/nodes/n2");
    const phone = unpaired.via!.deviceName;
    fireEvent.click(await screen.findByRole("button", { name: `Approve ${phone} for pairing` }));
    const dialog = await screen.findByRole("dialog", { name: `Approve ${phone} for pairing ${unpaired.name}?` });
    fireEvent.click(within(dialog).getByRole("button", { name: "Approve phone" }));
    await vi.waitFor(() => expect(writes("PATCH", "/api/v1/nodes/n2")).toHaveLength(1));
    expect(writes("PATCH", "/api/v1/nodes/n2")[0]!.body).toEqual({ approveVia: true, viaDeviceId: unpaired.via!.deviceId });
  });

  it("a phone an admin approved: no approve-for-pairing button", async () => {
    serve({ ...unpaired, via: { ...unpaired.via!, adminApproved: true } });
    await renderAt("/nodes/n2");
    await screen.findByRole("button", { name: "Pair with this server" });
    expect(screen.queryByRole("button", { name: /for pairing$/ })).toBeNull();
  });

  it("an unpaired unit whose phone an admin approved: Pair goes to the server", async () => {
    h.write = (_method, url) => (pathOf(url) === "/api/v1/nodes/n2/pair" ? ok({ node: unpaired, kid: KID, method: "basic", login: "kept", message: `paired: key ${KID}` }) : ok({}));
    serve({ ...unpaired, via: { ...unpaired.via!, adminApproved: true } });
    await renderAt("/nodes/n2");
    const pair = (await screen.findByRole("button", { name: "Pair with this server" })) as HTMLButtonElement;
    expect(pair.disabled).toBe(false);
    fireEvent.click(pair);
    await vi.waitFor(() => expect(writes("POST", "/api/v1/nodes/n2/pair")).toHaveLength(1));
    expect(writes("POST", "/api/v1/nodes/n2/pair")[0]!.body).toEqual({ setLogin: true });
    expect(await screen.findByText(`paired: key ${KID}`)).toBeTruthy();
  });

  it("a change waiting for its confirm: the banner, Confirm, and Revert after a confirmation", async () => {
    const pending: NodeSummary = {
      ...signed,
      mgmt: { ...signed.mgmt, pending: { id: "4", kind: "config", state: "verifying", autoConfirm: false, confirmS: 180, deadline: new Date(Date.now() + 120_000).toISOString(),
        remainingS: 118, reboot: false, paths: ["halow.channel"], fwVersion: null, fwBefore: null, verified: true, reboots: 0, message: null, createdAt: at, finishedAt: null,
        user: null } },
    };
    serve(pending);
    await renderAt("/nodes/n1/config");
    expect(await screen.findByText(/A change is waiting for its confirm/)).toBeTruthy();
    expect(screen.getByText(/The server read the change back on the unit/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
    await vi.waitFor(() => expect(writes("POST", "/api/v1/nodes/n1/config/confirm")).toHaveLength(1));
    fireEvent.click(screen.getByRole("button", { name: "Revert now" }));
    const dialog = await screen.findByRole("dialog", { name: "Revert the change now?" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Revert" }));
    await vi.waitFor(() => expect(writes("POST", "/api/v1/nodes/n1/config/revert")).toHaveLength(1));
    expect(writes("POST", "/api/v1/nodes/n1/config/revert")[0]!.body).toEqual({ confirm: true });
  });

  it("the settings form: edit a field, review what the save sends and the unit's check, acknowledge, save with the revert timer", async () => {
    const check: NodeConfigCheck = {
      ok: true, errors: [], warnings: [], unitSkipped: null, changed: ["halow.ssid"], removed: [], sends: "partial", sent: ["halow.ssid"],
      guard: [{ rule: "halow-radio", paths: ["halow.ssid"], reason: "changes the HaLow radio (mode, network, region, channel, width or power): the unit can lose its link" }],
      confirmS: 180, local: [],
    };
    h.write = (method, url) => {
      if (pathOf(url) === "/api/v1/nodes/n1/config/check") return ok(check);
      if (method === "PUT") return ok({ rev: "c0ffee009999", message: "saved; applied", paths: ["halow.ssid"], pending: null, restartPending: false });
      return ok({});
    };
    serve(signed);
    await renderAt("/nodes/n1/config");
    const ssid = (await screen.findByLabelText("HaLow SSID")) as HTMLInputElement;
    expect(ssid.value).toBe("WH-HaLow");
    fireEvent.change(ssid, { target: { value: "WH-NEW" } });
    expect(await screen.findByText("Unsaved changes")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Review and save" }));
    const dialog = await screen.findByRole("dialog", { name: "Save the unit's configuration" });
    expect(await within(dialog).findByText("The unit's own check accepts it.")).toBeTruthy();
    expect(within(dialog).getByText(/sends only what changed \(1 key\)/)).toBeTruthy();
    expect((within(dialog).getByLabelText(/Revert timer/) as HTMLInputElement).value).toBe("180");
    const save = within(dialog).getByRole("button", { name: "Save to unit" }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fireEvent.click(within(dialog).getByRole("checkbox", { name: /changes the HaLow radio/ }));
    expect(save.disabled).toBe(false);
    fireEvent.click(save);
    await vi.waitFor(() => expect(writes("PUT", "/api/v1/nodes/n1/config")).toHaveLength(1));
    const body = writes("PUT", "/api/v1/nodes/n1/config")[0]!.body as { config: { halow: { ssid: string } }; acknowledge: string[]; confirmS: number; autoConfirm: boolean };
    expect(body.config.halow.ssid).toBe("WH-NEW");
    expect(body.acknowledge).toEqual(["halow-radio"]);
    expect([body.confirmS, body.autoConfirm]).toEqual([180, true]);
  });

  it("a 1.10 unit with remote admin on: the networks it is limited to, as tags, saved as a list", async () => {
    const cfg = { ...nodeConfig, config: { sys: { hostname: "rc32-dd60", remote_admin: true, remote_admin_from: ["10.0.0.0/8"] }, halow: { mode: "ap", ssid: "WH-HaLow", channel: 44 } } };
    h.read = (url) => {
      const p = pathOf(url);
      if (p === "/api/v1/nodes/n1") return detail({ ...signed, fw: "1.10.0" });
      if (p === "/api/v1/nodes/n1/config") return ok(cfg);
      return null;
    };
    h.write = (method, url) => {
      if (pathOf(url) === "/api/v1/nodes/n1/config/check") {
        return ok({ ok: true, errors: [], warnings: [], unitSkipped: null, changed: ["sys.remote_admin_from"], removed: [], sends: "partial",
          sent: ["sys.remote_admin_from"], guard: [], confirmS: null, local: [] } satisfies NodeConfigCheck);
      }
      if (method === "PUT") return ok({ rev: "c0ffee009999", message: "saved; applied", paths: ["sys.remote_admin_from"], pending: null, restartPending: false });
      return ok({});
    };
    await renderAt("/nodes/n1/config");
    const input = (await screen.findByLabelText("Remote admin only from")) as HTMLInputElement;
    expect(screen.getByText("10.0.0.0/8")).toBeTruthy();
    // pasted: split into tags at commas and spaces
    fireEvent.paste(input, { clipboardData: { getData: () => "192.168.1.0/24" } });
    expect(await screen.findByText("192.168.1.0/24")).toBeTruthy();
    fireEvent.click(await screen.findByRole("button", { name: "Review and save" }));
    const dialog = await screen.findByRole("dialog", { name: "Save the unit's configuration" });
    fireEvent.click(await within(dialog).findByRole("button", { name: "Save to unit" }));
    await vi.waitFor(() => expect(writes("PUT", "/api/v1/nodes/n1/config")).toHaveLength(1));
    const body = writes("PUT", "/api/v1/nodes/n1/config")[0]!.body as { config: { sys: { remote_admin_from: string[] } } };
    expect(body.config.sys.remote_admin_from).toEqual(["10.0.0.0/8", "192.168.1.0/24"]);
  });

  it("factory reset: the unit's name typed, sent as the server takes it", async () => {
    serve(signed);
    await renderAt("/nodes/n1/actions");
    fireEvent.click(await screen.findByRole("button", { name: "Factory reset…" }));
    const dialog = await screen.findByRole("dialog", { name: "Factory reset BASE?" });
    const go = within(dialog).getByRole("button", { name: "Reset to factory settings" }) as HTMLButtonElement;
    expect(go.disabled).toBe(true);
    fireEvent.change(within(dialog).getByLabelText(/Type the unit's name/), { target: { value: "BASE" } });
    fireEvent.click(go);
    await vi.waitFor(() => expect(writes("POST", "/api/v1/nodes/n1/action")).toHaveLength(1));
    expect(writes("POST", "/api/v1/nodes/n1/action")[0]!.body).toEqual({ action: "factory-reset", confirm: "BASE" });
  });
});
