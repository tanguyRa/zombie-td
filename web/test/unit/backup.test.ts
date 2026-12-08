// The server's nightly backups (web/server/backup.ts): taken while the
// server writes, kept 14 days, and restored as README.md's "Backups" says.
import { copyFileSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { backupDaily, KEEP_DAYS } from "../../server/backup";
import { createAccount, openDb } from "../../server/db";
import { createServer } from "../../server/main";

const NOW = Date.UTC(2026, 11, 8, 0, 30);
const scratch = () => mkdtempSync(join(tmpdir(), "zt-backup-"));

describe("backups", () => {
  it("a backup taken while the server writes opens, is intact and holds the committed data", async () => {
    const dir = scratch();
    const db = openDb(join(dir, "db.sqlite"));
    // Enough pages that the backup takes several steps.
    for (let i = 0; i < 5000; i++) createAccount(db);
    let done = false;
    let during = 0;
    const writer = (async () => {
      while (!done) {
        createAccount(db);
        during++;
        await new Promise((ok) => setImmediate(ok));
      }
    })();
    await backupDaily(db, dir, NOW);
    done = true;
    await writer;
    expect(during).toBeGreaterThan(0);
    const total = (db.prepare("SELECT count(*) AS n FROM accounts").get() as { n: number }).n;

    const copy = new DatabaseSync(join(dir, "zombie-td-2026-12-08.sqlite"), { readOnly: true });
    expect(copy.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
    const n = (copy.prepare("SELECT count(*) AS n FROM accounts").get() as { n: number }).n;
    expect(n).toBeGreaterThanOrEqual(5000);
    expect(n).toBeLessThanOrEqual(total);
    // Exactly the accounts committed first: the same rows, in order.
    const ids = (d: DatabaseSync) => (d.prepare("SELECT id FROM accounts ORDER BY rowid LIMIT ?").all(n) as { id: string }[]).map((r) => r.id);
    expect(ids(copy)).toEqual(ids(db));
    copy.close();
    db.close();
  });

  it("keeps the last 14 days and removes the older ones", async () => {
    const dir = scratch();
    const day = (d: number) => `zombie-td-${new Date(NOW - d * 86_400_000).toISOString().slice(0, 10)}.sqlite`;
    for (let d = 1; d <= 20; d++) writeFileSync(join(dir, day(d)), "");
    writeFileSync(join(dir, "notes.txt"), "");
    await backupDaily(openDb(":memory:"), dir, NOW);
    const kept = Array.from({ length: KEEP_DAYS }, (_, d) => day(d));
    expect(readdirSync(dir).sort()).toEqual([...kept, "notes.txt"].sort());
  });

  it("leaves the day's backup alone once taken", async () => {
    const dir = scratch();
    const db = openDb(":memory:");
    await backupDaily(db, dir, NOW);
    createAccount(db);
    await backupDaily(db, dir, NOW + 3_600_000);
    const copy = new DatabaseSync(join(dir, "zombie-td-2026-12-08.sqlite"), { readOnly: true });
    expect(copy.prepare("SELECT count(*) AS n FROM accounts").get()).toEqual({ n: 0 });
    copy.close();
  });

  it("the README's restore brings the server back with the backup's data", async () => {
    const dir = scratch();
    const path = join(dir, "zombie-td.sqlite");
    const serve = async (db: DatabaseSync) => {
      const server = createServer(dir, { db, log: () => {} });
      await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const call = (path: string, token?: string) =>
        fetch(`${base}${path}`, { method: "POST", headers: token ? { Authorization: `Bearer ${token}` } : {}, body: token ? "[]" : "null" });
      const account = async () => ((await (await call("/api/accounts")).json()) as { token: string }).token;
      const info = async (token: string) => (await call("/api/rpc/info", token)).status;
      return { account, info, stop: () => new Promise((ok) => server.close(ok)) };
    };

    let db = openDb(path);
    let s = await serve(db);
    const before = await s.account();
    await backupDaily(db, dir, NOW);
    const after = await s.account();
    expect([await s.info(before), await s.info(after)]).toEqual([200, 200]);

    // 1. Stop the server.
    await s.stop();
    db.close();
    // 2. Put the backup in place, without the old database's WAL.
    rmSync(`${path}-wal`, { force: true });
    rmSync(`${path}-shm`, { force: true });
    copyFileSync(join(dir, "zombie-td-2026-12-08.sqlite"), path);
    // 3. Start it.
    db = openDb(path);
    s = await serve(db);
    expect([await s.info(before), await s.info(after)]).toEqual([200, 401]);
    await s.stop();
    db.close();
  });
});
