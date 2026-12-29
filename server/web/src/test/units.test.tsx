// @vitest-environment jsdom
/*
 * UI flows that follow the server's unit-trust model and error codes: errors shown as the server words them
 * (#28), unit rollback through POST /config/rollback (#32) with a comment the server takes, revision lists keyed
 * by row id (#35), a config read that fell back to the stored copy (#26), approving the unit's phone the admin was
 * shown (`viaDeviceId`; shown only while no approved phone that reaches the unit is online), recommendations by
 * `manageable`/`online`, the BASE order sent with its baseRev (409: reload), and why a unit is read-only (no phone,
 * its phone not connected, or no admin calls; no reason while the phones list is not here, none from a phone whose
 * connect arrived before its units' summaries did, and a drop shown at once, so no unit summary from after it is
 * shown next to the phone still connected), and a failed save titled by who refused it (the server or the unit).
 */
import type { ApRecommendation, DeviceSummary, NodeSummary, User } from "@segap/shared";
import { cleanup, fireEvent, screen, within } from "@testing-library/react";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { sentence } from "../api/errors";
import { applyLiveMessage } from "../api/live";
import { rollbackComment, rollbackCommentMax } from "../components/ConfigHistory";
import { readOnlyReason, viaPhoneOnline } from "../pages/nodes/NodesPage";
import { admin, device, nodeConfig, nodes, offlineDevice, recommendations } from "./fixtures";
import { type Answer, apiError, held, installHarness, ok, pathOf, renderAt } from "./harness";

const h = installHarness();

// Load the app once up front (the first transform is slow).
beforeAll(async () => {
  await import("../App");
}, 120_000);

const UNAPPROVED =
  "the phone this unit is reached through now (Field S10) is not approved for it: the server neither sends it the unit's login " +
  "nor reads or changes the unit through it. To allow it, an admin approves the phone on the unit's page, or puts the phone and " +
  "the unit in the same site";
const ROLE = "Your role doesn't allow this. Ask an admin.";

const base = nodes[0]!;
const unapprovedBase: NodeSummary = { ...base, via: { ...base.via!, approved: false } };
const detail = (node: NodeSummary): Answer => ok({ node, status: null, statusAt: null, devices: [] });
const operator: User = { ...admin, id: "u-op", username: "olga", displayName: "Olga", role: "operator" };

/** GETs of [path] the app made. */
const gets = (path: string) => h.requests.filter((r) => r.method === "GET" && pathOf(r.url) === path);
const writes = (method: string, path: string) => h.requests.filter((r) => r.method === method && pathOf(r.url) === path);

describe("units and errors", { timeout: 60_000 }, () => {
  it("#28: the login page shows the server's 403 message, not 'account disabled'", async () => {
    h.read = (url) => (pathOf(url) === "/api/v1/auth/me" ? apiError(401, "unauthenticated", "log in first") : null);
    let answer = apiError(403, "forbidden", "connect through the tailnet");
    h.write = () => answer;
    await renderAt("/login");
    fireEvent.change(await screen.findByLabelText(/Username/), { target: { value: "olga" } });
    fireEvent.change(screen.getByLabelText(/Password/, { selector: "input" }), { target: { value: "secret-pass" } });
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect(await screen.findByText("Connect through the tailnet.")).toBeTruthy();
    expect(screen.queryByText(/This account is disabled/)).toBeNull();

    // A disabled account answers like a wrong login (401): the server doesn't tell which accounts exist.
    answer = apiError(401, "unauthenticated", "wrong username or password");
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect(await screen.findByText("Wrong username or password.")).toBeTruthy();

    answer = apiError(429, "rate_limited", "too many attempts; wait a minute");
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect(await screen.findByText("Too many attempts; wait a minute.")).toBeTruthy();
  });

  it("#28: a node_unapproved refusal of an action shows the server's message", async () => {
    h.write = (_method, url) => (pathOf(url) === "/api/v1/nodes/n1/action" ? apiError(403, "node_unapproved", UNAPPROVED) : ok({}));
    await renderAt("/nodes/n1/actions");
    fireEvent.click(await screen.findByRole("button", { name: "Fetch log" }));
    expect(await screen.findByText("Phone not approved for this unit")).toBeTruthy();
    expect(screen.getByText(sentence(UNAPPROVED))).toBeTruthy();
    expect(screen.queryByText(ROLE)).toBeNull();
    expect(writes("POST", "/api/v1/nodes/n1/action")[0]!.body).toEqual({ action: "log" });
  });

  it("#26: a unit's config read that fell back to the stored copy shows the server's reason", async () => {
    h.read = (url) => (pathOf(url) === "/api/v1/nodes/n1/config" ? ok({ ...nodeConfig, fetchError: UNAPPROVED }) : null);
    await renderAt("/nodes/n1/config");
    expect(await screen.findByText("The unit was not read now: this is the last stored configuration")).toBeTruthy();
    expect(screen.getByText(sentence(UNAPPROVED))).toBeTruthy();
    expect(screen.getByText(/last stored copy/)).toBeTruthy();
  });

  it("#26: with nothing stored, the config tab shows the 403 node_unapproved message", async () => {
    h.read = (url) => (pathOf(url) === "/api/v1/nodes/n1/config" ? apiError(403, "node_unapproved", UNAPPROVED) : null);
    await renderAt("/nodes/n1/config");
    expect(await screen.findByText("The configuration isn't available")).toBeTruthy();
    expect(screen.getByText(sentence(UNAPPROVED))).toBeTruthy();
  });

  it("#35 and #32: unit history is keyed by row id, loads history/<id> and rolls back through POST /config/rollback", async () => {
    h.write = (_method, url) => (pathOf(url) === "/api/v1/nodes/n1/config/rollback" ? ok({ rev: "beefbeef0011", message: "Rolled back." }) : ok({}));
    await renderAt("/nodes/n1/config");
    fireEvent.click(await screen.findByRole("tab", { name: "History" }));
    // Rows 7 and 5 hold the same content (c0ffee00): two rows, one "current" badge (row 7).
    await vi.waitFor(() => expect(screen.getAllByText("current")).toHaveLength(1));
    const table = screen.getByText("current").closest("table")!;
    expect(within(table).getAllByRole("row")).toHaveLength(4);
    expect(within(table).getAllByText("c0ffee00")).toHaveLength(2);
    // The default comparison loads the two newest rows by id.
    await vi.waitFor(() => expect(gets("/api/v1/nodes/n1/config/history/6")).toHaveLength(1));
    expect(gets("/api/v1/nodes/n1/config/history/7")).toHaveLength(1);
    // Only row 6 differs from the configuration in use.
    const buttons = screen.getAllByRole("button", { name: "Roll back" });
    expect(buttons).toHaveLength(1);
    fireEvent.click(buttons[0]!);
    const dialog = await screen.findByRole("dialog", { name: /Roll back to beefbeef/ });
    // the comment sent starts with "Rollback to beefbeef: ", and the server takes 500 characters in all
    const field = within(dialog).getByLabelText(/Comment/) as HTMLInputElement;
    expect(field.maxLength).toBe(500 - "Rollback to beefbeef: ".length);
    fireEvent.change(field, { target: { value: "x".repeat(600) } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Roll back" }));
    await vi.waitFor(() => expect(writes("POST", "/api/v1/nodes/n1/config/rollback")).toHaveLength(1));
    expect(writes("POST", "/api/v1/nodes/n1/config/rollback")[0]!.body).toEqual({ rev: "6", comment: `Rollback to beefbeef: ${"x".repeat(478)}` });
    // The old revision is not loaded and saved again.
    expect(writes("PUT", "/api/v1/nodes/n1/config")).toHaveLength(0);
    expect(await screen.findByText("Rolled back.")).toBeTruthy();
    expect(h.errors.filter((e) => /same key/.test(e))).toEqual([]);
  });

  it("#35: a phone's history rolls back by row id too", async () => {
    await renderAt("/devices/d1/config");
    fireEvent.click(await screen.findByRole("tab", { name: "History" }));
    await vi.waitFor(() => expect(gets("/api/v1/devices/d1/config/history/11")).toHaveLength(1));
    expect(gets("/api/v1/devices/d1/config/history/12")).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Roll back" }));
    const dialog = await screen.findByRole("dialog", { name: /Roll back to 1a2b0011/ });
    const field = within(dialog).getByLabelText(/Comment/) as HTMLInputElement;
    expect(field.maxLength).toBe(rollbackCommentMax("1a2b00112233"));
    fireEvent.change(field, { target: { value: `  ${"y".repeat(700)}  ` } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Roll back" }));
    await vi.waitFor(() => expect(writes("POST", `/api/v1/devices/${device.id}/config/rollback`)).toHaveLength(1));
    const sent = writes("POST", "/api/v1/devices/d1/config/rollback")[0]!.body as { rev: string; comment: string };
    expect(sent.rev).toBe("11");
    expect(sent.comment).toHaveLength(500);
    expect(sent.comment.startsWith("Rollback to 1a2b0011: yyy")).toBe(true);
  });

  it("a rollback's comment: what it rolled back to, then the user's words, within the server's 500 characters", () => {
    expect(rollbackComment("beefbeef0011", "")).toBe("Rollback to beefbeef");
    expect(rollbackComment("beefbeef0011", "bad channel")).toBe("Rollback to beefbeef: bad channel");
    expect(rollbackCommentMax("beefbeef0011")).toBe(478);
    expect(rollbackComment("beefbeef0011", "z".repeat(478))).toHaveLength(500);
    expect(rollbackComment("beefbeef0011", "z".repeat(479))).toHaveLength(500);
    // a short rev is shown whole
    expect(rollbackComment("abc", "q".repeat(1000))).toBe(`Rollback to abc: ${"q".repeat(483)}`);
    // never cut inside a character of two UTF-16 units
    const cut = rollbackComment("beefbeef0011", `${"z".repeat(477)}😀😀`);
    expect(cut).toHaveLength(499);
    expect(cut.endsWith("z")).toBe(true);
  });

  it("an admin approves the phone a unit is reached through (PATCH approveVia with the phone shown, viaDeviceId)", async () => {
    h.read = (url) => (pathOf(url) === "/api/v1/nodes/n1" ? detail(unapprovedBase) : null);
    h.write = () => ok({ node: base });
    await renderAt("/nodes/n1");
    expect(await screen.findByText("The phone this unit is reached through is not approved for it")).toBeTruthy();
    expect(screen.getAllByText("not approved").length).toBeGreaterThan(0);
    // The server gives an unapproved phone the route only while no approved phone that reaches the unit is online.
    expect(screen.getByText(/This happens only while no phone approved for BASE that reaches it is online/)).toBeTruthy();
    // The unit's login approves no phone, and says so.
    fireEvent.click(screen.getByRole("button", { name: "Login" }));
    expect(await screen.findByText(/saving it approves no phone/)).toBeTruthy();
    fireEvent.click(within(screen.getByRole("dialog", { name: "Unit login" })).getByRole("button", { name: "Cancel" }));

    fireEvent.click(screen.getByRole("button", { name: "Approve this phone for this unit" }));
    const dialog = await screen.findByRole("dialog", { name: "Approve Field S10 for BASE?" });
    expect(within(dialog).getByText(/sends it the unit's admin login/)).toBeTruthy();
    expect(within(dialog).getByText(/only because no approved phone that reaches it is online now/)).toBeTruthy();
    const sent = h.requests.length;
    fireEvent.click(within(dialog).getByRole("button", { name: "Approve phone" }));
    await vi.waitFor(() => expect(writes("PATCH", "/api/v1/nodes/n1")).toHaveLength(1));
    expect(writes("PATCH", "/api/v1/nodes/n1")[0]!.body).toEqual({ approveVia: true, viaDeviceId: "d1" });
    // nothing is read first: the server approves the phone named, whichever phone has the route by then
    expect(h.requests[sent]!.method).toBe("PATCH");
    expect(await screen.findByText("Field S10 is approved for BASE.")).toBeTruthy();
  });

  it("approves the phone the dialog named, also when another phone took the route meanwhile", async () => {
    h.read = (url) => (pathOf(url) === "/api/v1/nodes/n1" ? detail(unapprovedBase) : null);
    const other: NodeSummary = { ...unapprovedBase, via: { deviceId: "d2", deviceName: "Spare A52", serial: null, approved: false } };
    h.write = () => ok({ node: other });
    await renderAt("/nodes/n1");
    fireEvent.click(await screen.findByRole("button", { name: "Approve this phone for this unit" }));
    const dialog = await screen.findByRole("dialog", { name: "Approve Field S10 for BASE?" });
    // another phone, not approved either, takes the route, and the page behind the dialog shows it
    h.read = (url) => (pathOf(url) === "/api/v1/nodes/n1" ? detail(other) : null);
    const { queryClient } = await import("../App");
    await queryClient.invalidateQueries({ queryKey: ["nodes"] });
    expect(await screen.findByText(/BASE is reached through Spare A52 now/)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Approve phone" }));
    await vi.waitFor(() => expect(writes("PATCH", "/api/v1/nodes/n1")).toHaveLength(1));
    expect(writes("PATCH", "/api/v1/nodes/n1")[0]!.body).toEqual({ approveVia: true, viaDeviceId: "d1" });
    expect(await screen.findByText("Field S10 is approved for BASE.")).toBeTruthy();
  });

  it("a phone the server won't approve: its 400 is shown as it words it", async () => {
    const msg = "Field S10 has not reached this unit: only a phone that reaches it can be approved for it";
    h.read = (url) => (pathOf(url) === "/api/v1/nodes/n1" ? detail(unapprovedBase) : null);
    h.write = () => apiError(400, "invalid", msg);
    await renderAt("/nodes/n1");
    fireEvent.click(await screen.findByRole("button", { name: "Approve this phone for this unit" }));
    const dialog = await screen.findByRole("dialog", { name: "Approve Field S10 for BASE?" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Approve phone" }));
    expect(await screen.findByText("Phone not approved")).toBeTruthy();
    expect(screen.getByText(sentence(msg))).toBeTruthy();
    expect(screen.queryByText("Field S10 is approved for BASE.")).toBeNull();
  });

  it("an operator sees why actions are refused, can't approve, and doesn't send a site", async () => {
    h.read = (url) => {
      const p = pathOf(url);
      if (p === "/api/v1/auth/me") return ok({ user: operator });
      if (p === "/api/v1/nodes/n1") return detail(unapprovedBase);
      return null;
    };
    h.write = () => ok({ node: base });
    await renderAt("/nodes/n1/actions");
    expect(await screen.findByText("Ask an admin to approve it on this page, or to put the phone and the unit in the same site.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Approve this phone for this unit" })).toBeNull();
    expect(screen.getByText("The phone it is reached through (Field S10) is not approved for this unit")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Restart unit" }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "Fetch log" }) as HTMLButtonElement).disabled).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    const dialog = await screen.findByRole("dialog", { name: "Edit unit" });
    expect(within(dialog).getByText(/Only admins move units between sites/)).toBeTruthy();
    expect((within(dialog).getByLabelText(/^Site/) as HTMLInputElement).disabled).toBe(true);
    fireEvent.change(within(dialog).getByLabelText(/^Name/), { target: { value: "BASE North" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    await vi.waitFor(() => expect(writes("PATCH", "/api/v1/nodes/n1")).toHaveLength(1));
    expect(writes("PATCH", "/api/v1/nodes/n1")[0]!.body).toEqual({ name: "BASE North" });
  });

  it("a refused site change shows the server's 403 message, not the role sentence", async () => {
    const msg = "only admins move units between sites (a unit's site approves that site's phones for the unit)";
    h.write = () => apiError(403, "forbidden", msg);
    await renderAt("/nodes/n1");
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    const dialog = await screen.findByRole("dialog", { name: "Edit unit" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    expect(await screen.findByText(sentence(msg))).toBeTruthy();
    expect(screen.queryByText(ROLE)).toBeNull();
    expect(writes("PATCH", "/api/v1/nodes/n1")[0]!.body).toEqual({ name: "BASE", siteId: "s1" });
  });

  it("recommendations offer Apply only for an online, manageable unit whose phone is approved, and say why not", async () => {
    const recs: ApRecommendation[] = [
      ...recommendations,
      { ...recommendations[0]!, nodeId: "n5", name: "remote-3", online: false },
      { ...recommendations[0]!, nodeId: "n6", name: "remote-4" },
    ];
    const list: NodeSummary[] = [
      ...nodes,
      { ...nodes[2]!, id: "n5", name: "remote-3" },
      { ...nodes[2]!, id: "n6", name: "remote-4", via: { deviceId: "d2", deviceName: "Spare A52", serial: null, approved: false } },
    ];
    h.read = (url) => {
      const p = pathOf(url);
      if (p === "/api/v1/geo/recommendations") return ok({ recommendations: recs });
      if (p === "/api/v1/nodes") return ok({ nodes: list });
      return null;
    };
    await renderAt("/map/recommendations");
    expect(await screen.findByText("The unit is offline")).toBeTruthy();
    expect(screen.getByText(/^Read-only unit/)).toBeTruthy();
    expect(await screen.findByText("The phone it is reached through (Spare A52) is not approved for this unit")).toBeTruthy();
    const buttons = screen.getAllByRole("button", { name: "Apply BASE order" }) as HTMLButtonElement[];
    expect(buttons).toHaveLength(4);
    expect(buttons.filter((b) => !b.disabled)).toHaveLength(1);
  });

  it("applies a BASE order with its baseRev; a 409 reloads the unit's configuration, and the retry uses the new rev", async () => {
    let rev = "a4a4a4a4a4a4";
    h.read = (url) =>
      pathOf(url) === "/api/v1/nodes/n4/config" ? ok({ id: "41", rev, config: { halow: { bases: [] } }, source: "device", createdAt: new Date().toISOString(), user: null, comment: null }) : null;
    let answers: Answer[] = [];
    h.write = () => answers.shift() ?? ok({});
    await renderAt("/map/recommendations");
    const enabled = (await screen.findAllByRole("button", { name: "Apply BASE order" })).find((b) => !(b as HTMLButtonElement).disabled)!;
    fireEvent.click(enabled);
    const dialog = await screen.findByRole("dialog", { name: "BASE order for remote-2" });
    const apply = within(dialog).getByRole("button", { name: "Apply and restart" }) as HTMLButtonElement;
    await vi.waitFor(() => expect(apply.disabled).toBe(false));

    // Changed on the unit meanwhile.
    rev = "b5b5b5b5b5b5";
    answers = [apiError(409, "conflict", "the unit's configuration changed since you loaded it; reload and try again", { rev })];
    const reads = gets("/api/v1/nodes/n4/config").length;
    fireEvent.click(apply);
    expect(await within(dialog).findByText("Changed on the unit, reloaded")).toBeTruthy();
    expect(writes("POST", "/api/v1/nodes/n4/bases")[0]!.body).toMatchObject({ baseRev: "a4a4a4a4a4a4", apply: true });
    await vi.waitFor(() => expect(gets("/api/v1/nodes/n4/config").length).toBeGreaterThan(reads));
    await vi.waitFor(() => expect(apply.disabled).toBe(false));

    answers = [ok({ rev: "c6c6", message: "Saved and applied." })];
    fireEvent.click(apply);
    await vi.waitFor(() => expect(writes("POST", "/api/v1/nodes/n4/bases")).toHaveLength(2));
    expect(writes("POST", "/api/v1/nodes/n4/bases")[1]!.body).toMatchObject({ baseRev: "b5b5b5b5b5b5" });
    expect(await screen.findByText("Saved and applied.")).toBeTruthy();
  });

  it("shows a node_unapproved refusal of a BASE order in the dialog, as the server words it", async () => {
    h.write = () => apiError(403, "node_unapproved", UNAPPROVED);
    await renderAt("/map/recommendations");
    const enabled = (await screen.findAllByRole("button", { name: "Apply BASE order" })).find((b) => !(b as HTMLButtonElement).disabled)!;
    fireEvent.click(enabled);
    const dialog = await screen.findByRole("dialog", { name: "BASE order for remote-2" });
    const apply = within(dialog).getByRole("button", { name: "Apply and restart" }) as HTMLButtonElement;
    await vi.waitFor(() => expect(apply.disabled).toBe(false));
    fireEvent.click(apply);
    expect(await within(dialog).findByText("Not applied")).toBeTruthy();
    expect(within(dialog).getByText(sentence(UNAPPROVED))).toBeTruthy();
  });

  it("a read-only unit's reason: no phone, its phone not connected (or removed), else no admin calls", () => {
    expect(readOnlyReason({ via: null }, undefined)).toBe("no_phone");
    expect(readOnlyReason(base, false)).toBe("phone_offline");
    expect(readOnlyReason(base, true)).toBe("no_admin");
    // the phone's state not known (the phones list loading, or it failed): no reason, never "no admin calls"
    expect(readOnlyReason(base, undefined)).toBeNull();
    expect(readOnlyReason({ via: null }, true)).toBe("no_phone");
    expect(viaPhoneOnline(base, undefined)).toBeUndefined();
    expect(viaPhoneOnline(base, [device, offlineDevice])).toBe(true);
    expect(viaPhoneOnline({ via: { ...base.via!, deviceId: "d2" } }, [device, offlineDevice])).toBe(false);
    // removed phones are not listed
    expect(viaPhoneOnline(base, [offlineDevice])).toBe(false);
    expect(viaPhoneOnline({ via: null }, [device])).toBeUndefined();
  });

  it("a unit whose route stays with a phone that dropped says that phone is not connected, not 'turn on remote admin'", async () => {
    // The server leaves the route with a phone that dropped (not manageable) until a phone that reaches the unit reports it.
    const dropped: NodeSummary = { ...base, usbAttached: false, manageable: false, via: { deviceId: "d2", deviceName: "Spare A52", serial: base.via!.serial, approved: true } };
    h.read = (url) => {
      const p = pathOf(url);
      if (p === "/api/v1/nodes/n1") return detail(dropped);
      if (p === "/api/v1/nodes") return ok({ nodes: [dropped, ...nodes.slice(1)] });
      return null;
    };
    await renderAt("/nodes/n1/actions");
    // at the top of the page and in the Actions tab
    expect(await screen.findAllByText("Read-only now: its phone is not connected")).toHaveLength(2);
    expect(screen.getAllByText(/Spare A52, the phone this unit is reached through, is not connected/)).toHaveLength(2);
    // a phone that reaches the unit takes it over at its next report: once per telemetry interval (10 s to an hour)
    expect(screen.getAllByText(/takes it over at its next report \(phones report once per telemetry interval/)).toHaveLength(2);
    // which phone, as the server decides (routeRefusedSql): an approved one while one is connected and reaches the
    // unit, else any phone that reaches it
    expect(screen.getAllByText(/only an approved phone takes the unit over; while none is, any phone that reaches it does/)).toHaveLength(2);
    expect(screen.getAllByText(/or until Spare A52 is back\./)).toHaveLength(2);
    expect(screen.queryByText(/within seconds/)).toBeNull();
    expect(screen.queryByText("Read-only unit")).toBeNull();
    expect(screen.queryByText(/remote admin/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Restart unit" })).toBeNull();
    expect(gets("/api/v1/devices").length).toBeGreaterThan(0);
  });

  it("the units list gives each read-only badge its own reason", async () => {
    const dropped: NodeSummary = { ...base, usbAttached: false, manageable: false, via: { deviceId: "d2", deviceName: "Spare A52", serial: base.via!.serial, approved: true } };
    h.read = (url) => (pathOf(url) === "/api/v1/nodes" ? ok({ nodes: [dropped, ...nodes.slice(1)] }) : null);
    await renderAt("/nodes");
    const row = (name: string) => screen.getByRole("link", { name }).closest("tr")!;
    // the tooltip opens on the badge itself (mouseenter does not bubble up from its label)
    const hover = (name: string) => fireEvent.mouseEnter(within(row(name)).getByText("read-only").closest(".mantine-Badge-root")!);
    await screen.findByRole("link", { name: "BASE" });
    // the phones list is in before the reason can be told
    await vi.waitFor(() => expect(gets("/api/v1/devices").length).toBeGreaterThan(0));
    hover("BASE");
    expect(await screen.findByText(/^Read-only now: Spare A52, the phone it is reached through, is not connected/)).toBeTruthy();
    hover("remote-1");
    expect(await screen.findByText(/To manage it, turn on remote admin on the unit/)).toBeTruthy();
  });

  it("while the phones list loads, a read-only badge gives no reason, not 'turn on remote admin'", async () => {
    const dropped: NodeSummary = { ...base, usbAttached: false, manageable: false, via: { deviceId: "d2", deviceName: "Spare A52", serial: base.via!.serial, approved: true } };
    const phones = held(ok({ devices: [device, offlineDevice] }));
    h.read = (url) => {
      const p = pathOf(url);
      if (p === "/api/v1/nodes") return ok({ nodes: [dropped, ...nodes.slice(1)] });
      if (p === "/api/v1/devices") return phones.promise;
      return null;
    };
    await renderAt("/nodes");
    const badge = (name: string) => within(screen.getByRole("link", { name }).closest("tr")!).getByText("read-only").closest(".mantine-Badge-root")!;
    await screen.findByRole("link", { name: "BASE" });
    await vi.waitFor(() => expect(gets("/api/v1/devices").length).toBeGreaterThan(0));
    fireEvent.mouseEnter(badge("BASE"));
    expect(await screen.findByText(/^Read-only now: the server can't make admin calls to it\. The reason shows once the phones list has loaded/)).toBeTruthy();
    expect(screen.queryByText(/turn on remote admin/)).toBeNull();
    // the list arrives: the open tooltip now names the reason
    phones.release();
    expect(await screen.findByText(/^Read-only now: Spare A52, the phone it is reached through, is not connected/)).toBeTruthy();
    expect(screen.queryByText(/turn on remote admin/)).toBeNull();
  });

  it("when the phones list fails, a read-only unit says the reason isn't known, not 'turn on remote admin'", async () => {
    const dropped: NodeSummary = { ...base, usbAttached: false, manageable: false, via: { deviceId: "d2", deviceName: "Spare A52", serial: base.via!.serial, approved: true } };
    let phones: Answer = apiError(403, "forbidden", "connect through the tailnet");
    h.read = (url) => {
      const p = pathOf(url);
      if (p === "/api/v1/nodes/n1") return detail(dropped);
      if (p === "/api/v1/nodes") return ok({ nodes: [dropped, ...nodes.slice(1)] });
      if (p === "/api/v1/devices") return phones;
      return null;
    };
    await renderAt("/nodes/n1/actions");
    // at the top of the page and in the Actions tab
    expect(await screen.findAllByText("Read-only now")).toHaveLength(2);
    expect(screen.getAllByText(/The phones list didn't load, so this page can't tell whether Spare A52, the phone it is reached through, is connected/)).toHaveLength(2);
    expect(screen.queryByText("Read-only unit")).toBeNull();
    expect(screen.queryByText(/remote admin/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Restart unit" })).toBeNull();

    // loaded again: the reason
    phones = ok({ devices: [device, offlineDevice] });
    fireEvent.click(screen.getAllByRole("button", { name: "Load the phones list again" })[0]!);
    expect(await screen.findAllByText("Read-only now: its phone is not connected")).toHaveLength(2);
    expect(screen.queryByText("Read-only now")).toBeNull();
  });

  it("a link naming a unit by its factory MAC (the app's Manage on the server) opens it; another search only fills the box", async () => {
    const mac = nodes[0]!.factoryMac!;
    // any separators and case, as a phone may write it
    await renderAt(`/nodes?q=${encodeURIComponent(mac.toLowerCase().replace(/:/g, "-"))}`);
    await vi.waitFor(() => expect(window.location.pathname).toBe(`/nodes/${nodes[0]!.id}`), { timeout: 20_000 });
    cleanup();
    await renderAt("/nodes?q=remote");
    await screen.findByRole("link", { name: "remote-1" });
    expect((screen.getByPlaceholderText("Name, MAC, IP, firmware…") as HTMLInputElement).value).toBe("remote");
    expect(screen.queryByRole("link", { name: "BASE" })).toBeNull();
    expect(window.location.pathname).toBe("/nodes");
  });

  it("the units list with no phones list: each read-only badge says the reason isn't known", async () => {
    const dropped: NodeSummary = { ...base, usbAttached: false, manageable: false, via: { deviceId: "d2", deviceName: "Spare A52", serial: base.via!.serial, approved: true } };
    h.read = (url) => {
      const p = pathOf(url);
      if (p === "/api/v1/nodes") return ok({ nodes: [dropped, ...nodes.slice(1)] });
      if (p === "/api/v1/devices") return apiError(403, "forbidden", "connect through the tailnet");
      return null;
    };
    await renderAt("/nodes");
    await screen.findByRole("link", { name: "BASE" });
    await vi.waitFor(() => expect(gets("/api/v1/devices").length).toBeGreaterThan(0));
    const row = (name: string) => screen.getByRole("link", { name }).closest("tr")!;
    fireEvent.mouseEnter(within(row("BASE")).getByText("read-only").closest(".mantine-Badge-root")!);
    expect(await screen.findByText(/^Read-only now: the server can't make admin calls to it\. The reason shows/)).toBeTruthy();
    fireEvent.mouseEnter(within(row("remote-1")).getByText("read-only").closest(".mantine-Badge-root")!);
    await vi.waitFor(() => expect(screen.getAllByText(/^Read-only now: the server can't make admin calls to it\. The reason shows/).length).toBeGreaterThan(0));
    expect(screen.queryByText(/turn on remote admin/)).toBeNull();
  });

  it("a phone that reconnects shows as connected only with its units' new summaries: no 'turn on remote admin' in between", async () => {
    // remote-1 is reached through Field S10, which dropped: the server says the unit is not manageable for now
    const away: DeviceSummary = { ...device, online: false };
    let phones: DeviceSummary[] = [away, offlineDevice];
    let unit: () => Answer | Promise<Answer> = () => detail(nodes[1]!);
    h.read = (url) => {
      const p = pathOf(url);
      if (p === "/api/v1/devices") return ok({ devices: phones });
      if (p === "/api/v1/nodes/n2") return unit();
      return null;
    };
    await renderAt("/nodes/n2/actions");
    expect(await screen.findAllByText("Read-only now: its phone is not connected")).toHaveLength(2);

    // Field S10 connects; with it, the server says remote-1 is manageable (it answered admin calls before)
    phones = [device, offlineDevice];
    const fresh = held(detail({ ...nodes[1]!, manageable: true }));
    unit = () => fresh.promise;
    const reads = gets("/api/v1/nodes/n2").length;
    const { queryClient } = await import("../App");
    applyLiveMessage(queryClient, { type: "device", device }, () => {});
    // while the unit is fetched again, the phone still shows as it was
    await vi.waitFor(() => expect(gets("/api/v1/nodes/n2").length).toBeGreaterThan(reads));
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.getAllByText("Read-only now: its phone is not connected")).toHaveLength(2);
    expect(screen.queryByText("Read-only unit")).toBeNull();
    expect(screen.queryByText(/remote admin/)).toBeNull();

    fresh.release();
    expect(await screen.findByRole("button", { name: "Restart unit" })).toBeTruthy();
    expect(screen.queryByText(/^Read-only/)).toBeNull();
    expect(screen.queryByText(/remote admin/)).toBeNull();
  });

  it("a phone that drops: the unit page never says 'turn on remote admin', also while another cached units query answers later", async () => {
    // remote-1 takes admin calls through Field S10 (remote admin on)
    const remote: NodeSummary = { ...nodes[1]!, manageable: true };
    let phones: DeviceSummary[] = [device, offlineDevice];
    let unit: () => Answer | Promise<Answer> = () => detail(remote);
    let list: () => Answer | Promise<Answer> = () => ok({ nodes: [nodes[0]!, remote, ...nodes.slice(2)] });
    h.read = (url) => {
      const p = pathOf(url);
      if (p === "/api/v1/devices") return ok({ devices: phones });
      if (p === "/api/v1/nodes/n2") return unit();
      if (p === "/api/v1/nodes") return list();
      return null;
    };
    // the user came from the units list: it stays cached
    const listPage = await renderAt("/nodes");
    await screen.findByRole("link", { name: "remote-1" });
    listPage.unmount();
    await renderAt("/nodes/n2/actions");
    expect(await screen.findByRole("button", { name: "Restart unit" })).toBeTruthy();
    const { queryClient } = await import("../App");
    expect(queryClient.getQueryData(["nodes", "list", null, null])).toBeTruthy();

    // every text the page shows from here on
    const shown: string[] = [document.body.textContent ?? ""];
    const watch = new MutationObserver(() => shown.push(document.body.textContent ?? ""));
    watch.observe(document.body, { childList: true, subtree: true, characterData: true });

    // Field S10 drops: through it, the server now says remote-1 is not manageable. The page's own unit answers at
    // once, the units list later.
    phones = [{ ...device, online: false }, offlineDevice];
    const dropped: NodeSummary = { ...remote, manageable: false };
    unit = () => detail(dropped);
    const slowList = held(ok({ nodes: [nodes[0]!, dropped, ...nodes.slice(2)] }));
    list = () => slowList.promise;
    const listReads = gets("/api/v1/nodes").length;
    applyLiveMessage(queryClient, { type: "device", device: { ...device, online: false } }, () => {});
    // at the top of the page and in the Actions tab, with the list still held
    expect(await screen.findAllByText("Read-only now: its phone is not connected")).toHaveLength(2);
    expect(gets("/api/v1/nodes").length).toBeGreaterThan(listReads);
    await new Promise((r) => setTimeout(r, 50));

    slowList.release();
    await vi.waitFor(() =>
      expect(queryClient.getQueryData<{ nodes: NodeSummary[] }>(["nodes", "list", null, null])!.nodes.find((n) => n.id === "n2")!.manageable).toBe(false),
    );
    await new Promise((r) => setTimeout(r, 50));
    watch.disconnect();
    expect(screen.getAllByText("Read-only now: its phone is not connected")).toHaveLength(2);
    expect(shown.filter((t) => /Read-only unit|remote admin/.test(t))).toEqual([]);
  });

  it("a unit save the server's own checks refuse is titled as the server's, with its message; the unit's refusals keep the unit's title", async () => {
    let answer: Answer = apiError(400, "invalid", "no stored value for the masked secret at sys.admin_pass");
    h.write = (method, url) => (method === "PUT" && pathOf(url) === "/api/v1/nodes/n1/config" ? answer : ok({}));
    await renderAt("/nodes/n1/config");
    fireEvent.click(await screen.findByRole("tab", { name: "Advanced (JSON)" }));
    const editor = await screen.findByDisplayValue(/"WH-HaLow"/);
    fireEvent.change(editor, { target: { value: JSON.stringify({ ...nodeConfig.config, halow: { ...nodeConfig.config.halow, channel: 40 } }, null, 2) } });
    const save = async () => {
      fireEvent.click(await screen.findByRole("button", { name: "Review and save" }));
      const dialog = await screen.findByRole("dialog", { name: "Save the unit's configuration" });
      // a HaLow channel change can cut the unit off: acknowledged before it can be saved
      expect((within(dialog).getByRole("button", { name: "Save to unit" }) as HTMLButtonElement).disabled).toBe(true);
      fireEvent.click(within(dialog).getByRole("checkbox", { name: /changes the HaLow radio/ }));
      const puts = writes("PUT", "/api/v1/nodes/n1/config").length;
      fireEvent.click(within(dialog).getByRole("button", { name: "Save to unit" }));
      await vi.waitFor(() => expect(writes("PUT", "/api/v1/nodes/n1/config")).toHaveLength(puts + 1));
    };

    await save();
    expect(await screen.findByText("The server rejected the configuration")).toBeTruthy();
    expect(screen.getByText("No stored value for the masked secret at sys.admin_pass.")).toBeTruthy();
    expect(screen.queryByText("The unit refused the configuration")).toBeNull();

    // its schema: the issues it lists
    answer = apiError(400, "invalid", "comment: Too big: expected string to have <=500 characters", [{ path: "comment", message: "Too big: expected string to have <=500 characters" }]);
    await save();
    expect(await screen.findByText("comment: Too big: expected string to have <=500 characters")).toBeTruthy();
    expect(screen.getByText("The server rejected the configuration")).toBeTruthy();
    expect(screen.queryByText("The unit refused the configuration")).toBeNull();

    // the board's own 400, as the server passes it on
    answer = apiError(400, "invalid", "the unit refused the configuration: halow.channel out of range");
    await save();
    expect(await screen.findByText("The unit refused the configuration")).toBeTruthy();
    expect(screen.getByText("The unit refused the configuration: halow.channel out of range.")).toBeTruthy();
    expect(screen.queryByText("The server rejected the configuration")).toBeNull();

    // the board answered with an error (502 device_error)
    answer = apiError(502, "device_error", "the unit answered 500: flash write failed");
    await save();
    expect(await screen.findByText("The unit answered 500: flash write failed.")).toBeTruthy();
    expect(screen.getByText("The unit refused the configuration")).toBeTruthy();
    expect(screen.queryByText("The server rejected the configuration")).toBeNull();

    // the board on the phone's USB does not answer (the app's "unavailable"): the unit refused nothing
    answer = apiError(502, "device_error", "the board does not answer", { agentCode: "unavailable" });
    await save();
    expect(await screen.findByText("The device can't reach the board")).toBeTruthy();
    expect(screen.getByText("The board does not answer.")).toBeTruthy();
    expect(screen.queryByText("The unit refused the configuration")).toBeNull();

    // the app refused the node.http request itself
    answer = apiError(400, "invalid", "body is larger than 256 KB", { agentCode: "invalid" });
    await save();
    expect(await screen.findByText("The device refused to send the configuration")).toBeTruthy();
    expect(screen.getByText("Body is larger than 256 KB.")).toBeTruthy();
    expect(screen.queryByText("The unit refused the configuration")).toBeNull();
  });

  it("a phone save the server's own checks refuse is titled as the server's; the app's refusal keeps the phone's title", async () => {
    let answer: Answer = apiError(400, "invalid", "no stored value for the masked secret at groups.g1.password");
    h.write = (method, url) => (method === "PUT" && pathOf(url) === "/api/v1/devices/d1/config" ? answer : ok({}));
    await renderAt("/devices/d1/config");
    fireEvent.change(await screen.findByLabelText("Wi-Fi name (SSID)"), { target: { value: "WH-NEW" } });
    const save = async () => {
      fireEvent.click(await screen.findByRole("button", { name: /Review and save/ }));
      const puts = writes("PUT", "/api/v1/devices/d1/config").length;
      fireEvent.click(await screen.findByRole("button", { name: /Save to phone/ }));
      await vi.waitFor(() => expect(writes("PUT", "/api/v1/devices/d1/config")).toHaveLength(puts + 1));
    };

    await save();
    expect(await screen.findByText("The server rejected the configuration")).toBeTruthy();
    expect(screen.getByText("No stored value for the masked secret at groups.g1.password.")).toBeTruthy();
    expect(screen.queryByText("The phone refused the configuration")).toBeNull();

    // the app's own list of problems (PROTOCOL.md config.put), passed on as a 400
    answer = apiError(400, "invalid", "Home: the gateway is not a private address", ["Home: the gateway is not a private address"]);
    await save();
    expect(await screen.findByText("The phone refused the configuration")).toBeTruthy();
    expect(screen.getByText("Home: the gateway is not a private address")).toBeTruthy();
    expect(screen.queryByText("The server rejected the configuration")).toBeNull();
  });

  it("a unit no phone reaches says so", async () => {
    const lost: NodeSummary = { ...nodes[1]!, via: null };
    h.read = (url) => (pathOf(url) === "/api/v1/nodes/n2" ? detail(lost) : null);
    await renderAt("/nodes/n2");
    expect(await screen.findByText("Read-only now: no phone reaches this unit")).toBeTruthy();
    expect(screen.queryByText("Read-only unit")).toBeNull();
  });

  it("logged no React errors", () => {
    expect(h.errors).toEqual([]);
  });
});
