// Password hashes in Better Auth's exact format (DECISIONS.md, "Email and
// password"): scrypt N=16384, r=16, p=1, a 64-byte key, over the
// NFKC-normalised password, salted with a random 16-byte salt written in
// hex (that hex string is scrypt's salt), stored as `salt:hexkey`.
import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";

const N = 16384;
const R = 16;

function key(password: string, salt: string): Promise<Buffer> {
  return new Promise((ok, fail) => scrypt(password.normalize("NFKC"), salt, 64, { N, r: R, p: 1, maxmem: 128 * N * R * 2 }, (e, k) => (e ? fail(e) : ok(k))));
}

/// The hash of `password` (`salt`: tests only).
export async function hashPassword(password: string, salt = randomBytes(16).toString("hex")): Promise<string> {
  return `${salt}:${(await key(password, salt)).toString("hex")}`;
}

/// Whether `password` is the one `hash` was written for.
export async function verifyPassword(hash: string, password: string): Promise<boolean> {
  const [salt, hex] = hash.split(":");
  const k = await key(password, salt);
  const stored = Buffer.from(hex ?? "", "hex");
  return stored.length === k.length && timingSafeEqual(k, stored);
}
