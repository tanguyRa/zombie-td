// The profile storage contract (store.ts `ProfileBackend`), run on every
// backend: memory, IndexedDB and the server's SQLite (web/server/db.ts).
// Commit with its revision check, the snapshot, matches and coverage cells.
import { IDBFactory } from "fake-indexeddb";
import { describe, expect, it } from "vitest";
import { IdbProfileBackend, MemoryProfileBackend, ProfileError, type Commit, type ProfileBackend } from "../../src/profile/store";
import type { CoverageCell, MatchRecord, ProfileState } from "../../src/profile/types";
import { createAccount, openDb, SqliteProfileBackend } from "../../server/db";
import { summary } from "./profile_helpers";

const state = (revision: number, profileId = "p1") => ({ profileId, revision, schema: 1 }) as unknown as ProfileState;
const match = (id: string): MatchRecord => ({ summary: summary({ matchId: id, runRecordId: `rr-${id}` }), runRecord: { log: [id] }, claimedAt: "2026-11-22T10:00:00.000Z", payout: { waveTickets: 1, clearedTickets: 0, civilianTickets: 0, noRetryBonus: 0, total: 1 }, cleared: true });
const cell = (id: number): CoverageCell => ({ cell: id, tier: "recruit", cities: { "name:paris": "recruit" }, areaM2: 100, bounds: { south: 1, west: 2, north: 3, east: 4 } }) as CoverageCell;

const BACKENDS: [string, () => Promise<ProfileBackend>][] = [
  ["memory", async () => new MemoryProfileBackend()],
  ["IndexedDB", () => IdbProfileBackend.open({ indexedDB: new IDBFactory() })],
  [
    "SQLite",
    async () => {
      const db = openDb(":memory:");
      return new SqliteProfileBackend(db, createAccount(db).id);
    },
  ],
];

describe.each(BACKENDS)("profile backend: %s", (_name, open) => {
  const commit = (b: ProfileBackend, c: Commit) => b.commit(c);

  it("starts empty, then commits the state, matches and cells", async () => {
    const b = await open();
    expect(await b.loadState()).toBeUndefined();
    expect(await b.snapshot()).toEqual({ state: undefined, matches: [], coverage: [] });
    await commit(b, { expectedRevision: null, state: state(1), matches: [match("a")], cells: [cell(7)] });
    expect(await b.loadState()).toEqual(state(1));
    expect(await b.getMatch("a")).toEqual(match("a"));
    expect(await b.getMatch("nope")).toBeUndefined();
    expect(await b.allMatches()).toEqual([match("a")]);
    expect(await b.getCells([7, 8])).toEqual([cell(7)]);
    expect(await b.allCells()).toEqual([cell(7)]);
  });

  it("refuses a commit on a stale revision and keeps the stored data", async () => {
    const b = await open();
    await commit(b, { expectedRevision: null, state: state(1), matches: [match("a")] });
    const stale = commit(b, { expectedRevision: 0, state: state(2), matches: [match("b")], cells: [cell(1)] });
    await expect(stale).rejects.toBeInstanceOf(ProfileError);
    await expect(stale).rejects.toMatchObject({ code: "conflict" });
    await expect(commit(b, { expectedRevision: null, state: state(2) })).rejects.toMatchObject({ code: "conflict" });
    expect(await b.snapshot()).toEqual({ state: state(1), matches: [match("a")], coverage: [] });
    await commit(b, { expectedRevision: 1, state: state(2), matches: [match("b")], cells: [cell(1)] });
    expect((await b.loadState())!.revision).toBe(2);
    expect((await b.allMatches()).map((m) => m.summary.matchId).sort()).toEqual(["a", "b"]);
  });

  it("updates a cell in place and replaces everything on replaceAll", async () => {
    const b = await open();
    await commit(b, { expectedRevision: null, state: state(1), matches: [match("a"), match("b")], cells: [cell(1), cell(2)] });
    const better = { ...cell(2), tier: "elite" } as CoverageCell;
    await commit(b, { expectedRevision: 1, state: state(2), cells: [better] });
    expect(await b.getCells([2])).toEqual([better]);
    await commit(b, { expectedRevision: 2, state: state(3), matches: [match("c")], cells: [cell(9)], replaceAll: true });
    const snap = await b.snapshot();
    expect(snap.state).toEqual(state(3));
    expect(snap.matches).toEqual([match("c")]);
    expect(snap.coverage).toEqual([cell(9)]);
  });

  it("returns copies: changing a read value doesn't change the store", async () => {
    const b = await open();
    await commit(b, { expectedRevision: null, state: state(1), matches: [match("a")], cells: [cell(1)] });
    (await b.loadState())!.revision = 99;
    (await b.getMatch("a"))!.cleared = false;
    (await b.allCells())[0].tier = "nightmare";
    expect(await b.snapshot()).toEqual({ state: state(1), matches: [match("a")], coverage: [cell(1)] });
  });
});
