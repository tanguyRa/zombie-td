// Authenticator codes (web/server/totp.ts): RFC 6238 TOTP on node:crypto,
// base32 secrets, and the AES-256-GCM sealing of what the database keeps.
import { describe, expect, it } from "vitest";
import { base32, checkTotp, open, seal, totp } from "../../server/totp";

// RFC 6238, appendix B: the SHA-1 seed "12345678901234567890" (ASCII). The
// RFC's codes have 8 digits; a 6-digit code is their last 6 (both are the
// truncated value mod 10^digits).
const SEED = base32(Buffer.from("12345678901234567890"));
const VECTORS: [number, string][] = [
  [59, "94287082"],
  [1111111109, "07081804"],
  [1111111111, "14050471"],
  [1234567890, "89005924"],
  [2000000000, "69279037"],
  [20000000000, "65353130"],
];

describe("TOTP (RFC 6238, HMAC-SHA1, 6 digits, 30 s)", () => {
  it("matches the RFC's SHA-1 test vectors", () => {
    expect(SEED).toBe("GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ");
    for (const [t, code] of VECTORS) expect(totp(SEED, t * 1000)).toBe(code.slice(2));
  });

  it("accepts the code of one step before or after, no further", () => {
    // From the second vector: two steps before t = 59 s is before 1970.
    for (const [t] of VECTORS.slice(1)) {
      const at = (step: number) => totp(SEED, (t + step * 30) * 1000);
      expect(checkTotp(SEED, at(0), t * 1000)).toBe(true);
      expect(checkTotp(SEED, at(-1), t * 1000)).toBe(true);
      expect(checkTotp(SEED, at(1), t * 1000)).toBe(true);
      // Two steps away: refused (unless it happens to equal a nearer one).
      if (![at(-1), at(0), at(1)].includes(at(2))) expect(checkTotp(SEED, at(2), t * 1000)).toBe(false);
      if (![at(-1), at(0), at(1)].includes(at(-2))) expect(checkTotp(SEED, at(-2), t * 1000)).toBe(false);
    }
  });

  it("refuses anything but 6 digits, and ignores spaces", () => {
    const code = totp(SEED, 59_000);
    expect(checkTotp(SEED, `${code.slice(0, 3)} ${code.slice(3)}`, 59_000)).toBe(true);
    for (const bad of ["", "12345", "1234567", "abcdef", `${code}0`]) expect(checkTotp(SEED, bad, 59_000)).toBe(false);
  });
});

describe("sealing under AUTH_SECRET (AES-256-GCM)", () => {
  it("opens what it sealed, never shows the plain text, and refuses another secret or a tampered text", () => {
    const sealed = seal("auth secret", "GEZDGNBVGY3TQOJQ");
    expect(sealed).not.toContain("GEZDGNBVGY3TQOJQ");
    expect(seal("auth secret", "GEZDGNBVGY3TQOJQ")).not.toBe(sealed); // a new IV each time
    expect(open("auth secret", sealed)).toBe("GEZDGNBVGY3TQOJQ");
    expect(() => open("another secret", sealed)).toThrow();
    const bytes = Buffer.from(sealed, "base64url");
    bytes[bytes.length - 1] ^= 1;
    expect(() => open("auth secret", bytes.toString("base64url"))).toThrow();
  });
});
