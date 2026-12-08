// The server's profile API (web/server/api.ts on db.ts): anonymous accounts
// with a bearer token, the RPC route onto each account's profile, accounts
// kept apart, the crate RNG and the daily caps on the server's side, and the
// database migrations.
import { mkdtempSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { MIGRATIONS, migrate, openDb } from "../../server/db";
import { createServer } from "../../server/main";
import { memoryProfile } from "../../src/profile/service";
import type { ApiOptions } from "../../server/api";
import { FakeClock, PARIS, T0, summary } from "./profile_helpers";

const closers: (() => void)[] = [];
afterEach(() => closers.splice(0).forEach((c) => c()));

async function start(opts: Partial<ApiOptions> = {}) {
  const server = createServer(mkdtempSync(join(tmpdir(), "zt-api-")), { db: openDb(":memory:"), ...opts });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  closers.push(() => server.close());
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = (path: string, body: unknown, token?: string) =>
    fetch(`${base}${path}`, { method: "POST", headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });
  const account = async () => {
    const r = await post("/api/accounts", null);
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
    return { token, rpc };
  };
  return { base, post, account };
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

  it("keeps only the token's SHA-256", async () => {
    const db = openDb(":memory:");
    const { account } = await start({ db });
    const { token } = await account();
    const rows = db.prepare("SELECT * FROM accounts").all() as Record<string, unknown>[];
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toContain(token);
    const hash = (await import("node:crypto")).createHash("sha256").update(token).digest();
    expect(Buffer.from(rows[0].token_hash as Uint8Array).equals(hash)).toBe(true);
  });

  it("a new account has the starter deck", async () => {
    const { account } = await start();
    const a = await account();
    const decks = await a.rpc("listDecks");
    expect(decks.map((d: { name: string }) => d.name)).toEqual(["Civil Defence Issue"]);
    expect(await a.rpc("listCards")).toHaveLength(20);
  });

  it("two accounts never see each other's cards, decks, matches or coverage", async () => {
    const { account } = await start();
    const a = await account();
    const b = await account();
    const [starter] = await a.rpc("listDecks");
    const saved = await a.rpc("saveDeck", { name: "Mine", instanceIds: starter.instanceIds });
    expect(saved.ok).toBe(true);
    const s = summary();
    expect((await a.rpc("claimMatch", s, { log: [1] })).paid).toBe(true);
    const box = { south: PARIS.lat - 0.1, west: PARIS.lon - 0.1, north: PARIS.lat + 0.1, east: PARIS.lon + 0.1 };
    expect((await a.rpc("coverageInBox", box)).length).toBeGreaterThan(0);

    expect((await b.rpc("listDecks")).map((d: { name: string }) => d.name)).toEqual(["Civil Defence Issue"]);
    expect(await b.rpc("getDeck", saved.deck.id)).toBeNull();
    const bCards = new Set((await b.rpc("listCards")).map((c: { instanceId: string }) => c.instanceId));
    expect((await a.rpc("listCards")).some((c: { instanceId: string }) => bCards.has(c.instanceId))).toBe(false);
    await expect(b.rpc("checkDeck", starter.instanceIds)).resolves.not.toEqual([]); // not B's cards
    expect(await b.rpc("listMatches")).toEqual([]);
    expect(await b.rpc("getMatch", s.matchId)).toBeNull();
    expect(await b.rpc("listTickets")).toEqual([]);
    expect(await b.rpc("coverageInBox", box)).toEqual([]);
    // B can claim the same match id for itself: A's claim isn't B's.
    expect((await b.rpc("claimMatch", s, null)).paid).toBe(true);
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

describe("rules on the server's side", () => {
  it("a crate rolls with the server's RNG: the client sends nothing that changes it", async () => {
    const { account } = await start({ seed: () => 7n, now: () => T0 });
    const a = await account();
    // The same profile kept locally with the server's seed and clock.
    const local = await memoryProfile({ seed: 7n, clock: new FakeClock(T0) });
    const s = summary();
    await a.rpc("claimMatch", s, null);
    await local.claimMatch(s, null);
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

describe("migrations", () => {
  it("run once on an empty database and are a no-op on an up-to-date one", () => {
    const path = join(mkdtempSync(join(tmpdir(), "zt-db-")), "zt.sqlite");
    const fresh = new DatabaseSync(path);
    expect(migrate(fresh)).toBe(MIGRATIONS.length);
    expect(fresh.prepare("PRAGMA user_version").get()).toEqual({ user_version: MIGRATIONS.length });
    fresh.prepare("INSERT INTO accounts (id, token_hash, created_at) VALUES ('a', x'00', 1)").run();
    expect(migrate(fresh)).toBe(0);
    fresh.close();
    const again = openDb(path);
    expect(migrate(again)).toBe(0);
    expect(again.prepare("SELECT id FROM accounts").all()).toEqual([{ id: "a" }]);
    expect(again.prepare("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" });
    again.close();
  });

  it("refuses a database newer than the server", () => {
    const db = new DatabaseSync(":memory:");
    db.exec(`PRAGMA user_version = ${MIGRATIONS.length + 1}`);
    expect(() => migrate(db)).toThrow(/newer/);
  });
});
