// The card face (pure): what a Poster card shows from its cards.json
// definition. The phase it is played in, its kind, rarity and cost, its
// stats as [keyword, display value] in a fixed order per effect type, and
// the optional one-sentence `line`, its card keywords (Consumable, Surplus)
// by name, and its reach for the targeting ring. The glossary explains
// every keyword and card part, with the card's own numbers worked out from
// the game numbers (config.default.json, cards.json deck rules). The hand
// and the map only draw what this returns.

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
  | { type: "quarantine"; length_m: number; width_m: number }
  | { type: "gate"; gates: number; width_m: number; cell_hp: number }
  | { type: "garrison"; buildings: number; weapon: WeaponDef }
  | { type: "strike"; delay_s: number; radius_m: number; damage: number; pulses: number; interval_s: number }
  | { type: "unit"; delay_s: number; scatter_m?: number; speed_m_s: number; weapon: WeaponDef }
  | { type: "troop"; units: number; behaviour: "hunt" | "guard" | "protect" | "patrol" | "river"; radius_m?: number; scatter_m?: number; speed_m_s: number; hp?: number; weapon: WeaponDef }
  | { type: "spikes"; length_m: number; damage: number; slow_s: number }
  | { type: "mines"; mines: number; scatter_m: number; trigger_m: number; radius_m: number; damage: number }
  | { type: "gas"; radius_m: number; damage: number; interval_s: number }
  | { type: "ditch"; length_m: number; damage: number; interval_s: number; burn_s: number }
  | { type: "lure"; radius_m: number; hp?: number; duration_s?: number }
  | { type: "draw"; cards: number }
  | { type: "draw_first"; kind: CardKind }
  | { type: "reorder"; cards: number }
  | { type: "recover" }

  | { type: "garrison_buff"; radius_m: number; range_bonus?: number; fire_rate_bonus?: number }
  | { type: "shelter"; capacity: number; hp_factor: number }
  | { type: "corridor"; length_m: number }
  | { type: "broadcast"; radius_m: number }
  | { type: "alert"; radius_m: number }
  | { type: "repair"; radius_m: number; hp_per_s: number }
  | { type: "income"; supply: number }
  | { type: "training"; capacity: number; interval_s: number; speed_m_s: number; weapon: WeaponDef }
  | { type: "bus"; seats: number; speed_m_s: number; hp: number; reach_m: number };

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

/** The stat keywords a card can show, in no particular order. Each is a
 *  glossary entry and an icon in the sprite (icons.ts). */
export const KEYWORDS = ["length", "toughness", "gates", "buildings", "units", "range", "damage", "fire_rate", "dead_zone", "splash", "delay", "area", "burn", "scatter", "route", "pull", "duration", "draw", "shelter", "repair", "income", "train", "seats"] as const;
export type Keyword = (typeof KEYWORDS)[number];
type Rarity = CardDef["rarity"];

/** The game numbers the tooltips work out a card's consequences from. */
export interface GameNumbers {
  zombieHp: number;
  /** Damage a zombie deals to a fence segment per second. */
  zombieFenceDps: number;
  /** Zombie speed, m/s. */
  zombieSpeed: number;
  /** Everyone's speed on a quarantine zone, as a share of their speed. */
  quarantineSpeedFactor: number;
  /** Civilians' speed on an evacuation corridor, as a share of their flee speed. */
  corridorSpeedFactor: number;
  supplyBaseIncome: number;
  /** Supply a Surplus card gives when discarded unplayed. */
  surplusSupply: number;
  /** Civilians saved per extra supply point, by wave. */
  supplyCiviliansPerPoint: number[];
  deckSize: number;
  maxCopies: Record<Rarity, number>;
  maxLegendaries: number;
  /** A building card's scale by size band, small to landmark. */
  bandScale: number[];
  /** A held building's HP by size band, small to landmark. */
  buildingHp: number[];
}

/** The game numbers from config.default.json and cards.json's deck rules. */
export function gameNumbers(
  config: { zombie_hp: number; zombie_fence_dps: number; zombie_speed: number; quarantine_speed_factor: number; corridor_speed_factor: number; match: { supply_base_income: number; supply_civilians_per_point: number[]; surplus_supply: number; building_band_scale: number[]; building_hp: number[] } },
  deck: { deck_size: number; max_copies: Record<Rarity, number>; max_legendaries: number },
): GameNumbers {
  return {
    zombieHp: config.zombie_hp,
    zombieFenceDps: config.zombie_fence_dps,
    zombieSpeed: config.zombie_speed,
    quarantineSpeedFactor: config.quarantine_speed_factor,
    corridorSpeedFactor: config.corridor_speed_factor,
    supplyBaseIncome: config.match.supply_base_income,
    surplusSupply: config.match.surplus_supply,
    supplyCiviliansPerPoint: config.match.supply_civilians_per_point,
    deckSize: deck.deck_size,
    maxCopies: deck.max_copies,
    maxLegendaries: deck.max_legendaries,
    bandScale: config.match.building_band_scale,
    buildingHp: config.match.building_hp,
  };
}

/** A fence segment's toughness in words. */
export function toughnessWord(hp: number): string {
  return hp <= 150 ? "low" : hp <= 500 ? "medium" : hp <= 2000 ? "high" : "very high";
}

/** How supply is earned, for the cost tooltip and the supply counter. */
export function supplyRule(n: GameNumbers): string {
  const per = n.supplyCiviliansPerPoint;
  return (
    `Winning a wave earns ${n.supplyBaseIncome} supply, plus 1 for every ${fmt(per[0])} civilians still alive ` +
    `(the batch grows each wave, up to ${fmt(per[per.length - 1])} in wave ${per.length}). Unspent supply carries over.`
  );
}

const fmt = (v: number) => v.toLocaleString("en-US");
const plural = (v: number, one: string, many = `${one}s`) => `${fmt(v)} ${v === 1 ? one : many}`;
/** A bonus fraction as a percentage ("15%"). */
const pct = (f = 0) => `${Math.round(f * 100)}%`;
/** "second" for 1 s, otherwise "<n> s" (damage "every …"). */
const every = (s: number) => (s === 1 ? "second" : `${fmt(s)} s`);
const weaponOf = (c: CardDef) => (c.effect.type === "garrison" || c.effect.type === "unit" || c.effect.type === "troop" || c.effect.type === "training" ? c.effect.weapon : null);
/** Hits for one zombie at this damage per hit. */
const hits = (damage: number, n: GameNumbers) => Math.ceil(n.zombieHp / damage);

/** The ids the glossary explains: stat keywords, cost, phases, kinds,
 *  rarities, card keywords. */
export type GlossaryId = Keyword | "cost" | CardPhase | CardKind | Rarity | CardKeyword;

/** A glossary entry: its name, icon, a short text for contexts with no card,
 *  and the long text with a card's own numbers. */
export interface GlossaryEntry {
  name: string;
  icon: string;
  short: string;
  long: (c: CardDef, n: GameNumbers) => string;
}

const rarity = (name: string, r: Rarity): GlossaryEntry => ({
  name,
  icon: "rarity",
  short: "How many copies a deck may hold.",
  long: (_c, n) =>
    `${name}: up to ${plural(n.maxCopies[r], "copy", "copies")} in a ${n.deckSize}-card deck` +
    (r === "legendary" ? `, and at most ${n.maxLegendaries} legendaries per deck.` : "."),
});

/** The card keywords' names. */
export const CARD_KEYWORDS: Record<CardKeyword, string> = { consumable: "Consumable", surplus: "Surplus" };

/** The keyword glossary: every stat keyword and card part, by id. */
export const GLOSSARY: Record<GlossaryId, GlossaryEntry> = {
  cost: {
    name: "Cost",
    icon: "supply",
    short: "Supply spent to play the card.",
    long: (c, n) => `Costs ${fmt(c.cost)} supply. ${supplyRule(n)}`,
  },
  prep: {
    name: "Prep",
    icon: "prep",
    short: "Played before the wave starts.",
    long: () => "Play it during prep, before the wave starts. What you build stays on the map for the rest of the match.",
  },
  wave: {
    name: "Wave",
    icon: "wave",
    short: "Played while a wave runs.",
    long: () => "Play it only while a wave is running: pick a point on the map and it arrives there after its delay. It can't be played in prep.",
  },
  fortification: {
    name: "Fortification",
    icon: "fortification",
    short: "Fences and barriers drawn on the map.",
    long: (c) =>
      c.effect.type === "gate"
        ? "Put it in a fence already on the map. Civilians pass through it; zombies must break through or walk around it."
        : c.effect.type === "shelter"
          ? "Pick a building: fleeing civilians take refuge inside, safe from bites until zombies break in."
          : c.effect.type === "corridor"
            ? "Draw it corner by corner over open ground, ending on a safe zone: civilians on it follow it there."
            : c.effect.type === "broadcast"
              ? "Pick a building: while it stands, civilians around it head to the nearest safe zone."
              : "Draw it on the map corner by corner, up to its length. Zombies must break through or walk around it.",
  },
  armament: {
    name: "Armament",
    icon: "armament",
    short: "Weapons for buildings.",
    long: () => "Pick buildings to arm. Each one fires at zombies in range for the rest of the match.",
  },
  buff: {
    name: "Buff",
    icon: "buff",
    short: "Holds a building that helps the defence around it.",
    long: (c) =>
      c.effect.type === "repair" ? "Pick a building to hold it. While a wave runs, fences and held buildings around it, placed before or after, repair themselves; several add up."
      : c.effect.type === "income" ? "Pick a building to hold it. It pays supply at the start of every later wave for as long as it stays on the map."
      : c.effect.type === "training" ? "Pick a building: fleeing civilians take refuge inside, and some come out armed to hunt zombies."
      : "Pick a building to hold it. Garrisons around it, placed before or after, fight better for the rest of the match; several buffs add up.",
  },
  tactical: {
    name: "Tactical",
    icon: "tactical",
    short: "One-off strikes and units during a wave.",
    long: (c) =>
      `A one-off call for help during a wave: a strike, a soldier, a lure or a megaphone. Then the card goes to the ${c.keywords?.includes("consumable") ? "exile" : "discard pile"}.`,
  },
  troop: {
    name: "Troop",
    icon: "troop",
    short: "Soldiers or a vehicle on the map all wave.",
    long: () => "Play it during prep: it deploys when the wave starts and stays on the map until the wave ends. The card decides what it does; you pick where.",
  },
  lure: {
    name: "Lure",
    icon: "lure",
    short: "Pulls zombies toward a point.",
    long: () => "Pick a point on the map. Zombies nearby with a clear line to it head for it instead of following their route, until they destroy it.",
  },
  trap: {
    name: "Trap",
    icon: "trap",
    short: "Spikes, mines, gas and fuel laid on the map.",
    long: () => "Lay it on the map during prep. It waits there for the zombies that cross it, for the rest of the match or until it goes off.",
  },
  logistics: {
    name: "Logistics",
    icon: "logistics",
    short: "Works your deck, discard and hand.",
    long: () => "Play it during prep: it draws cards, orders your deck or takes back a discarded card instead of putting anything on the map.",
  },
  common: rarity("Common", "common"),
  uncommon: rarity("Uncommon", "uncommon"),
  rare: rarity("Rare", "rare"),
  legendary: rarity("Legendary", "legendary"),
  consumable: {
    name: CARD_KEYWORDS.consumable,
    icon: "exile",
    short: "Exiled once played.",
    long: () => "Once played, the card is exiled instead of discarded: it never comes back to the deck this match (unless you retry the wave).",
  },
  surplus: {
    name: CARD_KEYWORDS.surplus,
    icon: "supply",
    short: "Gives supply when discarded unplayed.",
    long: (_c, n) => `Discarded unplayed when the next prep opens (not played, not kept), it gives ${plural(n.surplusSupply, "supply", "supply")}.`,
  },
  length: {
    name: "Length",
    icon: "length",
    short: "How much fence you can draw.",
    long: (c, n) => {
      const e = c.effect;
      if (e.type === "fence") return `Up to ${fmt(e.length_m)} m of fence, placed corner by corner.`;
      if (e.type === "spikes") return `A strip up to ${fmt(e.length_m)} m long, dragged across a street.`;
      if (e.type === "ditch") return `A ditch up to ${fmt(e.length_m)} m long, dragged across a street.`;
      if (e.type === "corridor")
        return `A route up to ${fmt(e.length_m)} m long over open ground, ending on a safe zone. Civilians on it run to its end at ×${n.corridorSpeedFactor} their speed, never tiring, while the safe zone has room.`;
      if (e.type !== "quarantine") return "";
      return (
        `Up to ${fmt(e.length_m)} m of junk ${fmt(e.width_m)} m wide, placed corner by corner. Everyone inside moves at ×${n.quarantineSpeedFactor}; ` +
        "zombies go around it when they can. It never wears out."
      );
    },
  },
  toughness: {
    name: "Toughness",
    icon: "toughness",
    short: "Hit points of each fence segment.",
    long: (c, n) => {
      if (c.effect.type === "lure" || c.effect.type === "troop" || c.effect.type === "bus") {
        const [what, verb] = c.effect.type === "lure" ? ["bait", "destroy"] : c.effect.type === "bus" ? ["bus", "wreck"] : ["car", "wreck"];
        const hp = c.effect.hp ?? 0;
        return `The ${what} has ${fmt(hp)} HP. A zombie claws at ${fmt(n.zombieFenceDps)} HP per second, so a lone zombie needs ~${fmt(Math.round(hp / n.zombieFenceDps))} s to ${verb} it.`;
      }
      if (c.effect.type === "shelter") {
        const f = c.effect.hp_factor;
        const [lo, hi] = [n.buildingHp[0] * f, n.buildingHp[n.buildingHp.length - 1] * f];
        return `The building has ${fmt(f)}× the HP of its size: ${fmt(lo)} to ${fmt(hi)} HP, small to landmark. A zombie breaks doors at ${fmt(n.zombieFenceDps)} HP per second.`;
      }
      if (c.effect.type !== "fence" && c.effect.type !== "gate") return "";
      const hp = c.effect.cell_hp;
      return (
        `Each segment has ${fmt(hp)} HP (${toughnessWord(hp)}). A zombie claws at ${fmt(n.zombieFenceDps)} HP per second, ` +
        `so a lone zombie needs ~${fmt(Math.round(hp / n.zombieFenceDps))} s to break through.`
      );
    },
  },
  gates: {
    name: "Gates",
    icon: "gates",
    short: "How many gates you put in fences.",
    long: (c) =>
      c.effect.type === "gate"
        ? `Places ${plural(c.effect.gates, "gate")}: click the fence where each one goes. Civilians walk through a gate, zombies must break it.`
        : "",
  },
  buildings: {
    name: "Buildings",
    icon: "buildings",
    short: "How many buildings get this weapon.",
    long: (c) => (c.effect.type === "garrison" ? `Arms ${plural(c.effect.buildings, "building")}: click each one on the map.` : ""),
  },
  units: {
    name: "Units",
    icon: "units",
    short: "How many soldiers it deploys.",
    long: (c) =>
      c.effect.type === "troop"
        ? `${plural(c.effect.units, "soldier")} land within ${fmt(c.effect.scatter_m ?? 0)} m of the point you pick when the wave starts, and stay all wave. Zombies can bite them.`
        : "",
  },
  range: {
    name: "Range",
    icon: "range",
    short: "How far it shoots.",
    long: (c) =>
      c.effect.type === "garrison_buff"
        ? `Garrisons in the area reach ${pct(c.effect.range_bonus)} farther.`
        : `Fires at zombies up to ${fmt(weaponOf(c)?.range_m ?? 0)} m ${c.effect.type === "garrison" ? "around the building" : "away"}.`,
  },
  damage: {
    name: "Damage",
    icon: "damage",
    short: "Damage per hit.",
    long: (c, n) => {
      const e = c.effect;
      const d = weaponOf(c)?.damage ?? (e.type === "strike" || e.type === "spikes" || e.type === "mines" || e.type === "gas" || e.type === "ditch" ? e.damage : 0);
      if (d >= 1000) return "Kills every zombie it hits.";
      return `${fmt(d)} damage per hit. Zombies have ${fmt(n.zombieHp)} HP, so one needs ${plural(hits(d, n), "hit")}.`;
    },
  },
  fire_rate: {
    name: "Fire rate",
    icon: "fire_rate",
    short: "Shots per second.",
    long: (c, n) => {
      if (c.effect.type === "garrison_buff") return `Garrisons in the area fire ${pct(c.effect.fire_rate_bonus)} faster.`;
      const w = weaponOf(c);
      if (!w) return "";
      return (
        `${w.fire_rate} ${w.fire_rate === 1 ? "shot" : "shots"} per second: ${fmt(Math.round(w.damage * w.fire_rate))} damage per second, ` +
        `about one zombie every ${(hits(w.damage, n) / w.fire_rate).toFixed(1)} s.`
      );
    },
  },
  dead_zone: {
    name: "Dead zone",
    icon: "dead_zone",
    short: "Can't hit anything too close.",
    long: (c) => `Can't fire at zombies closer than ${fmt(weaponOf(c)?.min_range_m ?? 0)} m${c.effect.type === "garrison" ? " to the building" : ""}. Cover it with another weapon or a fence.`,
  },
  splash: {
    name: "Splash",
    icon: "splash",
    short: "Hits everything around the impact.",
    long: (c) => `Each shell hits every zombie within ${fmt(weaponOf(c)?.splash_m ?? 0)} m of where it lands.`,
  },
  delay: {
    name: "Delay",
    icon: "delay",
    short: "Time before it arrives.",
    long: (c, n) => {
      const e = c.effect;
      if (e.type === "unit") return `Arrives ${fmt(e.delay_s)} s after you pick the point.`;
      if (e.type !== "strike") return "";
      return `Lands ${fmt(e.delay_s)} s after you pick the point. Zombies run ${fmt(n.zombieSpeed)} m/s, about ${fmt(Math.round(n.zombieSpeed * e.delay_s))} m in that time: aim where they will be.`;
    },
  },
  area: {
    name: "Area",
    icon: "area",
    short: "Size of the area hit.",
    long: (c) =>
      c.effect.type === "strike" ? `Hits everything within ${fmt(c.effect.radius_m)} m of the point.`
      : c.effect.type === "mines" ? `Each mine that bursts hits everyone within ${fmt(c.effect.radius_m)} m of it, people included.`
      : c.effect.type === "gas" ? `Hits everyone within ${fmt(c.effect.radius_m)} m of the point every ${every(c.effect.interval_s)} while a wave runs, people included, for the rest of the match.`
      : c.effect.type === "garrison_buff" ? `Reaches the garrisons within ${fmt(c.effect.radius_m)} m of its building, more on a big building (it scales with the building's size).`
      : c.effect.type === "broadcast" ? `While its building stands, civilians up to ${fmt(c.effect.radius_m)} m around the building wake and head to the nearest safe zone with room, more on a big building (it scales with the building's size).`
      : c.effect.type === "alert" ? `Civilians within ${fmt(c.effect.radius_m)} m of the point head to the nearest safe zone with room at once, for the rest of the wave.`
      : c.effect.type === "troop" && c.effect.behaviour === "guard" ? `Each stays within ${fmt(c.effect.radius_m ?? 0)} m of the point you pick, going after the zombies that come near.`
      : c.effect.type === "troop" && c.effect.behaviour === "protect" ? `Each follows the fleeing civilians within ${fmt(c.effect.radius_m ?? 0)} m of it, firing as it goes.`
      : c.effect.type === "troop" && c.effect.behaviour === "river" ? `A boat on the water within ${fmt(c.effect.radius_m ?? 0)} m of the point you pick, which must be on a river or canal. It sails after the zombies that come near.`
      : c.effect.type === "repair" ? `Reaches the fences and held buildings within ${fmt(c.effect.radius_m)} m of its building, more on a big building (it scales with the building's size).`
      : "",
  },
  burn: {
    name: "Burn",
    icon: "burn",
    short: "Keeps hurting for a while.",
    long: (c) => {
      const e = c.effect;
      if (e.type === "ditch") {
        const pulses = Math.ceil(e.burn_s / e.interval_s);
        return `The first zombie to reach it lights it: it burns for ${fmt(e.burn_s)} s, dealing ${fmt(e.damage)} damage every ${every(e.interval_s)} to anything on it, people included (${fmt(e.damage * pulses)} in total), then it is gone.`;
      }
      if (e.type !== "strike") return "";
      return `The area burns for ${fmt(e.pulses * e.interval_s)} s, dealing ${fmt(e.damage)} damage every ${every(e.interval_s)} to anything inside (${fmt(e.damage * e.pulses)} in total).`;
    },
  },
  scatter: {
    name: "Scatter",
    icon: "scatter",
    short: "Lands near, not on, the point.",
    long: (c) =>
      c.effect.type === "unit" ? `Lands somewhere within ${fmt(c.effect.scatter_m ?? 0)} m of the point you pick, then hunts the nearest zombie at ${fmt(c.effect.speed_m_s)} m/s. Zombies can bite it.`
      : c.effect.type === "mines" ? `The ${fmt(c.effect.mines)} mines land somewhere within ${fmt(c.effect.scatter_m)} m of the point you pick.`
      : "",
  },
  route: {
    name: "Route",
    icon: "route",
    short: "Moves along a route.",
    long: (c) => (c.effect.type === "troop" ? `Loops the route you draw at ${fmt(c.effect.speed_m_s)} m/s from the wave start, firing at zombies in range on the way.` : ""),
  },
  pull: {
    name: "Pull",
    icon: "pull",
    short: "How far it draws zombies from.",
    long: (c) =>
      c.effect.type === "lure" ? `Zombies within ${fmt(c.effect.radius_m)} m with a clear line to it (no building, water or fence in between) head for it instead of following their route. A civilian or soldier within their reach still comes first.` : "",
  },
  duration: {
    name: "Duration",
    icon: "duration",
    short: "How long it lasts.",
    long: (c) => (c.effect.type === "lure" ? `Rings for ${fmt(c.effect.duration_s ?? 0)} s, then the zombies go back to their route.` : ""),
  },
  draw: {
    name: "Draw",
    icon: "draw",
    short: "Cards drawn into your hand.",
    long: (c) =>
      c.effect.type === "draw" ? `Draws ${plural(c.effect.cards, "card")} from the top of the deck. If the deck runs out, the discard pile is shuffled into it.`
      : c.effect.type === "draw_first" ? `Draws the first ${c.effect.kind} card from the top of the deck, if there is one. The rest of the deck keeps its order.`
      : "",
  },
  shelter: {
    name: "Shelter",
    icon: "shelter",
    short: "How many civilians it takes in.",
    long: (c, n) => {
      const e = c.effect;
      if (e.type !== "shelter" && e.type !== "training") return "";
      const [lo, hi] = [n.bandScale[0], n.bandScale[n.bandScale.length - 1]].map((s) => Math.round(e.capacity * s));
      return (
        `Fleeing civilians head for the nearest safe zone with room and take refuge inside: ${fmt(e.capacity)} here, ${fmt(lo)} to ${fmt(hi)} by the building's size. ` +
        "No bite reaches them while it stands, and they come out when the wave ends. Zombies go for its doors once someone is inside: if they break in, half run out and half turn."
      );
    },
  },
  repair: {
    name: "Repair",
    icon: "repair",
    short: "HP given back each second.",
    long: (c) =>
      c.effect.type === "repair"
        ? `While a wave runs, each fence segment and held building in the area gets back ${fmt(c.effect.hp_per_s)} HP per second, up to its full HP. Broken segments and overrun buildings stay so.`
        : "",
  },
  income: {
    name: "Income",
    icon: "income",
    short: "Supply paid every later wave.",
    long: (c, n) => {
      const e = c.effect;
      if (e.type !== "income") return "";
      const [lo, hi] = [n.bandScale[0], n.bandScale[n.bandScale.length - 1]].map((s) => Math.floor(e.supply * s));
      return `Pays ${plural(e.supply, "supply", "supply")} at the start of every later wave while it stays on the map: ${fmt(lo)} to ${fmt(hi)} by the building's size. Nothing in the wave you play it.`;
    },
  },
  train: {
    name: "Training",
    icon: "train",
    short: "How often militia come out.",
    long: (c) =>
      c.effect.type === "training"
        ? `Every ${fmt(c.effect.interval_s)} s of a wave, one civilian inside comes out as militia and hunts the nearest zombie at ${fmt(c.effect.speed_m_s)} m/s until the wave ends. Militia no longer count as civilians, and zombies can bite them.`
        : "",
  },
  seats: {
    name: "Seats",
    icon: "seats",
    short: "How many civilians it carries.",
    long: (c) =>
      c.effect.type === "bus"
        ? `From the wave start it drives at ${fmt(c.effect.speed_m_s)} m/s to the nearest civilians and picks them up, ${fmt(c.effect.seats)} at most, then takes them to the nearest safe zone with room and goes again. No bite reaches them on board.`
        : "",
  },
};

/** When a card can be played: prep, or while a wave runs. */
export type CardPhase = "prep" | "wave";

export interface CardFace {
  phase: CardPhase;
  kind: CardKind;
  rarity: CardDef["rarity"];
  cost: number;
  stats: [Keyword, string][];
  /** The card's sentence, then "Doesn't stack" on a zone card. */
  line: string | null;
  /** The targeting ring, in meters: the weapon's range (garrison, unit),
   *  the strike's, buff's, gas trap's, broadcast station's or megaphone's
   *  area, where mines land or the lure's pull, the engineers' area, and
   *  the weapon's dead zone (0 without one). Fences, gates, quarantine
   *  zones, corridors, spike strips, fuel ditches, safe zones, training
   *  centers, looting depots, the evac bus and logistics cards have none. */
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
    case "quarantine":
      s.push(["length", `${e.length_m} m`]);
      break;
    case "gate":
      s.push(["gates", `×${e.gates}`], ["toughness", String(e.cell_hp)]);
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
      s.push(["delay", `${e.delay_s} s`], ["scatter", `${e.scatter_m ?? 0} m`]);
      weapon(e.weapon, false);
      break;
    case "troop":
      if (e.behaviour === "patrol") s.push(["route", `${e.speed_m_s} m/s`], ["toughness", String(e.hp ?? 0)]);
      else if (e.behaviour !== "river") s.push(["units", `×${e.units}`]);
      if (e.behaviour === "guard" || e.behaviour === "protect" || e.behaviour === "river") s.push(["area", `${e.radius_m ?? 0} m`]);
      weapon(e.weapon, false);
      break;
    case "spikes":
      s.push(["length", `${e.length_m} m`], ["damage", String(e.damage)]);
      break;
    case "gas":
      s.push(["area", `${e.radius_m} m`], ["damage", String(e.damage)]);
      break;
    case "ditch":
      s.push(["length", `${e.length_m} m`], ["damage", String(e.damage)], ["burn", `${e.burn_s} s`]);
      break;
    case "mines":
      s.push(["area", `${e.radius_m} m`], ["damage", String(e.damage)], ["scatter", `${e.scatter_m} m`]);
      break;
    case "lure":
      s.push(["pull", `${e.radius_m} m`]);
      if (e.hp) s.push(["toughness", String(e.hp)]);
      if (e.duration_s) s.push(["duration", `${e.duration_s} s`]);
      break;
    case "draw":
      s.push(["draw", String(e.cards)]);
      break;
    case "draw_first":
      s.push(["draw", "1"]);
      break;
    case "shelter":
      s.push(["shelter", String(e.capacity)]);
      if (e.hp_factor !== 1) s.push(["toughness", `×${e.hp_factor}`]);
      break;
    case "corridor":
      s.push(["length", `${e.length_m} m`]);
      break;
    case "broadcast":
    case "alert":
      s.push(["area", `${e.radius_m} m`]);
      break;
    case "repair":
      s.push(["area", `${e.radius_m} m`], ["repair", `${e.hp_per_s}/s`]);
      break;
    case "income":
      s.push(["income", `+${e.supply}`]);
      break;
    case "training":
      s.push(["shelter", String(e.capacity)], ["train", `${e.interval_s} s`]);
      weapon(e.weapon, false);
      break;
    case "bus":
      s.push(["seats", String(e.seats)], ["toughness", String(e.hp)]);
      break;
    case "garrison_buff":
      s.push(["area", `${e.radius_m} m`]);
      if (e.range_bonus) s.push(["range", `+${pct(e.range_bonus)}`]);
      if (e.fire_rate_bonus) s.push(["fire_rate", `+${pct(e.fire_rate_bonus)}`]);
      break;
  }
  const reach =
    e.type === "fence" || e.type === "quarantine" || e.type === "gate" || e.type === "spikes" || e.type === "ditch" || e.type === "draw" || e.type === "draw_first" || e.type === "reorder" || e.type === "recover" || e.type === "shelter" || e.type === "corridor" || e.type === "income" || e.type === "training" || e.type === "bus" ? null
    : e.type === "strike" || e.type === "lure" || e.type === "garrison_buff" || e.type === "gas" || e.type === "broadcast" || e.type === "alert" || e.type === "repair" ? { radius: e.radius_m, deadZone: 0 }
    : e.type === "mines" ? { radius: e.scatter_m, deadZone: 0 }
    : { radius: e.weapon.range_m, deadZone: e.weapon.min_range_m ?? 0 };
  // Zones (DECISIONS.md, "Zones don't stack"): spike strips, gas, fuel
  // ditches and strikes of more than one pulse (napalm).
  const zone = e.type === "spikes" || e.type === "gas" || e.type === "ditch" || (e.type === "strike" && e.pulses > 1);
  const line = [c.line, zone ? "Doesn't stack: only the strongest applies." : undefined].filter(Boolean).join(" ") || null;
  return { phase: c.kind === "tactical" ? "wave" : "prep", kind: c.kind, rarity: c.rarity, cost: c.cost, stats: s, line, reach,
    keywords: (c.keywords ?? []).map((k) => CARD_KEYWORDS[k]) };
}

/** The badge on a card the core says can't be played now: the phase it
 *  waits for, otherwise the supply (the core checks the phase first). */
export function unplayableBadge(phase: CardPhase, matchPhase: MatchPhase): string {
  if (phase === "wave" && matchPhase !== "running") return "Wave only";
  if (phase === "prep" && matchPhase !== "prep") return "Prep only";
  return "Needs supply";
}
