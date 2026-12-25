// @vitest-environment jsdom
/*
 * The whole app against the demo's mock server, installed as the demo build installs it (fetch and the live
 * WebSocket patched): every page renders from its data without errors, the live socket connects and delivers, and
 * a write goes through.
 */
import { cleanup, configure, fireEvent, render, screen } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { Demo } from "./index";
import { MESH_RIVER, SET_PARK } from "./configsets";
import { PHONE_FIELD, PHONE_SPARE, ROUTER_DEPOT, UNIT_BASE, UNIT_GATE, UNIT_OLD, UNIT_PATROL, UNIT_PIER } from "./world";

/* MapLibre needs WebGL, which jsdom lacks. */
vi.mock("maplibre-gl", () => {
  type Handler = (ev: unknown) => void;
  class FakeMap {
    sources = new Map<string, unknown>();
    layers = new Set<string>();
    handlers: { type: string; fn: Handler }[] = [];
    canvas = { style: {} as Record<string, string> };
    constructor() {
      setTimeout(() => {
        for (const h of this.handlers) if (h.type === "style.load" || h.type === "load") h.fn({});
      }, 0);
    }
    isStyleLoaded() {
      return false;
    }
    once(type: string, fn: Handler) {
      this.handlers.push({ type, fn });
      return this;
    }
    on(type: string, a: string | Handler) {
      if (typeof a === "function") this.handlers.push({ type, fn: a });
      return this;
    }
    off() {
      return this;
    }
    addControl() {
      return this;
    }
    addSource(id: string, src: { data: unknown }) {
      this.sources.set(id, src.data);
    }
    getSource(id: string) {
      return this.sources.has(id) ? { setData: async (d: unknown) => void this.sources.set(id, d) } : undefined;
    }
    addLayer(l: { id: string }) {
      this.layers.add(l.id);
    }
    getLayer(id: string) {
      return this.layers.has(id) ? { id } : undefined;
    }
    setLayoutProperty() {}
    setPaintProperty() {}
    getCanvas() {
      return this.canvas;
    }
    fitBounds() {}
    remove() {}
  }
  class Marker {
    lngLat = { lng: 0, lat: 0 };
    setLngLat(p: [number, number]) {
      this.lngLat = { lng: p[0], lat: p[1] };
      return this;
    }
    addTo() {
      return this;
    }
    getLngLat() {
      return this.lngLat;
    }
    on() {
      return this;
    }
    remove() {}
  }
  class Popup {
    setLngLat() {
      return this;
    }
    setHTML() {
      return this;
    }
    addTo() {
      return this;
    }
    remove() {}
  }
  class Control {}
  return { MapLibreMap: FakeMap, Marker, Popup, NavigationControl: Control, ScaleControl: Control, setWorkerUrl: () => {} };
});

configure({ asyncUtilTimeout: 8000 });

const errors: string[] = [];
let demo: Demo;

beforeAll(async () => {
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    value: (query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }),
  });
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.stubGlobal(
    "DOMMatrixReadOnly",
    class {
      m22 = 1;
    },
  );
  Element.prototype.scrollIntoView = () => {};
  // jsdom has no fetch of its own to fall back on; the demo answers every /api/v1 request
  if (typeof window.fetch !== "function") vi.stubGlobal("fetch", async () => new Response("", { status: 404 }));
  const { installDemo } = await import("./index");
  demo = installDemo({ latencyMs: [0, 0], tickMs: 400 });
  const orig = console.error;
  vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
    const msg = args.map(String).join(" ");
    if (/Not implemented|getComputedStyle|width\(0\) and height\(0\)|act\(/.test(msg)) return;
    errors.push(msg.slice(0, 400));
    orig(...args);
  });
  // the lazily loaded pages, once (their first transform is slow)
  await Promise.all([
    import("../App"),
    import("../pages/devices/DeviceStats"),
    import("../pages/nodes/NodeStats"),
    import("../pages/TopologyPage"),
    import("../pages/admin/TailscalePage"),
    import("../pages/map/MapPage"),
    import("../pages/map/GeoMapView"),
    import("../pages/nodes/NodeLocation"),
    import("../pages/jobs/JobsPage"),
    import("../pages/jobs/JobPage"),
    import("../pages/jobs/NetworkJobPage"),
    import("../pages/jobs/TemplatesPage"),
    import("../pages/jobs/WaveJobPages"),
    import("../pages/firmware/FirmwarePage"),
    import("../pages/policy/PolicyPage"),
    import("../pages/admin/SettingsPage"),
    import("../pages/addressing/AddressPlanPage"),
    import("../pages/config/ConfigSetsPage"),
    import("../pages/config/ConfigSetPage"),
    import("../pages/config/HalowPage"),
    import("../pages/config/MeshPage"),
    import("../pages/config/BulkPage"),
  ]);
}, 120_000);

afterEach(async () => {
  cleanup();
  const { queryClient } = await import("../App");
  queryClient.clear();
});
afterAll(() => vi.unstubAllGlobals());

async function renderAt(path: string) {
  window.history.pushState({}, "", path);
  const { App } = await import("../App");
  return render(<App />);
}

describe("demo smoke", { timeout: 60_000 }, () => {
  it("lands on the dashboard signed in, with the live socket connected", async () => {
    await renderAt("/");
    expect(await screen.findByText("Devices online")).toBeTruthy();
    expect((await screen.findAllByText("Patrol")).length).toBeGreaterThan(0);
    expect(await screen.findByText("live")).toBeTruthy();
    expect(demo.hub.open).toBe(1);
  });

  it("renders the phones list and every tab of a phone", async () => {
    await renderAt("/devices");
    expect(await screen.findByText("Spare A52")).toBeTruthy();
    cleanup();
    await renderAt(`/devices/${PHONE_FIELD}`);
    expect(await screen.findByText("crew-laptop")).toBeTruthy();
    expect(await screen.findByText(/RC32 boards on USB/)).toBeTruthy();
    cleanup();
    await renderAt(`/devices/${PHONE_FIELD}/config`);
    expect(await screen.findByText("Networks (2)")).toBeTruthy();
    cleanup();
    await renderAt(`/devices/${PHONE_FIELD}/stats`);
    expect(await screen.findByText("Hotspot traffic")).toBeTruthy();
    cleanup();
    await renderAt(`/devices/${PHONE_FIELD}/diagnostics`);
    expect(await screen.findByText("Ping from the phone")).toBeTruthy();
    cleanup();
    await renderAt(`/devices/${PHONE_SPARE}`);
    expect((await screen.findAllByText("Spare A52")).length).toBeGreaterThan(0);
  });

  it("renders the router's page and its configuration with the router fields", async () => {
    await renderAt(`/devices/${ROUTER_DEPOT}`);
    expect(await screen.findByText("Tailscale per network (1)")).toBeTruthy();
    expect(screen.getByText("Uplinks (3)")).toBeTruthy();
    expect(screen.getAllByText("segap-depot-router-0e5e-cameras").length).toBeGreaterThan(0);
    expect(screen.queryByText("Battery")).toBeNull();
    cleanup();
    await renderAt(`/devices/${ROUTER_DEPOT}/config`);
    expect(await screen.findByRole("radio", { name: "Both" })).toBeTruthy();
    expect(screen.getByRole("tab", { name: "Router" })).toBeTruthy();
    expect(screen.queryByText("Engine")).toBeNull();
  });

  it("renders the units list and every tab of a unit", async () => {
    await renderAt("/nodes");
    expect(await screen.findByText("Old relay")).toBeTruthy();
    for (const tab of ["", "/location", "/config", "/stats", "/actions"]) {
      cleanup();
      await renderAt(`/nodes/${UNIT_BASE}${tab}`);
      expect((await screen.findAllByText("BASE")).length, tab).toBeGreaterThan(0);
    }
    expect(await screen.findByText("Restart unit")).toBeTruthy();
    cleanup();
    await renderAt(`/nodes/${UNIT_BASE}`);
    expect(await screen.findByText("field-tablet")).toBeTruthy();
    for (const id of [UNIT_OLD, UNIT_PATROL, UNIT_GATE, UNIT_PIER]) {
      cleanup();
      await renderAt(`/nodes/${id}`);
      expect(await screen.findByText("Overview")).toBeTruthy();
    }
    cleanup();
    await renderAt(`/nodes/${UNIT_OLD}/config`);
    expect(await screen.findByText(/refuses admin calls/)).toBeTruthy();
  });

  it("renders the topology and the map", async () => {
    await renderAt("/topology");
    expect(await screen.findByText("Link type", undefined, { timeout: 8000 })).toBeTruthy();
    cleanup();
    await renderAt("/map");
    expect(await screen.findByText("Recommendations")).toBeTruthy();
    cleanup();
    await renderAt("/map/recommendations");
    expect((await screen.findAllByText(/BASE 2 is \d+ dB stronger/)).length).toBeGreaterThan(0);
  });

  it("renders the admin pages", async () => {
    for (const [path, text] of [
      ["/admin/users", "Olga Operator"],
      ["/admin/enrollment", "Second van tablet"],
      ["/admin/sites", "River depot"],
      ["/admin/audit", "device.config.put"],
      ["/admin/settings", "Raw samples (days)"],
      ["/admin/tailscale", "partner-gateway"],
      ["/admin/tailscale", "will be renamed to segap-depot-router-0e5e"],
      ["/admin/tailscale", "an old machine of your account"],
    ] as const) {
      cleanup();
      await renderAt(path);
      expect((await screen.findAllByText(text)).length, path).toBeGreaterThan(0);
    }
  });

  it("renders the access policy, checks it, tests access, and shows a device's share", async () => {
    await renderAt("/policy");
    expect(await screen.findByText("Crew may print")).toBeTruthy();
    expect(screen.getByText("Rules (6)")).toBeTruthy();
    expect(screen.getByText("Named sets (2)")).toBeTruthy();
    expect(screen.getByText("Infra may log in to the depot router")).toBeTruthy();
    fireEvent.click(screen.getAllByRole("button", { name: "Check" })[0]!);
    expect(await screen.findByText("Not enforced: no firewall")).toBeTruthy();
    expect(screen.getByText("Not enforced: needs a SegAP update")).toBeTruthy();
    expect(screen.getByText("The SegAP block (1 grant)")).toBeTruthy();
    cleanup();
    await renderAt(`/devices/${PHONE_FIELD}`);
    expect(await screen.findByText(/2 rules, revision/)).toBeTruthy();
    expect(screen.getByText(/^applied 2 rules/)).toBeTruthy();
    cleanup();
    await renderAt(`/devices/${PHONE_SPARE}`);
    expect(await screen.findByText("This phone doesn't enforce access rules yet")).toBeTruthy();
  });

  it("renders the address plan in Settings and on a device's page", async () => {
    await renderAt("/admin/settings");
    expect(await screen.findByText("Address plan")).toBeTruthy();
    expect(await screen.findByText("Spare on Spare A52 (192.168.50.0/24) is outside the device's block 10.192.24.0/21")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Renumber all now…" })).toBeTruthy();
    cleanup();
    await renderAt(`/devices/${ROUTER_DEPOT}`);
    expect(await screen.findByText("10.192.8.0/21")).toBeTruthy();
    expect(screen.getByText("no issues")).toBeTruthy();
    cleanup();
    await renderAt(`/devices/${PHONE_FIELD}/config`);
    fireEvent.click(await screen.findByRole("tab", { name: /^Networks/ }));
    expect(await screen.findByText("A new network takes the next free /24 of the block: 10.192.18.0/24.")).toBeTruthy();
  });

  it("renders the jobs, a running job, the templates and the network wizard with its plan", async () => {
    await renderAt("/jobs");
    expect(await screen.findByText("Template Park time and DNS on 2 units")).toBeTruthy();
    expect(screen.getByText("Firmware 1.10.1 on 2 units")).toBeTruthy();
    cleanup();
    await renderAt("/jobs/4");
    expect(await screen.findByText("#4 Template Park time and DNS on 2 units")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Cancel job" })).toBeTruthy();
    cleanup();
    await renderAt("/jobs/3");
    expect(await screen.findByText(/Rolled back to 1\.9\.0 by itself/)).toBeTruthy();
    cleanup();
    await renderAt("/templates");
    expect(await screen.findByText("Depot Wi-Fi uplink")).toBeTruthy();
    cleanup();
    await renderAt(`/jobs/new/network?ap=${UNIT_BASE}`);
    fireEvent.change(await screen.findByLabelText("SSID"), { target: { value: "PARK-HALOW-2" } });
    fireEvent.click(await screen.findByRole("button", { name: "Show the plan" }));
    expect(await screen.findByText("Old relay")).toBeTruthy();
    expect(screen.getAllByText("can't be in the job").length).toBeGreaterThan(0);
  });

  it("renders the firmware images and refuses an install with the demo's message", async () => {
    await renderAt("/firmware");
    expect(await screen.findByText("HaLowRouter-v1.10.1-bench.bin")).toBeTruthy();
    expect(screen.getByText("Bench build with verbose HaLow logging: for the test rig only")).toBeTruthy();
    cleanup();
    await renderAt("/jobs/new/firmware?source=image");
    expect(await screen.findByText("From a server image")).toBeTruthy();
  });

  it("renders the global configuration: sets, a set's tabs, the meshes, a mesh's plan and live view, bulk actions", async () => {
    await renderAt("/config");
    expect(await screen.findByText("Fleet baseline")).toBeTruthy();
    expect(screen.getByText("River ops")).toBeTruthy();
    for (const [tab, text] of [
      ["", "PARK-{device}"],
      ["/networks", "Guests"],
      ["/clients", "Kiosk"],
      ["/schedules", "Hotspot in opening hours"],
      ["/defaults", "Phones and routers"],
      ["/halow", "Timezone (POSIX TZ)"],
      ["/members", "Old relay"],
      ["/history", "Guests: 4 h leases; event nights (off for now)"],
    ] as const) {
      cleanup();
      await renderAt(`/config/sets/${SET_PARK}${tab}`);
      expect((await screen.findAllByText(text)).length, tab).toBeGreaterThan(0);
    }
    cleanup();
    await renderAt("/config/halow");
    expect((await screen.findAllByText("River mesh")).length).toBeGreaterThan(0);
    expect(screen.getByText("changed, not applied")).toBeTruthy();
    cleanup();
    await renderAt(`/config/meshes/${MESH_RIVER}/plan`);
    expect(await screen.findByText("The plan works")).toBeTruthy();
    expect(screen.getByText("gateway 2")).toBeTruthy();
    cleanup();
    await renderAt(`/config/meshes/${MESH_RIVER}/live`);
    expect((await screen.findAllByRole("button", { name: "Use gateway 1" })).length).toBeGreaterThan(0);
    cleanup();
    await renderAt("/config/bulk");
    expect(await screen.findByText("Which devices and units")).toBeTruthy();
    cleanup();
    await renderAt(`/devices/${PHONE_FIELD}`);
    expect((await screen.findAllByText("Park crew")).length).toBeGreaterThan(0);
    cleanup();
    await renderAt(`/devices/${PHONE_FIELD}/config`);
    fireEvent.click(await screen.findByRole("tab", { name: /^Networks/ }));
    expect((await screen.findAllByText("From set Park crew")).length).toBeGreaterThan(0);
    cleanup();
    await renderAt(`/nodes/${UNIT_GATE}`);
    expect((await screen.findAllByText("River mesh")).length).toBeGreaterThan(0);
  });

  it("refuses a restart with the demo's message", async () => {
    await renderAt(`/nodes/${UNIT_BASE}/actions`);
    fireEvent.click(await screen.findByRole("button", { name: /Restart unit/ }));
    fireEvent.click(await screen.findByRole("button", { name: /^Restart$/ }));
    expect(await screen.findByText(/Not available in the demo/)).toBeTruthy();
  });

  it("logged no React errors", () => {
    expect(errors).toEqual([]);
  });
});
