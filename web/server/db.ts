// The server's SQLite database (node:sqlite, one file, WAL): accounts and
// each account's profile, stored as the profile already is (one state
// document with its revision, match records, coverage cells), as JSON.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import type { IssuedMatch } from "../src/profile/remote";
import { ProfileError, type Commit, type ProfileBackend } from "../src/profile/store";
import type { CoverageCell, MatchRecord, ProfileState } from "../src/profile/types";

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
     issued_at   INTEGER NOT NULL,
     claimed_at  INTEGER
   );`,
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

/// Store a match issued to `account`, under a new id.
export function issueMatch(db: DatabaseSync, account: string, m: Omit<IssuedMatch, "matchId">, now: number): IssuedMatch {
  const matchId = randomUUID();
  db.prepare("INSERT INTO issued_matches (id, account_id, seed, deck, multiplier, issued_at) VALUES (?, ?, ?, ?, ?, ?)").run(matchId, account, m.seed, JSON.stringify(m.deck), m.populationMultiplier, now);
  return { matchId, ...m };
}

/// Whether match `id` was issued to `account`.
export function issuedTo(db: DatabaseSync, id: string, account: string): boolean {
  return db.prepare("SELECT 1 FROM issued_matches WHERE id = ? AND account_id = ?").get(id, account) !== undefined;
}

/// Mark an issued match claimed; throws if it already was (the caller's
/// transaction then rolls back).
export function markClaimed(db: DatabaseSync, id: string, now: number) {
  if (Number(db.prepare("UPDATE issued_matches SET claimed_at = ? WHERE id = ? AND claimed_at IS NULL").run(now, id).changes) !== 1) throw new Error(`match ${id} is already claimed`);
}

/// One account's profile (store.ts `ProfileBackend`). Every call is
/// synchronous underneath, so a commit's revision check and its writes are
/// one transaction that no other request can interleave with.
export class SqliteProfileBackend implements ProfileBackend {
  readonly persistent = true;

  constructor(
    private readonly db: DatabaseSync,
    private readonly account: string,
    /// Runs inside each commit's transaction, after its writes (a throw rolls it back).
    private readonly onCommit?: (c: Commit) => void,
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
      this.onCommit?.(c);
    });
  }
  close() {}
}
