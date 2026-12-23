/*
 * HaLowRouter signed management (docs/MGMT.md in the HaLowRouter repository): the server's signer
 * (@segap/shared/mgmt) against the shared test vectors, byte for byte.
 *
 * fixtures/mgmt_vectors.json is a copy of HaLowRouter firmware/tests/mgmt_vectors.json, written by
 * firmware/tools/mgmt_ref.py (`python mgmt_ref.py vectors`), copied on 2026-12-23 (sha256 48ebb8a9…7e284e). The
 * firmware, the SegAP app, segapd and this server must all reproduce it. When the firmware repository is at hand,
 * HLR_VECTORS=<path to its mgmt_vectors.json> makes this test also check that the copy is still the same.
 */
import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  argsProblem, canonical, canonArgs, completePairing, decField, encField, encKey, fmOf, hexEqual, kidOf, mgmtSig, pairKey, pairProof,
  parseAuth, replySig, signRequest, verifyRequest, x25519Pub, x25519Shared, type MgmtArg,
} from "@segap/shared/mgmt";

interface Vectors {
  key: string;
  kid: string;
  fm: string;
  requests: { name: string; method: string; path: string; args: [string, string][]; content_type: string; body: string; nonce: string; fm: string;
    canonical: string; auth: string }[];
  replies: { nonce: string; status: number; next: string; body: string; rsig: string }[];
  mgmt: { challenge: string; body: string; rsig: string };
  pair: { server_priv: string; server_pub: string; unit_priv: string; unit_pub: string; shared: string; fm: string; key: string; kid: string; proof: string };
  enc: { enc_key: string; fields: { path: string; plaintext: string; iv: string; value: { enc: string } }[] };
  invalid_requests: { why: string; args: [string, string][] }[];
}

const FIXTURE = new URL("./fixtures/mgmt_vectors.json", import.meta.url);
const raw = readFileSync(FIXTURE, "utf8");
const v = JSON.parse(raw) as Vectors;
const key = Buffer.from(v.key, "hex");

describe("signed management: the shared vectors", () => {
  it("is the firmware's file (when HLR_VECTORS points at it)", () => {
    const other = process.env["HLR_VECTORS"];
    if (!other || !existsSync(other)) return;
    expect(JSON.parse(readFileSync(other, "utf8"))).toEqual(v);
  });

  it("derives the key id", () => {
    expect(kidOf(key)).toBe(v.kid);
    expect(kidOf(Buffer.from(v.pair.key, "hex"))).toBe(v.pair.kid);
  });

  it("builds every canonical string and X-HLR-Auth header byte for byte", () => {
    expect(v.requests.length).toBeGreaterThanOrEqual(6);
    for (const r of v.requests) {
      const req = { method: r.method, path: r.path, args: r.args as MgmtArg[], contentType: r.content_type, body: r.body, nonce: r.nonce, fm: r.fm };
      expect(canonical({ ...req, kid: v.kid }).toString("utf8"), r.name).toBe(r.canonical);
      expect(signRequest(key, req), r.name).toBe(r.auth);
      // the unit's side of it
      expect(verifyRequest(key, r.auth, req), r.name).toBe(true);
      expect(verifyRequest(key, r.auth, { ...req, body: r.body + " " }), r.name).toBe(false);
      expect(parseAuth(r.auth)).toEqual({ kid: v.kid, nonce: r.nonce, sig: r.auth.slice(-64) });
    }
  });

  it("counts argument lengths in UTF-8 bytes of the decoded strings", () => {
    expect(canonArgs([["note", "שלום"]])).toBe("4:note8:שלום");
    expect(canonArgs([])).toBe("");
    expect(canonArgs([["since", ""]])).toBe("5:since0:");
  });

  it("refuses what the unit refuses: duplicate, empty or 'plain' keys, and unsignable paths", () => {
    for (const bad of v.invalid_requests) {
      expect(argsProblem(bad.args), bad.why).not.toBeNull();
      expect(() => canonical({ method: "GET", path: "/api/x", args: bad.args, contentType: "", body: "", nonce: v.requests[0]!.nonce, fm: v.fm, kid: v.kid }), bad.why).toThrow();
    }
    expect(() => canonical({ method: "GET", path: "/api/a b", args: [], contentType: "", body: "", nonce: v.requests[0]!.nonce, fm: v.fm, kid: v.kid })).toThrow();
    expect(() => canonical({ method: "GET", path: "/api/x?y=1", args: [], contentType: "", body: "", nonce: v.requests[0]!.nonce, fm: v.fm, kid: v.kid })).toThrow();
  });

  it("checks reply signatures, errors and empty bodies included", () => {
    for (const r of v.replies) {
      expect(replySig(key, r.nonce, r.status, r.next, r.body)).toBe(r.rsig);
      expect(hexEqual(replySig(key, r.nonce, r.status, r.next, Buffer.from(r.body, "utf8")), r.rsig)).toBe(true);
      expect(hexEqual(replySig(key, r.nonce, r.status + 1, r.next, r.body), r.rsig)).toBe(false);
    }
  });

  it("checks the GET /api/mgmt challenge signature", () => {
    expect(mgmtSig(key, v.mgmt.challenge, v.mgmt.body)).toBe(v.mgmt.rsig);
  });

  it("pairs with X25519: public keys, shared secret, key, kid and proof", () => {
    const p = v.pair;
    const sPriv = Buffer.from(p.server_priv, "hex");
    const uPriv = Buffer.from(p.unit_priv, "hex");
    expect(x25519Pub(sPriv).toString("hex")).toBe(p.server_pub);
    expect(x25519Pub(uPriv).toString("hex")).toBe(p.unit_pub);
    const shared = x25519Shared(uPriv, Buffer.from(p.server_pub, "hex"));
    expect(shared.toString("hex")).toBe(p.shared);
    expect(x25519Shared(sPriv, Buffer.from(p.unit_pub, "hex")).toString("hex")).toBe(p.shared);
    const k = pairKey(shared, p.server_pub, p.unit_pub, p.fm);
    expect(k.toString("hex")).toBe(p.key);
    expect(pairProof(k, p.server_pub, p.unit_pub, p.fm)).toBe(p.proof);
    // the server's side of the unit's answer
    const answer = { ok: true, pub: p.unit_pub, kid: p.kid, fm: p.fm, proof: p.proof };
    const done = completePairing(sPriv, answer, p.fm);
    expect(done.key.toString("hex")).toBe(p.key);
    expect(done.kid).toBe(p.kid);
    expect(() => completePairing(sPriv, { ...answer, proof: "0".repeat(64) }, p.fm)).toThrow(/proof/);
    expect(() => completePairing(sPriv, { ...answer, kid: "0".repeat(16) }, p.fm)).toThrow(/key id/);
    expect(() => completePairing(sPriv, answer, "AABBCCDDEEFF")).toThrow(/not AABBCCDDEEFF/);
  });

  it("encrypts secret fields with AES-256-GCM, the path as the AAD", () => {
    expect(encKey(key).toString("hex")).toBe(v.enc.enc_key);
    for (const f of v.enc.fields) {
      expect(encField(key, f.path, f.plaintext, Buffer.from(f.iv, "hex"))).toEqual(f.value);
      expect(decField(key, f.path, f.value)).toBe(f.plaintext);
      // another field's path does not decrypt it
      expect(() => decField(key, f.path === "halow.pass" ? "wifi.ap_pass" : "halow.pass", f.value)).toThrow();
    }
    // a random IV each time
    expect(encField(key, "halow.pass", "x").enc).not.toBe(encField(key, "halow.pass", "x").enc);
  });

  it("writes factory MACs as the protocol does", () => {
    expect(fmOf("28:84:85:9D:DD:EC")).toBe("2884859DDDEC");
    expect(fmOf("2884859dd8ec")).toBe("2884859DD8EC");
    expect(fmOf("00:00:00:00:00:00")).toBeNull();
    expect(fmOf("")).toBeNull();
  });
});
