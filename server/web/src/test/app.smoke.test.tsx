// @vitest-environment jsdom
/*
 * Render smoke tests: the whole app against a mocked API (fixtures.ts), one route at a time. They catch runtime
 * errors (bad props, missing providers, crashes on real data shapes) that typechecking can't.
 */
import { profileOptions } from "../components/hotspotActions";
import { cleanup, configure, fireEvent, render, screen, within } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { respond } from "./fixtures";

/* MapLibre needs WebGL, which jsdom lacks: a stand-in that records what the pages do with the map. */
const ml = vi.hoisted(() => ({
  maps: [] as {
    sources: Map<string, unknown>;
    layers: Set<string>;
    /** Layer id → its last "visibility" layout value. */
    visibility: Map<string, string>;
    fire: (type: string, ev?: unknown) => void;
  }[],
  markers: 0,
  fits: 0,
}));

vi.mock("maplibre-gl", () => {
  type Handler = (ev: unknown) => void;
  class FakeMap {
    sources = new Map<string, unknown>();
    layers = new Set<string>();
    visibility = new Map<string, string>();
    handlers: { type: string; layer?: string; fn: Handler }[] = [];
    canvas = { style: {} as Record<string, string> };
    constructor() {
      ml.maps.push(this);
      setTimeout(() => {
        this.fire("style.load");
        this.fire("load");
      }, 0);
    }
    isStyleLoaded() {
      return false;
    }
    once(type: string, fn: Handler) {
      this.handlers.push({ type, fn });
      return this;
    }
    fire(type: string, ev: unknown = {}) {
      for (const h of this.handlers) if (h.type === type && !h.layer) h.fn(ev);
    }
    on(type: string, a: string | Handler, b?: Handler) {
      if (typeof a === "function") this.handlers.push({ type, fn: a });
      else if (b) this.handlers.push({ type, layer: a, fn: b });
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
    setLayoutProperty(id: string, prop: string, value: string) {
      if (prop === "visibility") this.visibility.set(id, value);
    }
    setPaintProperty() {}
    getCanvas() {
      return this.canvas;
    }
    fitBounds() {
      ml.fits++;
    }
    remove() {}
  }
  class Marker {
    lngLat = { lng: 0, lat: 0 };
    setLngLat(p: [number, number]) {
      this.lngLat = { lng: p[0], lat: p[1] };
      return this;
    }
    addTo() {
      ml.markers++;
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

// jsdom renders slowly; the first test also loads every module.
configure({ asyncUtilTimeout: 8000 });

const errors: string[] = [];

/** Non-GET requests the app made, and how the mock answers them. */
const sent: { method: string; url: string; headers: Record<string, string>; body: unknown }[] = [];
let answerWrite: (method: string, url: string) => { status: number; body: unknown } = () => ({ status: 200, body: {} });

beforeAll(() => {
  // What jsdom lacks and Mantine / React Flow use.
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
  class RO {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  vi.stubGlobal("ResizeObserver", RO);
  class DOMMatrixRO {
    m22 = 1;
    constructor() {}
  }
  vi.stubGlobal("DOMMatrixReadOnly", DOMMatrixRO);
  Element.prototype.scrollIntoView = () => {};
  vi.stubGlobal(
    "WebSocket",
    class {
      static OPEN = 1;
      readyState = 0;
      onopen: (() => void) | null = null;
      onclose: (() => void) | null = null;
      onmessage: (() => void) | null = null;
      onerror: (() => void) | null = null;
      send() {}
      close() {}
    },
  );
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      if (method !== "GET") {
        sent.push({ method, url: String(input), headers: (init?.headers ?? {}) as Record<string, string>, body: init?.body ? JSON.parse(String(init.body)) : undefined });
        const w = answerWrite(method, String(input));
        return new Response(JSON.stringify(w.body), { status: w.status, headers: { "Content-Type": "application/json" } });
      }
      const r = respond(method, String(input));
      return new Response(JSON.stringify(r.body), { status: r.status, headers: { "Content-Type": "application/json" } });
    }),
  );
  const orig = console.error;
  vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
    const msg = args.map(String).join(" ");
    // jsdom can't lay out or compute styles; those messages are not app bugs.
    if (/Not implemented|getComputedStyle|width\(0\) and height\(0\)|act\(/.test(msg)) return;
    errors.push(msg.slice(0, 400));
    orig(...args);
  });
});

// Load the lazily imported pages once up front (the first transform of recharts and React Flow is slow).
beforeAll(async () => {
  await Promise.all([
    import("../App"),
    import("../pages/devices/DeviceStats"),
    import("../pages/nodes/NodeStats"),
    import("../pages/TopologyPage"),
    import("../pages/admin/EnrollmentPage"),
    import("../pages/admin/TailscalePage"),
    import("../pages/map/MapPage"),
    import("../pages/map/GeoMapView"),
    import("../pages/nodes/NodeLocation"),
  ]);
}, 120_000);

afterEach(() => cleanup());
afterAll(() => vi.unstubAllGlobals());

async function renderAt(path: string) {
  window.history.pushState({}, "", path);
  const { App } = await import("../App");
  return render(<App />);
}

/** Opens [select] and picks the option [name] of its own list. */
async function pick(select: HTMLElement, name: string) {
  fireEvent.click(select);
  const find = () => [...(document.getElementById(select.getAttribute("aria-controls") ?? "")?.querySelectorAll<HTMLElement>('[role="option"]') ?? [])].find((o) => o.textContent === name);
  await vi.waitFor(() => expect(find()).toBeTruthy());
  fireEvent.click(find()!);
}

describe("app smoke", { timeout: 60_000 }, () => {
  it("renders the dashboard", async () => {
    await renderAt("/");
    expect(await screen.findByText("Devices online")).toBeTruthy();
    expect(await screen.findAllByText("remote-1")).not.toHaveLength(0);
    expect(await screen.findByText("Changed groups[g2].password")).toBeTruthy();
  });

  it("renders the phones list", async () => {
    await renderAt("/devices");
    expect(await screen.findByText("Spare A52")).toBeTruthy();
    expect(screen.getAllByText("Field S10").length).toBeGreaterThan(0);
  });

  it("renders a phone's overview", async () => {
    await renderAt("/devices/d1");
    expect(await screen.findByText("printer")).toBeTruthy();
    expect(await screen.findByText(/RC32 boards on USB/)).toBeTruthy();
    expect((await screen.findAllByText("Guest")).length).toBeGreaterThan(0);
  });

  it("renders a phone's configuration editors", async () => {
    await renderAt("/devices/d1/config");
    expect(await screen.findByText("Wi-Fi name (SSID)")).toBeTruthy();
    expect(screen.getByText("Networks (2)")).toBeTruthy();
    expect(screen.getByText("USB links (1)")).toBeTruthy();
  });

  it("renders a phone's statistics and diagnostics", async () => {
    await renderAt("/devices/d1/stats");
    expect(await screen.findByText("Hotspot traffic")).toBeTruthy();
    cleanup();
    await renderAt("/devices/d1/diagnostics");
    expect(await screen.findByText("Ping from the phone")).toBeTruthy();
  });

  it("renders the units list and a unit", async () => {
    await renderAt("/nodes");
    expect(await screen.findByText("remote-1")).toBeTruthy();
    cleanup();
    await renderAt("/nodes/n1");
    expect(await screen.findByText("rc32-dd60")).toBeTruthy();
    expect(await screen.findByText("laptop")).toBeTruthy();
  });

  it("renders a unit's configuration and actions, and a read-only unit", async () => {
    await renderAt("/nodes/n1/config");
    // the settings form first (the firmware's fields), the whole JSON under Advanced
    expect(await screen.findByLabelText("HaLow SSID")).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: "Advanced (JSON)" }));
    expect(await screen.findByText(/whole configuration/)).toBeTruthy();
    cleanup();
    await renderAt("/nodes/n1/actions");
    expect(await screen.findByText("Restart unit")).toBeTruthy();
    cleanup();
    await renderAt("/nodes/n2");
    expect(await screen.findByText("Read-only unit")).toBeTruthy();
  });

  it("renders the topology", async () => {
    await renderAt("/topology");
    expect(await screen.findByText("Link type", undefined, { timeout: 5000 })).toBeTruthy();
  });

  it("renders the admin pages", async () => {
    await renderAt("/admin/users");
    expect(await screen.findByText("Olga")).toBeTruthy();
    cleanup();
    await renderAt("/admin/enrollment");
    expect(await screen.findByText("waiting")).toBeTruthy();
    cleanup();
    await renderAt("/admin/sites");
    expect(await screen.findByText("North field")).toBeTruthy();
    cleanup();
    await renderAt("/admin/audit");
    const table = await screen.findByText("device.config.put");
    expect(within(table.closest("table")!).getByText("admin")).toBeTruthy();
    cleanup();
    await renderAt("/admin/settings");
    expect(await screen.findByText("Raw samples (days)")).toBeTruthy();
    cleanup();
    await renderAt("/admin/tailscale");
    // "This server": the card's title and the badge on the server's own row of the machines
    expect((await screen.findAllByText("This server")).length).toBeGreaterThan(0);
    expect(await screen.findByText("Connected")).toBeTruthy();
    expect(await screen.findByText("car-headunit")).toBeTruthy();
  });

  it("saves a config edit with its base revision and shows a 409 as 'changed on the phone'", async () => {
    answerWrite = () => ({ status: 409, body: { error: { code: "conflict", message: "changed", details: { rev: "beefbeefbeef" } } } });
    await renderAt("/devices/d1/config");
    const ssid = (await screen.findByLabelText("Wi-Fi name (SSID)")) as HTMLInputElement;
    expect(ssid.value).toBe("WH");
    fireEvent.change(ssid, { target: { value: "WH-NEW" } });
    expect(await screen.findByText("Unsaved changes")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Review and save/ }));
    fireEvent.click(await screen.findByRole("button", { name: /Save to phone/ }));
    expect(await screen.findByText("Changed on the phone, reload")).toBeTruthy();
    const put = sent.find((r) => r.method === "PUT")!;
    expect(put.url).toBe("/api/v1/devices/d1/config");
    expect(put.headers["x-requested-with"]).toBe("segap-ui");
    const body = put.body as { baseRev: string; config: { ssid: string; profiles: { id: string; ssid: string }[]; groups: { password: string }[] } };
    expect(body.baseRev).toBe("9f2c00112233445566778899");
    expect(body.config.ssid).toBe("WH-NEW");
    // The profile in use carries the edit too; hidden passwords go back masked ("unchanged").
    expect(body.config.profiles.find((x) => x.id === "p1")!.ssid).toBe("WH-NEW");
    expect(body.config.groups[0]!.password).toBe("••••••");
    answerWrite = () => ({ status: 200, body: {} });
  });

  it("says when a save still needs Apply now, and applies on request", async () => {
    sent.length = 0;
    answerWrite = (method, url) =>
      method === "PUT" ? { status: 200, body: { rev: "new0rev00000", applied: false } } : url.endsWith("/hotspot") ? { status: 200, body: { state: "RUNNING" } } : { status: 200, body: {} };
    await renderAt("/devices/d1/config");
    const ssid = (await screen.findByLabelText("Wi-Fi name (SSID)")) as HTMLInputElement;
    fireEvent.change(ssid, { target: { value: "WH-2" } });
    fireEvent.click(await screen.findByRole("button", { name: /Review and save/ }));
    fireEvent.click(await screen.findByRole("button", { name: /Save to phone/ }));
    expect(await screen.findByText("Saved, not applied yet")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Apply now/ }));
    // The confirm dialog: its own "Apply now" button.
    const dialog = await screen.findByRole("dialog", { name: /Apply the changes now/ });
    fireEvent.click(within(dialog).getByRole("button", { name: "Apply now" }));
    await vi.waitFor(() => expect(sent.some((r) => r.url === "/api/v1/devices/d1/hotspot")).toBe(true));
    expect(sent.find((r) => r.url === "/api/v1/devices/d1/hotspot")!.body).toEqual({ action: "start" });
    answerWrite = () => ({ status: 200, body: {} });
  });

  it("starts and stops a hotspot and picks its profile from the Dashboard and the Devices list", async () => {
    for (const path of ["/", "/devices"]) {
      sent.length = 0;
      answerWrite = (_m, url) => ({ status: 200, body: url.endsWith("/hotspot") ? { state: "STOPPED" } : {} });
      const view = await renderAt(path);
      fireEvent.click(await screen.findByRole("button", { name: "Stop the hotspot of Field S10" }));
      const stop = await screen.findByRole("dialog", { name: "Stop the hotspot of Field S10?" });
      fireEvent.click(within(stop).getByRole("button", { name: "Stop hotspot" }));
      await vi.waitFor(() => expect(sent.find((r) => r.url === "/api/v1/devices/d1/hotspot")?.body).toEqual({ action: "stop" }));

      const select = screen.getByRole("combobox", { name: "Profile of Field S10" }) as HTMLInputElement;
      expect(select.value).toBe("Default");
      await pick(select, "Field");
      const use = await screen.findByRole("dialog", { name: /use profile "Field"/ });
      fireEvent.click(within(use).getByRole("button", { name: "Use this profile" }));
      await vi.waitFor(() => expect(sent.find((r) => r.url === "/api/v1/devices/d1/profile")?.body).toEqual({ profileId: "p2" }));
      // offline: both wait for the device
      expect((screen.getByRole("button", { name: "Start the hotspot of Spare A52" }) as HTMLButtonElement).disabled).toBe(true);
      expect((screen.getByRole("combobox", { name: "Profile of Spare A52" }) as HTMLInputElement).disabled).toBe(true);
      view?.unmount?.();
    }
    answerWrite = () => ({ status: 200, body: {} });
  });

  it("groups the profiles into the set's and the device's own", () => {
    const own = { id: "p1", name: "Default", fromSet: false };
    expect(profileOptions([own], undefined)).toEqual([{ value: "p1", label: "Default" }]);
    expect(profileOptions([own, { id: "fprof00001", name: "Ops", fromSet: true }], "Fleet")).toEqual([
      { group: "Global: Fleet", items: [{ value: "fprof00001", label: "Ops" }] },
      { group: "Local: this device's own", items: [{ value: "p1", label: "Default" }] },
    ]);
  });

  it("offers an automatic 2.4 GHz channel and the radio's own width", async () => {
    sent.length = 0;
    answerWrite = () => ({ status: 200, body: { rev: "new0rev00000", applied: true } });
    await renderAt("/devices/d1/config");
    await pick(await screen.findByRole("combobox", { name: "Channel (2.4 GHz)" }), "Auto");
    await pick(screen.getByRole("combobox", { name: /Channel width \(2\.4 GHz/ }), "As the radio is set");
    fireEvent.click(await screen.findByRole("button", { name: /Review and save/ }));
    fireEvent.click(await screen.findByRole("button", { name: /Save to phone/ }));
    await vi.waitFor(() => expect(sent.some((r) => r.method === "PUT")).toBe(true));
    expect((sent.find((r) => r.method === "PUT")!.body as { config: unknown }).config).toMatchObject({ channel: 0, keepWidth24: true, bandwidth40: false });
    answerWrite = () => ({ status: 200, body: {} });
  });

  it("renders the map with units, phones, routers, links and legends", async () => {
    const before = ml.markers;
    await renderAt("/map");
    expect(await screen.findByText("Layers")).toBeTruthy();
    await vi.waitFor(() => expect(ml.markers - before).toBe(4)); // two units, one phone, one router
    const map = ml.maps[ml.maps.length - 1]!;
    expect([...map.layers]).toEqual(expect.arrayContaining(["links-line", "coverage-fill", "best-fill"]));
    const links = map.sources.get("links") as { features: unknown[] };
    expect(links.features).toHaveLength(1);
    expect(ml.fits).toBeGreaterThan(0);
    // Coverage layer on: the AP list and the signal legend appear, and the cells reach the map.
    fireEvent.click(screen.getByText("Coverage of an AP"));
    expect(await screen.findByText("Median signal (dBm)")).toBeTruthy();
    await vi.waitFor(() => expect((map.sources.get("coverage") as { features: unknown[] }).features).toHaveLength(2));
  });

  it("leaves marker positioning to MapLibre (an inline position would stack markers below each other)", async () => {
    const { phoneMarkerEl, routerMarkerEl, unitMarkerEl } = await import("../components/map/maplibre");
    expect(unitMarkerEl("BASE", "#000", false, "BASE").style.position).toBe("");
    expect(phoneMarkerEl("S10", true, "S10").style.position).toBe("");
    const r = routerMarkerEl("Depot router", true, "Depot router (router)");
    expect(r.style.position).toBe("");
    expect(r.dataset["kind"]).toBe("router");
  });

  it("draws the Topology layer on the map: links by type between positioned ends, devices around their unit", async () => {
    await renderAt("/map");
    expect(await screen.findByText("Layers")).toBeTruthy();
    const map = ml.maps[ml.maps.length - 1]!;
    await vi.waitFor(() => expect(map.layers.has("topo-line")).toBe(true));
    expect([...map.layers]).toEqual(expect.arrayContaining(["topo-hit", "topo-spoke", "topo-noreply", "topo-dev"]));
    // off at first: hidden, no legend
    await vi.waitFor(() => expect(map.visibility.get("topo-line")).toBe("none"));
    expect(map.visibility.get("topo-dev")).toBe("none");
    expect(screen.queryByText(/devices around their unit/)).toBeNull();
    fireEvent.click(screen.getByLabelText("Topology"));
    expect(await screen.findByText(/devices around their unit/)).toBeTruthy();
    await vi.waitFor(() => expect(map.visibility.get("topo-line")).toBe("visible"));
    expect(map.visibility.get("topo-spoke")).toBe("visible");
    // the quality links stay as they were
    expect(map.visibility.get("links-line")).toBe("visible");
    await vi.waitFor(() => expect((map.sources.get("topo-devices") as { features: unknown[] }).features).toHaveLength(3));
    type F = { properties: { from: string; to: string; type: string; spoke: boolean; color: string } };
    const links = (map.sources.get("topo-links") as { features: F[] }).features;
    // the phone's USB unit and BASE → remote-1; remote-2 has no position: its link and its camera are left out
    expect(links.filter((f) => !f.properties.spoke).map((f) => `${f.properties.from} → ${f.properties.to} (${f.properties.type})`)).toEqual([
      "Field S10 → BASE (USB)",
      "BASE → remote-1 (HaLow)",
    ]);
    expect(links.filter((f) => f.properties.spoke).map((f) => f.properties.to)).toEqual(["printer", "laptop", "tablet"]);
    const devices = (map.sources.get("topo-devices") as { features: { properties: { name: string; on: string } }[] }).features;
    expect(devices.map((f) => `${f.properties.name} on ${f.properties.on}`)).toEqual(["printer on Field S10", "laptop on BASE", "tablet on remote-1"]);
  });

  it("applies a recommended BASE order at the next restart", async () => {
    sent.length = 0;
    answerWrite = () => ({ status: 200, body: { rev: "c0ffee999", message: "Saved; used after the next restart." } });
    await renderAt("/map/recommendations");
    expect(await screen.findByText(/12 dB stronger/)).toBeTruthy();
    // remote-1 is read-only: its button is disabled; remote-2's isn't.
    const buttons = screen.getAllByRole("button", { name: "Apply BASE order" }) as HTMLButtonElement[];
    expect(buttons.filter((b) => b.disabled)).toHaveLength(1);
    fireEvent.click(buttons.find((b) => !b.disabled)!);
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getAllByText("BASE 2").length).toBeGreaterThan(0);
    fireEvent.click(within(dialog).getByLabelText("At the next restart"));
    // Saved against the unit's configuration as the dialog read it (baseRev).
    const save = within(dialog).getByRole("button", { name: "Save" }) as HTMLButtonElement;
    await vi.waitFor(() => expect(save.disabled).toBe(false));
    fireEvent.click(save);
    await vi.waitFor(() => expect(sent.some((r) => r.url === "/api/v1/nodes/n4/bases")).toBe(true));
    expect(sent.find((r) => r.url === "/api/v1/nodes/n4/bases")!.body).toEqual({ bases: ["aa:bb:cc:00:44:55", "aa:bb:cc:00:11:22"], apply: false, baseRev: "a4a4a4a4a4a4" });
    answerWrite = () => ({ status: 200, body: {} });
  });

  it("shows a unit's track and sets its fixed position by clicking the map", async () => {
    sent.length = 0;
    await renderAt("/nodes/n1/location");
    expect(await screen.findByText("4 points", {}, { timeout: 20_000 })).toBeTruthy(); // the map loads when opened
    const map = ml.maps[ml.maps.length - 1]!;
    // one line through the 4 points: 20 minutes apart is no gap at a 10-minute telemetry interval (3 intervals)
    await vi.waitFor(() => expect((map.sources.get("track") as { features: unknown[] }).features).toHaveLength(3));
    fireEvent.click(screen.getByRole("button", { name: /Pick on the map/ }));
    map.fire("click", { lngLat: { lat: 32.123456789, lng: 34.876543219 } });
    await vi.waitFor(() => expect((screen.getByLabelText("Latitude") as HTMLInputElement).value).toBe("32.123457"));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await vi.waitFor(() => expect(sent.some((r) => r.method === "PATCH" && r.url === "/api/v1/nodes/n1")).toBe(true));
    expect(sent.find((r) => r.method === "PATCH")!.body).toEqual({ fixedPosition: { lat: 32.123457, lon: 34.876543 } });
  });

  it("logged no React errors", () => {
    expect(errors).toEqual([]);
  });
});
