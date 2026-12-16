// The server's profile API (web/server/api.ts on db.ts): guest users with
// one session (bearer token) per browser, sign-out, the RPC route onto each
// account's profile, accounts
// kept apart, the crate RNG and the daily caps on the server's side, matches
// issued by the server and paid once through their claim route, the rate
// and size limits and the request log, and the database migrations.
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { createHash, randomUUID } from "node:crypto";
import { issueMatch, MIGRATIONS, migrate, openDb, SESSION_MS, SqliteProfileBackend, storeBlocks } from "../../server/db";
import { createServer, googleFromEnv } from "../../server/main";
import { LocalProfileService, memoryProfile } from "../../src/profile/service";
import { requireRegistered, type ApiOptions } from "../../server/api";
import { hashPassword, verifyPassword } from "../../server/password";
import { open, totp } from "../../server/totp";
import { Authenticator } from "./authenticator";
import { FakeClock, T0, summary } from "./profile_helpers";
import { DEFAULT_TABLES, populationMultiplier } from "../../src/profile/data";
import { computePayout } from "../../src/profile/rewards";
import { Verifier } from "../../server/verifier";
import { REPO } from "./fixtures";
import { blocksRun, GOLDEN, MARAIS, maraisBlocks, maraisRun, streamedRun } from "./runs";
import { blockAt, blockLatLonBounds } from "../../src/map/blocks";
import { makeCachedBlock, SCHEMA_VERSION, type BlockExtras, type CachedBlock } from "../../src/map/cache";
import type { RawBuilding } from "../../src/map/overpass";

/// Where a match is issued: the Marais level, or streamed at its centre (streamedRun's).
const ON_MARAIS = { level: "paris-marais" };
const STREAMED = { center: { lat: 48.858, lon: 2.358 } };

type Post = (path: string, body: unknown, token?: string, headers?: Record<string, string>) => Promise<Response>;

const closers: (() => void)[] = [];
afterEach(() => closers.splice(0).forEach((c) => c()));

async function start(opts: Partial<ApiOptions> = {}) {
  const server = createServer(mkdtempSync(join(tmpdir(), "zt-api-")), { db: openDb(":memory:"), log: () => {}, ...opts });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  closers.push(() => server.close());
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post: Post = (path, body, token, headers = {}) =>
    fetch(`${base}${path}`, { method: "POST", headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers }, body: JSON.stringify(body) });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const me = async (token: string): Promise<any> => {
    const r = await fetch(`${base}/api/me`, { headers: { Authorization: `Bearer ${token}` } });
    return { status: r.status, ...(await r.json()) };
  };
  const account = async (userAgent?: string) => {
    const r = await post("/api/accounts", null, undefined, userAgent ? { "User-Agent": userAgent } : {});
    expect(r.status).toBe(201);
    const { token } = (await r.json()) as { token: string };
    // The service's methods, as the browser's remote profile calls them.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const rpc = async (method: string, ...args: unknown[]): Promise<any> => {
      const res = await post(`/api/rpc/${method}`, args, token);
      const out = await res.json();
      if (!res.ok) throw Object.assign(new Error(out.error), { status: res.status, code: out.code });
      return out;
    };
    // Issue a match with the starter deck (or `deck`) on the Marais (or
    // `where`: a built-in level's name or a streamed match's centre).
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const issue = async (deck?: string[], tier = "recruit", where: object = ON_MARAIS): Promise<any> => {
      const res = await post("/api/matches", { deck: deck ?? (await rpc("listDecks"))[0].instanceIds, tier, ...where }, token);
      return { status: res.status, ...(await res.json()) };
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    // `blocks`: the block versions a streamed run was played on.
    const claim = async (matchId: string, runRecord: unknown, s = summary(), blocks?: unknown[]): Promise<any> => {
      const res = await post(`/api/matches/${matchId}/claim`, { summary: s, runRecord, blocks }, token);
      return { status: res.status, ...(await res.json()) };
    };
    return { token, rpc, issue, claim };
  };
  return { base, post, me, account };
}

describe("accounts", () => {
  it("creates an account with a 256-bit token; a missing or wrong token is refused", async () => {
    const { post, account } = await start();
    const a = await account();
    expect(Buffer.from(a.token, "base64url")).toHaveLength(32);
    expect((await a.rpc("info")).profileId).toBeTruthy();
    expect((await post("/api/rpc/info", [])).status).toBe(401);
    expect((await post("/api/rpc/info", [], "not-a-token")).status).toBe(401);
    expect((await post("/api/rpc/info", [], a.token.slice(1))).status).toBe(401);
    const basic = await fetch(`${(await start()).base}/api/rpc/info`, { method: "POST", headers: { Authorization: `Basic ${a.token}` }, body: "[]" });
    expect(basic.status).toBe(401);
  });

  it("creates a guest user and a session that keeps only the token's SHA-256, in hex", async () => {
    const db = openDb(":memory:");
    const { account } = await start({ db, now: () => T0 });
    const { token } = await account("Test Browser/1");
    const users = db.prepare('SELECT * FROM "user"').all() as Record<string, unknown>[];
    expect(users).toEqual([
      expect.objectContaining({ name: "Guest", email: `${users[0].id}@guest.invalid`, emailVerified: 0, isAnonymous: 1, username: null, createdAt: new Date(T0).toISOString() }),
    ]);
    const sessions = db.prepare('SELECT * FROM "session"').all() as Record<string, unknown>[];
    expect(sessions).toEqual([
      expect.objectContaining({
        token: createHash("sha256").update(token).digest("hex"),
        userId: users[0].id,
        userAgent: "Test Browser/1",
        ipAddress: null,
        createdAt: new Date(T0).toISOString(),
        expiresAt: new Date(T0 + SESSION_MS).toISOString(),
      }),
    ]);
    expect(JSON.stringify([users, sessions])).not.toContain(token);
  });

  it("a new account has the starter deck", async () => {
    const { account } = await start();
    const a = await account();
    const decks = await a.rpc("listDecks");
    expect(decks.map((d: { name: string }) => d.name)).toEqual(["Civil Defence Issue"]);
    expect(await a.rpc("listCards")).toHaveLength(20);
  });

  it("two accounts never see each other's cards, decks, matches or tickets", async () => {
    const { account } = await start({ matchSeed: () => 12n });
    const a = await account();
    const b = await account();
    const [starter] = await a.rpc("listDecks");
    const saved = await a.rpc("saveDeck", { name: "Mine", instanceIds: starter.instanceIds });
    expect(saved.ok).toBe(true);
    const m = await a.issue();
    expect((await a.claim(m.matchId, maraisRun(m, true))).paid).toBe(true);
    expect((await a.rpc("listTickets")).length).toBeGreaterThan(0);

    expect((await b.rpc("listDecks")).map((d: { name: string }) => d.name)).toEqual(["Civil Defence Issue"]);
    expect(await b.rpc("getDeck", saved.deck.id)).toBeNull();
    const bCards = new Set((await b.rpc("listCards")).map((c: { instanceId: string }) => c.instanceId));
    expect((await a.rpc("listCards")).some((c: { instanceId: string }) => bCards.has(c.instanceId))).toBe(false);
    await expect(b.rpc("checkDeck", starter.instanceIds)).resolves.not.toEqual([]); // not B's cards
    expect(await b.rpc("listMatches")).toEqual([]);
    expect(await b.rpc("getMatch", m.matchId)).toBeNull();
    expect(await b.rpc("listTickets")).toEqual([]);
  });

  it("answers a profile error as 400 with its code, refuses a body that isn't an argument list", async () => {
    const { post, account } = await start();
    const a = await account();
    await expect(a.rpc("openCrate")).rejects.toMatchObject({ status: 400, code: "no_ticket" });
    expect((await post("/api/rpc/info", { not: "an array" }, a.token)).status).toBe(400);
  });

  it("doesn't expose importProfile or anything that isn't a profile method", async () => {
    const { post, account } = await start();
    const a = await account();
    const exp = await a.rpc("exportProfile");
    for (const m of ["importProfile", "constructor", "mutate", "close", "nope"]) expect((await post(`/api/rpc/${m}`, [exp], a.token)).status).toBe(404);
    expect((await fetch(`${(await start()).base}/api/rpc/info`)).status).toBe(404);
  });
});

describe("sessions", () => {
  const DAY = 86_400_000;
  const expiresAt = (db: DatabaseSync) => (db.prepare('SELECT expiresAt FROM "session"').get() as { expiresAt: string }).expiresAt;

  it("an expired session answers 401; one used over a day after its last renewal gets another year", async () => {
    const db = openDb(":memory:");
    let now = T0;
    const { post, account } = await start({ db, now: () => now });
    const a = await account();
    expect(expiresAt(db)).toBe(new Date(T0 + SESSION_MS).toISOString());
    now = T0 + DAY; // not over a day yet: unchanged
    expect((await post("/api/rpc/info", [], a.token)).status).toBe(200);
    expect(expiresAt(db)).toBe(new Date(T0 + SESSION_MS).toISOString());
    now = T0 + DAY + 1;
    expect((await post("/api/rpc/info", [], a.token)).status).toBe(200);
    expect(expiresAt(db)).toBe(new Date(now + SESSION_MS).toISOString());
    now += SESSION_MS;
    expect((await post("/api/rpc/info", [], a.token)).status).toBe(401);
    expect((await post("/api/matches", { deck: [], tier: "recruit" }, a.token)).status).toBe(401);
  });

  it("GET /api/me answers a guest with its sessions, the current one marked", async () => {
    const db = openDb(":memory:");
    const { me, account } = await start({ db, now: () => T0 });
    const a = await account("Browser A");
    // A second browser's session of the same user.
    const other = "second-browser-token";
    const userId = (db.prepare('SELECT id FROM "user"').get() as { id: string }).id;
    db.prepare(`INSERT INTO "session" (id, expiresAt, token, createdAt, updatedAt, userAgent, userId) VALUES ('s2', ?, ?, ?, ?, 'Browser B', ?)`).run(
      new Date(T0 + SESSION_MS).toISOString(),
      createHash("sha256").update(other).digest("hex"),
      new Date(T0 + 1).toISOString(),
      new Date(T0 + 1).toISOString(),
      userId,
    );
    const answer = await me(a.token);
    expect(answer).toEqual({
      status: 200,
      registered: false,
      displayName: null,
      name: "Guest",
      email: null,
      googleSignIn: false,
      twoFactorOffered: false,
      methods: { passkeys: [], password: false, google: false, twoFactor: false },
      sessions: [
        { id: expect.any(String), userAgent: "Browser A", createdAt: new Date(T0).toISOString(), current: true },
        { id: "s2", userAgent: "Browser B", createdAt: new Date(T0 + 1).toISOString(), current: false },
      ],
    });
    expect((await me(other)).sessions.map((s: { current: boolean }) => s.current)).toEqual([false, true]);
    expect((await me("nope")).status).toBe(401);
  });

  it("sign out ends only this session; sign out everywhere ends all of the user's", async () => {
    const db = openDb(":memory:");
    const { post, me, account } = await start({ db });
    const a = await account();
    const b = await account();
    const userId = (db.prepare('SELECT userId FROM "session" WHERE token = ?').get(createHash("sha256").update(a.token).digest("hex")) as { userId: string }).userId;
    const second = (token: string) =>
      db.prepare(`INSERT INTO "session" (id, expiresAt, token, createdAt, updatedAt, userId) VALUES (?, ?, ?, ?, ?, ?)`).run(
        token,
        new Date(Date.now() + SESSION_MS).toISOString(),
        createHash("sha256").update(token).digest("hex"),
        new Date().toISOString(),
        new Date().toISOString(),
        userId,
      );
    second("a-second");
    second("a-third");
    expect((await post("/api/me/sign-out", null, a.token)).status).toBe(200);
    expect((await post("/api/rpc/info", [], a.token)).status).toBe(401);
    expect((await me("a-second")).sessions).toHaveLength(2);
    expect((await post("/api/me/sign-out-everywhere", null, "a-second")).status).toBe(200);
    expect((await post("/api/rpc/info", [], "a-second")).status).toBe(401);
    expect((await post("/api/rpc/info", [], "a-third")).status).toBe(401);
    // The user and its profile stay; another user's session too.
    expect(db.prepare('SELECT count(*) AS n FROM "user" WHERE id = ?').get(userId)).toEqual({ n: 1 });
    expect((await post("/api/rpc/info", [], b.token)).status).toBe(200);
    expect((await post("/api/me/sign-out", null)).status).toBe(401);
  });
});

describe("rules on the server's side", () => {
  it("a crate rolls with the server's RNG: the client sends nothing that changes it", async () => {
    const { account } = await start({ seed: () => 7n, now: () => T0, matchSeed: () => 12n });
    const a = await account();
    // The same profile kept locally with the server's seed and clock.
    const local = await memoryProfile({ seed: 7n, clock: new FakeClock(T0) });
    const m = await a.issue();
    const paid = await a.claim(m.matchId, maraisRun(m, true));
    expect(paid.tickets).toHaveLength(1);
    await local.claimMatch(paid.summary, null);
    // Extra arguments (a would-be seed) are ignored.
    const remote = await a.rpc("openCrate", undefined, { seed: "1", rng: { state: "0", inc: "1" } });
    const expected = JSON.parse(JSON.stringify(await local.openCrate()));
    expect(remote.cards.map((c: { cardId: string }) => c.cardId)).toEqual(expected.cards.map((c: { cardId: string }) => c.cardId));
    expect(remote.crate.lore).toBe(expected.crate.lore);
  });

  it("the daily caps count on the server's UTC day", async () => {
    const clock = new FakeClock(Date.UTC(2026, 10, 22, 23, 30));
    const { account } = await start({ now: () => clock.now() });
    const a = await account();
    const fb = (m: string) => ({ kind: "first_blood", matchId: m, wave: 1, city: "Paris", district: "", tier: "recruit", populationSaved: 0 });
    // 23:30 UTC is already the 23rd in Paris: still the 22nd here.
    expect(await a.rpc("recordDailyEvent", fb("x"))).toMatchObject({ day: "2026-11-22" });
    expect((await a.rpc("recordDailyEvent", fb("y"))).granted).toEqual([]);
    clock.advance(40 * 60_000); // 00:10 UTC
    const next = await a.rpc("recordDailyEvent", fb("z"));
    expect(next.day).toBe("2026-11-23");
    expect(next.granted).toHaveLength(1);
  });
});

describe("issued matches", () => {
  it("the server picks the seed and stores what it issued", async () => {
    const db = openDb(":memory:");
    const { account } = await start({ db, now: () => T0 });
    const a = await account();
    const [starter] = await a.rpc("listDecks");
    const m = await a.issue(starter.instanceIds);
    expect(m.status).toBe(201);
    expect(m.seed).toMatch(/^\d+$/);
    expect(BigInt(m.seed)).toBeLessThan(2n ** 64n);
    expect(m.deck).toEqual(await a.rpc("deckCardIds", starter.id));
    expect(m.populationMultiplier).toBe(Math.fround(0.3));
    expect((await a.issue(starter.instanceIds)).seed).not.toBe(m.seed);
    const row = db.prepare("SELECT seed, deck, multiplier, issued_at FROM issued_matches WHERE id = ?").get(m.matchId);
    expect(row).toEqual({ seed: m.seed, deck: JSON.stringify(m.deck), multiplier: m.populationMultiplier, issued_at: T0 });
  });

  it("an issued match is paid once, under its issued id, from the replay's summary", async () => {
    const db = openDb(":memory:");
    const { account } = await start({ db, now: () => T0, matchSeed: () => 12n });
    const a = await account();
    const m = await a.issue();
    const run = maraisRun(m, true);
    // The client claims a cleared elite match elsewhere; the replay says wave 1 won on the Marais.
    const first = await a.claim(m.matchId, run, summary({ matchId: "client-picked", tier: "elite", center: { lat: 1, lon: 1 }, mvpCard: "not-in-the-deck" }));
    expect(first).toMatchObject({ status: 200, paid: true });
    expect(first.summary).toMatchObject({ matchId: m.matchId, tier: "recruit", wavesWon: 1, furthestWave: 2, savedPerWave: [754], retries: 0, center: { lat: 48.858, lon: 2.358 }, defendedRadiusM: 150, mvpCard: null });
    expect(first.payout).toEqual(computePayout(DEFAULT_TABLES.rewards.payout, first.summary));
    expect(first.tickets).toHaveLength(1);
    expect(first.tickets.every((t: { matchId: string }) => t.matchId === m.matchId)).toBe(true);
    const [stored] = await a.rpc("listMatches");
    expect(stored.summary).toEqual(first.summary);
    expect(db.prepare("SELECT verdict, map_hash, record FROM runs WHERE match_id = ?").get(m.matchId)).toEqual({ verdict: "ok", map_hash: run.map.snapshot_hash, record: JSON.stringify(run) });
    const tickets = (await a.rpc("listTickets")).length;
    const again = await a.claim(m.matchId, run);
    expect(again).toMatchObject({ status: 200, paid: false, tickets: [] });
    expect((await a.rpc("listTickets")).length).toBe(tickets);
  });

  it("two claims of one match at once pay once", async () => {
    const { account } = await start();
    const a = await account();
    const m = await a.issue();
    const both = await Promise.all([a.claim(m.matchId, maraisRun(m)), a.claim(m.matchId, maraisRun(m))]);
    expect(both.map((c) => c.status)).toEqual([200, 200]);
    expect(both.filter((c) => c.paid)).toHaveLength(1);
  });

  it("a claim for a match never issued, or issued to another account, is refused", async () => {
    const { account } = await start();
    const a = await account();
    const b = await account();
    expect(await a.claim("never-issued", null)).toMatchObject({ status: 404, code: "unknown_match" });
    const m = await b.issue();
    expect(await a.claim(m.matchId, maraisRun(m))).toMatchObject({ status: 404, code: "unknown_match" });
    expect(await a.rpc("listTickets")).toEqual([]);
    // B's own claim still pays: A's attempt didn't use it up.
    expect(await b.claim(m.matchId, maraisRun(m))).toMatchObject({ status: 200, paid: true });
  });

  it("the RPC route refuses the payout method", async () => {
    const { post, account } = await start();
    const a = await account();
    const { matchId } = await a.issue();
    expect((await post("/api/rpc/claimMatch", [summary({ matchId }), null], a.token)).status).toBe(404);
    expect(await a.rpc("listTickets")).toEqual([]);
  });

  it("an unowned card or an illegal deck is refused with the deck's problems; a locked tier too", async () => {
    const db = openDb(":memory:");
    const { account } = await start({ db });
    const a = await account();
    const b = await account();
    const [starter] = await a.rpc("listDecks");
    const [other] = await b.rpc("listDecks");
    const unowned = await a.issue([...starter.instanceIds.slice(1), other.instanceIds[0]]);
    expect(unowned).toMatchObject({ status: 400, code: "illegal_deck" });
    expect(unowned.problems).toContainEqual({ error: "not_owned", instanceId: other.instanceIds[0] });
    const short = await a.issue(starter.instanceIds.slice(1));
    expect(short).toMatchObject({ status: 400, code: "illegal_deck" });
    expect(short.problems).toEqual(await a.rpc("checkDeck", starter.instanceIds.slice(1)));
    expect(short.problems.length).toBeGreaterThan(0);
    expect(await a.issue(undefined, "elite")).toMatchObject({ status: 400, code: "tier_locked" });
    expect(await a.issue(undefined, "nope")).toMatchObject({ status: 400, code: "tier_locked" });
    expect((await a.issue(["x", 1] as never)).status).toBe(400);
    expect(db.prepare("SELECT COUNT(*) AS n FROM issued_matches").get()).toEqual({ n: 0 });
  });

  it("keeps the match's centre: a streamed match's (as the browser's shell rounds it), a built-in level's own", async () => {
    const db = openDb(":memory:");
    const { account } = await start({ db });
    const a = await account();
    const centre = (id: string) => db.prepare("SELECT center_lat, center_lon FROM issued_matches WHERE id = ?").get(id);
    const streamed = await a.issue(undefined, "recruit", { center: { lat: 48.85812345, lon: 2.3581 } });
    expect(streamed.status).toBe(201);
    expect(centre(streamed.matchId)).toEqual({ center_lat: 48.858123, center_lon: 2.3581 });
    // A level's centre is its own, whatever centre the client sends with it.
    expect(centre((await a.issue(undefined, "recruit", { level: "suburb", center: { lat: 1, lon: 1 } })).matchId)).toEqual({ center_lat: 48.8935, center_lon: 2.133 });
    expect(centre((await a.issue()).matchId)).toEqual({ center_lat: 48.858, center_lon: 2.358 });
  });

  it("a streamed match without a valid centre, or an unknown level, is not issued", async () => {
    const db = openDb(":memory:");
    const { account } = await start({ db });
    const a = await account();
    const refused: object[] = [
      {},
      { center: null },
      { center: { lat: 48.858 } },
      { center: { lat: "48.858", lon: 2.358 } },
      { center: { lat: Infinity, lon: 2.358 } }, // JSON sends it as null
      { center: { lat: 91, lon: 2.358 } },
      { center: { lat: 48.858, lon: -181 } },
      { level: "nowhere" },
      { level: "toString" },
    ];
    for (const where of refused) expect((await a.issue(undefined, "recruit", where)).status, JSON.stringify(where)).toBe(400);
    expect(db.prepare("SELECT COUNT(*) AS n FROM issued_matches").get()).toEqual({ n: 0 });
  });

  it("a run played elsewhere than its issued centre is refused and pays nothing", async () => {
    const { account } = await start();
    const a = await account();
    // Streamed at the Marais's centre, issued a little further east.
    const m1 = await a.issue(undefined, "recruit", { center: { lat: 48.858, lon: 2.36 } });
    expect(await a.claim(m1.matchId, streamedRun(m1), summary(), [])).toMatchObject({ status: 400, code: "run_refused", verdict: { error: "wrong_centre" } });
    // Played on the Marais, issued on the suburb.
    const m2 = await a.issue(undefined, "recruit", { level: "suburb" });
    expect(await a.claim(m2.matchId, maraisRun(m2))).toMatchObject({ status: 400, code: "run_refused", verdict: { error: "wrong_centre" } });
    expect(await a.rpc("listTickets")).toEqual([]);
    expect(await a.rpc("listMatches")).toEqual([]);
  });

  it("needs the account's token", async () => {
    const { post, account } = await start();
    const a = await account();
    const { matchId } = await a.issue();
    expect((await post("/api/matches", { deck: [], tier: "recruit" })).status).toBe(401);
    expect((await post(`/api/matches/${matchId}/claim`, { summary: summary(), runRecord: null })).status).toBe(401);
  });
});

describe("verified claims", () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  type Run = any;
  const tampered: [string, (r: Run) => void, string][] = [
    ["a changed action", (r) => (r.actions.at(-1).tick += 1), "diverged"],
    ["a changed seed", (r) => (r.setup.seed = "13"), "unexpected"],
    ["a changed deck", (r) => r.setup.deck.reverse(), "unexpected"],
    ["a changed multiplier", (r) => (r.setup.population_multiplier = 0.6), "unexpected"],
    ["a summary that claims more than the replay", (r) => (r.end.waves[0].end_civilians += 1000), "outcome"],
  ];
  for (const [what, tamper, error] of tampered) {
    it(`a record with ${what} is refused, pays nothing, and its verdict is kept`, async () => {
      const db = openDb(":memory:");
      const { account } = await start({ db, matchSeed: () => 12n });
      const a = await account();
      const m = await a.issue();
      const run = maraisRun(m, true);
      tamper(run);
      const out = await a.claim(m.matchId, run);
      expect(out).toMatchObject({ status: 400, code: "run_refused", verdict: { error } });
      expect(out.error).toContain("could not verify this run");
      expect(await a.rpc("listTickets")).toEqual([]);
      expect(await a.rpc("listMatches")).toEqual([]);
      const row = db.prepare("SELECT verdict, summary, record FROM runs WHERE match_id = ?").get(m.matchId) as { verdict: string; summary: null; record: string };
      expect(row).toEqual({ verdict: JSON.stringify(out.verdict), summary: null, record: JSON.stringify(run) });
      // A run is judged once: the genuine record no longer pays either.
      expect(await a.claim(m.matchId, maraisRun(m, true))).toMatchObject({ status: 400, code: "run_refused", verdict: out.verdict });
    });
  }

  describe("a streamed run replays on the server's blocks", () => {
    const BLOCKS = maraisBlocks();
    const versionsOf = (blocks: CachedBlock[]) => blocks.map((b) => ({ id: b.id, hash: b.hash }));
    /// Another version of `b`: its first building dropped.
    const forge = (b: CachedBlock) => makeCachedBlock(b.id, b.buildings.slice(1), new Date(T0), b.schema, b);

    async function setup() {
      const db = openDb(":memory:");
      const { post, account } = await start({ db });
      const a = await account();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const upload = async (blocks: CachedBlock[], token = a.token): Promise<any> => ({ status: (await post("/api/blocks", { blocks }, token)).status });
      const runs = () => db.prepare("SELECT COUNT(*) AS n FROM runs").get();
      return { db, account, a, upload, runs, blocks: await BLOCKS };
    }

    it("pays on the versions its claim names, even after another upload made another version current, and keeps them with the run", async () => {
      const { db, account, a, upload, blocks } = await setup();
      const m1 = await a.issue(undefined, "recruit", STREAMED);
      expect(await upload(blocks)).toEqual({ status: 200 });
      const r1 = blocksRun(m1, blocks);
      expect(r1.map.source).toBe("chunks");
      expect(r1.map.blocks).toEqual(blocks.map((b) => b.id));
      expect(await a.claim(m1.matchId, r1, summary(), versionsOf(blocks))).toMatchObject({ status: 200, paid: true });
      expect(db.prepare("SELECT blocks, map_schema FROM runs WHERE match_id = ?").get(m1.matchId)).toEqual({ blocks: JSON.stringify(versionsOf(blocks)), map_schema: SCHEMA_VERSION });

      // Another player uploads another version of a block: it is current now.
      const b = await account();
      await b.issue(undefined, "recruit", STREAMED);
      const other = forge(blocks.find((x) => x.buildings.length)!);
      expect(await upload([other], b.token)).toEqual({ status: 200 });
      expect(db.prepare("SELECT hash FROM current_blocks WHERE block_id = ?").get(other.id)).toEqual({ hash: other.hash });
      const m2 = await a.issue(undefined, "recruit", STREAMED);
      expect(await a.claim(m2.matchId, blocksRun(m2, blocks), summary(), versionsOf(blocks))).toMatchObject({ status: 200, paid: true });
    });

    it("a claim names one version per block of the record; another set of ids is refused and judges nothing", async () => {
      const { a, upload, runs, blocks } = await setup();
      const m = await a.issue(undefined, "recruit", STREAMED);
      await upload(blocks);
      const run = blocksRun(m, blocks);
      const v = versionsOf(blocks);
      for (const wrong of [v.slice(1), [...v, { id: blocks.at(-1)!.id + 1, hash: "0" }], [...v.slice(1), v[1]], undefined, [{ id: "x" }]]) {
        expect(await a.claim(m.matchId, run, summary(), wrong), JSON.stringify(wrong)?.slice(0, 80)).toMatchObject({ status: 400, code: "bad_blocks" });
      }
      expect(runs()).toEqual({ n: 0 });
      expect(await a.claim(m.matchId, run, summary(), v)).toMatchObject({ status: 200, paid: true });
    });

    it("a version the server doesn't have answers unknown_block with its ids; once uploaded, the claim pays", async () => {
      const { a, upload, runs, blocks } = await setup();
      const m = await a.issue(undefined, "recruit", STREAMED);
      const [lacking, rest] = [blocks.slice(0, 2), blocks.slice(2)];
      await upload(rest);
      const run = blocksRun(m, blocks);
      const out = await a.claim(m.matchId, run, summary(), versionsOf(blocks));
      expect(out).toMatchObject({ status: 400, code: "unknown_block", blocks: lacking.map((b) => b.id) });
      expect(runs()).toEqual({ n: 0 });
      // A stored block named under a version the server lacks: unknown too.
      const forged = forge(rest.find((x) => x.buildings.length)!);
      const named = versionsOf(blocks).map((x) => (x.id === forged.id ? { id: x.id, hash: forged.hash } : x));
      expect(await a.claim(m.matchId, run, summary(), named)).toMatchObject({ status: 400, code: "unknown_block", blocks: [...lacking.map((b) => b.id), forged.id] });
      expect(await upload(lacking)).toEqual({ status: 200 });
      expect(await a.claim(m.matchId, run, summary(), versionsOf(blocks))).toMatchObject({ status: 200, paid: true });
    });

    it("a version whose content doesn't make the record's map hash is refused", async () => {
      const { a, upload, blocks } = await setup();
      const m = await a.issue(undefined, "recruit", STREAMED);
      const forged = forge(blocks.find((x) => x.buildings.length)!);
      await upload([...blocks, forged]);
      const named = versionsOf(blocks).map((x) => (x.id === forged.id ? { id: x.id, hash: forged.hash } : x));
      expect(await a.claim(m.matchId, blocksRun(m, blocks), summary(), named)).toMatchObject({ status: 400, code: "run_refused", verdict: { error: "map_hash" } });
      expect(await a.rpc("listTickets")).toEqual([]);
    });
  });

  it("a replay past the time limit is refused without blocking other requests; a full queue answers busy", async () => {
    const db = openDb(":memory:");
    const verifier = new Verifier(1000, 1);
    closers.push(() => verifier.close());
    const { account, base } = await start({ db, verifier, matchSeed: () => 12n });
    const a = await account();
    const m = await a.issue();
    const busy = await a.issue();
    let done = false;
    // The golden record is this match's whole run: tens of seconds of replay.
    const slow = a.claim(m.matchId, JSON.parse(GOLDEN)).finally(() => (done = true));
    await new Promise((ok) => setTimeout(ok, 100));
    expect(await a.claim(busy.matchId, maraisRun(busy))).toMatchObject({ status: 503, code: "busy" });
    expect((await fetch(`${base}/api/health`)).ok).toBe(true);
    expect((await a.rpc("info")).profileId).toBeTruthy();
    expect(done).toBe(false);
    expect(await slow).toMatchObject({ status: 400, code: "run_refused", verdict: { error: "timeout" } });
    expect(db.prepare("SELECT verdict FROM runs WHERE match_id = ?").get(m.matchId)).toEqual({ verdict: JSON.stringify((await slow).verdict) });
    // The next replay gets a new worker; the busy match was never judged.
    expect(await a.claim(busy.matchId, maraisRun(busy))).toMatchObject({ status: 200, paid: true });
  });

  it("gives the verdicts of sim-headless verify on the golden record and a tampered copy, and pays the golden run as a cleared match", async () => {
    const db = openDb(":memory:");
    const { account } = await start({ db, matchSeed: () => 12n });
    const a = await account();
    const b = await account();
    const golden = JSON.parse(GOLDEN);
    const copy = structuredClone(golden);
    copy.actions[0].action.target.buildings = [337];
    // `sim-headless verify` with what the server issued: its summary or its
    // refusal as JSON (the WASM refusal adds the CLI's "rejected: " line as
    // `message`).
    const native = (record: unknown) => {
      const file = join(mkdtempSync(join(tmpdir(), "zt-verify-")), "run.json");
      writeFileSync(file, JSON.stringify(record));
      const args = ["run", "--release", "-q", "-p", "sim-headless", "--", "verify", file, "--level", MARAIS, "--expect-seed", "12", "--expect-deck", golden.setup.deck.join(","), "--expect-multiplier", "0.3", "--quiet"];
      const r = spawnSync("cargo", args, { cwd: REPO, encoding: "utf8" });
      const out = r.stdout.trimEnd();
      const json = JSON.parse(out.slice(0, out.lastIndexOf("\n")));
      const line = out.slice(out.lastIndexOf("\n") + 1);
      return line.startsWith("rejected: ") ? { ...json, message: line.slice("rejected: ".length) } : json;
    };
    const m1 = await a.issue();
    const paid = await a.claim(m1.matchId, golden, summary({ wavesWon: 0, city: "Paris" }));
    expect(paid).toMatchObject({ status: 200, paid: true, summary: { wavesWon: 8, defendedRadiusM: 400 } });
    expect(paid.payout).toEqual(computePayout(DEFAULT_TABLES.rewards.payout, paid.summary));
    const row = db.prepare("SELECT summary FROM runs WHERE match_id = ?").get(m1.matchId) as { summary: string };
    expect(JSON.parse(row.summary)).toEqual(native(golden));
    const m2 = await a.issue();
    const refused = await a.claim(m2.matchId, copy);
    expect(refused).toMatchObject({ status: 400, code: "run_refused" });
    expect(refused.verdict).toEqual(native(copy));
    // The cleared match's coverage is the account's own.
    const box = { south: 48.8, west: 2.3, north: 48.9, east: 2.4 };
    expect((await a.rpc("coverageInBox", box)).length).toBeGreaterThan(0);
    expect(await b.rpc("coverageInBox", box)).toEqual([]);
  }, 600_000);
});

describe("language", () => {
  it("is saved in the account's profile: the same recovery code reads it from another browser; a code that isn't a language is refused", async () => {
    const { account, post } = await start();
    const a = await account();
    expect((await a.rpc("info")).language).toBe(null);
    await a.rpc("setLanguage", "fr");
    // Another browser on the same account: only the token is shared.
    const other = await post("/api/rpc/info", [], a.token);
    expect((await other.json()).language).toBe("fr");
    await expect(a.rpc("setLanguage", "xx")).rejects.toMatchObject({ status: 400, code: "bad_language" });
    expect((await a.rpc("info")).language).toBe("fr");
  });

  it("never changes a claim: a run claimed in French is verified and paid as one in English", async () => {
    const db = openDb(":memory:");
    const { account } = await start({ db, now: () => T0, matchSeed: () => 12n });
    const claimed = async (language: string) => {
      const a = await account();
      await a.rpc("setLanguage", language);
      const m = await a.issue();
      const out = await a.claim(m.matchId, maraisRun(m, true));
      const { verdict } = db.prepare("SELECT verdict FROM runs WHERE match_id = ?").get(m.matchId) as { verdict: string };
      const { matchId, runRecordId, ...summary } = out.summary;
      return { status: out.status, paid: out.paid, payout: out.payout, summary, verdict };
    };
    const en = await claimed("en");
    expect(en).toMatchObject({ status: 200, paid: true, verdict: "ok" });
    expect(await claimed("fr")).toEqual(en);
  });
});

describe("shared map cache", () => {
  const AT = STREAMED.center;
  /// A small square ring at (lat, lon), its smallest vertex there.
  const square = (lat: number, lon: number) => [lat, lon, lat + 1e-4, lon, lat, lon + 1e-4];
  /// A block of the Marais's centre (or `id`) with one building of `floors` floors, in that block.
  const block = (floors: number, id = blockAt(AT.lat, AT.lon)) => {
    const g = blockLatLonBounds(id);
    return makeCachedBlock(id, [{ id: 7, kind: "residential", floors, ring: square(g.south + 1e-5, g.west + 1e-5) }], new Date(T0));
  };
  /// A block about 5 km north of the centre: outside any match there.
  const FAR = blockAt(AT.lat + 0.045, AT.lon);

  async function setup(opts: Partial<ApiOptions> = {}) {
    const db = openDb(":memory:");
    const { post, account } = await start({ db, ...opts });
    const a = await account();
    const json = async (r: Response) => ({ status: r.status, ...(await r.json()) });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const lookup = async (blocks: { id: number; hash?: string }[], token = a.token, schema = SCHEMA_VERSION): Promise<any> => json(await post("/api/blocks/lookup", { schema, blocks }, token));
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const upload = async (blocks: unknown[], token = a.token): Promise<any> => json(await post("/api/blocks", { blocks }, token));
    return { db, post, account, a, lookup, upload };
  }

  it("serves the latest upload to a client that lacks the block or holds another version, and lists the blocks it doesn't have", async () => {
    const { db, a, account, lookup, upload } = await setup();
    const id = blockAt(AT.lat, AT.lon);
    const [v1, v2] = [block(3), block(5)];
    expect(await lookup([{ id }])).toEqual({ status: 200, blocks: [], missing: [id] });
    await a.issue(undefined, "recruit", STREAMED);
    expect(await upload([v1])).toEqual({ status: 200, stored: [id] });
    // Another account, with nothing or another version: v1. With v1: nothing.
    const b = await account();
    expect(await lookup([{ id }, { id: FAR }], b.token)).toEqual({ status: 200, blocks: [v1], missing: [FAR] });
    expect((await lookup([{ id, hash: v2.hash }], b.token)).blocks).toEqual([v1]);
    expect(await lookup([{ id, hash: v1.hash }], b.token)).toEqual({ status: 200, blocks: [], missing: [] });
    // The latest upload wins; an older version uploaded again is current again; both stay stored.
    await upload([v2]);
    expect((await lookup([{ id, hash: v1.hash }])).blocks).toEqual([v2]);
    await upload([v1]);
    expect((await lookup([{ id, hash: v2.hash }])).blocks).toEqual([v1]);
    const versions = db.prepare("SELECT hash, account_id FROM map_blocks WHERE block_id = ? ORDER BY uploaded_at, hash").all(id) as { hash: string; account_id: string }[];
    expect(versions.map((v) => v.hash).sort()).toEqual([v1.hash, v2.hash].sort());
    expect(new Set(versions.map((v) => v.account_id)).size).toBe(1);
  });

  it("a lookup asks for a bounded number of blocks under the server's schema, with the account's token", async () => {
    const { post, lookup } = await setup({ limits: { lookupBlocks: 3 } });
    const id = blockAt(AT.lat, AT.lon);
    expect((await lookup([1, 2, 3].map((n) => ({ id: id + n })))).status).toBe(200);
    expect(await lookup([1, 2, 3, 4].map((n) => ({ id: id + n })))).toMatchObject({ status: 400, code: "too_many" });
    expect(await lookup([{ id }], undefined, SCHEMA_VERSION - 1)).toMatchObject({ status: 400, code: "bad_schema" });
    expect((await lookup([{ id: "x" } as never])).status).toBe(400);
    expect((await post("/api/blocks/lookup", { schema: SCHEMA_VERSION, blocks: [{ id }] })).status).toBe(401);
    expect((await post("/api/blocks", { blocks: [block(3)] })).status).toBe(401);
  });

  it("an upload must touch the play area of an unclaimed match issued to the uploader", async () => {
    const { db, a, account, lookup, upload } = await setup({ matchSeed: () => 12n });
    const v = block(3);
    const notInMatch = { status: 403, code: "not_in_match", blocks: [v.id] };
    // No match yet; a match issued to another account; then a match far away.
    expect(await upload([v])).toMatchObject(notInMatch);
    const b = await account();
    await b.issue(undefined, "recruit", STREAMED);
    expect(await upload([v])).toMatchObject(notInMatch);
    const far = await a.issue(undefined, "recruit", { center: { lat: AT.lat + 0.045, lon: AT.lon } });
    expect(await upload([v])).toMatchObject(notInMatch);
    // At the far match: its blocks, not the centre's. One block outside refuses the whole upload.
    expect(await upload([block(3, FAR)])).toMatchObject({ status: 200, stored: [FAR] });
    expect(await upload([block(4, FAR), v])).toMatchObject(notInMatch);
    expect((await lookup([{ id: FAR }])).blocks.map((x: CachedBlock) => x.buildings[0].floors)).toEqual([3]);
    // Once the far match is claimed, its play area is closed.
    expect((await a.claim(far.matchId, streamedRun(far), summary(), [])).status).toBe(400); // refused (played elsewhere): judged all the same
    expect(await upload([block(4, FAR)])).toMatchObject({ status: 403, code: "not_in_match", blocks: [FAR] });
    // A match at the centre: the centre's block, and a block at the edge of the wave-8 disc.
    await a.issue(undefined, "recruit", STREAMED);
    const edge = blockAt(AT.lat + 1300 / 110_540, AT.lon);
    expect(await upload([v, block(3, edge)])).toMatchObject({ status: 200, stored: [v.id, edge] });
    expect(db.prepare("SELECT COUNT(*) AS n FROM map_blocks").get()).toEqual({ n: 3 });
  });

  it("refuses a block of another schema, one that doesn't hash to its hash, or a malformed one", async () => {
    const { db, a, upload } = await setup();
    await a.issue(undefined, "recruit", STREAMED);
    const v = block(3);
    expect(await upload([{ ...v, schema: SCHEMA_VERSION + 1 }])).toMatchObject({ status: 400, code: "bad_schema" });
    expect(await upload([{ ...v, hash: block(4).hash }])).toMatchObject({ status: 400, code: "bad_block" });
    expect(await upload([{ ...v, buildings: "none" }])).toMatchObject({ status: 400, code: "bad_block" });
    expect(await upload([{ ...v, id: -1 }])).toMatchObject({ status: 400, code: "bad_block" });
    expect(await upload([])).toMatchObject({ status: 400 });
    // Unknown fields are not kept.
    expect(await upload([{ ...v, extra: "x".repeat(100) }])).toMatchObject({ status: 200 });
    expect((db.prepare("SELECT block FROM map_blocks").get() as { block: string }).block).not.toContain("extra");
  });

  it("refuses a block that hashes right but has not the shape of a block from Overpass, says which and why, and stores nothing of that upload", async () => {
    const { db, a, upload } = await setup({ limits: { blockBuildings: 2, wayVertices: 5, maxFloors: 100 } });
    await a.issue(undefined, "recruit", STREAMED);
    const id = blockAt(AT.lat, AT.lon);
    const g = blockLatLonBounds(id);
    const [lat, lon] = [g.south + 1e-5, g.west + 1e-5];
    const house = (o: Partial<RawBuilding> = {}): RawBuilding => ({ id: 7, kind: "residential", floors: 3, ring: square(lat, lon), ...o });
    /// A block whose hash is the content hash of what it holds, however malformed.
    const hashed = (buildings: unknown[], extras: Record<string, unknown> = {}) => makeCachedBlock(id, buildings as RawBuilding[], new Date(T0), SCHEMA_VERSION, extras as Partial<BlockExtras>);
    const refused = async (b: CachedBlock, why: string) => {
      const out = await upload([block(3, id + 1), b]);
      expect(out).toMatchObject({ status: 400, code: "bad_block", block: id });
      expect(out.error).toContain(why);
    };
    // Malformed: projectBlock would throw on it, or it would carry what the hash does not cover.
    await refused(hashed([house()], { water: [5] }), "water 0 is not a list");
    await refused(hashed([house()], { water: [[[lat, lon, lat + 1e-4]]] }), "water 0 ring 0 must hold");
    await refused(hashed([house()], { water: [[]] }), "a water area has no ring");
    await refused(hashed([house()], { bridges: [[lat, "x", lat, lon]] }), "bridge 0 has a point");
    await refused(hashed([house()], { barriers: [{ kind: "moat", line: square(lat, lon) }] }), "barrier 0 has an unknown kind");
    await refused(hashed([house()], { barriers: [{ kind: "wall" }] }), "barrier 0 is not a list");
    await refused(hashed([house()], { gates: [[lat]] }), "gate 0 must hold");
    await refused(hashed([house({ kind: "castle" as never })]), "building 0 has an unknown kind");
    await refused(hashed([house({ ring: [lat, lon, Infinity, lon, lat, lon] })]), "building 0's ring has a point");
    await refused(hashed([house(), house()]), "building 1 has no id of its own");
    // Out of range: floors, ring sizes, buildings per block (the limits).
    await refused(hashed([house({ floors: 0 })]), "floors outside 1 to 100");
    await refused(hashed([house({ floors: 101 })]), "floors outside 1 to 100");
    await refused(hashed([house({ ring: [lat, lon, lat + 1e-4, lon] })]), "building 0's ring must hold 3 to 5");
    await refused(hashed([house({ ring: [...square(lat, lon), lat + 2e-4, lon, lat + 2e-4, lon + 1e-4, lat + 3e-4, lon] })]), "building 0's ring must hold 3 to 5");
    await refused(hashed([1, 2, 3].map((n) => house({ id: n }))), "more than 2 buildings");
    // Not this block's: a building anchored in the next block, water past the margin, a line not touching it, a gate outside it.
    await refused(hashed([house({ ring: square(g.north + 1e-5, lon) })]), "building 0 belongs to another block");
    await refused(hashed([house()], { water: [[square(g.north + 0.001, lon)]] }), "water 0 ring 0 lies outside the block");
    await refused(hashed([house()], { barriers: [{ kind: "wall", line: [g.north + 0.001, lon, g.north + 0.002, lon] }] }), "barrier 0 does not touch the block");
    await refused(hashed([house()], { gates: [[g.north + 1e-5, lon]] }), "gate 0 lies outside the block");
    expect(db.prepare("SELECT COUNT(*) AS n FROM map_blocks").get()).toEqual({ n: 0 });
    // Within the limits, inside the block plus its margin (50 m), lines crossing it whole: stored, field by field.
    const ok = hashed([house({ floors: 100 }), house({ id: 8, ring: [lat, lon + 2e-4, lat + 1e-4, lon + 3e-4, lat + 2e-4, lon + 2e-4, lat + 1e-4, lon + 1e-4, lat + 5e-5, lon + 2e-4] })], {
      water: [[square(g.south - 3e-4, lon)]],
      bridges: [[g.south - 0.01, lon, g.north + 0.01, lon]],
      barriers: [{ kind: "tree_row", line: [lat, lon, lat, lon + 1e-4] }],
      gates: [[lat, lon]],
    });
    (ok.buildings[0] as unknown as Record<string, unknown>).note = "x".repeat(50);
    (ok.barriers[0] as unknown as Record<string, unknown>).note = "y".repeat(50);
    expect(await upload([ok])).toEqual({ status: 200, stored: [id] });
    const stored = (db.prepare("SELECT block FROM map_blocks").get() as { block: string }).block;
    expect(stored).not.toContain("x".repeat(50));
    expect(stored).not.toContain("y".repeat(50));
  });

  it("limits lookups and uploads per account per window", async () => {
    let now = T0;
    const { a, account, lookup, upload } = await setup({ now: () => now, limits: { lookupsPerAccount: 2, uploadsPerAccount: 1 } });
    await a.issue(undefined, "recruit", STREAMED);
    const id = blockAt(AT.lat, AT.lon);
    expect((await lookup([{ id }])).status).toBe(200);
    expect((await lookup([{ id }])).status).toBe(200);
    const over = await lookup([{ id }]);
    expect(over).toMatchObject({ status: 429, code: "rate_limited" });
    expect(over.retryAfter).toBeGreaterThan(0);
    expect((await upload([block(3)])).status).toBe(200);
    expect(await upload([block(4)])).toMatchObject({ status: 429, code: "rate_limited" });
    // Per account: another one may still; the next window, this one too.
    expect((await lookup([{ id }], (await account()).token)).status).toBe(200);
    now += 3_600_000;
    expect((await lookup([{ id }])).status).toBe(200);
    expect((await upload([block(4)])).status).toBe(200);
  });

  it("an upload may be larger than other requests, up to its own cap", async () => {
    const { base, account } = await start({ limits: { bodyBytes: 1000, blockBodyBytes: 5000 } });
    const a = await account();
    const auth = { Authorization: `Bearer ${a.token}`, "Content-Type": "application/json" };
    const send = (path: string, pad: number) => fetch(`${base}${path}`, { method: "POST", headers: auth, body: JSON.stringify({ blocks: [], pad: " ".repeat(pad) }) });
    expect((await send("/api/blocks", 3000)).status).toBe(400); // read, then refused for its empty list
    expect((await send("/api/blocks", 6000)).status).toBe(413);
    expect((await send("/api/blocks/lookup", 3000)).status).toBe(413);
  });
});

/// Register `displayName` for the guest of `token` with a new passkey of
/// `auth` (or, once registered, add one).
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const register = async (post: Post, token: string, auth: Authenticator, displayName?: string): Promise<any> => {
  const opts = await post("/api/auth/passkey/register/options", { displayName }, token);
  const o = await opts.json();
  if (!opts.ok) return { status: opts.status, ...o };
  const res = await post("/api/auth/passkey/register/verify", { challengeId: o.challengeId, response: auth.create(o.options) }, token);
  return { status: res.status, options: o.options, ...(await res.json()) };
};
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const signIn = async (post: Post, auth: Authenticator, which = 0): Promise<any> => {
  const { challengeId, options } = await (await post("/api/auth/passkey/login/options", null)).json();
  const res = await post("/api/auth/passkey/login/verify", { challengeId, response: auth.get(options, which) });
  return { status: res.status, ...(await res.json()) };
};

describe("passkeys", () => {
  it("a guest with a played match registers with a passkey and keeps its user, collection and matches; another browser signs in with it", async () => {
    const db = openDb(":memory:");
    const { base, post, me, account } = await start({ db, now: () => T0, matchSeed: () => 12n });
    const a = await account();
    const m = await a.issue();
    expect(await a.claim(m.matchId, maraisRun(m, true))).toMatchObject({ status: 200, paid: true });
    const before = { me: await me(a.token), cards: await a.rpc("listCards"), matches: await a.rpc("listMatches") };
    const userId = (db.prepare('SELECT id FROM "user"').get() as { id: string }).id;

    const auth = new Authenticator(base);
    const reg = await register(post, a.token, auth, "Night_Owl");
    expect(reg.status).toBe(200);
    expect(reg.options).toMatchObject({ rp: { id: "127.0.0.1" }, user: { id: Buffer.from(userId).toString("base64url"), name: "Night_Owl" }, authenticatorSelection: { residentKey: "required", userVerification: "preferred" } });
    expect(db.prepare('SELECT id, name, username, displayUsername, isAnonymous FROM "user"').all()).toEqual([{ id: userId, name: "Night_Owl", username: "night_owl", displayUsername: "Night_Owl", isAnonymous: 0 }]);
    const after = await me(a.token);
    expect(after).toMatchObject({ status: 200, registered: true, displayName: "Night_Owl", sessions: before.me.sessions });
    expect(after.methods.passkeys).toEqual([{ id: expect.any(String), name: null, createdAt: new Date(T0).toISOString(), synced: false }]);
    expect(JSON.stringify(after)).not.toContain("guest.invalid");
    expect(await a.rpc("listCards")).toEqual(before.cards);
    expect(await a.rpc("listMatches")).toEqual(before.matches);
    expect(db.prepare('SELECT credentialID, counter, transports FROM "passkey"').get()).toEqual({ credentialID: auth.credentials[0].id.toString("base64url"), counter: 0, transports: "internal" });

    // Another browser: a new session of the same user, the same collection.
    const login = await signIn(post, auth);
    expect(login.status).toBe(200);
    expect(login.token).not.toBe(a.token);
    expect(login.displayName).toBe("Night_Owl");
    const second = await post("/api/rpc/listCards", [], login.token);
    expect(await second.json()).toEqual(before.cards);
    expect((await me(login.token)).sessions).toHaveLength(2);
    expect(db.prepare('SELECT counter FROM "passkey"').get()).toEqual({ counter: 1 });
    // Challenges are kept in "verification", never in memory, and are gone once used.
    expect(db.prepare('SELECT count(*) AS n FROM "verification"').get()).toEqual({ n: 0 });
  });

  it("a taken (in any case) or malformed display name is refused with a plain message", async () => {
    const { base, post, account } = await start();
    const a = await account();
    expect((await register(post, a.token, new Authenticator(base), "Night_Owl")).status).toBe(200);
    const b = await account();
    for (const name of ["night_owl", "NIGHT_OWL"]) expect(await register(post, b.token, new Authenticator(base), name)).toMatchObject({ status: 400, code: "name_taken", error: "That name is taken: pick another." });
    for (const name of ["ab", "a".repeat(21), "has space", "émile", undefined]) expect(await register(post, b.token, new Authenticator(base), name)).toMatchObject({ status: 400, code: "bad_name", error: expect.stringContaining("3 to 20") });
    // Taken between the options and the answer: refused, and b stays a guest.
    const opts = await (await post("/api/auth/passkey/register/options", { displayName: "Late_Comer" }, b.token)).json();
    const c = await account();
    expect((await register(post, c.token, new Authenticator(base), "late_comer")).status).toBe(200);
    const res = await post("/api/auth/passkey/register/verify", { challengeId: opts.challengeId, response: new Authenticator(base).create(opts.options) }, b.token);
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe("name_taken");
    expect((await (await fetch(`${base}/api/me`, { headers: { Authorization: `Bearer ${b.token}` } })).json()).registered).toBe(false);
    expect((await register(post, b.token, new Authenticator(base), "Survivor-1234")).status).toBe(200);
  });

  it("a registered user renames itself under the same rules; a guest can't", async () => {
    const { base, post, me, account } = await start();
    const a = await account();
    expect((await post("/api/me", { displayName: "Nobody" }, a.token)).status).toBe(403);
    expect((await register(post, a.token, new Authenticator(base), "First")).status).toBe(200);
    const b = await account();
    expect((await register(post, b.token, new Authenticator(base), "Second")).status).toBe(200);
    expect((await post("/api/me", { displayName: "SECOND" }, a.token)).status).toBe(400);
    expect((await post("/api/me", { displayName: "x" }, a.token)).status).toBe(400);
    expect((await post("/api/me", { displayName: "Third" }, a.token)).status).toBe(200);
    expect((await me(a.token)).displayName).toBe("Third");
    expect((await post("/api/me", { displayName: "first" }, b.token)).status).toBe(200);
  });

  it("a reused or expired challenge, a signature from an unknown credential or a wrong one is refused", async () => {
    let now = T0;
    const { base, post, account } = await start({ now: () => now });
    const a = await account();
    const auth = new Authenticator(base);
    expect((await register(post, a.token, auth, "Night_Owl")).status).toBe(200);
    const refused = { status: 400, code: "passkey_refused" };

    // Reused: the first answer signs in, the second (same challenge) doesn't.
    const { challengeId, options } = await (await post("/api/auth/passkey/login/options", null)).json();
    const response = auth.get(options);
    expect((await post("/api/auth/passkey/login/verify", { challengeId, response })).status).toBe(200);
    const again = await post("/api/auth/passkey/login/verify", { challengeId, response: auth.get(options) });
    expect({ status: again.status, code: (await again.json()).code }).toEqual(refused);

    // Expired: five minutes.
    const old = await (await post("/api/auth/passkey/login/options", null)).json();
    now += 5 * 60_000;
    expect(await (await post("/api/auth/passkey/login/verify", { challengeId: old.challengeId, response: auth.get(old.options) })).json()).toMatchObject({ code: "passkey_refused" });

    // An unknown credential, a signature over another challenge, a registration's challenge.
    const stranger = new Authenticator(base);
    stranger.create({ rp: { id: "127.0.0.1" }, user: { id: "x" }, challenge: "x" });
    expect(await signIn(post, stranger)).toMatchObject(refused);
    const other = await (await post("/api/auth/passkey/login/options", null)).json();
    const forged = await post("/api/auth/passkey/login/verify", { challengeId: other.challengeId, response: auth.get({ ...other.options, challenge: "b3RoZXI" }) });
    expect(forged.status).toBe(400);
    const regOpts = await (await post("/api/auth/passkey/register/options", {}, a.token)).json();
    expect((await post("/api/auth/passkey/login/verify", { challengeId: regOpts.challengeId, response: auth.get({ ...regOpts.options, rpId: "127.0.0.1" }) })).status).toBe(400);
    // A registration answered for another user's challenge.
    const b = await account();
    const bOpts = await (await post("/api/auth/passkey/register/options", { displayName: "Other_One" }, b.token)).json();
    expect((await post("/api/auth/passkey/register/verify", { challengeId: bOpts.challengeId, response: new Authenticator(base).create(bOpts.options) }, a.token)).status).toBe(400);
    expect((await signIn(post, auth)).status).toBe(200);
  });

  it("lists, renames and removes passkeys, but never the last one", async () => {
    const { base, post, me, account } = await start();
    const a = await account();
    const auth = new Authenticator(base);
    expect((await register(post, a.token, auth, "Night_Owl")).status).toBe(200);
    const [only] = (await me(a.token)).methods.passkeys;
    expect(await (await post(`/api/me/passkeys/${only.id}/remove`, null, a.token)).json()).toMatchObject({ code: "last_method" });
    // "Add another passkey": no display name asked of a registered user.
    expect((await register(post, a.token, auth)).status).toBe(200);
    const two = (await me(a.token)).methods.passkeys;
    expect(two).toHaveLength(2);
    expect((await post(`/api/me/passkeys/${two[1].id}/rename`, { name: "Phone" }, a.token)).status).toBe(200);
    expect((await me(a.token)).methods.passkeys.map((p: { name: string }) => p.name)).toEqual([null, "Phone"]);
    const b = await account();
    expect((await post(`/api/me/passkeys/${two[1].id}/remove`, null, b.token)).status).toBe(404);
    expect((await post(`/api/me/passkeys/${two[0].id}/remove`, null, a.token)).status).toBe(200);
    expect((await me(a.token)).methods.passkeys.map((p: { name: string }) => p.name)).toEqual(["Phone"]);
    expect((await post(`/api/me/passkeys/${two[1].id}/remove`, null, a.token)).status).toBe(400);
    // The removed passkey signs in no more; the other does.
    expect((await signIn(post, auth, 0)).status).toBe(400);
    expect((await signIn(post, auth, 1)).status).toBe(200);
  });

  it("failed sign-ins past their limits, per user and per client IP, answer 429", async () => {
    const { base, post, account } = await start({ limits: { passkeyFailsPerUser: 2, passkeyFailsPerIp: 3 } });
    const a = await account();
    const auth = new Authenticator(base);
    expect((await register(post, a.token, auth, "Night_Owl")).status).toBe(200);
    const fromIp = (ip: string): Post => (path, body, token) => post(path, body, token, { "X-Forwarded-For": ip });
    const bad = async (p: Post) => {
      const { challengeId, options } = await (await p("/api/auth/passkey/login/options", null)).json();
      return (await p("/api/auth/passkey/login/verify", { challengeId, response: auth.get({ ...options, challenge: "b3RoZXI" }) })).status;
    };
    // Two failures for the user from two IPs: the user's own sign-ins stop, from anywhere.
    expect(await bad(fromIp("1.1.1.1"))).toBe(400);
    expect(await bad(fromIp("2.2.2.2"))).toBe(400);
    expect((await signIn(fromIp("3.3.3.3"), auth)).status).toBe(429);
    // Unknown credentials from one IP: that IP stops, others don't.
    const stranger = new Authenticator(base);
    stranger.create({ rp: { id: "127.0.0.1" }, user: { id: "x" }, challenge: "x" });
    for (let i = 0; i < 3; i++) expect((await signIn(fromIp("4.4.4.4"), stranger)).status).toBe(400);
    expect((await signIn(fromIp("4.4.4.4"), stranger)).status).toBe(429);
    expect((await signIn(fromIp("5.5.5.5"), stranger)).status).toBe(400);
  });

  describe("account deletion", () => {
    const MIN = 60_000;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const del = async (base: string, token: string, displayName?: string): Promise<any> => {
      const r = await fetch(`${base}/api/me`, { method: "DELETE", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: JSON.stringify({ displayName }) });
      return { status: r.status, ...(await r.json()) };
    };
    /// Every row of every table that mentions `text`.
    const rowsWith = (db: DatabaseSync, text: string) =>
      (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).flatMap(({ name }) =>
        (db.prepare(`SELECT * FROM "${name}"`).all() as object[]).filter((r) => JSON.stringify(r).includes(text)).map((r) => ({ table: name, row: r })),
      );

    it("removes the user's game rows, sessions and passkeys, keeps its uploaded blocks with no uploader, and frees its name", async () => {
      const db = openDb(":memory:");
      const { base, post, account } = await start({ db, now: () => T0, matchSeed: () => 12n });
      const a = await account();
      const auth = new Authenticator(base);
      expect((await register(post, a.token, auth, "Night_Owl")).status).toBe(200);
      const userId = (db.prepare('SELECT id FROM "user"').get() as { id: string }).id;
      const m = await a.issue();
      expect(await a.claim(m.matchId, maraisRun(m, true))).toMatchObject({ status: 200, paid: true });
      await a.issue(undefined, "recruit", STREAMED); // issued, never claimed
      storeBlocks(db, userId, [{ schema: SCHEMA_VERSION, id: 1, hash: "h", json: "{}" }], T0);
      await post("/api/auth/passkey/register/options", {}, a.token); // a challenge left pending
      const second = await signIn(post, auth);
      const b = await account(); // another user, untouched
      expect(new Set(rowsWith(db, userId).map((r) => r.table))).toEqual(
        new Set(["user", "session", "passkey", "verification", "profile_state", "matches", "issued_matches", "map_blocks"]),
      );

      expect(await del(base, second.token, "Night_Owl")).toEqual({ status: 200, ok: true });
      expect(rowsWith(db, userId)).toEqual([]);
      expect(db.prepare("SELECT count(*) AS n FROM runs").get()).toEqual({ n: 0 });
      for (const t of [a.token, second.token]) expect((await post("/api/rpc/info", [], t)).status).toBe(401);
      expect(db.prepare("SELECT block_id, account_id FROM map_blocks").all()).toEqual([{ block_id: 1, account_id: null }]);
      expect((await b.rpc("info")).profileId).toBeTruthy();
      // The name is free (the email was `<id>@guest.invalid`, gone with the id).
      const c = await account();
      expect((await register(post, c.token, new Authenticator(base), "night_owl")).status).toBe(200);
    });

    it("needs a session created in the last 5 minutes (403 reauth_required, nothing deleted); a new passkey sign-in opens one", async () => {
      const db = openDb(":memory:");
      let now = T0;
      const { base, post, me, account } = await start({ db, now: () => now });
      const a = await account();
      const auth = new Authenticator(base);
      expect((await register(post, a.token, auth, "Night_Owl")).status).toBe(200);
      now = T0 + 5 * MIN + 1;
      expect(await del(base, a.token, "Night_Owl")).toMatchObject({ status: 403, code: "reauth_required" });
      expect((await me(a.token)).registered).toBe(true);
      const fresh = await signIn(post, auth);
      now += 5 * MIN; // exactly 5 minutes old: still fresh
      expect((await del(base, fresh.token, "Night_Owl")).status).toBe(200);
      expect(db.prepare('SELECT count(*) AS n FROM "user"').get()).toEqual({ n: 0 });
    });

    it("a user with a password signs in again with it when its session is old; deleting leaves no row naming it and frees its email", async () => {
      const db = openDb(":memory:");
      let now = T0;
      const { base, post, account } = await start({ db, now: () => now });
      const a = await account();
      const set = await post("/api/auth/password/set", { displayName: "Night_Owl", email: "owl@example.com", password: "ten chars!" }, a.token);
      expect(set.status).toBe(200);
      const userId = (db.prepare('SELECT id FROM "user"').get() as { id: string }).id;
      expect(new Set(rowsWith(db, userId).map((r) => r.table))).toEqual(new Set(["user", "session", "account", "profile_state"]));
      now = T0 + 5 * MIN + 1;
      expect(await del(base, a.token, "Night_Owl")).toMatchObject({ status: 403, code: "reauth_required" });
      const fresh = (await (await post("/api/auth/password/login", { email: "owl@example.com", password: "ten chars!" })).json()) as { token: string };
      expect(await del(base, fresh.token, "Night_Owl")).toEqual({ status: 200, ok: true });
      expect(rowsWith(db, userId)).toEqual([]);
      expect(rowsWith(db, "owl@example.com")).toEqual([]);
      expect(db.prepare(`SELECT count(*) AS n FROM "account"`).get()).toEqual({ n: 0 });
      expect((await post("/api/auth/password/login", { email: "owl@example.com", password: "ten chars!" })).status).toBe(400);
      const b = await account();
      expect((await post("/api/auth/password/set", { displayName: "Night_Owl", email: "owl@example.com", password: "ten chars!" }, b.token)).status).toBe(200);
    });

    it("refuses a guest, and a display name that isn't the user's", async () => {
      const db = openDb(":memory:");
      const { base, post, me, account } = await start({ db });
      const g = await account();
      expect(await del(base, g.token)).toMatchObject({ status: 403, code: "registration_required" });
      expect((await post("/api/rpc/info", [], g.token)).status).toBe(200);
      const a = await account();
      expect((await register(post, a.token, new Authenticator(base), "Night_Owl")).status).toBe(200);
      for (const name of ["night_owl", "Someone", undefined]) expect(await del(base, a.token, name)).toMatchObject({ status: 400, code: "wrong_name" });
      expect((await me(a.token)).registered).toBe(true);
      expect(db.prepare('SELECT count(*) AS n FROM "user"').get()).toEqual({ n: 2 });
    });
  });
});

describe("email and password", () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const answer = async (res: Response): Promise<any> => ({ status: res.status, ...(await res.json()) });
  const login = async (post: Post, email: string, password: string, headers?: Record<string, string>) => answer(await post("/api/auth/password/login", { email, password }, undefined, headers));
  const setPassword = async (post: Post, token: string, body: object) => answer(await post("/api/auth/password/set", body, token));

  it("a guest with a played match registers with an email and a password and keeps its user, collection and matches; another browser signs in with them", async () => {
    const db = openDb(":memory:");
    const { post, me, account } = await start({ db, now: () => T0, matchSeed: () => 12n });
    const a = await account();
    const m = await a.issue();
    expect(await a.claim(m.matchId, maraisRun(m, true))).toMatchObject({ status: 200, paid: true });
    const before = { me: await me(a.token), cards: await a.rpc("listCards"), matches: await a.rpc("listMatches") };
    const userId = (db.prepare('SELECT id FROM "user"').get() as { id: string }).id;

    expect(await setPassword(post, a.token, { displayName: "Night_Owl", email: " Night.Owl@Example.com ", password: "ten chars!" })).toMatchObject({ status: 200 });
    expect(db.prepare('SELECT id, name, email, emailVerified, username, displayUsername, isAnonymous FROM "user"').all()).toEqual([
      { id: userId, name: "Night_Owl", email: "night.owl@example.com", emailVerified: 0, username: "night_owl", displayUsername: "Night_Owl", isAnonymous: 0 },
    ]);
    const row = db.prepare('SELECT accountId, providerId, userId, password FROM "account"').get() as { accountId: string; providerId: string; userId: string; password: string };
    expect(row).toMatchObject({ accountId: userId, providerId: "credential", userId });
    expect(row.password).toMatch(/^[0-9a-f]{32}:[0-9a-f]{128}$/);
    expect(await verifyPassword(row.password, "ten chars!")).toBe(true);
    const after = await me(a.token);
    expect(after).toMatchObject({ status: 200, registered: true, displayName: "Night_Owl", email: "night.owl@example.com", methods: { passkeys: [], password: true }, sessions: before.me.sessions });
    expect(await a.rpc("listCards")).toEqual(before.cards);
    expect(await a.rpc("listMatches")).toEqual(before.matches);

    // Another browser: a new session of the same user, the same collection; the email in any case.
    const signedIn = await login(post, "NIGHT.OWL@example.com", "ten chars!");
    expect(signedIn.status).toBe(200);
    expect(signedIn.token).not.toBe(a.token);
    expect(signedIn.displayName).toBe("Night_Owl"); // for the merge prompt
    expect(await (await post("/api/rpc/listCards", [], signedIn.token)).json()).toEqual(before.cards);
    expect((await me(signedIn.token)).sessions).toHaveLength(2);
  });

  it("a wrong password and an unknown email get the same answer", async () => {
    const { post, account } = await start();
    const a = await account();
    expect((await setPassword(post, a.token, { displayName: "Night_Owl", email: "owl@example.com", password: "ten chars!" })).status).toBe(200);
    const wrong = await login(post, "owl@example.com", "eleven chars");
    const unknown = await login(post, "nobody@example.com", "ten chars!");
    expect(wrong).toEqual({ status: 400, code: "password_refused", error: "Wrong email or password." });
    expect(unknown).toEqual(wrong);
    // A guest's placeholder email signs nothing in.
    expect((await login(post, "x@guest.invalid", "ten chars!")).status).toBe(400);
  });

  it("refuses a taken email, a short password, a malformed email and, for a guest, a missing or taken display name", async () => {
    const { post, me, account } = await start();
    const a = await account();
    expect((await setPassword(post, a.token, { displayName: "Night_Owl", email: "owl@example.com", password: "ten chars!" })).status).toBe(200);
    const b = await account();
    expect(await setPassword(post, b.token, { displayName: "Other_One", email: "OWL@example.com", password: "ten chars!" })).toMatchObject({ status: 400, code: "email_taken" });
    expect(await setPassword(post, b.token, { displayName: "Other_One", email: "b@example.com", password: "nine char" })).toMatchObject({ status: 400, code: "bad_password", error: expect.stringContaining("10") });
    for (const email of ["", "no-at-sign", "a b@example.com", undefined]) expect(await setPassword(post, b.token, { displayName: "Other_One", email, password: "ten chars!" })).toMatchObject({ status: 400, code: "bad_email" });
    expect(await setPassword(post, b.token, { email: "b@example.com", password: "ten chars!" })).toMatchObject({ status: 400, code: "bad_name" });
    expect(await setPassword(post, b.token, { displayName: "NIGHT_OWL", email: "b@example.com", password: "ten chars!" })).toMatchObject({ status: 400, code: "name_taken" });
    // Nothing was kept of the refused attempts: b is still a guest, and its email is free.
    expect(await me(b.token)).toMatchObject({ registered: false, email: null, methods: { password: false } });
    expect((await setPassword(post, b.token, { displayName: "Other_One", email: "b@example.com", password: "ten chars!" })).status).toBe(200);
  });

  it("a registered user sets a password without a display name, and changing it asks for the current one", async () => {
    const { base, post, me, account } = await start();
    const a = await account();
    const auth = new Authenticator(base);
    const opts = await (await post("/api/auth/passkey/register/options", { displayName: "Night_Owl" }, a.token)).json();
    expect((await post("/api/auth/passkey/register/verify", { challengeId: opts.challengeId, response: auth.create(opts.options) }, a.token)).status).toBe(200);
    expect((await setPassword(post, a.token, { email: "owl@example.com", password: "first password" })).status).toBe(200);
    expect((await me(a.token)).displayName).toBe("Night_Owl");
    expect(await setPassword(post, a.token, { email: "owl@example.com", password: "second password" })).toMatchObject({ status: 400, code: "password_refused" });
    expect(await setPassword(post, a.token, { email: "owl@example.com", password: "second password", currentPassword: "wrong password" })).toMatchObject({ status: 400, code: "password_refused" });
    expect((await setPassword(post, a.token, { email: "new@example.com", password: "second password", currentPassword: "first password" })).status).toBe(200);
    expect((await login(post, "owl@example.com", "second password")).status).toBe(400);
    expect((await login(post, "new@example.com", "first password")).status).toBe(400);
    expect((await login(post, "new@example.com", "second password")).status).toBe(200);
  });

  it("removes the password, but never the last way to sign in", async () => {
    const { base, post, me, account } = await start();
    const a = await account();
    expect((await setPassword(post, a.token, { displayName: "Night_Owl", email: "owl@example.com", password: "ten chars!" })).status).toBe(200);
    expect(await answer(await post("/api/me/password/remove", null, a.token))).toMatchObject({ status: 400, code: "last_method" });
    expect((await login(post, "owl@example.com", "ten chars!")).status).toBe(200);
    // With a passkey too, the password goes, and signs in no more.
    const opts = await (await post("/api/auth/passkey/register/options", {}, a.token)).json();
    expect((await post("/api/auth/passkey/register/verify", { challengeId: opts.challengeId, response: new Authenticator(base).create(opts.options) }, a.token)).status).toBe(200);
    expect((await post("/api/me/password/remove", null, a.token)).status).toBe(200);
    expect(await me(a.token)).toMatchObject({ email: null, methods: { password: false } });
    expect((await login(post, "owl@example.com", "ten chars!")).status).toBe(400);
    expect((await post("/api/me/password/remove", null, a.token)).status).toBe(404);
    // And the passkey is now the last way in.
    const [pk] = (await me(a.token)).methods.passkeys;
    expect((await post(`/api/me/passkeys/${pk.id}/remove`, null, a.token)).status).toBe(400);
  });

  it("failed sign-ins past their limits, per email and per client IP, answer 429", async () => {
    const { post, account } = await start({ limits: { passwordFailsPerEmail: 2, passwordFailsPerIp: 3 } });
    const a = await account();
    expect((await setPassword(post, a.token, { displayName: "Night_Owl", email: "owl@example.com", password: "ten chars!" })).status).toBe(200);
    const ip = (n: number) => ({ "X-Forwarded-For": `${n}.${n}.${n}.${n}` });
    // Two failures for the email from two IPs: its sign-ins stop, from anywhere, in any case.
    expect((await login(post, "owl@example.com", "wrong password", ip(1))).status).toBe(400);
    expect((await login(post, "owl@example.com", "wrong password", ip(2))).status).toBe(400);
    expect((await login(post, "OWL@example.com", "ten chars!", ip(3))).status).toBe(429);
    // Unknown emails count the same: one IP stops, others don't.
    for (let i = 0; i < 3; i++) expect((await login(post, `x${i}@example.com`, "ten chars!", ip(4))).status).toBe(400);
    expect((await login(post, "y@example.com", "ten chars!", ip(4))).status).toBe(429);
    expect((await login(post, "y@example.com", "ten chars!", ip(5))).status).toBe(400);
  });
});

describe("authenticator codes", () => {
  const AUTH_SECRET = "zt-test-auth-secret";
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const answer = async (res: Response): Promise<any> => ({ status: res.status, ...(await res.json()) });

  /// A server with authenticator codes on, on a clock the test moves, and a
  /// user registered with a password whose authenticator is set up and on:
  /// its token, its secret and its backup codes.
  async function withAuthenticator(opts: Partial<ApiOptions> = {}) {
    const clock = { t: T0 };
    const db = opts.db ?? openDb(":memory:");
    const s = await start({ db, now: () => clock.t, authSecret: AUTH_SECRET, ...opts });
    const a = await s.account();
    expect((await s.post("/api/auth/password/set", { displayName: "Night_Owl", email: "owl@example.com", password: "ten chars!" }, a.token)).status).toBe(200);
    const setup = await answer(await s.post("/api/auth/totp/setup", null, a.token));
    expect(setup.status).toBe(200);
    const enabled = await answer(await s.post("/api/auth/totp/enable", { code: totp(setup.secret, clock.t) }, a.token));
    expect(enabled.status).toBe(200);
    const login = async (body: object) => answer(await s.post("/api/auth/password/login", { email: "owl@example.com", password: "ten chars!", ...body }));
    const code = () => totp(setup.secret, clock.t);
    return { ...s, db, clock, token: a.token, secret: setup.secret as string, backupCodes: enabled.backupCodes as string[], login, code };
  }

  it("sets up with a secret and its otpauth URI, turns on with a first code and answers 10 backup codes; the database holds neither in plain", async () => {
    const db = openDb(":memory:");
    const { post, me, account } = await start({ db, now: () => T0, authSecret: AUTH_SECRET });
    const a = await account();
    // A guest has no password to protect.
    expect(await answer(await post("/api/auth/totp/setup", null, a.token))).toMatchObject({ status: 400, code: "no_password" });
    expect((await post("/api/auth/password/set", { displayName: "Night_Owl", email: "owl@example.com", password: "ten chars!" }, a.token)).status).toBe(200);
    expect(await me(a.token)).toMatchObject({ twoFactorOffered: true, methods: { twoFactor: false } });

    const setup = await answer(await post("/api/auth/totp/setup", null, a.token));
    expect(setup.secret).toMatch(/^[A-Z2-7]{32}$/);
    expect(setup.uri).toBe(`otpauth://totp/Zombie%20TD:Night_Owl?secret=${setup.secret}&issuer=Zombie%20TD`);
    const row = () => db.prepare(`SELECT * FROM "twoFactor"`).get() as Record<string, unknown>;
    const enabled = () => (db.prepare(`SELECT twoFactorEnabled FROM "user"`).get() as { twoFactorEnabled: number }).twoFactorEnabled;
    expect(row()).toMatchObject({ verified: 0, failedVerificationCount: 0, lockedUntil: null });
    expect(enabled()).toBe(0);
    // Set up but not on: a sign-in asks for no code.
    expect((await answer(await post("/api/auth/password/login", { email: "owl@example.com", password: "ten chars!" }))).token).toBeTruthy();

    // A wrong first code turns nothing on.
    const wrong = totp(setup.secret, T0) === "000000" ? "111111" : "000000";
    expect(await answer(await post("/api/auth/totp/enable", { code: wrong }, a.token))).toMatchObject({ status: 400, code: "code_refused" });
    expect(enabled()).toBe(0);
    const on = await answer(await post("/api/auth/totp/enable", { code: totp(setup.secret, T0) }, a.token));
    expect(on.status).toBe(200);
    expect(on.backupCodes).toHaveLength(10);
    expect(new Set(on.backupCodes).size).toBe(10);
    for (const c of on.backupCodes) expect(c).toMatch(/^[0-9a-f]{5}-[0-9a-f]{5}$/);
    expect(row()).toMatchObject({ verified: 1 });
    expect(enabled()).toBe(1);
    expect(await me(a.token)).toMatchObject({ methods: { twoFactor: true } });
    // Once on, setting up again (a new secret without a code) is refused.
    expect(await answer(await post("/api/auth/totp/setup", null, a.token))).toMatchObject({ status: 400, code: "two_factor_on" });

    // No plain secret or backup code anywhere in the database.
    const dump = JSON.stringify(["user", "account", "twoFactor", "verification", "session"].map((t) => db.prepare(`SELECT * FROM "${t}"`).all()));
    for (const plain of [setup.secret, ...on.backupCodes, ...on.backupCodes.map((c: string) => c.replace("-", ""))]) expect(dump).not.toContain(plain);
  });

  it("a right password without a code answers twoFactorRequired and creates no session; with a right code, a session; a passkey sign-in asks for no code", async () => {
    const { base, post, db, login, code, token } = await withAuthenticator();
    const sessions = () => (db.prepare(`SELECT count(*) AS n FROM "session"`).get() as { n: number }).n;
    const before = sessions();
    expect(await login({})).toEqual({ status: 200, twoFactorRequired: true });
    expect(await login({ otp: "" })).toEqual({ status: 200, twoFactorRequired: true });
    expect(sessions()).toBe(before);
    // A wrong password with a right code is still a wrong password.
    expect(await login({ password: "wrong password", otp: code() })).toMatchObject({ status: 400, code: "password_refused" });
    const ok = await login({ otp: code() });
    expect(ok).toMatchObject({ status: 200, displayName: "Night_Owl" });
    expect(ok.token).toBeTruthy();
    expect(sessions()).toBe(before + 1);
    // A passkey never asks.
    const auth = new Authenticator(base);
    expect((await register(post, token, auth)).status).toBe(200);
    expect((await signIn(post, auth)).token).toBeTruthy();
  });

  it("a wrong code is refused and counts; five in a row lock the code check for 15 minutes, across a restart", async () => {
    const db = openDb(":memory:");
    const { login, code, clock } = await withAuthenticator({ db });
    const wrong = () => (code() === "000000" ? "111111" : "000000");
    const count = () => db.prepare(`SELECT failedVerificationCount AS n, lockedUntil FROM "twoFactor"`).get() as { n: number; lockedUntil: string | null };
    expect(await login({ otp: wrong() })).toMatchObject({ status: 400, code: "code_refused" });
    expect(count()).toEqual({ n: 1, lockedUntil: null });
    // A right code resets the run.
    expect((await login({ otp: code() })).status).toBe(200);
    expect(count().n).toBe(0);
    for (let i = 0; i < 5; i++) expect((await login({ otp: wrong() })).code).toBe("code_refused");
    expect(count().lockedUntil).toBe(new Date(T0 + 15 * 60_000).toISOString());
    expect(await login({ otp: code() })).toMatchObject({ status: 429, code: "two_factor_locked" });
    // A restart (another server on the same database) keeps the lock.
    const again = await start({ db, now: () => clock.t, authSecret: AUTH_SECRET });
    const relogin = async (otp: string) => answer(await again.post("/api/auth/password/login", { email: "owl@example.com", password: "ten chars!", otp }));
    clock.t = T0 + 15 * 60_000 - 1;
    expect((await relogin(code())).status).toBe(429);
    clock.t = T0 + 15 * 60_000;
    expect((await relogin(code())).status).toBe(200);
  });

  it("each backup code signs in once, and is then gone from the list", async () => {
    const { db, login, backupCodes } = await withAuthenticator();
    const stored = () => JSON.parse(open(AUTH_SECRET, (db.prepare(`SELECT backupCodes FROM "twoFactor"`).get() as { backupCodes: string }).backupCodes)) as string[];
    expect(stored()).toHaveLength(10);
    expect((await login({ otp: backupCodes[3] })).status).toBe(200);
    expect(stored()).toHaveLength(9);
    expect(stored()).not.toContain(backupCodes[3]);
    expect(await login({ otp: backupCodes[3] })).toMatchObject({ status: 400, code: "code_refused" });
    // As typed: upper case, without the dash.
    expect((await login({ otp: backupCodes[4].toUpperCase().replace("-", "") })).status).toBe(200);
    expect(stored()).toHaveLength(8);
  });

  it("regenerating backup codes and turning it off need a current code", async () => {
    const { post, me, db, login, code, token, backupCodes } = await withAuthenticator();
    const wrong = () => (code() === "000000" ? "111111" : "000000");
    expect(await answer(await post("/api/auth/totp/backup-codes", { code: wrong() }, token))).toMatchObject({ status: 400, code: "code_refused" });
    expect(await answer(await post("/api/auth/totp/backup-codes", {}, token))).toMatchObject({ status: 400, code: "code_refused" });
    const fresh = await answer(await post("/api/auth/totp/backup-codes", { code: code() }, token));
    expect(fresh.backupCodes).toHaveLength(10);
    // The old codes work no more; the new ones do.
    expect((await login({ otp: backupCodes[0] })).status).toBe(400);
    expect((await login({ otp: fresh.backupCodes[0] })).status).toBe(200);

    expect(await answer(await post("/api/auth/totp/disable", { code: wrong() }, token))).toMatchObject({ status: 400, code: "code_refused" });
    expect((await me(token)).methods.twoFactor).toBe(true);
    expect((await post("/api/auth/totp/disable", { code: code() }, token)).status).toBe(200);
    expect(db.prepare(`SELECT count(*) AS n FROM "twoFactor"`).get()).toEqual({ n: 0 });
    expect(await me(token)).toMatchObject({ methods: { twoFactor: false } });
    expect((await login({})).token).toBeTruthy();
    // Off: nothing to turn off or regenerate.
    expect(await answer(await post("/api/auth/totp/disable", { code: code() }, token))).toMatchObject({ status: 400, code: "two_factor_off" });
  });

  it("is off without AUTH_SECRET: no setup route, and GET /api/me says so", async () => {
    const { post, me, account } = await start();
    const a = await account();
    expect((await post("/api/auth/password/set", { displayName: "Night_Owl", email: "owl@example.com", password: "ten chars!" }, a.token)).status).toBe(200);
    expect((await post("/api/auth/totp/setup", null, a.token)).status).toBe(404);
    expect(await me(a.token)).toMatchObject({ twoFactorOffered: false, methods: { twoFactor: false } });
  });
});

describe("password hash (Better Auth's format)", () => {
  it("writes scrypt N=16384 r=16 p=1 over the NFKC password, with the hex salt as the salt, as salt:hexkey", async () => {
    // The vector from Python's hashlib.scrypt, an independent implementation:
    // scrypt("first-password-1", salt="000102030405060708090a0b0c0d0e0f", N=16384, r=16, p=1, dkLen=64).
    const salt = "000102030405060708090a0b0c0d0e0f";
    const vector = `${salt}:b5270c1c78de4c2361ef0a11101ff9eec53f1ea423e2f4f9c1074565532810ecad01f7f3f0a80749d152b30692afc3dcac173c9c9122312f2af884dd6b40808e`;
    expect(await hashPassword("ﬁrst-password-1", salt)).toBe(vector);
    expect(await verifyPassword(vector, "first-password-1")).toBe(true);
    expect(await verifyPassword(vector, "first-password-2")).toBe(false);
    const random = await hashPassword("first-password-1");
    expect(random).toMatch(/^[0-9a-f]{32}:[0-9a-f]{128}$/);
    expect(await verifyPassword(random, "ﬁrst-password-1")).toBe(true);
  });
});

describe("merging a guest", () => {
  /// A registered user (its passkey of `auth`) and its token.
  const registered = async (post: Post, account: Awaited<ReturnType<typeof start>>["account"], auth: Authenticator, name: string) => {
    const a = await account();
    expect((await register(post, a.token, auth, name)).status).toBe(200);
    return a;
  };
  const merge = async (post: Post, token: string, guestToken: unknown) => {
    const r = await post("/api/me/merge", { guestToken }, token);
    return { status: r.status, ...(await r.json()) };
  };

  it("moves a guest's progress into the account and deletes the guest: its token answers 401, and a match issued to it is paid once under the account", async () => {
    const db = openDb(":memory:");
    const { base, post, me, account } = await start({ db, now: () => T0, matchSeed: () => 12n });
    const target = await registered(post, account, new Authenticator(base), "Night_Owl");
    const guest = await account();
    const played = await guest.issue();
    expect(await guest.claim(played.matchId, maraisRun(played, true))).toMatchObject({ status: 200, paid: true });
    const crate = await guest.rpc("openCrate");
    const unclaimed = await guest.issue();
    const guestId = (db.prepare(`SELECT userId FROM "session" WHERE token = ?`).get(createHash("sha256").update(guest.token).digest("hex")) as { userId: string }).userId;
    const targetCards = await target.rpc("listCards");

    expect(await merge(post, target.token, guest.token)).toMatchObject({ status: 200, ok: true });
    expect((await me(guest.token)).status).toBe(401);
    expect(await me(target.token)).toMatchObject({ status: 200, registered: true, displayName: "Night_Owl" });
    const cards = await target.rpc("listCards");
    expect(cards.slice(0, targetCards.length)).toEqual(targetCards);
    const moved = cards.slice(targetCards.length);
    expect(moved.map((c: { cardId: string }) => c.cardId)).toEqual(crate.cards.map((c: { cardId: string }) => c.cardId));
    expect(moved.every((c: { tradeable: boolean }) => !c.tradeable)).toBe(true);
    expect((await target.rpc("listMatches")).map((m: { summary: { matchId: string } }) => m.summary.matchId)).toEqual([played.matchId]);
    // Nothing of the guest is left; what was issued to it is the account's.
    for (const table of ["profile_state", "matches", "coverage"]) expect(db.prepare(`SELECT count(*) AS n FROM ${table} WHERE account_id = ?`).get(guestId)).toEqual({ n: 0 });
    expect(db.prepare(`SELECT count(*) AS n FROM "user" WHERE id = ?`).get(guestId)).toEqual({ n: 0 });
    expect(db.prepare(`SELECT count(*) AS n FROM "session" WHERE userId = ?`).get(guestId)).toEqual({ n: 0 });
    expect(db.prepare(`SELECT id FROM "user"`).all()).toEqual(db.prepare("SELECT DISTINCT account_id AS id FROM issued_matches").all());

    // The guest's unclaimed match pays once, to the account; its claimed one pays nothing again.
    const tickets = (await target.rpc("listTickets")).length;
    expect(await target.claim(unclaimed.matchId, maraisRun(unclaimed, true))).toMatchObject({ status: 200, paid: true });
    expect(await target.claim(unclaimed.matchId, maraisRun(unclaimed, true))).toMatchObject({ status: 200, paid: false });
    expect(await target.claim(played.matchId, maraisRun(played, true))).toMatchObject({ status: 200, paid: false });
    expect((await target.rpc("listTickets")).length).toBe(tickets + 1);
  });

  it("refuses a registered user's token, an unknown one or the account's own, and changes nothing", async () => {
    const db = openDb(":memory:");
    // Every refusal counts against the merge limit: raised for this test.
    const { base, post, account } = await start({ db, now: () => T0, limits: { mergesPerUser: 10 } });
    const auth = new Authenticator(base);
    const target = await registered(post, account, auth, "Night_Owl");
    const other = await registered(post, account, auth, "Early_Bird");
    await target.rpc("saveDeck", { name: "Mine", instanceIds: (await target.rpc("listDecks"))[0].instanceIds });
    const guest = await account();
    const dump = () => ["user", "session", "profile_state", "matches", "coverage", "issued_matches"].map((t) => db.prepare(`SELECT * FROM "${t}" ORDER BY rowid`).all());
    const before = dump();
    for (const token of [other.token, target.token, "not-a-token", guest.token.slice(1), undefined, 42]) {
      expect(await merge(post, target.token, token)).toMatchObject({ status: 400, code: "bad_guest" });
    }
    expect(dump()).toEqual(before);
    // A guest can't be merged under a token that isn't a session either.
    expect((await post("/api/me/merge", { guestToken: guest.token }, "not-a-token")).status).toBe(401);
    expect(dump()).toEqual(before);
  });

  it("merges past 5 per user per window answer 429", async () => {
    const { post, account } = await start({ now: () => T0 });
    const target = await account();
    for (let i = 0; i < 5; i++) expect(await merge(post, target.token, (await account()).token)).toMatchObject({ status: 200 });
    const sixth = await account();
    expect(await merge(post, target.token, sixth.token)).toMatchObject({ status: 429, code: "rate_limited" });
    expect((await sixth.rpc("info")).profileId).toBeTruthy();
  });
});

describe("sign in with Google", () => {
  const CLIENT = { clientId: "zt-client", clientSecret: "zt-secret" };

  /// A fake Google token endpoint: each code it issued answers once, with an
  /// ID token of its claims, to the right client, redirect URI and PKCE
  /// verifier; anything else answers 400 invalid_grant.
  async function fakeGoogle() {
    const codes = new Map<string, { claims: object; challenge: string; redirect: string }>();
    const server = http.createServer(async (req, res) => {
      let body = "";
      for await (const c of req) body += c;
      const p = new URLSearchParams(body);
      const c = codes.get(p.get("code") ?? "");
      codes.delete(p.get("code") ?? "");
      const verifier = createHash("sha256").update(p.get("code_verifier") ?? "").digest("base64url");
      const ok = c && p.get("client_id") === CLIENT.clientId && p.get("client_secret") === CLIENT.clientSecret && p.get("grant_type") === "authorization_code" && p.get("redirect_uri") === c.redirect && verifier === c.challenge;
      res.writeHead(ok ? 200 : 400, { "Content-Type": "application/json" });
      const enc = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
      res.end(JSON.stringify(ok ? { access_token: "ya29.access", token_type: "Bearer", id_token: `${enc({ alg: "RS256" })}.${enc({ iss: "https://accounts.google.com", aud: CLIENT.clientId, ...c.claims })}.c2ln` } : { error: "invalid_grant" }));
    });
    await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
    closers.push(() => server.close());
    return {
      tokenUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/token`,
      /// Google's answer to the sign-in page `url`: a code for these claims.
      issue: (url: URL, claims: object) => {
        const code = `4/${randomUUID()}`;
        codes.set(code, { claims, challenge: url.searchParams.get("code_challenge")!, redirect: url.searchParams.get("redirect_uri")! });
        return code;
      },
    };
  }

  async function startGoogle(opts: Partial<ApiOptions> = {}) {
    const fake = await fakeGoogle();
    const s = await start({ google: { ...CLIENT, tokenUrl: fake.tokenUrl }, ...opts });
    /// Google's sign-in page for the session of `token`.
    const begin = async (token: string) => {
      const r = await s.post("/api/auth/google/start", null, token);
      expect(r.status).toBe(200);
      return new URL(((await r.json()) as { url: string }).url);
    };
    /// Google sends the browser back with `query`: what the page leaves the game.
    const page = async (query: Record<string, string>): Promise<{ html: string; handed: unknown }> => {
      const r = await fetch(`${s.base}/api/auth/google/callback?${new URLSearchParams(query)}`);
      expect(r.status).toBe(200);
      const html = await r.text();
      const m = /localStorage\.setItem\("ztd\.google", ("(?:[^"\\]|\\.)*")\); location\.replace\("\/"\);<\/script>$/.exec(html);
      return { html, handed: m ? JSON.parse(JSON.parse(m[1])) : null };
    };
    /// Google sends the browser back with `query`, and the game there, on the
    /// session of `token`, finishes with what the page left it.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const back = async (query: Record<string, string>, token: string): Promise<{ status: number; html: string; result: any }> => {
      const { html, handed } = await page(query);
      const r = await s.post("/api/auth/google/finish", handed, token);
      return { status: r.status, html, result: await r.json() };
    };
    /// The whole round trip for the session of `token`, as Google account `claims`.
    const google = async (token: string, claims: object) => {
      const url = await begin(token);
      return back({ state: url.searchParams.get("state")!, code: fake.issue(url, claims), scope: "openid email profile" }, token);
    };
    return { ...s, fake, begin, page, back, google };
  }

  const JANE = { sub: "1001", email: "jane@example.com", email_verified: true, name: "Jane Doe" };
  const users = (db: DatabaseSync) => db.prepare('SELECT id, name, username, displayUsername, email, emailVerified, isAnonymous FROM "user" ORDER BY createdAt, id').all();
  const accounts = (db: DatabaseSync) => db.prepare('SELECT providerId, accountId, userId FROM "account" ORDER BY createdAt, id').all();

  it("a guest with a played match registers through Google and keeps its user and progress; its verified email goes on the user", async () => {
    const db = openDb(":memory:");
    const { me, account, fake, begin, back } = await startGoogle({ db, matchSeed: () => 12n });
    const a = await account();
    expect(await me(a.token)).toMatchObject({ registered: false, googleSignIn: true, methods: { google: false } });
    const m = await a.issue();
    expect(await a.claim(m.matchId, maraisRun(m, true))).toMatchObject({ status: 200, paid: true });
    const cards = await a.rpc("listCards");

    const url = await begin(a.token);
    expect(url.origin + url.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    expect(Object.fromEntries(url.searchParams)).toMatchObject({ client_id: "zt-client", response_type: "code", scope: "openid email profile", code_challenge_method: "S256", redirect_uri: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/api\/auth\/google\/callback$/) });
    expect(url.searchParams.get("state")).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(db.prepare('SELECT identifier FROM "verification"').all()).toEqual([{ identifier: `google-state:${url.searchParams.get("state")}` }]);

    const r = await back({ state: url.searchParams.get("state")!, code: fake.issue(url, JANE) }, a.token);
    expect(r).toMatchObject({ status: 200, result: { linked: true } });
    const [user] = users(db) as { id: string }[];
    expect(users(db)).toEqual([{ id: user.id, name: "Jane_Doe", username: "jane_doe", displayUsername: "Jane_Doe", email: "jane@example.com", emailVerified: 1, isAnonymous: 0 }]);
    expect(accounts(db)).toEqual([{ providerId: "google", accountId: "1001", userId: user.id }]);
    expect(await me(a.token)).toMatchObject({ registered: true, displayName: "Jane_Doe", methods: { google: true, passkeys: [] } });
    expect(await a.rpc("listCards")).toEqual(cards);
    expect(db.prepare('SELECT count(*) AS n FROM "verification"').get()).toEqual({ n: 0 });
  });

  it("the same Google account signs in from another browser, to its user; the guest there is untouched", async () => {
    const db = openDb(":memory:");
    const { me, account, google } = await startGoogle({ db });
    const a = await account();
    await google(a.token, JANE);
    const b = await account();
    const r = await google(b.token, { ...JANE, name: "Someone Else" });
    // With the display name, for the merge prompt.
    expect(r).toMatchObject({ status: 200, result: { token: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/), displayName: "Jane_Doe" } });
    expect(r.result.token).not.toBe(a.token);
    expect(await me(r.result.token)).toMatchObject({ registered: true, displayName: "Jane_Doe" });
    expect((await me(r.result.token)).sessions).toHaveLength(2);
    expect(await me(b.token)).toMatchObject({ registered: false, methods: { google: false } });
    expect(accounts(db)).toHaveLength(1);
    // Signing in where it is already linked: nothing new.
    expect(await google(a.token, JANE)).toMatchObject({ status: 200, result: { linked: true } });
    expect((await me(a.token)).sessions).toHaveLength(2);
  });

  it("a registered user links Google and keeps its name; it unlinks it, but never its last way to sign in", async () => {
    const db = openDb(":memory:");
    const { base, post, me, account, google } = await startGoogle({ db });
    const a = await account();
    const opts = await (await post("/api/auth/passkey/register/options", { displayName: "Night_Owl" }, a.token)).json();
    expect((await post("/api/auth/passkey/register/verify", { challengeId: opts.challengeId, response: new Authenticator(base).create(opts.options) }, a.token)).status).toBe(200);
    expect(await google(a.token, JANE)).toMatchObject({ status: 200, result: { linked: true } });
    expect(await me(a.token)).toMatchObject({ registered: true, displayName: "Night_Owl", methods: { google: true } });
    // Google is now a way in: the only passkey may go, and then Google may not.
    const [pk] = (await me(a.token)).methods.passkeys;
    expect((await post(`/api/me/passkeys/${pk.id}/remove`, null, a.token)).status).toBe(200);
    expect(await (await post("/api/me/google/unlink", null, a.token)).json()).toMatchObject({ code: "last_method" });
    // A user registered through Google alone can't unlink it; with a passkey added, it can.
    const b = await account();
    await google(b.token, { ...JANE, sub: "2002", email: "b@example.com" });
    const unlink = await post("/api/me/google/unlink", null, b.token);
    expect({ status: unlink.status, code: (await unlink.json()).code }).toEqual({ status: 400, code: "last_method" });
    const bOpts = await (await post("/api/auth/passkey/register/options", {}, b.token)).json();
    expect((await post("/api/auth/passkey/register/verify", { challengeId: bOpts.challengeId, response: new Authenticator(base).create(bOpts.options) }, b.token)).status).toBe(200);
    expect((await post("/api/me/google/unlink", null, b.token)).status).toBe(200);
    expect(await me(b.token)).toMatchObject({ registered: true, methods: { google: false } });
    expect((await post("/api/me/google/unlink", null, b.token)).status).toBe(404);
  });

  it("a user with a password links Google with another email and still signs in with its password email", async () => {
    const db = openDb(":memory:");
    const { post, me, account, google } = await startGoogle({ db });
    const a = await account();
    expect((await post("/api/auth/password/set", { displayName: "Night_Owl", email: "owl@example.com", password: "ten chars!" }, a.token)).status).toBe(200);
    expect(await google(a.token, JANE)).toMatchObject({ status: 200, result: { linked: true } });
    expect(users(db)).toEqual([expect.objectContaining({ displayUsername: "Night_Owl", email: "owl@example.com", emailVerified: 0 })]);
    expect(await me(a.token)).toMatchObject({ email: "owl@example.com", methods: { password: true, google: true } });
    const login = (email: string) => post("/api/auth/password/login", { email, password: "ten chars!" });
    expect((await login("owl@example.com")).status).toBe(200);
    expect((await login("jane@example.com")).status).toBe(400);
    // Its password removed, its email stays: Google's still doesn't replace it.
    expect((await post("/api/me/password/remove", null, a.token)).status).toBe(200);
    expect(await google(a.token, JANE)).toMatchObject({ status: 200, result: { linked: true } });
    expect(users(db)).toEqual([expect.objectContaining({ email: "owl@example.com" })]);
  });

  it("a guest whose Google name is taken or unusable registers without a display name, to pick one", async () => {
    const { base, post, me, account, google } = await startGoogle();
    const a = await account();
    const opts = await (await post("/api/auth/passkey/register/options", { displayName: "Jane_Doe" }, a.token)).json();
    expect((await post("/api/auth/passkey/register/verify", { challengeId: opts.challengeId, response: new Authenticator(base).create(opts.options) }, a.token)).status).toBe(200);
    const b = await account();
    expect((await google(b.token, { ...JANE, name: "jane doe" })).result).toEqual({ linked: true });
    expect(await me(b.token)).toMatchObject({ registered: true, displayName: null, name: "jane_doe" });
    expect((await post("/api/me", { displayName: "Jane_Two" }, b.token)).status).toBe(200);
    expect(await me(b.token)).toMatchObject({ displayName: "Jane_Two", name: "Jane_Two" });
    const c = await account();
    expect((await google(c.token, { sub: "3003", name: "李" })).result).toEqual({ linked: true });
    expect(await me(c.token)).toMatchObject({ registered: true, displayName: null });
  });

  it("a Google email matching another user's password email links nothing to that user and stays off this one", async () => {
    const db = openDb(":memory:");
    const { me, account, google } = await startGoogle({ db, now: () => T0 });
    // A user who signed up with a password and this email, never verified.
    const holder = await account();
    const holderId = (db.prepare('SELECT id FROM "user"').get() as { id: string }).id;
    db.prepare(`UPDATE "user" SET email = 'jane@example.com', isAnonymous = 0, username = 'jane', displayUsername = 'Jane', name = 'Jane' WHERE id = ?`).run(holderId);
    db.prepare(`INSERT INTO "account" (id, accountId, providerId, userId, password, createdAt, updatedAt) VALUES ('pw', ?, 'credential', ?, 'scrypt:hash', 'x', 'x')`).run(holderId, holderId);
    const b = await account();
    const r = await google(b.token, { ...JANE, email: "Jane@Example.com" });
    expect(r).toMatchObject({ status: 200, result: { linked: true } });
    const bId = (users(db) as { id: string }[]).find((u) => u.id !== holderId)!.id;
    expect(users(db)).toContainEqual({ id: holderId, name: "Jane", username: "jane", displayUsername: "Jane", email: "jane@example.com", emailVerified: 0, isAnonymous: 0 });
    expect(users(db)).toContainEqual(expect.objectContaining({ id: bId, email: `${bId}@guest.invalid`, emailVerified: 0, isAnonymous: 0 }));
    expect(accounts(db)).toHaveLength(2);
    expect(accounts(db)).toContainEqual({ providerId: "credential", accountId: holderId, userId: holderId });
    expect(accounts(db)).toContainEqual({ providerId: "google", accountId: "1001", userId: bId });
    expect((await me(holder.token)).sessions).toHaveLength(1);
    // An unverified Google email never goes on a user either.
    const c = await account();
    await google(c.token, { sub: "4004", email: "new@example.com", email_verified: false, name: "Carl" });
    expect(db.prepare(`SELECT count(*) AS n FROM "user" WHERE email = 'new@example.com'`).get()).toEqual({ n: 0 });
  });

  it("a bad, reused or expired state, or a session ended meanwhile, is refused and links nothing", async () => {
    let now = T0;
    const db = openDb(":memory:");
    const { post, me, account, fake, begin, back, google } = await startGoogle({ db, now: () => now });
    const a = await account();
    const refused = { status: 400, result: { code: "google_refused" } };
    let url = await begin(a.token);
    const code = fake.issue(url, JANE);
    expect(await back({ state: "made-up", code }, a.token)).toMatchObject(refused);
    expect(await back({ code }, a.token)).toMatchObject(refused);
    // The state is used once, even when its answer is refused.
    expect(await back({ state: url.searchParams.get("state")!, error: "access_denied" }, a.token)).toMatchObject(refused);
    expect(await back({ state: url.searchParams.get("state")!, code }, a.token)).toMatchObject(refused);
    // Ten minutes.
    url = await begin(a.token);
    now += 10 * 60_000;
    expect(await back({ state: url.searchParams.get("state")!, code: fake.issue(url, JANE) }, a.token)).toMatchObject(refused);
    // The session that started it ended.
    url = await begin(a.token);
    const b = await account();
    await post("/api/me/sign-out", null, a.token);
    expect(await back({ state: url.searchParams.get("state")!, code: fake.issue(url, JANE) }, a.token)).toMatchObject({ status: 401 });
    expect(accounts(db)).toEqual([]);
    expect(await google(b.token, JANE)).toMatchObject({ status: 200, result: { linked: true } });
    expect(await me(b.token)).toMatchObject({ registered: true });
  });

  it("a Google URL started by another session is refused when this session finishes it, and links nothing (account-linking CSRF)", async () => {
    const db = openDb(":memory:");
    const { me, account, fake, begin, page, back, google } = await startGoogle({ db });
    // The attacker starts a sign-in on its own session and sends the victim Google's URL.
    const attacker = await account();
    const victim = await account();
    const url = await begin(attacker.token);
    const query = { state: url.searchParams.get("state")!, code: fake.issue(url, JANE) };
    // The victim picks its own Google account; the callback page alone links nothing.
    expect((await page(query)).handed).toEqual(query);
    expect(accounts(db)).toEqual([]);
    // The victim's game finishes with its own session: refused, and the state is spent.
    expect(await back(query, victim.token)).toMatchObject({ status: 400, result: { code: "google_refused" } });
    expect(await back(query, attacker.token)).toMatchObject({ status: 400, result: { code: "google_refused" } });
    expect(accounts(db)).toEqual([]);
    expect(users(db)).toEqual([expect.objectContaining({ isAnonymous: 1, email: expect.stringMatching(/@guest\.invalid$/) }), expect.objectContaining({ isAnonymous: 1 })]);
    expect(await me(attacker.token)).toMatchObject({ registered: false, methods: { google: false } });
    expect(await me(victim.token)).toMatchObject({ registered: false, methods: { google: false } });
    // The victim's own sign-in still registers it.
    expect(await google(victim.token, JANE)).toMatchObject({ status: 200, result: { linked: true } });
    expect(await me(victim.token)).toMatchObject({ registered: true, displayName: "Jane_Doe" });
    expect(await me(attacker.token)).toMatchObject({ registered: false });
  });

  it("a failed code exchange is refused and links nothing", async () => {
    const db = openDb(":memory:");
    const { me, account, fake, begin, back } = await startGoogle({ db });
    const a = await account();
    const refused = { status: 400, result: { code: "google_refused" } };
    // A code Google never issued; one issued for another verifier (another sign-in's).
    let url = await begin(a.token);
    expect(await back({ state: url.searchParams.get("state")!, code: "4/forged" }, a.token)).toMatchObject(refused);
    const other = await begin(a.token);
    url = await begin(a.token);
    expect(await back({ state: url.searchParams.get("state")!, code: fake.issue(other, JANE) }, a.token)).toMatchObject(refused);
    expect(accounts(db)).toEqual([]);
    expect(await me(a.token)).toMatchObject({ registered: false });
    // The token endpoint down.
    const down = await start({ db: openDb(":memory:"), google: { ...CLIENT, tokenUrl: "http://127.0.0.1:1/token" } });
    const d = await down.account();
    const u = new URL((await (await down.post("/api/auth/google/start", null, d.token)).json()).url);
    const r = await down.post("/api/auth/google/finish", { state: u.searchParams.get("state"), code: "4/x" }, d.token);
    expect(r.status).toBe(400);
  });

  it("an ID token for another client is refused", async () => {
    const db = openDb(":memory:");
    const { account, google } = await startGoogle({ db });
    const a = await account();
    expect(await google(a.token, { ...JANE, aud: "someone-else" })).toMatchObject({ status: 400, result: { code: "google_refused" } });
    expect(accounts(db)).toEqual([]);
  });

  it("no token, code or state reaches the request log; the page hands the game its outcome and leaves for / by replacing itself", async () => {
    const lines: string[] = [];
    const { account, fake, begin, back } = await startGoogle({ log: (l) => lines.push(l) });
    const a = await account();
    await back({ state: "made-up", code: "4/made-up" }, a.token);
    const url = await begin(a.token);
    const state = url.searchParams.get("state")!;
    const code = fake.issue(url, JANE);
    const linked = await back({ state, code }, a.token);
    const b = await account();
    const url2 = await begin(b.token);
    const signIn = await back({ state: url2.searchParams.get("state")!, code: fake.issue(url2, JANE) }, b.token);
    expect(linked.result).toEqual({ linked: true });
    expect(signIn.html).toContain('location.replace("/")');
    expect(signIn.html).not.toMatch(/href|location\.(assign|href)|\?/);
    await new Promise((ok) => setTimeout(ok, 50));
    const all = lines.join("\n");
    expect(lines.map((l) => JSON.parse(l).route)).toEqual(expect.arrayContaining(["GET /api/auth/google/callback", "POST /api/auth/google/finish"]));
    for (const secret of [state, code, url2.searchParams.get("state")!, signIn.result.token, a.token, b.token, "ya29.access"]) expect(all).not.toContain(secret);
  });

  it("refuses a GOOGLE_TOKEN_URL that is not https, but on a loopback host", () => {
    const env = { GOOGLE_CLIENT_ID: "zt-client", GOOGLE_CLIENT_SECRET: "zt-secret" };
    expect(googleFromEnv({})).toBeUndefined();
    expect(googleFromEnv(env)).toEqual({ ...CLIENT, tokenUrl: undefined });
    for (const tokenUrl of ["https://oauth2.example.com/token", "http://127.0.0.1:4000/token", "http://localhost:4000/token", "http://[::1]:4000/token"]) expect(googleFromEnv({ ...env, GOOGLE_TOKEN_URL: tokenUrl })).toEqual({ ...CLIENT, tokenUrl });
    for (const tokenUrl of ["http://oauth2.example.com/token", "http://127.0.0.1.example.com/token", "ftp://127.0.0.1/token", "not a url"]) expect(() => googleFromEnv({ ...env, GOOGLE_TOKEN_URL: tokenUrl })).toThrow(/GOOGLE_TOKEN_URL must be https/);
  });

  it("is off without a client ID: no Google button, no route", async () => {
    const { post, me, account, base } = await start();
    const a = await account();
    expect(await me(a.token)).toMatchObject({ googleSignIn: false });
    expect((await post("/api/auth/google/start", null, a.token)).status).toBe(404);
    expect((await post("/api/auth/google/finish", { state: "x", code: "y" }, a.token)).status).toBe(404);
    expect((await fetch(`${base}/api/auth/google/callback?state=x&code=y`)).status).toBe(404);
  });
});

describe("requireRegistered", () => {
  it("refuses a guest with 403 registration_required and lets a registered user through", () => {
    expect(() => requireRegistered({ id: "g", isAnonymous: 1, displayUsername: null, name: "Guest", twoFactorEnabled: 0 })).toThrow(expect.objectContaining({ status: 403, code: "registration_required" }));
    expect(() => requireRegistered({ id: "r", isAnonymous: 0, displayUsername: "Night_Owl", name: "Night_Owl", twoFactorEnabled: 0 })).not.toThrow();
  });
});

describe("operations", () => {
  const HOUR = 3_600_000;
  const fromIp = (base: string, ip: string) => fetch(`${base}/api/accounts`, { method: "POST", headers: { "X-Forwarded-For": `10.9.9.9, ${ip}` }, body: "null" });

  it("account creation past its limit per client IP (as Traefik forwards it) answers 429 with a retry delay", async () => {
    let now = T0;
    const { base } = await start({ now: () => now, limits: { accountsPerIp: 2 } });
    expect((await fromIp(base, "1.2.3.4")).status).toBe(201);
    expect((await fromIp(base, "1.2.3.4")).status).toBe(201);
    const over = await fromIp(base, "1.2.3.4");
    expect(over.status).toBe(429);
    const retry = Number(over.headers.get("Retry-After"));
    expect(retry).toBeGreaterThan(0);
    expect(retry).toBeLessThanOrEqual(3600);
    expect(await over.json()).toMatchObject({ code: "rate_limited", retryAfter: retry });
    expect((await fromIp(base, "5.6.7.8")).status).toBe(201);
    now += retry * 1000;
    expect((await fromIp(base, "1.2.3.4")).status).toBe(201);
  });

  it("claims and match issues past their limits answer 429 for that token only", async () => {
    let now = T0;
    const { account } = await start({ now: () => now, limits: { issuesPerAccount: 3, claimsPerAccount: 2 } });
    const a = await account();
    const b = await account();
    const [m1, m2, m3] = [await a.issue(), await a.issue(), await a.issue()];
    expect(await a.issue()).toMatchObject({ status: 429, code: "rate_limited" });
    expect((await b.issue()).status).toBe(201);
    expect(await a.claim(m1.matchId, maraisRun(m1))).toMatchObject({ status: 200, paid: true });
    expect((await a.claim(m2.matchId, maraisRun(m2))).status).toBe(200);
    const over = await a.claim(m3.matchId, maraisRun(m3));
    expect(over).toMatchObject({ status: 429, code: "rate_limited" });
    expect(over.retryAfter).toBeGreaterThan(0);
    const mb = await b.issue();
    expect(await b.claim(mb.matchId, maraisRun(mb))).toMatchObject({ status: 200, paid: true });
    expect((await a.rpc("info")).profileId).toBeTruthy(); // the other routes still answer
    now += HOUR;
    expect(await a.claim(m3.matchId, maraisRun(m3))).toMatchObject({ status: 200, paid: true });
  });

  /// Send `head` of a body and never the rest: the answer must come anyway.
  function partial(base: string, path: string, headers: Record<string, string | number>, head: string): Promise<{ status: number; body: string }> {
    return new Promise((ok, fail) => {
      const req = http.request(`${base}${path}`, { method: "POST", headers }, (res) => {
        let body = "";
        res.on("data", (d) => (body += d));
        res.on("end", () => (ok({ status: res.statusCode!, body }), req.destroy()));
      });
      req.on("error", fail);
      req.write(head);
    });
  }

  it("an oversized body answers 413 before it is read in full; a claim may be larger than other requests", async () => {
    const { base, account } = await start({ limits: { bodyBytes: 1000, claimBodyBytes: 5000 } });
    const a = await account();
    const auth = { Authorization: `Bearer ${a.token}`, "Content-Type": "application/json" };
    // A declared gigabyte: refused from its Content-Length.
    const declared = await partial(base, "/api/matches/x/claim", { ...auth, "Content-Length": 1e9 }, "{");
    expect(declared.status).toBe(413);
    expect(JSON.parse(declared.body)).toMatchObject({ code: "too_large" });
    // A chunked body: refused once it passes the limit, while it is still coming.
    expect((await partial(base, "/api/matches/x/claim", auth, `[${" ".repeat(6000)}`)).status).toBe(413);
    expect((await partial(base, "/api/rpc/info", auth, `[${" ".repeat(1500)}`)).status).toBe(413);
    expect((await partial(base, "/api/accounts", { "Content-Length": 2000 }, "")).status).toBe(413);
    // Under the claim's limit but over the others': the claim is read.
    const m = await a.issue();
    const res = await fetch(`${base}/api/matches/${m.matchId}/claim`, { method: "POST", headers: auth, body: JSON.stringify({ pad: " ".repeat(3000) }) });
    expect(res.status).toBe(400); // read, then refused for its missing record
    expect((await a.rpc("info")).profileId).toBeTruthy();
  });

  it("writes one JSON line per request: time, route, status, duration, account id; never a token or a run record", async () => {
    const lines: string[] = [];
    const db = openDb(":memory:");
    const { base, post, account } = await start({ db, log: (l) => lines.push(l), matchSeed: () => 12n });
    const a = await account();
    const m = await a.issue();
    const run = maraisRun(m, true);
    await a.claim(m.matchId, run);
    await fetch(`${base}/api/health`);
    await fetch(`${base}/api/rpc/info`, { method: "POST", headers: { Authorization: "Bearer wrong" }, body: "[]" });
    await fetch(`${base}/api/me`, { headers: { Authorization: `Bearer ${a.token}` } });
    await post("/api/me/sign-out", null, a.token);
    await new Promise((ok) => setTimeout(ok, 50));
    const entries = lines.map((l) => JSON.parse(l));
    const id = (db.prepare('SELECT id FROM "user"').get() as { id: string }).id;
    expect(entries.map((e) => [e.route, e.status, e.account])).toEqual([
      ["POST /api/accounts", 201, id],
      ["POST /api/rpc/listDecks", 200, id],
      ["POST /api/matches", 201, id],
      [`POST /api/matches/${m.matchId}/claim`, 200, id],
      ["GET /api/health", 200, undefined],
      ["POST /api/rpc/info", 401, undefined],
      ["GET /api/me", 200, id],
      ["POST /api/me/sign-out", 200, id],
    ]);
    for (const e of entries) {
      expect(Object.keys(e).sort()).toEqual(["time", "route", "status", "durationMs", ...(e.account ? ["account"] : [])].sort());
      expect(new Date(e.time).toISOString()).toBe(e.time);
      expect(e.durationMs).toBeGreaterThanOrEqual(0);
    }
    const all = lines.join("\n");
    expect(all).not.toContain(a.token);
    expect(all).not.toContain(run.map.snapshot_hash);
    expect(lines.every((l) => !l.includes("\n"))).toBe(true);
  });
});

describe("migrations", () => {
  it("run once on an empty database and are a no-op on an up-to-date one", () => {
    const path = join(mkdtempSync(join(tmpdir(), "zt-db-")), "zt.sqlite");
    const fresh = new DatabaseSync(path);
    expect(migrate(fresh)).toBe(MIGRATIONS.length);
    expect(fresh.prepare("PRAGMA user_version").get()).toEqual({ user_version: MIGRATIONS.length });
    fresh.prepare(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES ('a', 'Guest', 'a@guest.invalid', 0, '', '')`).run();
    expect(migrate(fresh)).toBe(0);
    fresh.close();
    const again = openDb(path);
    expect(migrate(again)).toBe(0);
    expect(again.prepare('SELECT id FROM "user"').all()).toEqual([{ id: "a" }]);
    expect(again.prepare("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" });
    again.close();
  });

  it("give an existing database's issued matches a centre, null for the ones issued before", () => {
    const db = new DatabaseSync(":memory:");
    const before = MIGRATIONS.findIndex((m) => typeof m === "string" && m.includes("center_lat"));
    expect(before).toBeGreaterThan(0);
    for (const m of MIGRATIONS.slice(0, before)) db.exec(m as string);
    db.exec(`PRAGMA user_version = ${before}`);
    db.exec("INSERT INTO accounts (id, token_hash, created_at) VALUES ('a', x'00', 1)");
    db.exec("INSERT INTO issued_matches (id, account_id, seed, deck, multiplier, tier, issued_at) VALUES ('m', 'a', '1', '[]', 1, 'recruit', 1)");
    expect(migrate(db)).toBe(MIGRATIONS.length - before);
    expect(db.prepare("SELECT id, center_lat, center_lon FROM issued_matches").all()).toEqual([{ id: "m", center_lat: null, center_lon: null }]);
  });

  it("a new database has exactly Better Auth's tables and indexes beside the game's, which reference \"user\"", () => {
    const db = openDb(":memory:");
    const names = (type: string) => (db.prepare("SELECT name FROM sqlite_master WHERE type = ? AND name NOT LIKE 'sqlite_%' ORDER BY name").all(type) as { name: string }[]).map((r) => r.name);
    expect(names("table")).toEqual(["account", "coverage", "current_blocks", "issued_matches", "map_blocks", "matches", "passkey", "profile_state", "runs", "session", "twoFactor", "user", "verification"]);
    expect(names("index")).toEqual([
      "account_userId_idx",
      "passkey_credentialID_idx",
      "passkey_userId_idx",
      "session_userId_idx",
      "twoFactor_secret_idx",
      "twoFactor_userId_idx",
      "verification_identifier_idx",
    ]);
    const columns = (t: string) =>
      (db.prepare(`PRAGMA table_info("${t}")`).all() as { name: string; type: string; notnull: number; pk: number }[]).map((c) => `${c.name} ${c.type}${c.notnull ? " NOT NULL" : ""}${c.pk ? " PK" : ""}`);
    expect(columns("user")).toEqual([
      "id TEXT NOT NULL PK",
      "name TEXT NOT NULL",
      "email TEXT NOT NULL",
      "emailVerified INTEGER NOT NULL",
      "image TEXT",
      "createdAt DATE NOT NULL",
      "updatedAt DATE NOT NULL",
      "isAnonymous INTEGER",
      "username TEXT",
      "displayUsername TEXT",
      "twoFactorEnabled INTEGER",
    ]);
    expect(columns("session")).toEqual([
      "id TEXT NOT NULL PK",
      "expiresAt DATE NOT NULL",
      "token TEXT NOT NULL",
      "createdAt DATE NOT NULL",
      "updatedAt DATE NOT NULL",
      "ipAddress TEXT",
      "userAgent TEXT",
      "userId TEXT NOT NULL",
    ]);
    expect(columns("account")).toHaveLength(13);
    expect(columns("verification")).toHaveLength(6);
    expect(columns("passkey")).toHaveLength(11);
    expect(columns("twoFactor")).toHaveLength(7);
    // UNIQUE columns: user.email, user.username, session.token.
    const unique = (t: string) =>
      (db.prepare(`PRAGMA index_list("${t}")`).all() as { name: string; unique: number; origin: string }[])
        .filter((i) => i.origin === "u")
        .flatMap((i) => (db.prepare(`PRAGMA index_info("${i.name}")`).all() as { name: string }[]).map((c) => c.name))
        .sort();
    expect(unique("user")).toEqual(["email", "username"]);
    expect(unique("session")).toEqual(["token"]);
    const refs = (t: string) => (db.prepare(`PRAGMA foreign_key_list("${t}")`).all() as { table: string; from: string; on_delete: string }[]).map((f) => `${f.from} -> ${f.table}`);
    for (const t of ["profile_state", "matches", "coverage", "issued_matches", "map_blocks"]) expect(refs(t)).toEqual(["account_id -> user"]);
    for (const t of ["session", "account", "passkey", "twoFactor"]) expect(refs(t)).toEqual(["userId -> user"]);
    expect(db.prepare("PRAGMA foreign_keys").get()).toEqual({ foreign_keys: 1 });
  });

  it("a database with accounts migrates: the old token opens the same profile and its issued match, as a guest's session", async () => {
    // The schema before Better Auth's tables (version 4), with one account.
    const db = new DatabaseSync(":memory:");
    for (const m of MIGRATIONS.slice(0, 4)) db.exec(m as string);
    db.exec("PRAGMA user_version = 4");
    const token = "old-recovery-code";
    const created = T0 - 86_400_000 + 123;
    db.prepare("INSERT INTO accounts (id, token_hash, created_at) VALUES ('acc', ?, ?)").run(createHash("sha256").update(token).digest(), created);
    const clock = new FakeClock(T0);
    const old = await LocalProfileService.open({ backend: new SqliteProfileBackend(db, "acc"), clock, seed: 7n });
    const profileId = (await old.info()).profileId;
    const [starter] = await old.listDecks();
    const issued = issueMatch(
      db,
      "acc",
      { seed: "12", deck: await old.deckCardIds(starter.id), populationMultiplier: populationMultiplier(await old.difficulty("recruit")) },
      "recruit",
      STREAMED.center,
      T0,
    );

    expect(migrate(db)).toBe(MIGRATIONS.length - 4);
    expect(db.prepare('SELECT id, name, email, emailVerified, isAnonymous, createdAt, updatedAt FROM "user"').all()).toEqual([
      { id: "acc", name: "Guest", email: "acc@guest.invalid", emailVerified: 0, isAnonymous: 1, createdAt: new Date(created).toISOString(), updatedAt: new Date(created).toISOString() },
    ]);
    const [session] = db.prepare('SELECT * FROM "session"').all() as { token: string; userId: string; expiresAt: string; createdAt: string }[];
    expect(session).toMatchObject({ token: createHash("sha256").update(token).digest("hex"), userId: "acc", createdAt: new Date(created).toISOString() });
    expect(Date.parse(session.expiresAt) - Date.now()).toBeGreaterThan(SESSION_MS - 60_000);
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);

    const { post } = await start({ db, now: () => T0 });
    const info = await post("/api/rpc/info", [], token);
    expect(info.status).toBe(200);
    expect(((await info.json()) as { profileId: string }).profileId).toBe(profileId);
    const claim = await post(`/api/matches/${issued.matchId}/claim`, { summary: summary(), runRecord: maraisRun(issued, true) }, token);
    expect(await claim.json()).toMatchObject({ paid: true });
  });

  it("drop the claimed chunks: a stored run keeps its record and verdict, and names no block versions", () => {
    const db = new DatabaseSync(":memory:");
    const before = MIGRATIONS.findIndex((m) => typeof m === "string" && m.includes("DROP TABLE map_chunks"));
    expect(before).toBeGreaterThan(0);
    for (const m of MIGRATIONS.slice(0, before)) db.exec(typeof m === "string" ? m : m.sql);
    db.exec(`PRAGMA user_version = ${before}`);
    db.exec(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES ('a', 'Guest', 'a@guest.invalid', 0, '', '')`);
    db.exec("INSERT INTO issued_matches (id, account_id, seed, deck, multiplier, tier, issued_at) VALUES ('m', 'a', '1', '[]', 1, 'recruit', 1)");
    db.exec(`INSERT INTO runs (match_id, record, map_hash, chunks, verdict, summary, verified_at) VALUES ('m', '{}', 'h', '["c1"]', 'ok', '{}', 1)`);
    db.exec(`INSERT INTO map_chunks (hash, chunk) VALUES ('c1', '{}')`);
    expect(migrate(db)).toBe(MIGRATIONS.length - before);
    expect(db.prepare("SELECT match_id, record, map_hash, blocks, map_schema, verdict FROM runs").all()).toEqual([{ match_id: "m", record: "{}", map_hash: "h", blocks: "[]", map_schema: null, verdict: "ok" }]);
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'map_chunks'").all()).toEqual([]);
  });

  it("keep the uploaded blocks, their uploader now nullable and set to null when the user is deleted", () => {
    const db = new DatabaseSync(":memory:");
    const before = MIGRATIONS.findIndex((m) => typeof m === "string" && m.includes("map_blocks_new"));
    expect(before).toBeGreaterThan(0);
    for (const m of MIGRATIONS.slice(0, before)) db.exec(typeof m === "string" ? m : m.sql);
    db.exec(`PRAGMA user_version = ${before}`);
    db.exec(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES ('a', 'Guest', 'a@guest.invalid', 0, '', '')`);
    db.exec(`INSERT INTO map_blocks (schema, block_id, hash, block, account_id, uploaded_at) VALUES (1, 2, 'h', '{}', 'a', 3)`);
    expect(migrate(db)).toBe(MIGRATIONS.length - before);
    expect(db.prepare("SELECT * FROM map_blocks").all()).toEqual([{ schema: 1, block_id: 2, hash: "h", block: "{}", account_id: "a", uploaded_at: 3 }]);
    db.exec(`DELETE FROM "user" WHERE id = 'a'`);
    expect(db.prepare("SELECT account_id FROM map_blocks").all()).toEqual([{ account_id: null }]);
  });

  it("refuses a database newer than the server", () => {
    const db = new DatabaseSync(":memory:");
    db.exec(`PRAGMA user_version = ${MIGRATIONS.length + 1}`);
    expect(() => migrate(db)).toThrow(/newer/);
  });
});
