// The card face (pure): what a Poster card shows from its cards.json
// definition. The phase it is played in, its kind, rarity and cost, its
// stats as [keyword, display value] in a fixed order per effect type, and
// the optional one-sentence `line`, its card keywords (Consumable, Surplus)
// by name, and its reach for the targeting ring. The glossary explains
// every keyword and card part, with the card's own numbers worked out from
// the game numbers (config.default.json, cards.json deck rules). The hand
// and the map only draw what this returns.
//
// Every word is in the page's language (or the `lang` given): the glossary
// texts are catalogue keys (i18n/en.ts), a card's name, text and line come
// from its language's card catalogue, else cards.json's English, which is
// never edited for a translation (its words are in the cards hash).

import { LANGUAGES, formatNumber, language, translate as t, type Key, type Language } from "../i18n";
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
export function toughnessWord(hp: number, lang: Language = language): string {
  return t(hp <= 150 ? "toughness.low" : hp <= 500 ? "toughness.medium" : hp <= 2000 ? "toughness.high" : "toughness.veryHigh", {}, lang);
}

/** How supply is earned, for the cost tooltip and the supply counter. */
export function supplyRule(n: GameNumbers, lang: Language = language): string {
  const per = n.supplyCiviliansPerPoint;
  return t("supply.rule", { base: n.supplyBaseIncome, first: per[0], last: per[per.length - 1], waves: per.length }, lang);
}

/** A card's name, text or line in `lang` (the page's language by default):
 *  its catalogue's words, else cards.json's English. */
export function cardText(c: Pick<CardDef, "id" | "name" | "text" | "line">, part: "name" | "text" | "line", lang: Language = language): string | undefined {
  return LANGUAGES[lang].cards.cards[c.id]?.[part] ?? c[part];
}

/** A starter deck's name in `lang`, else cards.json's English `name`. */
export function starterDeckName(id: string, name: string, lang: Language = language): string {
  return LANGUAGES[lang].cards.starterDecks[id] ?? name;
}

/** A bonus fraction as a percentage ("15%"). */
const pct = (f: number | undefined, lang: Language) => formatNumber(f ?? 0, { style: "percent" }, lang);
/** "every second" for 1 s, otherwise "every <n> s" (damage "every …"). */
const every = (s: number, lang: Language) => (s === 1 ? t("every.second", {}, lang) : t("every.seconds", { s }, lang));
const weaponOf = (c: CardDef) => (c.effect.type === "garrison" || c.effect.type === "unit" || c.effect.type === "troop" || c.effect.type === "training" ? c.effect.weapon : null);
/** Hits for one zombie at this damage per hit. */
const hits = (damage: number, n: GameNumbers) => Math.ceil(n.zombieHp / damage);

/** The ids the glossary explains: stat keywords, cost, phases, kinds,
 *  rarities, card keywords. */
export type GlossaryId = Keyword | "cost" | CardPhase | CardKind | Rarity | CardKeyword;

/** A glossary entry in one language: its name, icon, a short text for
 *  contexts with no card, and the long text with a card's own numbers. */
export interface GlossaryEntry {
  name: string;
  icon: string;
  short: string;
  long: (c: CardDef, n: GameNumbers) => string;
}

/** The long text of a glossary id: `t` is translate in the entry's language. */
type Long = (c: CardDef, n: GameNumbers, t: (key: Key, vars?: Record<string, string | number>) => string, lang: Language) => string;

const rarity = (r: Rarity): Long => (_c, n, t) =>
  t(r === "legendary" ? "tip.rarity.legendary" : "tip.rarity", {
    rarity: t(`kw.${r}`),
    copies: t("copies", { n: n.maxCopies[r] }),
    deck: n.deckSize,
    max: n.maxLegendaries,
  });

/** Each glossary id's icon and long text; the names and short texts are the
 *  catalogue's `kw.<id>` and `kw.<id>.short`. */
export const GLOSSARY: Record<GlossaryId, { icon: string; long: Long }> = {
  cost: { icon: "supply", long: (c, n, t, lang) => t("tip.cost", { cost: c.cost, rule: supplyRule(n, lang) }) },
  prep: { icon: "prep", long: (_c, _n, t) => t("tip.prep") },
  wave: { icon: "wave", long: (_c, _n, t) => t("tip.wave") },
  fortification: {
    icon: "fortification",
    long: (c, _n, t) =>
      t(c.effect.type === "gate" || c.effect.type === "shelter" || c.effect.type === "corridor" || c.effect.type === "broadcast" ? `tip.fortification.${c.effect.type}` : "tip.fortification"),
  },
  armament: { icon: "armament", long: (_c, _n, t) => t("tip.armament") },
  buff: {
    icon: "buff",
    long: (c, _n, t) => t(c.effect.type === "repair" || c.effect.type === "income" || c.effect.type === "training" ? `tip.buff.${c.effect.type}` : "tip.buff"),
  },
  tactical: { icon: "tactical", long: (c, _n, t) => t(c.keywords?.includes("consumable") ? "tip.tactical.consumable" : "tip.tactical") },
  troop: { icon: "troop", long: (_c, _n, t) => t("tip.troop") },
  lure: { icon: "lure", long: (_c, _n, t) => t("tip.lure") },
  trap: { icon: "trap", long: (_c, _n, t) => t("tip.trap") },
  logistics: { icon: "logistics", long: (_c, _n, t) => t("tip.logistics") },
  common: { icon: "rarity", long: rarity("common") },
  uncommon: { icon: "rarity", long: rarity("uncommon") },
  rare: { icon: "rarity", long: rarity("rare") },
  legendary: { icon: "rarity", long: rarity("legendary") },
  consumable: { icon: "exile", long: (_c, _n, t) => t("tip.consumable") },
  surplus: { icon: "supply", long: (_c, n, t) => t("tip.surplus", { n: n.surplusSupply }) },
  length: {
    icon: "length",
    long: (c, n, t) => {
      const e = c.effect;
      if (e.type === "fence" || e.type === "spikes" || e.type === "ditch") return t(`tip.length.${e.type}`, { length: e.length_m });
      if (e.type === "corridor") return t("tip.length.corridor", { length: e.length_m, factor: n.corridorSpeedFactor });
      if (e.type === "quarantine") return t("tip.length.quarantine", { length: e.length_m, width: e.width_m, factor: n.quarantineSpeedFactor });
      return "";
    },
  },
  toughness: {
    icon: "toughness",
    long: (c, n, t, lang) => {
      const e = c.effect;
      if (e.type === "lure" || e.type === "troop" || e.type === "bus") {
        const hp = e.type === "bus" ? e.hp : (e.hp ?? 0);
        return t(`tip.toughness.${e.type}`, { hp, dps: n.zombieFenceDps, secs: Math.round(hp / n.zombieFenceDps) });
      }
      if (e.type === "shelter") {
        const f = e.hp_factor;
        return t("tip.toughness.shelter", { factor: f, lo: n.buildingHp[0] * f, hi: n.buildingHp[n.buildingHp.length - 1] * f, dps: n.zombieFenceDps });
      }
      if (e.type !== "fence" && e.type !== "gate") return "";
      const hp = e.cell_hp;
      return t("tip.toughness.fence", { hp, word: toughnessWord(hp, lang), dps: n.zombieFenceDps, secs: Math.round(hp / n.zombieFenceDps) });
    },
  },
  gates: { icon: "gates", long: (c, _n, t) => (c.effect.type === "gate" ? t("tip.gates", { n: c.effect.gates }) : "") },
  buildings: { icon: "buildings", long: (c, _n, t) => (c.effect.type === "garrison" ? t("tip.buildings", { n: c.effect.buildings }) : "") },
  units: { icon: "units", long: (c, _n, t) => (c.effect.type === "troop" ? t("tip.units", { n: c.effect.units, scatter: c.effect.scatter_m ?? 0 }) : "") },
  range: {
    icon: "range",
    long: (c, _n, t, lang) =>
      c.effect.type === "garrison_buff"
        ? t("tip.range.buff", { pct: pct(c.effect.range_bonus, lang) })
        : t(c.effect.type === "garrison" ? "tip.range.garrison" : "tip.range", { range: weaponOf(c)?.range_m ?? 0 }),
  },
  damage: {
    icon: "damage",
    long: (c, n, t) => {
      const e = c.effect;
      const d = weaponOf(c)?.damage ?? (e.type === "strike" || e.type === "spikes" || e.type === "mines" || e.type === "gas" || e.type === "ditch" ? e.damage : 0);
      if (d >= 1000) return t("tip.damage.kill");
      return t("tip.damage", { damage: d, hp: n.zombieHp, hits: t("hits", { n: hits(d, n) }) });
    },
  },
  fire_rate: {
    icon: "fire_rate",
    long: (c, n, t, lang) => {
      if (c.effect.type === "garrison_buff") return t("tip.fire_rate.buff", { pct: pct(c.effect.fire_rate_bonus, lang) });
      const w = weaponOf(c);
      if (!w) return "";
      const secs = formatNumber(hits(w.damage, n) / w.fire_rate, { minimumFractionDigits: 1, maximumFractionDigits: 1 }, lang);
      return t("tip.fire_rate", { shots: t("shots", { n: w.fire_rate }), dps: Math.round(w.damage * w.fire_rate), secs });
    },
  },
  dead_zone: { icon: "dead_zone", long: (c, _n, t) => t(c.effect.type === "garrison" ? "tip.dead_zone.garrison" : "tip.dead_zone", { min: weaponOf(c)?.min_range_m ?? 0 }) },
  splash: { icon: "splash", long: (c, _n, t) => t("tip.splash", { splash: weaponOf(c)?.splash_m ?? 0 }) },
  delay: {
    icon: "delay",
    long: (c, n, t) => {
      const e = c.effect;
      if (e.type === "unit") return t("tip.delay.unit", { delay: e.delay_s });
      if (e.type !== "strike") return "";
      return t("tip.delay.strike", { delay: e.delay_s, speed: n.zombieSpeed, dist: Math.round(n.zombieSpeed * e.delay_s) });
    },
  },
  area: {
    icon: "area",
    long: (c, _n, t, lang) => {
      const e = c.effect;
      if (e.type === "gas") return t("tip.area.gas", { radius: e.radius_m, every: every(e.interval_s, lang) });
      if (e.type === "strike" || e.type === "mines" || e.type === "broadcast" || e.type === "alert" || e.type === "repair") return t(`tip.area.${e.type}`, { radius: e.radius_m });
      if (e.type === "garrison_buff") return t("tip.area.buff", { radius: e.radius_m });
      if (e.type === "troop" && (e.behaviour === "guard" || e.behaviour === "protect" || e.behaviour === "river")) return t(`tip.area.${e.behaviour}`, { radius: e.radius_m ?? 0 });
      return "";
    },
  },
  burn: {
    icon: "burn",
    long: (c, _n, t, lang) => {
      const e = c.effect;
      if (e.type === "ditch") {
        const pulses = Math.ceil(e.burn_s / e.interval_s);
        return t("tip.burn.ditch", { burn: e.burn_s, damage: e.damage, every: every(e.interval_s, lang), total: e.damage * pulses });
      }
      if (e.type !== "strike") return "";
      return t("tip.burn.strike", { burn: e.pulses * e.interval_s, damage: e.damage, every: every(e.interval_s, lang), total: e.damage * e.pulses });
    },
  },
  scatter: {
    icon: "scatter",
    long: (c, _n, t) =>
      c.effect.type === "unit" ? t("tip.scatter.unit", { scatter: c.effect.scatter_m ?? 0, speed: c.effect.speed_m_s })
      : c.effect.type === "mines" ? t("tip.scatter.mines", { mines: c.effect.mines, scatter: c.effect.scatter_m })
      : "",
  },
  route: { icon: "route", long: (c, _n, t) => (c.effect.type === "troop" ? t("tip.route", { speed: c.effect.speed_m_s }) : "") },
  pull: { icon: "pull", long: (c, _n, t) => (c.effect.type === "lure" ? t("tip.pull", { radius: c.effect.radius_m }) : "") },
  duration: { icon: "duration", long: (c, _n, t) => (c.effect.type === "lure" ? t("tip.duration", { duration: c.effect.duration_s ?? 0 }) : "") },
  draw: {
    icon: "draw",
    long: (c, _n, t) =>
      c.effect.type === "draw" ? t("tip.draw", { n: c.effect.cards })
      : c.effect.type === "draw_first" ? t("tip.draw.first", { kind: t(`kw.${c.effect.kind}`).toLowerCase() })
      : "",
  },
  shelter: {
    icon: "shelter",
    long: (c, n, t) => {
      const e = c.effect;
      if (e.type !== "shelter" && e.type !== "training") return "";
      const [lo, hi] = [n.bandScale[0], n.bandScale[n.bandScale.length - 1]].map((s) => Math.round(e.capacity * s));
      return t("tip.shelter", { capacity: e.capacity, lo, hi });
    },
  },
  repair: { icon: "repair", long: (c, _n, t) => (c.effect.type === "repair" ? t("tip.repair", { hp: c.effect.hp_per_s }) : "") },
  income: {
    icon: "income",
    long: (c, n, t) => {
      const e = c.effect;
      if (e.type !== "income") return "";
      const [lo, hi] = [n.bandScale[0], n.bandScale[n.bandScale.length - 1]].map((s) => Math.floor(e.supply * s));
      return t("tip.income", { n: e.supply, lo, hi });
    },
  },
  train: { icon: "train", long: (c, _n, t) => (c.effect.type === "training" ? t("tip.train", { interval: c.effect.interval_s, speed: c.effect.speed_m_s }) : "") },
  seats: { icon: "seats", long: (c, _n, t) => (c.effect.type === "bus" ? t("tip.seats", { speed: c.effect.speed_m_s, seats: c.effect.seats }) : "") },
};

/** A glossary entry in `lang` (the page's language by default). */
export function glossary(id: GlossaryId, lang: Language = language): GlossaryEntry {
  const g = GLOSSARY[id];
  const tr = (key: Key, vars: Record<string, string | number> = {}) => t(key, vars, lang);
  return { name: tr(`kw.${id}`), icon: g.icon, short: tr(`kw.${id}.short`), long: (c, n) => g.long(c, n, tr, lang) };
}

/** When a card can be played: prep, or while a wave runs. */
export type CardPhase = "prep" | "wave";

export interface CardFace {
  phase: CardPhase;
  kind: CardKind;
  rarity: CardDef["rarity"];
  cost: number;
  stats: [Keyword, string][];
  /** The card's sentence, then "Doesn't stack" on a zone or buff card. */
  line: string | null;
  /** The targeting ring, in meters: the weapon's range (garrison, unit),
   *  the strike's, buff's, gas trap's, broadcast station's or megaphone's
   *  area, where mines land or the lure's pull, the engineers' area, and
   *  the weapon's dead zone (0 without one). Fences, gates, quarantine
   *  zones, corridors, spike strips, fuel ditches, safe zones, training
   *  centers, looting depots, the evac bus and logistics cards have none. */
  reach: { radius: number; deadZone: number } | null;
  /** Card keyword names in the language, in cards.json order. */
  keywords: string[];
}

export function cardFace(c: CardDef, lang: Language = language): CardFace {
  const e = c.effect;
  const num = (v: number) => formatNumber(v, { useGrouping: false }, lang);
  const s: [Keyword, string][] = [];
  const weapon = (w: WeaponDef, withDamage: boolean) => {
    s.push(["range", `${num(w.range_m)} m`]);
    if (withDamage) s.push(["damage", num(w.damage)]);
    s.push(["fire_rate", `${num(w.fire_rate)}/s`]);
  };
  switch (e.type) {
    case "fence":
      s.push(["length", `${num(e.length_m)} m`], ["toughness", num(e.cell_hp)]);
      break;
    case "quarantine":
      s.push(["length", `${num(e.length_m)} m`]);
      break;
    case "gate":
      s.push(["gates", `×${num(e.gates)}`], ["toughness", num(e.cell_hp)]);
      break;
    case "garrison":
      s.push(["buildings", `×${num(e.buildings)}`]);
      weapon(e.weapon, true);
      if (e.weapon.min_range_m) s.push(["dead_zone", `${num(e.weapon.min_range_m)} m`]);
      if (e.weapon.splash_m) s.push(["splash", `${num(e.weapon.splash_m)} m`]);
      break;
    case "strike":
      s.push(["delay", `${num(e.delay_s)} s`], ["area", `${num(e.radius_m)} m`], ["damage", e.damage >= 1000 ? "∞" : num(e.damage)]);
      if (e.pulses > 1) s.push(["burn", `${num(e.pulses * e.interval_s)} s`]);
      break;
    case "unit":
      s.push(["delay", `${num(e.delay_s)} s`], ["scatter", `${num(e.scatter_m ?? 0)} m`]);
      weapon(e.weapon, false);
      break;
    case "troop":
      if (e.behaviour === "patrol") s.push(["route", `${num(e.speed_m_s)} m/s`], ["toughness", num(e.hp ?? 0)]);
      else if (e.behaviour !== "river") s.push(["units", `×${num(e.units)}`]);
      if (e.behaviour === "guard" || e.behaviour === "protect" || e.behaviour === "river") s.push(["area", `${num(e.radius_m ?? 0)} m`]);
      weapon(e.weapon, false);
      break;
    case "spikes":
      s.push(["length", `${num(e.length_m)} m`], ["damage", num(e.damage)]);
      break;
    case "gas":
      s.push(["area", `${num(e.radius_m)} m`], ["damage", num(e.damage)]);
      break;
    case "ditch":
      s.push(["length", `${num(e.length_m)} m`], ["damage", num(e.damage)], ["burn", `${num(e.burn_s)} s`]);
      break;
    case "mines":
      s.push(["area", `${num(e.radius_m)} m`], ["damage", num(e.damage)], ["scatter", `${num(e.scatter_m)} m`]);
      break;
    case "lure":
      s.push(["pull", `${num(e.radius_m)} m`]);
      if (e.hp) s.push(["toughness", num(e.hp)]);
      if (e.duration_s) s.push(["duration", `${num(e.duration_s)} s`]);
      break;
    case "draw":
      s.push(["draw", num(e.cards)]);
      break;
    case "draw_first":
      s.push(["draw", "1"]);
      break;
    case "shelter":
      s.push(["shelter", num(e.capacity)]);
      if (e.hp_factor !== 1) s.push(["toughness", `×${num(e.hp_factor)}`]);
      break;
    case "corridor":
      s.push(["length", `${num(e.length_m)} m`]);
      break;
    case "broadcast":
    case "alert":
      s.push(["area", `${num(e.radius_m)} m`]);
      break;
    case "repair":
      s.push(["area", `${num(e.radius_m)} m`], ["repair", `${num(e.hp_per_s)}/s`]);
      break;
    case "income":
      s.push(["income", `+${num(e.supply)}`]);
      break;
    case "training":
      s.push(["shelter", num(e.capacity)], ["train", `${num(e.interval_s)} s`]);
      weapon(e.weapon, false);
      break;
    case "bus":
      s.push(["seats", num(e.seats)], ["toughness", num(e.hp)]);
      break;
    case "garrison_buff":
      s.push(["area", `${num(e.radius_m)} m`]);
      if (e.range_bonus) s.push(["range", `+${pct(e.range_bonus, lang)}`]);
      if (e.fire_rate_bonus) s.push(["fire_rate", `+${pct(e.fire_rate_bonus, lang)}`]);
      break;
  }
  const reach =
    e.type === "fence" || e.type === "quarantine" || e.type === "gate" || e.type === "spikes" || e.type === "ditch" || e.type === "draw" || e.type === "draw_first" || e.type === "reorder" || e.type === "recover" || e.type === "shelter" || e.type === "corridor" || e.type === "income" || e.type === "training" || e.type === "bus" ? null
    : e.type === "strike" || e.type === "lure" || e.type === "garrison_buff" || e.type === "gas" || e.type === "broadcast" || e.type === "alert" || e.type === "repair" ? { radius: e.radius_m, deadZone: 0 }
    : e.type === "mines" ? { radius: e.scatter_m, deadZone: 0 }
    : { radius: e.weapon.range_m, deadZone: e.weapon.min_range_m ?? 0 };
  // Zones (DECISIONS.md, "Zones don't stack"): spike strips, gas, fuel
  // ditches and strikes of more than one pulse (napalm); and buffs ("Buffs
  // don't stack"): garrison buffs and engineers.
  const noStack = e.type === "spikes" || e.type === "gas" || e.type === "ditch" || (e.type === "strike" && e.pulses > 1) || e.type === "garrison_buff" || e.type === "repair";
  const line = [cardText(c, "line", lang), noStack ? t("face.noStack", {}, lang) : undefined].filter(Boolean).join(" ") || null;
  return { phase: c.kind === "tactical" ? "wave" : "prep", kind: c.kind, rarity: c.rarity, cost: c.cost, stats: s, line, reach,
    keywords: (c.keywords ?? []).map((k) => t(`kw.${k}`, {}, lang)) };
}

/** The badge on a card the core says can't be played now: the phase it
 *  waits for, otherwise the supply (the core checks the phase first). */
export function unplayableBadge(phase: CardPhase, matchPhase: MatchPhase, lang: Language = language): string {
  if (phase === "wave" && matchPhase !== "running") return t("badge.wave", {}, lang);
  if (phase === "prep" && matchPhase !== "prep") return t("badge.prep", {}, lang);
  return t("badge.supply", {}, lang);
}
