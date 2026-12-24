// @vitest-environment jsdom
/*
 * The fleet-wide access policy in the UI (ACCESS-POLICY.md "The page"): the rules, sets and tailnet section; a
 * rule added through the editor and saved (409: the conflict banner); Check with its problems, warnings,
 * per-device table and the tailnet block's diff; Apply asking first and then showing each device's result;
 * History; Test access; the roles (viewers look and test, operators also check, admins save and apply); a
 * device's Access policy card; `acl` read-only in the configuration editor; and the API credential's policy file
 * abilities in Admin → Tailscale.
 */
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { beforeAll, describe, expect, it } from "vitest";
import type { PolicyApplyResult, PolicyCheckResult, PolicyTestResult, PolicyView } from "@segap/shared";
import { admin, policy, policyCheck, policyView } from "./fixtures";
import { apiError, installHarness, ok, pathOf, renderAt } from "./harness";

const h = installHarness();

beforeAll(async () => {
  await Promise.all([import("../App"), import("../pages/policy/PolicyPage"), import("../pages/admin/TailscalePage")]);
}, 120_000);

const writes = (method: string, path: string) => h.requests.filter((r) => r.method === method && pathOf(r.url) === path);
const asRole = (role: "viewer" | "operator") => {
  h.read = (url) => (pathOf(url) === "/api/v1/auth/me" ? ok({ user: { ...admin, id: `u-${role}`, username: role, role } }) : null);
};
const button = (name: string | RegExp) => screen.getByRole("button", { name }) as HTMLButtonElement;

/** Types [text] into a TagsInput (a target picker or the ports) and presses Enter (Mantine takes typing only into the focused input). */
function typeTag(input: HTMLElement, text: string) {
  act(() => input.focus());
  fireEvent.change(input, { target: { value: text } });
  fireEvent.keyDown(input, { key: "Enter" });
}

describe("access policy page", { timeout: 60_000 }, () => {
  it("shows the rules in order, the sets and the tailnet section, from the menu", async () => {
    await renderAt("/policy");
    expect(await screen.findByText("Kids may print")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Access policy" }).getAttribute("href")).toBe("/policy");
    expect(screen.getByText("Rules (2)")).toBeTruthy();
    expect(screen.getByText("No IoT to the tailnet")).toBeTruthy();
    // targets by name: the network everywhere, the set, the whole tailnet; ports in words
    expect(screen.getAllByText("Kids (every device)").length).toBeGreaterThan(0);
    expect(screen.getAllByText("Set printers").length).toBeGreaterThan(0);
    expect(screen.getAllByText("The whole tailnet").length).toBeGreaterThan(0);
    expect(screen.getByText("TCP 631, TCP 9100")).toBeTruthy();
    expect(screen.getByText("Named sets (1)")).toBeTruthy();
    expect(screen.getByText("set:printers")).toBeTruthy();
    expect(screen.getAllByText("printer").length).toBeGreaterThan(0);
    // the tailnet: managed, the credential reads but can't write the policy file
    expect((screen.getByRole("switch", { name: /Manage the SegAP block/ }) as HTMLInputElement).checked).toBe(true);
    expect(screen.getByText("Writes the policy file").nextElementSibling?.textContent ?? "").toMatch(/no/);
    expect(screen.getByText(/give its Tailscale OAuth client the Policy File: Write scope/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Put the previous tailnet block back/ })).toBeNull();
    // revision 4 saved and applied
    expect(screen.getByText(/applied/)).toBeTruthy();
    expect(h.errors).toEqual([]);
  });

  it("adds a rule through the editor, refusing a target it doesn't know, and saves the draft with its base revision", async () => {
    h.write = (method, url) => (method === "PUT" && pathOf(url) === "/api/v1/policy" ? ok({ ...policyView, rev: 5, appliedRev: 4 }) : ok({}));
    await renderAt("/policy");
    await screen.findByText("Kids may print");
    expect(button("Save…").disabled).toBe(true);
    fireEvent.click(button("Add rule"));
    const dialog = await screen.findByRole("dialog", { name: "Add a rule" });
    fireEvent.change(within(dialog).getByLabelText("Name"), { target: { value: "Guests reach the NAS" } });
    const from = within(dialog).getByLabelText(/^From/);
    typeTag(from, "nowhere");
    expect(await within(dialog).findByText(/"nowhere" isn't something a rule can name/)).toBeTruthy();
    typeTag(from, "network:Guests");
    typeTag(within(dialog).getByLabelText(/^To/), "host:192.168.10.20");
    const ports = within(dialog).getByLabelText(/^Ports/);
    typeTag(ports, "tcp:99999");
    expect(await within(dialog).findByText(/ports are 1-65535/)).toBeTruthy();
    typeTag(ports, "tcp:445");
    fireEvent.click(within(dialog).getByRole("button", { name: "Add rule" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Add a rule" })).toBeNull());
    expect(screen.getByText("Guests reach the NAS")).toBeTruthy();
    expect(screen.getByText("Rules (3)")).toBeTruthy();
    expect(screen.getByText("Unsaved changes")).toBeTruthy();

    fireEvent.click(button("Save…"));
    const save = await screen.findByRole("dialog", { name: "Save the access policy" });
    fireEvent.change(within(save).getByLabelText("Comment (optional)"), { target: { value: "The NAS for guests" } });
    fireEvent.click(within(save).getByRole("button", { name: "Save revision 5" }));
    await waitFor(() => expect(writes("PUT", "/api/v1/policy")).toHaveLength(1));
    const body = writes("PUT", "/api/v1/policy")[0]!.body as { policy: PolicyView["policy"]; baseRev: number; comment: string };
    expect(body.baseRev).toBe(4);
    expect(body.comment).toBe("The NAS for guests");
    expect(body.policy.rules.map((r) => r.id)).toEqual(["r1", "r2", "r3"]);
    expect(body.policy.rules[2]).toEqual({
      id: "r3", name: "Guests reach the NAS", enabled: true, action: "allow", src: ["network:Guests"], dst: ["host:192.168.10.20"], ports: ["tcp:445"], comment: "",
    });
    expect(await screen.findByText(/Saved as revision 5/)).toBeTruthy();
  });

  it("moves, switches off, duplicates and deletes rules in the draft", async () => {
    await renderAt("/policy");
    await screen.findByText("Kids may print");
    fireEvent.click(button("Move rule 2 up"));
    const names = () => screen.getAllByRole("row").slice(1).map((r) => within(r).queryByText(/Kids may print|No IoT to the tailnet/)?.textContent ?? "");
    await waitFor(() => expect(names().slice(0, 2)).toEqual(["No IoT to the tailnet", "Kids may print"]));
    fireEvent.click(screen.getByRole("switch", { name: "Rule 1 on" }));
    expect(screen.getByText("Off: kept, but decides nothing")).toBeTruthy();
    fireEvent.click(button("Duplicate rule 2"));
    expect(await screen.findByText("Kids may print (copy)")).toBeTruthy();
    fireEvent.click(button("Delete rule 3"));
    fireEvent.click(await screen.findByRole("button", { name: "Delete" }));
    await waitFor(() => expect(screen.queryByText("Kids may print (copy)")).toBeNull());
    expect(screen.getByText("Unsaved changes")).toBeTruthy();
    fireEvent.click(button("Discard"));
    await waitFor(() => expect(screen.queryByText("Unsaved changes")).toBeNull());
  });

  it("shows the conflict banner when someone saved first (409)", async () => {
    h.write = () => apiError(409, "conflict", "the access policy changed since you opened it; reload and edit again", { rev: 5 });
    await renderAt("/policy");
    await screen.findByText("Kids may print");
    fireEvent.click(screen.getByRole("switch", { name: "Rule 2 on" }));
    fireEvent.click(button("Save…"));
    fireEvent.click(within(await screen.findByRole("dialog", { name: "Save the access policy" })).getByRole("button", { name: "Save revision 5" }));
    expect(await screen.findByText("Someone saved the policy first, reload")).toBeTruthy();
    expect(screen.getByText(/The access policy changed \(revision 5\) since you opened it/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Reload (discard my edits)" })).toBeTruthy();
  });

  it("checks the draft: problems, warnings, each device's enforcement and report, and the tailnet block's diff", async () => {
    const result: PolicyCheckResult = { ...policyCheck, problems: [{ path: "rules[0].dst[0]", message: "set:printers: there is no such set" }] };
    h.write = (_m, url) => (pathOf(url) === "/api/v1/policy/check" ? ok(result) : ok({}));
    await renderAt("/policy");
    await screen.findByText("Kids may print");
    fireEvent.click(button("Check"));
    expect(await screen.findByText("1 problem: it can't be applied like this")).toBeTruthy();
    expect(writes("POST", "/api/v1/policy/check")[0]!.body).toEqual({ policy });
    expect(screen.getByText('Rule 1 "Kids may print", to, set:printers')).toBeTruthy();
    expect(screen.getByText(/Tailscale's policy can't deny/)).toBeTruthy();
    // the devices: name, type, online, enforcement in words, change, rule count, what it reported
    const row = (name: string) => screen.getByRole("link", { name }).closest("tr")!;
    expect(within(row("Field S10")).getByText("Enforced")).toBeTruthy();
    expect(within(row("Field S10")).getByText("gets new rules")).toBeTruthy();
    expect(within(row("Field S10")).getByText("applied 1 rule (aaaaaaaa), 1 skipped")).toBeTruthy();
    expect(within(row("Depot router")).getByText("router")).toBeTruthy();
    expect(within(row("Depot router")).getByText("Not enforced: needs a SegAP update")).toBeTruthy();
    expect(within(row("Spare A52")).getByText("offline")).toBeTruthy();
    expect(within(row("Spare A52")).getByText("No rules for it")).toBeTruthy();
    expect(within(row("Spare A52")).getByText("nothing reported yet")).toBeTruthy();
    // the tailnet: can't be written here, the block to copy, and its diff with the block in the policy file
    expect(screen.getByText("The server can't write the tailnet policy file")).toBeTruthy();
    expect(screen.getByText("The SegAP block (1 grant)")).toBeTruthy();
    expect(screen.getByText(/in the policy file → after apply/)).toBeTruthy();
    expect(screen.getAllByText(/"group:family"/).length).toBeGreaterThan(0);
    // an edit makes the check stale
    fireEvent.click(screen.getByRole("switch", { name: "Rule 2 on" }));
    expect(await screen.findByText("The draft changed since this check.")).toBeTruthy();
  });

  it("applies the saved revision after saying what changes, then shows each device's result", async () => {
    const result: PolicyApplyResult = {
      rev: 4,
      devices: [
        { deviceId: "d1", name: "Field S10", result: "pushed", message: null },
        { deviceId: "d2", name: "Spare A52", result: "unchanged", message: null },
        { deviceId: "r1", name: "Depot router", result: "skipped", message: "this device's SegAP doesn't enforce access rules yet" },
      ],
      tailnet: { result: "skipped", message: "the Tailscale API credential can't change the tailnet policy file" },
    };
    h.write = (_m, url) => (pathOf(url) === "/api/v1/policy/check" ? ok(policyCheck) : pathOf(url) === "/api/v1/policy/apply" ? ok(result) : ok({}));
    await renderAt("/policy");
    await screen.findByText("Kids may print");
    fireEvent.click(button("Apply…"));
    const dialog = await screen.findByRole("dialog", { name: "Apply revision 4?" });
    expect(await within(dialog).findByText("1 device gets its new rules now: Field S10.")).toBeTruthy();
    expect(within(dialog).getByText("1 device's SegAP doesn't enforce access rules yet: Depot router.")).toBeTruthy();
    expect(within(dialog).getByText("1 device keeps the rules it has.")).toBeTruthy();
    expect(within(dialog).getByText(/The tailnet policy file can't be written/)).toBeTruthy();
    // the saved revision is what is checked (as itself: its block's marker) and applied
    expect(writes("POST", "/api/v1/policy/check")[0]!.body).toEqual({ policy, rev: 4 });
    fireEvent.click(within(dialog).getByRole("button", { name: "Apply revision 4" }));
    await waitFor(() => expect(writes("POST", "/api/v1/policy/apply")).toHaveLength(1));
    expect(writes("POST", "/api/v1/policy/apply")[0]!.body).toEqual({ rev: 4, tailnet: true });
    const done = await screen.findByRole("dialog", { name: "Revision 4 applied" });
    expect(within(done).getByText("got its rules")).toBeTruthy();
    expect(within(done).getByText("not enforced")).toBeTruthy();
    expect(within(done).getByText("The tailnet policy file wasn't changed.")).toBeTruthy();
    expect(within(done).getByText(/can't change the tailnet policy file/)).toBeTruthy();
  });

  it("won't apply with unsaved edits, and puts the previous tailnet block back for admins", async () => {
    const view: PolicyView = { ...policyView, tailnet: { ...policyView.tailnet, canWrite: true, writtenAt: new Date().toISOString(), writtenRev: 4, canRollback: true } };
    h.read = (url) => (pathOf(url) === "/api/v1/policy" ? ok(view) : null);
    h.write = (_m, url) => (pathOf(url) === "/api/v1/policy/tailnet/rollback" ? ok({ result: "written", message: null }) : ok({}));
    await renderAt("/policy");
    await screen.findByText("Kids may print");
    expect(screen.getByText(/revision 4,/)).toBeTruthy();
    fireEvent.click(button(/Put the previous tailnet block back/));
    fireEvent.click(await screen.findByRole("button", { name: "Put it back" }));
    await waitFor(() => expect(writes("POST", "/api/v1/policy/tailnet/rollback")).toHaveLength(1));
    expect(await screen.findByText("The previous SegAP block is back in the tailnet policy file.")).toBeTruthy();
    fireEvent.click(screen.getByRole("switch", { name: "Rule 1 on" }));
    expect(button("Apply…").disabled).toBe(true);
  });

  it("lists the history, shows a revision read-only and rolls back to it", async () => {
    h.write = (_m, url) => (pathOf(url) === "/api/v1/policy/rollback" ? ok({ ...policyView, rev: 5, appliedRev: 4, policy: { ...policy, rules: policy.rules.slice(1) } }) : ok({}));
    await renderAt("/policy");
    await screen.findByText("Kids may print");
    fireEvent.click(button("History"));
    const dialog = await screen.findByRole("dialog", { name: "Access policy history" });
    expect(await within(dialog).findByText("Printing for the kids")).toBeTruthy();
    expect(within(dialog).getByText("newest")).toBeTruthy();
    const rows = within(dialog).getAllByRole("row").slice(1);
    fireEvent.click(within(rows[1]!).getByRole("button", { name: "View" }));
    const rev3 = await screen.findByRole("dialog", { name: "Access policy revision 3" });
    expect(await within(rev3).findByText("No IoT to the tailnet")).toBeTruthy();
    expect(within(rev3).queryByText("Kids may print")).toBeNull();
    expect(within(rev3).queryByRole("button", { name: /Delete rule/ })).toBeNull();
    fireEvent.click(within(rev3).getByRole("button", { name: "Back to the list" }));
    const list = await screen.findByRole("dialog", { name: "Access policy history" });
    fireEvent.click(within(within(list).getAllByRole("row")[2]!).getByRole("button", { name: "Roll back" }));
    fireEvent.click(await within(list).findByRole("button", { name: "Roll back to revision 3" }));
    await waitFor(() => expect(writes("POST", "/api/v1/policy/rollback")).toHaveLength(1));
    expect(writes("POST", "/api/v1/policy/rollback")[0]!.body).toEqual({ rev: 3 });
    expect(await screen.findByText(/Revision 3 is saved again as revision 5/)).toBeTruthy();
  });

  it("tests who reaches what, and marks the deciding rule", async () => {
    const answer: PolicyTestResult = { decision: "allow", rule: { id: "r1", name: "Kids may print" }, explanation: 'Allowed by "Kids may print" (rule 1).', enforcedBy: ["Field S10"] };
    h.write = (_m, url) => (pathOf(url) === "/api/v1/policy/test" ? ok(answer) : ok({}));
    await renderAt("/policy");
    await screen.findByText("Kids may print");
    const card = screen.getByText("Test access").closest(".mantine-Paper-root") as HTMLElement;
    typeTag(within(card).getByLabelText("From"), "network:Kids");
    typeTag(within(card).getByLabelText("To"), "client:0E-5E-A1-00-00-10");
    fireEvent.change(within(card).getByLabelText("Port"), { target: { value: "tcp:631" } });
    fireEvent.click(within(card).getByRole("button", { name: "Test" }));
    await waitFor(() => expect(writes("POST", "/api/v1/policy/test")).toHaveLength(1));
    // a typed MAC is written as the server keeps it; the saved policy is tested (no draft)
    expect(writes("POST", "/api/v1/policy/test")[0]!.body).toEqual({ src: "network:Kids", dst: "client:0e:5e:a1:00:00:10", port: "tcp:631" });
    expect(await within(card).findByText("Allowed")).toBeTruthy();
    expect(within(card).getByText('Rule 1 "Kids may print"')).toBeTruthy();
    expect(within(card).getByText('Allowed by "Kids may print" (rule 1).')).toBeTruthy();
    expect(within(card).getByText("Enforced by")).toBeTruthy();
    expect(within(card).getByText("Field S10")).toBeTruthy();
  });
});

describe("access policy roles", { timeout: 60_000 }, () => {
  it("viewers read and test, but can't edit, check, save or apply", async () => {
    asRole("viewer");
    await renderAt("/policy");
    await screen.findByText("Kids may print");
    expect(screen.getByText("You can look at the access policy and test who reaches what; admins change it.")).toBeTruthy();
    expect(button("Check").disabled).toBe(true);
    expect(button("Save…").disabled).toBe(true);
    expect(button("Apply…").disabled).toBe(true);
    expect(screen.queryByRole("button", { name: "Add rule" })).toBeNull();
    expect(screen.queryByRole("button", { name: /Edit rule/ })).toBeNull();
    expect((screen.getByRole("switch", { name: "Rule 1 on" }) as HTMLInputElement).disabled).toBe(true);
    expect(button("History").disabled).toBe(false);
    expect(button("Test").disabled).toBe(true); // until From and To are given
  });

  it("operators edit a draft and check it, but can't save or apply", async () => {
    asRole("operator");
    h.write = (_m, url) => (pathOf(url) === "/api/v1/policy/check" ? ok(policyCheck) : ok({}));
    await renderAt("/policy");
    await screen.findByText("Kids may print");
    expect(screen.getByText(/You can try changes in a draft, check them and test access with them; only admins save and apply./)).toBeTruthy();
    expect(button("Apply…").disabled).toBe(true);
    fireEvent.click(screen.getByRole("switch", { name: "Rule 2 on" }));
    expect(await screen.findByText("Unsaved draft (only admins save)")).toBeTruthy();
    expect(button("Save…").disabled).toBe(true);
    expect(screen.queryByRole("button", { name: "Review and save" })).toBeNull();
    fireEvent.click(screen.getAllByRole("button", { name: "Check" })[0]!);
    expect((await screen.findAllByText("SegAP phones and routers")).length).toBeGreaterThan(0);
    const sent = writes("POST", "/api/v1/policy/check")[0]!.body as { policy: PolicyView["policy"] };
    expect(sent.policy.rules[1]!.enabled).toBe(false);
    expect(writes("PUT", "/api/v1/policy")).toHaveLength(0);
  });
});

describe("a device's access policy", { timeout: 60_000 }, () => {
  it("shows the phone's share, what was sent and what it reported", async () => {
    await renderAt("/devices/d1");
    const card = (await screen.findByText("Access policy", { selector: "p" })).closest(".mantine-Paper-root") as HTMLElement;
    expect(await within(card).findByText(/1 rule, revision/)).toBeTruthy();
    expect(within(card).getAllByText("3f2a9c01b7de").length).toBeGreaterThan(0);
    // and when it reported it (statusAt)
    expect(within(card).getByText("applied 1 rule (3f2a9c01), 1 skipped").textContent).toMatch(/\(\d+ min ago\)$/);
    expect(within(card).getByText("Rules it skipped")).toBeTruthy();
    expect(within(card).getByText("r1#2: no fixed IP or lease for 0e:5e:a1:00:00:20 yet")).toBeTruthy();
    expect(within(card).getByRole("link", { name: /Open the access policy/ }).getAttribute("href")).toBe("/policy");
    fireEvent.click(within(card).getByRole("button", { name: "Show its rules" }));
    expect(await within(card).findByText("0e:5e:a1:00:00:10 on Home")).toBeTruthy();
    expect(within(card).getByText("TCP 631, 9100")).toBeTruthy();
  });

  it("says when a router doesn't enforce access rules yet", async () => {
    await renderAt("/devices/r1");
    expect(await screen.findByText("This router doesn't enforce access rules yet")).toBeTruthy();
  });

  it("shows acl as managed by the access policy in the configuration editor", async () => {
    await renderAt("/devices/d1/config");
    fireEvent.click(await screen.findByRole("tab", { name: "JSON" }));
    const note = await screen.findByText(/page: it is read-only here, and saving keeps it as the policy set it/);
    expect(within(note).getByRole("link", { name: "Access policy" }).getAttribute("href")).toBe("/policy");
  });

  it("shows whether the Tailscale API access can write the tailnet policy file", async () => {
    await renderAt("/admin/tailscale");
    expect(await screen.findByText(/Reads it, can't write it: the access policy shows its block for copying/)).toBeTruthy();
  });
});
