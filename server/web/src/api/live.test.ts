/*
 * applyLiveMessage(): a phone connecting or dropping, and the units reached through it. The server works out a
 * unit's `usbAttached` and `manageable` with its phone's state when they are read, but pushes only the phone, so
 * the cache must not pair a connected phone with a unit summary from a time it was not connected: a connect waits
 * for the units, a drop is applied at once.
 */
import type { DeviceDetail, DeviceSummary, NodeSummary } from "@segap/shared";
import { QueryClient } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { device, nodes, offlineDevice } from "../test/fixtures";
import { type NodeDetail, qk } from "./hooks";
import { applyLiveMessage, PHONE_SYNC_MS } from "./live";

const noThrottle = () => {};
const tick = () => new Promise((r) => setTimeout(r, 10));

/** A promise the test settles when it wants. */
function gate() {
  let open = () => {};
  const promise = new Promise<void>((r) => (open = r));
  return { promise, open };
}

const usbBoard = nodes[0]!; // BASE: on Field S10's USB (d1)
const remote = nodes[1]!; // remote-1: in Field S10's network, not on its USB

function client() {
  return new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
}

const phoneIn = (qc: QueryClient, id: string) => qc.getQueryData<{ devices: DeviceSummary[] }>(qk.devices())!.devices.find((d) => d.id === id)!;
const unitIn = (qc: QueryClient, id: string) => qc.getQueryData<{ nodes: NodeSummary[] }>(qk.nodes({}))!.nodes.find((n) => n.id === id)!;

describe("a phone's connect or drop, with its units", () => {
  afterEach(() => vi.useRealTimers());

  it("a phone that connects is applied once its units were fetched again; its later messages wait behind it", async () => {
    const qc = client();
    const away = { ...device, online: false };
    await qc.fetchQuery({ queryKey: qk.devices(), queryFn: async () => ({ devices: [away, offlineDevice] }) });
    const fresh = gate();
    let listReads = 0;
    let pageReads = 0;
    // while the phone was away the server said neither unit is manageable; with it back, both are
    await qc.fetchQuery({
      queryKey: qk.nodes({}),
      queryFn: async () => {
        if (listReads++ === 0) return { nodes: [{ ...usbBoard, usbAttached: false, manageable: false }, remote] };
        await fresh.promise;
        return { nodes: [usbBoard, { ...remote, manageable: true }] };
      },
    });
    // a unit page left earlier (no one watches it now) is fetched again too
    await qc.fetchQuery({
      queryKey: qk.node(remote.id),
      queryFn: async (): Promise<NodeDetail> => {
        pageReads++;
        return { node: { ...remote, manageable: pageReads > 1 }, status: null, statusAt: null, devices: [] };
      },
    });

    applyLiveMessage(qc, { type: "device", device: { ...device, online: true } }, noThrottle);
    // a later message of the same phone, and one of another phone whose connection did not change
    applyLiveMessage(qc, { type: "device", device: { ...device, online: true, clientCount: 5 } }, noThrottle);
    applyLiveMessage(qc, { type: "device", device: { ...offlineDevice, notes: "spare" } }, noThrottle);
    expect(phoneIn(qc, "d2").notes).toBe("spare");

    await tick();
    expect(listReads).toBe(2);
    expect(pageReads).toBe(2);
    // the units are not back yet: the phone still shows as away, its later message too
    expect(phoneIn(qc, "d1").online).toBe(false);
    expect(phoneIn(qc, "d1").clientCount).toBe(device.clientCount);
    expect(unitIn(qc, remote.id).manageable).toBe(false);

    fresh.open();
    await vi.waitFor(() => expect(phoneIn(qc, "d1").online).toBe(true));
    expect(unitIn(qc, remote.id).manageable).toBe(true);
    expect(unitIn(qc, usbBoard.id).manageable).toBe(true);
    expect(qc.getQueryData<NodeDetail>(qk.node(remote.id))!.node.manageable).toBe(true);
    await vi.waitFor(() => expect(phoneIn(qc, "d1").clientCount).toBe(5));
  });

  it("a phone that drops is applied at once, its page with it; each of its units' queries is written when it answers", async () => {
    const qc = client();
    await qc.fetchQuery({ queryKey: qk.devices(), queryFn: async () => ({ devices: [device, offlineDevice] }) });
    await qc.fetchQuery({ queryKey: qk.device("d1"), queryFn: async (): Promise<DeviceDetail> => ({ device, telemetry: null, telemetryAt: null }) });
    // two queries show the USB board: the units list (its new answer held) and the board's page (answers at once)
    const fresh = gate();
    let reads = 0;
    await qc.fetchQuery({
      queryKey: qk.nodes({}),
      queryFn: async () => {
        if (reads++ === 0) return { nodes: [usbBoard, remote] };
        await fresh.promise;
        return { nodes: [{ ...usbBoard, usbAttached: false, manageable: false }, remote] };
      },
    });
    let pageReads = 0;
    await qc.fetchQuery({
      queryKey: qk.node(usbBoard.id),
      queryFn: async (): Promise<NodeDetail> => {
        const dropped = pageReads++ > 0;
        return { node: { ...usbBoard, usbAttached: !dropped, manageable: !dropped }, status: null, statusAt: null, devices: [] };
      },
    });

    applyLiveMessage(qc, { type: "device", device: { ...device, online: false } }, noThrottle);
    // at once: a unit summary from after the drop is never paired with the phone still connected ("turn on remote admin")
    expect(phoneIn(qc, "d1").online).toBe(false);
    expect(qc.getQueryData<DeviceDetail>(qk.device("d1"))!.device.online).toBe(false);
    await tick();
    expect(reads).toBe(2);
    expect(pageReads).toBe(2);
    // the page answered: its new summary; the list's is still the one from before (manageable, next to a dropped phone)
    expect(qc.getQueryData<NodeDetail>(qk.node(usbBoard.id))!.node.manageable).toBe(false);
    expect(unitIn(qc, usbBoard.id).manageable).toBe(true);

    fresh.open();
    await vi.waitFor(() => expect(unitIn(qc, usbBoard.id).manageable).toBe(false));
    expect(phoneIn(qc, "d1").online).toBe(false);
  });

  it("a drop that comes while the phone's connect waits for its units is applied after it: the phone ends not connected", async () => {
    const qc = client();
    await qc.fetchQuery({ queryKey: qk.devices(), queryFn: async () => ({ devices: [{ ...device, online: false }, offlineDevice] }) });
    const fresh = gate();
    let reads = 0;
    await qc.fetchQuery({
      queryKey: qk.nodes({}),
      queryFn: async () => {
        if (reads++ !== 1) return { nodes: [{ ...usbBoard, usbAttached: false, manageable: false }, remote] };
        // the connect's read
        await fresh.promise;
        return { nodes: [usbBoard, remote] };
      },
    });

    applyLiveMessage(qc, { type: "device", device: { ...device, online: true } }, noThrottle);
    applyLiveMessage(qc, { type: "device", device: { ...device, online: false, clientCount: 0 } }, noThrottle);
    await tick();
    // the connect waits, and the drop behind it: still the phone as it was
    expect(phoneIn(qc, "d1").online).toBe(false);
    expect(phoneIn(qc, "d1").clientCount).toBe(device.clientCount);

    fresh.open();
    await vi.waitFor(() => expect(phoneIn(qc, "d1").clientCount).toBe(0));
    expect(phoneIn(qc, "d1").online).toBe(false);
    // the drop fetched the units again too
    await vi.waitFor(() => expect(unitIn(qc, usbBoard.id).manageable).toBe(false));
    expect(reads).toBe(3);
  });

  it("a message that does not change the connection, or a phone with no units cached, is applied at once", async () => {
    const qc = client();
    await qc.fetchQuery({ queryKey: qk.devices(), queryFn: async () => ({ devices: [device, offlineDevice] }) });
    let reads = 0;
    await qc.fetchQuery({
      queryKey: qk.nodes({}),
      queryFn: async () => {
        reads++;
        return { nodes: [usbBoard, remote] };
      },
    });

    applyLiveMessage(qc, { type: "device", device: { ...device, clientCount: 9 } }, noThrottle);
    expect(phoneIn(qc, "d1").clientCount).toBe(9);
    // Spare A52 reaches none of the cached units: nothing to wait for
    applyLiveMessage(qc, { type: "device", device: { ...offlineDevice, online: true } }, noThrottle);
    await tick();
    expect(phoneIn(qc, "d2").online).toBe(true);
    expect(reads).toBe(1);
  });

  it("a phone no cached query holds (a unit page opened directly): its first message, and each connect or drop after it, fetches its units again", async () => {
    const qc = client();
    // only the page of a unit reached through Field S10: no phones list, no phone page
    let connected = true;
    let pageReads = 0;
    await qc.fetchQuery({
      queryKey: qk.node(remote.id),
      queryFn: async (): Promise<NodeDetail> => {
        pageReads++;
        return { node: { ...remote, manageable: connected }, status: null, statusAt: null, devices: [] };
      },
    });
    const manageable = () => qc.getQueryData<NodeDetail>(qk.node(remote.id))!.node.manageable;

    // it drops: the unit page is fetched again, and no longer offers admin calls
    connected = false;
    applyLiveMessage(qc, { type: "device", device: { ...device, online: false } }, noThrottle);
    await vi.waitFor(() => expect(manageable()).toBe(false));
    expect(pageReads).toBe(2);
    // a later message while it stays dropped changes nothing
    applyLiveMessage(qc, { type: "device", device: { ...device, online: false, clientCount: 0 } }, noThrottle);
    await tick();
    expect(pageReads).toBe(2);
    // it connects again: fetched again too
    connected = true;
    applyLiveMessage(qc, { type: "device", device: { ...device, online: true } }, noThrottle);
    await vi.waitFor(() => expect(manageable()).toBe(true));
    expect(pageReads).toBe(3);
    applyLiveMessage(qc, { type: "device", device: { ...device, online: true, clientCount: 7 } }, noThrottle);
    await tick();
    expect(pageReads).toBe(3);
  });

  it(`a connect waits at most ${PHONE_SYNC_MS} ms for the units`, async () => {
    const qc = client();
    await qc.fetchQuery({ queryKey: qk.devices(), queryFn: async () => ({ devices: [{ ...device, online: false }, offlineDevice] }) });
    let reads = 0;
    await qc.fetchQuery({
      queryKey: qk.nodes({}),
      // the second read never answers
      queryFn: () => (reads++ === 0 ? Promise.resolve({ nodes: [usbBoard, remote] }) : new Promise<never>(() => {})),
    });
    vi.useFakeTimers();
    applyLiveMessage(qc, { type: "device", device: { ...device, online: true } }, noThrottle);
    await vi.advanceTimersByTimeAsync(PHONE_SYNC_MS - 100);
    expect(reads).toBe(2);
    expect(phoneIn(qc, "d1").online).toBe(false);
    await vi.advanceTimersByTimeAsync(200);
    expect(phoneIn(qc, "d1").online).toBe(true);
  });
});
