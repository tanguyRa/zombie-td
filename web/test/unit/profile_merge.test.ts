// Merging a guest's profile into an account's (src/profile/merge.ts,
// DECISIONS.md "Merging a guest"): every rule of the merge table.
import { describe, expect, it } from "vitest";
import { mergeProfiles, type ProfileSnapshot } from "../../src/profile/merge";
import { memoryProfile } from "../../src/profile/service";
import type { Achievement, CoverageCell } from "../../src/profile/types";
import { FakeClock, T0, summary } from "./profile_helpers";

/// A profile that cleared a match and opened a crate from it.
async function played(profileId: string, seed: bigint): Promise<ProfileSnapshot> {
  const p = await memoryProfile({ clock: new FakeClock(T0), seed, profileId });
  await p.claimMatch(summary(), null);
  await p.openCrate();
  const { state, matches, coverage } = await p.exportProfile();
  return { state, matches, coverage };
}

const ach = (id: string, at: string): Achievement => ({ id, kind: "city_cleared", cityKey: "paris", city: "Paris", tier: "recruit", provisional: false, at });
const cell = (id: number, tier: CoverageCell["tier"], cities: CoverageCell["cities"]): CoverageCell => ({ cell: id, tier, cities, areaM2: 1, bounds: { south: 0, west: 0, north: 1, east: 1 } });

describe("mergeProfiles", () => {
  it("moves the guest's non-starter cards over under new ids, never tradeable, and leaves its starter cards behind", async () => {
    const target = await played("target00-x", 1n);
    const guest = await played("guest000-x", 2n);
    const out = mergeProfiles(target, guest);
    const guestCrateCards = guest.state.instances.filter((c) => c.source === "crate");
    expect(guestCrateCards.length).toBeGreaterThan(0);
    expect(guestCrateCards.every((c) => c.tradeable)).toBe(true);
    const moved = out.state.instances.slice(target.state.instances.length);
    expect(moved.map((c) => c.cardId)).toEqual(guestCrateCards.map((c) => c.cardId));
    expect(moved.every((c) => !c.tradeable && c.source === "crate" && c.instanceId.startsWith("target00-c"))).toBe(true);
    expect(moved.map((c) => c.stamp)).toEqual(guestCrateCards.map((c) => c.stamp));
    // The target's own cards, starter cards included, are as they were; no guest starter card came.
    expect(out.state.instances.slice(0, target.state.instances.length)).toEqual(target.state.instances);
    expect(out.state.instances.filter((c) => c.source === "starter")).toHaveLength(target.state.instances.filter((c) => c.source === "starter").length);
    expect(new Set(out.state.instances.map((c) => c.instanceId)).size).toBe(out.state.instances.length);
    expect(out.state.nextSeq).toBeGreaterThan(target.state.nextSeq);
  });

  it("moves tickets and crates over under new ids, each crate naming its moved cards and each card its moved crate", async () => {
    const target = await played("target00-x", 1n);
    const guest = await played("guest000-x", 2n);
    const out = mergeProfiles(target, guest);
    const tickets = out.state.tickets.slice(target.state.tickets.length);
    expect(tickets.map(({ id: _, ...t }) => t)).toEqual(guest.state.tickets.map(({ id: _, ...t }) => t));
    expect(tickets.every((t) => t.id.startsWith("target00-t"))).toBe(true);
    const [crate] = out.state.crates.slice(target.state.crates.length);
    expect(crate.id).toMatch(/^target00-k/);
    expect(crate.lore).toBe(guest.state.crates[0].lore);
    const byId = new Map(out.state.instances.map((c) => [c.instanceId, c]));
    expect(crate.instanceIds.map((id) => byId.get(id)?.cardId)).toEqual(guest.state.crates[0].instanceIds.map((id) => guest.state.instances.find((c) => c.instanceId === id)!.cardId));
    expect(crate.instanceIds.every((id) => byId.get(id)!.crateId === crate.id)).toBe(true);
  });

  it("copies decks under new ids: moved cards by their new ids, guest starter cards as unused target starter cards of the same card; an illegal deck is copied too", async () => {
    const target = await played("target00-x", 1n);
    const guest = await played("guest000-x", 2n);
    const starters = guest.state.instances.filter((c) => c.source === "starter");
    const crateCard = guest.state.instances.find((c) => c.source === "crate")!;
    // Two copies of one starter card (the target has as many as the guest), a crate card, and an id of nothing.
    const twin = starters.filter((c) => c.cardId === starters[0].cardId);
    guest.state.decks.push({ id: "guest000-d000099", name: "Night Shift", instanceIds: [...twin.map((c) => c.instanceId), crateCard.instanceId, "nobody"], updatedAt: "2026-11-22T10:00:00.000Z" });
    const out = mergeProfiles(target, guest);
    const decks = out.state.decks.slice(target.state.decks.length);
    expect(decks.map((d) => d.name)).toEqual(guest.state.decks.map((d) => d.name));
    expect(decks.every((d) => d.id.startsWith("target00-d"))).toBe(true);
    // The guest's starter deck is the target's starter cards, each once.
    const targetStarterIds = target.state.instances.filter((c) => c.source === "starter").map((c) => c.instanceId);
    expect(decks[0].instanceIds).toEqual(target.state.decks[0].instanceIds);
    expect(new Set(decks[0].instanceIds)).toEqual(new Set(targetStarterIds));
    const byId = new Map(out.state.instances.map((c) => [c.instanceId, c]));
    const night = decks[1].instanceIds.map((id) => byId.get(id)!);
    expect(night.map((c) => c.cardId)).toEqual([...twin.map((c) => c.cardId), crateCard.cardId]);
    expect(night.slice(0, twin.length).every((c) => c.source === "starter")).toBe(true);
    expect(new Set(decks[1].instanceIds).size).toBe(decks[1].instanceIds.length);
    expect(night.at(-1)!.instanceId).not.toBe(crateCard.instanceId);

    // More copies of a starter card than the target owns: the extra ones are dropped, the deck still copied.
    const target2 = structuredClone(target);
    target2.state.instances = target2.state.instances.filter((c) => c.cardId !== starters[0].cardId || c.instanceId === target.state.instances.find((t) => t.cardId === starters[0].cardId)!.instanceId);
    const short = mergeProfiles(target2, guest).state.decks.at(-1)!;
    expect(short.name).toBe("Night Shift");
    expect(short.instanceIds).toHaveLength(2);
  });

  it("unions matches (a match both have keeps the target's record), claimed matches and daily keys", async () => {
    const target = await played("target00-x", 1n);
    const guest = await played("guest000-x", 2n);
    const shared = { ...structuredClone(guest.matches[0]), claimedAt: "2026-01-01T00:00:00.000Z" };
    target.matches.push(shared);
    target.state.claimedMatches.push(shared.summary.matchId);
    target.state.dailyKeys.push("wave_victory:x:1");
    guest.state.dailyKeys.push("wave_victory:x:1", "wave_victory:y:2");
    const out = mergeProfiles(target, guest);
    expect(out.matches.map((m) => m.summary.matchId)).toEqual(target.matches.map((m) => m.summary.matchId));
    expect(out.matches.at(-1)!.claimedAt).toBe("2026-01-01T00:00:00.000Z");
    const g2 = await played("guest000-y", 3n);
    const both = mergeProfiles(target, g2);
    expect(both.matches.map((m) => m.summary.matchId)).toEqual([...target.matches, ...g2.matches].map((m) => m.summary.matchId));
    expect(both.state.claimedMatches).toEqual([...target.state.claimedMatches, ...g2.state.claimedMatches]);
    expect(out.state.dailyKeys.filter((k) => k === "wave_victory:x:1")).toHaveLength(1);
    expect(out.state.dailyKeys).toContain("wave_victory:y:2");
  });

  it("keeps per coverage cell the higher tier, and per city of a cell the higher tier", async () => {
    const target = await played("target00-x", 1n);
    const guest = await played("guest000-x", 2n);
    target.coverage = [cell(1, "veteran", { paris: "veteran", lyon: "recruit" }), cell(2, "recruit", { paris: "recruit" })];
    guest.coverage = [cell(1, "recruit", { paris: "recruit", lyon: "elite", nice: "recruit" }), cell(2, "nightmare", { paris: "nightmare" }), cell(3, "elite", { lyon: "elite" })];
    const out = mergeProfiles(target, guest);
    expect(out.coverage).toEqual([
      cell(1, "veteran", { paris: "veteran", lyon: "elite", nice: "recruit" }),
      cell(2, "nightmare", { paris: "nightmare" }),
      cell(3, "elite", { lyon: "elite" }),
    ]);
  });

  it("unions achievements, keeping the earliest date of one both have", async () => {
    const target = await played("target00-x", 1n);
    const guest = await played("guest000-x", 2n);
    target.state.achievements = [ach("a", "2026-05-01T00:00:00.000Z"), ach("b", "2026-01-01T00:00:00.000Z")];
    guest.state.achievements = [ach("a", "2026-03-01T00:00:00.000Z"), ach("b", "2026-02-01T00:00:00.000Z"), ach("c", "2026-04-01T00:00:00.000Z")];
    expect(mergeProfiles(target, guest).state.achievements).toEqual([ach("a", "2026-03-01T00:00:00.000Z"), ach("b", "2026-01-01T00:00:00.000Z"), ach("c", "2026-04-01T00:00:00.000Z")]);
  });

  it("takes the higher cleared tier and either hometown crate", async () => {
    const target = await played("target00-x", 1n);
    const guest = await played("guest000-x", 2n);
    target.state.highestClearedTier = 0;
    guest.state.highestClearedTier = 2;
    guest.state.hometownCrateClaimed = true;
    expect(mergeProfiles(target, guest).state).toMatchObject({ highestClearedTier: 2, hometownCrateClaimed: true });
    expect(mergeProfiles(guest, target).state).toMatchObject({ highestClearedTier: 2, hometownCrateClaimed: true });
    target.state.hometownCrateClaimed = guest.state.hometownCrateClaimed = false;
    expect(mergeProfiles(target, guest).state.hometownCrateClaimed).toBe(false);
  });

  it("keeps the target's daily counts, crate RNG and identity: the guest's never add to today's caps", async () => {
    const target = await played("target00-x", 1n);
    const guest = await played("guest000-x", 2n);
    target.state.daily = { day: "2026-11-22", counts: { first_blood: 0, wave_victory: 1, match_victory: 1 } };
    guest.state.daily = { day: "2026-11-22", counts: { first_blood: 1, wave_victory: 3, match_victory: 2 } };
    expect(guest.state.rng).not.toEqual(target.state.rng);
    const out = mergeProfiles(target, guest);
    expect(out.state.daily).toEqual(target.state.daily);
    expect(out.state.rng).toEqual(target.state.rng);
    expect(out.state).toMatchObject({ profileId: target.state.profileId, createdAt: target.state.createdAt, revision: target.state.revision, schema: target.state.schema });
    // The inputs are not changed.
    expect(target.state.instances.length).toBeLessThan(out.state.instances.length);
  });
});
