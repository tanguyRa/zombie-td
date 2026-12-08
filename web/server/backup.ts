// Nightly backups of the server's database: SQLite's online backup (safe
// while the server writes) to zombie-td-<UTC day>.sqlite in a backup folder,
// keeping the last 14 days. The restore is in README.md, "Backups".
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { backup, type DatabaseSync } from "node:sqlite";

export const KEEP_DAYS = 14;
const DAY_MS = 86_400_000;
const CHECK_MS = 3_600_000;
const BACKUP = /^zombie-td-(\d{4}-\d{2}-\d{2})\.sqlite$/;

const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/// Back up `db` to today's file (the UTC day of `now`) unless it is already
/// there, then remove the backups of days before the last KEEP_DAYS.
export async function backupDaily(db: DatabaseSync, dir: string, now = Date.now()): Promise<void> {
  const file = join(dir, `zombie-td-${utcDay(now)}.sqlite`);
  if (!existsSync(file)) {
    // Under another name until complete, so an interrupted backup is never
    // taken for the day's.
    await backup(db, file + ".part");
    renameSync(file + ".part", file);
  }
  const oldest = utcDay(now - (KEEP_DAYS - 1) * DAY_MS);
  for (const f of readdirSync(dir)) {
    const day = BACKUP.exec(f)?.[1];
    if (day !== undefined && day < oldest) rmSync(join(dir, f));
  }
}

/// Every hour, take the day's backup if it is missing: one a night, soon
/// after midnight UTC, and one at start-up on a day that has none.
export function startBackups(db: DatabaseSync, dir: string) {
  mkdirSync(dir, { recursive: true });
  const run = () => backupDaily(db, dir).catch((e) => console.error("backup failed", e));
  void run();
  setInterval(run, CHECK_MS).unref();
}
