// The card face module (src/ui/cardface.ts): what a Poster card shows for
// every card in cards.json, the glossary's tooltips with each card's own
// numbers, and the badge on a card that can't be played.
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { GLOSSARY, KEYWORDS, cardFace, cardText, gameNumbers, glossary, starterDeckName, toughnessWord, unplayableBadge, type CardDef, type GlossaryId } from "../../src/ui/cardface";
import { ICONS } from "../../src/ui/icons";
import { fr as FR } from "../../src/i18n/fr";
import { REPO } from "./fixtures";

const CARDS_FILE = JSON.parse(readFileSync(`${REPO}cards.json`, "utf8"));
const CARDS = CARDS_FILE.cards as CardDef[];
const CONFIG = JSON.parse(readFileSync(`${REPO}config.default.json`, "utf8"));
const NUMBERS = gameNumbers(CONFIG, CARDS_FILE.deck_rules);
const card = (id: string) => CARDS.find((c) => c.id === id)!;
const tip = (id: GlossaryId, c: CardDef, n = NUMBERS) => glossary(id).long(c, n);

// Hand-written from cards.json: [keyword, display value] in card order.
const EXPECTED: Record<string, [string, string][]> = {
  light_fence: [["length", "400 m"], ["toughness", "300"]],
  barbed_wire: [["length", "200 m"], ["toughness", "120"]],
  heavy_stockade: [["length", "100 m"], ["toughness", "2400"]],
  concrete_barriers: [["length", "300 m"], ["toughness", "1800"]],
  quarantine_zone: [["length", "150 m"]],
  checkpoint: [["gates", "×2"], ["toughness", "600"]],
  safe_house: [["shelter", "40"]],
  fortified_shelter: [["shelter", "40"], ["toughness", "×3"]],
  evacuation_corridor: [["length", "300 m"]],
  broadcast_station: [["area", "150 m"]],
  megaphone: [["area", "60 m"]],
  rifles: [["buildings", "×3"], ["range", "40 m"], ["damage", "34"], ["fire_rate", "2/s"]],
  hunting_rifles: [["buildings", "×2"], ["range", "55 m"], ["damage", "50"], ["fire_rate", "1/s"]],
  militia: [["buildings", "×4"], ["range", "25 m"], ["damage", "34"], ["fire_rate", "1/s"]],
  machine_gun_nest: [["buildings", "×1"], ["range", "35 m"], ["damage", "25"], ["fire_rate", "8/s"]],
  mortar: [["buildings", "×2"], ["range", "90 m"], ["damage", "60"], ["fire_rate", "0.5/s"], ["dead_zone", "20 m"], ["splash", "8 m"]],
  anti_tank_team: [["buildings", "×1"], ["range", "50 m"], ["damage", "200"], ["fire_rate", "0.5/s"]],
  sniper_nest: [["buildings", "×1"], ["range", "120 m"], ["damage", "100"], ["fire_rate", "0.67/s"]],
  grenades: [["delay", "1 s"], ["area", "8 m"], ["damage", "100"]],
  paratrooper: [["delay", "10 s"], ["scatter", "15 m"], ["range", "30 m"], ["fire_rate", "5/s"]],
  napalm: [["delay", "3 s"], ["area", "20 m"], ["damage", "25"], ["burn", "12 s"]],
  airstrike: [["delay", "5 s"], ["area", "40 m"], ["damage", "∞"]],
  armored_patrol: [["route", "5 m/s"], ["toughness", "1000"], ["range", "40 m"], ["fire_rate", "8/s"]],
  spike_strip: [["length", "30 m"], ["damage", "20"]],
  landmines: [["area", "8 m"], ["damage", "150"], ["scatter", "10 m"]],
  gas_trap: [["area", "15 m"], ["damage", "15"]],
  fuel_ditch: [["length", "60 m"], ["damage", "25"], ["burn", "10 s"]],
  bait: [["pull", "80 m"], ["toughness", "300"]],
  car_alarm: [["pull", "100 m"], ["duration", "10 s"]],
  radio_hq: [["draw", "2"]],
  quartermaster: [["draw", "1"]],
  logistics_officer: [],
  scavenge: [],
  observation_post: [["area", "60 m"], ["range", "+15%"]],
  ammo_depot: [["area", "60 m"], ["fire_rate", "+25%"]],
  police_patrol: [["units", "×2"], ["area", "30 m"], ["range", "25 m"], ["fire_rate", "1/s"]],
  infantry_squad: [["units", "×4"], ["range", "40 m"], ["fire_rate", "2/s"]],
  escort_team: [["units", "×3"], ["area", "60 m"], ["range", "40 m"], ["fire_rate", "2/s"]],
  engineer_corps: [["area", "80 m"], ["repair", "5/s"]],
  looting_depot: [["income", "+2"]],
  training_center: [["shelter", "10"], ["train", "10 s"], ["range", "25 m"], ["fire_rate", "1/s"]],
  evac_bus: [["seats", "30"], ["toughness", "500"]],
  river_patrol: [["area", "60 m"], ["range", "35 m"], ["fire_rate", "8/s"]],
};

const LINES: Record<string, string> = {
  quarantine_zone: "Slows everyone inside. Never wears out.",
  anti_tank_team: "Aims at the toughest zombie in range.",
  sniper_nest: "One shot, one kill. Aims at the farthest zombie in range.",
  paratrooper: "Lands near the point and hunts.",
  airstrike: "Every undead in the area dies.",
  armored_patrol: "Loops its route all wave. Zombies can wreck it.",
  police_patrol: "Guards its point all wave.",
  infantry_squad: "Hunts the nearest zombie all wave.",
  escort_team: "Follows the fleeing civilians nearby all wave.",
  spike_strip: "Slows each zombie crossing it for 2 s. Doesn't stack: only the strongest applies.",
  landmines: "3 mines. Each bursts once, hurting people too.",
  gas_trap: "Hurts everyone inside, people too. Doesn't stack: only the strongest applies.",
  fuel_ditch: "Lit by the first zombie: burns 10 s. Doesn't stack: only the strongest applies.",
  napalm: "Doesn't stack: only the strongest applies.",
  quartermaster: "Draws the first fortification from the top of the deck.",
  logistics_officer: "Puts the top 3 cards of the deck back in your order.",
  scavenge: "Takes a card of your choice back from the discard.",
  safe_house: "Shelters 40 civilians (scales).",
  fortified_shelter: "Shelters 40 civilians (scales), HP x3.",
  evacuation_corridor: "Civilians on it run to its safe zone, x1.5, untired.",
  broadcast_station: "Sends civilians around it to a safe zone.",
  megaphone: "Sends civilians nearby to a safe zone now.",
  engineer_corps: "Repairs fences and buildings nearby during the wave. Doesn't stack: only the strongest applies.",
  observation_post: "Doesn't stack: only the strongest applies.",
  ammo_depot: "Doesn't stack: only the strongest applies.",
  looting_depot: "+2 supply every later wave (scales).",
  training_center: "Shelters 10; one leaves as militia every 10 s.",
  evac_bus: "Picks civilians up and drives them to a safe zone.",
  river_patrol: "Guards a stretch of water. Played on water.",
};

// The targeting ring: weapon range (garrison, unit), strike area, where mines
// land or lure pull, and the weapon's dead zone (0 without one); fences,
// quarantine zones, spike strips and logistics cards have none.
const REACH: Record<string, { radius: number; deadZone: number } | null> = {
  light_fence: null,
  barbed_wire: null,
  heavy_stockade: null,
  concrete_barriers: null,
  quarantine_zone: null,
  checkpoint: null,
  safe_house: null,
  fortified_shelter: null,
  evacuation_corridor: null,
  broadcast_station: { radius: 150, deadZone: 0 },
  megaphone: { radius: 60, deadZone: 0 },
  rifles: { radius: 40, deadZone: 0 },
  hunting_rifles: { radius: 55, deadZone: 0 },
  militia: { radius: 25, deadZone: 0 },
  machine_gun_nest: { radius: 35, deadZone: 0 },
  mortar: { radius: 90, deadZone: 20 },
  anti_tank_team: { radius: 50, deadZone: 0 },
  sniper_nest: { radius: 120, deadZone: 0 },
  grenades: { radius: 8, deadZone: 0 },
  paratrooper: { radius: 30, deadZone: 0 },
  napalm: { radius: 20, deadZone: 0 },
  airstrike: { radius: 40, deadZone: 0 },
  armored_patrol: { radius: 40, deadZone: 0 },
  spike_strip: null,
  landmines: { radius: 10, deadZone: 0 },
  gas_trap: { radius: 15, deadZone: 0 },
  fuel_ditch: null,
  bait: { radius: 80, deadZone: 0 },
  car_alarm: { radius: 100, deadZone: 0 },
  radio_hq: null,
  quartermaster: null,
  logistics_officer: null,
  scavenge: null,
  observation_post: { radius: 60, deadZone: 0 },
  ammo_depot: { radius: 60, deadZone: 0 },
  police_patrol: { radius: 25, deadZone: 0 },
  infantry_squad: { radius: 40, deadZone: 0 },
  escort_team: { radius: 40, deadZone: 0 },
  engineer_corps: { radius: 80, deadZone: 0 },
  looting_depot: null,
  training_center: null,
  evac_bus: null,
  river_patrol: { radius: 35, deadZone: 0 },
};

// Card keywords, by name, from cards.json.
const CARD_KEYWORDS: Record<string, string[]> = {
  barbed_wire: ["Surplus"],
  logistics_officer: ["Surplus"],
  airstrike: ["Consumable"],
  looting_depot: ["Consumable"],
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

  it("a strike of more than one pulse is a zone that doesn't stack, a one-shot strike is not", () => {
    const strike = (pulses: number): CardDef => ({
      id: "x", name: "X", rarity: "common", kind: "tactical", cost: 1,
      effect: { type: "strike", delay_s: 2, radius_m: 10, damage: 10, pulses, interval_s: 0.5 },
    });
    expect(cardFace(strike(1)).line).toBe(null);
    expect(cardFace(strike(2)).line).toBe("Doesn't stack: only the strongest applies.");
  });

  it("every keyword, kind, phase, supply and rarity has an icon in the sprite", () => {
    for (const k of KEYWORDS) expect(ICONS, k).toHaveProperty(k);
    for (const k of ["fortification", "armament", "buff", "tactical", "troop", "trap", "lure", "logistics", "prep", "wave", "supply", "rarity"]) expect(ICONS, k).toHaveProperty(k);
  });
});

// Hand-computed from cards.json and config.default.json (zombie HP 100,
// fence damage 10 HP/s, zombie speed 7.5 m/s): every keyword of every card.
const TIPS: Record<string, Record<string, string>> = {
  light_fence: {
    length: "Up to 400 m of fence, placed corner by corner.",
    toughness: "Each segment has 300 HP (medium). A zombie claws at 10 HP per second, so a lone zombie needs ~30 s to break through.",
  },
  barbed_wire: {
    length: "Up to 200 m of fence, placed corner by corner.",
    toughness: "Each segment has 120 HP (low). A zombie claws at 10 HP per second, so a lone zombie needs ~12 s to break through.",
  },
  heavy_stockade: {
    length: "Up to 100 m of fence, placed corner by corner.",
    toughness: "Each segment has 2,400 HP (very high). A zombie claws at 10 HP per second, so a lone zombie needs ~240 s to break through.",
  },
  concrete_barriers: {
    length: "Up to 300 m of fence, placed corner by corner.",
    toughness: "Each segment has 1,800 HP (high). A zombie claws at 10 HP per second, so a lone zombie needs ~180 s to break through.",
  },
  quarantine_zone: {
    length:
      "Up to 150 m of junk 6 m wide, placed corner by corner. Everyone inside moves at ×0.4; zombies go around it when they can. It never wears out.",
  },
  checkpoint: {
    gates: "Places 2 gates: click the fence where each one goes. Civilians walk through a gate, zombies must break it.",
    toughness: "Each segment has 600 HP (high). A zombie claws at 10 HP per second, so a lone zombie needs ~60 s to break through.",
  },
  safe_house: {
    shelter: "Fleeing civilians head for the nearest safe zone with room and take refuge inside: 40 here, 30 to 60 by the building's size. No bite reaches them while it stands, and they come out when the wave ends. Zombies go for its doors once someone is inside: if they break in, half run out and half turn.",
  },
  evacuation_corridor: {
    length: "A route up to 300 m long over open ground, ending on a safe zone. Civilians on it run to its end at ×1.5 their speed, never tiring, while the safe zone has room.",
  },
  broadcast_station: {
    area: "While its building stands, civilians up to 150 m around the building wake and head to the nearest safe zone with room, more on a big building (it scales with the building's size).",
  },
  megaphone: {
    area: "Civilians within 60 m of the point head to the nearest safe zone with room at once, for the rest of the wave.",
  },
  fortified_shelter: {
    shelter: "Fleeing civilians head for the nearest safe zone with room and take refuge inside: 40 here, 30 to 60 by the building's size. No bite reaches them while it stands, and they come out when the wave ends. Zombies go for its doors once someone is inside: if they break in, half run out and half turn.",
    toughness: "The building has 3× the HP of its size: 4,500 to 36,000 HP, small to landmark. A zombie breaks doors at 10 HP per second.",
  },
  rifles: {
    buildings: "Arms 3 buildings: click each one on the map.",
    range: "Fires at zombies up to 40 m around the building.",
    damage: "34 damage per hit. Zombies have 100 HP, so one needs 3 hits.",
    fire_rate: "2 shots per second: 68 damage per second, about one zombie every 1.5 s.",
  },
  hunting_rifles: {
    buildings: "Arms 2 buildings: click each one on the map.",
    range: "Fires at zombies up to 55 m around the building.",
    damage: "50 damage per hit. Zombies have 100 HP, so one needs 2 hits.",
    fire_rate: "1 shot per second: 50 damage per second, about one zombie every 2.0 s.",
  },
  militia: {
    buildings: "Arms 4 buildings: click each one on the map.",
    range: "Fires at zombies up to 25 m around the building.",
    damage: "34 damage per hit. Zombies have 100 HP, so one needs 3 hits.",
    fire_rate: "1 shot per second: 34 damage per second, about one zombie every 3.0 s.",
  },
  machine_gun_nest: {
    buildings: "Arms 1 building: click each one on the map.",
    range: "Fires at zombies up to 35 m around the building.",
    damage: "25 damage per hit. Zombies have 100 HP, so one needs 4 hits.",
    fire_rate: "8 shots per second: 200 damage per second, about one zombie every 0.5 s.",
  },
  mortar: {
    buildings: "Arms 2 buildings: click each one on the map.",
    range: "Fires at zombies up to 90 m around the building.",
    damage: "60 damage per hit. Zombies have 100 HP, so one needs 2 hits.",
    fire_rate: "0.5 shots per second: 30 damage per second, about one zombie every 4.0 s.",
    dead_zone: "Can't fire at zombies closer than 20 m to the building. Cover it with another weapon or a fence.",
    splash: "Each shell hits every zombie within 8 m of where it lands.",
  },
  anti_tank_team: {
    buildings: "Arms 1 building: click each one on the map.",
    range: "Fires at zombies up to 50 m around the building.",
    damage: "200 damage per hit. Zombies have 100 HP, so one needs 1 hit.",
    fire_rate: "0.5 shots per second: 100 damage per second, about one zombie every 2.0 s.",
  },
  sniper_nest: {
    buildings: "Arms 1 building: click each one on the map.",
    range: "Fires at zombies up to 120 m around the building.",
    damage: "100 damage per hit. Zombies have 100 HP, so one needs 1 hit.",
    fire_rate: "0.67 shots per second: 67 damage per second, about one zombie every 1.5 s.",
  },
  grenades: {
    delay: "Lands 1 s after you pick the point. Zombies run 7.5 m/s, about 8 m in that time: aim where they will be.",
    area: "Hits everything within 8 m of the point.",
    damage: "100 damage per hit. Zombies have 100 HP, so one needs 1 hit.",
  },
  paratrooper: {
    delay: "Arrives 10 s after you pick the point.",
    scatter: "Lands somewhere within 15 m of the point you pick, then hunts the nearest zombie at 4 m/s. Zombies can bite it.",
    range: "Fires at zombies up to 30 m away.",
    fire_rate: "5 shots per second: 170 damage per second, about one zombie every 0.6 s.",
  },
  napalm: {
    delay: "Lands 3 s after you pick the point. Zombies run 7.5 m/s, about 23 m in that time: aim where they will be.",
    area: "Hits everything within 20 m of the point.",
    damage: "25 damage per hit. Zombies have 100 HP, so one needs 4 hits.",
    burn: "The area burns for 12 s, dealing 25 damage every second to anything inside (300 in total).",
  },
  airstrike: {
    delay: "Lands 5 s after you pick the point. Zombies run 7.5 m/s, about 38 m in that time: aim where they will be.",
    area: "Hits everything within 40 m of the point.",
    damage: "Kills every zombie it hits.",
  },
  armored_patrol: {
    route: "Loops the route you draw at 5 m/s from the wave start, firing at zombies in range on the way.",
    toughness: "The car has 1,000 HP. A zombie claws at 10 HP per second, so a lone zombie needs ~100 s to wreck it.",
    range: "Fires at zombies up to 40 m away.",
    fire_rate: "8 shots per second: 272 damage per second, about one zombie every 0.4 s.",
  },
  spike_strip: {
    length: "A strip up to 30 m long, dragged across a street.",
    damage: "20 damage per hit. Zombies have 100 HP, so one needs 5 hits.",
  },
  gas_trap: {
    area: "Hits everyone within 15 m of the point every second while a wave runs, people included, for the rest of the match.",
    damage: "15 damage per hit. Zombies have 100 HP, so one needs 7 hits.",
  },
  fuel_ditch: {
    length: "A ditch up to 60 m long, dragged across a street.",
    damage: "25 damage per hit. Zombies have 100 HP, so one needs 4 hits.",
    burn: "The first zombie to reach it lights it: it burns for 10 s, dealing 25 damage every second to anything on it, people included (250 in total), then it is gone.",
  },
  landmines: {
    area: "Each mine that bursts hits everyone within 8 m of it, people included.",
    damage: "150 damage per hit. Zombies have 100 HP, so one needs 1 hit.",
    scatter: "The 3 mines land somewhere within 10 m of the point you pick.",
  },
  bait: {
    pull: "Zombies within 80 m with a clear line to it (no building, water or fence in between) head for it instead of following their route. A civilian or soldier within their reach still comes first.",
    toughness: "The bait has 300 HP. A zombie claws at 10 HP per second, so a lone zombie needs ~30 s to destroy it.",
  },
  car_alarm: {
    pull: "Zombies within 100 m with a clear line to it (no building, water or fence in between) head for it instead of following their route. A civilian or soldier within their reach still comes first.",
    duration: "Rings for 10 s, then the zombies go back to their route.",
  },
  radio_hq: {
    draw: "Draws 2 cards from the top of the deck. If the deck runs out, the discard pile is shuffled into it.",
  },
  quartermaster: {
    draw: "Draws the first fortification card from the top of the deck, if there is one. The rest of the deck keeps its order.",
  },
  logistics_officer: {},
  scavenge: {},
  observation_post: {
    area: "Reaches the garrisons with any part within 60 m around the building, more on a big building (it scales with the building's size).",
    range: "Garrisons in the area reach 15% farther.",
  },
  ammo_depot: {
    area: "Reaches the garrisons with any part within 60 m around the building, more on a big building (it scales with the building's size).",
    fire_rate: "Garrisons in the area fire 25% faster.",
  },
  police_patrol: {
    units: "2 soldiers land within 5 m of the point you pick when the wave starts, and stay all wave. Zombies can bite them.",
    area: "Each stays within 30 m of the point you pick, going after the zombies that come near.",
    range: "Fires at zombies up to 25 m away.",
    fire_rate: "1 shot per second: 34 damage per second, about one zombie every 3.0 s.",
  },
  infantry_squad: {
    units: "4 soldiers land within 5 m of the point you pick when the wave starts, and stay all wave. Zombies can bite them.",
    range: "Fires at zombies up to 40 m away.",
    fire_rate: "2 shots per second: 68 damage per second, about one zombie every 1.5 s.",
  },
  escort_team: {
    units: "3 soldiers land within 5 m of the point you pick when the wave starts, and stay all wave. Zombies can bite them.",
    area: "Each follows the fleeing civilians within 60 m of it, firing as it goes.",
    range: "Fires at zombies up to 40 m away.",
    fire_rate: "2 shots per second: 68 damage per second, about one zombie every 1.5 s.",
  },
  engineer_corps: {
    area: "Reaches the fence segments with any cell, and the held buildings with any part, within 80 m around the building, more on a big building (it scales with the building's size).",
    repair: "While a wave runs, each fence segment and held building in the area gets back 5 HP per second, up to its full HP: a whole segment, however long. Broken cells and overrun buildings stay so.",
  },
  looting_depot: {
    income: "Pays 2 supply at the start of every later wave while it stays on the map: 1 to 3 by the building's size. Nothing in the wave you play it.",
  },
  training_center: {
    shelter: "Fleeing civilians head for the nearest safe zone with room and take refuge inside: 10 here, 8 to 15 by the building's size. No bite reaches them while it stands, and they come out when the wave ends. Zombies go for its doors once someone is inside: if they break in, half run out and half turn.",
    train: "Every 10 s of a wave, one civilian inside comes out as militia and hunts the nearest zombie at 4 m/s until the wave ends. Militia no longer count as civilians, and zombies can bite them.",
    range: "Fires at zombies up to 25 m away.",
    fire_rate: "1 shot per second: 34 damage per second, about one zombie every 3.0 s.",
  },
  evac_bus: {
    seats: "From the wave start it drives at 10 m/s to the nearest civilians and picks them up, 30 at most, then takes them to the nearest safe zone with room and goes again. No bite reaches them on board.",
    toughness: "The bus has 500 HP. A zombie claws at 10 HP per second, so a lone zombie needs ~50 s to wreck it.",
  },
  river_patrol: {
    area: "A boat on the water within 60 m of the point you pick, which must be on a river or canal. It sails after the zombies that come near.",
    range: "Fires at zombies up to 35 m away.",
    fire_rate: "8 shots per second: 200 damage per second, about one zombie every 0.5 s.",
  },
};

describe("keyword tooltips", () => {
  for (const c of CARDS)
    it(`${c.id}: every stat keyword explains itself with the card's numbers`, () => {
      const f = cardFace(c);
      expect(Object.fromEntries(f.stats.map(([k]) => [k, tip(k, c)]))).toEqual(TIPS[c.id]);
    });

  it("cost, phase, kind and rarity explain themselves from the config and deck rules", () => {
    const rifles = card("rifles");
    expect(tip("cost", rifles)).toBe(
      "Costs 3 supply. Winning a wave earns 6 supply, plus 1 for every 150 civilians still alive (the batch grows each wave, up to 800 in wave 8). Unspent supply carries over.",
    );
    expect(tip("prep", rifles)).toMatch(/^Play it during prep/);
    expect(tip("wave", rifles)).toMatch(/can't be played in prep/);
    for (const k of ["fortification", "armament", "buff", "tactical", "troop", "trap", "lure", "logistics"] as const) expect(tip(k, rifles)).not.toBe("");
    expect(tip("common", rifles)).toBe("Common: up to 3 copies in a 20-card deck.");
    expect(tip("uncommon", rifles)).toBe("Uncommon: up to 2 copies in a 20-card deck.");
    expect(tip("rare", rifles)).toBe("Rare: up to 1 copy in a 20-card deck.");
    expect(tip("legendary", rifles)).toBe("Legendary: up to 1 copy in a 20-card deck, and at most 2 legendaries per deck.");
  });

  it("card keywords explain themselves, Surplus with the config's supply", () => {
    expect(glossary("consumable").name).toBe("Consumable");
    expect(glossary("surplus").name).toBe("Surplus");
    expect(tip("consumable", card("airstrike"))).toMatch(/^Once played, the card is exiled instead of discarded/);
    expect(tip("tactical", card("airstrike"))).toMatch(/Then the card goes to the exile\.$/);
    expect(tip("tactical", card("grenades"))).toMatch(/Then the card goes to the discard pile\.$/);
    expect(tip("surplus", card("barbed_wire"))).toBe("Discarded unplayed when the next prep opens (not played, not kept), it gives 1 supply.");
    const richer = gameNumbers({ ...CONFIG, match: { ...CONFIG.match, surplus_supply: 2 } }, CARDS_FILE.deck_rules);
    expect(tip("surplus", card("barbed_wire"), richer)).toMatch(/it gives 2 supply\.$/);
  });

  it("toughness words at their boundaries", () => {
    expect([150, 151, 500, 501, 2000, 2001].map((hp) => toughnessWord(hp))).toEqual(["low", "medium", "medium", "high", "high", "very high"]);
  });

  it("numbers come from the config: zombie HP, fence damage, zombie speed, quarantine speed", () => {
    const tougher = gameNumbers({ ...CONFIG, zombie_hp: 200, zombie_fence_dps: 20, zombie_speed: 5, quarantine_speed_factor: 0.5 }, CARDS_FILE.deck_rules);
    expect(tip("length", card("quarantine_zone"), tougher)).toMatch(/Everyone inside moves at ×0.5;/);
    expect(tip("damage", card("mortar"), tougher)).toBe("60 damage per hit. Zombies have 200 HP, so one needs 4 hits.");
    expect(tip("fire_rate", card("mortar"), tougher)).toBe("0.5 shots per second: 30 damage per second, about one zombie every 8.0 s.");
    expect(tip("toughness", card("light_fence"), tougher)).toMatch(/claws at 20 HP per second, so a lone zombie needs ~15 s/);
    const bigger = gameNumbers({ ...CONFIG, match: { ...CONFIG.match, building_band_scale: [0.5, 1, 1.5, 2], building_hp: [100, 200, 300, 400] } }, CARDS_FILE.deck_rules);
    expect(tip("shelter", card("safe_house"), bigger)).toMatch(/40 here, 20 to 80 by the building's size/);
    expect(tip("toughness", card("fortified_shelter"), bigger)).toMatch(/300 to 1,200 HP/);
    expect(tip("fortification", card("safe_house"))).toMatch(/^Pick a building: fleeing civilians take refuge inside/);
    expect(tip("fortification", card("evacuation_corridor"))).toMatch(/^Draw it corner by corner over open ground, ending on a safe zone/);
    expect(tip("fortification", card("broadcast_station"))).toMatch(/^Pick a building: while it stands, civilians around it head/);
    const faster = gameNumbers({ ...CONFIG, corridor_speed_factor: 2 }, CARDS_FILE.deck_rules);
    expect(tip("length", card("evacuation_corridor"), faster)).toMatch(/at ×2 their speed/);
    expect(tip("income", card("looting_depot"), bigger)).toMatch(/: 1 to 4 by the building's size/);
    expect(tip("shelter", card("training_center"), bigger)).toMatch(/10 here, 5 to 20 by the building's size/);
    expect(tip("buff", card("engineer_corps"))).toMatch(/repair themselves; several engineers don't add up: only the strongest applies\.$/);
    expect(tip("buff", card("observation_post"))).toMatch(/buffs of different kinds combine; of one kind, only the strongest applies\.$/);
    expect(tip("buff", card("looting_depot"))).toMatch(/pays supply at the start of every later wave/);
    expect(tip("buff", card("training_center"))).toMatch(/come out armed/);
    expect(tip("delay", card("airstrike"), tougher)).toMatch(/Zombies run 5 m\/s, about 25 m/);
  });

  it("every glossary id has a name, an icon in the sprite, and short and long texts", () => {
    const ids: GlossaryId[] = [...KEYWORDS, "cost", "prep", "wave", "fortification", "armament", "buff", "tactical", "troop", "trap", "lure", "logistics", "common", "uncommon", "rare", "legendary", "consumable", "surplus"];
    expect(Object.keys(GLOSSARY).sort()).toEqual([...ids].sort());
    for (const id of ids) {
      const g = glossary(id);
      expect(g.name, id).not.toBe("");
      expect(ICONS, id).toHaveProperty(g.icon);
      expect(g.short, id).not.toBe("");
      expect(typeof g.long, id).toBe("function");
    }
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

describe("in French", () => {
  const fr = (id: GlossaryId, c: CardDef, n = NUMBERS) => glossary(id, "fr").long(c, n);
  const draw = (cards: number): CardDef => ({ id: "x", name: "X", rarity: "common", kind: "logistics", cost: 1, effect: { type: "draw", cards } });

  it("a card face shows its name, stats, line and keywords in French", () => {
    expect(cardText(card("sniper_nest"), "name", "fr")).toBe("Nid de tireur d'élite");
    expect(cardText(card("radio_hq"), "text", "fr")).toBe("Piochez 2 cartes.");
    expect(cardFace(card("sniper_nest"), "fr").line).toBe("Une balle, un mort. Vise le zombie le plus éloigné à portée.");
    expect(cardFace(card("mortar"), "fr").stats).toEqual([["buildings", "×2"], ["range", "90 m"], ["damage", "60"], ["fire_rate", "0,5/s"], ["dead_zone", "20 m"], ["splash", "8 m"]]);
    expect(cardFace(card("heavy_stockade"), "fr").stats).toEqual([["length", "100 m"], ["toughness", "2400"]]);
    expect(cardFace(card("observation_post"), "fr").stats[1][1]).toMatch(/^\+15\s%$/);
    expect(cardFace(card("napalm"), "fr").line).toBe("Ne se cumule pas : seul l'effet le plus fort s'applique.");
    expect(cardFace(card("gas_trap"), "fr").line).toBe("Blesse tous ceux qui s'y trouvent, humains compris. Ne se cumule pas : seul l'effet le plus fort s'applique.");
    expect(cardFace(card("airstrike"), "fr").keywords).toEqual(["Consommable"]);
    expect(cardFace(card("barbed_wire"), "fr").keywords).toEqual(["Surplus"]);
    expect(unplayableBadge("wave", "prep", "fr")).toBe("Vague seulement");
    expect(starterDeckName("civil_defence_issue", "Civil Defence Issue", "fr")).toBe("Dotation de la Défense civile");
  });

  it("glossary tooltips read in French with the card's numbers", () => {
    expect(glossary("fire_rate", "fr").name).toBe("Cadence");
    expect(glossary("consumable", "fr").short).toBe("Exilée une fois jouée.");
    expect(fr("damage", card("mortar"))).toBe("60 dégâts par coup. Les zombies ont 100 PV : il en faut 2 coups pour en abattre un.");
    expect(fr("fire_rate", card("mortar"))).toBe("0,5 tir par seconde : 30 dégâts par seconde, environ un zombie toutes les 4,0 s.");
    expect(fr("toughness", card("heavy_stockade"))).toBe("Chaque tronçon a 2 400 PV (résistance très élevée). Un zombie griffe à 10 PV par seconde : un zombie seul met ~240 s à passer.");
    expect(fr("length", card("quarantine_zone"))).toMatch(/avance à ×0,4 ;/);
    expect(fr("burn", card("fuel_ditch"))).toMatch(/infligeant 25 dégâts chaque seconde à tout ce qui s'y trouve/);
    expect(fr("range", card("observation_post"))).toMatch(/^Les garnisons de la zone portent 15\s% plus loin\.$/);
    expect(fr("draw", card("quartermaster"))).toMatch(/^Pioche la première carte fortification /);
    expect(fr("tactical", card("airstrike"))).toMatch(/La carte part ensuite en exil\.$/);
    expect(fr("cost", card("rifles"))).toBe(
      "Coûte 3 de ravitaillement. Gagner une vague rapporte 6 de ravitaillement, plus 1 pour chaque tranche de 150 civils encore en vie (la tranche grandit à chaque vague, jusqu'à 800 à la vague 8). Le ravitaillement non dépensé est conservé.",
    );
  });

  it("plurals at 0, 1 and 2: French counts 0 as singular, English does not", () => {
    expect([0, 1, 2].map((k) => fr("draw", draw(k)).split(" du dessus")[0])).toEqual(["Pioche 0 carte", "Pioche 1 carte", "Pioche 2 cartes"]);
    expect([0, 1, 2].map((k) => tip("draw", draw(k)).split(" from")[0])).toEqual(["Draws 0 cards", "Draws 1 card", "Draws 2 cards"]);
    const copies = (k: number) => gameNumbers(CONFIG, { ...CARDS_FILE.deck_rules, max_copies: { ...CARDS_FILE.deck_rules.max_copies, rare: k } });
    expect([0, 1, 2].map((k) => fr("rare", card("rifles"), copies(k)))).toEqual([0, 1, 2].map((k) => `Rare : jusqu'à ${k} exemplaire${k > 1 ? "s" : ""} dans un deck de 20 cartes.`));
    expect(fr("damage", card("landmines"))).toMatch(/il en faut 1 coup pour/);
  });

  it("a card or keyword without a French entry shows its English text", () => {
    expect(cardText(draw(2), "name", "fr")).toBe("X");
    expect(cardFace({ ...card("sniper_nest"), id: "unknown" }, "fr").line).toBe("One shot, one kill. Aims at the farthest zombie in range.");
    expect(starterDeckName("other", "Other deck", "fr")).toBe("Other deck");
    const saved = { ...FR };
    delete FR["kw.consumable"];
    delete FR["tip.surplus"];
    try {
      expect(glossary("consumable", "fr").name).toBe("Consumable");
      expect(cardFace(card("airstrike"), "fr").keywords).toEqual(["Consumable"]);
      expect(fr("surplus", card("barbed_wire"))).toBe("Discarded unplayed when the next prep opens (not played, not kept), it gives 1 supply.");
    } finally {
      Object.assign(FR, saved);
    }
  });
});
