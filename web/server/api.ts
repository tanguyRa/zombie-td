// The profile API: anonymous accounts and one RPC route onto each account's
// `LocalProfileService`, stored in SQLite (db.ts). The browser's side is
// src/profile/remote.ts.
//
//   POST /api/accounts        -> { token }   (no auth)
//   POST /api/rpc/<method>    body: the method's arguments as a JSON array,
//                             header Authorization: Bearer <token>
//                             -> the method's result as JSON, or
//                                { error, code } for a ProfileError (400)
import type http from "node:http";
import type { DatabaseSync } from "node:sqlite";
import { RPC_METHODS } from "../src/profile/remote";
import type { Clock } from "../src/profile/rewards";
import { LocalProfileService } from "../src/profile/service";
import { ProfileError } from "../src/profile/store";
import { accountOf, createAccount, SqliteProfileBackend } from "./db";

export interface ApiOptions {
  db: DatabaseSync;
  /// The server's time (epoch ms; default Date.now). Daily caps count on
  /// its UTC day, whatever the player's timezone.
  now?: () => number;
  /// The crate RNG seed of a new account's profile (tests; random by default).
  seed?: () => bigint;
}

export function json(res: http.ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify(body ?? null));
}

async function readJson(req: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return JSON.parse(Buffer.concat(chunks).toString("utf8") || "null");
}

/// Answer an /api/ request other than /api/health; false when no route matches.
export async function handleApi(o: ApiOptions, req: http.IncomingMessage, res: http.ServerResponse, path: string): Promise<boolean> {
  const clock: Clock = { now: o.now ?? Date.now, utcOffsetMinutes: () => 0 };
  const open = (account: string, seed?: bigint) => LocalProfileService.open({ backend: new SqliteProfileBackend(o.db, account), clock, seed });
  if (req.method !== "POST") return false;
  if (path === "/api/accounts") {
    const { id, token } = createAccount(o.db);
    await open(id, o.seed?.()); // the new profile: the starter deck and the crate RNG's seed
    json(res, 201, { token });
    return true;
  }
  const method = path.startsWith("/api/rpc/") ? path.slice("/api/rpc/".length) : null;
  if (method === null || !RPC_METHODS.has(method)) return false;
  const token = /^Bearer (\S+)$/.exec(req.headers.authorization ?? "")?.[1];
  const account = token ? accountOf(o.db, token) : null;
  if (!account) {
    json(res, 401, { error: "unknown or missing token" });
    return true;
  }
  let args: unknown;
  try {
    args = await readJson(req);
  } catch {
    args = null;
  }
  if (!Array.isArray(args)) {
    json(res, 400, { error: "the body must be a JSON array of arguments" });
    return true;
  }
  try {
    const service = (await open(account)) as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
    // JSON turns an omitted argument (`openCrate(undefined)`) into null:
    // back to undefined, which every method reads as "not given".
    json(res, 200, await service[method](...args.map((a) => a ?? undefined)));
  } catch (e) {
    if (e instanceof ProfileError) json(res, 400, { error: e.message, code: e.code });
    else {
      console.error(`api: ${method} failed`, e);
      json(res, 500, { error: "internal error" });
    }
  }
  return true;
}
