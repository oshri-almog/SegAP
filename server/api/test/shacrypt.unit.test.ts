/*
 * SHA-512-crypt (src/shacrypt.ts) against the published test vectors of "Unix crypt using SHA-256 and SHA-512" (Ulrich
 * Drepper, version 0.6), and its worker thread. The vectors' passwords are the publication's own.
 */
import { afterAll, describe, expect, it } from "vitest";
import { LINUX_HASH_RE, linuxPasswordProblem } from "@segap/shared";
import { newSalt, sha512crypt, ShaCryptWorker } from "../src/shacrypt.js";

/** [salt as given, rounds as given, password, the hash string as published] */
const VECTORS: [string, number, string, string][] = [
  ["saltstring", 5000, "Hello world!",
    "$6$saltstring$svn8UoSVapNtMuq1ukKS4tPQd8iKwSMHWjl/O817G3uBnIFNjnQJuesI68u4OTLiBFdcbYEdFCoEOfaS35inz1"],
  ["saltstringsaltstring", 10000, "Hello world!",
    "$6$rounds=10000$saltstringsaltst$OW1/O6BYHV6BcXZu8QVeXbDWra3Oeqh0sbHbbMCVNSnCM/UrjmM0Dp8vOuZeHBy/YTBmSK6H9qs/y3RnOaw5v."],
  ["toolongsaltstring", 5000, "This is just a test",
    "$6$rounds=5000$toolongsaltstrin$lQ8jolhgVRVhY4b5pZKaysCLi0QBxGoNeKQzQ3glMhwllF7oGDZxUhx1yxdYcz/e1JSbq3y6JMxxl8audkUEm0"],
  ["anotherlongsaltstring", 1400, "a very much longer text to encrypt.  This one even stretches over morethan one line.",
    "$6$rounds=1400$anotherlongsalts$POfYwTEok97VWcjxIiSOjiykti.o/pQs.wPvMxQ6Fm7I6IoYN3CmLs66x9t0oSwbtEW7o7UmJEiDwGqd8p4ur1"],
  ["short", 77777, "we have a short salt string but not a short password",
    "$6$rounds=77777$short$WuQyW2YR.hBNpjjRhpYD/ifIw05xdfeEyQoMxIXbkvr0gge1a1x3yRULJ5CCaUeOxFmtlcGZelFl5CxtgfiAc0"],
  ["asaltof16chars..", 123456, "a short string",
    "$6$rounds=123456$asaltof16chars..$BtCwjqMJGx5hrJhZywWvt0RLE8uZ4oPwcelCjmw2kSYu.Ec6ycULevoBK25fs2xXgMNrCzIMVcgEJAstJeonj1"],
  ["roundstoolow", 10, "the minimum number is still observed",
    "$6$rounds=1000$roundstoolow$kUMsbe306n21p9R.FRkW3IGn.S9NPN0x50YhH1xhLsPuWGsUSklZt58jaTfF4ZEQpyUNGc0dqbpBYYBaHHrsX."],
];

const worker = new ShaCryptWorker();
afterAll(() => worker.stop());

describe("SHA-512-crypt", () => {
  it.each(VECTORS)("matches the published vector (salt %s, %d rounds)", (salt, rounds, password, published) => {
    // the first vector is written without its rounds: 5,000 is the format's default, and the hash is the same
    expect(sha512crypt(password, salt, rounds).replace("$rounds=5000$", "$")).toBe(published.replace("$rounds=5000$", "$"));
  });

  it("makes hashes a board accepts, in a worker, with a new salt each time", async () => {
    const [a, b] = await Promise.all([worker.hash("fake-password-for-tests", 5000), worker.hash("fake-password-for-tests", 5000)]);
    for (const h of [a!, b!]) {
      expect(h).toMatch(LINUX_HASH_RE);
      const [, , , salt] = h.split("$");
      expect(sha512crypt("fake-password-for-tests", salt!, 5000)).toBe(h);
    }
    expect(a).not.toBe(b);
    expect(newSalt()).toMatch(/^[./0-9A-Za-z]{16}$/);
  });

  it("starts again after its worker ended, and an ended worker answers what it owed", async () => {
    const w = new ShaCryptWorker();
    const owed = w.hash("fake-password-for-tests", 200_000);
    w.stop();
    await expect(owed).rejects.toThrow(/worker stopped/);
    expect(await w.hash("fake-password-for-tests", 5000)).toMatch(LINUX_HASH_RE);
    w.stop();
  });

  it("makes a hash asked for while its idle worker is ending", async () => {
    const w = new ShaCryptWorker(20);
    for (let i = 0; i < 15; i++) {
      expect(await w.hash("fake-password-for-tests", 1000)).toMatch(/^\$6\$rounds=1000\$/);
      // around the moment the worker is ended
      await new Promise((r) => setTimeout(r, 14 + i));
    }
    // and at that very moment
    w.stop();
    const next = w.hash("fake-password-for-tests", 1000);
    w.stop();
    await expect(next).rejects.toThrow(/worker stopped/);
    const again = w.hash("fake-password-for-tests", 1000);
    expect(await again).toMatch(/^\$6\$rounds=1000\$/);
    w.stop();
  });

  it("does not hold up the server while it works", async () => {
    let ticks = 0;
    const t = setInterval(() => ticks++, 5);
    await worker.hash("fake-password-for-tests", 60_000);
    clearInterval(t);
    expect(ticks).toBeGreaterThan(3);
  });
});

describe("the password check every way in shares", () => {
  it("takes printable ASCII only, 10 to 128 characters", () => {
    for (const ok of ["0123456789", " ~!\"#$%&'()", "x".repeat(128)]) expect(linuxPasswordProblem(ok)).toBeNull();
    for (const bad of ["pässword-long", "tab\tpassword", "line\npassword", "password\u007fdel", "пароль-пароль"])
      expect(linuxPasswordProblem(bad)).toBe("Use English letters, digits and signs.");
    expect(linuxPasswordProblem("012345678")).toBe("At least 10 characters.");
    expect(linuxPasswordProblem("0123456789", 14)).toBe("At least 14 characters.");
    expect(linuxPasswordProblem("x".repeat(129))).toBe("At most 128 characters.");
  });
});
