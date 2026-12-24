import type { Policy, PolicyRule } from "@segap/shared";
import { describe, expect, it } from "vitest";
import {
  addPorts,
  addTargets,
  duplicateRule,
  emptyRule,
  moveItem,
  nextRuleId,
  normalizeTarget,
  optionMap,
  portsText,
  problemPlace,
  renameSet,
  samePolicy,
  setUsers,
  targetLabel,
  testPortProblem,
  unindent,
} from "./policy";

const rule = (id: string, over: Partial<PolicyRule> = {}): PolicyRule => ({
  id, name: "", enabled: true, action: "allow", src: ["network:Kids"], dst: ["set:printers"], ports: ["*"], comment: "", ...over,
});
const policy: Policy = {
  rules: [rule("r1", { name: "Kids may print", ports: ["tcp:631"] }), rule("r3", { src: ["set:family"], dst: ["tailnet"] })],
  sets: { printers: ["client:0e:5e:a1:00:00:10"], family: ["group:family", "set:printers"] },
  tailnet: { manage: true },
};

describe("access policy page logic", () => {
  it("numbers, moves and duplicates rules", () => {
    expect(nextRuleId(policy.rules)).toBe("r4");
    expect(nextRuleId([rule("r1"), rule("r3")].slice(0, 1))).toBe("r2");
    expect(emptyRule(policy.rules)).toMatchObject({ id: "r4", action: "allow", ports: ["*"], enabled: true });
    expect(moveItem(["a", "b", "c"], 2, -1)).toEqual(["a", "c", "b"]);
    expect(moveItem(["a", "b"], 0, -1)).toEqual(["a", "b"]);
    const d = duplicateRule(policy.rules, 0);
    expect(d.map((r) => [r.id, r.name])).toEqual([["r1", "Kids may print"], ["r4", "Kids may print (copy)"], ["r3", ""]]);
    expect(d[1]!.src).not.toBe(policy.rules[0]!.src);
  });

  it("takes typed targets as the server keeps them, and refuses what isn't one", () => {
    expect(normalizeTarget(" client:0E-5E-A1-00-00-10 ")).toBe("client:0e:5e:a1:00:00:10");
    expect(normalizeTarget("Internet")).toBe("internet");
    expect(addTargets([], ["host:192.168.1.0/24", "tag:infra", "user:ada@example.org"], [])).toEqual({ value: ["host:192.168.1.0/24", "tag:infra", "user:ada@example.org"], error: null });
    expect(addTargets([], ["printer"], []).error).toMatch(/"printer" isn't something a rule can name/);
    expect(addTargets([], ["set:nope"], ["printers"]).error).toMatch(/There is no set named nope/);
    expect(addTargets([], ["set:family"], ["family"], "family").error).toBe("A set can't contain itself");
    expect(addTargets(["tag:infra"], ["tag:infra", "tag:infra"], []).value).toEqual(["tag:infra"]);
  });

  it("checks ports and says them in words", () => {
    expect(addPorts([], ["TCP:631", " udp:53 ", "tcp:8000-8100", "icmp"]).value).toEqual(["tcp:631", "udp:53", "tcp:8000-8100", "icmp"]);
    expect(addPorts([], ["tcp:0"]).error).toMatch(/ports are 1-65535/);
    expect(addPorts([], ["http"]).error).toMatch(/isn't a port/);
    // a port replaces "everything", and "everything" replaces the ports
    expect(addPorts(["*"], ["*", "tcp:445"]).value).toEqual(["tcp:445"]);
    expect(addPorts(["tcp:445"], ["tcp:445", "*"]).value).toEqual(["*"]);
    expect(portsText(["*"])).toBe("everything");
    expect(portsText(["tcp:631", "tcp+udp:53", "udp:*", "icmp"])).toBe("TCP 631, TCP and UDP 53, all UDP, ping (ICMP)");
    expect(testPortProblem("tcp:631")).toBeNull();
    expect(testPortProblem("tcp:8000-8100")).toMatch(/One port/);
  });

  it("names targets and the place of a problem in words", () => {
    const options = optionMap([{ value: "network:Kids", label: "Kids", group: "Networks (every device)" }, { value: "client:0e:5e:a1:00:00:10", label: "printer", group: "Devices on SegAP networks" }]);
    expect(targetLabel("network:Kids", options)).toBe("Kids (every device)");
    expect(targetLabel("client:0e:5e:a1:00:00:10", options)).toBe("printer");
    expect(targetLabel("network:Guests", options)).toBe("Guests (every device)");
    expect(targetLabel("set:family", options)).toBe("Set family");
    expect(targetLabel("tailnet", options)).toBe("The whole tailnet");
    expect(problemPlace("rules[0].ports[0]", policy)).toBe('Rule 1 "Kids may print", ports, tcp:631');
    expect(problemPlace("rules[1].src[0]", policy)).toBe("Rule 2, from, set:family");
    expect(problemPlace("sets.family[1]", policy)).toBe("Set family, entry 2");
  });

  it("renames a set where it is used, and tells who uses it", () => {
    expect(setUsers(policy, "printers")).toEqual({ rules: [policy.rules[0]], sets: ["family"] });
    const p = renameSet(policy, "printers", "print");
    expect(Object.keys(p.sets).sort()).toEqual(["family", "print"]);
    expect(p.rules[0]!.dst).toEqual(["set:print"]);
    expect(p.sets["family"]).toEqual(["group:family", "set:print"]);
    expect(samePolicy(policy, { ...policy, sets: { family: policy.sets["family"]!, printers: policy.sets["printers"]! } })).toBe(true);
    expect(samePolicy(policy, p)).toBe(false);
  });

  it("compares tailnet blocks without their indentation", () => {
    expect(unindent("\t\t// >>> a\n\t\t{}\n  // <<< b")).toBe("// >>> a\n{}\n// <<< b");
  });
});
