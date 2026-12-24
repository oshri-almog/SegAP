/*
 * The access policy in the demo (ACCESS-POLICY.md): two saved revisions, the second applied two days ago; each
 * device's share (the field phone, the car and the depot router enforce theirs, the van tablet runs Shizuku with no
 * firewall, the spare phone's SegAP is too old); and the SegAP block in the fictional tailnet policy file.
 *
 * The compiler here is a small likeness of the server's (api/src/policy/compile.ts): the same targets, the same
 * share format and block text, the same kinds of problems and warnings, enough for the page to show something true
 * about the demo's world. Saving, applying, rolling back and putting the tailnet block back work in memory.
 */
import {
  policyApplySchema,
  policyCheckSchema,
  policyPutSchema,
  policyRollbackSchema,
  policySchema,
  policyTestSchema,
  portProblem,
  targetKind,
  type AclProto,
  type AclRule,
  type AclSelector,
  type AclShare,
  type AclStatus,
  type Policy,
  type PolicyApplyResult,
  type PolicyCheckResult,
  type PolicyProblem,
  type PolicyRevisionSummary,
  type PolicyTargetOption,
  type PolicyTestResult,
  type PolicyView,
  type PolicyWarning,
  type ShareEnforcement,
} from "@segap/shared";
import { formatIpv4, inSubnet, networkCidr, networkOf, parseCidr } from "../lib/ipv4";
import { hash32 } from "./random";
import type { Tailnet } from "./tailnet";
import { type PhoneModel, type World, NEWER_SEGAP, PRINTER_MAC, ROUTER_DEPOT, clone, storeRevision } from "./world";

type Body = Record<string, unknown>;
type Answer = { status: number; body: unknown };

const DAY = 86_400_000;
const TAILNET_CIDR = "100.64.0.0/10";
const MARK_BEGIN = "// >>> SegAP access policy";
const MARK_END = "// <<< SegAP access policy";

/** The devices whose SegAP enforces a share (capability `acl`): every one but the spare phone (app 1.4). */
const CAPABLE = NEWER_SEGAP;

const ok = (body: unknown): Answer => ({ status: 200, body });
const fail = (status: number, code: string, message: string, details?: unknown): Answer => ({
  status,
  body: { error: { code, message, ...(details !== undefined ? { details } : {}) } },
});

/* ---------------------------------------------------------------- the demo's policy */

const printer = `client:${PRINTER_MAC.toLowerCase()}`;

function revision1(): Policy {
  return {
    sets: { printers: [printer] },
    rules: [
      { id: "r1", name: "Crew may print", enabled: true, action: "allow", src: ["network:Crew"], dst: ["set:printers"], ports: ["tcp:631", "tcp:9100"], comment: "" },
      { id: "r2", name: "Guest networks stay off the tailnet", enabled: true, action: "deny", src: ["network:Guests"], dst: ["tailnet"], ports: ["*"], comment: "" },
      { id: "r4", name: "Cameras stay off the internet", enabled: true, action: "deny", src: ["network:Cameras"], dst: ["internet"], ports: ["*"], comment: "" },
    ],
    tailnet: { manage: true },
  };
}

function revision2(): Policy {
  return {
    sets: { printers: [printer, "host:192.168.165.20"], vehicles: ["network:Van", "network:Car"] },
    rules: [
      { id: "r1", name: "Crew may print", enabled: true, action: "allow", src: ["network:Crew"], dst: ["set:printers"], ports: ["tcp:631", "tcp:9100"], comment: "The field printer and the one behind the depot's HaLow board." },
      { id: "r2", name: "Guest networks stay off the tailnet", enabled: true, action: "deny", src: ["network:Guests", "network:Spare"], dst: ["tailnet"], ports: ["*"], comment: "" },
      { id: "r3", name: "Ops reach the depot cameras", enabled: true, action: "allow", src: ["group:ops"], dst: ["network:Cameras"], ports: ["tcp:554", "tcp:80"], comment: "Video (RTSP) and the cameras' web pages." },
      { id: "r4", name: "Cameras stay off the internet", enabled: true, action: "deny", src: ["network:Cameras"], dst: ["internet"], ports: ["*"], comment: "" },
      { id: "r5", name: "Vehicles reach the depot staff network", enabled: true, action: "allow", src: ["set:vehicles"], dst: ["network:Staff"], ports: ["tcp:443", "tcp:445"], comment: "" },
      { id: "r6", name: "Infra may log in to the depot router", enabled: false, action: "allow", src: ["tag:infra"], dst: [`segap:${ROUTER_DEPOT}`], ports: ["tcp:22"], comment: "On while the depot Pi runs the backups." },
    ],
    tailnet: { manage: true },
  };
}

/* ---------------------------------------------------------------- the fleet as the compiler sees it */

interface Net {
  device: PhoneModel;
  id: string;
  name: string;
  cidr: string;
  enabled: boolean;
  internet: boolean;
  shareSubnet: boolean;
  seeEachOther: boolean;
  canReach: string[];
}

const arr = (v: unknown): Body[] => (Array.isArray(v) ? v.filter((x): x is Body => !!x && typeof x === "object") : []);
const str = (v: unknown) => (typeof v === "string" ? v : "");

function netsOf(p: PhoneModel): Net[] {
  return arr(p.config["groups"]).map((g) => ({
    device: p,
    id: str(g["id"]),
    name: str(g["name"]),
    cidr: networkCidr(str(g["gateway"]), typeof g["prefix"] === "number" ? g["prefix"] : 24),
    enabled: g["enabled"] !== false,
    internet: g["internet"] !== false,
    shareSubnet: g["shareSubnet"] === true,
    seeEachOther: g["devicesSeeEachOther"] !== false,
    canReach: Array.isArray(g["canReach"]) ? (g["canReach"] as unknown[]).map(String) : [],
  }));
}

function leasesOf(p: PhoneModel): { mac: string; groupId: string; ip: string; label: string }[] {
  return arr(p.config["staticLeases"]).map((l) => ({ mac: str(l["mac"]).toLowerCase(), groupId: str(l["groupId"]), ip: str(l["ip"]), label: str(l["label"]) }));
}

function linksOf(p: PhoneModel): { id: string; serial: string; cidrs: string[] }[] {
  return arr(p.config["usbLinks"]).map((l) => ({
    id: str(l["id"]),
    serial: str(l["serial"]).toUpperCase(),
    cidrs: [networkCidr(str(l["gateway"]), typeof l["prefix"] === "number" ? l["prefix"] : 24), ...(Array.isArray(l["remoteSubnets"]) ? (l["remoteSubnets"] as unknown[]).map(String) : [])].filter(Boolean),
  }));
}

/** Where a client (by MAC) is: its fixed IP's network, else where it is connected now. */
function clientPlaces(w: World, mac: string): { device: PhoneModel; groupId: string; ip: string | null; fixed: boolean }[] {
  const out: { device: PhoneModel; groupId: string; ip: string | null; fixed: boolean }[] = [];
  for (const p of w.phones) {
    for (const l of leasesOf(p)) if (l.mac === mac) out.push({ device: p, groupId: l.groupId, ip: l.ip, fixed: true });
    for (const c of p.clients) {
      if (c.mac.toLowerCase() === mac && !out.some((o) => o.device === p && o.groupId === c.groupId)) out.push({ device: p, groupId: c.groupId, ip: c.ip, fixed: false });
    }
  }
  return out;
}

/** The same network on the same device (a Net is built afresh at every lookup). */
const sameNet = (a: Net, b: Net) => a.device === b.device && a.id === b.id;

/** "a.b.c.d/p" contains "e.f.g.h[/q]". */
function cidrContains(outer: string, inner: string): boolean {
  const o = parseCidr(outer);
  const i = parseCidr(inner.includes("/") ? inner : `${inner}/32`);
  if (!o || !i) return false;
  return i[1] >= o[1] && inSubnet(i[0], networkOf(o[0], o[1]), o[1]);
}

const normCidr = (c: string) => {
  const p = parseCidr(c.includes("/") ? c : `${c}/32`);
  return p ? `${formatIpv4(networkOf(p[0], p[1]))}/${p[1]}` : c;
};

type Atom =
  | { k: "net"; net: Net }
  | { k: "mac"; mac: string }
  | { k: "self"; device: PhoneModel }
  | { k: "link"; device: PhoneModel; link: string; cidr: string | null }
  | { k: "cidr"; cidr: string }
  | { k: "internet" }
  | { k: "tailnet"; cidr: string }
  | { k: "name"; name: string };

/* ---------------------------------------------------------------- the store */

interface Saved {
  rev: number;
  policy: Policy;
  savedAt: number;
  savedBy: string | null;
  comment: string | null;
}

interface DeviceAcl {
  share: AclShare | null;
  pushedRev: string | null;
  pushedAt: number | null;
  pushError: string | null;
}

export class DemoPolicy {
  private revs: Saved[] = [];
  private appliedRev: number | null = null;
  private appliedAt: number | null = null;
  private tsWrittenAt: number | null = null;
  private tsWrittenRev: number | null = null;
  private tsError: string | null = null;
  /** The block before SegAP's last write (null: there was none), for "put the previous block back". */
  private tsPrevBlock: string | null = null;
  private acl = new Map<string, DeviceAcl>();
  private status = new Map<string, AclStatus>();
  /** When each device sent the report in [status]. */
  private statusAt = new Map<string, number>();
  /** The block can be put back once after a write (the server's tailnet_can_rollback). */
  private tsCanRollback = false;

  constructor(
    private w: World,
    private t: Tailnet,
    private audit: (action: string, targetType: string | null, targetId: string | null, summary: string, details?: unknown) => void,
    private pushDevice: (p: PhoneModel) => void,
    now: number = Date.now(),
  ) {
    this.revs = [
      { rev: 1, policy: revision1(), savedAt: now - 6 * DAY, savedBy: w.me.username, comment: "First rules: printing, guests, cameras" },
      { rev: 2, policy: revision2(), savedAt: now - 2 * DAY - 3_600_000, savedBy: w.me.username, comment: "Ops reach the cameras; vehicles reach the depot" },
    ];
    // revision 2 applied two days ago: each device's configuration carries its share, the tailnet file its block
    const at = now - 2 * DAY;
    const c = this.compile(this.revs[1]!.policy);
    for (const s of c.shares) {
      const p = this.phone(s.deviceId)!;
      const capable = CAPABLE.has(p.id);
      if (capable) {
        for (const cfg of [p.config, p.history[0]?.config]) {
          if (!cfg) continue;
          if (s.share) cfg["acl"] = clone(s.share);
          else delete cfg["acl"];
        }
      }
      this.acl.set(p.id, { share: s.share, pushedRev: capable && s.share ? s.share.rev : null, pushedAt: capable && s.share ? at : null, pushError: null });
      if (capable && s.share) {
        this.status.set(p.id, this.reported(p, s.share));
        this.statusAt.set(p.id, p.online ? now - 40_000 : p.lastSeenAt);
      }
    }
    this.t.policyFile = splice(this.t.policyFile, renderBlock(c.grants, 2));
    this.tsPrevBlock = renderBlock(this.compile(this.revs[0]!.policy).grants, 1);
    this.tsWrittenAt = at;
    this.tsCanRollback = true;
    this.tsWrittenRev = 2;
    this.appliedRev = 2;
    this.appliedAt = at;
  }

  private phone(id: string): PhoneModel | undefined {
    return this.w.phones.find((p) => p.id === id);
  }

  /** What a device says after taking its share: the van's Shizuku engine has no firewall. */
  private reported(p: PhoneModel, share: AclShare): AclStatus {
    if (p.engine?.backend === "SHIZUKU" || (p.engine === null && p.platform !== "openwrt")) {
      return { rev: share.rev, rules: share.rules.length, applied: false, skipped: [], error: "no firewall" };
    }
    return { rev: share.rev, rules: share.rules.length, applied: true, skipped: [], error: "" };
  }

  /* ------------------------------------------------ routes */

  /** /policy/... ([seg] without "policy"). */
  handle(m: string, seg: string[], b: Body): Answer {
    const path = seg.join("/");
    if (path === "" && m === "GET") return ok(this.view());
    if (path === "" && m === "PUT") {
      const parsed = policyPutSchema.safeParse(b);
      if (!parsed.success) return fail(400, "invalid", "the access policy isn't valid", parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })));
      const cur = this.revs.at(-1)?.rev ?? null;
      if (parsed.data.baseRev !== cur) return fail(409, "conflict", "the access policy changed since you opened it; reload and edit again", { rev: cur });
      return ok(this.save(parsed.data.policy, parsed.data.comment ?? null));
    }
    if (path === "check" && m === "POST") {
      const parsed = policyCheckSchema.safeParse(b);
      if (!parsed.success) return fail(400, "invalid", "the access policy isn't valid", parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })));
      return ok(this.check(parsed.data.policy, parsed.data.rev));
    }
    if (path === "apply" && m === "POST") {
      const parsed = policyApplySchema.safeParse(b);
      if (!parsed.success) return fail(400, "invalid", "rev: a saved revision");
      const r = this.revs.find((x) => x.rev === parsed.data.rev);
      if (!r) return fail(404, "not_found", "no such access policy revision");
      const problems = this.compile(r.policy).problems;
      if (problems.length) return fail(400, "invalid", `the access policy has problems: ${problems.map((p) => `${p.path}: ${p.message}`).join("; ")}`);
      return ok(this.apply(r, parsed.data.tailnet));
    }
    if (path === "test" && m === "POST") {
      const parsed = policyTestSchema.safeParse(b);
      if (!parsed.success) return fail(400, "invalid", "src, dst and port are needed");
      return ok(this.test(parsed.data.policy ?? this.revs.at(-1)?.policy ?? policySchema.parse({}), parsed.data.src, parsed.data.dst, parsed.data.port));
    }
    if (path === "targets" && m === "GET") return ok({ targets: this.targets() });
    if (path === "revisions" && m === "GET") return ok({ revisions: this.revisions() });
    if (seg[0] === "revisions" && seg[1] && m === "GET") {
      const r = this.revs.find((x) => x.rev === Number(seg[1]));
      if (!r) return fail(404, "not_found", "no such access policy revision");
      return ok({ rev: r.rev, policy: clone(r.policy), savedAt: new Date(r.savedAt).toISOString(), savedBy: r.savedBy, comment: r.comment });
    }
    if (path === "rollback" && m === "POST") {
      const parsed = policyRollbackSchema.safeParse(b);
      if (!parsed.success) return fail(400, "invalid", "rev: a saved revision");
      const r = this.revs.find((x) => x.rev === parsed.data.rev);
      if (!r) return fail(404, "not_found", "no such access policy revision");
      return ok(this.save(clone(r.policy), parsed.data.comment ?? `back to rev ${r.rev}`));
    }
    if (path === "tailnet/rollback" && m === "POST") {
      if (!this.tsCanRollback) {
        return fail(409, "conflict", this.tsWrittenAt ? "the tailnet block was already put back; apply the policy to write it again" : "SegAP hasn't written the tailnet policy file yet");
      }
      return ok(this.writeTailnet(null, this.tsWrittenRev, this.tsPrevBlock));
    }
    return fail(404, "not_found", `no route ${m} /policy/${path}`);
  }

  /** Applies the applied revision again (the address plan moved networks its rules name); false when none is applied. */
  reapply(): boolean {
    const r = this.revs.find((x) => x.rev === this.appliedRev);
    if (!r || this.compile(r.policy).problems.length > 0) return false;
    this.apply(r, true);
    return true;
  }

  /** GET /devices/:id/acl */
  deviceShare(p: PhoneModel): Answer {
    const a = this.acl.get(p.id);
    return ok({
      share: a?.share ?? null,
      pushedRev: a?.pushedRev ?? null,
      pushedAt: a?.pushedAt ? new Date(a.pushedAt).toISOString() : null,
      pushError: a?.pushError ?? null,
      status: this.status.get(p.id) ?? null,
      statusAt: this.status.has(p.id) && this.statusAt.has(p.id) ? new Date(this.statusAt.get(p.id)!).toISOString() : null,
      capable: CAPABLE.has(p.id),
    });
  }

  /** An admin's configuration save keeps the device's share as the policy set it (the server's keepShare). */
  keepShare(deviceId: string, config: Body): Body {
    const a = this.acl.get(deviceId);
    if (!a) return config;
    const out = { ...config };
    if (a.share) out["acl"] = clone(a.share);
    else delete out["acl"];
    return out;
  }

  /** What the device telemetry says about the share (telemetry `acl`). */
  telemetryOf(deviceId: string): AclStatus | null {
    return this.status.get(deviceId) ?? null;
  }

  /* ------------------------------------------------ reads */

  view(): PolicyView {
    const r = this.revs.at(-1);
    const api = this.t.credentials.api;
    return {
      rev: r?.rev ?? null,
      policy: r ? clone(r.policy) : { rules: [], sets: {}, tailnet: { manage: false } },
      savedAt: r ? new Date(r.savedAt).toISOString() : null,
      savedBy: r?.savedBy ?? null,
      comment: r?.comment ?? null,
      appliedRev: this.appliedRev,
      appliedAt: this.appliedAt ? new Date(this.appliedAt).toISOString() : null,
      tailnet: {
        canRead: !!api?.canReadPolicy,
        canWrite: !!api?.canWritePolicy,
        writtenAt: this.tsWrittenAt ? new Date(this.tsWrittenAt).toISOString() : null,
        writtenRev: this.tsWrittenRev,
        lastError: this.tsError,
        canRollback: this.tsCanRollback,
      },
    };
  }

  private revisions(): PolicyRevisionSummary[] {
    return [...this.revs].reverse().map((r) => ({
      rev: r.rev,
      savedAt: new Date(r.savedAt).toISOString(),
      savedBy: r.savedBy,
      comment: r.comment,
      rules: r.policy.rules.length,
      applied: r.rev === this.appliedRev,
    }));
  }

  private save(policy: Policy, comment: string | null): PolicyView {
    const rev = (this.revs.at(-1)?.rev ?? 0) + 1;
    this.revs.push({ rev, policy: clone(policy), savedAt: Date.now(), savedBy: this.w.me.username, comment });
    this.audit("policy.save", "policy", String(rev), `access policy rev ${rev} saved (${policy.rules.length} rules)${comment ? `: ${comment}` : ""}`);
    return this.view();
  }

  /** The machines of the tailnet a tailnet name stands for. */
  private machines(name: string): { ip: string; name: string }[] {
    const groups = policyGroups(this.t.policyFile);
    const owners = name.startsWith("group:") ? (groups[name] ?? []) : name.startsWith("user:") ? [name.slice(5)] : [];
    return this.t.devices
      .filter((d) => d.authorized !== false && !d.external)
      .filter((d) =>
        name.startsWith("tag:") ? d.tags.includes(name)
          : name === "autogroup:member" ? !d.tags.length && !!d.owner
            : name === "autogroup:tagged" ? d.tags.length > 0
              : !d.tags.length && !!d.owner && owners.includes(d.owner),
      )
      .flatMap((d) => (d.ips[0] ? [{ ip: d.ips[0], name: d.name }] : []));
  }

  targets(): PolicyTargetOption[] {
    const out: PolicyTargetOption[] = [
      { value: "internet", label: "The internet", group: "General" },
      { value: "tailnet", label: "The whole tailnet", group: "General", detail: TAILNET_CIDR },
    ];
    const names = new Map<string, string[]>();
    for (const p of this.w.phones) for (const g of netsOf(p)) if (g.name.trim()) names.set(g.name.trim(), [...(names.get(g.name.trim()) ?? []), p.name]);
    for (const [name, devs] of [...names].sort((a, b) => a[0].localeCompare(b[0]))) {
      out.push({ value: `network:${name}`, label: name, group: "Networks (every device)", detail: devs.join(", ") });
    }
    for (const p of this.w.phones) for (const g of netsOf(p)) out.push({ value: `network:${p.id}/${g.id}`, label: `${g.name} on ${p.name}`, group: "Networks (one device)", detail: g.cidr });
    const clients = new Map<string, { label: string; detail: string }>();
    for (const p of this.w.phones) {
      for (const l of leasesOf(p)) if (l.mac) clients.set(l.mac, { label: l.label || l.mac, detail: `${l.mac} · fixed ${l.ip} on ${p.name}` });
      for (const c of p.clients) {
        const mac = c.mac.toLowerCase();
        if (!clients.has(mac)) clients.set(mac, { label: c.hostname || mac, detail: `${mac} · seen on ${p.name}` });
      }
    }
    for (const [mac, c] of clients) out.push({ value: `client:${mac}`, label: c.label, group: "Devices on SegAP networks", detail: c.detail });
    for (const p of this.w.phones) out.push({ value: `segap:${p.id}`, label: p.name, group: "SegAP phones and routers", detail: p.platform === "openwrt" ? "router" : "phone" });
    for (const p of this.w.phones) for (const l of linksOf(p)) out.push({ value: `board:${l.serial}`, label: `Board ${l.serial} on ${p.name}`, group: "HaLow boards" });
    const tags = new Set<string>([...policyTags(this.t.policyFile), ...this.t.devices.flatMap((d) => d.tags)]);
    for (const t of [...tags].sort()) out.push({ value: t, label: t, group: "Tailnet tags" });
    const groups = policyGroups(this.t.policyFile);
    for (const g of Object.keys(groups).sort()) out.push({ value: g, label: g, group: "Tailnet groups", detail: groups[g]!.join(", ") });
    const users = new Set(this.t.devices.map((d) => d.owner).filter((x): x is string => !!x));
    for (const u of [...users].sort()) out.push({ value: `user:${u}`, label: u, group: "Tailnet users" });
    for (const a of ["autogroup:member", "autogroup:tagged", "autogroup:internet"]) out.push({ value: a, label: a, group: "Tailnet autogroups" });
    return out;
  }

  /* ------------------------------------------------ compiling */

  private expand(p: Policy, targets: string[], seen = new Set<string>()): string[] {
    const out: string[] = [];
    for (const t of targets) {
      if (targetKind(t) === "set") {
        const name = t.slice(4);
        if (seen.has(name)) continue;
        out.push(...this.expand(p, p.sets[name] ?? [], new Set([...seen, name])));
      } else out.push(t);
    }
    return out;
  }

  private atoms(p: Policy, targets: string[]): Atom[] {
    const out: Atom[] = [];
    const nets = this.w.phones.flatMap(netsOf);
    for (const t of this.expand(p, targets)) {
      const k = targetKind(t);
      if (k === "network") {
        const one = /^network:([0-9a-f-]{36})\/([a-z0-9]+)$/.exec(t);
        for (const n of nets) if (n.enabled && (one ? n.device.id === one[1] && n.id === one[2] : n.name === t.slice(8))) out.push({ k: "net", net: n });
      } else if (k === "client") out.push({ k: "mac", mac: t.slice(7) });
      else if (k === "segap") {
        const d = this.phone(t.slice(6));
        if (d) out.push({ k: "self", device: d });
      } else if (k === "board") {
        for (const d of this.w.phones) for (const l of linksOf(d)) if (l.serial === t.slice(6).toUpperCase()) out.push({ k: "link", device: d, link: l.id, cidr: null });
      } else if (k === "internet") out.push({ k: "internet" });
      else if (k === "tailnet") out.push({ k: "tailnet", cidr: TAILNET_CIDR });
      else if (k === "host") {
        const cidr = normCidr(t.slice(5));
        let behind: Atom | null = null;
        for (const d of this.w.phones) for (const l of linksOf(d)) if (!behind && l.cidrs.some((c) => cidrContains(c, cidr))) behind = { k: "link", device: d, link: l.id, cidr };
        out.push(behind ?? { k: "cidr", cidr });
      } else if (k === "user" || k === "group" || k === "tag" || k === "autogroup") out.push({ k: "name", name: t });
    }
    return out;
  }

  private local(a: Atom, d: PhoneModel): boolean {
    if (a.k === "net") return a.net.device === d;
    if (a.k === "self" || a.k === "link") return a.device === d;
    if (a.k === "mac") return clientPlaces(this.w, a.mac).some((c) => c.device === d);
    return false;
  }

  /** [a] in [d]'s own terms ([dst]: a client elsewhere is its fixed IP). */
  private selectors(a: Atom, d: PhoneModel, dst: boolean): AclSelector[] {
    switch (a.k) {
      case "net":
        return a.net.device === d ? [{ group: a.net.id }] : a.net.cidr ? [{ cidr: a.net.cidr }] : [];
      case "mac": {
        const places = clientPlaces(this.w, a.mac);
        const here = places.filter((c) => c.device === d);
        if (here.length) return here.map((c) => ({ group: c.groupId, mac: a.mac }));
        const fixed = places.find((c) => c.fixed && c.ip);
        return dst && fixed ? [{ cidr: `${fixed.ip}/32` }] : [];
      }
      case "self":
        return a.device === d ? [{ self: true }] : a.device.tailnetIp ? [{ tailnet: `${a.device.tailnetIp}/32` }] : [];
      case "link":
        return a.device === d ? [{ link: a.link, ...(a.cidr ? { cidr: a.cidr } : {}) }] : a.cidr ? [{ cidr: a.cidr }] : [];
      case "cidr":
        return [{ cidr: a.cidr }];
      case "internet":
        return [{ internet: true }];
      case "tailnet":
        return [{ tailnet: a.cidr }];
      case "name":
        return this.machines(a.name).map((m) => ({ tailnet: `${m.ip}/32` }));
    }
  }

  compile(p: Policy): { problems: PolicyProblem[]; warnings: PolicyWarning[]; shares: { deviceId: string; share: AclShare | null; enforcement: ShareEnforcement; changed: boolean }[]; grants: Grant[] } {
    const problems = policyProblems(p);
    const warnings: PolicyWarning[] = [];
    const warn = (rule: string | null, message: string) => {
      if (!warnings.some((x) => x.message === message)) warnings.push({ rule, message });
    };
    if (problems.length) return { problems, warnings, shares: this.w.phones.map((d) => ({ deviceId: d.id, share: null, enforcement: "nothing", changed: false })), grants: [] };

    for (const r of p.rules) {
      if (!r.enabled) continue;
      const label = r.name || r.id;
      const src = this.atoms(p, r.src);
      const dst = this.atoms(p, r.dst);
      for (const t of this.expand(p, [...r.src, ...r.dst])) {
        if (targetKind(t) === "network" && this.atoms(p, [t]).length === 0) warn(r.id, `${label}: ${t} matches no enabled network now`);
        if (["user", "group", "tag", "autogroup"].includes(targetKind(t) ?? "") && t !== "autogroup:internet" && this.machines(t).length === 0) {
          warn(r.id, `${label}: ${t} matches no tailnet machine now (SegAP devices enforce nothing for it until one appears)`);
        }
      }
      for (const s of src) {
        for (const x of dst) {
          if (s.k === "net" && x.k === "net" && sameNet(s.net, x.net)) {
            warn(r.id, `${label}: devices on the same network (${s.net.name} on ${s.net.device.name}) reach each other through the access point: "devices see each other" decides there, not the rule`);
          }
        }
      }
      if (src.some((a) => a.k === "internet")) warn(r.id, `${label}: the internet as a source never matches (devices on SegAP networks are behind NAT)`);
      const tailnetish = [...src, ...dst].some((a) => a.k === "tailnet" || a.k === "name");
      if (r.action === "deny" && tailnetish) warn(r.id, `${label}: Tailscale's policy can't deny; SegAP devices enforce this rule where they forward the traffic, but the tailnet's own grants may still allow it elsewhere`);
      if (r.action === "allow" && src.some((a) => a.k === "name" || a.k === "tailnet")) {
        for (const x of dst) if (x.k === "net" && !x.net.shareSubnet) warn(r.id, `${label}: ${x.net.name} on ${x.net.device.name} isn't shared into the tailnet (share subnet is off): the tailnet can't reach it`);
      }
    }

    const shares = this.w.phones.map((d) => {
      const rules: AclRule[] = [];
      for (const r of p.rules) {
        if (!r.enabled) continue;
        const src = this.atoms(p, r.src);
        const dst = this.atoms(p, r.dst);
        if (![...src, ...dst].some((a) => this.local(a, d))) continue;
        const s = src.flatMap((a) => this.selectors(a, d, false));
        const x = dst.flatMap((a) => this.selectors(a, d, true));
        if (!s.length || !x.length) continue;
        const parts = protoParts(r.ports);
        parts.forEach((part, n) => rules.push({ id: parts.length > 1 ? `${r.id}#${n + 1}` : r.id, action: r.action, src: s, dst: x, proto: part.proto, ports: part.ports }));
      }
      const share: AclShare | null = rules.length ? { rev: shareRev(rules), rules } : null;
      // as the server: against the share in the device's configuration; a device that can't enforce one never holds
      // one, so against the share it was last given
      const now = CAPABLE.has(d.id) ? ((d.config["acl"] as { rev?: string } | undefined)?.rev ?? null) : (this.acl.get(d.id)?.share?.rev ?? null);
      const enforcement: ShareEnforcement = !share ? "nothing" : !CAPABLE.has(d.id) ? "no-cap" : d.platform !== "openwrt" && d.engine?.backend === "SHIZUKU" ? "no-firewall" : "yes";
      if (enforcement === "no-cap") warn(null, `${d.name} doesn't enforce access rules yet (update its SegAP)`);
      if (enforcement === "no-firewall") warn(null, `${d.name} runs the Shizuku engine, which has no firewall: its share isn't enforced (use the root engine)`);
      return { deviceId: d.id, share, enforcement, changed: (share?.rev ?? null) !== now };
    });
    return { problems, warnings, shares, grants: p.tailnet.manage ? this.grants(p) : [] };
  }

  private grants(p: Policy): Grant[] {
    const out: Grant[] = [];
    for (const r of p.rules) {
      if (!r.enabled || r.action !== "allow") continue;
      const src = this.atoms(p, r.src);
      const dst = this.atoms(p, r.dst);
      if (![...src, ...dst].some((a) => a.k === "name" || a.k === "tailnet")) continue;
      const side = (list: Atom[], isDst: boolean): string[] =>
        list.flatMap((a) => {
          if (a.k === "name") return [a.name];
          if (a.k === "tailnet") return ["*"];
          if (a.k === "net") return isDst ? (a.net.shareSubnet && a.net.cidr ? [a.net.cidr] : []) : a.net.device.tailnetIp ? [a.net.device.tailnetIp] : [];
          if (a.k === "mac") return isDst ? clientPlaces(this.w, a.mac).filter((c) => c.fixed && c.ip).map((c) => c.ip!) : [];
          if (a.k === "cidr" || (a.k === "link" && a.cidr)) return [a.k === "cidr" ? a.cidr : a.cidr!];
          if (a.k === "self") return a.device.tailnetIp ? [a.device.tailnetIp] : [];
          return [];
        });
      const s = [...new Set(side(src, false))];
      const d = [...new Set(side(dst, true))];
      if (s.length && d.length) out.push({ src: s, dst: d, ip: grantIp(r.ports), rule: r.name || r.id });
    }
    return out;
  }

  check(p: Policy, rev?: number): PolicyCheckResult {
    const c = this.compile(p);
    const api = this.t.credentials.api;
    const nextRev = rev ?? (this.revs.at(-1)?.rev ?? 0) + 1;
    return {
      problems: c.problems,
      warnings: c.warnings,
      devices: c.shares.map((s) => {
        const d = this.phone(s.deviceId)!;
        return { deviceId: d.id, name: d.name, platform: d.platform ?? "android", online: d.online, enforcement: s.enforcement, share: s.share, changed: s.changed, status: this.status.get(d.id) ?? null };
      }),
      tailnet: {
        managed: p.tailnet.manage,
        canRead: !!api?.canReadPolicy,
        canWrite: !!api?.canWritePolicy,
        grants: c.grants.map((g) => ({ src: g.src, dst: g.dst, ip: g.ip })),
        block: p.tailnet.manage && c.problems.length === 0 ? renderBlock(c.grants, nextRev) : "",
        current: (() => {
          const b = findBlock(this.t.policyFile);
          return b === null ? null : unindentBlock(b);
        })(),
        error: null,
      },
    };
  }

  /* ------------------------------------------------ applying */

  private apply(r: Saved, withTailnet: boolean): PolicyApplyResult {
    const c = this.compile(r.policy);
    const devices: PolicyApplyResult["devices"] = [];
    for (const s of c.shares) {
      const p = this.phone(s.deviceId)!;
      const prev = this.acl.get(p.id) ?? { share: null, pushedRev: null, pushedAt: null, pushError: null };
      this.acl.set(p.id, { ...prev, share: s.share });
      if (!s.changed) devices.push({ deviceId: p.id, name: p.name, result: "unchanged", message: null });
      else if (!CAPABLE.has(p.id)) devices.push({ deviceId: p.id, name: p.name, result: "skipped", message: "this device's SegAP doesn't enforce access rules yet" });
      else if (!p.online) devices.push({ deviceId: p.id, name: p.name, result: "pending", message: "offline: it gets its share when it connects" });
      else {
        const next = clone(p.config);
        if (s.share) next["acl"] = clone(s.share);
        else delete next["acl"];
        storeRevision(this.w, p, next, "server", `access policy rev ${r.rev}`, "acl");
        this.acl.set(p.id, { share: s.share, pushedRev: s.share?.rev ?? null, pushedAt: Date.now(), pushError: null });
        if (s.share) {
          this.status.set(p.id, this.reported(p, s.share));
          this.statusAt.set(p.id, Date.now());
        } else this.status.delete(p.id);
        this.pushDevice(p);
        devices.push({ deviceId: p.id, name: p.name, result: "pushed", message: null });
      }
    }
    let tailnet: PolicyApplyResult["tailnet"] = { result: "skipped", message: null };
    if (withTailnet) tailnet = this.writeTailnet(r.policy.tailnet.manage ? renderBlock(c.grants, r.rev) : null, r.rev);
    else if (r.policy.tailnet.manage) tailnet = { result: "skipped", message: "the tailnet block wasn't written" };
    this.appliedRev = r.rev;
    this.appliedAt = Date.now();
    const count = (k: string) => devices.filter((x) => x.result === k).length;
    this.audit("policy.apply", "policy", String(r.rev),
      `access policy rev ${r.rev} applied: ${count("pushed")} pushed, ${count("pending")} waiting, ${count("failed")} failed, ${count("skipped")} not enforced; tailnet ${tailnet.result}`,
      { devices, tailnet });
    return { rev: r.rev, devices, tailnet };
  }

  /** Writes [block] (null: removes it; [restore]: puts that block back) into the demo's tailnet policy file. */
  private writeTailnet(block: string | null, rev: number | null, restore?: string | null): PolicyApplyResult["tailnet"] {
    if (!this.t.credentials.api?.canWritePolicy) return { result: "skipped", message: "the Tailscale API credential can't change the tailnet policy file" };
    const prev = findBlock(this.t.policyFile);
    const want = restore !== undefined ? restore : block;
    const next = want === null ? removeBlock(this.t.policyFile) : splice(this.t.policyFile, want);
    if (next === this.t.policyFile) return { result: "unchanged", message: null };
    this.t.policyFile = next;
    this.tsPrevBlock = prev === null ? null : unindentBlock(prev);
    this.tsWrittenAt = Date.now();
    this.tsWrittenRev = rev;
    this.tsError = null;
    // a rollback is undone by applying again, not by another rollback
    this.tsCanRollback = restore === undefined;
    this.audit("policy.tailnet.write", "policy", rev ? String(rev) : null,
      restore !== undefined ? "the tailnet policy file's SegAP block was put back" : want ? `the tailnet policy file's SegAP block was written (rev ${rev})` : "the SegAP block was removed from the tailnet policy file");
    return { result: "written", message: null };
  }

  /* ------------------------------------------------ who reaches what */

  private within(a: Atom, b: Atom): boolean {
    if (a.k === "net" && b.k === "net") return sameNet(a.net, b.net);
    if (a.k === "mac" && b.k === "mac") return a.mac === b.mac;
    if (a.k === "mac" && b.k === "net") return clientPlaces(this.w, a.mac).some((c) => c.device === b.net.device && c.groupId === b.net.id);
    if (a.k === "self" && b.k === "self") return a.device === b.device;
    if (a.k === "link" && b.k === "link") return a.device === b.device && a.link === b.link && (!b.cidr || (!!a.cidr && cidrContains(b.cidr, a.cidr)));
    if (a.k === "cidr" && b.k === "cidr") return cidrContains(b.cidr, a.cidr);
    if (a.k === "internet" && b.k === "internet") return true;
    if ((a.k === "tailnet" || a.k === "name") && b.k === "tailnet") return true;
    if (a.k === "name" && b.k === "name") {
      if (a.name === b.name) return true;
      const mine = new Set(this.machines(a.name).map((m) => m.ip));
      return mine.size > 0 && [...mine].every((ip) => this.machines(b.name).some((m) => m.ip === ip));
    }
    return false;
  }

  test(p: Policy, srcT: string, dstT: string, port: string): PolicyTestResult {
    const sa = this.atoms(p, [srcT]);
    const da = this.atoms(p, [dstT]);
    const describe = (t: string) => (targetKind(t) === "segap" ? (this.phone(t.slice(6))?.name ?? t) : t);
    for (const r of p.rules) {
      if (!r.enabled) continue;
      const rs = this.atoms(p, r.src);
      const rd = this.atoms(p, r.dst);
      if (!sa.some((a) => rs.some((b) => this.within(a, b))) || !da.some((a) => rd.some((b) => this.within(a, b))) || !portCovered(r.ports, port)) continue;
      const by = new Set<string>();
      for (const a of [...sa, ...da]) {
        if (a.k === "net") by.add(a.net.device.name);
        if (a.k === "self" || a.k === "link") by.add(a.device.name);
        if (a.k === "mac") for (const c of clientPlaces(this.w, a.mac)) by.add(c.device.name);
      }
      if (r.action === "allow" && [srcT, dstT].some((t) => ["tailnet", "user", "group", "tag", "autogroup"].includes(targetKind(t) ?? ""))) by.add("the tailnet policy");
      return {
        decision: r.action,
        rule: { id: r.id, name: r.name },
        explanation: `${r.action === "allow" ? "Allowed" : "Denied"} by "${r.name || r.id}" (rule ${p.rules.indexOf(r) + 1}).`,
        enforcedBy: [...by],
      };
    }
    const s = sa.find((a): a is Extract<Atom, { k: "net" }> => a.k === "net");
    const d = da.find((a): a is Extract<Atom, { k: "net" }> => a.k === "net");
    let explanation = `No rule matches: the networks' own settings decide between ${describe(srcT)} and ${describe(dstT)}.`;
    if (s && d && s.net.device === d.net.device) {
      explanation = sameNet(s.net, d.net)
        ? `No rule matches: on ${s.net.device.name}, "devices see each other" is ${s.net.seeEachOther ? "on" : "off"} for ${s.net.name}.`
        : `No rule matches: on ${s.net.device.name}, ${s.net.name} ${s.net.canReach.includes(d.net.id) ? "can" : "can't"} reach ${d.net.name} (its "can reach" setting).`;
    } else if (s && da.some((a) => a.k === "internet")) {
      explanation = `No rule matches: on ${s.net.device.name}, ${s.net.name}'s internet is ${s.net.internet ? "on" : "off"}.`;
    }
    return { decision: "settings", rule: null, explanation, enforcedBy: [] };
  }
}

/* ---------------------------------------------------------------- pure parts (as the server's) */

interface Grant {
  src: string[];
  dst: string[];
  ip: string[];
  rule: string;
}

function policyProblems(p: Policy): PolicyProblem[] {
  const out: PolicyProblem[] = [];
  const checkTarget = (t: string, path: string) => {
    const k = targetKind(t);
    if (!k) out.push({ path, message: `"${t}" isn't a target (network:, client:, segap:, board:, internet, tailnet, user:, group:, tag:, autogroup:, host:, set:)` });
    else if (k === "set" && !(t.slice(4) in p.sets)) out.push({ path, message: `${t}: there is no such set` });
  };
  const ids = new Set<string>();
  p.rules.forEach((r, i) => {
    if (ids.has(r.id)) out.push({ path: `rules[${i}].id`, message: `the rule id ${r.id} is used twice` });
    ids.add(r.id);
    r.src.forEach((t, j) => checkTarget(t, `rules[${i}].src[${j}]`));
    r.dst.forEach((t, j) => checkTarget(t, `rules[${i}].dst[${j}]`));
    r.ports.forEach((port, j) => {
      const m = portProblem(port);
      if (m) out.push({ path: `rules[${i}].ports[${j}]`, message: m });
    });
  });
  for (const [name, list] of Object.entries(p.sets)) list.forEach((t, j) => checkTarget(t, `sets.${name}[${j}]`));
  return out;
}

function protoParts(ports: string[]): { proto: AclProto; ports: string[] }[] {
  if (ports.includes("*")) return [{ proto: "any", ports: [] }];
  const by: Record<"tcp" | "udp" | "tcp udp", string[]> = { tcp: [], udp: [], "tcp udp": [] };
  let all: Record<string, boolean> = {};
  let icmp = false;
  for (const p of ports) {
    if (p === "icmp") {
      icmp = true;
      continue;
    }
    const [proto = "", range = "*"] = p.split(":");
    const key = proto === "tcp+udp" ? "tcp udp" : (proto as "tcp" | "udp");
    if (range === "*") all = { ...all, [key]: true };
    else by[key].push(range);
  }
  const out: { proto: AclProto; ports: string[] }[] = [];
  for (const k of ["tcp", "udp", "tcp udp"] as const) if (all[k] || by[k].length) out.push({ proto: k, ports: all[k] ? [] : by[k] });
  if (icmp) out.push({ proto: "icmp", ports: [] });
  return out;
}

function grantIp(ports: string[]): string[] {
  if (ports.includes("*")) return ["*"];
  return ports.flatMap((p) => (p === "icmp" ? ["icmp:*"] : p.startsWith("tcp+udp:") ? [`tcp:${p.slice(8)}`, `udp:${p.slice(8)}`] : [p]));
}

function shareRev(rules: AclRule[]): string {
  const s = JSON.stringify(rules);
  return (hash32(s).toString(16).padStart(8, "0") + hash32(s, 0x2545f491).toString(16).padStart(8, "0")).slice(0, 12);
}

/** The same port test as the server's who-reaches-what. */
function portCovered(rulePorts: string[], q: string): boolean {
  if (rulePorts.includes("*")) return true;
  if (q === "*") return false;
  if (q === "icmp") return rulePorts.includes("icmp");
  const [qp, qn] = q.split(":");
  const n = Number(qn);
  return rulePorts.some((rp) => {
    if (rp === "icmp") return false;
    const [proto = "", range = "*"] = rp.split(":");
    const protos = proto === "tcp+udp" ? ["tcp", "udp"] : [proto];
    if (!protos.includes(qp ?? "") && !(qp === "tcp+udp" && protos.length === 2)) return false;
    if (range === "*") return true;
    const [lo = 0, hi = lo] = range.split("-").map(Number);
    return n >= lo && n <= hi;
  });
}

function oneLine(s: string): string {
  return s.replace(/[\r\n\u2028\u2029]+/g, " ").slice(0, 120);
}

/** The block's lines, unindented (the server's renderBlock with indent ""). */
export function renderBlock(grants: Grant[], rev: number): string {
  const lines = [`${MARK_BEGIN} rev ${rev} (managed by the SegAP server: changes here are replaced)`];
  for (const g of grants) lines.push(`${JSON.stringify({ src: g.src, dst: g.dst, ip: g.ip })}, // ${oneLine(g.rule)}`);
  if (grants.length === 0) lines.push("// (no grants)");
  lines.push(MARK_END);
  return lines.join("\n");
}

/** The block in [text] as it is there (indented), or null. */
export function findBlock(text: string): string | null {
  const b = text.indexOf(MARK_BEGIN);
  if (b < 0) return null;
  const e = text.indexOf(MARK_END, b);
  if (e < 0) return null;
  const start = text.lastIndexOf("\n", b) + 1;
  const nl = text.indexOf("\n", e);
  return text.slice(start, nl < 0 ? text.length : nl);
}

function unindentBlock(block: string): string {
  return block
    .split("\n")
    .map((l) => l.replace(/^[ \t]+/, ""))
    .join("\n");
}

/** [text] with its block replaced by [block] (each line indented as the grants are), or added at the top of the grants. */
function splice(text: string, block: string): string {
  const indent = "\t\t";
  const lines = block.split("\n").map((l) => indent + l).join("\n");
  const cur = findBlock(text);
  if (cur !== null) return text.replace(cur, lines);
  const g = /"grants"\s*:\s*\[[^\n]*\n/.exec(text);
  if (g) return text.slice(0, g.index + g[0].length) + lines + "\n" + text.slice(g.index + g[0].length);
  return text.replace(/^\{\n/, `{\n\t"grants": [\n${lines}\n\t],\n`);
}

function removeBlock(text: string): string {
  const cur = findBlock(text);
  return cur === null ? text : text.replace(`${cur}\n`, "");
}

/** The policy file's groups (group:name → members). */
function policyGroups(text: string): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const m of text.matchAll(/"(group:[^"]+)"\s*:\s*\[([^\]]*)\]/g)) out[m[1]!] = [...m[2]!.matchAll(/"([^"]+)"/g)].map((x) => x[1]!);
  return out;
}

function policyTags(text: string): string[] {
  return [...new Set([...text.matchAll(/"(tag:[a-z0-9-]+)"\s*:/gi)].map((m) => m[1]!))];
}

