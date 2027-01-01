/*
 * The contract with segapd: the page calls only methods of the design's allow-list, the pretend Pi answers in the shapes
 * of the Go code, and nothing leaves the page that must not.
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { createPi } from "../mock/pi";
import { type Scenario, SCENARIOS } from "../mock/world";
import { type Json, METHODS, type Method } from "./types";

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const OPENWRT = here("../../../openwrt/");
const GO = `${OPENWRT}segapd/internal/`;

/** The page's own source files. */
const sources = (readdirSync(here("."), { recursive: true }) as string[])
  .map((f) => f.replace(/\\/g, "/"))
  .filter((f) => /\.tsx?$/.test(f) && !/\.test\.tsx?$|^test\//.test(f))
  .map((f) => ({ name: f, text: readFileSync(here(f), "utf8") }));

// the openwrt folder is not there where only the server is built
describe.skipIf(!existsSync(`${OPENWRT}PI-DESIGN.md`))("the design's allow-list", () => {
  const section = readFileSync(`${OPENWRT}PI-DESIGN.md`, "utf8").replace(/\r/g, "").split("**Allow-list**")[1]!.split("\n### ")[0]!;
  const names = (part: string) => [...section.split(`- ${part}: `)[1]!.split("\n- ")[0]!.split("\n\n")[0]!.matchAll(/`([a-z_]+)`/g)].map((m) => m[1]!);

  it("is the page's", () => {
    expect(Object.keys(METHODS).sort()).toEqual([...names("Read"), ...names("Write")].sort());
  });

  it("has every method the page calls", () => {
    const called = new Set<string>();
    for (const { text } of sources) {
      for (const m of text.matchAll(/\brpc(?:<[^()]*>)?\(\s*("[^"]*"|`[^`]*`|[^,)]*)/g)) called.add(m[1]!);
    }
    // the two ends of a USB port change, the switch of the management connection, and the function itself
    const known = { "`usb_port_${how}`": ["usb_port_keep", "usb_port_revert"], 'on ? "mgmt_connect" : "mgmt_disconnect"': ["mgmt_connect", "mgmt_disconnect"], "method: Method": [] } as Record<string, string[]>;
    const list = [...called].flatMap((c) => known[c] ?? [c.replace(/"/g, "")]);
    expect(list.filter((m) => !(m in METHODS))).toEqual([]);
    expect(list.length).toBeGreaterThan(30);
    for (const never of ["confirm", "usb_console", "teardown", "upgrade"]) expect(list).not.toContain(never);
  });

  it("is kept by the pretend Pi, unknown arguments included", () => {
    const pi = createPi();
    const post = (path: string, body: Json) => pi.handle("POST", path, body, "segap-ui").status;
    expect(post("/api/rpc/confirm", { token: "x" })).toBe(403);
    expect(post("/api/rpc/upgrade_release", { version: "1.1.0-1", base: "https://example.com" })).toBe(400);
    expect(post("/api/rpc/status", {})).toBe(200);
    expect(pi.handle("POST", "/api/rpc/status", {}).status).toBe(403);
  });
});

describe.skipIf(!existsSync(GO))("the password of segapduser", () => {
  // Planned (PI-USERS-DESIGN.md, 13.3). The console's "login" is the system's own prompt, where segapduser can't log in.
  it("is promised for the USB console only when that has a login of SegAP's", () => {
    const has = /"segap"|"segap "/.test(readFileSync(`${GO}linux/usbport/console.go`, "utf8"));
    const texts = [...sources, ...[`${OPENWRT}package/linux/install.sh`, `${GO}linux/roothelper/passwd_linux.go`].map((name) => ({ name, text: readFileSync(name, "utf8") }))];
    const says = texts.filter((t) => /SegAP over the USB cable|web page and (on )?(its )?USB console/.test(t.text)).map((t) => t.name);
    if (!has) expect(says).toEqual([]);
  });
});

describe.skipIf(!existsSync(GO))("the pretend Pi's answers", () => {
  /** The JSON names of a Go struct's fields, and which of them are always there. */
  function fields(file: string, struct: string): { all: Set<string>; always: string[] } {
    const text = readFileSync(GO + file, "utf8");
    const body = new RegExp(`type ${struct} struct \\{([\\s\\S]*?)\\n\\}`).exec(text)?.[1];
    if (!body) throw new Error(`no struct ${struct} in ${file}`);
    const tags = [...body.matchAll(/`json:"([^",]+)([^"]*)"`/g)];
    return { all: new Set(tags.map((m) => m[1]!)), always: tags.filter((m) => !m[2]!.includes("omitempty")).map((m) => m[1]!) };
  }
  const ask = (scenario: Scenario, method: Method, params: Json = {}) => createPi({ scenario }).handle("POST", `/api/rpc/${method}`, params, "segap-ui").body as Json;
  const like = (value: unknown, file: string, struct: string, more: string[] = []) => {
    const f = fields(file, struct);
    const keys = Object.keys(value as Json);
    expect(keys.filter((k) => !f.all.has(k) && !more.includes(k)), `${struct}: unknown`).toEqual([]);
    expect(f.always.filter((k) => !keys.includes(k)), `${struct}: missing`).toEqual([]);
  };
  const each = (list: unknown, file: string, struct: string, more?: string[]) => (list as Json[]).forEach((x) => like(x, file, struct, more));

  it.each(Object.keys(SCENARIOS).filter((s) => s !== "new" && s !== "login") as Scenario[])("have segapd's shapes: %s", (scenario) => {
    const st = ask(scenario, "status");
    like(st, "status/status.go", "Status");
    each(st["groups"], "status/status.go", "Group");
    each(st["clients"], "status/status.go", "Client");
    each(st["radios"], "status/status.go", "Radio");
    for (const g of st["groups"] as Json[]) if (g["ts"]) like(g["ts"], "ts/ops.go", "NodeStatus");
    like(st["tailscale"], "ts/ops.go", "Info");
    const usb = ask(scenario, "usb_status");
    like(usb, "usb/status.go", "Status");
    each(usb["links"], "usb/status.go", "LinkStatus");
    each(usb["boards"], "usb/status.go", "BoardInfo", [...fields("usb/scan.go", "Board").all]);
    each(usb["devices"], "usb/board.go", "Device", ["linkId"]);
    for (const l of usb["links"] as Json[]) if (l["board"]) each((l["board"] as Json)["units"], "usb/board.go", "Unit");
    const net = ask(scenario, "net_info");
    like(net, "linux/api/api.go", "NetInfo");
    each(net["uplinks"], "render/types.go", "Iface");
    const p = ask(scenario, "platform_get");
    like(p, "linux/api/api.go", "PlatformInfo");
    like(p["platform"], "linux/platform/platform.go", "Settings");
    each(p["radios"], "linux/platform/platform.go", "Radio");
    each(p["usb"], "linux/facts/usb.go", "UsbTrouble");
    like(ask(scenario, "mgmt_status"), "mgmt/agent.go", "StatusView");
    like(ask(scenario, "config_get"), "apply/controller.go", "ConfigGetResult");
    each(ask(scenario, "upgrade_releases")["releases"], "remoteup/remoteup.go", "Release");
  });

  it("masks every password but the one of secret_get", () => {
    const pi = createPi();
    const read: Method[] = ["status", "config_get", "logs", "usb_status", "ts_info", "mgmt_status", "upgrade_status", "net_info", "platform_get"];
    for (const m of read) expect(JSON.stringify(pi.handle("POST", `/api/rpc/${m}`, {}, "segap-ui").body), m).not.toContain("mock-1234");
    expect(JSON.stringify(pi.handle("POST", "/api/rpc/board_get", { id: "u1", what: "config" }, "segap-ui").body)).not.toContain("mock-1234");
  });
});

describe("the page's source", () => {
  it("keeps nothing in the browser, writes nothing to the console, and makes no HTML of texts", () => {
    for (const { name, text } of sources) {
      expect(text, name).not.toMatch(/localStorage|sessionStorage|indexedDB|document\.cookie|console\.\w+\(|dangerouslySetInnerHTML|innerHTML|insertAdjacentHTML|\beval\(/);
    }
  });

  it("loads nothing from the internet", () => {
    for (const { name, text } of sources) {
      const links = [...text.matchAll(/https?:\/\/[^\s"'`)<]+/g)].map((m) => m[0]);
      // where the user may go on their own, and examples in fields
      expect(links.filter((l) => !/^https:\/\/(login\.tailscale\.com\/admin\/machines|segap-mgmt\.example\.ts\.net|\$\{)/.test(l)), name).toEqual([]);
    }
  });
});
