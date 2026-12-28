// @vitest-environment jsdom
/* The networks editor by itself: the home network's switch (`uplinkLan`) is offered only where the page asks for it. */
import { MantineProvider } from "@mantine/core";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { type PhoneConfig, readPhoneConfig } from "../../../lib/phoneConfig";
import { installHarness } from "../../../test/harness";
import { NetworksEditor } from "./NetworksEditor";
import type { EditorProps } from "./shared";

installHarness();

const HOME = "May reach the home network";

const config = (group: Record<string, unknown> = {}): PhoneConfig =>
  readPhoneConfig({
    ssid: "WH",
    groups: [{ id: "g1", name: "Home", password: "homepass1", gateway: "10.77.1.1", prefix: 24, dhcpStart: "10.77.1.100", dhcpEnd: "10.77.1.200", ...group }],
  });

/** Shows the editor; returns what it sends. */
function show(c: PhoneConfig, props: Partial<EditorProps>) {
  const onChange = vi.fn<(c: PhoneConfig) => void>();
  render(
    <MantineProvider>
      <NetworksEditor config={c} onChange={onChange} readOnly={false} router {...props} />
    </MantineProvider>,
  );
  return onChange;
}

/** Opens the network's form; returns it and what the editor sends. */
async function open(c: PhoneConfig, props: Partial<EditorProps>) {
  const onChange = show(c, props);
  fireEvent.click(screen.getByText("Home"));
  return { form: within(await screen.findByRole("dialog")), onChange };
}

describe("NetworksEditor", { timeout: 60_000 }, () => {
  it("does not offer the home network on an OpenWrt router", async () => {
    const { form } = await open(config({ uplinkLan: false }), {});
    expect(form.getByText("Gateway (router) IP")).toBeTruthy();
    expect(form.getByText(/with "Save to router"/)).toBeTruthy();
    expect(form.queryByRole("switch", { name: HOME })).toBeNull();
    expect(screen.queryByText("home network")).toBeNull();
  });

  it("closes the home network for one network, open until then", async () => {
    const { form, onChange } = await open(config(), { homeNetwork: true, noun: "Pi", saveLabel: "Save & Apply" });
    expect(form.getByText("Gateway (Pi) IP")).toBeTruthy();
    expect(form.getByText(/with "Save & Apply"/)).toBeTruthy();
    expect(screen.getByText("home network")).toBeTruthy();
    const home = form.getByRole("switch", { name: HOME }) as HTMLInputElement;
    expect(home.checked).toBe(true);
    fireEvent.click(home);
    fireEvent.click(form.getByRole("button", { name: "Apply" }));
    await waitFor(() => expect(onChange).toHaveBeenCalledTimes(1));
    expect(onChange.mock.calls[0]![0].groups[0]!.uplinkLan).toBe(false);
  });

  it("opens a closed one only by saying so", async () => {
    const { form, onChange } = await open(config({ uplinkLan: false }), { homeNetwork: true });
    expect(screen.queryByText("home network")).toBeNull();
    fireEvent.click(form.getByRole("switch", { name: HOME }));
    fireEvent.click(form.getByRole("button", { name: "Apply" }));
    await waitFor(() => expect(onChange).toHaveBeenCalledTimes(1));
    expect(onChange.mock.calls[0]![0].groups[0]!.uplinkLan).toBe(true);
  });

  it("recommends closing it when a network is created", async () => {
    const onChange = show(config(), { homeNetwork: true });
    fireEvent.click(screen.getByRole("button", { name: "Add network" }));
    const form = within(await screen.findByRole("dialog"));
    expect(form.getByText(/this network is for guests/)).toBeTruthy();
    fireEvent.click(form.getByRole("switch", { name: HOME }));
    expect(form.queryByText(/this network is for guests/)).toBeNull();
    fireEvent.click(form.getByRole("switch", { name: HOME }));
    fireEvent.click(form.getByRole("button", { name: "Add network" }));
    await waitFor(() => expect(onChange).toHaveBeenCalledTimes(1));
    expect(onChange.mock.calls[0]![0].groups[1]!.uplinkLan).toBe(true);
  });

  it("lists cards on a narrow screen of the device's own page, and only there", () => {
    const wide = window.matchMedia;
    Object.defineProperty(window, "matchMedia", { writable: true, value: (query: string) => ({ ...wide(query), matches: query.includes("max-width: 47.99em") }) });
    try {
      show(config(), { homeNetwork: true, ownPage: true });
      expect(screen.queryByRole("table")).toBeNull();
      for (const text of ["Home", "Subnet", "10.77.1.0/24", "home network"]) expect(screen.getByText(text)).toBeTruthy();
      cleanup();
      show(config(), {});
      expect(screen.getByRole("table")).toBeTruthy();
    } finally {
      Object.defineProperty(window, "matchMedia", { writable: true, value: wide });
    }
  });
});
