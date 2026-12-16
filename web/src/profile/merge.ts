// Merging a guest's profile into an account's (DECISIONS.md, "Merging a
// guest"): a pure function on the two profiles, whose result the server
// writes over the account's in one commit before it deletes the guest.
import { tierIndex } from "./data";
import { nextId } from "./service";
import type { CoverageCell, MatchRecord, ProfileState, Tier } from "./types";

/// A whole profile: its state document, matches and coverage cells.
export interface ProfileSnapshot {
  state: ProfileState;
  matches: MatchRecord[];
  coverage: CoverageCell[];
}

/// `target` with `guest`'s progress merged in. The guest's starter cards
/// stay behind (the target has its own); its other cards, crates, tickets
/// and decks move over under new ids, the cards never tradeable (guests are
/// free to make, so their cards must not reach the market). Matches and
/// keys are unioned, coverage and achievements keep the best of both, and
/// the daily counts and crate RNG stay the target's.
export function mergeProfiles(target: ProfileSnapshot, guest: ProfileSnapshot): ProfileSnapshot {
  const s = structuredClone(target.state);
  const g = guest.state;
  const crateIds = new Map(g.crates.map((k) => [k.id, nextId(s, "k")]));
  const cardIds = new Map<string, string>();
  for (const c of g.instances) {
    if (c.source === "starter") continue;
    const instanceId = nextId(s, "c");
    cardIds.set(c.instanceId, instanceId);
    s.instances.push({ ...c, instanceId, tradeable: false, ...(c.crateId === undefined ? {} : { crateId: crateIds.get(c.crateId) ?? c.crateId }) });
  }
  for (const k of g.crates) s.crates.push({ ...k, id: crateIds.get(k.id)!, instanceIds: k.instanceIds.map((id) => cardIds.get(id) ?? id) });
  for (const t of g.tickets) s.tickets.push({ ...t, id: nextId(s, "t") });

  // A guest starter card in a deck becomes a target starter card of the
  // same card id, not yet used in that deck; with none left it is dropped,
  // and the deck is copied all the same (checkDeck flags it as usual).
  const guestCard = new Map(g.instances.map((c) => [c.instanceId, c]));
  const targetStarters = target.state.instances.filter((c) => c.source === "starter");
  for (const d of g.decks) {
    const free = [...targetStarters];
    const instanceIds = d.instanceIds.flatMap((id) => {
      const moved = cardIds.get(id);
      if (moved) return [moved];
      const c = guestCard.get(id);
      const i = c?.source === "starter" ? free.findIndex((f) => f.cardId === c.cardId) : -1;
      return i < 0 ? [] : free.splice(i, 1).map((f) => f.instanceId);
    });
    s.decks.push({ ...d, id: nextId(s, "d"), instanceIds });
  }

  s.claimedMatches = [...new Set([...s.claimedMatches, ...g.claimedMatches])];
  s.dailyKeys = [...new Set([...s.dailyKeys, ...g.dailyKeys])];
  s.highestClearedTier = Math.max(s.highestClearedTier, g.highestClearedTier);
  s.hometownCrateClaimed ||= g.hometownCrateClaimed;
  for (const a of g.achievements) {
    const i = s.achievements.findIndex((b) => b.id === a.id);
    if (i < 0) s.achievements.push(a);
    else if (a.at < s.achievements[i].at) s.achievements[i] = a;
  }

  const matchIds = new Set(target.matches.map((m) => m.summary.matchId));
  const matches = [...target.matches, ...guest.matches.filter((m) => !matchIds.has(m.summary.matchId))];

  const cells = new Map(target.coverage.map((c) => [c.cell, c]));
  for (const c of guest.coverage) {
    const t = cells.get(c.cell);
    if (!t) {
      cells.set(c.cell, c);
      continue;
    }
    const cities = { ...t.cities };
    for (const [key, tier] of Object.entries(c.cities)) cities[key] = higher(cities[key], tier);
    cells.set(c.cell, { ...t, tier: higher(t.tier, c.tier), cities });
  }
  return { state: s, matches, coverage: [...cells.values()] };
}

function higher(a: Tier | undefined, b: Tier): Tier {
  return a !== undefined && tierIndex(a) >= tierIndex(b) ? a : b;
}
