// @vitest-environment jsdom
/* The networks editor by itself: the home network's switch (`uplinkLan`) is offered only where the page asks for it. */
import { MantineProvider } from "@mantine/core";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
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

/** Opens the network's form; returns it and what the editor sends. */
async function open(c: PhoneConfig, props: Partial<EditorProps>) {
  const onChange = vi.fn<(c: PhoneConfig) => void>();
  render(
    <MantineProvider>
      <NetworksEditor config={c} onChange={onChange} readOnly={false} router {...props} />
    </MantineProvider>,
  );
  fireEvent.click(screen.getByText("Home"));
  return { form: within(await screen.findByRole("dialog")), onChange };
}

describe("NetworksEditor", { timeout: 60_000 }, () => {
  it("does not offer the home network on an OpenWrt router", async () => {
    const { form } = await open(config({ uplinkLan: true }), {});
    expect(form.getByText("Gateway (router) IP")).toBeTruthy();
    expect(form.getByText(/with "Save to router"/)).toBeTruthy();
    expect(form.queryByRole("switch", { name: HOME })).toBeNull();
    expect(screen.queryByText("home network")).toBeNull();
  });

  it("opens the home network for one network, closed until then", async () => {
    const { form, onChange } = await open(config(), { homeNetwork: true, noun: "Pi", saveLabel: "Save & Apply" });
    expect(form.getByText("Gateway (Pi) IP")).toBeTruthy();
    expect(form.getByText(/with "Save & Apply"/)).toBeTruthy();
    const home = form.getByRole("switch", { name: HOME }) as HTMLInputElement;
    expect(home.checked).toBe(false);
    fireEvent.click(home);
    fireEvent.click(form.getByRole("button", { name: "Apply" }));
    await waitFor(() => expect(onChange).toHaveBeenCalledTimes(1));
    expect(onChange.mock.calls[0]![0].groups[0]!.uplinkLan).toBe(true);
  });

  it("closes it again when the network loses its internet", async () => {
    const { form, onChange } = await open(config({ uplinkLan: true }), { homeNetwork: true });
    expect(screen.getByText("home network")).toBeTruthy();
    fireEvent.click(form.getByRole("switch", { name: "Internet access" }));
    expect(form.queryByRole("switch", { name: HOME })).toBeNull();
    fireEvent.click(form.getByRole("button", { name: "Apply" }));
    await waitFor(() => expect(onChange).toHaveBeenCalledTimes(1));
    expect(onChange.mock.calls[0]![0].groups[0]!).toMatchObject({ internet: false, uplinkLan: false });
  });
});
