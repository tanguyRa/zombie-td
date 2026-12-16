// The profile kept on the server (web/server/): the same `ProfileService`,
// each method a POST to /api/rpc/<method> with its arguments as a JSON
// array, under the bearer token of this browser's session. The token is
// kept in localStorage; the first visit creates a guest user and its
// session, and signing out ends the session.
// A match is issued by the server (`issueMatch`: its id, seed, deck and
// multiplier, for the place it is played at), and `claimMatch` claims an issued match
// (POST /api/matches/<id>/claim, naming the version of each of the record's
// blocks): the server replays the run on its own copies of those versions
// and pays from its replay; the RPC route doesn't pay.
// The shared map cache's routes are here too (`lookupBlocks`, `uploadBlocks`).
// A guest registers with a passkey (`createAccount`), and a passkey signs
// another browser in (`signInWithPasskey`), through @simplewebauthn/browser.
// "Continue with Google" (`startGoogle`) leaves for Google's page; the
// server's callback page hands Google's code and state back under
// GOOGLE_RESULT_KEY, and the game finishes with them (`finishGoogle`).
// An email and a password do the same (`setPassword`, `signInWithPassword`),
// and an authenticator app protects that password (`setupAuthenticator`).
// The guest left there may be merged into the account (`mergeGuest`).
// A registered user deletes its account (`deleteAccount`), signing in again
// first when its session is over 5 minutes old.
import { startAuthentication, startRegistration } from "@simplewebauthn/browser";
import { translate } from "../i18n";
import type { BlockId } from "../map/blocks";
import type { CachedBlock } from "../map/cache";
import { SCHEMA_VERSION } from "../map/cache";
import type { ProfileService } from "./service";
import { ProfileError, type ProfileErrorCode } from "./store";
import type { LatLon, MatchClaim, Tier } from "./types";

/// A match the server handed out: the match is played with exactly this.
export interface IssuedMatch {
  matchId: string;
  /// u64 as a decimal string.
  seed: string;
  /// Card ids, in deck order.
  deck: string[];
  populationMultiplier: number;
}

/// Where an issued match is played: a built-in level (by name: the server
/// knows its centre), or a streamed match's centre.
export type IssuedPlace = { level: string } | { center: LatLon };

/// GET /api/me: the user, its sign-in methods and its sessions.
export interface Me {
  registered: boolean;
  /// Null for a guest, and for a user registered through Google whose name
  /// was taken, until it picks one.
  displayName: string | null;
  /// The email that signs in with the password, when one is set.
  email: string | null;
  /// The display name, or the one Google's name suggests.
  name: string;
  /// Whether the server offers sign-in with Google.
  googleSignIn: boolean;
  /// Whether the server offers authenticator codes (it has AUTH_SECRET).
  twoFactorOffered: boolean;
  methods: { passkeys: { id: string; name: string | null; createdAt: string; synced: boolean }[]; password: boolean; google: boolean; twoFactor: boolean };
  sessions: { id: string; userAgent: string | null; createdAt: string; current: boolean }[];
}

/// The profile on the server, plus what only the server does.
export type RemoteProfile = ProfileService & {
  readonly persistent: boolean;
  /// The account's token, to carry the account to another browser.
  readonly recoveryCode: string;
  /// Issue a match with this deck (instance ids) on this tier, at this place.
  issueMatch(deck: string[], tier: Tier, place: IssuedPlace): Promise<IssuedMatch>;
  /// End this browser's session (or every session of the user) and forget
  /// its token: the next `remoteProfile` starts a fresh guest. A session
  /// that already ended (401) counts as signed out.
  signOut(everywhere: boolean): Promise<void>;
  /// The shared map cache: the server's current copy of each block this
  /// browser lacks or holds with another hash, and the ids it doesn't have.
  lookupBlocks(blocks: { id: BlockId; hash?: string }[], signal?: AbortSignal): Promise<{ blocks: CachedBlock[]; missing: BlockId[] }>;
  /// Upload blocks downloaded from Overpass (each must touch the play area
  /// of an unclaimed match issued to this account).
  uploadBlocks(blocks: CachedBlock[]): Promise<void>;
  me(): Promise<Me>;
  /// Register this guest as `displayName` with a new passkey (the browser
  /// asks for it); once registered, `addPasskey` adds another.
  createAccount(displayName: string): Promise<void>;
  addPasskey(): Promise<void>;
  rename(displayName: string): Promise<void>;
  renamePasskey(id: string, name: string): Promise<void>;
  removePasskey(id: string): Promise<void>;
  /// Set the sign-in email and password: a guest registers with
  /// `displayName`; changing a password needs `currentPassword`.
  setPassword(p: { email: string; password: string; currentPassword?: string; displayName?: string }): Promise<void>;
  removePassword(): Promise<void>;
  /// Delete this registered user, confirmed by its display name, then forget
  /// the token: the next `remoteProfile` starts a fresh guest. A session over
  /// 5 minutes old is refused (`reauth_required`): `signInAgain` opens a new
  /// one (a passkey or password sign-in's token) and the deletion is retried under it.
  deleteAccount(displayName: string, signInAgain: () => Promise<string>): Promise<void>;
  /// Go to Google's sign-in page: back on the game, `takeGoogleResult` gives what to finish it with.
  startGoogle(): Promise<void>;
  /// Finish it with what Google sent back: a session of the user linked to
  /// that Google account (not yet this browser's), or Google now linked to
  /// this browser's user. Refused (ProfileError) unless this session started it.
  finishGoogle(back: GoogleResult): Promise<{ token: string; displayName: string } | { linked: true }>;
  unlinkGoogle(): Promise<void>;
  /// An authenticator app on the password sign-in (DECISIONS.md,
  /// "Authenticator codes"): a new secret and its otpauth URI, on once
  /// `enableAuthenticator` gets a first code; both answer the 10 backup
  /// codes, as does `newBackupCodes`. The last three need a current code.
  setupAuthenticator(): Promise<{ secret: string; uri: string }>;
  enableAuthenticator(code: string): Promise<string[]>;
  newBackupCodes(code: string): Promise<string[]>;
  disableAuthenticator(code: string): Promise<void>;
};

/// What Google's callback page leaves in localStorage for the game: what
/// Google sent back, empty strings for what it left out.
export type GoogleResult = { code: string; state: string };

export const GOOGLE_RESULT_KEY = "ztd.google";

/// What Google's callback page left, once.
export function takeGoogleResult(): GoogleResult | null {
  const r = localStorage.getItem(GOOGLE_RESULT_KEY);
  localStorage.removeItem(GOOGLE_RESULT_KEY);
  try {
    return r ? (JSON.parse(r) as GoogleResult) : null;
  } catch {
    return null;
  }
}

export const TOKEN_KEY = "ztd.token";

/// A display name: 3 to 20 letters, digits, _ and -, unique ignoring case
/// (the server checks that).
export const DISPLAY_NAME = /^[A-Za-z0-9_-]{3,20}$/;

/// The methods the RPC route answers: every `ProfileService` method but
/// `importProfile` (it would let a client write its own profile, crate RNG
/// included) and `claimMatch` (only an issued match is paid, through its
/// claim route). A Record, so the compiler checks the list is complete.
const RPC: Record<Exclude<keyof ProfileService, "importProfile" | "claimMatch">, true> = {
  info: true,
  listCards: true,
  getCard: true,
  listDecks: true,
  getDeck: true,
  checkDeck: true,
  saveDeck: true,
  deleteDeck: true,
  deckCardIds: true,
  recordDailyEvent: true,
  dailyStatus: true,
  listTickets: true,
  openCrate: true,
  claimHometownCrate: true,
  listCrates: true,
  tiers: true,
  difficulty: true,
  coverageInBox: true,
  cityProgress: true,
  achievements: true,
  listMatches: true,
  getMatch: true,
  setLanguage: true,
  exportProfile: true,
};
export const RPC_METHODS = new Set<string>(Object.keys(RPC));

/// A refused token (401), as distinct from any other failure.
class Unauthorized extends Error {}

async function post(path: string, token: string | null, body?: unknown, method = "POST", signal?: AbortSignal): Promise<unknown> {
  const r = await fetch(path, {
    method,
    signal,
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: method === "GET" ? undefined : JSON.stringify(body ?? null),
  });
  const out = (await r.json().catch(() => null)) as { error?: string; code?: ProfileErrorCode; blocks?: number[]; retryAfter?: number; verdict?: { message?: string } } | null;
  if (r.status === 401) throw new Unauthorized(out?.error ?? "unauthorized");
  if (!r.ok) {
    if (out?.code) throw new ProfileError(out.code, out.error ?? out.code, out.blocks, out);
    throw new ProfileError("storage", `the server answered ${r.status} to ${path}: ${out?.error ?? r.statusText}`);
  }
  return out;
}

async function newAccount(): Promise<string> {
  const { token } = (await post("/api/accounts", null)) as { token: string };
  localStorage.setItem(TOKEN_KEY, token);
  return token;
}

/// Why a recovery code (an account's token, from another browser) can't be
/// used, or null when it opens an account. The stored token is not touched.
export async function recoveryCodeProblem(code: string): Promise<string | null> {
  if (!/^[A-Za-z0-9_-]{43}$/.test(code)) return translate("account.badCode");
  try {
    await post("/api/rpc/info", code, []);
  } catch (e) {
    if (e instanceof Unauthorized) return translate("account.unknown");
    throw e;
  }
  return null;
}

/// Sign in with a passkey (the browser lists the site's, or offers them in
/// the sign-in field's autofill with `autofill`): the token of the new
/// session, not yet this browser's, and the account's display name.
export async function signInWithPasskey(autofill = false): Promise<{ token: string; displayName: string }> {
  const { challengeId, options } = (await post("/api/auth/passkey/login/options", null)) as { challengeId: string; options: never };
  const response = await startAuthentication({ optionsJSON: options, useBrowserAutofill: autofill });
  return (await post("/api/auth/passkey/login/verify", null, { challengeId, response })) as { token: string; displayName: string };
}

/// Sign in with an email and a password (and `otp`, an authenticator or
/// backup code, once the account asks for one): the token of the new
/// session, not yet this browser's, and the account's display name; or
/// twoFactorRequired, when the password is right but a code is needed.
export async function signInWithPassword(email: string, password: string, otp?: string): Promise<{ token: string; displayName: string } | { twoFactorRequired: true }> {
  return (await post("/api/auth/password/login", null, { email, password, otp })) as { token: string; displayName: string } | { twoFactorRequired: true };
}

/// End the session of `token` (a sign-in the player turned down).
export async function endSession(token: string): Promise<void> {
  await post("/api/me/sign-out", token);
}

/// Merge the guest of `guestToken` into the account of `token`: its
/// progress moves over and the guest is closed (its token stops working).
export async function mergeGuest(token: string, guestToken: string): Promise<void> {
  await post("/api/me/merge", token, { guestToken });
}

/// The server's profile for this browser's account (created on the first
/// visit, or again when the server no longer knows the stored token), with
/// its recovery code: the token, to carry the account to another browser.
export async function remoteProfile(): Promise<RemoteProfile> {
  let token = localStorage.getItem(TOKEN_KEY) ?? (await newAccount());
  const call = (method: string, args: unknown[]) => post(`/api/rpc/${method}`, token, args);
  try {
    await call("info", []);
  } catch (e) {
    if (!(e instanceof Unauthorized)) throw e;
    token = await newAccount();
  }
  const service = Object.fromEntries([...RPC_METHODS].map((m) => [m, (...args: unknown[]) => call(m, args)]));
  return {
    ...(service as unknown as Omit<ProfileService, "importProfile" | "claimMatch">),
    issueMatch: async (deck, tier, place) => (await post("/api/matches", token, { deck, tier, ...place })) as IssuedMatch,
    lookupBlocks: async (blocks, signal) => (await post("/api/blocks/lookup", token, { schema: SCHEMA_VERSION, blocks }, "POST", signal)) as { blocks: CachedBlock[]; missing: BlockId[] },
    uploadBlocks: async (blocks) => void (await post("/api/blocks", token, { blocks })),
    claimMatch: async (summary, runRecord, blocks) => (await post(`/api/matches/${summary.matchId}/claim`, token, { summary, runRecord, blocks: blocks ?? [] })) as MatchClaim,
    signOut: async (everywhere) => {
      // A refused token (401): the session already ended (expired, or
      // signed out everywhere from another browser), so this is signed out.
      await post(everywhere ? "/api/me/sign-out-everywhere" : "/api/me/sign-out", token).catch((e) => {
        if (!(e instanceof Unauthorized)) throw e;
      });
      localStorage.removeItem(TOKEN_KEY);
    },
    me: async () => (await post("/api/me", token, undefined, "GET")) as Me,
    createAccount: (displayName) => registerPasskey(token, displayName),
    addPasskey: () => registerPasskey(token),
    rename: async (displayName) => void (await post("/api/me", token, { displayName })),
    renamePasskey: async (id, name) => void (await post(`/api/me/passkeys/${encodeURIComponent(id)}/rename`, token, { name })),
    removePasskey: async (id) => void (await post(`/api/me/passkeys/${encodeURIComponent(id)}/remove`, token)),
    setPassword: async (p) => void (await post("/api/auth/password/set", token, p)),
    removePassword: async () => void (await post("/api/me/password/remove", token)),
    deleteAccount: async (displayName, signInAgain) => {
      const remove = (t: string) => post("/api/me", t, { displayName }, "DELETE");
      await remove(token).catch(async (e) => {
        if (!(e instanceof ProfileError && (e.code as string) === "reauth_required")) throw e;
        const fresh = await signInAgain();
        // Refused under the new session too (another user's passkey): end it.
        await remove(fresh).catch(async (e2) => {
          await endSession(fresh).catch(() => undefined);
          throw e2;
        });
      });
      localStorage.removeItem(TOKEN_KEY);
    },
    startGoogle: async () => location.assign(((await post("/api/auth/google/start", token)) as { url: string }).url),
    finishGoogle: async (back) => (await post("/api/auth/google/finish", token, back)) as { token: string; displayName: string } | { linked: true },
    unlinkGoogle: async () => void (await post("/api/me/google/unlink", token)),
    setupAuthenticator: async () => (await post("/api/auth/totp/setup", token)) as { secret: string; uri: string },
    enableAuthenticator: async (code) => ((await post("/api/auth/totp/enable", token, { code })) as { backupCodes: string[] }).backupCodes,
    newBackupCodes: async (code) => ((await post("/api/auth/totp/backup-codes", token, { code })) as { backupCodes: string[] }).backupCodes,
    disableAuthenticator: async (code) => void (await post("/api/auth/totp/disable", token, { code })),
    importProfile: async () => {
      throw new ProfileError("bad_import", "a profile on the server can't be imported");
    },
    persistent: true,
    recoveryCode: token,
  };
}

async function registerPasskey(token: string, displayName?: string): Promise<void> {
  const { challengeId, options } = (await post("/api/auth/passkey/register/options", token, { displayName })) as { challengeId: string; options: never };
  const response = await startRegistration({ optionsJSON: options });
  await post("/api/auth/passkey/register/verify", token, { challengeId, response });
}
