//! Card definitions (`cards.json`), deck rules and `validate_deck`. The
//! match (hand, deck, supply, effects) is in `match_.rs`. See DECISIONS.md,
//! "Cards (T3)".

use serde::{Deserialize, Serialize};

use crate::config::Config;
use crate::sim::Weapon;

/// The repository's `cards.json`, embedded like the config.
pub const DEFAULT_CARDS_JSON: &str = include_str!("../../../cards.json");

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Rarity {
    Common,
    Uncommon,
    Rare,
    Legendary,
}

impl std::fmt::Display for Rarity {
    /// The rarity as the player reads it ("a common card").
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Rarity::Common => "common",
            Rarity::Uncommon => "uncommon",
            Rarity::Rare => "rare",
            Rarity::Legendary => "legendary",
        })
    }
}

/// When a card can be played: fortifications, armaments, buffs, troops,
/// traps, lures and logistics in prep, tactical cards while the wave runs.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CardKind {
    Fortification,
    Armament,
    /// A building card that improves the garrisons around it.
    Buff,
    Tactical,
    /// Soldiers or a vehicle deployed at the wave start, on the map all wave.
    Troop,
    Trap,
    Lure,
    /// Works the deck and the hand (draws), not the map.
    Logistics,
}

impl std::fmt::Display for CardKind {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            CardKind::Fortification => "fortification",
            CardKind::Armament => "armament",
            CardKind::Buff => "buff",
            CardKind::Tactical => "tactical",
            CardKind::Troop => "troop",
            CardKind::Trap => "trap",
            CardKind::Lure => "lure",
            CardKind::Logistics => "logistics",
        })
    }
}

/// A rule a card carries besides its effect (DECISIONS.md, "Card keywords").
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Keyword {
    /// Exiled for the rest of the match once played, instead of discarded.
    Consumable,
    /// Discarded unplayed at the end of a wave (not kept): `surplus_supply`.
    Surplus,
}

/// What a card's target must be.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TargetKind {
    Buildings,
    Polyline,
    Point,
    /// Up to the card's count of points (checkpoint gates).
    Points,
    /// No target: the card acts on the deck and the hand.
    None,
    /// The top cards of the deck in a new order (logistics officer).
    Order,
    /// One card of the discard (scavenge).
    Discard,
}

impl std::fmt::Display for TargetKind {
    /// What the player must click: "must target buildings / a line / a point".
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            TargetKind::Buildings => "buildings",
            TargetKind::Polyline => "a line",
            TargetKind::Point => "a point",
            TargetKind::Points => "points",
            TargetKind::None => "nothing",
            TargetKind::Order => "an order of the top cards of the deck",
            TargetKind::Discard => "a card in the discard",
        })
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
pub struct WeaponDef {
    pub range_m: f32,
    #[serde(default)]
    pub min_range_m: f32,
    pub damage: u16,
    /// Shots per second.
    pub fire_rate: f32,
    #[serde(default)]
    pub splash_m: f32,
    #[serde(default)]
    pub aim: Aim,
}

impl WeaponDef {
    pub fn weapon(&self, cfg: &Config) -> Weapon {
        Weapon { range_m: self.range_m, min_range_m: self.min_range_m, damage: self.damage, period_ticks: cfg.period_ticks(self.fire_rate), splash_m: self.splash_m, aim: self.aim }
    }
}

/// Which zombie in range a weapon shoots. Ties go to the lowest agent index
/// (for `Toughest`, to the nearest first).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Aim {
    #[default]
    Nearest,
    /// The farthest (sniper nest).
    Farthest,
    /// The one with the most HP left (anti-tank team).
    Toughest,
}

/// What a troop does all wave (docs/CARDS.md, "Troop"); the card decides it.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Behaviour {
    /// Go after the nearest zombie (paratrooper, infantry squad).
    Hunt,
    /// Hunt, but never step farther than the card's radius from its point.
    Guard,
    /// Follow the fleeing civilians within the card's radius.
    Protect,
    /// A vehicle looping a drawn route.
    Patrol,
    /// A boat that stays on water within the card's radius of its point,
    /// heading for the nearest zombie within that radius (river patrol).
    River,
}

/// A card's effect. Serialised with `"type"`: `fence`, `quarantine`, `gate`,
/// `garrison`, `unit`, `troop`, `strike`, `spikes`, `mines`, `gas`, `ditch`,
/// `lure`, `draw`, `draw_first`, `reorder`, `recover`, `garrison_buff`, `shelter`,
/// `corridor`, `broadcast`, `alert`, `repair`, `income`, `training`, `bus`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Effect {
    /// A fence polyline of at most `length_m` placed meters, `cell_hp` per cell.
    Fence { length_m: f32, cell_hp: f32 },
    /// Junk along a polyline of at most `length_m` placed meters (measured
    /// like a fence), covering the open cells within `width_m / 2` of it:
    /// everyone inside moves at `quarantine_speed_factor`, zombies plan
    /// around it like around a fence. No hp, never wears out.
    Quarantine { length_m: f32, width_m: f32 },
    /// Up to `gates` gates, each on the fence cells within `width_m / 2` of
    /// a point, `cell_hp` per cell (DECISIONS.md, "Checkpoint gates").
    Gate { gates: u32, width_m: f32, cell_hp: f32 },
    /// Garrison up to `buildings` revealed buildings with `weapon`.
    Garrison { buildings: u32, weapon: WeaponDef },
    /// A soldier landing `delay_s` after the play near a point (scattered
    /// by up to `scatter_m`), who hunts zombies at `speed_m_s` and can be
    /// bitten. Gone at the end of the wave.
    Unit {
        delay_s: f32,
        #[serde(default)]
        scatter_m: f32,
        speed_m_s: f32,
        weapon: WeaponDef,
    },
    /// Played in prep, deployed at the wave start, gone at its end:
    /// `units` soldiers near a point (scattered by up to `scatter_m`) moving
    /// at `speed_m_s` by `behaviour` (`radius_m`: how far a guard strays
    /// from its point, how far an escort looks for fleeing civilians), or,
    /// to patrol, one vehicle with `hp` looping a polyline.
    Troop {
        units: u32,
        behaviour: Behaviour,
        #[serde(default)]
        radius_m: f32,
        #[serde(default)]
        scatter_m: f32,
        speed_m_s: f32,
        #[serde(default)]
        hp: f32,
        weapon: WeaponDef,
    },
    /// `pulses` pulses of `damage` to every zombie within `radius_m` of a
    /// point, the first `delay_s` after the play, then every `interval_s`.
    Strike { delay_s: f32, radius_m: f32, damage: u16, pulses: u32, interval_s: f32 },
    /// A spike strip along a line of at most `length_m` placed meters, for
    /// the rest of the match: `damage` to each zombie crossing it, which is
    /// then slowed for `slow_s` (`Config::slow_factor`).
    Spikes { length_m: f32, damage: u16, slow_s: f32 },
    /// `mines` mines scattered within `scatter_m` of a point. Each bursts
    /// once, when a zombie comes within `trigger_m`: `damage` to every
    /// zombie within `radius_m`, and civilians there die.
    Mines { mines: u32, scatter_m: f32, trigger_m: f32, radius_m: f32, damage: u16 },
    /// A gas cloud around a point, for the rest of the match: every
    /// `interval_s` while a wave runs, `damage` to every zombie within
    /// `radius_m`, and people there die.
    Gas { radius_m: f32, damage: u16, interval_s: f32 },
    /// A fuel ditch along a line of at most `length_m` placed meters. The
    /// first zombie on it lights it: for `burn_s`, every `interval_s`,
    /// `damage` to every zombie on it, and people on it die; then it is gone.
    Ditch { length_m: f32, damage: u16, interval_s: f32, burn_s: f32 },
    /// A point every zombie within `radius_m` heads for: until zombies
    /// destroy its `hp` (bait), or for `duration_s` (car alarm). 0: no HP
    /// (can't be destroyed) / no time limit. A timed lure is tactical.
    Lure {
        radius_m: f32,
        #[serde(default)]
        hp: f32,
        #[serde(default)]
        duration_s: f32,
    },
    /// Draw `cards` cards (the discard is reshuffled if the deck runs out).
    Draw { cards: u32 },
    /// Draw the topmost card of `kind` in the deck, if any; the rest of the
    /// deck keeps its order and the discard is not reshuffled.
    DrawFirst { kind: CardKind },
    /// Look at the top `cards` cards of the deck (fewer if the deck holds
    /// fewer; the discard is not reshuffled) and put them back in the order
    /// the player chooses.
    Reorder { cards: u32 },
    /// Take the card the player chooses from the discard into the hand.
    Recover,
    /// On one building: garrisons within `radius_m` (scaled by the
    /// building's band) of it get `range_bonus` more range and
    /// `fire_rate_bonus` more shots per second (fractions, 0.15 = +15%).
    /// Several buffs on one garrison add up.
    GarrisonBuff {
        radius_m: f32,
        #[serde(default)]
        range_bonus: f32,
        #[serde(default)]
        fire_rate_bonus: f32,
    },
    /// A safe zone on one building: fleeing civilians take refuge inside,
    /// up to `capacity` (scaled by the building's band); its building HP
    /// is the band's times `hp_factor`.
    Shelter { capacity: u32, hp_factor: f32 },
    /// An evacuation corridor: a route of at most `length_m` placed meters
    /// on open ground, ending on a safe zone. Civilians on it follow it to
    /// its end at `corridor_speed_factor` times their flee speed, untired.
    Corridor { length_m: f32 },
    /// A broadcast station on one building: while it stands, civilians
    /// within `radius_m` (scaled by the building's band) wake and head to
    /// the nearest safe zone.
    Broadcast { radius_m: f32 },
    /// Civilians within `radius_m` of a point head to the nearest safe zone
    /// now (megaphone).
    Alert { radius_m: f32 },
    /// On one building: while a wave runs, the fence cells of every fence
    /// structure and the held buildings (garrisons, safe zones) within
    /// `radius_m` (scaled by the building's band) of it get back
    /// `hp_per_s`, up to their full HP (engineer corps).
    Repair { radius_m: f32, hp_per_s: f32 },
    /// On one building: `supply` (times the building's band scale, rounded
    /// down) when each later prep opens, while it is on the map (looting
    /// depot).
    Income { supply: u32 },
    /// A safe zone on one building for `capacity` civilians (scaled by the
    /// building's band), the band's building HP. While a wave runs, every
    /// `interval_s` one civilian inside comes out as militia: a soldier with
    /// `weapon` hunting zombies at `speed_m_s` (training center).
    Training { capacity: u32, interval_s: f32, speed_m_s: f32, weapon: WeaponDef },
    /// Played in prep at a point, from the wave start to its end: a bus
    /// with `hp` and `seats` driving at `speed_m_s` to the nearest civilians,
    /// who get on within `reach_m`, then to the nearest safe zone with room
    /// to let them in; zombies can wreck it (evac bus).
    Bus { seats: u32, speed_m_s: f32, hp: f32, reach_m: f32 },
}

impl Effect {
    pub fn target_kind(&self) -> TargetKind {
        match self {
            Effect::Fence { .. } | Effect::Quarantine { .. } | Effect::Spikes { .. } | Effect::Ditch { .. } | Effect::Corridor { .. } => TargetKind::Polyline,
            Effect::Gate { .. } => TargetKind::Points,
            Effect::Garrison { .. } | Effect::GarrisonBuff { .. } | Effect::Shelter { .. } | Effect::Broadcast { .. } | Effect::Repair { .. } | Effect::Income { .. } | Effect::Training { .. } => TargetKind::Buildings,
            Effect::Troop { behaviour: Behaviour::Patrol, .. } => TargetKind::Polyline,
            Effect::Unit { .. } | Effect::Troop { .. } | Effect::Bus { .. } | Effect::Strike { .. } | Effect::Mines { .. } | Effect::Gas { .. } | Effect::Lure { .. } | Effect::Alert { .. } => TargetKind::Point,
            Effect::Draw { .. } | Effect::DrawFirst { .. } => TargetKind::None,
            Effect::Reorder { .. } => TargetKind::Order,
            Effect::Recover => TargetKind::Discard,
        }
    }
    /// The card kind this effect belongs to.
    pub fn kind(&self) -> CardKind {
        match self {
            Effect::Fence { .. } | Effect::Quarantine { .. } | Effect::Gate { .. } | Effect::Shelter { .. } | Effect::Corridor { .. } | Effect::Broadcast { .. } => CardKind::Fortification,
            Effect::Garrison { .. } => CardKind::Armament,
            Effect::GarrisonBuff { .. } | Effect::Repair { .. } | Effect::Income { .. } | Effect::Training { .. } => CardKind::Buff,
            Effect::Unit { .. } | Effect::Strike { .. } | Effect::Alert { .. } => CardKind::Tactical,
            Effect::Troop { .. } | Effect::Bus { .. } => CardKind::Troop,
            Effect::Spikes { .. } | Effect::Mines { .. } | Effect::Gas { .. } | Effect::Ditch { .. } => CardKind::Trap,
            Effect::Lure { duration_s, .. } if *duration_s > 0.0 => CardKind::Tactical,
            Effect::Lure { .. } => CardKind::Lure,
            Effect::Draw { .. } | Effect::DrawFirst { .. } | Effect::Reorder { .. } | Effect::Recover => CardKind::Logistics,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct CardDef {
    pub id: String,
    pub name: String,
    pub rarity: Rarity,
    pub kind: CardKind,
    /// Supply spent to play it.
    pub cost: u32,
    #[serde(default)]
    pub text: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub keywords: Vec<Keyword>,
    pub effect: Effect,
}

impl CardDef {
    pub fn has(&self, k: Keyword) -> bool {
        self.keywords.contains(&k)
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct MaxCopies {
    pub common: u32,
    pub uncommon: u32,
    pub rare: u32,
    pub legendary: u32,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct DeckRules {
    pub deck_size: u32,
    pub max_copies: MaxCopies,
    pub max_legendaries: u32,
}

impl DeckRules {
    pub fn max_copies(&self, r: Rarity) -> u32 {
        match r {
            Rarity::Common => self.max_copies.common,
            Rarity::Uncommon => self.max_copies.uncommon,
            Rarity::Rare => self.max_copies.rare,
            Rarity::Legendary => self.max_copies.legendary,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct DeckEntry {
    pub card: String,
    pub copies: u32,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct StarterDeck {
    pub id: String,
    pub name: String,
    pub cards: Vec<DeckEntry>,
}

impl StarterDeck {
    /// The deck as a list of card ids (entries in file order).
    pub fn card_ids(&self) -> Vec<String> {
        self.cards.iter().flat_map(|e| std::iter::repeat(e.card.clone()).take(e.copies as usize)).collect()
    }
}

/// Every card, the deck rules and the starter decks.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct CardDb {
    pub deck_rules: DeckRules,
    pub starter_decks: Vec<StarterDeck>,
    pub cards: Vec<CardDef>,
}

/// Id of the starter deck every new player gets.
pub const STARTER_DECK: &str = "civil_defence_issue";

/// Why a deck is not legal. `validate_deck` returns all of them.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "error", rename_all = "snake_case")]
pub enum DeckError {
    /// The deck must have exactly `expected` cards.
    WrongSize { size: u32, expected: u32 },
    UnknownCard { card: String },
    /// More copies of a card than its rarity allows.
    TooManyCopies { card: String, rarity: Rarity, copies: u32, max: u32 },
    /// More legendary cards than allowed in one deck.
    TooManyLegendaries { count: u32, max: u32 },
}

impl std::fmt::Display for DeckError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            DeckError::WrongSize { size, expected } => write!(f, "a deck has exactly {expected} cards, this one has {size}"),
            DeckError::UnknownCard { card } => write!(f, "unknown card \"{card}\""),
            DeckError::TooManyCopies { card, rarity, copies, max } => write!(f, "{copies} copies of \"{card}\": at most {max} of a {rarity} card"),
            DeckError::TooManyLegendaries { count, max } => write!(f, "{count} legendary cards: at most {max} per deck"),
        }
    }
}

impl CardDb {
    pub fn from_json(s: &str) -> Result<CardDb, String> {
        let db: CardDb = serde_json::from_str(s).map_err(|e| format!("cards: {e}"))?;
        db.check()?;
        Ok(db)
    }

    pub fn default_cards() -> CardDb {
        CardDb::from_json(DEFAULT_CARDS_JSON).expect("cards.json is valid")
    }

    /// Internal consistency: unique ids, kinds matching effects, sane
    /// numbers, legal starter decks.
    fn check(&self) -> Result<(), String> {
        for (i, c) in self.cards.iter().enumerate() {
            if self.cards[..i].iter().any(|o| o.id == c.id) {
                return Err(format!("cards: duplicate id {}", c.id));
            }
            if c.effect.kind() != c.kind {
                return Err(format!("cards: {} is {:?} but its effect is {:?}", c.id, c.kind, c.effect.kind()));
            }
            let ok = match &c.effect {
                Effect::Fence { length_m, cell_hp } => *length_m > 0.0 && *cell_hp > 0.0,
                Effect::Quarantine { length_m, width_m } => *length_m > 0.0 && *width_m > 0.0,
                Effect::Gate { gates, width_m, cell_hp } => *gates > 0 && *width_m > 0.0 && *cell_hp > 0.0,
                Effect::Garrison { buildings, weapon } => *buildings > 0 && weapon.fire_rate > 0.0 && weapon.range_m > weapon.min_range_m,
                Effect::Unit { delay_s, speed_m_s, weapon, scatter_m } => *delay_s >= 0.0 && *scatter_m >= 0.0 && weapon.fire_rate > 0.0 && *speed_m_s > 0.0,
                Effect::Troop { units, behaviour, radius_m, scatter_m, speed_m_s, hp, weapon } => {
                    let by_behaviour = match behaviour {
                        Behaviour::Hunt => true,
                        Behaviour::Guard | Behaviour::Protect => *radius_m > 0.0,
                        Behaviour::River => *units == 1 && *radius_m > 0.0,
                        Behaviour::Patrol => *units == 1 && *hp > 0.0,
                    };
                    by_behaviour && *units > 0 && *scatter_m >= 0.0 && *speed_m_s > 0.0 && weapon.fire_rate > 0.0
                }
                Effect::Strike { delay_s, radius_m, pulses, interval_s, .. } => *delay_s >= 0.0 && *radius_m > 0.0 && *pulses > 0 && *interval_s > 0.0,
                Effect::Spikes { length_m, slow_s, .. } => *length_m > 0.0 && *slow_s >= 0.0,
                Effect::Mines { mines, scatter_m, trigger_m, radius_m, .. } => *mines > 0 && *scatter_m >= 0.0 && *trigger_m > 0.0 && *radius_m > 0.0,
                Effect::Gas { radius_m, interval_s, .. } => *radius_m > 0.0 && *interval_s > 0.0,
                Effect::Ditch { length_m, interval_s, burn_s, .. } => *length_m > 0.0 && *interval_s > 0.0 && *burn_s > 0.0,
                Effect::Lure { radius_m, hp, duration_s } => *radius_m > 0.0 && *hp >= 0.0 && *duration_s >= 0.0 && (*hp > 0.0 || *duration_s > 0.0),
                Effect::Draw { cards } => *cards > 0,
                Effect::DrawFirst { .. } | Effect::Recover => true,
                Effect::Reorder { cards } => *cards > 0,
                Effect::Shelter { capacity, hp_factor } => *capacity > 0 && *hp_factor > 0.0,
                Effect::Corridor { length_m } => *length_m > 0.0,
                Effect::Broadcast { radius_m } | Effect::Alert { radius_m } => *radius_m > 0.0,
                Effect::Repair { radius_m, hp_per_s } => *radius_m > 0.0 && *hp_per_s > 0.0,
                Effect::Income { supply } => *supply > 0,
                Effect::Training { capacity, interval_s, speed_m_s, weapon } => *capacity > 0 && *interval_s > 0.0 && *speed_m_s > 0.0 && weapon.fire_rate > 0.0,
                Effect::Bus { seats, speed_m_s, hp, reach_m } => *seats > 0 && *speed_m_s > 0.0 && *hp > 0.0 && *reach_m > 0.0,
                Effect::GarrisonBuff { radius_m, range_bonus, fire_rate_bonus } => {
                    *radius_m > 0.0 && *range_bonus >= 0.0 && *fire_rate_bonus >= 0.0 && *range_bonus + *fire_rate_bonus > 0.0
                }
            };
            if !ok {
                return Err(format!("cards: {} has invalid effect numbers", c.id));
            }
        }
        for d in &self.starter_decks {
            self.validate_deck(&d.card_ids()).map_err(|e| format!("cards: starter deck {}: {}", d.id, e[0]))?;
        }
        Ok(())
    }

    /// Index of a card id.
    pub fn index(&self, id: &str) -> Option<usize> {
        self.cards.iter().position(|c| c.id == id)
    }

    pub fn get(&self, id: &str) -> Option<&CardDef> {
        self.cards.iter().find(|c| c.id == id)
    }

    pub fn starter_deck(&self, id: &str) -> Option<&StarterDeck> {
        self.starter_decks.iter().find(|d| d.id == id)
    }

    /// The "Civil Defence Issue" starter deck as card ids.
    pub fn starter_deck_ids(&self) -> Vec<String> {
        self.starter_deck(STARTER_DECK).map(|d| d.card_ids()).unwrap_or_default()
    }

    /// Check a deck (card ids) against the deck rules. Returns every
    /// problem: size, unknown cards, copies per rarity, legendaries.
    pub fn validate_deck(&self, deck: &[String]) -> Result<(), Vec<DeckError>> {
        let r = &self.deck_rules;
        let mut errors = Vec::new();
        if deck.len() as u32 != r.deck_size {
            errors.push(DeckError::WrongSize { size: deck.len() as u32, expected: r.deck_size });
        }
        // Distinct ids in first-seen order (deterministic error order).
        let mut seen: Vec<(&str, u32)> = Vec::new();
        for id in deck {
            match seen.iter_mut().find(|(s, _)| *s == id.as_str()) {
                Some((_, n)) => *n += 1,
                None => seen.push((id.as_str(), 1)),
            }
        }
        let mut legendaries = 0;
        for &(id, copies) in &seen {
            match self.get(id) {
                None => errors.push(DeckError::UnknownCard { card: id.to_string() }),
                Some(c) => {
                    let max = r.max_copies(c.rarity);
                    if copies > max {
                        errors.push(DeckError::TooManyCopies { card: id.to_string(), rarity: c.rarity, copies, max });
                    }
                    if c.rarity == Rarity::Legendary {
                        legendaries += copies;
                    }
                }
            }
        }
        if legendaries > r.max_legendaries {
            errors.push(DeckError::TooManyLegendaries { count: legendaries, max: r.max_legendaries });
        }
        if errors.is_empty() {
            Ok(())
        } else {
            Err(errors)
        }
    }

    /// FNV-1a of the canonical JSON (T4 puts it in run records).
    pub fn content_hash(&self) -> u64 {
        let s = serde_json::to_string(self).expect("cards serialise");
        let mut h: u64 = 0xcbf2_9ce4_8422_2325;
        for &b in s.as_bytes() {
            h ^= b as u64;
            h = h.wrapping_mul(0x0000_0100_0000_01b3);
        }
        h
    }
}

/// `CardDb::validate_deck` with the embedded card list.
pub fn validate_deck(deck: &[String]) -> Result<(), Vec<DeckError>> {
    CardDb::default_cards().validate_deck(deck)
}
