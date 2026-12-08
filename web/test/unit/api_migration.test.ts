// A claim that is also an account's first request after a profile schema
// bump: the migration's commit carries every old match record, and must not
// mark the claimed match; the paying commit does. Its own file, as it
// pretends the profile schema is 2 (with a no-op 1 -> 2 migration).
import { mkdtempSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { openDb } from "../../server/db";
import { createServer } from "../../server/main";
import { T0, summary } from "./profile_helpers";

vi.mock("../../src/profile/store", async (actual) => ({ ...(await actual<object>()), SCHEMA_VERSION: 2, MIGRATIONS: { 1: () => {} } }));

const closers: (() => void)[] = [];
afterEach(() => closers.splice(0).forEach((c) => c()));

it("a claim right after a schema migration pays the match and marks it claimed once", async () => {
  const db = openDb(":memory:");
  const server = createServer(mkdtempSync(join(tmpdir(), "zt-api-")), { db, now: () => T0 });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  closers.push(() => server.close());
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = async (path: string, body: unknown, token?: string) => {
    const res = await fetch(`${base}${path}`, { method: "POST", headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });
    return { status: res.status, ...(await res.json()) };
  };
  const { token } = await post("/api/accounts", null);
  const deck = (await post("/api/rpc/listDecks", [], token))[0] as { instanceIds: string[] };
  const issue = async () => (await post("/api/matches", { deck: deck.instanceIds, tier: "recruit" }, token)).matchId as string;
  // One match paid before the deploy, one issued before it and claimed after.
  const old = await issue();
  expect(await post(`/api/matches/${old}/claim`, { summary: summary(), runRecord: null }, token)).toMatchObject({ status: 200, paid: true });
  const pending = await issue();
  db.prepare("UPDATE profile_state SET state = json_set(state, '$.schema', 1)").run();

  expect(await post(`/api/matches/${pending}/claim`, { summary: summary(), runRecord: null }, token)).toMatchObject({ status: 200, paid: true });
  expect(db.prepare("SELECT claimed_at FROM issued_matches WHERE id = ?").get(pending)).toEqual({ claimed_at: T0 });
  expect(db.prepare("SELECT json_extract(state, '$.schema') AS v FROM profile_state").get()).toEqual({ v: 2 });
});
