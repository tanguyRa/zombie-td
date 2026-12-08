// The profile API: anonymous accounts and one RPC route onto each account's
// `LocalProfileService`, stored in SQLite (db.ts). The browser's side is
// src/profile/remote.ts.
//
//   POST /api/accounts        -> { token }   (no auth)
//   POST /api/rpc/<method>    body: the method's arguments as a JSON array,
//                             header Authorization: Bearer <token>
//                             -> the method's result as JSON, or
//                                { error, code } for a ProfileError (400)
//   POST /api/matches         body { deck: instance ids, tier } -> 201 IssuedMatch
//                             (the server's seed), or 400 { code: "illegal_deck", problems }
//   POST /api/matches/<id>/claim  body { summary, runRecord } -> MatchClaim;
//                             404 unless <id> was issued to this account
import type http from "node:http";
import type { DatabaseSync } from "node:sqlite";
import { populationMultiplier } from "../src/profile/data";
import { randomSeed } from "../src/profile/pcg32";
import { RPC_METHODS } from "../src/profile/remote";
import type { Clock } from "../src/profile/rewards";
import { LocalProfileService } from "../src/profile/service";
import { ProfileError, type Commit } from "../src/profile/store";
import type { MatchSummary, Tier } from "../src/profile/types";
import { accountOf, createAccount, issueMatch, issuedTo, markClaimed, SqliteProfileBackend } from "./db";

export interface ApiOptions {
  db: DatabaseSync;
  /// The server's time (epoch ms; default Date.now). Daily caps count on
  /// its UTC day, whatever the player's timezone.
  now?: () => number;
  /// The crate RNG seed of a new account's profile (tests; random by default).
  seed?: () => bigint;
  /// The seed of an issued match (random by default). Tests only: the
  /// production e2e test sets it through ZT_MATCH_SEED to play a scripted
  /// scenario; a real deployment never sets it.
  matchSeed?: () => bigint;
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
  const open = (account: string, seed?: bigint, onCommit?: (c: Commit) => void) => LocalProfileService.open({ backend: new SqliteProfileBackend(o.db, account, onCommit), clock, seed });
  if (req.method !== "POST") return false;
  if (path === "/api/accounts") {
    const { id, token } = createAccount(o.db);
    await open(id, o.seed?.()); // the new profile: the starter deck and the crate RNG's seed
    json(res, 201, { token });
    return true;
  }
  const method = path.startsWith("/api/rpc/") ? path.slice("/api/rpc/".length) : null;
  const claimId = /^\/api\/matches\/([^/]+)\/claim$/.exec(path)?.[1];
  if (method !== null ? !RPC_METHODS.has(method) : path !== "/api/matches" && claimId === undefined) return false;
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
  try {
    if (method === null) {
      const body = (args ?? {}) as Record<string, unknown>;
      if (claimId === undefined) await issue(o, res, await open(account), account, body);
      else if (!issuedTo(o.db, claimId, account)) json(res, 404, { error: `no match ${claimId} issued to this account`, code: "unknown_match" });
      else {
        // The payout and the issued match's claimed mark are one transaction
        // (the commit carrying this match's record is the paying one; a
        // migration's commit carries every old match, and isn't); a second
        // claim pays nothing, as claimMatch is idempotent per match id.
        const service = await open(account, undefined, (c) => c.matches?.some((m) => m.summary.matchId === claimId) && markClaimed(o.db, claimId, clock.now()));
        const summary = { ...(body.summary as MatchSummary), matchId: claimId, runRecordId: claimId };
        json(res, 200, await service.claimMatch(summary, body.runRecord ?? null));
      }
      return true;
    }
    if (!Array.isArray(args)) {
      json(res, 400, { error: "the body must be a JSON array of arguments" });
      return true;
    }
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

/// Issue a match: the deck must be the account's and legal, the tier
/// unlocked; the server picks the seed and stores what it handed out.
async function issue(o: ApiOptions, res: http.ServerResponse, service: LocalProfileService, account: string, body: Record<string, unknown>) {
  const { deck, tier } = body as { deck: unknown; tier: Tier };
  if (!Array.isArray(deck) || !deck.every((id) => typeof id === "string")) return json(res, 400, { error: "deck must be a list of card instance ids" });
  if (!(await service.tiers()).unlocked.includes(tier)) throw new ProfileError("tier_locked", `${String(tier)} is locked`);
  const problems = await service.checkDeck(deck);
  if (problems.length) return json(res, 400, { error: `the deck is not legal: ${JSON.stringify(problems)}`, code: "illegal_deck", problems });
  const cardOf = new Map((await service.listCards()).map((c) => [c.instanceId, c.cardId]));
  const m = { seed: (o.matchSeed ?? randomSeed)().toString(), deck: deck.map((id) => cardOf.get(id)!), populationMultiplier: populationMultiplier(await service.difficulty(tier)) };
  json(res, 201, issueMatch(o.db, account, m, (o.now ?? Date.now)()));
}
