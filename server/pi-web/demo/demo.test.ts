/* The public demo's Pi: a reload brings back what was changed, and nothing of the mock's strange names and versions is seen. */
import { describe, expect, it } from "vitest";
import { PASSWORD, SETUP_CODE } from "../mock/pi";
import type { Scenario } from "../mock/world";
import type { Json } from "../src/types";
import { type Kept, SITUATIONS, VERSION, demoPi } from "./pi";

const START = Date.UTC(2027, 0, 1);

/** A demo, its clock, and the same one after a reload. */
function open(scenario: Scenario) {
  let t = START;
  const clock = () => t;
  let pi = demoPi({ scenario, start: START, calls: [] }, clock);
  return {
    wait: (s: number) => void (t += s * 1000),
    post: (path: string, body: Json = {}) => pi.handle("POST", path, body),
    rpc: (method: string, body: Json = {}) => pi.handle("POST", `/api/rpc/${method}`, body).body as Json,
    session: () => pi.handle("GET", "/api/session", {}).body as Json,
    reload: () => void (pi = demoPi(JSON.parse(JSON.stringify(pi.kept)) as Kept, clock)),
  };
}
type Demo = ReturnType<typeof open>;
const rename = (d: Demo, ssid: string) => {
  const { config, rev } = d.rpc("config_get");
  return d.rpc("apply", { config: { ...(config as Json), ssid }, baseRev: rev });
};
const ssid = (d: Demo) => (d.rpc("config_get")["config"] as Json)["ssid"];
const pendingId = (d: Demo) => (d.rpc("status")["pending"] as Json)["id"];

describe("the demo's Pi", () => {
  it.each(Object.keys(SITUATIONS) as Scenario[])("shows nothing of the mock's oddities: %s", (scenario) => {
    const d = open(scenario);
    if (scenario === "new") expect(d.post("/api/setup", { code: SETUP_CODE, password: PASSWORD }).status).toBe(200);
    const all = JSON.stringify([d.session(), ...["status", "usb_status", "logs", "logs_before", "upgrade_status", "upgrade_releases", "platform_get", "net_info", "mgmt_status"].map((m) => d.rpc(m))]);
    expect(all).toContain(VERSION);
    expect(all).not.toMatch(/<img|1\.0\.1-1|1\.1\.0-1|MangoPi/);
  });

  it("keeps a change over a reload, and takes back one that nobody keeps", () => {
    const d = open("usbport");
    expect(rename(d, "Renamed")).toMatchObject({ ok: true });
    d.reload();
    expect(ssid(d)).toBe("Renamed");
    d.post("/api/keep", { id: pendingId(d) });
    d.wait(70);
    d.reload();
    expect(ssid(d)).toBe("Renamed");
    rename(d, "Again");
    d.reload();
    d.wait(70);
    expect(ssid(d)).toBe("Renamed");
  });

  it("stays logged out over a reload", () => {
    const d = open("usbport");
    d.post("/api/logout");
    d.reload();
    expect(d.session()["state"]).toBe("login");
    expect(d.post("/api/login", { password: PASSWORD }).status).toBe(200);
  });
});
