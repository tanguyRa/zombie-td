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
//   POST /api/matches/<id>/claim  body { summary, runRecord, chunks } ->
//                             MatchClaim & { summary }: paid from the replay
//                             of the record (claimRun); 404 unless <id> was
//                             issued to this account, 400 { code: "run_refused",
//                             verdict } when the replay refuses the run, 503
//                             { code: "busy" } when the verifier's queue is full
import type http from "node:http";
import type { DatabaseSync } from "node:sqlite";
import marais from "../../levels/paris-marais.json";
import suburb from "../../levels/suburb.json";
import { populationMultiplier } from "../src/profile/data";
import { randomSeed } from "../src/profile/pcg32";
import { RPC_METHODS } from "../src/profile/remote";
import type { Clock } from "../src/profile/rewards";
import { LocalProfileService } from "../src/profile/service";
import { ProfileError } from "../src/profile/store";
import type { MatchSummary, Tier } from "../src/profile/types";
import { buildShell, shellRingRadii } from "../src/stream";
import { buildSummary, type MatchContext, type MatchSnapshot } from "../src/ui/profilematch";
import { accountOf, createAccount, issueMatch, issuedTo, SqliteProfileBackend, storeChunks, storedRun, storeRun } from "./db";
import { Verifier, type Verdict, type VerifyJob } from "./verifier";

/// The built-in levels, by the name their records' shells carry: a run on
/// one replays on the server's own copy.
const LEVELS: Record<string, string> = Object.fromEntries([marais, suburb].map((l) => [l.name, JSON.stringify(l)]));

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
  /// The run verifier (a new one by default: one worker, a small queue).
  verifier?: Verifier;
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
  o.verifier ??= new Verifier();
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
      else await claimRun(o, res, () => open(account), account, claimId, body);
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
  json(res, 201, issueMatch(o.db, account, m, tier, (o.now ?? Date.now)()));
}

/// What the claim route reads of a run record (the verifier checks the rest).
type Rec = { map?: { source?: string; snapshot_hash?: string; shell?: { name?: string; center_lat?: number; center_lon?: number } } };

/// Claim match `id`: its run is replayed against what was issued (once:
/// the first verdict is kept with the record), then paid from the replay's
/// summary, never the client's. The client's summary only names the place
/// (city, district, city id) and the MVP card, a card of the issued deck.
async function claimRun(o: ApiOptions, res: http.ServerResponse, open: () => Promise<LocalProfileService>, account: string, id: string, body: Record<string, unknown>) {
  const issued = issuedTo(o.db, id, account);
  if (!issued) return json(res, 404, { error: `no match ${id} issued to this account`, code: "unknown_match" });
  let run = storedRun(o.db, id);
  if (!run) {
    const rec = body.runRecord as Rec | null | undefined;
    const shell = rec?.map?.shell;
    const record = JSON.stringify(rec ?? null);
    const expected = JSON.stringify({ seed: issued.seed, deck: issued.deck, population_multiplier: issued.populationMultiplier });
    const streamed = rec?.map?.source !== "level";
    const chunks = streamed && Array.isArray(body.chunks) ? body.chunks.map((c) => JSON.stringify(c)) : [];
    const chunkHashes = storeChunks(o.db, chunks);
    let job: VerifyJob | null = null;
    if (!streamed) {
      const level = LEVELS[shell?.name ?? ""];
      if (level) job = { record, level, expected };
    } else {
      // The shell is the server's, for the record's centre; the chunks are
      // the client's (DECISIONS.md, "Verified claims").
      let shellJson = "{}";
      try {
        shellJson = JSON.stringify(buildShell(shell?.center_lat as number, shell?.center_lon as number));
      } catch {}
      job = { record, shell: shellJson, chunks: `[${chunks.join(",")}]`, expected };
    }
    let verdict: Verdict = { ok: false, error: { error: "unknown_level", message: `no built-in level ${JSON.stringify(shell?.name)}` } };
    if (job) {
      const pending = o.verifier!.verify(job);
      if (!pending) return json(res, 503, { error: "The server is busy verifying other runs: try again in a few minutes.", code: "busy" });
      verdict = await pending;
    }
    if (verdict.ok && !verdict.summary.setup_checked) verdict = { ok: false, error: { error: "unchecked", message: "the setup was not checked against the issued match" } };
    storeRun(o.db, id, { record, mapHash: String(rec?.map?.snapshot_hash ?? ""), chunks: chunkHashes }, verdict, (o.now ?? Date.now)());
    run = storedRun(o.db, id)!; // the first run, when two claims raced
  }
  const v = run.verdict;
  if (!v.ok) return json(res, 400, { error: `The server could not verify this run, so it pays nothing (${v.error.message}).`, code: "run_refused", verdict: v.error });
  // The summary from the replay, by the browser's own rules (buildSummary).
  const rec = run.record as Rec;
  const shell = rec.map!.shell!;
  const client = (body.summary ?? {}) as Partial<MatchSummary>;
  const center = { lat: shell.center_lat!, lon: shell.center_lon! };
  const ctx = { matchId: id, tier: issued.tier, place: { center, city: client.city, district: client.district, cityId: client.cityId } } as MatchContext;
  const snap = { status: v.summary, results: v.summary.waves, towers: [], structures: [], rings: shellRingRadii(shell as never) } as unknown as MatchSnapshot;
  const summary: MatchSummary = { ...buildSummary(ctx, snap, Infinity), mvpCard: issued.deck.includes(client.mvpCard as string) ? client.mvpCard! : null };
  json(res, 200, { ...(await (await open()).claimMatch(summary, rec)), summary });
}
