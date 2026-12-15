// The server's SQLite database (node:sqlite, one file, WAL): accounts and
// each account's profile, stored as the profile already is (one state
// document with its revision, match records, coverage cells), as JSON.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import type { IssuedMatch } from "../src/profile/remote";
import { ProfileError, type Commit, type ProfileBackend } from "../src/profile/store";
import type { CoverageCell, LatLon, MatchRecord, ProfileState, Tier } from "../src/profile/types";
import type { ReplaySummary, Verdict } from "./verifier";

/// Schema migrations: entry i takes the database from version i to i + 1
/// (`PRAGMA user_version`). Only ever append.
export const MIGRATIONS: string[] = [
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
];

/// Apply the migrations the database hasn't had yet, each in its own
/// transaction with its version bump. Returns how many ran.
export function migrate(db: DatabaseSync): number {
  const from = Number((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version);
  if (from > MIGRATIONS.length) throw new Error(`database schema ${from} is newer than this server (${MIGRATIONS.length})`);
  for (let v = from; v < MIGRATIONS.length; v++) {
    transaction(db, () => {
      db.exec(MIGRATIONS[v]);
      db.exec(`PRAGMA user_version = ${v + 1}`);
    });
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

const sha256 = (token: string) => createHash("sha256").update(token).digest();

/// A new account: a random 256-bit token, of which only the SHA-256 is kept.
export function createAccount(db: DatabaseSync): { id: string; token: string } {
  const id = randomUUID();
  const token = randomBytes(32).toString("base64url");
  db.prepare("INSERT INTO accounts (id, token_hash, created_at) VALUES (?, ?, ?)").run(id, sha256(token), Date.now());
  return { id, token };
}

/// The account a token belongs to, or null.
export function accountOf(db: DatabaseSync, token: string): string | null {
  const row = db.prepare("SELECT id FROM accounts WHERE token_hash = ?").get(sha256(token)) as { id: string } | undefined;
  return row?.id ?? null;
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
