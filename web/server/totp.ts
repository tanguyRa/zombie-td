// Authenticator codes (DECISIONS.md, "Authenticator codes"): TOTP per RFC
// 6238 (HMAC-SHA1, 6 digits, 30 s steps, one step of drift either side) on
// node:crypto, secrets in base32 as authenticator apps take them, and
// AES-256-GCM sealing of what the database keeps (the secret and the backup
// codes) under AUTH_SECRET.
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

/// `bytes` in RFC 4648 base32, unpadded.
export function base32(bytes: Buffer): string {
  let bits = "";
  for (const b of bytes) bits += b.toString(2).padStart(8, "0");
  return (bits.match(/.{1,5}/g) ?? []).map((c) => B32[parseInt(c.padEnd(5, "0"), 2)]).join("");
}

function unbase32(s: string): Buffer {
  const bits = [...s].map((c) => B32.indexOf(c).toString(2).padStart(5, "0")).join("");
  return Buffer.from((bits.match(/.{8}/g) ?? []).map((b) => parseInt(b, 2)));
}

/// The code of base32 secret `secret` at `ms` (epoch ms).
export function totp(secret: string, ms: number): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(ms / 30_000)));
  const h = createHmac("sha1", unbase32(secret)).update(counter).digest();
  return String((h.readUInt32BE(h[19] & 0xf) & 0x7fffffff) % 1_000_000).padStart(6, "0");
}

/// Whether `code` (spaces ignored) is the secret's code at `ms`, or one step before or after.
export function checkTotp(secret: string, code: string, ms: number): boolean {
  const c = Buffer.from(code.replace(/\s/g, ""));
  if (!/^\d{6}$/.test(c.toString())) return false;
  return [-1, 0, 1].some((step) => timingSafeEqual(Buffer.from(totp(secret, ms + step * 30_000)), c));
}

const key = (authSecret: string) => createHash("sha256").update(authSecret).digest();

/// `text` sealed under `authSecret`: base64url of a random 12-byte IV, the
/// ciphertext and GCM's 16-byte tag.
export function seal(authSecret: string, text: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key(authSecret), iv);
  const body = Buffer.concat([c.update(text, "utf8"), c.final()]);
  return Buffer.concat([iv, body, c.getAuthTag()]).toString("base64url");
}

/// What `seal` sealed; throws under another secret or on a tampered text.
export function open(authSecret: string, sealed: string): string {
  const b = Buffer.from(sealed, "base64url");
  const d = createDecipheriv("aes-256-gcm", key(authSecret), b.subarray(0, 12));
  d.setAuthTag(b.subarray(b.length - 16));
  return Buffer.concat([d.update(b.subarray(12, b.length - 16)), d.final()]).toString("utf8");
}
