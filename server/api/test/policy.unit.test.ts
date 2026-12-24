import { describe, expect, it } from "vitest";
import { policySchema, type Policy } from "@segap/shared";
import { compile, expandTargets, grantIp, policyProblems, portCovered, protoParts, testAccess, type Fleet, type FleetDevice } from "../src/policy/compile.js";
import { MARK_BEGIN, MARK_END, findBlock, hujsonToJson, renderBlock, restoreBlock, spliceBlock } from "../src/policy/hujson.js";

const R = "11111111-1111-4111-8111-111111111111";
const P = "22222222-2222-4222-8222-222222222222";
const PRINTER = "0e:5e:a1:00:00:10";
const LAPTOP = "0e:5e:a1:00:00:20";

function group(id: string, name: string, third: number, extra: Partial<FleetDevice["groups"][number]> = {}): FleetDevice["groups"][number] {
  return { id, name, gateway: `192.168.${third}.1`, prefix: 24, enabled: true, internet: true, tailscale: false, shareSubnet: false, devicesSeeEachOther: true, canReach: [], ...extra };
}

function fleet(): Fleet {
  return {
    devices: [
      {
        id: R, name: "depot-router", platform: "openwrt", caps: ["openwrt", "acl"], online: true, engine: null,
        groups: [group("g1", "Home", 10, { tailscale: true, shareSubnet: true }), group("g2", "Kids", 20, { canReach: [] }), group("g3", "IoT", 30, { internet: false })],
        staticLeases: [{ mac: PRINTER, groupId: "g1", ip: "192.168.10.50", label: "printer" }],
        usbLinks: [{ id: "l1", serial: "0E5EA1000001", enabled: true, remoteSubnets: ["192.168.160.0/24"] }],
        clients: [], tailnetIp: "100.101.1.7", aclRev: null, status: null,
      },
      {
        id: P, name: "field-phone", platform: "android", caps: ["config"], online: false, engine: "SHIZUKU",
        groups: [group("g1", "Kids", 40, { tailscale: true })],
        staticLeases: [], usbLinks: [],
        clients: [{ mac: LAPTOP, groupId: "g1", ip: "192.168.40.120", hostname: "laptop" }], tailnetIp: "100.101.2.9", aclRev: null, status: null,
      },
    ],
    tailnet: {
      machines: [
        { name: "office-printer", ips: ["100.90.0.5", "fd7a:115c:a1e0::5"], tags: ["tag:printer"], owner: null },
        { name: "alice-laptop", ips: ["100.90.0.6"], tags: [], owner: "alice@example.org" },
      ],
      groups: { "group:family": ["alice@example.org"] },
    },
  };
}

const pol = (rules: unknown[], sets: Record<string, string[]> = {}): Policy =>
  policySchema.parse({ rules, sets, tailnet: { manage: true } });

describe("policy problems", () => {
  it("names bad targets, ports, unknown sets, duplicate ids and set cycles", () => {
    const p = pol([
      { id: "a", action: "allow", src: ["network:Home", "nope:x"], dst: ["set:missing"], ports: ["tcp:70000", "udp:9-3", "sctp:1"] },
      { id: "a", action: "deny", src: ["set:loop"], dst: ["internet"] },
    ], { loop: ["set:loop2"], loop2: ["set:loop"] });
    const msgs = policyProblems(p).map((x) => `${x.path}: ${x.message}`);
    expect(msgs.some((m) => m.startsWith("rules[0].src[1]"))).toBe(true);
    expect(msgs.some((m) => m.startsWith("rules[0].dst[0]") && m.includes("no such set"))).toBe(true);
    expect(msgs.filter((m) => m.startsWith("rules[0].ports")).length).toBe(3);
    expect(msgs.some((m) => m.includes("used twice"))).toBe(true);
    expect(msgs.some((m) => m.startsWith("sets.loop") && m.includes("contains itself"))).toBe(true);
  });

  it("expands sets in order, without duplicates", () => {
    const p = pol([], { a: ["network:Home", "set:b"], b: ["tag:printer", "network:Home"] });
    expect(expandTargets(p, ["set:a", "internet"])).toEqual(["network:Home", "tag:printer", "internet"]);
  });
});

describe("ports", () => {
  it("become device protocols", () => {
    expect(protoParts(["*", "tcp:22"])).toEqual([{ proto: "any", ports: [] }]);
    expect(protoParts(["tcp:631", "tcp:9100", "icmp"])).toEqual([{ proto: "tcp", ports: ["631", "9100"] }, { proto: "icmp", ports: [] }]);
    expect(protoParts(["tcp+udp:53"])).toEqual([{ proto: "tcp udp", ports: ["53"] }]);
    expect(protoParts(["tcp:80", "udp:53"])).toEqual([{ proto: "tcp", ports: ["80"] }, { proto: "udp", ports: ["53"] }]);
    expect(protoParts(["udp:*"])).toEqual([{ proto: "udp", ports: [] }]);
  });
  it("become grant ip lists", () => {
    expect(grantIp(["tcp:631", "icmp", "tcp+udp:53"])).toEqual(["tcp:631", "icmp:*", "tcp:53", "udp:53"]);
    expect(grantIp(["tcp:22", "*"])).toEqual(["*"]);
  });
  it("cover a queried port", () => {
    expect(portCovered(["tcp:8000-8100"], "tcp:8080")).toBe(true);
    expect(portCovered(["tcp:8000-8100"], "udp:8080")).toBe(false);
    expect(portCovered(["tcp+udp:53"], "udp:53")).toBe(true);
    expect(portCovered(["tcp:22"], "*")).toBe(false);
    expect(portCovered(["*"], "*")).toBe(true);
  });
});

describe("device shares", () => {
  it("resolve networks, clients and boards to the device's own selectors", () => {
    const p = pol([{ id: "print", name: "Kids may print", action: "allow", src: ["network:Kids"], dst: [`client:${PRINTER}`, "board:0E5EA1000001"], ports: ["tcp:631", "tcp:9100"] }]);
    const c = compile(p, fleet());
    expect(c.problems).toEqual([]);
    const r = c.shares.find((s) => s.deviceId === R)!;
    expect(r.share!.rules).toEqual([
      { id: "print#1", action: "allow", src: [{ group: "g2" }], dst: [{ group: "g1", mac: PRINTER }, { link: "l1" }, { link: "l1", cidr: "192.168.160.0/24" }], proto: "tcp", ports: ["631", "9100"] },
      // the phone's Kids reaches the printer through the tailnet (Home is shared): it arrives from the phone's node
      { id: "print#2", action: "allow", src: [{ tailnet: "100.101.2.9/32" }], dst: [{ group: "g1", mac: PRINTER }, { link: "l1" }, { link: "l1", cidr: "192.168.160.0/24" }], proto: "tcp", ports: ["631", "9100"] },
    ]);
    expect(r.enforcement).toBe("yes");
    expect(r.changed).toBe(true);
    // the phone's share: its Kids network to the printer's fixed IP in the shared Home subnet
    const ph = c.shares.find((s) => s.deviceId === P)!;
    expect(ph.share!.rules[0]).toMatchObject({ src: [{ group: "g1" }], dst: [{ cidr: "192.168.10.50/32" }] });
    expect(ph.enforcement).toBe("no-cap");
    expect(c.warnings.some((w) => w.message.includes("field-phone doesn't enforce"))).toBe(true);
  });

  it("skip a network's own devices and warn", () => {
    const p = pol([{ id: "x", action: "deny", src: ["network:Home"], dst: ["network:Home", "internet"] }]);
    const c = compile(p, fleet());
    const r = c.shares.find((s) => s.deviceId === R)!;
    expect(r.share!.rules[0]).toMatchObject({ src: [{ group: "g1" }], dst: [{ internet: true }], proto: "any" });
    expect(c.warnings.some((w) => w.message.includes("same network"))).toBe(true);
  });

  it("send tailnet identities in as addresses, and never a source of self or the internet", () => {
    const p = pol([
      { id: "fam", action: "allow", src: ["group:family"], dst: ["segap:" + R], ports: ["tcp:443"] },
      { id: "net", action: "deny", src: ["internet", "segap:" + R], dst: ["network:IoT"] },
    ]);
    const c = compile(p, fleet());
    const rules = c.shares.find((s) => s.deviceId === R)!.share!.rules;
    expect(rules).toEqual([{ id: "fam#1", action: "allow", src: [{ tailnet: "100.90.0.6/32" }], dst: [{ self: true }], proto: "tcp", ports: ["443"] }]);
    expect(c.warnings.some((w) => w.message.includes("internet as a source"))).toBe(true);
  });

  it("warn when a deny to a SegAP device would cut DHCP or DNS", () => {
    const deny = (ports: string[]) => compile(pol([{ id: "x", action: "deny", src: ["network:Kids"], dst: ["segap:" + R], ports }]), fleet()).warnings;
    expect(deny(["*"]).some((w) => w.message.includes("no address"))).toBe(true);
    expect(deny(["udp:53"]).some((w) => w.message.includes("no address"))).toBe(true);
    expect(deny(["tcp:22"]).some((w) => w.message.includes("no address"))).toBe(false);
  });

  it("give no share (and no change) to a device no rule concerns", () => {
    const p = pol([{ id: "a", action: "allow", src: ["network:IoT"], dst: ["tag:printer"], ports: ["tcp:631"] }]);
    const c = compile(p, fleet());
    const ph = c.shares.find((s) => s.deviceId === P)!;
    expect(ph.share).toBeNull();
    expect(ph.changed).toBe(false);
    expect(ph.enforcement).toBe("nothing");
  });

  it("have a rev that changes only with their rules", () => {
    const a = compile(pol([{ id: "a", action: "deny", src: ["network:Kids"], dst: ["internet"] }]), fleet());
    const b = compile(pol([{ id: "a", name: "renamed", action: "deny", src: ["network:Kids"], dst: ["internet"] }, { id: "b", action: "deny", src: ["network:IoT"], dst: ["tag:none"] }]), fleet());
    expect(a.shares[0].share!.rev).toBe(b.shares[0].share!.rev);
    const f = fleet();
    f.devices[0].aclRev = a.shares[0].share!.rev;
    expect(compile(pol([{ id: "a", action: "deny", src: ["network:Kids"], dst: ["internet"] }]), f).shares[0].changed).toBe(false);
  });
});

describe("tailnet grants", () => {
  it("cover allow rules with a tailnet side, and leave deny rules out with a warning", () => {
    const p = pol([
      { id: "fam", name: "Family reaches home", action: "allow", src: ["group:family"], dst: ["network:Home", "network:IoT"], ports: ["*"] },
      { id: "print", name: "Kids print", action: "allow", src: ["network:Kids"], dst: ["tag:printer"], ports: ["tcp:631"] },
      { id: "local", action: "allow", src: ["network:Kids"], dst: ["network:IoT"], ports: ["*"] },
      { id: "nope", action: "deny", src: ["network:IoT"], dst: ["tailnet"] },
    ]);
    const c = compile(p, fleet());
    expect(c.grants).toEqual([
      { src: ["group:family"], dst: ["192.168.10.0/24"], ip: ["*"], rule: "Family reaches home" },
      { src: ["100.101.2.9"], dst: ["tag:printer"], ip: ["tcp:631"], rule: "Kids print" },
    ]);
    expect(c.warnings.some((w) => w.message.includes("IoT on depot-router isn't shared"))).toBe(true);
    expect(c.warnings.some((w) => w.rule === "nope" && w.message.includes("can't deny"))).toBe(true);
  });

  it("join SegAP devices across the tailnet without a tailnet target", () => {
    const p = pol([{ id: "x", action: "allow", src: ["network:Kids"], dst: ["network:Home"], ports: ["tcp:22"] }]);
    // the router's own Kids → Home is local (no grant); the phone's Kids → the router's shared Home needs one
    expect(compile(p, fleet()).grants).toEqual([{ src: ["100.101.2.9"], dst: ["192.168.10.0/24"], ip: ["tcp:22"], rule: "x" }]);
  });

  it("leave internet-only rules out", () => {
    const p = pol([{ id: "x", action: "allow", src: ["network:Kids"], dst: ["host:8.8.8.8", "internet"], ports: ["udp:53"] }]);
    expect(compile(p, fleet()).grants).toEqual([]);
  });
});

describe("test access", () => {
  const p = pol([
    { id: "print", name: "Kids may print", action: "allow", src: ["network:Kids"], dst: [`client:${PRINTER}`], ports: ["tcp:631"] },
    { id: "iot", name: "No IoT out", action: "deny", src: ["network:IoT"], dst: ["internet"] },
  ]);
  it("finds the deciding rule and where it is enforced", () => {
    const r = testAccess(p, fleet(), "network:Kids", `client:${PRINTER}`, "tcp:631");
    expect(r.decision).toBe("allow");
    expect(r.rule?.id).toBe("print");
    expect(r.enforcedBy).toEqual(expect.arrayContaining(["depot-router", "field-phone"]));
    expect(testAccess(p, fleet(), `network:${R}/g3`, "internet", "tcp:443").decision).toBe("deny");
  });
  it("falls back to the networks' own settings", () => {
    const r = testAccess(p, fleet(), "network:Kids", `client:${PRINTER}`, "tcp:22");
    expect(r.decision).toBe("settings");
    const same = testAccess(p, fleet(), `network:${R}/g2`, `network:${R}/g1`, "tcp:22");
    expect(same.explanation).toContain("Kids can't reach Home");
  });
});

describe("the tailnet block", () => {
  const grants = [{ src: ["group:family"], dst: ["192.168.10.0/24"], ip: ["*"], rule: "Family\nreaches home" }];
  const block = (indent: string) => renderBlock(grants, 7, indent);

  it("goes at the start of an existing grants list, and the rest stays byte for byte", () => {
    const text = `{\n\t// the tailnet's own policy\n\t"groups": {"group:family": ["alice@example.org"]},\n\t"grants": [\n\t\t{"src": ["*"], "dst": ["*"], "ip": ["*"]}, /* everyone */\n\t],\n}\n`;
    const out = spliceBlock(text, block);
    expect(out).toContain(`\t"grants": [\n\t\t${MARK_BEGIN} rev 7`);
    expect(out).toContain(`\t\t${MARK_END}\n\t\t{"src": ["*"]`);
    expect(out.replace(findBlock(out)!.text + "\n", "")).toBe(text.replace('"grants": [\n', '"grants": [\n'));
    expect(JSON.parse(hujsonToJson(out)).grants).toHaveLength(2);
    expect(out).toContain("// Family reaches home");
  });

  it("is added with a grants list when there is none, and into an empty list", () => {
    const out = spliceBlock(`{\n  "acls": [{"action": "accept", "src": ["*"], "dst": ["*:*"]}]\n}\n`, block);
    expect(JSON.parse(hujsonToJson(out)).grants).toHaveLength(1);
    expect(JSON.parse(hujsonToJson(out)).acls).toHaveLength(1);
    const empty = spliceBlock(`{"grants": []}`, block);
    expect(JSON.parse(hujsonToJson(empty)).grants).toHaveLength(1);
  });

  it("is replaced in place on the next write, and can be restored", () => {
    const first = spliceBlock(`{\n\t"grants": [\n\t\t{"src": ["*"], "dst": ["*"], "ip": ["*"]},\n\t],\n}\n`, block);
    const saved = findBlock(first)!.text;
    const second = spliceBlock(first, (indent) => renderBlock([], 8, indent));
    expect(second).toContain("rev 8");
    expect(second).toContain("// (no grants)");
    expect(second.split(MARK_BEGIN).length).toBe(2);
    expect(JSON.parse(hujsonToJson(second)).grants).toHaveLength(1);
    expect(restoreBlock(second, saved)).toBe(first);
  });

  it("ignores brackets and markers inside strings and comments, and refuses a block outside grants", () => {
    const tricky = `{"tests": [{"src": "a [ \\" ] {"}], /* "grants": [ */ "grants": [ ]}`;
    expect(JSON.parse(hujsonToJson(spliceBlock(tricky, block))).grants).toHaveLength(1);
    expect(() => spliceBlock(`{"x": 1, "y": [\n${MARK_BEGIN}\n${MARK_END}\n]}`, block)).toThrow(/isn't inside/);
    expect(() => spliceBlock(`[1, 2]`, block)).toThrow(/isn't a JSON object/);
  });
});
