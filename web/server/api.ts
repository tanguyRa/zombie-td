// The profile API: guest users with one session per browser, and one RPC
// route onto each user's `LocalProfileService`, stored in SQLite (db.ts).
// The browser's side is src/profile/remote.ts.
//
//   POST /api/accounts        -> { token }   (no auth): a new guest user
//                             and its first session
//   GET  /api/me              -> the user, its sign-in methods and its
//                             sessions (the current one marked)
//   POST /api/me              body { displayName } -> renames a registered
//                             user (403 registration_required for a guest)
//   DELETE /api/me            body { displayName: the user's, as typed to
//                             confirm } -> deletes the registered user and its
//                             game rows (db.ts deleteUser); 403
//                             registration_required for a guest, 403
//                             reauth_required unless this session was created
//                             in the last LIMITS.reauthMs, 400 wrong_name
//   POST /api/me/passkeys/<id>/rename  body { name }
//   POST /api/me/passkeys/<id>/remove  refused (400 last_method) for the
//                             user's last way to sign in
//   POST /api/auth/passkey/register/options  body { displayName } (a guest
//                             registering; nothing once registered: another
//                             passkey) -> { challengeId, options }
//   POST /api/auth/passkey/register/verify   body { challengeId, response }
//                             -> stores the passkey; a guest is registered
//   POST /api/auth/passkey/login/options  (no auth) -> { challengeId, options }
//   POST /api/auth/passkey/login/verify   (no auth) body { challengeId,
//                             response } -> { token, displayName }: a new
//                             session of the passkey's user, or 400
//                             passkey_refused
//   POST /api/auth/password/set  body { email, password, currentPassword
//                             (once one is set), displayName (a guest
//                             registering) } -> sets the sign-in email and
//                             password; 400 email_taken, bad_email,
//                             bad_password, or password_refused (the current
//                             password is wrong)
//   POST /api/auth/password/login  (no auth) body { email, password, otp
//                             (an authenticator or backup code) } -> { token,
//                             displayName }: a new session, or 400
//                             password_refused (wrong password or unknown
//                             email); with an authenticator on, a right
//                             password without otp answers
//                             { twoFactorRequired: true } (no session), and a
//                             wrong otp 400 code_refused
//   POST /api/auth/totp/setup  -> { secret, uri }: a new authenticator
//                             secret, not on yet (DECISIONS.md,
//                             "Authenticator codes"); 400 no_password,
//                             two_factor_on
//   POST /api/auth/totp/enable  body { code } -> { backupCodes }: turned on
//   POST /api/auth/totp/backup-codes  body { code } -> { backupCodes }: new ones
//   POST /api/auth/totp/disable  body { code } -> turned off
//                             (the last three: 400 code_refused, and 429
//                             two_factor_locked after LIMITS.twoFactorFails
//                             wrong codes in a row; off without AUTH_SECRET)
//   POST /api/me/password/remove  refused (400 last_method) for the user's
//                             last way to sign in
//   POST /api/auth/google/start  -> { url }: Google's sign-in page, for this
//                             session (DECISIONS.md, "Sign in with Google")
//   GET  /api/auth/google/callback?code&state  (no auth: Google sends the
//                             browser back here) -> a page that hands the
//                             game { code, state } through localStorage
//                             (GOOGLE_RESULT_KEY) and goes to /
//   POST /api/auth/google/finish  body { code, state } -> { token,
//                             displayName } (a new session of the user linked
//                             to that Google account) or { linked: true },
//                             only for the session that started it; else 400
//                             google_refused
//   POST /api/me/google/unlink  refused (400 last_method) for the user's
//                             last way to sign in
//   POST /api/me/merge        body { guestToken } -> merges that guest's
//                             profile into this user's and deletes the guest
//                             (400 bad_guest unless it is another live guest's
//                             session token)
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
//   POST /api/matches/<id>/claim  body { summary, runRecord, blocks: the
//                             version ({ id, hash }) of each block the record
//                             lists, for a streamed run } -> MatchClaim &
//                             { summary }: paid from the replay of the record
//                             on those versions (claimRun); 404 unless <id> was
//                             issued to this account, 400 { code: "bad_blocks" }
//                             when the ids aren't the record's, 400 { code:
//                             "unknown_block", blocks: ids } for versions the
//                             server doesn't have (nothing judged: upload them
//                             and claim again), 400 { code: "run_refused",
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
// Every route but /api/accounts, the passkey and password sign-ins and
// Google's callback: header
// Authorization: Bearer <token>, an unknown or expired session answers 401.
// Every route: a body over its size limit answers 413 { code: "too_large" }
// (from Content-Length, or as soon as a streamed body passes it), and past
// a rate limit (account creation per client IP; issues, claims, block
// lookups, block uploads and guest merges per account; failed passkey
// sign-ins per user and per client IP; failed password sign-ins per email
// and per client IP) 429 { code: "rate_limited", retryAfter } with a
// Retry-After header, in seconds. The limits are LIMITS unless
// ApiOptions.limits says.
import { createHash, randomBytes } from "node:crypto";
import type http from "node:http";
import type { DatabaseSync } from "node:sqlite";
import { generateAuthenticationOptions, generateRegistrationOptions, verifyAuthenticationResponse, verifyRegistrationResponse } from "@simplewebauthn/server";
import marais from "../../levels/paris-marais.json";
import suburb from "../../levels/suburb.json";
import { populationMultiplier } from "../src/profile/data";
import { randomSeed } from "../src/profile/pcg32";
import { DISPLAY_NAME, GOOGLE_RESULT_KEY, RPC_METHODS, type GoogleResult } from "../src/profile/remote";
import type { Clock } from "../src/profile/rewards";
import { LocalProfileService } from "../src/profile/service";
import { ProfileError } from "../src/profile/store";
import type { LatLon, MatchSummary, Tier } from "../src/profile/types";
import { blockRowCol, blocksForDisc } from "../src/map/blocks";
import { makeCachedBlock, SCHEMA_VERSION, type BlockVersion, type CachedBlock } from "../src/map/cache";
import { BLOCK_MARGIN_M, projectBlock } from "../src/map/chunks";
import { DEFAULT_COVERAGE_SLACK_M, LOOKUP_BLOCKS } from "../src/map/loader";
import { buildShell, shellRingRadii, type ShellJson } from "../src/stream";
import { buildSummary, type MatchContext, type MatchSnapshot } from "../src/ui/profilematch";
import { BadBlock, checkBlock, type BlockLimits } from "./blocks";
import {
  addPasskey,
  blockVersions,
  createGuest,
  createSession,
  currentBlocks,
  deleteUser,
  endSessions,
  googleUser,
  issuedTo,
  issueMatch,
  linkGoogle,
  mergeGuest,
  passkeyByCredential,
  passkeysOf,
  passkeyUsed,
  passwordOf,
  putChallenge,
  putTwoFactor,
  putVerification,
  removePasskey,
  removePassword,
  renamePasskey,
  sessionOf,
  sessionsOf,
  setDisplayName,
  setPassword,
  SqliteProfileBackend,
  storeBlocks,
  storedRun,
  storeRun,
  takeChallenge,
  takeVerification,
  twoFactorOf,
  unclaimedCentres,
  unlinkGoogle,
  updateTwoFactor,
  userOf,
  type User,
} from "./db";
import { hashPassword, verifyPassword } from "./password";
import { base32, checkTotp, open as unseal, seal } from "./totp";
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
  /// Largest claim body: the run record and its block versions.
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
  /// Failed passkey sign-ins per user (the credential's) per window.
  passkeyFailsPerUser: 10,
  /// Failed passkey sign-ins per client IP per window.
  passkeyFailsPerIp: 50,
  /// Failed password sign-ins per email (known or not) per window.
  passwordFailsPerEmail: 10,
  /// Failed password sign-ins per client IP per window.
  passwordFailsPerIp: 50,
  /// Deleting an account needs a session at most this old (ms).
  reauthMs: 5 * 60_000,
  /// Guests one user may merge into its profile per window.
  mergesPerUser: 5,
  /// Wrong authenticator or backup codes in a row that lock a user's code
  /// check (DECISIONS.md, "Authenticator codes").
  twoFactorFails: 5,
  /// How long that lock lasts (ms).
  twoFactorLockMs: 15 * 60_000,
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
  /// Sign in with Google (GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET); off
  /// without it. `tokenUrl` is Google's token endpoint unless a test fakes it.
  google?: { clientId: string; clientSecret: string; tokenUrl?: string };
  /// AUTH_SECRET: authenticator codes are sealed under it; off without it.
  authSecret?: string;
}

/// Google's OAuth endpoints (authorization code with PKCE).
const GOOGLE_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
/// How long a Google sign-in may take, from start to callback.
const GOOGLE_STATE_MS = 10 * 60_000;

/// The account a request was made for, once known: the request log's.
export const accountOfRequest = new WeakMap<http.IncomingMessage, string>();

/// This window's request counts per key, per server (its options).
const counts = new WeakMap<ApiOptions, { window: number; n: Map<string, number> }>();

/// Add `add` to this window's count under `key`: the count, and the
/// seconds left in the window.
function tally(o: ApiOptions, key: string, add: number): { n: number; wait: number } {
  const w = { ...LIMITS, ...o.limits }.windowMs;
  const now = (o.now ?? Date.now)();
  const window = Math.floor(now / w);
  let c = counts.get(o);
  if (c?.window !== window) counts.set(o, (c = { window, n: new Map() }));
  const n = (c.n.get(key) ?? 0) + add;
  c.n.set(key, n);
  return { n, wait: Math.ceil(((window + 1) * w - now) / 1000) };
}

function rateLimited(res: http.ServerResponse, wait: number) {
  res.setHeader("Retry-After", wait);
  json(res, 429, { error: `Too many requests: try again in ${Math.ceil(wait / 60)} min.`, code: "rate_limited", retryAfter: wait });
}

/// Count one request under `key`: past `max` this window, answer 429 and true.
function limited(o: ApiOptions, res: http.ServerResponse, key: string, max: number): boolean {
  const { n, wait } = tally(o, key, 1);
  if (n <= max) return false;
  rateLimited(res, wait);
  return true;
}

/// Whether this window's failures under `key` reached `max` (then answered
/// 429): checked before a sign-in is verified, so only failures count.
function failedTooOften(o: ApiOptions, res: http.ServerResponse, key: string, max: number): boolean {
  const { n, wait } = tally(o, key, 0);
  if (n >= max) rateLimited(res, wait);
  return n >= max;
}

/// A refusal of an auth route: answered as `status` { error, code }.
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/// The gate of the routes only a registered user may use (the market's,
/// later): a guest is refused with 403 registration_required.
export function requireRegistered(user: User): void {
  if (user.isAnonymous) throw new ApiError(403, "registration_required", "Create an account first: guests can't do this.");
}

function checkDisplayName(name: unknown): string {
  if (typeof name !== "string" || !DISPLAY_NAME.test(name)) throw new ApiError(400, "bad_name", "A name is 3 to 20 letters, digits, _ and -.");
  return name;
}

const nameTaken = () => new ApiError(400, "name_taken", "That name is taken: pick another.");
const refused = () => new ApiError(400, "passkey_refused", "That passkey could not sign you in.");
const passwordRefused = () => new ApiError(400, "password_refused", "Wrong email or password.");

/// An email as it is stored: trimmed and lowercased.
function checkEmail(email: unknown): string {
  const e = typeof email === "string" ? email.trim().toLowerCase() : "";
  if (!/^[^\s@]+@[^\s@]+$/.test(e) || e.length > 254) throw new ApiError(400, "bad_email", "That is not an email address.");
  return e;
}

/// Run on an unknown email, so it takes as long as a wrong password.
const NO_HASH = `${"0".repeat(32)}:${"0".repeat(128)}`;

/// The relying party: the page's host (the Host header, which Traefik
/// keeps) and the origin the browser signs.
function relyingParty(req: http.IncomingMessage): { rpID: string; origin: string } {
  const proto = (req.headers["x-forwarded-proto"] as string | undefined)?.split(",")[0].trim() || "http";
  const origin = `${proto}://${req.headers.host ?? "localhost"}`;
  return { rpID: new URL(origin).hostname, origin };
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
  const passkeyRoute = /^\/api\/me\/passkeys\/([^/]+)\/(rename|remove)$/.exec(path);
  const removePasswordRoute = path === "/api/me/password/remove";
  const merge = path === "/api/me/merge";
  const me = path === "/api/me" || merge || path === "/api/me/sign-out" || path === "/api/me/sign-out-everywhere" || path === "/api/me/google/unlink" || passkeyRoute !== null || removePasswordRoute;
  const register = path === "/api/auth/passkey/register/options" || path === "/api/auth/passkey/register/verify" || path === "/api/auth/password/set";
  const login = path === "/api/auth/passkey/login/options" || path === "/api/auth/passkey/login/verify" || path === "/api/auth/password/login";
  const callback = path === "/api/auth/google/callback";
  const totp = o.authSecret ? /^\/api\/auth\/totp\/(setup|enable|disable|backup-codes)$/.exec(path)?.[1] : undefined;
  if (req.method !== "POST" && !((req.method === "GET" || req.method === "DELETE") && path === "/api/me") && !(req.method === "GET" && callback)) return false;
  if (callback) {
    if (!o.google) return false;
    googleCallback(req, res);
    return true;
  }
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
  if (method !== null ? !RPC_METHODS.has(method) : path !== "/api/matches" && claimId === undefined && !me && !blocks && !register && !login && !totp && !((path === "/api/auth/google/start" || path === "/api/auth/google/finish") && o.google)) return false;
  const body = async () => {
    try {
      return ((await readJson(req, maxBody)) ?? {}) as Record<string, unknown>;
    } catch (e) {
      if (e instanceof TooLarge) throw e;
      return {};
    }
  };
  if (login) {
    try {
      if (path === "/api/auth/password/login") await passwordLogin(o, req, res, await body());
      else await passkeyLogin(o, req, res, path.endsWith("/options"), await body());
    } catch (e) {
      answerError(res, e, maxBody);
    }
    return true;
  }
  const token = /^Bearer (\S+)$/.exec(req.headers.authorization ?? "")?.[1];
  const session = token ? sessionOf(o.db, token, clock.now()) : null;
  if (!session) {
    json(res, 401, { error: "unknown, expired or missing token" });
    return true;
  }
  const account = session.userId;
  accountOfRequest.set(req, account);
  if (path === "/api/me" && req.method === "GET") {
    const user = userOf(o.db, account);
    const sessions = sessionsOf(o.db, account).map((s) => ({ ...s, current: s.id === session.id }));
    const passkeys = passkeysOf(o.db, account).map((p) => ({ id: p.id, name: p.name, createdAt: p.createdAt, synced: p.backedUp === 1 }));
    const email = passwordOf(o.db, "id", account)?.email ?? null;
    const google = o.db.prepare(`SELECT 1 FROM "account" WHERE providerId = 'google' AND userId = ?`).get(account) !== undefined;
    json(res, 200, {
      registered: !user.isAnonymous,
      displayName: user.displayUsername,
      name: user.name,
      email,
      googleSignIn: !!o.google,
      twoFactorOffered: !!o.authSecret,
      methods: { passkeys, password: email !== null, google, twoFactor: user.twoFactorEnabled === 1 },
      sessions,
    });
    return true;
  }
  if (register || path === "/api/me" || passkeyRoute || removePasswordRoute || merge || totp) {
    try {
      const user = userOf(o.db, account);
      const b = await body();
      const now = clock.now();
      if (merge) {
        if (limited(o, res, `merge ${account}`, limits.mergesPerUser)) return true;
        // Another live guest's session: never a registered user's, nor this user's own.
        const guest = typeof b.guestToken === "string" ? sessionOf(o.db, b.guestToken, now) : null;
        if (!guest || guest.userId === account || !userOf(o.db, guest.userId).isAnonymous) throw new ApiError(400, "bad_guest", "That is not another guest's recovery code.");
        await open(account);
        await open(guest.userId); // both profiles exist and are on the current schema
        mergeGuest(o.db, account, guest.userId);
        json(res, 200, { ok: true });
      } else if (totp) authenticatorRoute(o, o.authSecret!, res, user, totp, b);
      else if (path === "/api/auth/password/set") await setPasswordRoute(o, res, user, b);
      else if (register) await passkeyRegister(o, req, res, user, path.endsWith("/options"), b);
      else if (removePasswordRoute) {
        const r = removePassword(o.db, account);
        if (r === "unknown") throw new ApiError(404, "no_password", "There is no password to remove.");
        if (r === "last") throw new ApiError(400, "last_method", "This is your last way to sign in: add a passkey before you remove your password.");
        json(res, 200, { ok: true });
      } else if (req.method === "DELETE") {
        requireRegistered(user);
        if (now - Date.parse(session.createdAt) > limits.reauthMs) throw new ApiError(403, "reauth_required", "Sign in again to delete your account.");
        if (b.displayName !== user.displayUsername) throw new ApiError(400, "wrong_name", "Type your display name to delete your account.");
        deleteUser(o.db, account);
        json(res, 200, { ok: true });
      } else if (path === "/api/me") {
        requireRegistered(user);
        if (!setDisplayName(o.db, account, checkDisplayName(b.displayName), now)) throw nameTaken();
        json(res, 200, { ok: true });
      } else if (passkeyRoute![2] === "rename") {
        const name = typeof b.name === "string" ? b.name.trim() : "";
        if (!name || name.length > 40) throw new ApiError(400, "bad_name", "A passkey's name is 1 to 40 characters.");
        if (!renamePasskey(o.db, account, passkeyRoute![1], name)) throw new ApiError(404, "unknown_passkey", "No such passkey.");
        json(res, 200, { ok: true });
      } else {
        const r = removePasskey(o.db, account, passkeyRoute![1]);
        if (r === "unknown") throw new ApiError(404, "unknown_passkey", "No such passkey.");
        if (r === "last") throw new ApiError(400, "last_method", "This is your last way to sign in: add another passkey before you remove this one.");
        json(res, 200, { ok: true });
      }
    } catch (e) {
      return answerError(res, e, maxBody);
    }
    return true;
  }
  if (path === "/api/auth/google/start") {
    json(res, 200, { url: googleStart(o, o.google!, req, session.id) });
    return true;
  }
  if (path === "/api/auth/google/finish") {
    try {
      const r = await googleFinish(o, o.google!, req, session, await body());
      json(res, r ? 200 : 400, r ?? { error: "Google could not sign you in.", code: "google_refused" });
    } catch (e) {
      answerError(res, e, maxBody);
    }
    return true;
  }
  if (path === "/api/me/google/unlink") {
    const r = unlinkGoogle(o.db, account);
    if (r === "removed") json(res, 200, { ok: true });
    else if (r === "unknown") json(res, 404, { error: "Google is not linked.", code: "unknown_method" });
    else json(res, 400, { error: "This is your last way to sign in: add a passkey or a password before you unlink Google.", code: "last_method" });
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

/// An ApiError or a too-large body, answered; anything else thrown on.
function answerError(res: http.ServerResponse, e: unknown, maxBody: number): true {
  if (e instanceof TooLarge) tooLarge(res, maxBody);
  else if (e instanceof ApiError) json(res, e.status, { error: e.message, code: e.code });
  else throw e;
  return true;
}

/// Register a passkey for `user` (DECISIONS.md, "Passkeys"): the options
/// (a guest names itself there), then the browser's answer, checked against
/// the challenge kept in "verification". A guest becomes registered with the
/// passkey; a registered user adds one.
async function passkeyRegister(o: ApiOptions, req: http.IncomingMessage, res: http.ServerResponse, user: User, options: boolean, b: Record<string, unknown>) {
  const now = (o.now ?? Date.now)();
  const { rpID, origin } = relyingParty(req);
  if (options) {
    const displayName = user.isAnonymous ? checkDisplayName(b.displayName) : null;
    if (displayName && o.db.prepare(`SELECT 1 FROM "user" WHERE username = ?`).get(displayName.toLowerCase())) throw nameTaken();
    const opts = await generateRegistrationOptions({
      rpName: "Zombie TD",
      rpID,
      userName: displayName ?? user.displayUsername ?? user.name,
      userID: new TextEncoder().encode(user.id),
      attestationType: "none",
      excludeCredentials: passkeysOf(o.db, user.id).map((p) => ({ id: p.credentialID, transports: p.transports?.split(",") })),
      authenticatorSelection: { residentKey: "required", userVerification: "preferred" },
    });
    return json(res, 200, { challengeId: putChallenge(o.db, { challenge: opts.challenge, userId: user.id, displayName }, now), options: opts });
  }
  const c = takeChallenge(o.db, String(b.challengeId), now);
  if (c?.userId !== user.id) throw refused();
  const v = await verifyRegistrationResponse({ response: b.response as never, expectedChallenge: c.challenge as string, expectedOrigin: origin, expectedRPID: rpID, requireUserVerification: false }).catch(() => null);
  if (!v?.verified) throw refused();
  const { credential, credentialDeviceType, credentialBackedUp, aaguid } = v.registrationInfo;
  const pk = {
    publicKey: Buffer.from(credential.publicKey).toString("base64url"),
    credentialID: credential.id,
    counter: credential.counter,
    deviceType: credentialDeviceType,
    backedUp: credentialBackedUp ? 1 : 0,
    transports: credential.transports?.join(",") ?? null,
    aaguid,
  };
  if (!addPasskey(o.db, user.id, pk, (c.displayName as string | null) ?? null, now)) throw nameTaken();
  json(res, 200, { ok: true });
}

/// Sign in with a passkey (discoverable: the browser picks the credential):
/// the options, then the browser's answer, which opens a new session of the
/// passkey's user. Failures count against the user and the client IP.
async function passkeyLogin(o: ApiOptions, req: http.IncomingMessage, res: http.ServerResponse, options: boolean, b: Record<string, unknown>) {
  const now = (o.now ?? Date.now)();
  const { rpID, origin } = relyingParty(req);
  if (options) {
    const opts = await generateAuthenticationOptions({ rpID, userVerification: "preferred" });
    return json(res, 200, { challengeId: putChallenge(o.db, { challenge: opts.challenge }, now), options: opts });
  }
  const limits = { ...LIMITS, ...o.limits };
  const ip = `passkey ip ${clientIp(req)}`;
  if (failedTooOften(o, res, ip, limits.passkeyFailsPerIp)) return;
  const c = takeChallenge(o.db, String(b.challengeId), now);
  const response = b.response as { id?: unknown } | undefined;
  const pk = typeof response?.id === "string" ? passkeyByCredential(o.db, response.id) : undefined;
  const user = pk && `passkey user ${pk.userId}`;
  if (user && failedTooOften(o, res, user, limits.passkeyFailsPerUser)) return;
  const v =
    c && !c.userId && pk
      ? await verifyAuthenticationResponse({
          response: response as never,
          expectedChallenge: c.challenge as string,
          expectedOrigin: origin,
          expectedRPID: rpID,
          credential: { id: pk.credentialID, publicKey: Buffer.from(pk.publicKey, "base64url"), counter: pk.counter, transports: pk.transports?.split(",") },
          requireUserVerification: false,
        }).catch(() => null)
      : null;
  if (!v?.verified) {
    tally(o, ip, 1);
    if (user) tally(o, user, 1);
    throw refused();
  }
  passkeyUsed(o.db, pk!.id, v.authenticationInfo.newCounter, v.authenticationInfo.credentialBackedUp);
  accountOfRequest.set(req, pk!.userId);
  json(res, 200, { token: createSession(o.db, pk!.userId, now, req.headers["user-agent"] ?? null), displayName: userOf(o.db, pk!.userId).displayUsername });
}

/// Set the user's sign-in email and password (DECISIONS.md, "Email and
/// password"): a guest registers with its display name; changing a password
/// asks for the current one, a failure counting against the stored email.
async function setPasswordRoute(o: ApiOptions, res: http.ServerResponse, user: User, b: Record<string, unknown>) {
  const email = checkEmail(b.email);
  if (typeof b.password !== "string" || b.password.length < 10) throw new ApiError(400, "bad_password", "A password is at least 10 characters.");
  const displayName = user.isAnonymous ? checkDisplayName(b.displayName) : null;
  const current = passwordOf(o.db, "id", user.id);
  if (current) {
    const key = `password email ${current.email}`;
    if (failedTooOften(o, res, key, { ...LIMITS, ...o.limits }.passwordFailsPerEmail)) return;
    if (!(await verifyPassword(current.hash, String(b.currentPassword ?? "")))) {
      tally(o, key, 1);
      throw passwordRefused();
    }
  }
  const r = setPassword(o.db, user.id, email, await hashPassword(b.password), displayName, (o.now ?? Date.now)());
  if (r === "email_taken") throw new ApiError(400, "email_taken", "That email is taken.");
  if (r === "name_taken") throw nameTaken();
  json(res, 200, { ok: true });
}

/// Sign in with an email and a password: a new session of its user. A wrong
/// password and an unknown email answer the same, after the same scrypt;
/// failures count against the email (known or not) and the client IP.
async function passwordLogin(o: ApiOptions, req: http.IncomingMessage, res: http.ServerResponse, b: Record<string, unknown>) {
  const limits = { ...LIMITS, ...o.limits };
  const email = typeof b.email === "string" ? b.email.trim().toLowerCase() : "";
  const keys: [string, number][] = [
    [`password ip ${clientIp(req)}`, limits.passwordFailsPerIp],
    [`password email ${email}`, limits.passwordFailsPerEmail],
  ];
  if (keys.some(([key, max]) => failedTooOften(o, res, key, max))) return;
  const found = passwordOf(o.db, "email", email);
  const ok = await verifyPassword(found?.hash ?? NO_HASH, String(b.password ?? ""));
  if (!found || !ok) {
    for (const [key] of keys) tally(o, key, 1);
    throw passwordRefused();
  }
  accountOfRequest.set(req, found.userId);
  const user = userOf(o.db, found.userId);
  if (user.twoFactorEnabled) {
    if (!b.otp) return json(res, 200, { twoFactorRequired: true });
    checkCode(o, user.id, b.otp);
  }
  json(res, 200, { token: createSession(o.db, found.userId, (o.now ?? Date.now)(), req.headers["user-agent"] ?? null), displayName: user.displayUsername });
}

const codeRefused = () => new ApiError(400, "code_refused", "Wrong code.");
const newBackupCodes = () => Array.from({ length: 10 }, () => randomBytes(5).toString("hex").replace(/^.{5}/, "$&-"));
const normCode = (c: string) => c.toLowerCase().replace(/[\s-]/g, "");

/// Check `code` against user `userId`'s authenticator (DECISIONS.md,
/// "Authenticator codes"): a code of its secret, or one of its backup codes,
/// then used up. A wrong one answers 400 code_refused; LIMITS.twoFactorFails
/// in a row lock the check for LIMITS.twoFactorLockMs (429
/// two_factor_locked), kept in the row so a restart keeps it.
function checkCode(o: ApiOptions, userId: string, code: unknown) {
  const limits = { ...LIMITS, ...o.limits };
  const now = (o.now ?? Date.now)();
  const row = twoFactorOf(o.db, userId);
  if (!row || !o.authSecret) throw codeRefused();
  const locked = row.lockedUntil ? Date.parse(row.lockedUntil) - now : 0;
  if (locked > 0) throw new ApiError(429, "two_factor_locked", `Too many wrong codes: try again in ${Math.ceil(locked / 60_000)} min.`);
  const typed = typeof code === "string" ? code : "";
  const codes = JSON.parse(unseal(o.authSecret, row.backupCodes)) as string[];
  const left = codes.filter((c) => normCode(c) !== normCode(typed));
  const ok = checkTotp(unseal(o.authSecret, row.secret), typed, now) || left.length < codes.length;
  const fails = ok ? 0 : (row.failedVerificationCount ?? 0) + 1;
  const lock = fails >= limits.twoFactorFails;
  updateTwoFactor(o.db, userId, {
    backupCodes: left.length < codes.length ? seal(o.authSecret, JSON.stringify(left)) : row.backupCodes,
    failedVerificationCount: lock ? 0 : fails,
    lockedUntil: lock ? new Date(now + limits.twoFactorLockMs).toISOString() : null,
  });
  if (!ok) throw codeRefused();
}

/// The authenticator routes of a user with a password (DECISIONS.md,
/// "Authenticator codes"): set up a secret (not on until a first code), turn
/// it on, regenerate the backup codes, turn it off; the last three need a
/// current code.
function authenticatorRoute(o: ApiOptions, authSecret: string, res: http.ServerResponse, user: User, route: string, b: Record<string, unknown>) {
  if (route === "setup") {
    if (!passwordOf(o.db, "id", user.id)) throw new ApiError(400, "no_password", "Set a password first: an authenticator app protects your password sign-in.");
    if (user.twoFactorEnabled) throw new ApiError(400, "two_factor_on", "Your authenticator app is already on.");
    const secret = base32(randomBytes(20));
    putTwoFactor(o.db, user.id, { secret: seal(authSecret, secret), backupCodes: seal(authSecret, "[]"), verified: false });
    const label = `${encodeURIComponent("Zombie TD")}:${encodeURIComponent(user.displayUsername ?? user.name)}`;
    return json(res, 200, { secret, uri: `otpauth://totp/${label}?secret=${secret}&issuer=${encodeURIComponent("Zombie TD")}` });
  }
  const row = twoFactorOf(o.db, user.id);
  if (route === "enable" && (!row || row.verified)) throw new ApiError(400, "no_setup", "Set up your authenticator app first.");
  if (route !== "enable" && !user.twoFactorEnabled) throw new ApiError(400, "two_factor_off", "Your authenticator app is off.");
  checkCode(o, user.id, b.code);
  if (route === "disable") {
    putTwoFactor(o.db, user.id, null);
    return json(res, 200, { ok: true });
  }
  const codes = newBackupCodes();
  const sealed = seal(authSecret, JSON.stringify(codes));
  if (route === "enable") putTwoFactor(o.db, user.id, { secret: row!.secret, backupCodes: sealed, verified: true });
  else updateTwoFactor(o.db, user.id, { backupCodes: sealed, failedVerificationCount: 0, lockedUntil: null });
  json(res, 200, { backupCodes: codes });
}

/// Start a Google sign-in for session `sessionId`: Google's URL, with a new
/// state and PKCE verifier kept in "verification" for GOOGLE_STATE_MS.
function googleStart(o: ApiOptions, g: NonNullable<ApiOptions["google"]>, req: http.IncomingMessage, sessionId: string): string {
  const state = randomBytes(32).toString("base64url");
  const verifier = randomBytes(32).toString("base64url");
  putVerification(o.db, `google-state:${state}`, { verifier, sessionId }, GOOGLE_STATE_MS, (o.now ?? Date.now)());
  const url = new URL(GOOGLE_AUTH_URL);
  url.search = new URLSearchParams({
    client_id: g.clientId,
    redirect_uri: `${relyingParty(req).origin}/api/auth/google/callback`,
    response_type: "code",
    scope: "openid email profile",
    state,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
    prompt: "select_account",
  }).toString();
  return url.href;
}

/// Google sends the browser back: a page that hands the game Google's code
/// and state through localStorage and goes to / by replacing itself, so
/// they leave the history. It judges nothing: the game finishes the sign-in
/// with its own bearer (`googleFinish`), so a Google URL started by another
/// session links nothing here (DECISIONS.md, "The game finishes a Google
/// sign-in").
function googleCallback(req: http.IncomingMessage, res: http.ServerResponse) {
  const q = new URLSearchParams((req.url ?? "").split("?")[1] ?? "");
  const result: GoogleResult = { code: q.get("code") ?? "", state: q.get("state") ?? "" };
  // JSON in a script: "<" escaped, so nothing closes the tag.
  const data = JSON.stringify(JSON.stringify(result)).replace(/</g, "\\u003c");
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" });
  res.end(`<!doctype html><meta charset="utf-8"><title>Zombie TD</title><script>localStorage.setItem(${JSON.stringify(GOOGLE_RESULT_KEY)}, ${data}); location.replace("/");</script>`);
}

/// The game, back from Google, for `session`: check the state is
/// that session's, swap the code for the ID token server-to-server, then
/// sign in to the user linked to that Google account, or link it to the
/// session's user. Never by email: a matching email signs no one in. Null
/// when refused.
async function googleFinish(o: ApiOptions, g: NonNullable<ApiOptions["google"]>, req: http.IncomingMessage, session: { id: string; userId: string }, b: Record<string, unknown>): Promise<{ token: string; displayName: string } | { linked: true } | null> {
  const now = (o.now ?? Date.now)();
  const s = takeVerification(o.db, `google-state:${typeof b.state === "string" ? b.state : ""}`, now);
  const code = typeof b.code === "string" ? b.code : "";
  if (!s || s.sessionId !== session.id || !code) return null;
  const r = await fetch(g.tokenUrl ?? GOOGLE_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ code, client_id: g.clientId, client_secret: g.clientSecret, redirect_uri: `${relyingParty(req).origin}/api/auth/google/callback`, grant_type: "authorization_code", code_verifier: String(s.verifier) }),
  }).catch(() => null);
  // Straight from Google's token endpoint over TLS, the ID token needs no
  // signature check (OIDC Core 3.1.3.7): its payload is read as it is.
  const idToken = r?.ok ? ((await r.json().catch(() => null)) as { id_token?: unknown } | null)?.id_token : undefined;
  let claims: { sub?: unknown; aud?: unknown; email?: unknown; email_verified?: unknown; name?: unknown } | null = null;
  try {
    claims = typeof idToken === "string" ? JSON.parse(Buffer.from(idToken.split(".")[1], "base64url").toString("utf8")) : null;
  } catch {}
  if (typeof claims?.sub !== "string" || !claims.sub || claims.aud !== g.clientId) return null;
  const userId = session.userId;
  const linked = googleUser(o.db, claims.sub);
  if (linked === userId) return { linked: true };
  if (linked) {
    const u = userOf(o.db, linked);
    return { token: createSession(o.db, linked, now, req.headers["user-agent"] ?? null), displayName: u.displayUsername ?? u.name };
  }
  linkGoogle(o.db, userId, { sub: claims.sub, email: typeof claims.email === "string" ? claims.email : undefined, email_verified: claims.email_verified === true, displayName: googleDisplayName(claims.name) }, now);
  return { linked: true };
}

/// A display name made of Google's name ("Émile Zola" -> "Emile_Zola"), or
/// null when nothing of it fits DISPLAY_NAME.
function googleDisplayName(name: unknown): string | null {
  if (typeof name !== "string") return null;
  const n = name.normalize("NFD").replace(/\p{M}/gu, "").trim().replace(/\s+/g, "_").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 20);
  return DISPLAY_NAME.test(n) ? n : null;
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
type Rec = { map?: { source?: string; snapshot_hash?: string; blocks?: unknown; shell?: { name?: string; center_lat?: number; center_lon?: number } } };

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
    let blocks: BlockVersion[] = [];
    let job: VerifyJob | null = null;
    let verdict: Verdict = { ok: false, error: { error: "unknown_level", message: `no built-in level ${JSON.stringify(shell?.name)}` } };
    if (shell?.center_lat !== issued.center.lat || shell?.center_lon !== issued.center.lon) {
      verdict = { ok: false, error: { error: "wrong_centre", message: "the run was not played where the match was issued" } };
    } else if (!streamed) {
      const level = LEVELS.get(shell.name ?? "");
      if (level) job = { record, level: level.json, expected };
    } else {
      // The shell is the server's, for the issued centre; the map is the
      // block versions the claim names, from the server's store, projected
      // on that centre: the replay's map hash refuses wrong versions.
      const named = body.blocks as BlockVersion[] | undefined;
      const ids = (l: unknown[]) => JSON.stringify([...l].sort());
      const wellFormed = Array.isArray(named) && named.every((b) => Number.isSafeInteger(b?.id) && typeof b.hash === "string");
      if (!wellFormed || !Array.isArray(rec?.map?.blocks) || ids(named.map((b) => b.id)) !== ids(rec.map.blocks)) {
        return json(res, 400, { error: "the claim must name one version { id, hash } of each block of the run record", code: "bad_blocks" });
      }
      const found = blockVersions(o.db, SCHEMA_VERSION, named);
      if ("missing" in found) return json(res, 400, { error: `the server doesn't have these blocks as the run was played on them: ${found.missing.join(", ")}`, code: "unknown_block", blocks: found.missing });
      blocks = named.map((b) => ({ id: b.id, hash: b.hash }));
      const chunks = found.blocks.map((b) => projectBlock(JSON.parse(b) as CachedBlock, issued.center));
      job = { record, shell: JSON.stringify(buildShell(issued.center.lat, issued.center.lon)), chunks: JSON.stringify(chunks), expected };
    }
    if (job) {
      const pending = o.verifier!.verify(job);
      if (!pending) return json(res, 503, { error: "The server is busy verifying other runs: try again in a few minutes.", code: "busy" });
      verdict = await pending;
    }
    if (verdict.ok && !verdict.summary.setup_checked) verdict = { ok: false, error: { error: "unchecked", message: "the setup was not checked against the issued match" } };
    storeRun(o.db, id, { record, mapHash: String(rec?.map?.snapshot_hash ?? ""), blocks, mapSchema: SCHEMA_VERSION }, verdict, (o.now ?? Date.now)());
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
