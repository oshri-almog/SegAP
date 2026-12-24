// @vitest-environment jsdom
/*
 * Topology: the map's cards drawn like HaLowRouter's network map (interface chips by role, struck through when
 * down, the hardware row; old firmware without them), the link colour choice, the phone the server watches, and
 * the table under the map with a filter on every column and columns chosen in Columns.
 */
import type { Topology } from "@segap/shared";
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { Position, getBezierPath } from "@xyflow/react";
import { MAX_WATCHED, watchedPhones } from "../pages/TopologyPage";
import { curvePoint } from "../pages/topology/flow";
import { topology } from "./fixtures";
import { installHarness, ok, pathOf, renderAt } from "./harness";

const h = installHarness();

beforeAll(async () => {
  // React Flow reads the viewport's transform
  vi.stubGlobal(
    "DOMMatrixReadOnly",
    class {
      m22 = 1;
    },
  );
  await Promise.all([import("../App"), import("../pages/TopologyPage")]);
}, 120_000);

/** The fixtures' topology with its unit reports received now (so uptime reads as reported). */
function freshTopology(): Topology {
  const t = structuredClone(topology);
  const at = new Date().toISOString();
  for (const n of t.nodes) if (n.unit?.details) n.unit.details.at = at;
  return t;
}

function answerTopology() {
  const t = freshTopology();
  h.read = (url) => (pathOf(url) === "/api/v1/topology" ? ok(t) : null);
}

/** The map's card of [label] (kind: unit, phone, device). */
async function card(kind: string, label: string): Promise<HTMLElement> {
  await screen.findAllByText(label);
  const found = [...document.querySelectorAll<HTMLElement>(`.react-flow [data-kind="${kind}"]`)].find((el) => within(el).queryByText(label) !== null);
  expect(found, `${kind} card ${label}`).toBeTruthy();
  return found!;
}

const chip = (el: HTMLElement, key: string) => el.querySelector<HTMLElement>(`[data-chip="${key}"]`);

describe("Topology", { timeout: 60_000 }, () => {
  it("draws a 1.8.1 unit like the firmware: chips by role, down interfaces struck through, battery, GPS and uptime", async () => {
    answerTopology();
    await renderAt("/topology");
    const base = await card("unit", "BASE");
    expect(within(base).getByText("192.168.150.1")).toBeTruthy();
    // connected over the phone's USB
    expect(within(base).getByText("USB")).toBeTruthy();
    expect(chip(base, "halow:ap")!.textContent).toBe("AP");
    expect(chip(base, "wifi:ap")!.textContent).toBe("AP");
    expect(chip(base, "usb:wan")!.textContent).toBe("WAN");
    // the Ethernet LAN is on but has no link: struck through and dimmed
    const lan = chip(base, "eth:lan")!;
    expect(lan.textContent).toBe("LAN");
    expect(lan.getAttribute("data-struck")).toBe("true");
    expect(lan.style.textDecoration).toBe("line-through");
    expect(chip(base, "halow:ap")!.getAttribute("data-struck")).toBeNull();
    expect(within(base).getByText("100%")).toBeTruthy();
    expect(within(base).getByText("no fix")).toBeTruthy();
    expect(within(base).getByText("48m")).toBeTruthy();

    // a station on 8 % battery (red) with a GPS fix, up 22 h 2 min, over HaLow
    const remote2 = await card("unit", "remote-2");
    expect(within(remote2).getByText("HaLow")).toBeTruthy();
    expect(chip(remote2, "halow:sta")!.textContent).toBe("STA");
    expect(within(remote2).getByText("8%").closest("span")!.style.color).toBe("rgb(192, 54, 44)");
    expect(within(remote2).getByText("fix 9")).toBeTruthy();
    expect(within(remote2).getByText("22h 2m")).toBeTruthy();

    // older firmware: no chips or hardware row, its firmware instead
    const remote1 = await card("unit", "remote-1");
    expect(remote1.querySelector("[data-chip]")).toBeNull();
    expect(within(remote1).getByText("fw 1.7.2")).toBeTruthy();
  });

  it("shows phones with battery and app, devices with their connection, signal and ping, inactive ones dimmed", async () => {
    answerTopology();
    await renderAt("/topology");
    const phone = await card("phone", "Field S10");
    expect(within(phone).getByText("100.64.0.10")).toBeTruthy();
    expect(within(phone).getByText("online")).toBeTruthy();
    expect(within(phone).getByText(/87%/)).toBeTruthy();
    expect(within(phone).getByLabelText("charging")).toBeTruthy();
    expect(within(phone).getByText("app 1.5")).toBeTruthy();

    const laptop = await card("device", "laptop");
    expect(within(laptop).getByText("HaLow")).toBeTruthy();
    expect(within(laptop).getByText("-58 dBm")).toBeTruthy();
    expect(within(laptop).getByText("4 ms")).toBeTruthy();
    // the phone's hotspot client: "Wi-Fi" (a phone's hotspot is not always 2.4 GHz)
    expect(within(await card("device", "printer")).getByText("Wi-Fi")).toBeTruthy();
    const tablet = await card("device", "tablet");
    expect(within(tablet).getByText("Wi-Fi 2.4 GHz")).toBeTruthy();
    expect(within(tablet).getByText("no reply")).toBeTruthy();
    const camera = await card("device", "camera");
    expect(camera.style.opacity).toBe("0.5");
    expect(within(camera).getByText("· inactive")).toBeTruthy();
    expect(laptop.style.opacity).toBe("1");
  });

  it("colours links by type, or by quality on request, and keeps the choice in this browser", async () => {
    answerTopology();
    await renderAt("/topology");
    const legend = (await screen.findByText("Link type")).closest<HTMLElement>(".react-flow__panel")!;
    expect(within(legend).getAllByText(/^(HaLow|HaLow mesh|Wi-Fi|Ethernet|USB|no reply)$/).map((e) => e.textContent)).toEqual([
      "HaLow",
      "HaLow mesh",
      "Wi-Fi",
      "Ethernet",
      "USB",
      "no reply",
    ]);
    fireEvent.click(screen.getByText("Quality"));
    expect(await screen.findByText("Link quality")).toBeTruthy();
    expect(screen.queryByText("Link type")).toBeNull();
    expect(window.localStorage.getItem("segap.topology.colorBy")).toBe("quality");
    // the legend folds away and back
    fireEvent.click(screen.getByRole("button", { name: "Hide the legend" }));
    await waitFor(() => expect(screen.queryByText("Link quality")).toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "Show the legend" }));
    expect(await screen.findByText("Link quality")).toBeTruthy();
    cleanup();
    await renderAt("/topology");
    expect(await screen.findByText("Link quality")).toBeTruthy();
  });

  it("puts edge labels on React Flow's curve, nearer the child", () => {
    for (const [sx, sy, tx, ty] of [
      [0, 0, 300, 200],
      [100, 50, -200, 400],
      [0, 300, 120, 100],
    ] as const) {
      const [, cx, cy] = getBezierPath({ sourceX: sx, sourceY: sy, sourcePosition: Position.Bottom, targetX: tx, targetY: ty, targetPosition: Position.Top });
      const mid = curvePoint(sx, sy, tx, ty, 0.5);
      expect(mid[0]).toBeCloseTo(cx, 6);
      expect(mid[1]).toBeCloseTo(cy, 6);
      expect(curvePoint(sx, sy, tx, ty, 0)).toEqual([sx, sy]);
      const end = curvePoint(sx, sy, tx, ty, 1);
      expect(end[0]).toBeCloseTo(tx, 9);
      expect(end[1]).toBeCloseTo(ty, 9);
    }
    // 70 % along: most of the way across to the child, so siblings' labels stand apart
    expect(curvePoint(0, 0, 210, 200, 0.7)[0]).toBeCloseTo(0.784 * 210, 6);
  });

  it("watches the chosen phone, else every online phone shown (at most 16)", () => {
    expect(watchedPhones("d9", topology)).toEqual(["d9"]);
    expect(watchedPhones(null, topology)).toEqual(["d1"]);
    const phone = topology.nodes[1]!;
    const more: Topology = {
      ...topology,
      nodes: [...topology.nodes, { ...phone, id: "phone:d0", refId: "d0" }, { ...phone, id: "phone:d5", refId: "d5", online: false }],
    };
    expect(watchedPhones(null, more)).toEqual(["d0", "d1"]);
    const many: Topology = { ...topology, nodes: Array.from({ length: 20 }, (_, i) => ({ ...phone, id: `phone:p${i}`, refId: `p${String(i).padStart(2, "0")}` })) };
    expect(watchedPhones(null, many)).toHaveLength(MAX_WATCHED);
    expect(watchedPhones(null, undefined)).toEqual([]);
  });

  const NAMES = ["Field S10", "BASE", "remote-1", "remote-2", "printer", "laptop", "tablet", "camera"];
  const table = async () => {
    await screen.findByText("On the map");
    return screen.getAllByRole("table").find((t) => within(t).queryByText("Connected to") !== null)!;
  };
  /** The names in the table's Name column, in order. */
  const shown = (t: HTMLElement) =>
    within(t)
      .getAllByRole("row")
      .slice(1)
      .map((r) => (r as HTMLTableRowElement).cells[0]?.textContent ?? "")
      .filter((n) => NAMES.includes(n));
  /** The row of [name] (by its Name cell). */
  const rowOf = (t: HTMLElement, name: string) => within(t).getAllByRole("row").find((r) => (r as HTMLTableRowElement).cells[0]?.textContent === name)!;

  it("lists every phone, unit and device under the map, with a filter on every column", async () => {
    answerTopology();
    await renderAt("/topology");
    const t = await table();
    expect(shown(t)).toEqual(NAMES);
    // the row of remote-2: a weak, slow, lossy HaLow link under BASE
    const row = rowOf(t, "remote-2");
    expect(within(row).getByText("HaLow unit")).toBeTruthy();
    expect(within(row).getByText("BASE")).toBeTruthy();
    expect(within(row).getByText("-82/-79 dBm")).toBeTruthy();
    expect(within(row).getByText("240 ms · 20% loss")).toBeTruthy();

    fireEvent.click(within(t).getByRole("button", { name: "Filter Kind" }));
    const kind = await screen.findByRole("dialog", { name: "Filter Kind", hidden: true });
    const labels = within(kind)
      .getAllByRole("checkbox", { hidden: true })
      .map((c) => c.closest("label, .mantine-Checkbox-root")?.textContent);
    expect(labels).toEqual(["Select all", "Phone", "HaLow unit", "Device"]);
    fireEvent.click(within(kind).getByRole("button", { name: "Only HaLow unit", hidden: true }));
    await waitFor(() => expect(shown(t)).toEqual(["BASE", "remote-1", "remote-2"]));
    expect(screen.getByText("Showing 3 of 8 rows (1 column filter)")).toBeTruthy();

    // Ping groups, as the other filter leaves them
    fireEvent.click(within(t).getByRole("button", { name: "Filter Ping" }));
    const ping = await screen.findByRole("dialog", { name: "Filter Ping", hidden: true });
    expect(within(ping).getByLabelText("< 20 ms")).toBeTruthy();
    expect(within(ping).getByLabelText("≥ 100 ms")).toBeTruthy();
    expect(within(ping).queryByLabelText("no reply")).toBeNull();
    fireEvent.click(within(ping).getByRole("button", { name: "Only ≥ 100 ms", hidden: true }));
    await waitFor(() => expect(shown(t)).toEqual(["remote-2"]));

    fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
    await waitFor(() => expect(shown(t)).toEqual(NAMES));
    fireEvent.click(within(t).getByRole("button", { name: "Filter Status" }));
    const status = await screen.findByRole("dialog", { name: "Filter Status", hidden: true });
    fireEvent.click(within(status).getByRole("button", { name: "Only Inactive", hidden: true }));
    await waitFor(() => expect(shown(t)).toEqual(["camera"]));
  });

  it("adds columns from Columns (kept in this browser), each with its filter", async () => {
    answerTopology();
    await renderAt("/topology");
    const t = await table();
    expect(within(t).queryByText("Battery")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Columns" }));
    const cols = await screen.findByRole("dialog", { name: "Columns", hidden: true });
    for (const c of ["Battery", "Interfaces", "GPS", "Uptime", "HaLow role", "Firmware"]) fireEvent.click(within(cols).getByLabelText(c));
    await waitFor(() => expect(within(t).getByText("Battery")).toBeTruthy());
    const base = rowOf(t, "BASE");
    expect(base.querySelector('[data-chip="eth:lan"]')!.getAttribute("data-struck")).toBe("true");
    expect(within(base).getByText("AP", { selector: "td > *" })).toBeTruthy();
    expect(within(base).getByText("1.8.1")).toBeTruthy();
    const remote2 = rowOf(t, "remote-2");
    expect(within(remote2).getByText("8%")).toBeTruthy();
    expect(within(remote2).getByText("fix 9")).toBeTruthy();
    expect(within(remote2).getByText("Station")).toBeTruthy();
    expect(within(rowOf(t, "Field S10")).getByText("app 1.5")).toBeTruthy();

    fireEvent.click(within(t).getByRole("button", { name: "Filter Battery" }));
    const battery = await screen.findByRole("dialog", { name: "Filter Battery", hidden: true });
    fireEvent.click(within(battery).getByRole("button", { name: "Only < 10%", hidden: true }));
    await waitFor(() => expect(shown(t)).toEqual(["remote-2"]));

    fireEvent.click(within(t).getByRole("button", { name: "Filter Interfaces" }));
    const ifs = await screen.findByRole("dialog", { name: "Filter Interfaces", hidden: true });
    expect(within(ifs).getByLabelText("HaLow STA")).toBeTruthy();

    expect(JSON.parse(window.localStorage.getItem("segap.topology.table.columns")!)).toEqual([
      "name",
      "kind",
      "status",
      "ip",
      "connection",
      "parent",
      "phone",
      "signal",
      "ping",
      "role",
      "ifs",
      "battery",
      "gps",
      "uptime",
      "fw",
    ]);
  });

  it("opens a unit or phone from its row", async () => {
    answerTopology();
    await renderAt("/topology");
    const t = await table();
    fireEvent.click(rowOf(t, "remote-1"));
    await waitFor(() => expect(window.location.pathname).toBe("/nodes/n2"));
    cleanup();
    await renderAt("/topology");
    fireEvent.click(rowOf(await table(), "Field S10"));
    await waitFor(() => expect(window.location.pathname).toBe("/devices/d1"));
  });

  it("logged no React errors", () => {
    expect(h.errors).toEqual([]);
  });
});
