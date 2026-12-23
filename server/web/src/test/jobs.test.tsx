// @vitest-environment jsdom
/*
 * Jobs in the UI: the list and a job's page (its units, the log, Cancel), the AP radio-change wizard (the change, the
 * server's plan, the guard rules to acknowledge, the start), the offer of a network job from an AP's configuration, and
 * the template editor (keys a template may not set are refused before saving).
 */
import type { JobDetail, JobSummary, NetworkJobPlan, NodeSummary } from "@segap/shared";
import { fireEvent, screen, within } from "@testing-library/react";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { mgmtNone, nodes } from "./fixtures";
import { type Answer, apiError, installHarness, ok, pathOf, renderAt } from "./harness";

const h = installHarness();

beforeAll(async () => {
  // the job pages load when opened: once here (their first transform is slow)
  await Promise.all([
    import("../App"), import("../pages/jobs/JobsPage"), import("../pages/jobs/JobPage"), import("../pages/jobs/NetworkJobPage"),
    import("../pages/jobs/TemplatesPage"), import("../pages/jobs/WaveJobPages"),
  ]);
}, 120_000);

const iso = (agoMs: number) => new Date(Date.now() - agoMs).toISOString();
const caps = { api: 1, sign: true, enc: true, confirm: true, check: true, rev: true, mask: true, fwVerify: true, tunnel: false, ota: false };
const signedMgmt = { ...mgmtNone, capable: true, caps, paired: true, kid: "ba7d4e6aec199216", pairedAt: iso(3_600_000) };
const ap: NodeSummary = { ...nodes[0]!, fw: "1.9.0", manage: { path: "signed", reason: null, message: null }, mgmt: signedMgmt };
const sta: NodeSummary = {
  ...nodes[2]!, fw: "1.9.0", manageable: true, manage: { path: "signed", reason: null, message: null }, mgmt: signedMgmt,
  relay: { nodeId: "n1", name: "BASE" }, job: { id: "7", kind: "network", state: "running" },
};

const summary: JobSummary = {
  id: "7", kind: "network", state: "running", phase: "verifying", title: "Channel 44 → 28 on BASE", message: null, settled: false,
  createdAt: iso(60_000), startedAt: iso(60_000), finishedAt: null, user: { id: "u-admin", username: "admin" },
  counts: { total: 2, ok: 0, failed: 0, active: 2, waiting: 0, cancelled: 0 }, apId: "n1", templateId: null, version: null, imageId: null, waveSize: null, wave: null,
};
const detail: JobDetail = {
  ...summary,
  params: { change: { channel: 28 }, confirmS: 240, stationConfirmS: 480 },
  units: [
    { nodeId: "n4", name: "remote-2", role: "station", lane: null, wave: 0, seq: 0, state: "verifying", paths: [], confirmS: null, unitRev: null, pendingId: null,
      deadline: null, message: "waiting for it to find the AP", fwBefore: null, fwAfter: null, relay: { nodeId: "n1", name: "BASE" }, verifiedAt: null,
      startedAt: iso(50_000), finishedAt: null },
    { nodeId: "n1", name: "BASE", role: "ap", lane: null, wave: 1, seq: 0, state: "applied", paths: ["halow.channel"], confirmS: 240, unitRev: "a1b2c3d4e5f60718",
      pendingId: "31", deadline: new Date(Date.now() + 200_000).toISOString(), message: "the unit restarts into the change", fwBefore: null, fwAfter: null, relay: null,
      verifiedAt: null, startedAt: iso(40_000), finishedAt: null },
  ],
  log: [{ at: iso(40_000), nodeId: "n1", level: "info", message: "applied with a 240 s revert timer" }],
};

const apConfig = {
  id: "8", rev: "c0ffee001133", source: "device", createdAt: iso(60_000), user: null, comment: null,
  config: { sys: { hostname: "rc32-dd60", admin_pass: "••••••" }, halow: { mode: "ap", region: "US", ssid: "WH-HaLow", channel: 44, bw: 8, pass: "••••••", pass_set: true, open: false } },
};
const channels = { region: "US", source: "unit", channels: [{ ch: 44, bw: 8, freqKhz: 924500, eirpDbm: 30 }, { ch: 28, bw: 8, freqKhz: 916500, eirpDbm: 30 }] };

const plan: NetworkJobPlan = {
  ok: true,
  ap: { nodeId: "n1", name: "BASE", role: "ap", online: true, ok: true, problems: [], paths: ["halow.ssid"], confirmS: 240, relay: null },
  stations: [{ nodeId: "n4", name: "remote-2", role: "station", online: true, ok: true, problems: [], paths: ["halow.ssid"], confirmS: 480, relay: { nodeId: "n1", name: "BASE" } }],
  unknownStations: [], problems: [], warnings: [],
  guard: [{ rule: "halow-radio", paths: ["halow.ssid"], reason: "changes the HaLow radio (mode, network, region, channel, width or power): the unit, and every unit behind it, can lose its HaLow link" }],
  timers: { ap: 240, station: 480 }, linkUpdate: null, pass: null,
};

const writes = (method: string, path: string) => h.requests.filter((r) => r.method === method && pathOf(r.url) === path);
const reads = (answers: Record<string, Answer>) => {
  h.read = (url) => answers[pathOf(url)] ?? null;
};

describe("jobs in the UI", { timeout: 60_000 }, () => {
  it("lists jobs with their state and progress, and opens one", async () => {
    reads({ "/api/v1/jobs": ok({ jobs: [summary, { ...summary, id: "6", state: "failed", phase: "done", settled: true, title: "Firmware 1.9.1 on 3 units", kind: "firmware", message: "Patrol rolled back" }] }) });
    await renderAt("/jobs");
    expect(await screen.findByText("Channel 44 → 28 on BASE")).toBeTruthy();
    expect(screen.getByText("Firmware 1.9.1 on 3 units")).toBeTruthy();
    expect(screen.getByText("verifying")).toBeTruthy();
    expect(screen.getByText("failed")).toBeTruthy();
    expect(screen.getAllByText("0/2 done · 2 under way").length).toBeGreaterThan(0);
    expect(screen.getByRole("button", { name: /New job/ })).toBeTruthy();
  });

  it("a job's page: each unit's step, the tunnel it goes through, the log; Cancel stops it", async () => {
    reads({ "/api/v1/jobs/7": ok({ job: detail }) });
    h.write = (_m, url) => (pathOf(url) === "/api/v1/jobs/7/cancel" ? ok({ job: { ...detail, state: "cancelled" } }) : ok({}));
    await renderAt("/jobs/7");
    expect(await screen.findByText("#7 Channel 44 → 28 on BASE")).toBeTruthy();
    expect(screen.getByText("halow.channel")).toBeTruthy();
    expect(screen.getByText("no change")).toBeTruthy();
    expect(screen.getAllByText(/through/).length).toBeGreaterThan(0);
    expect(screen.getByText("Applied with a 240 s revert timer.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Cancel job" }));
    const dialog = await screen.findByRole("dialog", { name: "Cancel job #7?" });
    expect(within(dialog).getByText(/go back to their configuration before it by themselves/)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel the job" }));
    await vi.waitFor(() => expect(writes("POST", "/api/v1/jobs/7/cancel")).toHaveLength(1));
  });

  it("the network wizard: the change, the plan with every station, the guard to acknowledge, then the job", async () => {
    reads({
      "/api/v1/nodes": ok({ nodes: [ap, nodes[1]!, sta] }),
      "/api/v1/nodes/n1/config": ok(apConfig),
      "/api/v1/nodes/n1/channels": ok(channels),
    });
    h.write = (_m, url) => {
      const p = pathOf(url);
      if (p === "/api/v1/jobs/network/plan") return ok(plan);
      if (p === "/api/v1/jobs/network") return ok({ job: { ...detail, id: "9" } });
      return ok({});
    };
    await renderAt("/jobs/new/network?ap=n1");
    const ssid = await screen.findByLabelText("SSID");
    fireEvent.change(ssid, { target: { value: "WH-HaLow-2" } });
    expect(await screen.findByText(/every station gets/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Show the plan" }));
    await vi.waitFor(() => expect(writes("POST", "/api/v1/jobs/network/plan")).toHaveLength(1));
    expect(writes("POST", "/api/v1/jobs/network/plan")[0]!.body).toEqual({ apId: "n1", change: { ssid: "WH-HaLow-2" } });
    expect(await screen.findByText("remote-2")).toBeTruthy();
    const start = screen.getByRole("button", { name: "Start the network change" }) as HTMLButtonElement;
    expect(start.disabled).toBe(true);
    fireEvent.click(screen.getByRole("checkbox", { name: /changes the HaLow radio/ }));
    expect(start.disabled).toBe(false);
    fireEvent.click(start);
    await vi.waitFor(() => expect(writes("POST", "/api/v1/jobs/network")).toHaveLength(1));
    expect(writes("POST", "/api/v1/jobs/network")[0]!.body).toEqual({ apId: "n1", change: { ssid: "WH-HaLow-2" }, acknowledge: ["halow-radio"] });
    await vi.waitFor(() => expect(window.location.pathname).toBe("/jobs/9"));
  });

  it("a refused network job shows what each unit lacks", async () => {
    reads({ "/api/v1/nodes": ok({ nodes: [ap, sta] }), "/api/v1/nodes/n1/config": ok(apConfig), "/api/v1/nodes/n1/channels": ok(channels) });
    const refused: NetworkJobPlan = {
      ...plan, ok: false, guard: [],
      stations: [{ ...plan.stations[0]!, ok: false, problems: ["it is not paired with this server"] }],
      unknownStations: ["0C:5E:A1:00:DE:D3"],
    };
    h.write = (_m, url) => (pathOf(url) === "/api/v1/jobs/network/plan" ? ok(refused) : apiError(409, "job_refused", "no", { plan: refused }));
    await renderAt("/jobs/new/network?ap=n1");
    fireEvent.change(await screen.findByLabelText("SSID"), { target: { value: "X" } });
    fireEvent.click(screen.getByRole("button", { name: "Show the plan" }));
    expect(await screen.findByText("It is not paired with this server.")).toBeTruthy();
    expect(screen.getByText(/0C:5E:A1:00:DE:D3/)).toBeTruthy();
    expect((screen.getByRole("button", { name: "Start the network change" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("an AP's configuration offers a network job for the HaLow network's keys", async () => {
    reads({
      "/api/v1/nodes/n1": ok({ node: ap, status: null, statusAt: null, devices: [] }),
      "/api/v1/nodes/n1/config": ok(apConfig),
    });
    h.write = () => ok({ ok: null, errors: [], warnings: [], unitSkipped: "x", changed: ["halow.channel"], removed: [], sends: "partial", sent: ["halow.channel"], guard: [], confirmS: 180, local: [] });
    await renderAt("/nodes/n1/config");
    expect(await screen.findByRole("button", { name: /Change the HaLow network/ })).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: "Advanced (JSON)" }));
    const json = (await screen.findAllByRole("textbox")).find((x) => x.tagName === "TEXTAREA")!;
    const edited = structuredClone(apConfig.config);
    edited.halow.channel = 28;
    fireEvent.change(json, { target: { value: JSON.stringify(edited, null, 2) } });
    fireEvent.click(await screen.findByRole("button", { name: "Review and save" }));
    const dialog = await screen.findByRole("dialog", { name: "Save the unit's configuration" });
    expect(within(dialog).getByText(/make it a network job/)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Make it a network job" }));
    await vi.waitFor(() => expect(window.location.pathname).toBe("/jobs/new/network"));
    expect(window.location.search).toBe("?ap=n1");
  });

  it("the template editor refuses keys a template may not set, then saves", async () => {
    reads({ "/api/v1/templates": ok({ templates: [] }) });
    h.write = (_m, url, body) => (pathOf(url) === "/api/v1/templates"
      ? ok({ template: { id: "t1", name: (body as { name: string }).name, description: null, config: {}, paths: ["sys.ntp"], createdAt: iso(0), updatedAt: iso(0), user: null } })
      : ok({}));
    await renderAt("/templates");
    expect(await screen.findByText("No templates yet")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "New template" }));
    const dialog = await screen.findByRole("dialog", { name: "New template" });
    fireEvent.change(within(dialog).getByLabelText(/^Name/), { target: { value: "NTP" } });
    const json = within(dialog).getByLabelText(/Configuration/);
    fireEvent.change(json, { target: { value: JSON.stringify({ sys: { ntp: "pool.ntp.org" }, halow: { ssid: "X" } }) } });
    expect(await within(dialog).findByText(/only with a network job/)).toBeTruthy();
    const save = within(dialog).getByRole("button", { name: "Save" }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fireEvent.change(json, { target: { value: JSON.stringify({ sys: { ntp: "pool.ntp.org" } }) } });
    expect(save.disabled).toBe(false);
    fireEvent.click(save);
    await vi.waitFor(() => expect(writes("POST", "/api/v1/templates")).toHaveLength(1));
    expect(writes("POST", "/api/v1/templates")[0]!.body).toEqual({ name: "NTP", description: null, config: { sys: { ntp: "pool.ntp.org" } } });
  });

  it("a unit in a job, reached through a tunnel, says so", async () => {
    reads({ "/api/v1/nodes/n4": ok({ node: sta, status: null, statusAt: null, devices: [] }) });
    await renderAt("/nodes/n4");
    expect(await screen.findByText("in job #7")).toBeTruthy();
    expect(screen.getByText("through BASE")).toBeTruthy();
  });
});
