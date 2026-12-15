// The server's SQLite database (node:sqlite, one file, WAL): users and
// their sessions on Better Auth's tables, and each user's profile, stored
// as the profile already is (one state document with its revision, match
// records, coverage cells), as JSON. The game tables call the user
// `account_id`.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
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

/// A new guest user and its first session: a random 256-bit token, of
/// which only the SHA-256 is kept.
export function createGuest(db: DatabaseSync, now = Date.now(), userAgent: string | null = null): { id: string; token: string } {
  const id = randomUUID();
  const token = randomBytes(32).toString("base64url");
  transaction(db, () => {
    db.prepare(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt, isAnonymous, twoFactorEnabled) VALUES (?, 'Guest', ?, 0, ?, ?, 1, 0)`).run(
      id,
      `${id}@guest.invalid`,
      iso(now),
      iso(now),
    );
    db.prepare(`INSERT INTO "session" (id, expiresAt, token, createdAt, updatedAt, userAgent, userId) VALUES (?, ?, ?, ?, ?, ?, ?)`).run(
      randomUUID(),
      iso(now + SESSION_MS),
      tokenHash(token),
      iso(now),
      iso(now),
      userAgent,
      id,
    );
  });
  return { id, token };
}

/// The live session a token opens (its id and user), or null. A session
/// last renewed over a day ago gets another year.
export function sessionOf(db: DatabaseSync, token: string, now: number): { id: string; userId: string } | null {
  const s = db.prepare(`SELECT id, userId, expiresAt, updatedAt FROM "session" WHERE token = ?`).get(tokenHash(token)) as
    | { id: string; userId: string; expiresAt: string; updatedAt: string }
    | undefined;
  if (!s || Date.parse(s.expiresAt) <= now) return null;
  if (now - Date.parse(s.updatedAt) > DAY_MS) db.prepare(`UPDATE "session" SET expiresAt = ?, updatedAt = ? WHERE id = ?`).run(iso(now + SESSION_MS), iso(now), s.id);
  return { id: s.id, userId: s.userId };
}

/// A user's sessions, oldest first.
export function sessionsOf(db: DatabaseSync, userId: string): { id: string; userAgent: string | null; createdAt: string }[] {
  return db.prepare(`SELECT id, userAgent, createdAt FROM "session" WHERE userId = ? ORDER BY createdAt, id`).all(userId) as never;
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

/// Keep match `id`'s run (record JSON, its map hash, the content hashes of
/// the chunks it was replayed on) with its verdict. The first one stays:
/// a run is judged once.
export function storeRun(db: DatabaseSync, id: string, run: { record: string; mapHash: string; chunks: string[] }, v: Verdict, now: number) {
  db.prepare("INSERT INTO runs (match_id, record, map_hash, chunks, verdict, summary, verified_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (match_id) DO NOTHING").run(
    id,
    run.record,
    run.mapHash,
    JSON.stringify(run.chunks),
    v.ok ? "ok" : JSON.stringify(v.error),
    v.ok ? JSON.stringify(v.summary) : null,
    now,
  );
}

/// Store map chunks (JSON texts) once per content: returns their SHA-256s, in order.
export function storeChunks(db: DatabaseSync, chunks: string[]): string[] {
  const put = db.prepare("INSERT INTO map_chunks (hash, chunk) VALUES (?, ?) ON CONFLICT (hash) DO NOTHING");
  return chunks.map((c) => {
    const hash = createHash("sha256").update(c).digest("hex");
    put.run(hash, c);
    return hash;
  });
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
    return { state: await this.loadState(), matches: await this.allMatches(), coverage: await this.allCells() };
  }
  async commit(c: Commit) {
    const db = this.db;
    const account = this.account;
    transaction(db, () => {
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
    });
  }
  close() {}
}
