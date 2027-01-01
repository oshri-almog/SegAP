// @vitest-environment jsdom
/*
 * A server from the Debian package (GET /setup/status says install: "deb"): the pages name its commands, not Docker's.
 * Docker's own texts are in localconsole.test.tsx and tailscale.test.tsx.
 */
import { INSTALL_TEXTS, type TsStatus } from "@segap/shared";
import { fireEvent, screen } from "@testing-library/react";
import { beforeAll, describe, expect, it } from "vitest";
import { ApiError } from "../api/client";
import { humanize } from "../api/errors";
import { tsStatus } from "./fixtures";
import { apiError, installHarness, ok, pathOf, renderAt } from "./harness";

const h = installHarness();
const DEB = INSTALL_TEXTS.deb;

beforeAll(async () => {
  await Promise.all([import("../App"), import("../pages/admin/TailscalePage")]);
}, 120_000);

function packaged(o: { status?: Partial<TsStatus>; console?: "local"; needsSetup?: boolean } = {}) {
  h.read = (url) => {
    const p = pathOf(url);
    if (p === "/api/v1/setup/status") return ok({ needsSetup: !!o.needsSetup, install: "deb", ...(o.console ? { console: o.console } : {}) });
    if (p === "/api/v1/auth/me" && o.needsSetup) return apiError(401, "unauthenticated", "not signed in");
    if (p === "/api/v1/tailscale/status" && o.status) return ok({ ...tsStatus, ...o.status });
    return null;
  };
}
const noDocker = () => expect(document.body.textContent).not.toMatch(/docker|container/i);

describe("a server from the package", { timeout: 60_000 }, () => {
  it("Admin → Tailscale: how to log in again, and the same in the logout dialog", async () => {
    packaged();
    await renderAt("/admin/tailscale");
    expect(await screen.findByText(new RegExp("If it is logged out: run sudo segap-mgmt setup on the server's computer"))).toBeTruthy();
    fireEvent.click(await screen.findByRole("button", { name: "Log out…" }));
    expect(await screen.findByText(/To log it back in: run sudo segap-mgmt setup/)).toBeTruthy();
    noDocker();
  });

  it("the helper, tailscaled and a wrong address", async () => {
    packaged({ status: { state: "unavailable", unavailable: { reason: "helper", detail: "ENOENT" }, self: null } });
    await renderAt("/admin/tailscale");
    expect(await screen.findByText("Run sudo segap-mgmt restart on the server's computer.")).toBeTruthy();
    noDocker();
  });

  it("names the settings file when MGMT_PUBLIC_URL is another address", async () => {
    packaged({ status: { publicUrlMatches: false } });
    await renderAt("/admin/tailscale");
    expect(await screen.findByText(/set it in \/etc\/segap-mgmt\/server\.env and run sudo segap-mgmt restart\./)).toBeTruthy();
    noDocker();
  });

  it("the local console and the first setup", async () => {
    packaged({ console: "local" });
    await renderAt("/");
    expect(await screen.findByText(/^Local console on the server's computer\. Only the Tailscale settings are here/)).toBeTruthy();
    noDocker();
  });

  it("the setup page offers the command that needs no token", async () => {
    packaged({ needsSetup: true });
    await renderAt("/setup");
    expect(await screen.findByText("sudo segap-mgmt first-admin")).toBeTruthy();
    expect(screen.getByText(DEB.serverLog)).toBeTruthy();
    noDocker();
  });

  it("the console code's refusal", () => {
    const m = humanize(new ApiError(403, "console_code", "x", { install: "deb" })).message;
    expect(m).toContain(DEB.consoleLink);
    expect(m).not.toMatch(/docker/i);
  });
});
