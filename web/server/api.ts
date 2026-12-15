// The profile API: guest users with one session per browser, and one RPC
// route onto each user's `LocalProfileService`, stored in SQLite (db.ts).
// The browser's side is src/profile/remote.ts.
//
//   POST /api/accounts        -> { token }   (no auth): a new guest user
//                             and its first session
//   GET  /api/me              -> the user, its sign-in methods and its
//                             sessions (the current one marked)
//   POST /api/me/sign-out     ends this session
//   POST /api/me/sign-out-everywhere  ends every session of the user
//   POST /api/rpc/<method>    body: the method's arguments as a JSON array,
//                             header Authorization: Bearer <token>
//                             -> the method's result as JSON, or
//                                { error, code } for a ProfileError (400)
//   POST /api/matches         body { deck: instance ids, tier, and level: a
//                             built-in level's name, or center: { lat, lon }
//                             of a streamed match } -> 201 IssuedMatch (the
//                             server's seed), or 400 { code: "illegal_deck",
//                             problems }, or 400 for an unknown level or an
//                             invalid centre
//   POST /api/matches/<id>/claim  body { summary, runRecord, chunks } ->
//                             MatchClaim & { summary }: paid from the replay
//                             of the record (claimRun); 404 unless <id> was
//                             issued to this account, 400 { code: "run_refused",
//                             verdict } when the replay refuses the run, 503
//                             { code: "busy" } when the verifier's queue is full
//   POST /api/blocks/lookup   body { schema, blocks: [{ id, hash? }] } (at most
//                             LIMITS.lookupBlocks) -> { blocks, missing }: the
//                             current copy of each block the client lacks or
//                             holds with another hash, and the ids the server
//                             doesn't have; 400 { code: "bad_schema" } for a
//                             schema other than the server's
//   POST /api/blocks          body { blocks: CachedBlock[] } -> { stored: ids },
//                             each now its block's current copy; 400 bad_schema
//                             or { code: "bad_block", block, error } (not the
//                             shape of a block from Overpass, or not hashing
//                             to its hash: server/blocks.ts), 403
//                             { code: "not_in_match", blocks } for blocks outside
//                             the play area of every unclaimed match issued to
//                             this account (nothing is stored then)
//
// Every route but /api/accounts: header Authorization: Bearer <token>, an
// unknown or expired session answers 401.
// Every route: a body over its size limit answers 413 { code: "too_large" }
// (from Content-Length, or as soon as a streamed body passes it), and past
// a rate limit (account creation per client IP; issues, claims, block
// lookups and block uploads per account) 429 { code: "rate_limited",
// retryAfter } with a Retry-After header, in seconds. The limits are LIMITS unless ApiOptions.limits says.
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
import type { LatLon, MatchSummary, Tier } from "../src/profile/types";
import { blocksForDisc } from "../src/map/blocks";
import { SCHEMA_VERSION, type CachedBlock } from "../src/map/cache";
import { BLOCK_MARGIN_M } from "../src/map/chunks";
import { DEFAULT_COVERAGE_SLACK_M, LOOKUP_BLOCKS } from "../src/map/loader";
import { buildShell, shellRingRadii, type ShellJson } from "../src/stream";
import { buildSummary, type MatchContext, type MatchSnapshot } from "../src/ui/profilematch";
import { BadBlock, checkBlock, type BlockLimits } from "./blocks";
import { createGuest, currentBlocks, endSessions, issueMatch, issuedTo, sessionOf, sessionsOf, SqliteProfileBackend, storeBlocks, storeChunks, storedRun, storeRun, unclaimedCentres } from "./db";
import { Verifier, type Verdict, type VerifyJob } from "./verifier";

/// The server's limits (DECISIONS.md, "Rate and size limits").
export const LIMITS = {
  /// Accounts one client IP may create per window.
  accountsPerIp: 20,
  /// Matches one account may be issued per window.
  issuesPerAccount: 60,
  /// Claims one account may send per window.
  claimsPerAccount: 60,
  /// Block lookups one account may send per window (one per map load).
  lookupsPerAccount: 600,
  /// Block uploads one account may send per window (one per Overpass
  /// batch of 6 blocks: about 25 for a whole map nobody cached yet).
  uploadsPerAccount: 1500,
  /// The rate limits' window: fixed, aligned on the clock.
  windowMs: 3_600_000,
  /// Largest body of any request but a claim.
  bodyBytes: 64 * 1024,
  /// Largest claim body: the run record and its map chunks.
  claimBodyBytes: 16 * 1024 * 1024,
  /// Largest block upload: a dense block alone passes 64 KiB, so the client
  /// batches its uploads under this.
  blockBodyBytes: 4 * 1024 * 1024,
  /// Block ids one lookup may ask for (a whole streamed match is about 130;
  /// the map loader splits its lookups by it).
  lookupBlocks: LOOKUP_BLOCKS,
  /// Buildings one uploaded block may hold (the densest Marais block holds
  /// 116).
  blockBuildings: 5000,
  /// Vertices of one building ring, bridge or barrier line in an uploaded
  /// block: one OSM way, which OpenStreetMap caps at 2000 nodes.
  wayVertices: 2000,
  /// Largest floor count of a building in an uploaded block.
  maxFloors: 1000,
};

/// The built-in levels, by the name their records' shells carry: a run on
/// one replays on the server's own copy, and is issued at its centre.
const LEVELS = new Map([marais, suburb].map((l) => [l.name, { json: JSON.stringify(l), center: { lat: l.center_lat, lon: l.center_lon } }]));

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
  /// Overrides of LIMITS.
  limits?: Partial<typeof LIMITS>;
  /// Where the request log's JSON lines go (default console.log).
  log?: (line: string) => void;
}

/// The account a request was made for, once known: the request log's.
export const accountOfRequest = new WeakMap<http.IncomingMessage, string>();

/// This window's request counts per key, per server (its options).
const counts = new WeakMap<ApiOptions, { window: number; n: Map<string, number> }>();

/// Count one request under `key`: past `max` this window, answer 429 and true.
function limited(o: ApiOptions, res: http.ServerResponse, key: string, max: number): boolean {
  const w = { ...LIMITS, ...o.limits }.windowMs;
  const now = (o.now ?? Date.now)();
  const window = Math.floor(now / w);
  let c = counts.get(o);
  if (c?.window !== window) counts.set(o, (c = { window, n: new Map() }));
  const n = (c.n.get(key) ?? 0) + 1;
  c.n.set(key, n);
  if (n <= max) return false;
  const wait = Math.ceil(((window + 1) * w - now) / 1000);
  res.setHeader("Retry-After", wait);
  json(res, 429, { error: `Too many requests: try again in ${Math.ceil(wait / 60)} min.`, code: "rate_limited", retryAfter: wait });
  return true;
}

/// The client's IP: the last X-Forwarded-For entry, the one Traefik adds.
function clientIp(req: http.IncomingMessage): string {
  return (req.headers["x-forwarded-for"] as string | undefined)?.split(",").at(-1)?.trim() || (req.socket.remoteAddress ?? "");
}

class TooLarge extends Error {}

function tooLarge(res: http.ServerResponse, max: number) {
  // Close the connection rather than read the rest of the body.
  res.setHeader("Connection", "close");
  json(res, 413, { error: `The request is larger than ${max} bytes.`, code: "too_large" });
}

export function json(res: http.ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify(body ?? null));
}

/// The body as JSON; TooLarge as soon as it passes `max` bytes, the rest unread.
async function readJson(req: http.IncomingMessage, max: number): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  // Not destroyed on a throw: the socket must still carry the 413.
  for await (const c of req.iterator({ destroyOnReturn: false })) {
    size += (c as Buffer).length;
    if (size > max) throw new TooLarge();
    chunks.push(c as Buffer);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8") || "null");
}

/// Answer an /api/ request other than /api/health; false when no route matches.
export async function handleApi(o: ApiOptions, req: http.IncomingMessage, res: http.ServerResponse, path: string): Promise<boolean> {
  o.verifier ??= new Verifier();
  const clock: Clock = { now: o.now ?? Date.now, utcOffsetMinutes: () => 0 };
  const open = (account: string, seed?: bigint) => LocalProfileService.open({ backend: new SqliteProfileBackend(o.db, account), clock, seed });
  const me = path === "/api/me" || path === "/api/me/sign-out" || path === "/api/me/sign-out-everywhere";
  if (req.method !== (path === "/api/me" ? "GET" : "POST")) return false;
  const limits = { ...LIMITS, ...o.limits };
  const claimId = /^\/api\/matches\/([^/]+)\/claim$/.exec(path)?.[1];
  const blocks = path === "/api/blocks" || path === "/api/blocks/lookup";
  const maxBody = claimId !== undefined ? limits.claimBodyBytes : path === "/api/blocks" ? limits.blockBodyBytes : limits.bodyBytes;
  if (Number(req.headers["content-length"] ?? 0) > maxBody) {
    tooLarge(res, maxBody);
    return true;
  }
  if (path === "/api/accounts") {
    if (limited(o, res, `ip ${clientIp(req)}`, limits.accountsPerIp)) return true;
    const { id, token } = createGuest(o.db, clock.now(), req.headers["user-agent"] ?? null);
    accountOfRequest.set(req, id);
    await open(id, o.seed?.()); // the new profile: the starter deck and the crate RNG's seed
    json(res, 201, { token });
    return true;
  }
  const method = path.startsWith("/api/rpc/") ? path.slice("/api/rpc/".length) : null;
  if (method !== null ? !RPC_METHODS.has(method) : path !== "/api/matches" && claimId === undefined && !me && !blocks) return false;
  const token = /^Bearer (\S+)$/.exec(req.headers.authorization ?? "")?.[1];
  const session = token ? sessionOf(o.db, token, clock.now()) : null;
  if (!session) {
    json(res, 401, { error: "unknown, expired or missing token" });
    return true;
  }
  const account = session.userId;
  accountOfRequest.set(req, account);
  if (path === "/api/me") {
    const sessions = sessionsOf(o.db, account).map((s) => ({ ...s, current: s.id === session.id }));
    json(res, 200, { registered: false, displayName: null, methods: { passkeys: 0, password: false, google: false, twoFactor: false }, sessions });
    return true;
  }
  if (me) {
    if (path === "/api/me/sign-out") endSessions(o.db, "id", session.id);
    else endSessions(o.db, "userId", account);
    json(res, 200, { ok: true });
    return true;
  }
  if (method === null) {
    const [kind, max] =
      path === "/api/blocks/lookup" ? ["lookup", limits.lookupsPerAccount] : path === "/api/blocks" ? ["upload", limits.uploadsPerAccount] : claimId === undefined ? ["issue", limits.issuesPerAccount] : ["claim", limits.claimsPerAccount];
    if (limited(o, res, `${kind} ${account}`, max)) return true;
  }
  let args: unknown;
  try {
    args = await readJson(req, maxBody);
  } catch (e) {
    if (e instanceof TooLarge) {
      tooLarge(res, maxBody);
      return true;
    }
    args = null;
  }
  try {
    if (method === null) {
      const body = (args ?? {}) as Record<string, unknown>;
      if (path === "/api/blocks/lookup") lookupBlocks(o, res, body, limits.lookupBlocks);
      else if (path === "/api/blocks") uploadBlocks(o, res, account, body, limits);
      else if (claimId === undefined) await issue(o, res, await open(account), account, body);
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
/// unlocked, the place a built-in level or a valid centre; the server picks
/// the seed and stores what it handed out, with the match's centre.
async function issue(o: ApiOptions, res: http.ServerResponse, service: LocalProfileService, account: string, body: Record<string, unknown>) {
  const { deck, tier, level, center: c } = body as { deck: unknown; tier: Tier; level?: unknown; center?: { lat?: unknown; lon?: unknown } | null };
  if (!Array.isArray(deck) || !deck.every((id) => typeof id === "string")) return json(res, 400, { error: "deck must be a list of card instance ids" });
  let center: LatLon;
  if (level !== undefined) {
    const l = LEVELS.get(level as string);
    if (!l) return json(res, 400, { error: `no built-in level ${JSON.stringify(level)}` });
    center = l.center;
  } else {
    // A streamed match: its centre as the browser's shell has it (buildShell rounds and checks it).
    let shell: ShellJson | null = null;
    try {
      if (typeof c?.lat === "number" && typeof c.lon === "number") shell = buildShell(c.lat, c.lon);
    } catch {}
    if (!shell) return json(res, 400, { error: "a streamed match needs its centre: center { lat, lon }, a latitude and a longitude" });
    center = { lat: shell.center_lat, lon: shell.center_lon };
  }
  if (!(await service.tiers()).unlocked.includes(tier)) throw new ProfileError("tier_locked", `${String(tier)} is locked`);
  const problems = await service.checkDeck(deck);
  if (problems.length) return json(res, 400, { error: `the deck is not legal: ${JSON.stringify(problems)}`, code: "illegal_deck", problems });
  const cardOf = new Map((await service.listCards()).map((c) => [c.instanceId, c.cardId]));
  const m = { seed: (o.matchSeed ?? randomSeed)().toString(), deck: deck.map((id) => cardOf.get(id)!), populationMultiplier: populationMultiplier(await service.difficulty(tier)) };
  json(res, 201, issueMatch(o.db, account, m, tier, center, (o.now ?? Date.now)()));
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
    let verdict: Verdict = { ok: false, error: { error: "unknown_level", message: `no built-in level ${JSON.stringify(shell?.name)}` } };
    if (shell?.center_lat !== issued.center.lat || shell?.center_lon !== issued.center.lon) {
      verdict = { ok: false, error: { error: "wrong_centre", message: "the run was not played where the match was issued" } };
    } else if (!streamed) {
      const level = LEVELS.get(shell.name ?? "");
      if (level) job = { record, level: level.json, expected };
    } else {
      // The shell is the server's, for the issued centre; the chunks are
      // the client's (DECISIONS.md, "Verified claims").
      job = { record, shell: JSON.stringify(buildShell(issued.center.lat, issued.center.lon)), chunks: `[${chunks.join(",")}]`, expected };
    }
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

/// The server's current copy of each asked block the client lacks or holds
/// with another hash, and the ids it doesn't have.
function lookupBlocks(o: ApiOptions, res: http.ServerResponse, body: Record<string, unknown>, max: number) {
  const { schema, blocks } = body as { schema?: unknown; blocks?: { id?: unknown; hash?: unknown }[] };
  if (schema !== SCHEMA_VERSION) return json(res, 400, { error: `unknown map schema ${JSON.stringify(schema)} (the server's is ${SCHEMA_VERSION})`, code: "bad_schema" });
  if (!Array.isArray(blocks) || !blocks.every((b) => Number.isSafeInteger(b?.id))) return json(res, 400, { error: "blocks must be a list of { id, hash }" });
  if (blocks.length > max) return json(res, 400, { error: `at most ${max} blocks per lookup`, code: "too_many" });
  const current = currentBlocks(o.db, schema, blocks.map((b) => b.id as number));
  const found: string[] = [];
  const missing: number[] = [];
  for (const b of blocks) {
    const c = current.get(b.id as number);
    if (!c) missing.push(b.id as number);
    else if (c.hash !== b.hash) found.push(c.block);
  }
  // The stored JSON as it is, not parsed and written again.
  res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(`{"blocks":[${found.join(",")}],"missing":${JSON.stringify(missing)}}`);
}

/// The blocks of a match's play area at `c`: those its map loader loads
/// (touching the wave-8 disc, plus the block margin and the coverage slack).
function playArea(c: LatLon): number[] {
  return blocksForDisc(c.lat, c.lon, shellRingRadii(buildShell(c.lat, c.lon)).at(-1)! + BLOCK_MARGIN_M + DEFAULT_COVERAGE_SLACK_M);
}

/// Store uploaded blocks, each as its block's current copy: only blocks of
/// the server's schema passing `checkBlock`, inside the play area of a match
/// issued to this account and not claimed yet. One refused block refuses
/// the whole upload.
function uploadBlocks(o: ApiOptions, res: http.ServerResponse, account: string, body: Record<string, unknown>, limits: BlockLimits) {
  const blocks = body.blocks as Partial<Record<keyof CachedBlock, unknown>>[] | undefined;
  if (!Array.isArray(blocks) || !blocks.length) return json(res, 400, { error: "blocks must be a list of blocks" });
  const rows: { schema: number; id: number; hash: string; json: string }[] = [];
  for (const b of blocks) {
    if (b?.schema !== SCHEMA_VERSION) return json(res, 400, { error: `unknown map schema ${JSON.stringify(b?.schema)} (the server's is ${SCHEMA_VERSION})`, code: "bad_schema" });
    let block: CachedBlock;
    try {
      // Kept as the browser's cache makes it: known fields only, the hash recomputed.
      block = checkBlock(b, limits);
    } catch (e) {
      if (!(e instanceof BadBlock)) throw e;
      return json(res, 400, { error: `block ${JSON.stringify(b.id)}: ${e.message}`, code: "bad_block", block: b.id });
    }
    rows.push({ schema: block.schema, id: block.id, hash: block.hash, json: JSON.stringify(block) });
  }
  const centres = new Map(unclaimedCentres(o.db, account).map((c) => [`${c.lat},${c.lon}`, c]));
  const area = new Set([...centres.values()].flatMap(playArea));
  const outside = rows.filter((r) => !area.has(r.id)).map((r) => r.id);
  if (outside.length) return json(res, 403, { error: "blocks may only be uploaded for the play area of an unclaimed match issued to this account", code: "not_in_match", blocks: outside });
  storeBlocks(o.db, account, rows, (o.now ?? Date.now)());
  json(res, 200, { stored: rows.map((r) => r.id) });
}
