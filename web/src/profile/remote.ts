// The profile kept on the server (web/server/): the same `ProfileService`,
// each method a POST to /api/rpc/<method> with its arguments as a JSON
// array, under the account's bearer token. The token (the anonymous
// account) is kept in localStorage; the first visit creates the account.
import type { ProfileService } from "./service";
import { ProfileError, type ProfileErrorCode } from "./store";

export const TOKEN_KEY = "ztd.token";

/// The methods the server answers: every `ProfileService` method but
/// `importProfile` (it would let a client write its own profile, crate RNG
/// included). A Record, so the compiler checks the list is complete.
const RPC: Record<Exclude<keyof ProfileService, "importProfile">, true> = {
  info: true,
  listCards: true,
  getCard: true,
  listDecks: true,
  getDeck: true,
  checkDeck: true,
  saveDeck: true,
  deleteDeck: true,
  deckCardIds: true,
  claimMatch: true,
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
  exportProfile: true,
};
export const RPC_METHODS = new Set<string>(Object.keys(RPC));

/// A refused token (401), as distinct from any other failure.
class Unauthorized extends Error {}

async function post(path: string, token: string | null, body?: unknown): Promise<unknown> {
  const r = await fetch(path, {
    method: "POST",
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
  if (!/^[A-Za-z0-9_-]{43}$/.test(code)) return "That is not a recovery code: it is 43 letters, digits, - and _.";
  try {
    await post("/api/rpc/info", code, []);
  } catch (e) {
    if (e instanceof Unauthorized) return "No account has this recovery code.";
    throw e;
  }
  return null;
}

/// The server's profile for this browser's account (created on the first
/// visit, or again when the server no longer knows the stored token), with
/// its recovery code: the token, to carry the account to another browser.
export async function remoteProfile(): Promise<ProfileService & { readonly persistent: boolean; readonly recoveryCode: string }> {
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
    ...(service as unknown as Omit<ProfileService, "importProfile">),
    importProfile: async () => {
      throw new ProfileError("bad_import", "a profile on the server can't be imported");
    },
    persistent: true,
    recoveryCode: token,
  };
}
