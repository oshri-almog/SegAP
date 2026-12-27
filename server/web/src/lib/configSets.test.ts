import { EMPTY_CONFIG_SET_DOC, FLEET_ID_RE, SECRET_MASK, type ConfigSetDoc } from "@segap/shared";
import { describe, expect, it } from "vitest";
import {
  bulkResultCounts, bulkResultText, countStatuses, daysText, defaultFromText, defaultToText, docCounts, docToDraft, draftProblems, draftToDoc, fillSsid, networkDependents,
  newFleetId, newNetwork, newProfile, newSchedule, pastMidnight, sameDraft, scheduleStateText, scheduleText, setHalowFields, setHalowProblem, setsText, ssidFillInsUsed,
  ssidPreview, statusParts, withoutNetwork, withoutPath, withoutProfile,
} from "./configSets";

function doc(): ConfigSetDoc {
  return {
    ...structuredClone(EMPTY_CONFIG_SET_DOC),
    profiles: [{ id: "fa00000001", name: "Park", ssid: "PARK-{device}", channel: 6, hidden: false, maxClients: 10, strictIsolation: true, band5: false, channel5: 0, txPower: 0, bandwidth40: false }],
    activeProfile: "fa00000001",
    networks: [
      { id: "fa00000002", name: "Guests", password: SECRET_MASK, internet: true, devicesSeeEachOther: false, dns1: "1.1.1.1", dns2: "", leaseHours: 4, tailscale: false, canReach: [],
        exitNodeIp: "", exitNodeName: "", shareSubnet: false, enabled: true, platforms: ["android", "openwrt"] },
      { id: "fa00000003", name: "Staff", password: SECRET_MASK, internet: true, devicesSeeEachOther: true, dns1: "1.1.1.1", dns2: "", leaseHours: 12, tailscale: false, canReach: ["fa00000002"],
        exitNodeIp: "", exitNodeName: "", shareSubnet: false, enabled: true, platforms: ["android"] },
    ],
    clients: { blocked: [{ mac: "0E:5E:A1:00:7C:31", label: "Lost tablet" }], fixed: [{ mac: "0E:5E:A1:00:7C:42", network: "fa00000002", host: 30, label: "Kiosk" }] },
    schedules: [{ id: "fa00000004", name: "Guests by day", enabled: true, target: { kind: "network", network: "fa00000002" }, days: [1, 2, 3, 4, 5], start: "08:00", end: "20:00", timezone: "UTC" }],
    halow: { config: { sys: { ntp: "pool.ntp.org" } } },
  };
}

describe("config set draft and document", () => {
  it("makes ids the server keeps: f and 9 of [0-9a-z], never one taken", () => {
    const taken = new Set<string>();
    for (let i = 0; i < 200; i++) {
      const id = newFleetId(taken);
      expect(id).toMatch(FLEET_ID_RE);
      expect(taken.has(id)).toBe(false);
      taken.add(id);
    }
  });

  it("goes from the document to a draft and back unchanged, and passes the shared schema", () => {
    const d = docToDraft(doc());
    expect(draftToDoc(d)).toEqual(doc());
    expect(draftProblems(d)).toEqual([]);
    expect(sameDraft(d, docToDraft(doc()))).toBe(true);
    const edited = { ...d, networks: d.networks.map((n) => (n.name === "Guests" ? { ...n, leaseHours: 6 } : n)) };
    expect(sameDraft(d, edited)).toBe(false);
  });

  it("trims names, drops reach to networks gone and an unknown profile in use, leaves unset fields out", () => {
    const d = docToDraft(doc());
    d.profiles[0]!.name = "  Park  ";
    d.profiles[0]!.macMode = undefined;
    d.networks[1]!.canReach = ["fa00000002", "fa00000003", "fz00000000"];
    d.activeProfile = "fz00000000";
    const out = draftToDoc(d);
    expect(out.profiles[0]!.name).toBe("Park");
    expect("macMode" in out.profiles[0]!).toBe(false);
    expect(out.networks[1]!.canReach).toEqual(["fa00000002"]);
    expect(out.activeProfile).toBeNull();
  });

  it("removing a network takes its fixed clients, the reach to it and its schedules; removing a profile its schedules and the profile in use", () => {
    const d = docToDraft(doc());
    expect(networkDependents(d, "fa00000002")).toEqual({ fixed: 1, schedules: 1, reachedFrom: ["Staff"] });
    const n = withoutNetwork(d, "fa00000002");
    expect(n.networks.map((x) => x.name)).toEqual(["Staff"]);
    expect(n.networks[0]!.canReach).toEqual([]);
    expect(n.clients.fixed).toEqual([]);
    expect(n.schedules).toEqual([]);
    const p = withoutProfile(d, "fa00000001");
    expect(p.activeProfile).toBeNull();
    expect(p.profiles).toEqual([]);
  });

  it("new items pass the schema: a profile with {device}, a network with a password made at save, a schedule", () => {
    let d = docToDraft({ ...structuredClone(EMPTY_CONFIG_SET_DOC) });
    d = { ...d, profiles: [newProfile(d, "Event")] };
    d = { ...d, networks: [newNetwork(d, "Crew")] };
    d = { ...d, schedules: [{ ...newSchedule(d, "Europe/Amsterdam"), name: "Hotspot by day" }] };
    expect(d.networks[0]!.password).toEqual({ generate: true });
    expect(draftProblems(d)).toEqual([]);
    expect(new Set([d.profiles[0]!.id, d.networks[0]!.id, d.schedules[0]!.id]).size).toBe(3);
  });

  it("names what is wrong before sending: the schema's issues in words, and the rules across items", () => {
    const d = docToDraft(doc());
    d.networks[0]!.password = "same-password";
    d.networks[1]!.password = "same-password";
    d.networks[1]!.name = "guests";
    d.clients.blocked.push({ mac: "0e:5e:a1:00:7c:31", label: "" });
    d.clients.fixed.push({ mac: "0E:5E:A1:00:7C:43", network: "fa00000002", host: 30, label: "" });
    d.profiles[0]!.maxClients = 99;
    d.halow.config = { halow: { mesh_prio: 3, ssid: "X" }, sys: { hostname: "x" } };
    const p = draftProblems(d);
    expect(p).toEqual(expect.arrayContaining([
      'Profile "Park", maxClients: Too big: expected number to be <=10',
      'Two networks are called "guests"',
      'Networks "Guests" and "guests" have the same password: each network needs its own',
      "0e:5e:a1:00:7c:31 is blocked twice",
      "Fixed addresses 0E:5E:A1:00:7C:42 and 0E:5E:A1:00:7C:43 use the same host number .30",
    ]));
    expect(p.some((x) => x.startsWith("HaLow units, halow.mesh_prio: a mesh's settings change with the mesh"))).toBe(true);
    expect(p.some((x) => x.startsWith("HaLow units, halow.ssid: a HaLow network's settings change only with a network job"))).toBe(true);
    expect(p.some((x) => x.startsWith("HaLow units, sys.hostname: each unit needs its own hostname"))).toBe(true);
  });

  it("refuses a fixed host number in the DHCP pool", () => {
    const d = docToDraft(doc());
    d.clients.fixed[0]!.host = 150;
    expect(draftProblems(d).some((x) => x.includes("2-99 or 201-254"))).toBe(true);
  });
});

describe("SSID fill-ins", () => {
  const f = { device: "Field S10", mac4: "7c31", site: "North field" };
  it("fills in every occurrence", () => {
    expect(fillSsid("{site}-{device}-{mac4}-{mac4}", f)).toBe("North field-Field S10-7c31-7c31");
    expect(fillSsid("PLAIN", f)).toBe("PLAIN");
  });
  it("tells the fill-ins used and braces that are none", () => {
    expect(ssidFillInsUsed("A-{device}-{name}-{device}")).toEqual({ used: ["{device}"], unknown: ["{name}"] });
  });
  it("previews each device with its length, too long over 32 bytes", () => {
    const p = ssidPreview("{device}-{site}-GUESTS-WIFI", [f, { device: "Van", mac4: "0001", site: "" }]);
    expect(p[0]).toMatchObject({ ssid: "Field S10-North field-GUESTS-WIFI", bytes: 33, tooLong: true });
    expect(p[1]).toMatchObject({ ssid: "Van--GUESTS-WIFI", tooLong: false });
    expect(ssidPreview("ÄÖÜ".repeat(6), [f])[0]).toMatchObject({ bytes: 36, tooLong: true });
  });
});

describe("schedules in words", () => {
  it("names the days", () => {
    expect(daysText([0, 1, 2, 3, 4, 5, 6])).toBe("every day");
    expect(daysText([1, 2, 3, 4, 5])).toBe("Mon–Fri");
    expect(daysText([6, 0])).toBe("weekends");
    expect(daysText([1, 3, 4, 5])).toBe("Mon, Wed–Fri");
    expect(daysText([5, 6, 0])).toBe("Fri–Sun");
    expect(daysText([])).toBe("no days");
  });
  it("says what it switches and when, past midnight too", () => {
    const d = docToDraft(doc());
    expect(scheduleText(d.schedules[0]!, d)).toBe('Network "Guests" on Mon–Fri 08:00–20:00');
    expect(scheduleText({ target: { kind: "profile", profile: "fa00000001" }, days: [5, 6], start: "22:00", end: "02:00" }, d)).toBe('Profile "Park" in use Fri, Sat 22:00–02:00 (until the next day)');
    expect(scheduleText({ target: { kind: "hotspot" }, days: [1], start: "07:00", end: "08:00" }, d)).toBe("Hotspot on Mon 07:00–08:00");
    expect(pastMidnight("22:00", "02:00")).toBe(true);
    expect(pastMidnight("08:00", "20:00")).toBe(false);
  });
  it("tells the state now", () => {
    const now = Date.parse("2026-12-25T10:00:00Z");
    expect(scheduleStateText({ enabled: true, open: true, nextEdgeAt: "2026-12-25T13:00:00Z" }, now)).toEqual({ text: "Open now · closes in 3 h", color: "teal" });
    expect(scheduleStateText({ enabled: true, open: false, nextEdgeAt: "2026-12-26T08:00:00Z" }, now).text).toBe("Closed · opens in 22 h");
    expect(scheduleStateText({ enabled: false, open: false, nextEdgeAt: null }, now)).toEqual({ text: "Off", color: "gray" });
  });
});

describe("defaults, HaLow keys, statuses and counts", () => {
  it("reads and writes the defaults' selects: empty is the device's own", () => {
    let d = defaultFromText({}, "txPower", "14");
    d = defaultFromText(d, "bands", "2g,5g");
    d = defaultFromText(d, "hidden", "false");
    expect(d).toEqual({ txPower: 14, bands: ["2g", "5g"], hidden: false });
    expect(defaultToText(d, "bands")).toBe("2g,5g");
    expect(defaultToText(d, "macMode")).toBe("");
    expect(defaultFromText(d, "txPower", "")).toEqual({ bands: ["2g", "5g"], hidden: false });
  });

  it("offers the HaLow fields a set may set and says why the others not", () => {
    const { allowed, forbidden } = setHalowFields();
    const paths = allowed.map((f) => f.path);
    expect(paths).toEqual(expect.arrayContaining(["sys.ntp", "sys.dns1", "wifi.sta_pass", "lora.link.key", "halow.tx_power_dbm"]));
    for (const p of ["halow.ssid", "halow.pass", "halow.channel", "sys.hostname", "sys.admin_pass", "wifi.ap_pass", "halow.mesh_prio", "halow.mesh_gw_id", "halow.lan.ip"]) {
      expect(paths).not.toContain(p);
    }
    expect(forbidden.find((f) => f.field.path === "halow.mesh_select")?.why).toMatch(/mesh/);
    expect(allowed.some((f) => f.advanced)).toBe(false);
    expect(setHalowProblem("sys.ntp")).toBeNull();
  });

  it("removes a key path and the objects it leaves empty", () => {
    expect(withoutPath({ sys: { ntp: "x" }, wifi: { mode: "ap", sta_pass: "y" } }, "sys.ntp")).toEqual({ wifi: { mode: "ap", sta_pass: "y" } });
    expect(withoutPath({ wifi: { mode: "ap", sta_pass: "y" } }, "wifi.sta_pass")).toEqual({ wifi: { mode: "ap" } });
  });

  it("counts statuses and says what a set sets", () => {
    const c = countStatuses([{ status: "in-sync" }, { status: "in-sync" }, { status: "failed" }, { status: "none" }, { status: "drift" }]);
    expect(c).toEqual({ inSync: 2, pending: 0, syncing: 0, drift: 1, failed: 1 });
    expect(statusParts(c).map((p) => `${p.count} ${p.status}`)).toEqual(["2 in-sync", "1 drift", "1 failed"]);
    const counts = docCounts(docToDraft(doc()));
    expect(counts).toEqual({ profiles: 1, networks: 2, blocked: 1, fixed: 1, schedules: 1, defaults: 0, halowPaths: 1 });
    expect(setsText(counts)).toEqual(["1 profile", "2 networks", "1 blocked client", "1 fixed address", "1 schedule", "1 HaLow setting"]);
  });

  it("sums up a bulk action's results", () => {
    const r = {
      action: "hotspot.start" as const,
      results: [
        { kind: "device" as const, id: "a", name: "A", result: "done" as const, message: null },
        { kind: "device" as const, id: "b", name: "B", result: "offline" as const, message: null },
        { kind: "unit" as const, id: "c", name: "C", result: "skipped" as const, message: null },
      ],
    };
    expect(bulkResultCounts(r)).toEqual({ done: 1, skipped: 1, offline: 1, failed: 0 });
    expect(bulkResultText(r)).toBe("Start the hotspot: 1 done, 1 skipped, 1 offline");
  });
});
