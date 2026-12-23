/*
 * Firmware images, the pure parts: what a file is (shared/src/firmware.ts: an ESP32 application image, its board tag as
 * the firmware's imgtag.cpp reads it, its version), whether it fits a unit (imgTagAccept's rules), the release asset
 * names, a release's SHA256SUMS.txt, and the signed upload's canonical request (MGMT.md §12: fields 5-7 fixed).
 */
import { createHash, createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { findImageTag, imageBoardProblem, imageHasVersion, imageVersions, inspectImage, releaseAssetName } from "@segap/shared";
import { canonical, kidOf, signRequest, verifyRequest, UPLOAD_CONTENT_TYPE } from "@segap/shared/mgmt";
import { parseSums } from "../src/services/images.js";
import { fakeImage, fakeMergedImage } from "./fixtures/images.js";

const enc = (s: string) => Buffer.from(s, "latin1");

describe("firmware image checks", () => {
  it("reads the board tag as imgtag.cpp does: one, none, identical copies, conflicting ones", () => {
    expect(findImageTag(enc("..HLRBOARD=rc32;HLRHALOW=heltec;.."))).toEqual({ found: 1, board: "rc32", halow: "heltec" });
    expect(findImageTag(enc("nothing here"))).toEqual({ found: 0, board: null, halow: null });
    expect(findImageTag(enc("HLRBOARD=xiao;HLRHALOW=morse;xxHLRBOARD=xiao;HLRHALOW=morse;"))).toMatchObject({ found: 1, board: "xiao" });
    expect(findImageTag(enc("HLRBOARD=xiao;HLRHALOW=morse;xxHLRBOARD=rc32;HLRHALOW=heltec;")).found).toBe(-1);
    // the parser's own needle (no value after it) and values outside [a-z0-9]{1,7} are not tags
    expect(findImageTag(enc("HLRBOARD=;HLRBOARD=RC32;HLRHALOW=x;HLRBOARD=toolongname;HLRHALOW=a;")).found).toBe(0);
  });

  it("finds the version in the update client's name, and checks a given version as stage_flasher.py does", () => {
    const img = fakeImage({ version: "1.10.1" });
    expect(imageVersions(img)).toEqual(["1.10.1"]);
    expect(imageHasVersion(img, "1.10.1")).toBe(true);
    expect(imageHasVersion(img, "0.1")).toBe(false);
    expect(imageHasVersion(img, "10.1")).toBe(false); // right after a dot: part of another version
    expect(imageHasVersion(enc("x\x00v1.2.3\x00"), "1.2.3")).toBe(true);
  });

  it("takes an application image and says what it is; refuses other files", () => {
    expect(inspectImage(fakeImage({ version: "1.10.0" }))).toEqual({ board: "rc32", halow: "heltec", tagged: true, version: "1.10.0", problems: [], notes: [] });
    expect(inspectImage(fakeImage({ version: "1.10.0", board: "xiaoe" }))).toMatchObject({ board: "xiaoe", halow: "morse", tagged: true, problems: [] });
    const old = inspectImage(fakeImage({ version: "1.1.2", untagged: true }));
    expect(old).toMatchObject({ board: "rc32", tagged: false, problems: [] });
    expect(old.notes[0]).toMatch(/no board tag/);
    expect(inspectImage(fakeMergedImage("1.10.0")).problems[0]).toMatch(/merged image/);
    expect(inspectImage(Buffer.alloc(100_000, 1)).problems[0]).toMatch(/not an ESP32 application image/);
    expect(inspectImage(Buffer.from([0xe9, 1, 2, 3])).problems[0]).toMatch(/too small/);
    expect(inspectImage(fakeImage({ version: "1.10.0", board: "xiao", halow: "heltec" })).problems[0]).toMatch(/Morse/);
    const both = Buffer.concat([fakeImage({ version: "1.10.0" }), enc("HLRBOARD=xiao;HLRHALOW=morse;")]);
    expect(inspectImage(both).problems).toContain("the image has conflicting board tags");
  });

  it("an image fits a unit as the firmware's own check says", () => {
    const rc32 = { board: "rc32", halow: "heltec", tagged: true };
    expect(imageBoardProblem(rc32, { board: "rc32" })).toBeNull();
    expect(imageBoardProblem(rc32, { board: "xiao" })).toMatch(/for the rc32 board; this unit is a xiao/);
    expect(imageBoardProblem({ board: "xiao", halow: "morse", tagged: true }, { board: "xiaoe" })).toMatch(/xiaoe/);
    expect(imageBoardProblem({ board: "rc32", halow: null, tagged: false }, { board: "rc32" })).toBeNull();
    expect(imageBoardProblem({ board: "rc32", halow: null, tagged: false }, { board: "xiao" })).toMatch(/no board tag/);
    expect(imageBoardProblem(rc32, { board: null })).toBeNull();
  });

  it("names the release assets as the firmware's updater does, and reads SHA256SUMS.txt", () => {
    expect(releaseAssetName("rc32", "1.10.0")).toBe("HaLowRouter-v1.10.0.bin");
    expect(releaseAssetName("xiao", "1.10.0")).toBe("HaLowRouter-xiao-v1.10.0.bin");
    expect(releaseAssetName("xiaoe", "1.10.0")).toBe("HaLowRouter-xiao-elecrow-v1.10.0.bin");
    const sums = parseSums(`${"ab".repeat(32)} *HaLowRouter-v1.10.0.bin\r\n${"CD".repeat(32)}  HaLowRouter-xiao-v1.10.0.bin\njunk\n`);
    expect(sums.get("HaLowRouter-v1.10.0.bin")).toBe("ab".repeat(32));
    expect(sums.get("HaLowRouter-xiao-v1.10.0.bin")).toBe("cd".repeat(32));
    expect(sums.size).toBe(2);
  });
});

describe("the signed upload's canonical request (MGMT.md §12)", () => {
  const key = Buffer.alloc(32, 7);
  const fm = "0E5EA1000042";
  const nonce = "00112233445566778899aabb";
  const sha = createHash("sha256").update("image").digest("hex");
  const args: [string, string][] = [["confirm_s", "300"], ["sha256", sha], ["size", "5"]];

  it("fixes fields 5-7: multipart/form-data, length 0, the sha256 argument", () => {
    const c = canonical({ method: "POST", path: "/api/ota", args, contentType: "ignored", body: "ignored", nonce, fm, kid: kidOf(key), uploadSha256: sha }).toString();
    expect(c).toBe(["HLR1", "POST", "/api/ota", `9:confirm_s3:3006:sha25664:${sha}4:size1:5`, UPLOAD_CONTENT_TYPE, "0", sha, nonce, fm, kidOf(key)].join("\n"));
    const auth = signRequest(key, { method: "POST", path: "/api/ota", args, contentType: "", body: "", nonce, fm, uploadSha256: sha });
    expect(auth).toBe(`v1 kid=${kidOf(key)} nonce=${nonce} sig=${createHmac("sha256", key).update(c).digest("hex")}`);
    // a unit checks it with the sha256 argument as the body hash; another hash does not verify
    expect(verifyRequest(key, auth, { method: "POST", path: "/api/ota", args, contentType: "", body: "", fm, uploadSha256: sha })).toBe(true);
    expect(verifyRequest(key, auth, { method: "POST", path: "/api/ota", args, contentType: "", body: "", fm, uploadSha256: "0".repeat(64) })).toBe(false);
    expect(() => canonical({ method: "POST", path: "/api/ota", args, contentType: "", body: "", nonce, fm, kid: kidOf(key), uploadSha256: "XYZ" })).toThrow();
  });
});
