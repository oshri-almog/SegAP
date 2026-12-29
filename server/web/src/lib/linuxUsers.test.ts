import { describe, expect, it } from "vitest";
import type { LinuxPasswordRequest, LinuxPasswordsResult, LinuxUserView } from "@segap/shared";
import { formatDate, formatDateTime } from "./format";
import { canSet, choicesBody, emptyChoices, passwordText, passwordsText, requestText } from "./linuxUsers";

const at = "2027-01-03T14:02:00.000Z";
const v = (over: Partial<LinuxUserView> = {}): LinuxUserView => ({ state: "set", by: "server", at, byThisServer: true, byUser: null, refused: null, request: null, ...over });
const req = (over: Partial<LinuxPasswordRequest> = {}): LinuxPasswordRequest => ({ state: "waiting", kind: "generated", by: "root", at, expiresAt: "2027-01-10T14:02:00.000Z", error: null, ...over });

describe("a Linux board's accounts in words", () => {
  it("says who set the password and when", () => {
    const on = formatDateTime(at);
    expect(passwordText("segapduser", v(), "yes").text).toBe(`Set by this server on ${on}`);
    expect(passwordText("segapduser", v({ byThisServer: false }), "yes").text).toBe(`Set by a management server on ${on}`);
    expect(passwordText("segapduser", v({ by: "board", byThisServer: false }), "yes").text).toBe(`Changed on the board on ${on}`);
    expect(passwordText("segapduser", v({ by: "web", byThisServer: false }), "yes").text).toBe(`Changed on the board's web page on ${on}`);
    expect(passwordText("segapduser", v({ state: "none", by: null, at: null }), "yes").text).toBe("Not set. This login is locked");
    expect(passwordText("segapmanaguser", v({ state: "missing" }), "yes").text).toBe("This board doesn't run the management server");
    expect(passwordText("segapduser", v({ state: null }), "old").text).toBe("Needs a newer SegAP on the board");
    expect(passwordText("segapduser", v({ byUser: "anna" }), "yes").text).toBe(`Set by this server (asked for by anna) on ${on}`);
  });

  it("gives the reason of a board whose helper has been down since it first connected", () => {
    const down = v({ state: null, by: null, at: null, byThisServer: false, refused: "helper" });
    expect(passwordText("segapduser", down, "yes").text).toBe("Not known yet");
    expect(requestText(down, true, "yes")!.text).toBe("SegAP's helper isn't running on the board.");
    expect(canSet(down)).toBe(false);
  });

  it("says what a new password waits for, and why one was not sent", () => {
    const until = `until ${formatDate("2027-01-10T14:02:00.000Z")}`;
    expect(requestText(v(), true, "yes")).toBeNull();
    expect(requestText(v({ request: req() }), false, "yes")!.text).toBe(`Waiting for the board. Goes out when it connects, ${until}.`);
    expect(requestText(v({ request: req({ state: "preparing" }) }), true, "yes")!.text).toMatch(/^Preparing/);
    expect(requestText(v({ request: req({ state: "failed", error: "changed" }) }), true, "yes")!.text).toBe("Not sent: it was changed on the board meanwhile.");
    expect(requestText(v({ refused: "off" }), true, "yes")!.text).toBe("Switched off on the board.");
    expect(requestText(v({ refused: "http" }), true, "yes")!.text).toBe("This board reaches the server without HTTPS. Set up HTTPS on the server first.");
    expect(requestText(v({ refused: "off", request: req() }), true, "yes")!.text).toBe(`Waiting, ${until}. Switched off on the board.`);
    expect([canSet(v()), canSet(v({ state: "none" })), canSet(v({ state: "missing" })), canSet(v({ refused: "off" }))]).toEqual([true, true, false, false]);
  });

  it("makes the request only from complete choices, and a table of the generated passwords", () => {
    expect(choicesBody(emptyChoices(), 10)).toBeNull();
    const f = emptyChoices({ segapduser: "generate" });
    expect(choicesBody(f, 10)).toEqual({ segapduser: { mode: "generate" } });
    f.segapmanaguser = { mode: "typed", password: "too short" };
    expect(choicesBody(f, 10)).toBeNull();
    f.segapmanaguser.password = "long enough";
    expect(choicesBody(f, 10)).toEqual({ segapduser: { mode: "generate" }, segapmanaguser: { mode: "typed", password: "long enough" } });
    const r: LinuxPasswordsResult = { results: [
      { deviceId: "a", deviceName: "Pi A", users: { segapduser: { ok: true, password: "aaaa-bbbb" }, segapmanaguser: { ok: true, password: null } } },
      { deviceId: "b", deviceName: "Pi B", users: { segapduser: { ok: false, code: "missing", message: "x" } } }] };
    expect(passwordsText(r)).toBe("Board\tAccount\tPassword\nPi A\tsegapduser\taaaa-bbbb");
  });
});
