// The card face (pure): what a Poster card shows from its cards.json
// definition. The phase it is played in, its kind, rarity and cost, its
// stats as [keyword, display value] in a fixed order per effect type, and
// the optional one-sentence `line`, its card keywords (Consumable, Surplus)
// by name, and its reach for the targeting ring. The hand and the map only
// draw what this returns.

import type { CardKeyword, CardKind, MatchPhase } from "../protocol";

export interface WeaponDef {
  range_m: number;
  damage: number;
  fire_rate: number;
  min_range_m?: number;
  splash_m?: number;
}

export type EffectDef =
  | { type: "fence"; length_m: number; cell_hp: number }
  | { type: "garrison"; buildings: number; weapon: WeaponDef }
  | { type: "strike"; delay_s: number; radius_m: number; damage: number; pulses: number; interval_s: number }
  | { type: "unit"; delay_s: number; scatter_m?: number; follows_path?: boolean; speed_m_s?: number; weapon: WeaponDef };

/** A card as in cards.json. */
export interface CardDef {
  id: string;
  name: string;
  rarity: "common" | "uncommon" | "rare" | "legendary";
  kind: CardKind;
  cost: number;
  /** Prose for the screens outside the match. */
  text?: string;
  /** One short sentence, only for the cards whose stats can't say it. */
  line?: string;
  keywords?: CardKeyword[];
  effect: EffectDef;
}

/** The stat keywords a card can show, with their names. Each id is also an
 *  icon in the sprite (icons.ts). */
export const KEYWORDS = {
  length: "Length",
  toughness: "Toughness",
  buildings: "Buildings",
  range: "Range",
  damage: "Damage",
  fire_rate: "Fire rate",
  dead_zone: "Dead zone",
  splash: "Splash",
  delay: "Delay",
  area: "Area",
  burn: "Burn",
  scatter: "Scatter",
  route: "Route",
} as const;
export type Keyword = keyof typeof KEYWORDS;

/** The card keywords' names. */
export const CARD_KEYWORDS: Record<CardKeyword, string> = { consumable: "Consumable", surplus: "Surplus" };

/** When a card can be played: prep, or while a wave runs. */
export type CardPhase = "prep" | "wave";

export interface CardFace {
  phase: CardPhase;
  kind: CardKind;
  rarity: CardDef["rarity"];
  cost: number;
  stats: [Keyword, string][];
  line: string | null;
  /** The targeting ring, in meters: the weapon's range (garrison, unit) or
   *  the strike's area, and the weapon's dead zone (0 without one). Fences
   *  have none. */
  reach: { radius: number; deadZone: number } | null;
  /** Card keyword names, in cards.json order. */
  keywords: string[];
}

export function cardFace(c: CardDef): CardFace {
  const e = c.effect;
  const s: [Keyword, string][] = [];
  const weapon = (w: WeaponDef, withDamage: boolean) => {
    s.push(["range", `${w.range_m} m`]);
    if (withDamage) s.push(["damage", String(w.damage)]);
    s.push(["fire_rate", `${w.fire_rate}/s`]);
  };
  switch (e.type) {
    case "fence":
      s.push(["length", `${e.length_m} m`], ["toughness", String(e.cell_hp)]);
      break;
    case "garrison":
      s.push(["buildings", `×${e.buildings}`]);
      weapon(e.weapon, true);
      if (e.weapon.min_range_m) s.push(["dead_zone", `${e.weapon.min_range_m} m`]);
      if (e.weapon.splash_m) s.push(["splash", `${e.weapon.splash_m} m`]);
      break;
    case "strike":
      s.push(["delay", `${e.delay_s} s`], ["area", `${e.radius_m} m`], ["damage", e.damage >= 1000 ? "∞" : String(e.damage)]);
      if (e.pulses > 1) s.push(["burn", `${e.pulses * e.interval_s} s`]);
      break;
    case "unit":
      s.push(["delay", `${e.delay_s} s`], e.follows_path ? ["route", `${e.speed_m_s} m/s`] : ["scatter", `${e.scatter_m ?? 0} m`]);
      weapon(e.weapon, false);
      break;
  }
  const reach =
    e.type === "fence" ? null
    : e.type === "strike" ? { radius: e.radius_m, deadZone: 0 }
    : { radius: e.weapon.range_m, deadZone: e.weapon.min_range_m ?? 0 };
  return { phase: c.kind === "tactical" ? "wave" : "prep", kind: c.kind, rarity: c.rarity, cost: c.cost, stats: s, line: c.line ?? null, reach,
    keywords: (c.keywords ?? []).map((k) => CARD_KEYWORDS[k]) };
}

/** The badge on a card the core says can't be played now: the phase it
 *  waits for, otherwise the supply (the core checks the phase first). */
export function unplayableBadge(phase: CardPhase, matchPhase: MatchPhase): string {
  if (phase === "wave" && matchPhase !== "running") return "Wave only";
  if (phase === "prep" && matchPhase !== "prep") return "Prep only";
  return "Needs supply";
}
