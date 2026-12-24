/*
 * The access policy page's own logic (ACCESS-POLICY.md), kept pure: rule ids and order, what a target or a port
 * entry means in words, where a problem the server found is, and what the device enforcement values say.
 */
import {
  POLICY_MAX_PORTS,
  POLICY_MAX_TARGETS,
  portProblem,
  targetKind,
  type AclStatus,
  type Policy,
  type PolicyRule,
  type PolicyTargetOption,
  type ShareEnforcement,
} from "@segap/shared";

/** A rule id or a set name, as the server takes them. */
export const NAME_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;

/** The first `r<n>` no rule uses. */
export function nextRuleId(rules: Pick<PolicyRule, "id">[]): string {
  const used = new Set(rules.map((r) => r.id));
  for (let n = rules.length + 1; ; n++) if (!used.has(`r${n}`)) return `r${n}`;
}

/** [list] with the item at [i] moved by [by] places (a copy; the same list when it can't move). */
export function moveItem<T>(list: readonly T[], i: number, by: -1 | 1): T[] {
  const j = i + by;
  if (i < 0 || i >= list.length || j < 0 || j >= list.length) return [...list];
  const out = [...list];
  [out[i], out[j]] = [out[j]!, out[i]!];
  return out;
}

/** A copy of [rule] after it, with a new id and "(copy)" in its name. */
export function duplicateRule(rules: PolicyRule[], i: number): PolicyRule[] {
  const r = rules[i];
  if (!r) return rules;
  const copy: PolicyRule = { ...r, id: nextRuleId(rules), name: r.name ? `${r.name} (copy)`.slice(0, 80) : "", src: [...r.src], dst: [...r.dst], ports: [...r.ports] };
  return [...rules.slice(0, i + 1), copy, ...rules.slice(i + 1)];
}

export function emptyRule(rules: PolicyRule[]): PolicyRule {
  return { id: nextRuleId(rules), name: "", enabled: true, action: "allow", src: [], dst: [], ports: ["*"], comment: "" };
}

/* ---------------------------------------------------------------- targets */

/** A typed target as the server stores it: trimmed, a client's MAC lowercase with colons. */
export function normalizeTarget(raw: string): string {
  const t = raw.trim();
  const m = /^client:(.*)$/i.exec(t);
  if (m) {
    const hex = m[1]!.toLowerCase().replace(/[^0-9a-f]/g, "");
    if (hex.length === 12) return `client:${hex.match(/../g)!.join(":")}`;
    return `client:${m[1]!.toLowerCase()}`;
  }
  if (/^(internet|tailnet)$/i.test(t)) return t.toLowerCase();
  return t;
}

/** Why [t] can't be a target here, or null. [sets]: the policy's set names ([self]: the set being edited, which can't name itself). */
export function targetProblem(t: string, sets: string[], self?: string): string | null {
  const k = targetKind(t);
  if (!k) {
    return `"${t}" isn't something a rule can name: pick one from the list, or type host:<address or subnet>, client:<MAC>, tag:<name>, group:<name>, user:<login> or set:<name>`;
  }
  if (k === "set") {
    const name = t.slice(4);
    if (name === self) return "A set can't contain itself";
    if (!sets.includes(name)) return `There is no set named ${name}: add it under Named sets first`;
  }
  return null;
}

/** Adds what the user picked or typed to [current]: normalized, checked, without duplicates. */
export function addTargets(current: string[], next: string[], sets: string[], self?: string): { value: string[]; error: string | null } {
  const out: string[] = [];
  let error: string | null = null;
  for (const raw of next) {
    const t = normalizeTarget(raw);
    if (!t || out.includes(t)) continue;
    // what was there stays (a target the server knows no longer is still shown, to be removed by hand)
    if (current.includes(t)) {
      out.push(t);
      continue;
    }
    const why = targetProblem(t, sets, self);
    if (why) error = why;
    else out.push(t);
  }
  if (out.length > POLICY_MAX_TARGETS) return { value: out.slice(0, POLICY_MAX_TARGETS), error: `At most ${POLICY_MAX_TARGETS} entries` };
  return { value: out, error };
}

const KIND_WORDS: Record<string, string> = {
  network: "network",
  client: "device",
  segap: "SegAP device",
  board: "HaLow board",
  user: "tailnet user",
  group: "tailnet group",
  tag: "tailnet tag",
  autogroup: "tailnet autogroup",
  host: "address",
  set: "set",
};

/** How a target reads: its option's label when the server lists it, else the value in words. */
export function targetLabel(t: string, options: Map<string, PolicyTargetOption>): string {
  const o = options.get(t);
  if (o) return o.group === "Networks (every device)" ? `${o.label} (every device)` : o.label;
  const k = targetKind(t);
  if (k === "internet") return "The internet";
  if (k === "tailnet") return "The whole tailnet";
  if (k === "network") {
    const m = /^network:([^/]+)$/.exec(t);
    if (m) return `${m[1]} (every device)`;
  }
  if (k === "set") return `Set ${t.slice(4)}`;
  if (k === "host") return t.slice(5);
  if (k === "client") return `Device ${t.slice(7)}`;
  return t;
}

/** The detail a target's option gives (where it is, its subnet...), and its kind in words. */
export function targetDetail(t: string, options: Map<string, PolicyTargetOption>): string {
  const o = options.get(t);
  const k = targetKind(t);
  const kind = k ? KIND_WORDS[k] : null;
  return [o?.group && !o.group.startsWith("General") ? o.group : kind, o?.detail, o && o.label !== t ? t : null].filter(Boolean).join(" · ");
}

export function optionMap(options: PolicyTargetOption[] | undefined): Map<string, PolicyTargetOption> {
  return new Map((options ?? []).map((o) => [o.value, o]));
}

/* ---------------------------------------------------------------- ports */

/**
 * Checks what the user typed into the ports list ([current] before, [next] after): the entries kept, and why one
 * was refused. `*` covers everything, so adding a port replaces it, and adding `*` replaces the ports.
 */
export function addPorts(current: string[], next: string[]): { value: string[]; error: string | null } {
  let out: string[] = [];
  let error: string | null = null;
  for (const raw of next) {
    const p = raw.trim().toLowerCase().replace(/\s+/g, "");
    if (!p || out.includes(p)) continue;
    const why = portProblem(p);
    if (why) error = why;
    else out.push(p);
  }
  const added = out.filter((p) => !current.includes(p));
  if (added.includes("*")) out = ["*"];
  else if (added.length > 0) out = out.filter((p) => p !== "*");
  if (out.length > POLICY_MAX_PORTS) return { value: out.slice(0, POLICY_MAX_PORTS), error: `At most ${POLICY_MAX_PORTS} entries` };
  return { value: out, error };
}

/** "everything", "TCP 631, TCP 9100", "ping (ICMP)". */
export function portsText(ports: string[]): string {
  if (ports.length === 0 || ports.includes("*")) return "everything";
  return ports
    .map((p) => {
      if (p === "icmp") return "ping (ICMP)";
      const [proto = "", range = "*"] = p.split(":");
      const name = proto === "tcp+udp" ? "TCP and UDP" : proto.toUpperCase();
      return range === "*" ? `all ${name}` : `${name} ${range}`;
    })
    .join(", ");
}

/** Who-reaches-what takes one port: `*`, `icmp`, or a protocol and one port (tcp:631). */
export function testPortProblem(p: string): string | null {
  if (p === "*" || p === "icmp") return null;
  if (!/^(tcp|udp):\d{1,5}$/.test(p)) return "One port: *, icmp, or tcp: or udp: with a number (tcp:631)";
  return portProblem(p);
}

/* ---------------------------------------------------------------- what the server says */

/** Where a problem is, in words: `rules[1].src[0]` → `Rule 2 "Kids may print", from (1st entry)`. */
export function problemPlace(path: string, policy: Policy): string {
  const r = /^rules\[(\d+)\](?:\.(\w+)(?:\[(\d+)\])?)?$/.exec(path);
  if (r) {
    const i = Number(r[1]);
    const rule = policy.rules[i];
    const name = rule ? `Rule ${i + 1}${rule.name ? ` "${rule.name}"` : ""}` : `Rule ${i + 1}`;
    const field = r[2] === "src" ? "from" : r[2] === "dst" ? "to" : r[2] === "ports" ? "ports" : r[2] === "id" ? "id" : r[2];
    const value = rule && r[3] !== undefined && (r[2] === "src" || r[2] === "dst" || r[2] === "ports") ? rule[r[2]][Number(r[3])] : undefined;
    return [name, field, value].filter(Boolean).join(", ");
  }
  const s = /^sets\.([^[]+)(?:\[(\d+)\])?$/.exec(path);
  if (s) return `Set ${s[1]}${s[2] !== undefined ? `, entry ${Number(s[2]) + 1}` : ""}`;
  return path;
}

/** What a device said about its share (telemetry `acl`), in words. */
export function reportedText(s: AclStatus | null): { text: string; color?: string } {
  if (!s) return { text: "nothing reported yet", color: "dimmed" };
  if (s.error) return { text: `not applied: ${s.error}`, color: "red" };
  if (!s.applied) return { text: "not applied", color: "orange" };
  const skipped = s.skipped.length ? `, ${s.skipped.length} skipped` : "";
  return { text: `applied ${s.rules} rule${s.rules === 1 ? "" : "s"}${s.rev ? ` (${s.rev.slice(0, 8)})` : ""}${skipped}`, color: s.skipped.length ? "orange" : undefined };
}

/** What a device's share means for it, in words. */
export const ENFORCEMENT_WORDS: Record<ShareEnforcement, { text: string; color: string; tip: string }> = {
  yes: { text: "Enforced", color: "teal", tip: "The device's SegAP enforces its rules." },
  "no-cap": { text: "Not enforced: needs a SegAP update", color: "orange", tip: "Its SegAP version doesn't enforce access rules yet: it gets its rules once it announces it can." },
  "no-firewall": {
    text: "Not enforced: no firewall",
    color: "orange",
    tip: "The phone runs the Shizuku engine, which has no firewall. The root engine enforces access rules.",
  },
  nothing: { text: "No rules for it", color: "gray", tip: "No rule starts or ends on this device's networks, clients, boards or itself." },
};

/** The sets that name [name] and the rules that use it: what a rename or a delete affects. */
export function setUsers(policy: Policy, name: string): { rules: PolicyRule[]; sets: string[] } {
  const ref = `set:${name}`;
  return {
    rules: policy.rules.filter((r) => r.src.includes(ref) || r.dst.includes(ref)),
    sets: Object.entries(policy.sets)
      .filter(([n, list]) => n !== name && list.includes(ref))
      .map(([n]) => n),
  };
}

/** [policy] with set [from] renamed to [to] everywhere it is named. */
export function renameSet(policy: Policy, from: string, to: string): Policy {
  if (from === to) return policy;
  const swap = (list: string[]) => list.map((t) => (t === `set:${from}` ? `set:${to}` : t));
  const sets: Policy["sets"] = {};
  for (const [n, list] of Object.entries(policy.sets)) sets[n === from ? to : n] = swap(list);
  return { ...policy, sets, rules: policy.rules.map((r) => ({ ...r, src: swap(r.src), dst: swap(r.dst) })) };
}

/** The policy as it is compared and sent: rules and sets as they are, every field present. */
export function samePolicy(a: Policy, b: Policy): boolean {
  return JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));
}

function canonical(p: Policy): unknown {
  return {
    rules: p.rules.map((r) => ({ id: r.id, name: r.name, enabled: r.enabled, action: r.action, src: r.src, dst: r.dst, ports: r.ports, comment: r.comment })),
    sets: Object.fromEntries(Object.keys(p.sets).sort().map((k) => [k, p.sets[k]])),
    tailnet: { manage: p.tailnet.manage },
  };
}
