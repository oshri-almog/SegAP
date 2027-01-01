// @vitest-environment jsdom
/* Changing the settings: the draft, Save & Apply, what is kept, what goes back, and lost answers in between. */
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { SECRET_MASK as REAL_MASK } from "../../shared/dist/api.js";
import { SECRET_MASK } from "./shared";
import { gone, group, installHarness, press, saveAndApply } from "./test/harness";

const h = installHarness();

/** Opens Guests, switches its home network on, applies the form. */
async function openHomeForGuests() {
  fireEvent.click(await screen.findByText("Guests"));
  const form = within(await screen.findByRole("dialog"));
  fireEvent.click(form.getByRole("switch", { name: "May reach the home network" }));
  fireEvent.click(form.getByRole("button", { name: "Done" }));
}
/** Without the page's own refreshes. */
const steps = () => h.calls.filter((c) => ["rpc/validate", "rpc/apply", "keep", "rpc/rollback"].includes(c));
const kept = () => screen.findByText(/^Checking the Pi's connection/);

describe("changing the settings", { timeout: 120_000 }, () => {
  it("has the mask of the real package", () => {
    expect(SECRET_MASK).toBe(REAL_MASK);
  });

  it("shows what changes, applies it with the revision, and keeps it; the masked passwords stay", async () => {
    await h.open("normal", "networks");
    await openHomeForGuests();
    await press("Save & Apply");
    expect(await screen.findByText("May reach the home network: off → on")).toBeTruthy();
    expect(steps()).toEqual(["rpc/validate"]);
    await press("Apply");
    await kept();
    expect(steps()).toEqual(["rpc/validate", "rpc/apply", "keep"]);
    const applied = h.bodies[h.calls.indexOf("rpc/apply")]!;
    expect(applied).toMatchObject({ baseRev: "1" });
    expect(applied).not.toHaveProperty("platform");
    expect(group(h, "g2")).toMatchObject({ uplinkLan: true, password: "guests-mock-1234" });
    await waitFor(() => expect(screen.queryByRole("button", { name: "Save & Apply" })).toBeNull());
    h.ahead += 61;
    await gone(/^Checking the Pi's connection/);
    expect(await screen.findByText("Saved. The Pi uses the new settings.")).toBeTruthy();
  });

  it.each([
    ["the request to keep it is lost", { keep: "request" }],
    ["it was kept, but the answer is lost", { keep: "answer" }],
    ["it was applied, but the answer is lost", { "rpc/apply": "answer" }],
  ] as const)("keeps a good change when %s", async (_, requests) => {
    await h.open("normal", "networks");
    await openHomeForGuests();
    h.broken = { ...requests };
    await saveAndApply();
    await kept();
    expect(steps().filter((c) => c === "rpc/apply")).toHaveLength(1);
    expect(group(h, "g2")["uplinkLan"]).toBe(true);
  });

  it("waits when the Pi can't answer for a moment after a change", async () => {
    await h.open("normal", "networks");
    await openHomeForGuests();
    const handle = h.pi.handle;
    let refused = 0;
    h.pi = {
      ...h.pi,
      handle: (method, path, body, by) => {
        if (h.calls.includes("rpc/apply") && !path.endsWith("/apply") && refused < 2) {
          refused++;
          return { status: 503, body: { error: "SegAP can't check the password: its root helper doesn't answer (service segap-root).", code: "helper" } };
        }
        return handle(method, path, body, by);
      },
    };
    await saveAndApply();
    await kept();
    expect(refused).toBe(2);
    expect(steps()).toEqual(["rpc/validate", "rpc/apply", "keep"]);
  });

  it("changes networks also while the Pi can't say which radios it has", async () => {
    await h.open("normal", "status");
    const handle = h.pi.handle;
    h.pi = { ...h.pi, handle: (m, path, body, by) => (path.endsWith("/platform_get") ? { status: 400, body: { error: "iw: timeout" } } : handle(m, path, body, by)) };
    fireEvent.click(await screen.findByText("Networks", { selector: ".mantine-NavLink-label" }));
    await openHomeForGuests();
    await saveAndApply();
    await kept();
    expect(h.bodies[h.calls.indexOf("rpc/apply")]).not.toHaveProperty("platform");
    expect(group(h, "g2")["uplinkLan"]).toBe(true);
  });

  it("says that everybody loses the Wi-Fi when a network is switched off", async () => {
    await h.open("normal", "networks");
    fireEvent.click(await screen.findByRole("switch", { name: "Switch Guests" }));
    await press("Save & Apply");
    expect(await screen.findByText(/^All devices lose the Wi-Fi for a few seconds/)).toBeTruthy();
  });

  it("says so when the change did not reach the Pi, and saves at the next try", async () => {
    await h.open("normal", "networks");
    await openHomeForGuests();
    h.broken = { "rpc/apply": "request" };
    await saveAndApply();
    expect(await screen.findByText(/the Pi still has the old settings/)).toBeTruthy();
    expect(group(h, "g2")["uplinkLan"]).toBe(false);
    await saveAndApply();
    await kept();
    expect(group(h, "g2")["uplinkLan"]).toBe(true);
  });

  it("offers the choice when the settings changed meanwhile: load the new ones", async () => {
    await h.open("conflict", "networks");
    await openHomeForGuests();
    await saveAndApply();
    expect(await screen.findByText("The settings changed meanwhile")).toBeTruthy();
    expect(group(h, "g2")["uplinkLan"]).toBe(false);
    await press("Load the new settings");
    await waitFor(() => expect(screen.queryByRole("button", { name: "Save & Apply" })).toBeNull());
    expect(h.pi.stored()["ssid"]).toBe("Changed-by-server");
  });

  it("or keep mine, after showing what that replaces", async () => {
    await h.open("conflict", "networks");
    await openHomeForGuests();
    await saveAndApply();
    await press("Keep mine");
    expect(await screen.findByText('Name: "Changed-by-server" → "SegAP-Pi"')).toBeTruthy();
    await press("Apply");
    await kept();
    expect(h.pi.stored()["ssid"]).toBe("SegAP-Pi");
  });

  it("does not keep a change that runs with an error: Roll back brings the edits back, Keep keeps", async () => {
    await h.open("unsure", "networks");
    await openHomeForGuests();
    await saveAndApply();
    expect(await screen.findByText(/^The old settings come back in/)).toBeTruthy();
    expect(screen.getByText(/its network interface disappeared/)).toBeTruthy();
    expect(steps()).toEqual(["rpc/validate", "rpc/apply"]);
    expect(screen.queryByRole("button", { name: "Save & Apply" })).toBeNull();
    await press("Roll back now");
    await screen.findByRole("button", { name: "Save & Apply" });
    expect(group(h, "g2")["uplinkLan"]).toBe(false);
    await saveAndApply();
    await press("Keep");
    await waitFor(() => expect(steps().at(-1)).toBe("keep"));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Save & Apply" })).toBeNull());
    expect(group(h, "g2")["uplinkLan"]).toBe(true);
  });

  it("says why the connection check undid a change", async () => {
    await h.open("undone", "networks");
    await openHomeForGuests();
    await saveAndApply();
    await kept();
    h.ahead += 10;
    expect(await screen.findByText("The last change was undone")).toBeTruthy();
    expect(screen.queryByText(/^Saved/)).toBeNull();
    expect(group(h, "g2")["uplinkLan"]).toBe(false);
  });

  it("shows why the Pi refused or failed", async () => {
    await h.open("refused", "networks");
    await openHomeForGuests();
    await saveAndApply();
    expect(await screen.findByText(/Apply failed \(the previous config is back\)/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Save & Apply" })).toBeTruthy();
  });

  it("sends a new country with the settings", async () => {
    await h.open("normal", "wifi");
    fireEvent.click(await screen.findByRole("combobox", { name: "Country" }));
    fireEvent.click(await screen.findByText("Austria (AT)"));
    await press("Save & Apply");
    expect(await screen.findByText("Country: Germany → Austria")).toBeTruthy();
    expect(screen.getByText(/two and a half minutes/)).toBeTruthy();
    await press("Apply");
    await kept();
    expect(h.pi.platform().country).toBe("AT");
  });
});
