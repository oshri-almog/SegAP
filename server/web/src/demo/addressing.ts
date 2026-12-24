/*
 * The address plan in the demo (ADDRESS-PLAN.md): on, with the default pool 10.192.0.0/12 and a /21 block per
 * device, given out in name order as the server does. Every network sits in its device's block but the spare
 * phone's (offline since before the plan was turned on: it would move when it connects), which shows the issue.
 * Turning the plan off and on, changing the pool and "Renumber now" work in memory with the server's rules
 * (lib/addressPlan.ts): the moved networks, the clients' new addresses, a new configuration revision, the access
 * policy applied again.
 */
import {
  addressPlanPutSchema,
  renumberSchema,
  type AddressPlanDevice,
  type AddressPlanSettings,
  type AddressPlanView,
  type RenumberResult,
} from "@segap/shared";
import { allocateBlock, cidrContains, fleetIssues, groupCidr, hostOf, moveText, renumber, type FleetNetworks } from "../lib/addressPlan";
import { parseIpv4 } from "../lib/ipv4";
import { type PhoneModel, type World, NEWER_SEGAP, clone, storeRevision } from "./world";

type Body = Record<string, unknown>;
type Answer = { status: number; body: unknown };

const ok = (body: unknown): Answer => ({ status: 200, body });
const fail = (status: number, code: string, message: string, details?: unknown): Answer => ({
  status,
  body: { error: { code, message, ...(details !== undefined ? { details } : {}) } },
});

const groupsOf = (c: Body): Body[] => (Array.isArray(c["groups"]) ? (c["groups"] as unknown[]).filter((g): g is Body => !!g && typeof g === "object") : []);

export class DemoAddressing {
  settings: AddressPlanSettings = { enabled: true, pool: "10.192.0.0/12", blockPrefix: 21 };
  private blocks = new Map<string, string>();

  constructor(
    private w: World,
    private audit: (action: string, targetType: string | null, targetId: string | null, summary: string, details?: unknown) => void,
    private pushDevice: (p: PhoneModel) => void,
    /** Applies the applied access policy again; false when none is applied. */
    private reapplyPolicy: () => boolean,
  ) {
    for (const p of this.byName()) this.ensureBlock(p);
    // the newer SegAP keeps its block in its configuration, as it keeps the access policy's share
    for (const p of w.phones) {
      if (!NEWER_SEGAP.has(p.id)) continue;
      const key = this.key(p.id);
      for (const cfg of [p.config, p.history[0]?.config]) if (cfg && key) cfg["addressing"] = key;
    }
  }

  private byName(): PhoneModel[] {
    return [...this.w.phones].sort((a, b) => a.name.localeCompare(b.name));
  }

  private key(deviceId: string): Body | null {
    const block = this.blocks.get(deviceId);
    return block ? { managed: true, block, prefix: 24 } : null;
  }

  private ensureBlock(p: PhoneModel): string | null {
    const have = this.blocks.get(p.id);
    if (have) return have;
    const block = allocateBlock(this.settings.pool, this.settings.blockPrefix, [...this.blocks.values()]);
    if (block) this.blocks.set(p.id, block);
    return block;
  }

  /* ------------------------------------------------ routes */

  /** /addressing/... ([seg] without "addressing"). */
  handle(m: string, seg: string[], b: Body): Answer {
    const path = seg.join("/");
    if (path === "" && m === "GET") return ok(this.view());
    if (path === "" && m === "PUT") {
      const parsed = addressPlanPutSchema.safeParse(b);
      if (!parsed.success) return fail(400, "invalid", parsed.error.issues[0]?.message ?? "a pool like 10.192.0.0/12", parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })));
      const before = this.settings.pool;
      this.settings = { ...this.settings, enabled: parsed.data.enabled, pool: parsed.data.pool };
      // a new pool: every device gets a new block
      if (parsed.data.pool !== before) this.blocks.clear();
      this.audit("addressing.update", "settings", null,
        `address plan ${parsed.data.enabled ? "on" : "off"}, pool ${parsed.data.pool}${parsed.data.pool !== before ? ` (was ${before})` : ""}`);
      const result = parsed.data.enabled ? this.renumberDevices() : { devices: [], policyReapplied: false };
      return ok({ result, view: this.view() });
    }
    if (path === "renumber" && m === "POST") {
      const parsed = renumberSchema.safeParse(b);
      if (!parsed.success) return fail(400, "invalid", "deviceId: a device's id");
      if (parsed.data.deviceId && !this.w.phones.some((p) => p.id === parsed.data.deviceId)) return fail(404, "not_found", "no such device");
      return ok({ result: this.renumberDevices(parsed.data.deviceId), view: this.view() });
    }
    return fail(404, "not_found", `no route ${m} /addressing/${path}`);
  }

  /** A configuration an admin saves keeps the device's block (the server's keepAddressing). */
  keepAddressing(deviceId: string, config: Body): Body {
    const key = this.key(deviceId);
    if (!this.settings.enabled || !key || !NEWER_SEGAP.has(deviceId)) return config;
    return { ...config, addressing: key };
  }

  view(): AddressPlanView {
    const devices = this.byName();
    const fleet: FleetNetworks[] = devices.map((p) => ({
      deviceId: p.id,
      name: p.name,
      block: this.settings.enabled ? (this.blocks.get(p.id) ?? null) : null,
      networks: groupsOf(p.config).map((g) => ({ id: String(g["id"] ?? ""), name: String(g["name"] ?? ""), cidr: groupCidr(g), enabled: g["enabled"] !== false })),
    }));
    const issues = fleetIssues(fleet);
    const out: AddressPlanDevice[] = devices.map((p, i) => ({
      deviceId: p.id,
      name: p.name,
      platform: p.platform ?? "android",
      online: p.online,
      block: this.blocks.get(p.id) ?? null,
      managesItself: NEWER_SEGAP.has(p.id),
      networks: fleet[i]!.networks.map((n) => ({ ...n, issues: issues.filter((x) => x.deviceId === p.id && x.groupId === n.id).map((x) => x.message) })),
    }));
    return { settings: { ...this.settings }, devices: out, issues: out.reduce((a, d) => a + d.networks.filter((n) => n.issues.length > 0).length, 0) };
  }

  /* ------------------------------------------------ renumbering */

  private renumberDevices(deviceId?: string): RenumberResult {
    if (!this.settings.enabled) return { devices: [], policyReapplied: false };
    const devices = this.byName().filter((p) => !deviceId || p.id === deviceId).map((p) => this.renumberOne(p));
    const policyReapplied = devices.some((d) => d.result === "renumbered" && d.moves.length > 0) ? this.reapplyPolicy() : false;
    return { devices, policyReapplied };
  }

  private renumberOne(p: PhoneModel): RenumberResult["devices"][number] {
    const base = { deviceId: p.id, name: p.name };
    const block = this.ensureBlock(p);
    if (!block) return { ...base, result: "failed", moves: [], message: `the pool ${this.settings.pool} has no free block left` };
    const r = renumber(p.config, block);
    const keepsKey = NEWER_SEGAP.has(p.id);
    if (!keepsKey) delete r.config["addressing"];
    const keyChanged = keepsKey && JSON.stringify(p.config["addressing"] ?? null) !== JSON.stringify(r.config["addressing"]);
    if (r.moves.length === 0 && !keyChanged) {
      return { ...base, result: "unchanged", moves: [], message: r.full.length ? `no room in ${block} for ${r.full.join(", ")}` : null };
    }
    if (!p.online) return { ...base, result: "pending", moves: r.moves, message: "offline: renumbered when it connects" };
    const what = r.moves.map(moveText).join(", ");
    storeRevision(this.w, p, r.config, "server", `address plan${what ? `: ${what}` : ""}`, "groups");
    // the devices on a moved network reconnect with the same host number in the new subnet
    for (const m of r.moves) {
      const from = m.from;
      for (const c of p.clients) {
        if (c.groupId !== m.groupId || !from || !cidrContains(from, c.ip)) continue;
        c.ip = hostOf(m.to, (parseIpv4(c.ip)! - parseIpv4(from.split("/")[0]!)!) >>> 0);
      }
      for (const n of p.ts ?? []) if (n.group === m.groupId && n.subnet) n.subnet = { cidr: m.to, approved: false };
    }
    let message: string | null = null;
    if (p.platform !== "openwrt" && r.moves.length > 0 && p.engine?.state === "RUNNING") message = "the hotspot restarted with the new subnets";
    this.audit("addressing.renumber", "device", p.id, `renumbered ${p.name} into ${block}${what ? `: ${what}` : ""}`, { block, moves: clone(r.moves) });
    this.pushDevice(p);
    return { ...base, result: "renumbered", moves: r.moves, message };
  }
}
