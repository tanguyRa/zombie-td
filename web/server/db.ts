// The server's SQLite database (node:sqlite, one file, WAL): users and
// their sessions on Better Auth's tables, and each user's profile, stored
// as the profile already is (one state document with its revision, match
// records, coverage cells), as JSON. The game tables call the user
// `account_id`.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import type { BlockVersion } from "../src/map/cache";
import { mergeProfiles, type ProfileSnapshot } from "../src/profile/merge";
import type { IssuedMatch } from "../src/profile/remote";
import { ProfileError, type Commit, type ProfileBackend } from "../src/profile/store";
import type { CoverageCell, LatLon, MatchRecord, ProfileState, Tier } from "../src/profile/types";
import type { ReplaySummary, Verdict } from "./verifier";

/// An ISO-8601 text date (Better Auth's DATE) from epoch ms, in SQL.
const isoSql = (ms: string) => `strftime('%Y-%m-%dT%H:%M:%S', ${ms} / 1000, 'unixepoch') || printf('.%03dZ', ${ms} % 1000)`;
const NOW_SQL = "strftime('%Y-%m-%dT%H:%M:%fZ', 'now')";

/// A migration: its SQL, or its SQL to run with foreign keys off (a table
/// rebuild), checked with `foreign_key_check` before it commits.
export type Migration = string | { sql: string; foreignKeysOff: true };

/// Schema migrations: entry i takes the database from version i to i + 1
/// (`PRAGMA user_version`). Only ever append.
export const MIGRATIONS: Migration[] = [
  `CREATE TABLE accounts (
     id          TEXT PRIMARY KEY,
     token_hash  BLOB NOT NULL UNIQUE,
     created_at  INTEGER NOT NULL
   );
   CREATE TABLE profile_state (
     account_id  TEXT PRIMARY KEY REFERENCES accounts(id),
     revision    INTEGER NOT NULL,
     state       TEXT NOT NULL
   );
   CREATE TABLE matches (
     account_id  TEXT NOT NULL REFERENCES accounts(id),
     id          TEXT NOT NULL,
     record      TEXT NOT NULL,
     PRIMARY KEY (account_id, id)
   );
   CREATE TABLE coverage (
     account_id  TEXT NOT NULL REFERENCES accounts(id),
     cell        INTEGER NOT NULL,
     data        TEXT NOT NULL,
     PRIMARY KEY (account_id, cell)
   );`,
  // What the server handed out (POST /api/matches): a payout only follows one.
  `CREATE TABLE issued_matches (
     id          TEXT PRIMARY KEY,
     account_id  TEXT NOT NULL REFERENCES accounts(id),
     seed        TEXT NOT NULL,
     deck        TEXT NOT NULL,
     multiplier  REAL NOT NULL,
     tier        TEXT NOT NULL,
     issued_at   INTEGER NOT NULL
   );`,
  // Claimed runs, kept with their verdict so they can be replayed later,
  // and the streamed map chunks they were replayed on, once per content.
  `CREATE TABLE runs (
     match_id    TEXT PRIMARY KEY REFERENCES issued_matches(id),
     record      TEXT NOT NULL,
     map_hash    TEXT NOT NULL,
     chunks      TEXT NOT NULL,
     verdict     TEXT NOT NULL,
     summary     TEXT,
     verified_at INTEGER NOT NULL
   );
   CREATE TABLE map_chunks (
     hash        TEXT PRIMARY KEY,
     chunk       TEXT NOT NULL
   );`,
  // Where each match is played: a streamed match's centre, a built-in
  // level's own. Null for the matches issued before (their claims are refused).
  `ALTER TABLE issued_matches ADD COLUMN center_lat REAL;
   ALTER TABLE issued_matches ADD COLUMN center_lon REAL;`,
  // Better Auth 1.7's SQLite tables (core, anonymous, username, passkey,
  // twoFactor). Accounts become guest users: renamed first, so the game
  // tables' foreign keys follow, then rebuilt into Better Auth's columns.
  // Each token hash becomes a session, for a year (session.token is the
  // hex SHA-256 of the bearer token, unlike Better Auth).
  {
    foreignKeysOff: true,
    sql: `ALTER TABLE accounts RENAME TO "user";
   CREATE TABLE "session" (
     "id" TEXT NOT NULL PRIMARY KEY, "expiresAt" DATE NOT NULL, "token" TEXT NOT NULL UNIQUE,
     "createdAt" DATE NOT NULL, "updatedAt" DATE NOT NULL, "ipAddress" TEXT, "userAgent" TEXT,
     "userId" TEXT NOT NULL REFERENCES "user" ("id") ON DELETE CASCADE
   );
   INSERT INTO "session" ("id", "expiresAt", "token", "createdAt", "updatedAt", "userId")
     SELECT lower(hex(randomblob(16))), strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+365 days'), lower(hex(token_hash)), ${isoSql("created_at")}, ${NOW_SQL}, id FROM "user";
   CREATE TABLE "user_new" (
     "id" TEXT NOT NULL PRIMARY KEY, "name" TEXT NOT NULL, "email" TEXT NOT NULL UNIQUE,
     "emailVerified" INTEGER NOT NULL, "image" TEXT, "createdAt" DATE NOT NULL, "updatedAt" DATE NOT NULL,
     "isAnonymous" INTEGER, "username" TEXT UNIQUE, "displayUsername" TEXT, "twoFactorEnabled" INTEGER
   );
   INSERT INTO "user_new" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt", "isAnonymous", "twoFactorEnabled")
     SELECT id, 'Guest', id || '@guest.invalid', 0, ${isoSql("created_at")}, ${isoSql("created_at")}, 1, 0 FROM "user";
   DROP TABLE "user";
   ALTER TABLE "user_new" RENAME TO "user";
   CREATE TABLE "account" (
     "id" TEXT NOT NULL PRIMARY KEY, "accountId" TEXT NOT NULL, "providerId" TEXT NOT NULL,
     "userId" TEXT NOT NULL REFERENCES "user" ("id") ON DELETE CASCADE,
     "accessToken" TEXT, "refreshToken" TEXT, "idToken" TEXT, "accessTokenExpiresAt" DATE,
     "refreshTokenExpiresAt" DATE, "scope" TEXT, "password" TEXT,
     "createdAt" DATE NOT NULL, "updatedAt" DATE NOT NULL
   );
   CREATE TABLE "verification" (
     "id" TEXT NOT NULL PRIMARY KEY, "identifier" TEXT NOT NULL, "value" TEXT NOT NULL,
     "expiresAt" DATE NOT NULL, "createdAt" DATE NOT NULL, "updatedAt" DATE NOT NULL
   );
   CREATE TABLE "passkey" (
     "id" TEXT NOT NULL PRIMARY KEY, "name" TEXT, "publicKey" TEXT NOT NULL,
     "userId" TEXT NOT NULL REFERENCES "user" ("id") ON DELETE CASCADE,
     "credentialID" TEXT NOT NULL, "counter" INTEGER NOT NULL, "deviceType" TEXT NOT NULL,
     "backedUp" INTEGER NOT NULL, "transports" TEXT, "createdAt" DATE, "aaguid" TEXT
   );
   CREATE TABLE "twoFactor" (
     "id" TEXT NOT NULL PRIMARY KEY, "secret" TEXT NOT NULL, "backupCodes" TEXT NOT NULL,
     "userId" TEXT NOT NULL REFERENCES "user" ("id") ON DELETE CASCADE,
     "verified" INTEGER, "failedVerificationCount" INTEGER, "lockedUntil" DATE
   );
   CREATE INDEX "session_userId_idx" ON "session" ("userId");
   CREATE INDEX "account_userId_idx" ON "account" ("userId");
   CREATE INDEX "verification_identifier_idx" ON "verification" ("identifier");
   CREATE INDEX "passkey_userId_idx" ON "passkey" ("userId");
   CREATE INDEX "passkey_credentialID_idx" ON "passkey" ("credentialID");
   CREATE INDEX "twoFactor_secret_idx" ON "twoFactor" ("secret");
   CREATE INDEX "twoFactor_userId_idx" ON "twoFactor" ("userId");`,
  },
  // The shared map cache: every uploaded version of a block (raw lat/lon,
  // as the browser's block cache keeps it) with its uploader, and which
  // version is current (the latest upload).
  `CREATE TABLE map_blocks (
     schema      INTEGER NOT NULL,
     block_id    INTEGER NOT NULL,
     hash        TEXT NOT NULL,
     block       TEXT NOT NULL,
     account_id  TEXT NOT NULL REFERENCES "user" ("id"),
     uploaded_at INTEGER NOT NULL,
     PRIMARY KEY (schema, block_id, hash)
   );
   CREATE TABLE current_blocks (
     schema      INTEGER NOT NULL,
     block_id    INTEGER NOT NULL,
     hash        TEXT NOT NULL,
     PRIMARY KEY (schema, block_id)
   );`,
  // Claims name block versions (map_blocks) instead of carrying chunks: a
  // run keeps the versions it was replayed on, and the claimed chunks go.
  // The runs stored before keep their record and verdict, with no blocks.
  `ALTER TABLE runs RENAME COLUMN chunks TO blocks;
   ALTER TABLE runs ADD COLUMN map_schema INTEGER;
   UPDATE runs SET blocks = '[]';
   DROP TABLE map_chunks;`,
  // A deleted user's uploaded blocks stay, with no uploader: account_id
  // becomes nullable, set to null when the user goes (a table rebuild).
  `CREATE TABLE map_blocks_new (
     schema      INTEGER NOT NULL,
     block_id    INTEGER NOT NULL,
     hash        TEXT NOT NULL,
     block       TEXT NOT NULL,
     account_id  TEXT REFERENCES "user" ("id") ON DELETE SET NULL,
     uploaded_at INTEGER NOT NULL,
     PRIMARY KEY (schema, block_id, hash)
   );
   INSERT INTO map_blocks_new SELECT * FROM map_blocks;
   DROP TABLE map_blocks;
   ALTER TABLE map_blocks_new RENAME TO map_blocks;`,
];

/// Apply the migrations the database hasn't had yet, each in its own
/// transaction with its version bump. Returns how many ran.
export function migrate(db: DatabaseSync): number {
  const from = Number((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version);
  if (from > MIGRATIONS.length) throw new Error(`database schema ${from} is newer than this server (${MIGRATIONS.length})`);
  for (let v = from; v < MIGRATIONS.length; v++) {
    const m = MIGRATIONS[v];
    const fkOff = typeof m !== "string";
    // Not inside a transaction: SQLite ignores the pragma there.
    if (fkOff) db.exec("PRAGMA foreign_keys = OFF");
    try {
      transaction(db, () => {
        db.exec(fkOff ? m.sql : m);
        if (fkOff && db.prepare("PRAGMA foreign_key_check").all().length) throw new Error(`migration ${v + 1} breaks a foreign key`);
        db.exec(`PRAGMA user_version = ${v + 1}`);
      });
    } finally {
      if (fkOff) db.exec("PRAGMA foreign_keys = ON");
    }
  }
  return MIGRATIONS.length - from;
}

/// Open (or create) the database at `path` (":memory:" for tests) and migrate it.
export function openDb(path: string): DatabaseSync {
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA busy_timeout = 5000");
  migrate(db);
  return db;
}

function transaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const out = fn();
    db.exec("COMMIT");
    return out;
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

const DAY_MS = 86_400_000;
/// A session's lifetime, renewed on use (DECISIONS.md, "Sessions").
export const SESSION_MS = 365 * DAY_MS;
const iso = (ms: number) => new Date(ms).toISOString();
const tokenHash = (token: string) => createHash("sha256").update(token).digest("hex");

/// A new guest user and its first session.
export function createGuest(db: DatabaseSync, now = Date.now(), userAgent: string | null = null): { id: string; token: string } {
  const id = randomUUID();
  const token = transaction(db, () => {
    db.prepare(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt, isAnonymous, twoFactorEnabled) VALUES (?, 'Guest', ?, 0, ?, ?, 1, 0)`).run(
      id,
      `${id}@guest.invalid`,
      iso(now),
      iso(now),
    );
    return createSession(db, id, now, userAgent);
  });
  return { id, token };
}

/// A new session of user `userId`: its random 256-bit token, of which only
/// the SHA-256 is kept.
export function createSession(db: DatabaseSync, userId: string, now: number, userAgent: string | null): string {
  const token = randomBytes(32).toString("base64url");
  db.prepare(`INSERT INTO "session" (id, expiresAt, token, createdAt, updatedAt, userAgent, userId) VALUES (?, ?, ?, ?, ?, ?, ?)`).run(
    randomUUID(),
    iso(now + SESSION_MS),
    tokenHash(token),
    iso(now),
    iso(now),
    userAgent,
    userId,
  );
  return token;
}

/// What the auth routes read of a user.
export interface User {
  id: string;
  /// 1 for a guest, 0 once registered.
  isAnonymous: number;
  displayUsername: string | null;
  /// The display name, or (registered through Google with a taken name)
  /// the one Google's name suggests, until the user picks one.
  name: string;
  /// 1 once an authenticator app is on (DECISIONS.md, "Authenticator codes").
  twoFactorEnabled: number;
}

export function userOf(db: DatabaseSync, id: string): User {
  return db.prepare(`SELECT id, isAnonymous, displayUsername, name, twoFactorEnabled FROM "user" WHERE id = ?`).get(id) as unknown as User;
}

/// Name user `userId` (`displayUsername` as typed, `username` lowercased:
/// unique ignoring case). False when another user has the name.
export function setDisplayName(db: DatabaseSync, userId: string, displayName: string, now: number): boolean {
  try {
    db.prepare(`UPDATE "user" SET name = ?, displayUsername = ?, username = ?, updatedAt = ? WHERE id = ?`).run(displayName, displayName, displayName.toLowerCase(), iso(now), userId);
    return true;
  } catch (e) {
    if (String(e).includes("UNIQUE")) return false;
    throw e;
  }
}

/// A row of "passkey" (Better Auth's layout: the public key and the
/// credential id in base64url, the transports comma-separated).
export interface Passkey {
  id: string;
  name: string | null;
  publicKey: string;
  userId: string;
  credentialID: string;
  counter: number;
  deviceType: string;
  backedUp: number;
  transports: string | null;
  createdAt: string;
  aaguid: string | null;
}

/// A user's passkeys, oldest first.
export function passkeysOf(db: DatabaseSync, userId: string): Passkey[] {
  return db.prepare(`SELECT * FROM "passkey" WHERE userId = ? ORDER BY createdAt, id`).all(userId) as unknown as Passkey[];
}

export function passkeyByCredential(db: DatabaseSync, credentialID: string): Passkey | undefined {
  return db.prepare(`SELECT * FROM "passkey" WHERE credentialID = ?`).get(credentialID) as unknown as Passkey | undefined;
}

/// Store a new passkey of user `userId`. With a display name (a guest
/// registering), the user takes it and is a guest no more, in the same
/// transaction: false, and nothing stored, when the name is taken.
export function addPasskey(db: DatabaseSync, userId: string, pk: Omit<Passkey, "id" | "name" | "userId" | "createdAt">, displayName: string | null, now: number): boolean {
  return transaction(db, () => {
    if (displayName !== null) {
      if (!setDisplayName(db, userId, displayName, now)) return false;
      db.prepare(`UPDATE "user" SET isAnonymous = 0 WHERE id = ?`).run(userId);
    }
    db.prepare(`INSERT INTO "passkey" (id, name, publicKey, userId, credentialID, counter, deviceType, backedUp, transports, createdAt, aaguid) VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      randomUUID(),
      pk.publicKey,
      userId,
      pk.credentialID,
      pk.counter,
      pk.deviceType,
      pk.backedUp,
      pk.transports,
      iso(now),
      pk.aaguid,
    );
    return true;
  });
}

/// A passkey used to sign in: its new signature counter and backup state.
export function passkeyUsed(db: DatabaseSync, id: string, counter: number, backedUp: boolean) {
  db.prepare(`UPDATE "passkey" SET counter = ?, backedUp = ? WHERE id = ?`).run(counter, backedUp ? 1 : 0, id);
}

/// Rename passkey `id` of user `userId`; false when the user has no such passkey.
export function renamePasskey(db: DatabaseSync, userId: string, id: string, name: string): boolean {
  return db.prepare(`UPDATE "passkey" SET name = ? WHERE id = ? AND userId = ?`).run(name, id, userId).changes > 0;
}

/// How many ways user `userId` has to sign in: its passkeys and its
/// "account" rows (password or Google).
function signInMethods(db: DatabaseSync, userId: string): number {
  const count = (sql: string) => Number((db.prepare(sql).get(userId) as { n: number }).n);
  return count(`SELECT count(*) AS n FROM "passkey" WHERE userId = ?`) + count(`SELECT count(*) AS n FROM "account" WHERE userId = ?`);
}

/// Remove passkey `id` of user `userId`, unless it is the user's last way
/// to sign in.
export function removePasskey(db: DatabaseSync, userId: string, id: string): "removed" | "unknown" | "last" {
  return transaction(db, () => {
    if (!db.prepare(`SELECT 1 FROM "passkey" WHERE id = ? AND userId = ?`).get(id, userId)) return "unknown";
    if (signInMethods(db, userId) <= 1) return "last";
    db.prepare(`DELETE FROM "passkey" WHERE id = ?`).run(id);
    return "removed";
  });
}

/// A user's password (Better Auth's "credential" row of "account") and the
/// email that signs in with it, found by the user or by the email.
export function passwordOf(db: DatabaseSync, by: "id" | "email", value: string): { userId: string; email: string; hash: string } | undefined {
  return db.prepare(`SELECT u.id AS userId, u.email, a.password AS hash FROM "account" a JOIN "user" u ON u.id = a.userId WHERE a.providerId = 'credential' AND u.${by} = ?`).get(value) as
    | { userId: string; email: string; hash: string }
    | undefined;
}

/// Set user `userId`'s email (lowercased by the caller) and password hash.
/// With a display name (a guest registering), the user takes it and is a
/// guest no more, in the same transaction; nothing is stored when the email
/// or the name is another user's.
export function setPassword(db: DatabaseSync, userId: string, email: string, hash: string, displayName: string | null, now: number): "set" | "email_taken" | "name_taken" {
  return transaction(db, () => {
    if (db.prepare(`SELECT 1 FROM "user" WHERE email = ? AND id <> ?`).get(email, userId)) return "email_taken";
    if (displayName !== null) {
      if (!setDisplayName(db, userId, displayName, now)) return "name_taken";
      db.prepare(`UPDATE "user" SET isAnonymous = 0 WHERE id = ?`).run(userId);
    }
    db.prepare(`UPDATE "user" SET email = ?, emailVerified = 0, updatedAt = ? WHERE id = ?`).run(email, iso(now), userId);
    const changed = db.prepare(`UPDATE "account" SET password = ?, updatedAt = ? WHERE userId = ? AND providerId = 'credential'`).run(hash, iso(now), userId).changes;
    if (!changed) {
      db.prepare(`INSERT INTO "account" (id, accountId, providerId, userId, password, createdAt, updatedAt) VALUES (?, ?, 'credential', ?, ?, ?, ?)`).run(randomUUID(), userId, userId, hash, iso(now), iso(now));
    }
    return "set";
  });
}

/// Remove user `userId`'s password, unless it is the user's last way to
/// sign in. Its email stays the user's.
export function removePassword(db: DatabaseSync, userId: string): "removed" | "unknown" | "last" {
  return transaction(db, () => {
    if (!passwordOf(db, "id", userId)) return "unknown";
    if (signInMethods(db, userId) <= 1) return "last";
    db.prepare(`DELETE FROM "account" WHERE userId = ? AND providerId = 'credential'`).run(userId);
    return "removed";
  });
}

/// A user's "twoFactor" row (DECISIONS.md, "Authenticator codes"): its
/// sealed secret and backup codes (a JSON list), whether a first code
/// turned it on, and its lockout.
export interface TwoFactor {
  secret: string;
  backupCodes: string;
  verified: number;
  failedVerificationCount: number;
  lockedUntil: string | null;
}

export function twoFactorOf(db: DatabaseSync, userId: string): TwoFactor | undefined {
  return db.prepare(`SELECT secret, backupCodes, verified, failedVerificationCount, lockedUntil FROM "twoFactor" WHERE userId = ?`).get(userId) as TwoFactor | undefined;
}

/// Replace user `userId`'s "twoFactor" row with `row` (none: removed), and
/// set `twoFactorEnabled` to whether it is verified, in one transaction.
export function putTwoFactor(db: DatabaseSync, userId: string, row: { secret: string; backupCodes: string; verified: boolean } | null) {
  transaction(db, () => {
    db.prepare(`DELETE FROM "twoFactor" WHERE userId = ?`).run(userId);
    if (row) db.prepare(`INSERT INTO "twoFactor" (id, secret, backupCodes, userId, verified, failedVerificationCount) VALUES (?, ?, ?, ?, ?, 0)`).run(randomUUID(), row.secret, row.backupCodes, userId, row.verified ? 1 : 0);
    db.prepare(`UPDATE "user" SET twoFactorEnabled = ? WHERE id = ?`).run(row?.verified ? 1 : 0, userId);
  });
}

/// Update user `userId`'s backup codes or lockout.
export function updateTwoFactor(db: DatabaseSync, userId: string, f: Pick<TwoFactor, "backupCodes" | "failedVerificationCount" | "lockedUntil">) {
  db.prepare(`UPDATE "twoFactor" SET backupCodes = ?, failedVerificationCount = ?, lockedUntil = ? WHERE userId = ?`).run(f.backupCodes, f.failedVerificationCount, f.lockedUntil, userId);
}

/// A WebAuthn challenge's lifetime (DECISIONS.md, "Passkeys").
export const CHALLENGE_MS = 5 * 60_000;

/// Keep `value` in "verification" under `identifier` for `ttlMs`. Expired
/// rows (of any kind) go.
export function putVerification(db: DatabaseSync, identifier: string, value: object, ttlMs: number, now: number) {
  db.prepare(`DELETE FROM "verification" WHERE expiresAt <= ?`).run(iso(now));
  db.prepare(`INSERT INTO "verification" (id, identifier, value, expiresAt, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)`).run(randomUUID(), identifier, JSON.stringify(value), iso(now + ttlMs), iso(now), iso(now));
}

/// Take what "verification" keeps under `identifier` (it is used once): its
/// value, or null when unknown, already used or expired.
export function takeVerification(db: DatabaseSync, identifier: string, now: number): Record<string, unknown> | null {
  const r = db.prepare(`DELETE FROM "verification" WHERE identifier = ? RETURNING value, expiresAt`).get(identifier) as { value: string; expiresAt: string } | undefined;
  return r && Date.parse(r.expiresAt) > now ? (JSON.parse(r.value) as Record<string, unknown>) : null;
}

/// Keep a ceremony's challenge (and what it was for) under `passkey:<id>`,
/// for CHALLENGE_MS; returns the id.
export function putChallenge(db: DatabaseSync, value: object, now: number): string {
  const id = randomUUID();
  putVerification(db, `passkey:${id}`, value, CHALLENGE_MS, now);
  return id;
}

/// Take challenge `id`: its value, or null when unknown, used or expired.
export function takeChallenge(db: DatabaseSync, id: string, now: number): Record<string, unknown> | null {
  return takeVerification(db, `passkey:${id}`, now);
}

/// The user a Google account (its `sub`) is linked to, if any.
export function googleUser(db: DatabaseSync, sub: string): string | undefined {
  return (db.prepare(`SELECT userId FROM "account" WHERE providerId = 'google' AND accountId = ?`).get(sub) as { userId: string } | undefined)?.userId;
}

/// What the server reads of Google's ID token.
export interface GoogleProfile {
  sub: string;
  email?: string;
  email_verified?: boolean;
  /// A display name made of Google's name, or null when it can't be one.
  displayName: string | null;
}

/// Link Google account `g` to user `userId` (DECISIONS.md, "Sign in with
/// Google"). A guest is registered, named after Google if that name is
/// free (else it picks one: its display name stays null). Google's verified
/// email (lowercased) goes on a user that has no real email yet (its guest
/// placeholder), and only if no other user holds it: it never replaces the
/// email a user signs in with (DECISIONS.md, "Email and password").
export function linkGoogle(db: DatabaseSync, userId: string, g: GoogleProfile, now: number) {
  transaction(db, () => {
    db.prepare(`INSERT INTO "account" (id, accountId, providerId, userId, scope, createdAt, updatedAt) VALUES (?, ?, 'google', ?, 'openid email profile', ?, ?)`).run(randomUUID(), g.sub, userId, iso(now), iso(now));
    if (userOf(db, userId).isAnonymous) {
      if (!g.displayName || !setDisplayName(db, userId, g.displayName, now)) db.prepare(`UPDATE "user" SET name = ? WHERE id = ?`).run(g.displayName ?? "Survivor", userId);
      db.prepare(`UPDATE "user" SET isAnonymous = 0, updatedAt = ? WHERE id = ?`).run(iso(now), userId);
    }
    const email = g.email?.trim().toLowerCase();
    if (email && g.email_verified === true && !db.prepare(`SELECT 1 FROM "user" WHERE lower(email) = ? AND id != ?`).get(email, userId)) {
      db.prepare(`UPDATE "user" SET email = ?, emailVerified = 1, updatedAt = ? WHERE id = ? AND email LIKE '%@guest.invalid'`).run(email, iso(now), userId);
    }
  });
}

/// Unlink Google from user `userId`, unless it is the user's last way to
/// sign in.
export function unlinkGoogle(db: DatabaseSync, userId: string): "removed" | "unknown" | "last" {
  return transaction(db, () => {
    const google = Number((db.prepare(`SELECT count(*) AS n FROM "account" WHERE providerId = 'google' AND userId = ?`).get(userId) as { n: number }).n);
    if (!google) return "unknown";
    if (signInMethods(db, userId) <= google) return "last";
    db.prepare(`DELETE FROM "account" WHERE providerId = 'google' AND userId = ?`).run(userId);
    return "removed";
  });
}

/// The live session a token opens (its id, user and creation date), or
/// null. A session last renewed over a day ago gets another year.
export function sessionOf(db: DatabaseSync, token: string, now: number): { id: string; userId: string; createdAt: string } | null {
  const s = db.prepare(`SELECT id, userId, createdAt, expiresAt, updatedAt FROM "session" WHERE token = ?`).get(tokenHash(token)) as
    | { id: string; userId: string; createdAt: string; expiresAt: string; updatedAt: string }
    | undefined;
  if (!s || Date.parse(s.expiresAt) <= now) return null;
  if (now - Date.parse(s.updatedAt) > DAY_MS) db.prepare(`UPDATE "session" SET expiresAt = ?, updatedAt = ? WHERE id = ?`).run(iso(now + SESSION_MS), iso(now), s.id);
  return { id: s.id, userId: s.userId, createdAt: s.createdAt };
}

/// A user's sessions, oldest first.
export function sessionsOf(db: DatabaseSync, userId: string): { id: string; userAgent: string | null; createdAt: string }[] {
  return db.prepare(`SELECT id, userAgent, createdAt FROM "session" WHERE userId = ? ORDER BY createdAt, id`).all(userId) as never;
}

/// Delete user `userId` (DECISIONS.md, "Deleting an account"), in one
/// transaction: its game rows (profile, matches, coverage, issued matches
/// and their runs) and its pending passkey challenges, then the user, whose
/// sessions and sign-in methods go by cascade. Its uploaded map blocks stay,
/// with no uploader (ON DELETE SET NULL).
export function deleteUser(db: DatabaseSync, userId: string) {
  transaction(db, () => {
    db.prepare("DELETE FROM runs WHERE match_id IN (SELECT id FROM issued_matches WHERE account_id = ?)").run(userId);
    for (const t of ["issued_matches", "matches", "coverage", "profile_state"]) db.prepare(`DELETE FROM ${t} WHERE account_id = ?`).run(userId);
    db.prepare(`DELETE FROM "verification" WHERE identifier LIKE 'passkey:%' AND json_extract(value, '$.userId') = ?`).run(userId);
    db.prepare(`DELETE FROM "user" WHERE id = ?`).run(userId);
  });
}

/// End one session (by id), or every session of a user (by userId).
export function endSessions(db: DatabaseSync, by: "id" | "userId", value: string) {
  db.prepare(`DELETE FROM "session" WHERE ${by} = ?`).run(value);
}

/// Store a match issued to `account` on `tier` at `center`, under a new id.
export function issueMatch(db: DatabaseSync, account: string, m: Omit<IssuedMatch, "matchId">, tier: Tier, center: LatLon, now: number): IssuedMatch {
  const matchId = randomUUID();
  db.prepare("INSERT INTO issued_matches (id, account_id, seed, deck, multiplier, tier, center_lat, center_lon, issued_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
    matchId,
    account,
    m.seed,
    JSON.stringify(m.deck),
    m.populationMultiplier,
    tier,
    center.lat,
    center.lon,
    now,
  );
  return { matchId, ...m };
}

/// Match `id` as it was issued to `account`, or null.
export function issuedTo(db: DatabaseSync, id: string, account: string): (Omit<IssuedMatch, "matchId"> & { tier: Tier; center: LatLon }) | null {
  const r = db.prepare("SELECT seed, deck, multiplier, tier, center_lat, center_lon FROM issued_matches WHERE id = ? AND account_id = ?").get(id, account) as
    | { seed: string; deck: string; multiplier: number; tier: Tier; center_lat: number; center_lon: number }
    | undefined;
  return r ? { seed: r.seed, deck: JSON.parse(r.deck) as string[], populationMultiplier: r.multiplier, tier: r.tier, center: { lat: r.center_lat, lon: r.center_lon } } : null;
}

/// Match `id`'s stored run: its record and the verdict (the replay's
/// summary, or the refusal); undefined before its first claim.
export function storedRun(db: DatabaseSync, id: string): { record: unknown; verdict: Verdict } | undefined {
  const r = db.prepare("SELECT record, verdict, summary FROM runs WHERE match_id = ?").get(id) as { record: string; verdict: string; summary: string | null } | undefined;
  if (!r) return undefined;
  const verdict: Verdict = r.verdict === "ok" ? { ok: true, summary: JSON.parse(r.summary!) as ReplaySummary } : { ok: false, error: JSON.parse(r.verdict) };
  return { record: JSON.parse(r.record), verdict };
}

/// Keep match `id`'s run (record JSON, its map hash, the block versions it
/// was replayed on, under `mapSchema`) with its verdict. The first one
/// stays: a run is judged once.
export function storeRun(db: DatabaseSync, id: string, run: { record: string; mapHash: string; blocks: BlockVersion[]; mapSchema: number }, v: Verdict, now: number) {
  db.prepare("INSERT INTO runs (match_id, record, map_hash, blocks, map_schema, verdict, summary, verified_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (match_id) DO NOTHING").run(
    id,
    run.record,
    run.mapHash,
    JSON.stringify(run.blocks),
    run.mapSchema,
    v.ok ? "ok" : JSON.stringify(v.error),
    v.ok ? JSON.stringify(v.summary) : null,
    now,
  );
}

/// The stored blocks (JSON) of `versions` under `schema`, current or not,
/// in order; or the ids of the versions the server doesn't have.
export function blockVersions(db: DatabaseSync, schema: number, versions: BlockVersion[]): { blocks: string[] } | { missing: number[] } {
  const get = db.prepare("SELECT block FROM map_blocks WHERE schema = ? AND block_id = ? AND hash = ?");
  const blocks: string[] = [];
  const missing: number[] = [];
  for (const v of versions) {
    const r = get.get(schema, v.id, v.hash) as { block: string } | undefined;
    if (r) blocks.push(r.block);
    else missing.push(v.id);
  }
  return missing.length ? { missing } : { blocks };
}

/// The current version (hash and block JSON) of each of `ids` the server has, under `schema`.
export function currentBlocks(db: DatabaseSync, schema: number, ids: number[]): Map<number, { hash: string; block: string }> {
  const get = db.prepare("SELECT c.hash, b.block FROM current_blocks c JOIN map_blocks b USING (schema, block_id, hash) WHERE c.schema = ? AND c.block_id = ?");
  const out = new Map<number, { hash: string; block: string }>();
  for (const id of ids) {
    const r = get.get(schema, id) as { hash: string; block: string } | undefined;
    if (r) out.set(id, r);
  }
  return out;
}

/// Store blocks uploaded by `account`, each as its block's current version:
/// a new version is kept with its uploader, a version already stored keeps
/// its first uploader and becomes current again.
export function storeBlocks(db: DatabaseSync, account: string, blocks: { schema: number; id: number; hash: string; json: string }[], now: number) {
  const put = db.prepare("INSERT INTO map_blocks (schema, block_id, hash, block, account_id, uploaded_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING");
  const current = db.prepare("INSERT INTO current_blocks (schema, block_id, hash) VALUES (?, ?, ?) ON CONFLICT (schema, block_id) DO UPDATE SET hash = excluded.hash");
  transaction(db, () => {
    for (const b of blocks) {
      put.run(b.schema, b.id, b.hash, b.json, account, now);
      current.run(b.schema, b.id, b.hash);
    }
  });
}

/// The centres of the streamed and built-in matches issued to `account`
/// whose run was not claimed yet (no stored run).
export function unclaimedCentres(db: DatabaseSync, account: string): LatLon[] {
  const rows = db
    .prepare("SELECT center_lat, center_lon FROM issued_matches WHERE account_id = ? AND center_lat IS NOT NULL AND id NOT IN (SELECT match_id FROM runs)")
    .all(account) as { center_lat: number; center_lon: number }[];
  return rows.map((r) => ({ lat: r.center_lat, lon: r.center_lon }));
}

/// Account `account`'s whole profile, read synchronously.
function snapshotOf(db: DatabaseSync, account: string) {
  const rows = (sql: string) => (db.prepare(sql).all(account) as { v: string }[]).map((r) => JSON.parse(r.v) as unknown);
  return {
    state: rows("SELECT state AS v FROM profile_state WHERE account_id = ?")[0] as ProfileState | undefined,
    matches: rows("SELECT record AS v FROM matches WHERE account_id = ? ORDER BY rowid") as MatchRecord[],
    coverage: rows("SELECT data AS v FROM coverage WHERE account_id = ? ORDER BY rowid") as CoverageCell[],
  };
}

/// Write commit `c` of account `account`'s profile, inside a transaction:
/// ProfileError("conflict") when the stored revision isn't the expected one.
function writeCommit(db: DatabaseSync, account: string, c: Commit) {
  const row = db.prepare("SELECT revision FROM profile_state WHERE account_id = ?").get(account) as { revision: number } | undefined;
  const cur = row ? Number(row.revision) : null;
  if (cur !== c.expectedRevision) throw new ProfileError("conflict", `profile revision ${cur}, expected ${c.expectedRevision}`);
  if (c.replaceAll) {
    db.prepare("DELETE FROM matches WHERE account_id = ?").run(account);
    db.prepare("DELETE FROM coverage WHERE account_id = ?").run(account);
  }
  db.prepare("INSERT INTO profile_state (account_id, revision, state) VALUES (?, ?, ?) ON CONFLICT (account_id) DO UPDATE SET revision = excluded.revision, state = excluded.state").run(
    account,
    c.state.revision,
    JSON.stringify(c.state),
  );
  const putMatch = db.prepare("INSERT INTO matches (account_id, id, record) VALUES (?, ?, ?) ON CONFLICT (account_id, id) DO UPDATE SET record = excluded.record");
  for (const m of c.matches ?? []) putMatch.run(account, m.summary.matchId, JSON.stringify(m));
  const putCell = db.prepare("INSERT INTO coverage (account_id, cell, data) VALUES (?, ?, ?) ON CONFLICT (account_id, cell) DO UPDATE SET data = excluded.data");
  for (const cell of c.cells ?? []) putCell.run(account, cell.cell, JSON.stringify(cell));
}

/// Merge guest `guestId`'s profile into user `userId`'s and delete the
/// guest, in one transaction (DECISIONS.md, "Merging a guest"): the merged
/// profile replaces the user's, the matches issued to the guest (and so
/// their stored runs) and the blocks it uploaded become the user's, and
/// its sessions go with it (ON DELETE CASCADE). Both profiles must exist.
export function mergeGuest(db: DatabaseSync, userId: string, guestId: string) {
  transaction(db, () => {
    const target = snapshotOf(db, userId) as ProfileSnapshot;
    const merged = mergeProfiles(target, snapshotOf(db, guestId) as ProfileSnapshot);
    merged.state.revision = target.state.revision + 1;
    writeCommit(db, userId, { expectedRevision: target.state.revision, state: merged.state, matches: merged.matches, cells: merged.coverage, replaceAll: true });
    db.prepare("UPDATE issued_matches SET account_id = ? WHERE account_id = ?").run(userId, guestId);
    db.prepare("UPDATE map_blocks SET account_id = ? WHERE account_id = ?").run(userId, guestId);
    for (const table of ["matches", "coverage", "profile_state"]) db.prepare(`DELETE FROM ${table} WHERE account_id = ?`).run(guestId);
    db.prepare(`DELETE FROM "user" WHERE id = ?`).run(guestId);
  });
}

/// One account's profile (store.ts `ProfileBackend`). Every call is
/// synchronous underneath, so a commit's revision check and its writes are
/// one transaction that no other request can interleave with.
export class SqliteProfileBackend implements ProfileBackend {
  readonly persistent = true;

  constructor(
    private readonly db: DatabaseSync,
    private readonly account: string,
  ) {}

  private rows(sql: string, ...args: (string | number)[]): string[] {
    return (this.db.prepare(sql).all(this.account, ...args) as { v: string }[]).map((r) => r.v);
  }

  async loadState() {
    const [s] = this.rows("SELECT state AS v FROM profile_state WHERE account_id = ?");
    return s === undefined ? undefined : (JSON.parse(s) as ProfileState);
  }
  async getMatch(id: string) {
    const [m] = this.rows("SELECT record AS v FROM matches WHERE account_id = ? AND id = ?", id);
    return m === undefined ? undefined : (JSON.parse(m) as MatchRecord);
  }
  async allMatches() {
    return this.rows("SELECT record AS v FROM matches WHERE account_id = ? ORDER BY rowid").map((m) => JSON.parse(m) as MatchRecord);
  }
  async getCells(ids: number[]) {
    return ids.flatMap((id) => this.rows("SELECT data AS v FROM coverage WHERE account_id = ? AND cell = ?", id).map((c) => JSON.parse(c) as CoverageCell));
  }
  async allCells() {
    return this.rows("SELECT data AS v FROM coverage WHERE account_id = ? ORDER BY rowid").map((c) => JSON.parse(c) as CoverageCell);
  }
  async snapshot() {
    return snapshotOf(this.db, this.account);
  }
  async commit(c: Commit) {
    transaction(this.db, () => writeCommit(this.db, this.account, c));
  }
  close() {}
}
