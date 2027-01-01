// @vitest-environment jsdom
/*
 * Firmware images in the UI: the Firmware images page (the list; an admin's upload, which reads the file's board tag
 * and version before it is sent and shows its progress; the import of a release; others only see the list), the
 * "Install a server image" choice on a unit's Actions tab (only images of its board; not for a unit before 1.10), and a
 * rollout from a server image.
 */
import type { FirmwareImage, FirmwarePlan, NodeSummary } from "@segap/shared";
import { fireEvent, screen, within } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { admin, mgmtNone, nodes } from "./fixtures";
import { type Answer, installHarness, ok, pathOf, renderAt } from "./harness";

const h = installHarness();

beforeAll(async () => {
  await Promise.all([import("../App"), import("../pages/firmware/FirmwarePage"), import("../pages/jobs/WaveJobPages")]);
}, 120_000);

const iso = (agoMs: number) => new Date(Date.now() - agoMs).toISOString();
const yesterday = iso(86_400_000); // one time for all: the list is sorted by it
const image = (over: Partial<FirmwareImage>): FirmwareImage => ({
  id: "f1", filename: "HaLowRouter-v1.10.0.bin", version: "1.10.0", board: "rc32", halow: "heltec", tagged: true, size: 2_912_448,
  sha256: "ab".repeat(32), notes: "HaLowRouter v1.10.0 release", source: "github", sourceUrl: "https://example.org/HaLowRouter-v1.10.0.bin", createdAt: yesterday,
  user: { id: "u-admin", username: "admin" }, inUse: 0, ...over,
});
const images = [image({}), image({ id: "f2", filename: "HaLowRouter-xiao-v1.10.0.bin", board: "xiao", halow: "morse", sha256: "cd".repeat(32) })];

const caps = { api: 1, sign: true, enc: true, confirm: true, check: true, rev: true, mask: true, fwVerify: true, tunnel: true, ota: true };
const KID = "ba7d4e6aec199216";
const unit110: NodeSummary = {
  ...nodes[0]!, fw: "1.10.0", board: "rc32", manage: { path: "signed", reason: null, message: null },
  via: { ...nodes[0]!.via!, adminApproved: true, signs: true, usbPair: true, blob: true },
  mgmt: { ...mgmtNone, capable: true, caps, paired: true, kid: KID, pairedAt: iso(3_600_000), unit: { paired: true, kid: KID, at: iso(60_000) }, defaultPass: false },
};
const unit19: NodeSummary = { ...unit110, fw: "1.9.0", mgmt: { ...unit110.mgmt, caps: { ...caps, ota: false } } };

const writes = (method: string, path: string) => h.requests.filter((r) => r.method === method && pathOf(r.url) === path);
const reads = (answers: Record<string, Answer>) => {
  h.read = (url) => answers[pathOf(url)] ?? null;
};

/** XMLHttpRequest as the upload uses it: records what is sent, reports progress, answers [answer]. */
function stubXhr(answer: Answer) {
  const sent: { url: string; headers: Record<string, string>; body: unknown }[] = [];
  class FakeXhr {
    status = 0;
    statusText = "";
    responseText = "";
    withCredentials = false;
    upload: { onprogress: ((e: { lengthComputable: boolean; loaded: number; total: number }) => void) | null } = { onprogress: null };
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    onabort: (() => void) | null = null;
    private url = "";
    private headers: Record<string, string> = {};
    open(_m: string, url: string) {
      this.url = url;
    }
    setRequestHeader(k: string, v: string) {
      this.headers[k] = v;
    }
    abort() {}
    send(body: unknown) {
      sent.push({ url: this.url, headers: this.headers, body });
      setTimeout(() => {
        this.upload.onprogress?.({ lengthComputable: true, loaded: 50, total: 100 });
        setTimeout(() => {
          this.status = answer.status;
          this.responseText = JSON.stringify(answer.body);
          this.onload?.();
        }, 30);
      }, 10);
    }
  }
  globalThis.XMLHttpRequest = FakeXhr as unknown as typeof XMLHttpRequest;
  return sent;
}

/** A fictional application image: magic, the application descriptor, the board tag and the version text. */
function imageFile(version: string, board = "rc32"): File {
  const b = new Uint8Array(100_000);
  b[0] = 0xe9;
  b.set([0x32, 0x54, 0xcd, 0xab], 32);
  b.set(new TextEncoder().encode(`HLRBOARD=${board};HLRHALOW=${board === "rc32" ? "heltec" : "morse"};`), 4096);
  b.set(new TextEncoder().encode(`\0HaLowRouter/${version}\0`), 8192);
  return new File([b], `HaLowRouter-v${version}.bin`, { type: "application/octet-stream" });
}

const realXhr = globalThis.XMLHttpRequest;
afterEach(() => {
  globalThis.XMLHttpRequest = realXhr;
});

describe("firmware images in the UI", { timeout: 60_000 }, () => {
  it("lists the images: version, board, file, hash; admins get upload, import, download and delete", async () => {
    reads({ "/api/v1/firmware-images": ok({ images }) });
    await renderAt("/firmware");
    expect(await screen.findByRole("button", { name: "Delete HaLowRouter-xiao-v1.10.0.bin" })).toBeTruthy();
    expect(screen.getAllByText("RC32").length).toBeGreaterThan(0);
    expect(screen.getAllByText("XIAO (Seeed HaLow module)").length).toBeGreaterThan(1);
    expect(screen.getByText("Upload an image")).toBeTruthy();
    expect(screen.getByText("Import a release from GitHub")).toBeTruthy();
    expect(screen.getAllByRole("link", { name: /Download/ })[0]!.getAttribute("href")).toBe("/api/v1/firmware-images/f1/download");
    fireEvent.click(screen.getByRole("button", { name: "Delete HaLowRouter-xiao-v1.10.0.bin" }));
    const dialog = await screen.findByRole("dialog", { name: "Delete HaLowRouter-xiao-v1.10.0.bin?" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
    await vi.waitFor(() => expect(writes("DELETE", "/api/v1/firmware-images/f2")).toHaveLength(1));
  });

  it("operators see the list only", async () => {
    reads({ "/api/v1/firmware-images": ok({ images }), "/api/v1/auth/me": ok({ user: { ...admin, role: "operator" } }) });
    await renderAt("/firmware");
    expect(await screen.findAllByText("HaLowRouter v1.10.0 release")).toHaveLength(2);
    expect(screen.queryByText("Upload an image")).toBeNull();
    expect(screen.queryByRole("link", { name: /Download/ })).toBeNull();
  });

  it("an upload reads the file's board and version first, shows its progress, and sends the bytes with its name and version", async () => {
    reads({ "/api/v1/firmware-images": ok({ images: [] }) });
    const sent = stubXhr(ok({ image: image({ id: "f9", filename: "HaLowRouter-v1.10.3.bin", version: "1.10.3", source: "upload" }) }));
    await renderAt("/firmware");
    expect(await screen.findByText("No images yet")).toBeTruthy();
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    fireEvent.change(input, { target: { files: [imageFile("1.10.3")] } });
    await vi.waitFor(() => expect((screen.getByLabelText(/^Version/) as HTMLInputElement).value).toBe("1.10.3"));
    expect(screen.getByText("read from the image")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Upload" }));
    expect(await screen.findByLabelText("Upload progress")).toBeTruthy();
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]!.url).toBe("/api/v1/firmware-images?filename=HaLowRouter-v1.10.3.bin&version=1.10.3");
    expect(sent[0]!.headers["Content-Type"]).toBe("application/octet-stream");
    expect(sent[0]!.headers["x-requested-with"]).toBe("segap-ui");
    expect((sent[0]!.body as File).name).toBe("HaLowRouter-v1.10.3.bin");
    expect(await screen.findByText(/firmware 1\.10\.3 for the RC32/)).toBeTruthy();
  });

  it("a file that is not an application image is refused before it is sent", async () => {
    reads({ "/api/v1/firmware-images": ok({ images: [] }) });
    await renderAt("/firmware");
    await screen.findByText("No images yet");
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    fireEvent.change(input, { target: { files: [new File([new Uint8Array(100_000)], "notes.bin")] } });
    expect(await screen.findByText("Not a HaLowRouter application image")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Upload" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("imports a release for the boards chosen", async () => {
    reads({ "/api/v1/firmware-images": ok({ images: [] }) });
    h.write = () => ok({ images: [image({})], skipped: [{ board: "xiao", reason: "the release has no HaLowRouter-xiao-v1.10.0.bin" }] });
    await renderAt("/firmware");
    fireEvent.change(await screen.findByLabelText("Release"), { target: { value: "v1.10.0" } });
    fireEvent.click(screen.getByRole("checkbox", { name: "XIAO (Seeed HaLow module)" }));
    expect(screen.getByText(/HaLowRouter-v1\.10\.0\.bin, HaLowRouter-xiao-v1\.10\.0\.bin/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Import" }));
    await vi.waitFor(() => expect(writes("POST", "/api/v1/firmware-images/import")).toHaveLength(1));
    expect(writes("POST", "/api/v1/firmware-images/import")[0]!.body).toEqual({ version: "1.10.0", boards: ["rc32", "xiao"] });
    expect(await screen.findByText(/the release has no HaLowRouter-xiao-v1\.10\.0\.bin/)).toBeTruthy();
  });

  it("a unit's Actions: install a server image of its board, with a verify timer", async () => {
    reads({ "/api/v1/nodes/n1": ok({ node: unit110, status: null, statusAt: null, devices: [] }), "/api/v1/firmware-images": ok({ images }) });
    h.write = (_m, url) => (pathOf(url) === "/api/v1/nodes/n1/install-image"
      ? ok({ message: "BASE took the image of 1.10.0: it restarts into it", pending: null, node: unit110 }) : ok({}));
    await renderAt("/nodes/n1/actions");
    expect(await screen.findByText("Install a server image")).toBeTruthy();
    const picker = screen.getAllByLabelText("Image").find((el) => el instanceof HTMLInputElement && el.type !== "hidden") as HTMLInputElement;
    fireEvent.click(picker);
    await vi.waitFor(() => expect(screen.getAllByRole("option", { hidden: true }).some((o) => /HaLowRouter-xiao/.test(o.textContent ?? ""))).toBe(true));
    const options = screen.getAllByRole("option", { hidden: true });
    const xiao = options.find((o) => /HaLowRouter-xiao/.test(o.textContent ?? ""))!;
    expect(xiao.textContent).toMatch(/for the xiao board; this unit is a rc32/);
    fireEvent.click(options.find((o) => /HaLowRouter-v1\.10\.0\.bin/.test(o.textContent ?? ""))!);
    fireEvent.click(screen.getByRole("button", { name: "Install image" }));
    const dialog = await screen.findByRole("dialog", { name: "Install HaLowRouter-v1.10.0.bin on BASE?" });
    expect(within(dialog).getByText(/checks its length and SHA-256 before it switches/)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Install and restart" }));
    await vi.waitFor(() => expect(writes("POST", "/api/v1/nodes/n1/install-image")).toHaveLength(1));
    expect(writes("POST", "/api/v1/nodes/n1/install-image")[0]!.body).toEqual({ imageId: "f1", confirmS: 300 });
  });

  it("a unit before 1.10 is told why it takes no server image", async () => {
    reads({ "/api/v1/nodes/n1": ok({ node: unit19, status: null, statusAt: null, devices: [] }), "/api/v1/firmware-images": ok({ images }) });
    await renderAt("/nodes/n1/actions");
    expect(await screen.findByText(/Not for this unit now: its firmware takes no image from the server \(HaLowRouter 1\.10 adds signed uploads\)/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Install image" })).toBeNull();
  });

  it("a rollout from a server image: planned and started with its imageId", async () => {
    const plan: FirmwarePlan = {
      ok: true, version: "1.10.0", problems: [], image: { id: "f1", version: "1.10.0", board: "rc32", size: 2_912_448, sha256: "ab".repeat(32), filename: "HaLowRouter-v1.10.0.bin" },
      lanes: [{ lane: "n1", name: "BASE", units: [{ nodeId: "n1", name: "BASE", role: "ap", online: true, fw: "1.9.9", force: false, skip: false, ok: true, problems: [], warnings: [] }] }],
    };
    reads({ "/api/v1/nodes": ok({ nodes: [unit110] }), "/api/v1/firmware-images": ok({ images }) });
    h.write = (_m, url) => (pathOf(url) === "/api/v1/jobs/firmware/plan" ? ok(plan) : ok({ job: { id: "12" } }));
    await renderAt("/jobs/new/firmware?source=image&image=f1");
    expect(await screen.findByText("From a server image")).toBeTruthy();
    const units = (await screen.findAllByLabelText("Units")).find((el) => el instanceof HTMLInputElement && el.type !== "hidden") as HTMLInputElement;
    fireEvent.click(units);
    await vi.waitFor(() => expect(screen.getAllByRole("option", { hidden: true }).some((o) => /^BASE/.test(o.textContent ?? ""))).toBe(true));
    fireEvent.click(screen.getAllByRole("option", { hidden: true }).find((o) => /^BASE/.test(o.textContent ?? ""))!);
    fireEvent.click(screen.getByRole("button", { name: "Show the plan" }));
    await vi.waitFor(() => expect(writes("POST", "/api/v1/jobs/firmware/plan")).toHaveLength(1));
    expect(writes("POST", "/api/v1/jobs/firmware/plan")[0]!.body).toEqual({ nodeIds: ["n1"], imageId: "f1" });
    expect(await screen.findByText(/handed once to each phone or router/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Start the rollout" }));
    await vi.waitFor(() => expect(writes("POST", "/api/v1/jobs/firmware")).toHaveLength(1));
    expect(writes("POST", "/api/v1/jobs/firmware")[0]!.body).toEqual({ nodeIds: ["n1"], imageId: "f1", confirmS: 300 });
  });
});
