// The card face module (src/ui/cardface.ts): what a Poster card shows for
// every card in cards.json, and the badge on a card that can't be played.
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { KEYWORDS, cardFace, unplayableBadge, type CardDef } from "../../src/ui/cardface";
import { ICONS } from "../../src/ui/icons";
import { REPO } from "./fixtures";

const CARDS = (JSON.parse(readFileSync(`${REPO}cards.json`, "utf8")) as { cards: CardDef[] }).cards;

// Hand-written from cards.json: [keyword, display value] in card order.
const EXPECTED: Record<string, [string, string][]> = {
  light_fence: [["length", "400 m"], ["toughness", "300"]],
  barbed_wire: [["length", "200 m"], ["toughness", "120"]],
  heavy_stockade: [["length", "100 m"], ["toughness", "2400"]],
  concrete_barriers: [["length", "300 m"], ["toughness", "1800"]],
  rifles: [["buildings", "×3"], ["range", "40 m"], ["damage", "34"], ["fire_rate", "2/s"]],
  hunting_rifles: [["buildings", "×2"], ["range", "55 m"], ["damage", "50"], ["fire_rate", "1/s"]],
  militia: [["buildings", "×4"], ["range", "25 m"], ["damage", "34"], ["fire_rate", "1/s"]],
  machine_gun_nest: [["buildings", "×1"], ["range", "35 m"], ["damage", "25"], ["fire_rate", "8/s"]],
  mortar: [["buildings", "×2"], ["range", "90 m"], ["damage", "60"], ["fire_rate", "0.5/s"], ["dead_zone", "20 m"], ["splash", "8 m"]],
  sniper_nest: [["buildings", "×1"], ["range", "120 m"], ["damage", "100"], ["fire_rate", "0.67/s"]],
  grenades: [["delay", "1 s"], ["area", "8 m"], ["damage", "100"]],
  paratrooper: [["delay", "10 s"], ["scatter", "15 m"], ["range", "30 m"], ["fire_rate", "5/s"]],
  napalm: [["delay", "3 s"], ["area", "20 m"], ["damage", "25"], ["burn", "12 s"]],
  airstrike: [["delay", "5 s"], ["area", "40 m"], ["damage", "∞"]],
  armored_convoy: [["delay", "5 s"], ["route", "5 m/s"], ["range", "40 m"], ["fire_rate", "8/s"]],
};

const LINES: Record<string, string> = {
  sniper_nest: "One shot, one kill.",
  paratrooper: "Lands near the point and fights on.",
  airstrike: "Every undead in the area dies.",
  armored_convoy: "Drives a route, firing as it goes.",
};

// The targeting ring: weapon range (garrison, unit) or strike area, and the
// weapon's dead zone (0 without one); fences have none.
const REACH: Record<string, { radius: number; deadZone: number } | null> = {
  light_fence: null,
  barbed_wire: null,
  heavy_stockade: null,
  concrete_barriers: null,
  rifles: { radius: 40, deadZone: 0 },
  hunting_rifles: { radius: 55, deadZone: 0 },
  militia: { radius: 25, deadZone: 0 },
  machine_gun_nest: { radius: 35, deadZone: 0 },
  mortar: { radius: 90, deadZone: 20 },
  sniper_nest: { radius: 120, deadZone: 0 },
  grenades: { radius: 8, deadZone: 0 },
  paratrooper: { radius: 30, deadZone: 0 },
  napalm: { radius: 20, deadZone: 0 },
  airstrike: { radius: 40, deadZone: 0 },
  armored_convoy: { radius: 40, deadZone: 0 },
};

// Card keywords, by name, from cards.json.
const CARD_KEYWORDS: Record<string, string[]> = {
  barbed_wire: ["Surplus"],
  airstrike: ["Consumable"],
};

describe("card face", () => {
  it("covers every card in cards.json", () => {
    expect(CARDS.map((c) => c.id).sort()).toEqual(Object.keys(EXPECTED).sort());
    expect(CARDS.map((c) => c.id).sort()).toEqual(Object.keys(REACH).sort());
  });

  for (const card of CARDS)
    it(`${card.id}: phase, kind, rarity, cost, stat keywords, sentence, reach and card keywords`, () => {
      const f = cardFace(card);
      expect(f.phase).toBe(card.kind === "tactical" ? "wave" : "prep");
      expect(f.kind).toBe(card.kind);
      expect(f.rarity).toBe(card.rarity);
      expect(f.cost).toBe(card.cost);
      expect(f.stats).toEqual(EXPECTED[card.id]);
      expect(f.line).toBe(LINES[card.id] ?? null);
      expect(f.reach).toEqual(REACH[card.id]);
      expect(f.keywords).toEqual(CARD_KEYWORDS[card.id] ?? []);
    });

  it("strike damage reads ∞ from 1,000 up, and burn needs more than one pulse", () => {
    const strike = (damage: number, pulses: number): CardDef => ({
      id: "x", name: "X", rarity: "common", kind: "tactical", cost: 1,
      effect: { type: "strike", delay_s: 2, radius_m: 10, damage, pulses, interval_s: 0.5 },
    });
    expect(cardFace(strike(999, 1)).stats).toEqual([["delay", "2 s"], ["area", "10 m"], ["damage", "999"]]);
    expect(cardFace(strike(1000, 4)).stats).toEqual([["delay", "2 s"], ["area", "10 m"], ["damage", "∞"], ["burn", "2 s"]]);
  });

  it("every keyword, kind, phase, supply and rarity has an icon in the sprite", () => {
    for (const k of Object.keys(KEYWORDS)) expect(ICONS, k).toHaveProperty(k);
    for (const k of ["fortification", "armament", "tactical", "prep", "wave", "supply", "rarity"]) expect(ICONS, k).toHaveProperty(k);
  });
});

describe("unplayable badge", () => {
  it("names the phase a card waits for, otherwise the supply", () => {
    expect(unplayableBadge("wave", "prep")).toBe("Wave only");
    expect(unplayableBadge("wave", "wave_won")).toBe("Wave only");
    expect(unplayableBadge("prep", "running")).toBe("Prep only");
    expect(unplayableBadge("prep", "prep")).toBe("Needs supply");
    expect(unplayableBadge("wave", "running")).toBe("Needs supply");
  });
});
