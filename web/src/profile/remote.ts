// The profile kept on the server (web/server/): the same `ProfileService`,
// each method a POST to /api/rpc/<method> with its arguments as a JSON
// array, under the bearer token of this browser's session. The token is
// kept in localStorage; the first visit creates a guest user and its
// session, and signing out ends the session.
// A match is issued by the server (`issueMatch`: its id, seed, deck and
// multiplier, for the place it is played at), and `claimMatch` claims an issued match
// (POST /api/matches/<id>/claim, with the record's map chunks): the server
// replays the run and pays from its replay; the RPC route doesn't pay.
// The shared map cache's routes are here too (`lookupBlocks`, `uploadBlocks`).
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
};

export const TOKEN_KEY = "ztd.token";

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

async function post(path: string, token: string | null, body?: unknown, signal?: AbortSignal): Promise<unknown> {
  const r = await fetch(path, {
    method: "POST",
    signal,
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body ?? null),
  });
  const out = (await r.json().catch(() => null)) as { error?: string; code?: ProfileErrorCode } | null;
  if (r.status === 401) throw new Unauthorized(out?.error ?? "unauthorized");
  if (!r.ok) {
    if (out?.code) throw new ProfileError(out.code, out.error ?? out.code);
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
    lookupBlocks: async (blocks, signal) => (await post("/api/blocks/lookup", token, { schema: SCHEMA_VERSION, blocks }, signal)) as { blocks: CachedBlock[]; missing: BlockId[] },
    uploadBlocks: async (blocks) => void (await post("/api/blocks", token, { blocks })),
    claimMatch: async (summary, runRecord, chunks) => (await post(`/api/matches/${summary.matchId}/claim`, token, { summary, runRecord, chunks: chunks ?? [] })) as MatchClaim,
    signOut: async (everywhere) => {
      // A refused token (401): the session already ended (expired, or
      // signed out everywhere from another browser), so this is signed out.
      await post(everywhere ? "/api/me/sign-out-everywhere" : "/api/me/sign-out", token).catch((e) => {
        if (!(e instanceof Unauthorized)) throw e;
      });
      localStorage.removeItem(TOKEN_KEY);
    },
    importProfile: async () => {
      throw new ProfileError("bad_import", "a profile on the server can't be imported");
    },
    persistent: true,
    recoveryCode: token,
  };
}
