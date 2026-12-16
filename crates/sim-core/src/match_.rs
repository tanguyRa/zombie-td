//! The 8-wave match: rings that grow every wave, newcomers, outbreaks per
//! wave, fatigue, persistence, retries. Owns a `Sim` and drives it wave by
//! wave. Every change goes through `Match::apply(Action)`; time goes through
//! `Match::step()`. See DECISIONS.md, "Match".

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use crate::cards::{Behaviour, CardDb, CardDef, CardKind, DeckError, Effect, Keyword, Rarity, TargetKind, WeaponDef};
use crate::config::Config;
use crate::grid::{slow_type, Grid, BUILDING, FENCE, GATE, NO_BUILDING, SLOW_NONE, WALK, WALL, WATER};
use crate::level::{self, Barrier, BarrierKind, Building, LevelPack, WaterArea};
use crate::rng::Pcg32;
use crate::sim::{AreaEffect, Clock, FuelDitch, GamePhase, GasTrap, Lure, Mine, NoClock, Outcome, Sim, SpikeStrip, Tower, Weapon, ABSENT, CIVILIAN, DEAD, NONE, SOLDIER};

/// Waves in a match.
pub const WAVES: u8 = 8;

/// RNG streams. Each system draws from `Pcg32::new(match seed, stream(system,
/// wave))`, so a system never shifts another one and a retry replays the
/// same draws. Ids are fixed forever (changing one changes every run).
pub mod streams {
    /// Newcomer placement when a ring is revealed.
    pub const SPAWN: u64 = 1;
    /// Outbreak cluster seeds.
    pub const OUTBREAK: u64 = 2;
    /// Civilian random walk while the wave runs.
    pub const WANDER: u64 = 3;
    /// Cosmetic random walk during prep (reset at Start, never affects play).
    pub const PREP_WANDER: u64 = 4;
    /// Deck shuffle, draws and reshuffles (T3).
    pub const DECK: u64 = 5;
    /// Card effects, e.g. a paratrooper's landing spot (T3).
    pub const CARD_EFFECTS: u64 = 6;
    /// Zombie type rolls when a zombie is made (outbreak, bites).
    pub const ZOMBIE_TYPE: u64 = 7;

    const TAG: u64 = 0x6d61_7463; // "matc"

    /// The PCG32 stream id of `system` in `wave` (1-based; 0 for match-wide).
    pub const fn stream(system: u64, wave: u8) -> u64 {
        (TAG << 24) | (system << 8) | wave as u64
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Phase {
    /// Placements allowed; agents wander cosmetically.
    Prep,
    /// The outbreak plays out.
    Running,
    /// No zombies or infected left (waves 1-7).
    WaveWon,
    /// Civilians fell below the defeat line: retry or restart.
    WaveLost,
    /// Wave 8 won.
    MatchWon,
}

impl std::fmt::Display for Phase {
    /// The phase as the player sees it ("not during prep", "... during a
    /// wave in progress").
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Phase::Prep => "prep",
            Phase::Running => "a wave in progress",
            Phase::WaveWon => "the won wave's result",
            Phase::WaveLost => "the lost wave's result",
            Phase::MatchWon => "the won match's result",
        })
    }
}

/// What a card is played on. Serialised externally tagged:
/// `{"buildings": [3, 4]}`, `{"polyline": [[x, y], ...]}`, `{"point": [x, y]}`,
/// `{"points": [[x, y], ...]}` (sim coordinates), `{"order": [2, 0, 1]}`,
/// `{"discard": 3}`, or `"none"`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Target {
    /// Building indices (armaments: up to the card's count, distinct).
    Buildings(Vec<u32>),
    /// A polyline (fences, patrol routes).
    Polyline(Vec<[f32; 2]>),
    /// A point (paratroopers, strikes).
    Point([f32; 2]),
    /// Points (checkpoint gates: up to the card's count).
    Points(Vec<[f32; 2]>),
    /// No target (logistics cards).
    None,
    /// The looked-at top cards of the deck, new next card first, each as
    /// its index in that top (0 = the next card): a permutation of them.
    Order(Vec<u32>),
    /// A discard index (oldest first).
    Discard(u32),
}

impl Target {
    pub fn kind(&self) -> TargetKind {
        match self {
            Target::Buildings(_) => TargetKind::Buildings,
            Target::Polyline(_) => TargetKind::Polyline,
            Target::Point(_) => TargetKind::Point,
            Target::Points(_) => TargetKind::Points,
            Target::None => TargetKind::None,
            Target::Order(_) => TargetKind::Order,
            Target::Discard(_) => TargetKind::Discard,
        }
    }
}

/// Everything a player (or a replay) can do to a match. Serialised as
/// `{"type": "play_card", "hand_index": 0, "target": {"point": [1, 2]}}`
/// etc.; it is the input log. Coordinates are sim coordinates (meters from
/// the grid origin).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Action {
    /// Play the card at `hand_index` on `target` (pays its supply cost).
    /// Fortifications and armaments in prep, tactical cards while running.
    PlayCard { hand_index: u32, target: Target },
    /// Prep only, once per wave, before any card is played: as many cards
    /// are drawn as the hand holds (the discard is reshuffled if the deck
    /// runs short), then the old hand goes to the bottom of the deck
    /// (`mulligan_cost`).
    Mulligan,
    /// Choose which unplayed cards (at most `hand_keep`) stay in hand for the
    /// next wave; the rest are discarded when its prep opens. Without a
    /// choice this wave, the first `hand_keep` cards of the hand stay; an
    /// empty list is a choice (keep nothing). The last choice counts.
    KeepCards { hand_indices: Vec<u32> },
    /// Prep only: restore a fence (broken cells too) or a garrison
    /// (overrun buildings too, crew back inside) to full hp for supply.
    /// `fence_id` is the structure's id (the name predates garrison repairs).
    Repair { fence_id: u32 },
    /// Prep only: remove a structure. One placed during this prep refunds
    /// its full cost and its card returns to the hand; older ones refund
    /// part of the cost.
    PullDown { placement_id: u32 },
    /// Prep -> Running.
    StartWave,
    /// WaveWon -> next wave's Prep (reveals the next ring).
    NextWave,
    /// Back to the start of the current wave's prep (same outbreak, same draws).
    RetryWave,
    /// Back to wave 1's prep, rebuilt from the initial inputs.
    RestartMatch,
}

impl Action {
    pub fn name(&self) -> &'static str {
        match self {
            Action::PlayCard { .. } => "play_card",
            Action::Mulligan => "mulligan",
            Action::KeepCards { .. } => "keep_cards",
            Action::Repair { .. } => "repair",
            Action::PullDown { .. } => "pull_down",
            Action::StartWave => "start_wave",
            Action::NextWave => "next_wave",
            Action::RetryWave => "retry_wave",
            Action::RestartMatch => "restart_match",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "error", rename_all = "snake_case")]
pub enum ActionError {
    /// The action is not allowed in this phase.
    WrongPhase { action: String, phase: Phase },
    /// The next wave's ring has not been fully loaded (`add_buildings`).
    RingNotLoaded { wave: u8 },
    /// The building does not exist or is outside the revealed area.
    NotRevealed { building: u32 },
    /// The placement itself was refused (geometry, fence too long...).
    Placement { reason: String },
    /// No card at this hand index.
    NoSuchCard { hand_index: u32 },
    /// Fortifications and armaments are played in prep, tactical cards while
    /// the wave runs.
    CardWrongPhase { card: String, kind: CardKind, phase: Phase },
    NotEnoughSupply { need: u32, have: u32 },
    /// The target is not of the kind the card needs.
    WrongTarget { card: String, expected: TargetKind },
    /// More buildings than the card equips.
    TooManyBuildings { card: String, max: u32 },
    /// A building holds at most one building card.
    BuildingHasCard { building: u32 },
    /// A point (or route point) outside the revealed area.
    OutsideRevealed,
    /// One mulligan per wave.
    MulliganUsed,
    /// The mulligan is only allowed before any card is played this prep.
    MulliganAfterPlay,
    EmptyHand,
    /// More cards marked to keep than `hand_keep`.
    TooManyKept { max: u32 },
    /// The same hand index twice.
    DuplicateIndex { hand_index: u32 },
    /// No structure with this id.
    NoSuchStructure { placement_id: u32 },
    /// No fence or garrison structure with this id.
    NoSuchFence { fence_id: u32 },
    /// The structure has no damage.
    NothingToRepair { fence_id: u32 },
    /// The order is not the top `cards` cards of the deck, each once.
    BadOrder { card: String, cards: u32 },
    /// No card at this discard index.
    NotInDiscard { index: u32 },
}

impl std::fmt::Display for ActionError {
    /// Player-facing wording: phases and kinds by their names in the game,
    /// no building, fence or structure indices (the player can't know them).
    /// Card ids stay (the error carries no card database); the browser
    /// replaces a leading id with the card's name.
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            ActionError::WrongPhase { action, phase } => write!(f, "{} is not allowed during {phase}", action.replace('_', " ")),
            ActionError::RingNotLoaded { wave } => write!(f, "the district of wave {wave} is still loading"),
            ActionError::NotRevealed { .. } => write!(f, "that building is not in the revealed area"),
            ActionError::Placement { reason } => write!(f, "{reason}"),
            ActionError::NoSuchCard { .. } => write!(f, "that card is no longer in the hand"),
            ActionError::CardWrongPhase { card, kind, phase } => {
                let when = if *kind == CardKind::Tactical { "during a wave" } else { "during prep" };
                write!(f, "{card} is a {kind} card: it can only be played {when}, not during {phase}")
            }
            ActionError::NotEnoughSupply { need, have } => write!(f, "needs {need} supply, you have {have}"),
            ActionError::WrongTarget { card, expected } => write!(f, "{card} must target {expected}"),
            ActionError::TooManyBuildings { card, max } => write!(f, "{card} equips at most {max} buildings"),
            ActionError::BuildingHasCard { .. } => write!(f, "that building already holds a card"),
            ActionError::OutsideRevealed => write!(f, "the target is outside the revealed area"),
            ActionError::MulliganUsed => write!(f, "only one mulligan per wave"),
            ActionError::MulliganAfterPlay => write!(f, "mulligan only before playing a card"),
            ActionError::EmptyHand => write!(f, "the hand is empty"),
            ActionError::TooManyKept { max } => write!(f, "keep at most {max} cards"),
            ActionError::DuplicateIndex { .. } => write!(f, "the same card is listed twice"),
            ActionError::NoSuchStructure { .. } => write!(f, "that structure is gone"),
            ActionError::NoSuchFence { .. } => write!(f, "that fence is gone"),
            ActionError::NothingToRepair { .. } => write!(f, "that structure is not damaged"),
            ActionError::BadOrder { card, cards } => write!(f, "{card} must put back the top {cards} cards of the deck, each once"),
            ActionError::NotInDiscard { .. } => write!(f, "that card is not in the discard"),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum MatchError {
    InvalidConfig(String),
    /// The level has neither `radius_m` nor `bounds`.
    NoPlayArea,
    /// `new_streaming` needs a level without buildings, water or bridges
    /// (they come in chunks).
    LevelHasBuildings,
    DuplicateBlock(u64),
    /// The chunk's bounds are not finite, inverted or narrower than one cell
    /// (`cell_size_m`) on an axis, or a building has a non-finite coordinate
    /// or floor count.
    BadChunk(u64),
    /// The chunk touches the already revealed area (it had to arrive earlier).
    AreaRevealed(u64),
    /// A building sticks out of its block by more than `block_margin_m` (on
    /// either axis).
    BuildingOutsideBlock { block_id: u64, building_id: u64 },
    /// Wave 1's ring is not covered by the initial chunks.
    RingNotLoaded(u8),
    /// The deck breaks the deck rules (`CardDb::validate_deck`).
    InvalidDeck(Vec<DeckError>),
    /// `population_multiplier` is not finite or outside
    /// `population_multiplier_range` (the reason says which).
    InvalidSetup(String),
    /// The shell is over a `ShellLimits` bound or not finite (the reason
    /// says which): checked before the grid is allocated.
    BadShell(String),
}

impl std::fmt::Display for MatchError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            MatchError::InvalidConfig(reason) => write!(f, "invalid config: {reason}"),
            MatchError::NoPlayArea => write!(f, "the level has no play area (neither a radius nor bounds)"),
            MatchError::LevelHasBuildings => write!(f, "a streamed match starts from a level without buildings or water (they come in chunks)"),
            MatchError::DuplicateBlock(id) => write!(f, "map block {id} was added twice"),
            MatchError::BadChunk(id) => write!(f, "map block {id} has invalid bounds or building data"),
            MatchError::AreaRevealed(id) => write!(f, "map block {id} arrived after its area was revealed"),
            MatchError::BuildingOutsideBlock { block_id, building_id } => write!(f, "building {building_id} sticks out of map block {block_id}"),
            MatchError::RingNotLoaded(wave) => write!(f, "the district of wave {wave} is not loaded"),
            MatchError::InvalidDeck(errs) => {
                f.write_str("invalid deck: ")?;
                for (i, e) in errs.iter().enumerate() {
                    if i > 0 {
                        f.write_str("; ")?;
                    }
                    write!(f, "{e}")?;
                }
                Ok(())
            }
            MatchError::InvalidSetup(reason) => write!(f, "invalid match setup: {reason}"),
            MatchError::BadShell(reason) => write!(f, "invalid map shell: {reason}"),
        }
    }
}

/// Buildings of one map block, added with `Match::add_buildings`.
/// Coordinates are level-local meters (like `LevelPack`).
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct BuildingChunk {
    pub block_id: u64,
    /// The area this block covers, `[min_x, min_y, max_x, max_y]`: once
    /// added, it counts as loaded for `ring_ready`. Blocks must tile the
    /// plane without overlapping, each building in one block; buildings may
    /// stick out by up to `match.block_margin_m`.
    pub bounds: [f32; 4],
    pub buildings: Vec<Building>,
    /// Water areas and bridges (see `LevelPack`), applied to the cells whose
    /// centre is inside `bounds` only. Omitted when empty.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub water: Vec<WaterArea>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub bridges: Vec<Vec<[f32; 2]>>,
    /// Barrier lines touching the block, whole (DECISIONS.md, "OSM walls"):
    /// a wall's cells inside `bounds` become fence cells when revealed.
    /// Fences, hedges and tree rows inside `bounds` are slow ground.
    /// Omitted when empty.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub barriers: Vec<Barrier>,
    /// Gates (points) inside the block: a wall cell holding one becomes a
    /// gate cell. Omitted when empty.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub gates: Vec<[f32; 2]>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct MatchSetup {
    pub seed: u64,
    /// Civilians per unit of building weight (difficulty scales it).
    pub population_multiplier: f32,
    /// The deck (card ids). Its order is the order before the first shuffle.
    pub deck: Vec<String>,
}

impl MatchSetup {
    /// The config's base multiplier and the starter deck.
    pub fn new(seed: u64, cfg: &Config) -> MatchSetup {
        MatchSetup { seed, population_multiplier: cfg.match_.population_multiplier, deck: CardDb::default_cards().starter_deck_ids() }
    }
    pub fn with_deck(mut self, deck: Vec<String>) -> MatchSetup {
        self.deck = deck;
        self
    }
}

/// The allowed `MatchSetup::population_multiplier`, as factors of the
/// config's `match.population_multiplier`: difficulty scales the base by
/// 1.0 (recruit) to 2.0 (nightmare), so a quarter to four times the base
/// leaves room for tuning while refusing absurd values (0, negative,
/// 1000x). DECISIONS.md, "Run records (T4)".
pub const POPULATION_SCALE_MIN: f32 = 0.25;
pub const POPULATION_SCALE_MAX: f32 = 4.0;

/// `[min, max]` allowed for `MatchSetup::population_multiplier` with this
/// config (`POPULATION_SCALE_MIN/MAX` times the base).
pub fn population_multiplier_range(cfg: &Config) -> (f32, f32) {
    let base = cfg.match_.population_multiplier;
    (base * POPULATION_SCALE_MIN, base * POPULATION_SCALE_MAX)
}

/// Bounds on a match shell (`Match::new_streaming`), so that a shell
/// can't make the grid or the fence rasterisation arbitrarily expensive.
/// Every coordinate (bounds, fence points) must be finite and within
/// `max_extent_m` of the origin, and the bounds at most `max_extent_m`
/// wide and high: the grid is then at most about the size of the wave-8
/// disc's. The radius only needs to be finite and positive (the match cuts
/// it to the last ring).
#[derive(Clone, Debug, PartialEq)]
pub struct ShellLimits {
    pub max_extent_m: f32,
    pub max_fences: usize,
    pub max_fence_points: usize,
    /// Total length of all shell fences.
    pub max_fence_length_m: f64,
}

impl ShellLimits {
    /// `max_extent_m` = 2 x `wave8_radius_m` (2.6 km by default), 256
    /// fences of at most 1,024 points, 16 wave-8 circumferences of fence in
    /// total (~131 km by default).
    pub fn for_config(cfg: &Config) -> ShellLimits {
        let r = cfg.wave8_radius_m;
        ShellLimits { max_extent_m: 2.0 * r, max_fences: 256, max_fence_points: 1024, max_fence_length_m: 16.0 * std::f64::consts::TAU * r as f64 }
    }

    /// `Err(reason)` when `shell` breaks a bound.
    pub fn check(&self, shell: &LevelPack) -> Result<(), String> {
        let ext = self.max_extent_m;
        if !shell.center_lat.is_finite() || shell.center_lat.abs() > 90.0 || !shell.center_lon.is_finite() || shell.center_lon.abs() > 180.0 {
            return Err(format!("centre {} / {} is not a latitude / longitude", shell.center_lat, shell.center_lon));
        }
        if let Some(r) = shell.radius_m {
            if !(r.is_finite() && r > 0.0) {
                return Err(format!("radius {r} must be finite and positive"));
            }
        }
        if let Some([x0, y0, x1, y1]) = shell.bounds {
            let inside = [x0, y0, x1, y1].iter().all(|v| v.is_finite() && v.abs() <= ext);
            if !inside || !(x0 < x1 && y0 < y1) || x1 - x0 > ext || y1 - y0 > ext {
                return Err(format!("bounds from ({x0}, {y0}) to ({x1}, {y1}) must be finite, ordered, within {ext} m of the origin and at most {ext} m wide and high"));
            }
        }
        if shell.fences.len() > self.max_fences {
            return Err(format!("{} fences, at most {}", shell.fences.len(), self.max_fences));
        }
        let mut total = 0.0f64;
        for (i, f) in shell.fences.iter().enumerate() {
            if f.len() > self.max_fence_points {
                return Err(format!("fence {i} has {} points, at most {}", f.len(), self.max_fence_points));
            }
            if !f.iter().all(|p| p.iter().all(|v| v.is_finite() && v.abs() <= ext)) {
                return Err(format!("fence {i} has a point that is not finite or is over {ext} m from the origin"));
            }
            total += f.windows(2).map(|w| ((w[1][0] as f64 - w[0][0] as f64).powi(2) + (w[1][1] as f64 - w[0][1] as f64).powi(2)).sqrt()).sum::<f64>();
        }
        if total > self.max_fence_length_m {
            return Err(format!("{total:.0} m of fences, at most {:.0} m", self.max_fence_length_m));
        }
        Ok(())
    }
}

/// A card in hand.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct HandCard {
    /// Index in `CardDb::cards`.
    card: u16,
    /// Marked by `KeepCards` to stay for the next wave.
    keep: bool,
}

/// A hand card as the UI sees it.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct HandCardView {
    pub hand_index: u32,
    pub card: String,
    pub name: String,
    pub kind: CardKind,
    pub rarity: Rarity,
    pub cost: u32,
    pub target: TargetKind,
    pub keywords: Vec<Keyword>,
    /// Marked to stay for the next wave.
    pub keep: bool,
    /// Right phase and enough supply now (the target is checked on play).
    pub playable: bool,
    /// Card ids the player chooses among: the top of the deck, next card
    /// first (`order` target), or the discard, oldest first (`discard`
    /// target). Empty for other cards.
    pub choices: Vec<String>,
}

/// Something a card left on the map. Ids are unique within a match (never
/// reused, also across retries since a retry restores the counter).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Structure {
    pub id: u32,
    pub card: String,
    /// The card's supply cost (refunds and repairs scale with it).
    pub cost: u32,
    /// The wave whose prep placed it.
    pub wave: u8,
    pub kind: StructureKind,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum StructureKind {
    /// Fence cells this structure built (a later fence over a broken cell
    /// takes it over), each with `cell_hp` when intact. `taken_over`: the
    /// cells it took from older fences (broken ones, or a gate's fence
    /// cells), given back broken on pull-down. `gate`: checkpoint gates
    /// (`GATE` cells), repaired and pulled down like a fence.
    Fence {
        cells: Vec<u32>,
        cell_hp: f32,
        length_m: f32,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        taken_over: Vec<TakenCell>,
        #[serde(default, skip_serializing_if = "is_false")]
        gate: bool,
    },
    Garrison { buildings: Vec<u32> },
    /// Quarantine zone: the junk cells it put down (`Grid::junk`).
    Quarantine { cells: Vec<u32>, length_m: f32 },
    /// A garrison buff on one building.
    Buff { building: u32 },
    /// A safe zone (safe house, fortified shelter) on one building.
    Shelter { building: u32 },
    /// An evacuation corridor: its route's cells in order (`Sim::corridors`).
    Corridor { cells: Vec<u32>, length_m: f32 },
    /// A broadcast station on one building.
    Broadcast { building: u32 },
}

impl StructureKind {
    /// The buildings its building card is on (none for a fence or zone).
    pub fn buildings(&self) -> &[u32] {
        match self {
            StructureKind::Garrison { buildings } => buildings,
            StructureKind::Buff { building } | StructureKind::Shelter { building } | StructureKind::Broadcast { building } => std::slice::from_ref(building),
            StructureKind::Fence { .. } | StructureKind::Quarantine { .. } | StructureKind::Corridor { .. } => &[],
        }
    }
}

/// A buff applying to a building: of each type in reach, only the strongest
/// (the older on a tie) applies (DECISIONS.md, "Buffs don't stack").
#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
pub struct AppliedBuff {
    pub building: u32,
    /// The buff structure's id.
    pub structure: u32,
    #[serde(rename = "type")]
    pub buff: BuffType,
    /// A fraction for range and fire rate (0.15 = +15%), HP a second for repair.
    pub bonus: f32,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum BuffType {
    Range,
    FireRate,
    Repair,
}

/// Take `cells` away from the fence structures that hold them, remembering
/// where each came from (`TakenCell`) for a pull-down.
fn take_over(structures: &mut [Structure], cells: &[u32]) -> Vec<TakenCell> {
    let mut sorted = cells.to_vec();
    sorted.sort_unstable();
    let mut taken_over = Vec::new();
    for st in structures.iter_mut() {
        let from = st.id;
        if let StructureKind::Fence { cells: old, .. } = &mut st.kind {
            let mut index = 0u32;
            old.retain(|&c| {
                let taken = sorted.binary_search(&c).is_ok();
                if taken {
                    taken_over.push(TakenCell { cell: c, from, index });
                }
                index += 1;
                !taken
            });
        }
    }
    taken_over
}

fn is_false(b: &bool) -> bool {
    !*b
}

/// A cell a newer fence or gate took over from an older fence.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct TakenCell {
    pub cell: u32,
    /// Id of the structure that owned it.
    pub from: u32,
    /// Its position in that structure's `cells` before the takeover.
    pub index: u32,
}

/// Supply granted when a prep opened.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SupplyIncome {
    /// `supply_start` (wave 1 only) + `supply_base_income`.
    pub base: u32,
    /// +1 per `supply_civilians_per_point` civilians saved in the last wave.
    pub civilians: u32,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct WaveResult {
    pub wave: u8,
    pub won: bool,
    /// Ticks the wave ran.
    pub ticks: u32,
    pub radius_m: f32,
    /// Civilians added when this wave's ring was revealed.
    pub newcomers: u32,
    /// Civilians at Start (survivors + newcomers), before the outbreak.
    pub start_civilians: u32,
    pub end_civilians: u32,
    pub zombies_killed: u32,
    pub bites: u32,
    pub fence_cells_broken: u32,
    pub outbreak_clusters: u32,
    /// Supply this wave earned for the next prep (base income + civilians
    /// saved); 0 if lost or the last wave.
    pub supply_earned: u32,
    /// Cards played during this wave (prep and running).
    pub cards_played: u32,
    /// `Match::state_hash` at the start of this wave's prep.
    pub start_hash: u64,
    /// `Match::state_hash` after the tick that ended the wave.
    pub end_hash: u64,
}

impl WaveResult {
    /// Share of the wave's starting civilians still civilians at the end.
    pub fn saved(&self) -> f32 {
        if self.start_civilians == 0 {
            0.0
        } else {
            self.end_civilians as f32 / self.start_civilians as f32
        }
    }
}

/// How a wave attempt ended.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AttemptResult {
    Won,
    Lost,
    /// Left by `RetryWave` or `RestartMatch` during its prep or while it ran.
    Abandoned,
}

impl std::fmt::Display for AttemptResult {
    /// As the verifier's messages say it: "won", "lost", "abandoned".
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            AttemptResult::Won => "won",
            AttemptResult::Lost => "lost",
            AttemptResult::Abandoned => "abandoned",
        })
    }
}

/// One attempt at a wave, kept for the whole match (retries and restarts
/// don't drop it, unlike `WaveResult`): what the run record stores so a
/// replay can check every attempt, lost and abandoned ones too.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WaveAttempt {
    pub wave: u8,
    pub result: AttemptResult,
    /// Match tick when its prep opened (reveal, retry or restart).
    pub start_tick: u64,
    /// Match tick when it ended (after the tick that ended the wave, or the
    /// tick of the retry / restart that abandoned it).
    pub end_tick: u64,
    /// `Match::state_hash` when its prep opened.
    #[serde(with = "crate::record::hex64")]
    pub prep_hash: u64,
    /// `Match::state_hash` when it ended (before a retry / restart restores).
    #[serde(with = "crate::record::hex64")]
    pub end_hash: u64,
}

/// An accepted action and the match tick it was applied on (`Match::tick`:
/// steps done before it).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct LoggedAction {
    pub tick: u64,
    pub action: Action,
}

struct StoredChunk {
    chunk: BuildingChunk,
}

/// Hand, deck, discard, exile, supply and structures (part of `MatchState`).
#[derive(Clone)]
struct CardState {
    supply: u32,
    hand: Vec<HandCard>,
    /// Draw pile; the next card is the last element.
    deck: Vec<u16>,
    discard: Vec<u16>,
    /// Consumable cards played: out for the rest of the match.
    exile: Vec<u16>,
    /// `DECK` stream of the current wave (shuffles), re-created at each prep.
    deck_rng: Pcg32,
    /// `CARD_EFFECTS` stream of the current wave, re-created at Start.
    effects_rng: Pcg32,
    mulligan_used: bool,
    /// `KeepCards` was applied since this prep opened (the keep marks are
    /// the player's choice, even if none is set).
    keep_chosen: bool,
    /// Cards played since this prep opened (pull-downs of same-prep plays
    /// take theirs back).
    played_this_prep: u32,
    played_this_wave: u32,
    structures: Vec<Structure>,
    next_structure_id: u32,
    income: SupplyIncome,
    reshuffles: u32,
    /// What the engineer corps repair (`Match::repair_structures`), None
    /// once a structure comes or goes.
    repair_reach: Option<RepairReach>,
}

/// The engineer corps' reach, cached: rebuilt when a structure comes or goes
/// or the grid changes (a fence cell breaking during a wave), not every
/// tick. The cells of the fence segments they cover, sorted, with their
/// cell HP, and the held buildings they reach, each with the strongest
/// engineers' HP a tick.
#[derive(Clone)]
struct RepairReach {
    grid_version: u32,
    cells: Vec<(u32, f32, f32)>,
    buildings: Vec<(u32, f32)>,
}

impl CardState {
    fn new(deck: Vec<u16>, seed: u64) -> CardState {
        CardState {
            supply: 0,
            hand: Vec::new(),
            deck,
            discard: Vec::new(),
            exile: Vec::new(),
            deck_rng: Pcg32::new(seed, streams::stream(streams::DECK, 0)),
            effects_rng: Pcg32::new(seed, streams::stream(streams::CARD_EFFECTS, 0)),
            mulligan_used: false,
            keep_chosen: false,
            played_this_prep: 0,
            played_this_wave: 0,
            structures: Vec::new(),
            next_structure_id: 1,
            income: SupplyIncome::default(),
            reshuffles: 0,
            repair_reach: None,
        }
    }

    /// Fisher-Yates from the deck stream.
    fn shuffle_deck(&mut self) {
        for i in (1..self.deck.len()).rev() {
            let j = self.deck_rng.below(i as u32 + 1) as usize;
            self.deck.swap(i, j);
        }
    }

    /// Draw `n` cards; when the deck runs out the discard is shuffled into it.
    fn draw(&mut self, n: u32) {
        for _ in 0..n {
            if self.deck.is_empty() {
                if self.discard.is_empty() {
                    return;
                }
                std::mem::swap(&mut self.deck, &mut self.discard);
                self.shuffle_deck();
                self.reshuffles += 1;
            }
            let card = self.deck.pop().expect("deck not empty");
            self.hand.push(HandCard { card, keep: false });
        }
    }
}

/// One direct change to the card state (`Match::debug_edit_cards`).
#[doc(hidden)]
#[derive(Clone, Copy, Debug)]
pub enum DebugCardEdit {
    Supply(u32),
    /// Swap two positions (raw indices; the deck's next card is the last).
    SwapHand(usize, usize),
    SwapDeck(usize, usize),
    SwapDiscard(usize, usize),
    Keep(usize, bool),
    KeepChosen(bool),
    MulliganUsed(bool),
}

/// The game state a retry restores (everything but the inputs).
#[derive(Clone)]
struct MatchState {
    sim: Sim,
    wave: u8,
    phase: Phase,
    /// Geometry of every cell with all applied buildings (`WALK`,
    /// `BUILDING`, `WALL`), ignoring rings and fences.
    base: Vec<u8>,
    /// Block ids applied to the grid, in application order.
    applied: Vec<u64>,
    newcomers: u32,
    wave_start_civilians: u32,
    /// Sim counters at Start (killed, bites, fence cells broken).
    counters0: [u32; 3],
    outbreak_sites: Vec<[f32; 2]>,
    start_hash: u64,
    results: Vec<WaveResult>,
    cards: CardState,
}

impl MatchState {
    fn snapshot(&mut self) -> MatchState {
        MatchState {
            sim: self.sim.snapshot(),
            wave: self.wave,
            phase: self.phase,
            base: self.base.clone(),
            applied: self.applied.clone(),
            newcomers: self.newcomers,
            wave_start_civilians: self.wave_start_civilians,
            counters0: self.counters0,
            outbreak_sites: self.outbreak_sites.clone(),
            start_hash: self.start_hash,
            results: self.results.clone(),
            cards: self.cards.clone(),
        }
    }

    fn restore(&mut self, s: &MatchState) {
        self.sim.restore_from(&s.sim);
        self.wave = s.wave;
        self.phase = s.phase;
        self.base.clone_from(&s.base);
        self.applied.clone_from(&s.applied);
        self.newcomers = s.newcomers;
        self.wave_start_civilians = s.wave_start_civilians;
        self.counters0 = s.counters0;
        self.outbreak_sites.clone_from(&s.outbreak_sites);
        self.start_hash = s.start_hash;
        self.results.clone_from(&s.results);
        self.cards.clone_from(&s.cards);
    }
}

pub struct Match {
    cfg: Config,
    cards: CardDb,
    setup: MatchSetup,
    /// The setup deck as card indices.
    deck_list: Vec<u16>,
    /// Outbreak (clusters, inner clusters) per wave after scaling to the
    /// level's rings (see `outbreak_counts`).
    outbreaks: Vec<(u32, u32)>,
    /// The level without buildings (name, centre, radius or bounds, fences).
    shell: LevelPack,
    /// Play-area centre, level-local meters.
    center: [f32; 2],
    rings: Vec<f32>,
    /// First wave whose disc contains each cell's centre (0: never).
    cell_ring: Vec<u8>,
    /// Same with the disc grown by `ring_band_m` (what `ring_ready` checks).
    cell_ring_margin: Vec<u8>,
    level_fence: Vec<bool>,
    /// OSM wall cells marked by the chunks applied so far (`OSM_WALL`, with
    /// `OSM_GATE` where a gate stands on one), laid when their ring opens.
    osm_wall: Vec<u8>,
    /// Slow ground (`grid::SLOW_*`, the slowest type where lines overlap)
    /// marked by the chunks applied so far, laid when its ring opens.
    osm_slow: Vec<u8>,
    chunks: BTreeMap<u64, StoredChunk>,
    loaded: Vec<bool>,
    /// Cells of each wave's ring (index wave - 1) not covered by any chunk yet.
    missing: Vec<u32>,
    state: MatchState,
    /// The current wave's prep start (one, not one per wave).
    prep_snapshot: MatchState,
    retries: u32,
    restarts: u32,
    tick: u64,
    log: Vec<LoggedAction>,
    /// Every wave attempt that ended so far (not restored by retries).
    attempts: Vec<WaveAttempt>,
    /// Match tick when the current attempt's prep opened.
    attempt_start: u64,
    /// The shell as given (`shell` has the radius cut to the last ring).
    input_shell: LevelPack,
    /// Built by `Match::new` from a whole level (one chunk, id 0).
    whole_level: bool,
}

/// `Match::osm_wall` marks: a cell on an OSM wall line, and one holding a gate.
const OSM_WALL: u8 = 1;
const OSM_GATE: u8 = 2;

/// The `ring_ready` band: every cell whose centre is within the ring radius +
/// `block_margin_m` + `cell_size_m * SQRT_2` must be covered by a chunk.
/// The extra cell diagonal makes it agree with the reveal and the
/// `AreaRevealed` refusal (`Match::bounds_due`: bounds within radius +
/// margin): a block at least one cell wide whose bounds come that close
/// holds a cell centre (half-open, see `add_buildings`) within a diagonal
/// of that point, so the block is awaited before the ring opens (T2 review: without it a late block could be
/// refused while the next ring waited for its cells forever). The browser's
/// map loader mirrors this rule (DECISIONS.md, "Match").
pub fn ring_band_m(cfg: &Config) -> f32 {
    cfg.match_.block_margin_m + cfg.cell_size_m * std::f32::consts::SQRT_2
}

/// Callers validate the box first (`validate_chunk`): `clamp` panics on an
/// inverted or NaN range.
fn box_meets_disc(b: [f32; 4], c: [f32; 2], r: f32) -> bool {
    let nx = c[0].clamp(b[0], b[2]);
    let ny = c[1].clamp(b[1], b[3]);
    let (dx, dy) = (nx - c[0], ny - c[1]);
    dx * dx + dy * dy <= r * r
}

impl Match {
    /// A match on a complete level: all its buildings are known up front
    /// (one chunk, block id 0, covering everything). Headless and tests.
    /// Uses the embedded `cards.json`.
    pub fn new(level: &LevelPack, cfg: Config, setup: MatchSetup) -> Result<Match, MatchError> {
        Match::new_with_cards(level, cfg, CardDb::default_cards(), setup)
    }

    pub fn new_with_cards(level: &LevelPack, cfg: Config, cards: CardDb, setup: MatchSetup) -> Result<Match, MatchError> {
        let mut shell = level.clone();
        shell.buildings = Vec::new();
        shell.water = Vec::new();
        shell.bridges = Vec::new();
        shell.barriers = Vec::new();
        shell.gates = Vec::new();
        let all = BuildingChunk {
            block_id: 0,
            bounds: [f32::MIN, f32::MIN, f32::MAX, f32::MAX],
            buildings: level.buildings.clone(),
            water: level.water.clone(),
            bridges: level.bridges.clone(),
            barriers: level.barriers.clone(),
            gates: level.gates.clone(),
        };
        let mut m = Match::new_streaming_with_cards(&shell, cfg, cards, setup, vec![all])?;
        m.whole_level = true;
        Ok(m)
    }

    /// A match whose buildings arrive in chunks: `shell` gives the play area
    /// and fences (no buildings); `chunks` must cover wave 1's ring. Later
    /// chunks come through `add_buildings`. Uses the embedded `cards.json`.
    pub fn new_streaming(shell: &LevelPack, cfg: Config, setup: MatchSetup, chunks: Vec<BuildingChunk>) -> Result<Match, MatchError> {
        Match::new_streaming_with_cards(shell, cfg, CardDb::default_cards(), setup, chunks)
    }

    pub fn new_streaming_with_cards(shell: &LevelPack, cfg: Config, cards: CardDb, setup: MatchSetup, chunks: Vec<BuildingChunk>) -> Result<Match, MatchError> {
        cfg.match_.validate(cfg.wave8_radius_m).map_err(MatchError::InvalidConfig)?;
        if cfg.slow_factors().iter().any(|f| !(*f > 0.0 && *f <= 1.0)) {
            return Err(MatchError::InvalidConfig("slow_ground_factor values must be in (0, 1]".into()));
        }
        cards.validate_deck(&setup.deck).map_err(MatchError::InvalidDeck)?;
        let (kmin, kmax) = population_multiplier_range(&cfg);
        let k = setup.population_multiplier;
        if !(k.is_finite() && k >= kmin && k <= kmax) {
            return Err(MatchError::InvalidSetup(format!("population_multiplier {k} is outside [{kmin}, {kmax}]")));
        }
        ShellLimits::for_config(&cfg).check(shell).map_err(MatchError::BadShell)?;
        let deck_list: Vec<u16> = setup.deck.iter().map(|id| cards.index(id).expect("validated") as u16).collect();
        if !shell.buildings.is_empty() || !shell.water.is_empty() || !shell.bridges.is_empty() || !shell.barriers.is_empty() || !shell.gates.is_empty() {
            return Err(MatchError::LevelHasBuildings);
        }
        let (center, level_r) = match (shell.radius_m, shell.bounds) {
            (Some(r), _) => ([0.0, 0.0], r),
            (None, Some([x0, y0, x1, y1])) => ([(x0 + x1) * 0.5, (y0 + y1) * 0.5], ((x1 - x0) * 0.5).min((y1 - y0) * 0.5)),
            _ => return Err(MatchError::NoPlayArea),
        };
        let rings = Match::ring_radii(&cfg, level_r);
        let outbreaks = Match::outbreak_counts(&cfg, &rings);
        let input_shell = shell.clone();
        let mut shell = shell.clone();
        if shell.radius_m.is_some() {
            shell.radius_m = Some(rings[rings.len() - 1]);
        }
        let grid = Match::shell_grid(&shell, &cfg);
        let cells = grid.w * grid.h;
        let mut cell_ring = vec![0u8; cells];
        let mut cell_ring_margin = vec![0u8; cells];
        let margin = ring_band_m(&cfg);
        for c in 0..cells {
            let [lx, ly] = Match::cell_local(&grid, c);
            let (dx, dy) = (lx - center[0], ly - center[1]);
            let d2 = dx * dx + dy * dy;
            if let Some(w) = rings.iter().position(|&r| d2 <= r * r) {
                cell_ring[c] = w as u8 + 1;
            }
            if let Some(w) = rings.iter().position(|&r| d2 <= (r + margin) * (r + margin)) {
                cell_ring_margin[c] = w as u8 + 1;
            }
        }
        let mut level_fence = vec![false; cells];
        for f in &shell.fences {
            let pts: Vec<[f32; 2]> = f.iter().map(|&[x, y]| [x - grid.origin[0], y - grid.origin[1]]).collect();
            for c in grid.rasterize_polyline(&pts) {
                level_fence[c] = true;
            }
        }
        let mut missing = vec![0u32; rings.len()];
        for &r in &cell_ring_margin {
            if r > 0 {
                missing[r as usize - 1] += 1;
            }
        }
        let mut state = Match::fresh_state(grid, &cfg, &setup, &deck_list);
        let mut m = Match {
            prep_snapshot: state.snapshot(),
            state,
            cfg,
            cards,
            setup,
            deck_list,
            outbreaks,
            shell,
            center,
            rings,
            cell_ring,
            cell_ring_margin,
            level_fence,
            osm_wall: vec![0; cells],
            osm_slow: vec![SLOW_NONE; cells],
            chunks: BTreeMap::new(),
            loaded: vec![false; cells],
            missing,
            retries: 0,
            restarts: 0,
            tick: 0,
            log: Vec::new(),
            attempts: Vec::new(),
            attempt_start: 0,
            input_shell,
            whole_level: false,
        };
        for ch in chunks {
            m.add_buildings(ch)?;
        }
        if !m.ring_ready(1) {
            return Err(MatchError::RingNotLoaded(1));
        }
        m.enter_prep();
        Ok(m)
    }

    /// Each wave's radius on a level of radius `level_r`. On a level at least
    /// as large as the wave-8 cap, the config's rings (cut at the level).
    /// On a smaller one the core keeps its size and the other rings are
    /// squeezed linearly between it and the level edge (all scaled if the
    /// level is smaller than the core).
    pub fn ring_radii(cfg: &Config, level_r: f32) -> Vec<f32> {
        let rc = &cfg.match_.ring_radius_m;
        let cap = cfg.wave8_radius_m;
        let l = level_r.min(cap);
        let r1 = rc[0];
        rc.iter()
            .map(|&r| {
                if l >= cap {
                    r
                } else if l > r1 {
                    r1 + (r - r1) * ((l - r1) / (cap - r1))
                } else {
                    r * (l / cap)
                }
            })
            .collect()
    }

    /// Outbreak (clusters, inner clusters) per wave for these rings. The
    /// config's counts are for the full-size rings; on a level whose rings
    /// are squeezed they scale with the disc area,
    /// `max(1, round(clusters × (r / r_config)²))`, so outbreaks per km²
    /// stay the same (inner clusters likewise, at most the total).
    pub fn outbreak_counts(cfg: &Config, rings: &[f32]) -> Vec<(u32, u32)> {
        let mc = &cfg.match_;
        (0..rings.len())
            .map(|w| {
                let q = (rings[w] / mc.ring_radius_m[w]).min(1.0);
                let a = q * q;
                let c = mc.outbreak_clusters[w];
                let i = mc.inner_outbreaks[w];
                let cs = if c == 0 { 0 } else { ((c as f32 * a + 0.5).floor() as u32).clamp(1, c) };
                let is = ((i as f32 * a + 0.5).floor() as u32).min(cs);
                (cs, is)
            })
            .collect()
    }

    /// The match grid: the final disc (or the bounds) plus a margin of at
    /// least `ring_band_m` + one cell, more than `grid_margin_m` if needed.
    /// Every block a reveal applies (bounds within radius + `block_margin_m`)
    /// then holds a grid cell centre inside the `ring_ready` band, so it is
    /// awaited. With the 20 m `grid_margin_m` alone the grid ended inside
    /// the band of the last rings: a block lying wholly beyond the grid edge
    /// covered no cell, `ring_ready` did not wait for it, yet the reveal
    /// applied it if present (its buildings may reach the margin into the
    /// disc) and refused it if late, so the result depended on arrival
    /// time (T2 review).
    fn shell_grid(shell: &LevelPack, cfg: &Config) -> Grid {
        let mut gc = cfg.clone();
        gc.grid_margin_m = cfg.grid_margin_m.max(Match::grid_margin_m(cfg));
        Grid::from_level(shell, &gc)
    }

    /// The smallest grid margin a match needs (`ring_band_m` + one cell).
    pub fn grid_margin_m(cfg: &Config) -> f32 {
        ring_band_m(cfg) + cfg.cell_size_m
    }

    fn cell_local(grid: &Grid, c: usize) -> [f32; 2] {
        let (cx, cy) = (c % grid.w, c / grid.w);
        [grid.origin[0] + (cx as f32 + 0.5) * grid.cell, grid.origin[1] + (cy as f32 + 0.5) * grid.cell]
    }

    /// Wave 0: no ring revealed, no buildings, no agents.
    fn fresh_state(mut grid: Grid, cfg: &Config, setup: &MatchSetup, deck: &[u16]) -> MatchState {
        let base = grid.kind.clone();
        grid.kind.fill(WALL);
        grid.rebuild_step_masks();
        let mut sim = Sim::with_capacity(grid, cfg.clone(), cfg.max_population as usize, setup.seed);
        sim.timeout = false;
        MatchState {
            sim,
            wave: 0,
            phase: Phase::Prep,
            base,
            applied: Vec::new(),
            newcomers: 0,
            wave_start_civilians: 0,
            counters0: [0; 3],
            outbreak_sites: Vec::new(),
            start_hash: 0,
            results: Vec::new(),
            cards: CardState::new(deck.to_vec(), setup.seed),
        }
    }

    // ------------------------------------------------------------ loading

    /// Add a block of buildings. Allowed at any time, but only for area not
    /// yet revealed; chunks are applied when their area is first revealed,
    /// in block-id order, so the result never depends on arrival order.
    pub fn add_buildings(&mut self, chunk: BuildingChunk) -> Result<(), MatchError> {
        let id = chunk.block_id;
        Match::validate_chunk(&chunk, self.cfg.cell_size_m)?;
        if self.chunks.contains_key(&id) {
            return Err(MatchError::DuplicateBlock(id));
        }
        let mg = self.cfg.match_.block_margin_m;
        let [bx0, by0, bx1, by1] = chunk.bounds;
        for b in &chunk.buildings {
            for &[x, y] in &b.polygon {
                if x < bx0 - mg || y < by0 - mg || x > bx1 + mg || y > by1 + mg {
                    return Err(MatchError::BuildingOutsideBlock { block_id: id, building_id: b.id });
                }
            }
        }
        if self.state.wave > 0 && self.chunk_due(&chunk.bounds, self.radius_m()) {
            return Err(MatchError::AreaRevealed(id));
        }
        let g = &self.state.sim.grid;
        // Cells whose centre is inside the bounds, half-open
        // (`Grid::cells_in_bounds`). Closed intervals let a neighbour cover a
        // block's only cells, so the block was not awaited (T2 review).
        if let Some((cx0, cy0, cx1, cy1)) = g.cells_in_bounds(chunk.bounds) {
            let w = g.w;
            for cy in cy0..=cy1 {
                for cx in cx0..=cx1 {
                    let c = cy * w + cx;
                    if !self.loaded[c] {
                        self.loaded[c] = true;
                        let r = self.cell_ring_margin[c];
                        if r > 0 {
                            self.missing[r as usize - 1] -= 1;
                        }
                    }
                }
            }
        }
        self.chunks.insert(id, StoredChunk { chunk });
        Ok(())
    }

    /// Whether a chunk with these bounds is applied by the reveal of a disc
    /// of radius `r`: its bounds come within `r + block_margin_m` of the
    /// centre. Decided by the bounds alone, never by the buildings: a
    /// building may stick out by the margin per axis, so up to margin × √2
    /// at a block corner, and a rule on the buildings could then apply (and
    /// refuse) a block that `ring_ready` did not wait for (T2 review). With
    /// this rule `ring_band_m` covers every block a reveal applies. The part
    /// of a building reaching farther than the margin into rings already
    /// revealed is not added there (open ground), whatever the arrival order.
    fn bounds_due(b: &[f32; 4], c: [f32; 2], r: f32, margin: f32) -> bool {
        box_meets_disc(*b, c, r + margin)
    }

    fn chunk_due(&self, b: &[f32; 4], r: f32) -> bool {
        Match::bounds_due(b, self.center, r, self.cfg.match_.block_margin_m)
    }

    /// `BadChunk` unless the bounds are finite, `min <= max` and at least one
    /// cell wide on both axes (so they hold a cell centre, see `ring_band_m`),
    /// and every building coordinate (and floor count) is finite.
    fn validate_chunk(chunk: &BuildingChunk, cell: f32) -> Result<(), MatchError> {
        let [x0, y0, x1, y1] = chunk.bounds;
        let finite = chunk.bounds.iter().all(|v| v.is_finite());
        // `>=` is false for NaN; `MAX - MIN` overflows to +inf, which passes.
        if !finite || !(x1 - x0 >= cell) || !(y1 - y0 >= cell) {
            return Err(MatchError::BadChunk(chunk.block_id));
        }
        let finite = |p: &[f32; 2]| p[0].is_finite() && p[1].is_finite();
        if chunk.buildings.iter().any(|b| !b.floors.is_finite() || !b.polygon.iter().all(finite))
            || !chunk.water.iter().flatten().flatten().all(finite)
            || !chunk.bridges.iter().flatten().all(finite)
            || !chunk.barriers.iter().flat_map(|b| &b.line).all(finite)
            || !chunk.gates.iter().all(finite)
        {
            return Err(MatchError::BadChunk(chunk.block_id));
        }
        Ok(())
    }

    /// Whether every grid cell whose centre is within wave `wave`'s radius +
    /// `ring_band_m` (`block_margin_m` + one cell diagonal) is covered by a
    /// chunk (cells of the grid only).
    pub fn ring_ready(&self, wave: u8) -> bool {
        let w = (wave as usize).min(self.rings.len());
        self.missing[..w].iter().all(|&m| m == 0)
    }

    // ------------------------------------------------------------ actions

    /// Apply a player action between ticks. Accepted actions are logged.
    pub fn apply(&mut self, action: Action) -> Result<(), ActionError> {
        let phase = self.state.phase;
        let wrong = || Err(ActionError::WrongPhase { action: action.name().to_string(), phase });
        match &action {
            Action::PlayCard { hand_index, target } => self.play_card(*hand_index, target)?,
            Action::Mulligan => {
                if phase != Phase::Prep {
                    return wrong();
                }
                self.mulligan()?;
            }
            Action::KeepCards { hand_indices } => {
                if !matches!(phase, Phase::Prep | Phase::Running | Phase::WaveWon) {
                    return wrong();
                }
                self.keep_cards(hand_indices)?;
            }
            Action::Repair { fence_id } => {
                if phase != Phase::Prep {
                    return wrong();
                }
                self.repair(*fence_id)?;
            }
            Action::PullDown { placement_id } => {
                if phase != Phase::Prep {
                    return wrong();
                }
                self.pull_down(*placement_id)?;
            }
            Action::StartWave => {
                if phase != Phase::Prep {
                    return wrong();
                }
                self.start_wave();
            }
            Action::NextWave => {
                if phase != Phase::WaveWon {
                    return wrong();
                }
                let next = self.state.wave + 1;
                if !self.ring_ready(next) {
                    return Err(ActionError::RingNotLoaded { wave: next });
                }
                self.enter_prep();
            }
            Action::RetryWave => {
                if phase == Phase::MatchWon {
                    return wrong();
                }
                self.abandon_attempt();
                self.state.restore(&self.prep_snapshot);
                self.attempt_start = self.tick;
                self.retries += 1;
            }
            Action::RestartMatch => {
                self.abandon_attempt();
                let grid = Match::shell_grid(&self.shell, &self.cfg);
                self.state = Match::fresh_state(grid, &self.cfg, &self.setup, &self.deck_list);
                self.enter_prep();
                self.retries += 1;
                self.restarts += 1;
            }
        }
        // Fences may have changed: the map shows the safe zones at once
        // (prep doesn't step in the page).
        self.state.sim.update_safe_areas();
        self.log.push(LoggedAction { tick: self.tick, action });
        Ok(())
    }

    /// A retry or restart during prep or a running wave ends that attempt
    /// (one ended by a win or a loss is already recorded).
    fn abandon_attempt(&mut self) {
        if matches!(self.state.phase, Phase::Prep | Phase::Running) {
            let end_hash = self.state_hash();
            self.attempts.push(WaveAttempt {
                wave: self.state.wave,
                result: AttemptResult::Abandoned,
                start_tick: self.attempt_start,
                end_tick: self.tick,
                prep_hash: self.state.start_hash,
                end_hash,
            });
        }
    }

    // ------------------------------------------------------------ cards

    fn card_def(&self, card: u16) -> &CardDef {
        &self.cards.cards[card as usize]
    }

    /// The cards a card with `effect` chooses among (`HandCardView::choices`).
    fn choices(&self, effect: &Effect) -> Vec<u16> {
        let cs = &self.state.cards;
        match effect {
            Effect::Reorder { cards } => cs.deck.iter().rev().take(*cards as usize).copied().collect(),
            Effect::Recover => cs.discard.clone(),
            _ => Vec::new(),
        }
    }

    /// Phase and supply checks for the card at `hand_index` (not the target).
    pub fn can_play(&self, hand_index: u32) -> Result<(), ActionError> {
        let phase = self.state.phase;
        let hc = self.state.cards.hand.get(hand_index as usize).ok_or(ActionError::NoSuchCard { hand_index })?;
        let def = self.card_def(hc.card);
        let right = if def.kind == CardKind::Tactical { phase == Phase::Running } else { phase == Phase::Prep };
        if !right {
            return Err(ActionError::CardWrongPhase { card: def.id.clone(), kind: def.kind, phase });
        }
        let have = self.state.cards.supply;
        if have < def.cost {
            return Err(ActionError::NotEnoughSupply { need: def.cost, have });
        }
        Ok(())
    }

    /// Whether sim point (x, y) is inside the grid and the revealed disc.
    pub fn point_revealed(&self, x: f32, y: f32) -> bool {
        let g = &self.state.sim.grid;
        if !(x >= 0.0 && y >= 0.0 && x < g.w as f32 * g.cell && y < g.h as f32 * g.cell) {
            return false;
        }
        let [cx, cy] = self.center();
        let (dx, dy) = (x - cx, y - cy);
        let r = self.radius_m();
        dx * dx + dy * dy <= r * r
    }

    fn play_card(&mut self, hand_index: u32, target: &Target) -> Result<(), ActionError> {
        self.can_play(hand_index)?;
        let hc = self.state.cards.hand[hand_index as usize];
        let def = self.card_def(hc.card).clone();
        let expected = def.effect.target_kind();
        if target.kind() != expected {
            return Err(ActionError::WrongTarget { card: def.id.clone(), expected });
        }
        let wave = self.state.wave;
        let mut structure = None;
        match (&def.effect, target) {
            (Effect::Fence { length_m, cell_hp }, Target::Polyline(pts)) => {
                let sim = &mut self.state.sim;
                let (len, open) = sim.fence_preview(pts).map_err(|reason| ActionError::Placement { reason })?;
                if len > length_m + 1e-3 {
                    return Err(ActionError::Placement { reason: format!("fence is {len:.0} m, {} allows {length_m:.0} m", def.name) });
                }
                let cells = sim.build_fence_cells(&open, *cell_hp);
                // A broken cell of an older fence now belongs to this one.
                let taken_over = take_over(&mut self.state.cards.structures, &cells);
                structure = Some(StructureKind::Fence { cells, cell_hp: *cell_hp, length_m: len, taken_over, gate: false });
            }
            (Effect::Gate { gates, width_m, cell_hp }, Target::Points(pts)) => {
                if pts.is_empty() {
                    return Err(ActionError::Placement { reason: "choose at least one point on a fence".into() });
                }
                if pts.len() as u32 > *gates {
                    return Err(ActionError::Placement { reason: format!("{} places at most {gates} gates", def.name) });
                }
                if pts.iter().any(|p| !self.point_revealed(p[0], p[1])) {
                    return Err(ActionError::OutsideRevealed);
                }
                // Each gate: the fence cells (not already a gate) whose centre
                // is within half the gate's width of its point.
                let g = &self.state.sim.grid;
                let r = width_m / 2.0;
                let mut cells: Vec<u32> = Vec::new();
                for &[x, y] in pts {
                    let n = cells.len();
                    let span = |v: f32, len: usize| (((v - r) / g.cell).floor().max(0.0) as usize, (((v + r) / g.cell) as usize).min(len - 1));
                    let ((x0, x1), (y0, y1)) = (span(x, g.w), span(y, g.h));
                    for cy in y0..=y1 {
                        for cx in x0..=x1 {
                            let c = cy * g.w + cx;
                            let [px, py] = g.cell_center(c);
                            if g.kind[c] == FENCE && (px - x) * (px - x) + (py - y) * (py - y) <= r * r && !cells.contains(&(c as u32)) {
                                cells.push(c as u32);
                            }
                        }
                    }
                    if cells.len() == n {
                        return Err(ActionError::Placement { reason: "a gate goes on a fence".into() });
                    }
                }
                let sim = &mut self.state.sim;
                for &c in &cells {
                    sim.grid.set_kind(c as usize, GATE);
                    sim.grid.fence_hp[c as usize] = *cell_hp;
                }
                let length_m = cells.len() as f32 * sim.grid.cell;
                let taken_over = take_over(&mut self.state.cards.structures, &cells);
                structure = Some(StructureKind::Fence { cells, cell_hp: *cell_hp, length_m, taken_over, gate: true });
            }
            (Effect::Quarantine { length_m, width_m }, Target::Polyline(pts)) => {
                let sim = &mut self.state.sim;
                let (len, _) = sim.fence_preview(pts).map_err(|reason| ActionError::Placement { reason })?;
                if len > length_m + 1e-3 {
                    return Err(ActionError::Placement { reason: format!("zone is {len:.0} m, {} allows {length_m:.0} m", def.name) });
                }
                let g = &mut sim.grid;
                let cells: Vec<u32> = g.cells_near_polyline(pts, width_m / 2.0).into_iter().filter(|&c| g.kind[c] == WALK).map(|c| c as u32).collect();
                g.set_junk(&cells, true);
                structure = Some(StructureKind::Quarantine { cells, length_m: len });
            }
            (Effect::Garrison { buildings, weapon }, Target::Buildings(bs)) => {
                self.check_buildings(&def.id, bs, *buildings)?;
                let mc = &self.cfg.match_;
                let sim = &mut self.state.sim;
                for &b in bs {
                    let info = &sim.grid.buildings[b as usize];
                    let [x, y] = info.centroid;
                    let band = mc.building_band(info.area_m2);
                    let mut t = Tower::garrison(b, x, y, weapon.weapon(&self.cfg));
                    (t.max_hp, t.hp, t.crew) = (mc.building_hp[band], mc.building_hp[band], mc.garrison_crew);
                    t.doors = sim.building_doors(b);
                    sim.towers.push(t);
                }
                structure = Some(StructureKind::Garrison { buildings: bs.clone() });
            }
            (Effect::GarrisonBuff { .. } | Effect::Repair { .. } | Effect::Income { .. }, Target::Buildings(bs)) => {
                self.check_buildings(&def.id, bs, 1)?;
                structure = Some(StructureKind::Buff { building: bs[0] });
            }
            (Effect::Shelter { capacity, hp_factor }, Target::Buildings(bs)) => {
                let t = self.safe_zone(&def.id, bs, *capacity, *hp_factor)?;
                self.state.sim.towers.push(t);
                structure = Some(StructureKind::Shelter { building: bs[0] });
            }
            (Effect::Training { capacity, interval_s, speed_m_s, weapon }, Target::Buildings(bs)) => {
                let mut t = self.safe_zone(&def.id, bs, *capacity, 1.0)?;
                (t.weapon, t.speed_m_tick, t.train_ticks) = (weapon.weapon(&self.cfg), speed_m_s * self.cfg.dt(), self.cfg.ticks(*interval_s).max(1));
                self.state.sim.towers.push(t);
                structure = Some(StructureKind::Shelter { building: bs[0] });
            }
            (Effect::Broadcast { radius_m }, Target::Buildings(bs)) => {
                self.check_buildings(&def.id, bs, 1)?;
                let mc = &self.cfg.match_;
                let sim = &mut self.state.sim;
                let b = bs[0];
                let info = &sim.grid.buildings[b as usize];
                let band = mc.building_band(info.area_m2);
                let r = radius_m * mc.building_band_scale[band];
                let mut t = Tower::broadcast(b, info.centroid[0], info.centroid[1], r);
                t.reach = sim.grid.reach(b, r);
                // Manned like a garrison: it draws zombies and can be overrun.
                (t.max_hp, t.hp, t.crew) = (mc.building_hp[band], mc.building_hp[band], mc.garrison_crew);
                t.doors = sim.building_doors(b);
                sim.towers.push(t);
                structure = Some(StructureKind::Broadcast { building: b });
            }
            (Effect::Corridor { length_m }, Target::Polyline(pts)) => {
                let (cells, len) = self.corridor_cells(pts)?;
                if len > length_m + 1e-3 {
                    return Err(ActionError::Placement { reason: format!("corridor is {len:.0} m, {} allows {length_m:.0} m", def.name) });
                }
                self.state.sim.corridors.push(cells.clone());
                structure = Some(StructureKind::Corridor { cells, length_m: len });
            }
            (Effect::Alert { radius_m }, Target::Point([x, y])) => {
                if !self.point_revealed(*x, *y) {
                    return Err(ActionError::OutsideRevealed);
                }
                self.state.sim.alert_civilians(*x, *y, *radius_m);
            }
            (Effect::Unit { delay_s, scatter_m, speed_m_s, weapon }, Target::Point(p)) => {
                if !self.point_revealed(p[0], p[1]) {
                    return Err(ActionError::OutsideRevealed);
                }
                let [x, y] = if *scatter_m > 0.0 { self.scatter(*p, *scatter_m)? } else { *p };
                let sim = &mut self.state.sim;
                let from = sim.tick + self.cfg.ticks(*delay_s);
                let mut unit = Tower::unit(x, y, weapon.weapon(&self.cfg), from, Vec::new(), speed_m_s * self.cfg.dt());
                // A soldier on foot: an agent.
                unit.agent = sim.add_soldier(x, y).ok_or_else(|| ActionError::Placement { reason: "no room for another soldier".into() })?;
                sim.towers.push(unit);
            }
            // Played in prep, so `active_from` 0: they deploy on the wave's
            // first tick (`start_wave` resets the tick) and go at its end.
            (Effect::Troop { behaviour: Behaviour::River, radius_m, speed_m_s, weapon, .. }, Target::Point(p)) => {
                if !self.point_revealed(p[0], p[1]) {
                    return Err(ActionError::OutsideRevealed);
                }
                let g = &self.state.sim.grid;
                if g.kind[g.cell_of(p[0], p[1])] != WATER {
                    return Err(ActionError::Placement { reason: format!("{} goes on water", def.name) });
                }
                let mut boat = Tower::unit(p[0], p[1], weapon.weapon(&self.cfg), 0, Vec::new(), speed_m_s * self.cfg.dt());
                (boat.behaviour, boat.home, boat.radius_m) = (Behaviour::River, *p, *radius_m);
                self.state.sim.towers.push(boat);
            }
            (Effect::Bus { seats, speed_m_s, hp, reach_m }, Target::Point(p)) => {
                if !self.point_revealed(p[0], p[1]) {
                    return Err(ActionError::OutsideRevealed);
                }
                let [x, y] = self.open_ground(*p)?;
                let g = &self.state.sim.grid;
                if g.slow_ground[g.cell_of(x, y)] != SLOW_NONE {
                    return Err(ActionError::Placement { reason: format!("{} can't stand on a fence, hedge or tree row", def.name) });
                }
                // A unit with seats and no weapon (a safe zone's tower off any building).
                let mut bus = Tower::shelter(NO_BUILDING, x, y, *seats);
                (bus.speed_m_tick, bus.hp, bus.max_hp, bus.radius_m) = (speed_m_s * self.cfg.dt(), *hp, *hp, *reach_m);
                self.state.sim.towers.push(bus);
            }
            (Effect::Troop { behaviour: Behaviour::Patrol, speed_m_s, hp, weapon, .. }, Target::Polyline(pts)) if !pts.is_empty() => {
                if pts.iter().any(|p| !self.point_revealed(p[0], p[1])) {
                    return Err(ActionError::OutsideRevealed);
                }
                // It drives straight lines, closing the loop: none may cross
                // a standing OSM wall cell (a gate in one is an opening) or
                // slow ground (the rasterized line fills diagonal corners).
                let g = &self.state.sim.grid;
                let mut route = pts.clone();
                route.push(pts[0]);
                if g.rasterize_polyline(&route).into_iter().any(|c| g.slow_ground[c] != SLOW_NONE || (self.is_osm_wall(c) && g.kind[c] == FENCE)) {
                    return Err(ActionError::Placement { reason: format!("{} can't drive across a wall, fence, hedge or tree row", def.name) });
                }
                // The route back to its first point closes the loop.
                let mut path = pts[1..].to_vec();
                path.push(pts[0]);
                let mut car = Tower::unit(pts[0][0], pts[0][1], weapon.weapon(&self.cfg), 0, path, speed_m_s * self.cfg.dt());
                (car.behaviour, car.hp, car.max_hp) = (Behaviour::Patrol, *hp, *hp);
                self.state.sim.towers.push(car);
            }
            (Effect::Troop { units, behaviour, radius_m, scatter_m, speed_m_s, weapon, .. }, Target::Point(p)) if *behaviour != Behaviour::Patrol => {
                if !self.point_revealed(p[0], p[1]) {
                    return Err(ActionError::OutsideRevealed);
                }
                if self.state.sim.n + *units as usize > self.state.sim.x.len() {
                    return Err(ActionError::Placement { reason: "no room for more soldiers".into() });
                }
                let spots = (0..*units).map(|_| self.scatter(*p, *scatter_m)).collect::<Result<Vec<_>, _>>()?;
                let sim = &mut self.state.sim;
                for [x, y] in spots {
                    let mut unit = Tower::unit(x, y, weapon.weapon(&self.cfg), 0, Vec::new(), speed_m_s * self.cfg.dt());
                    (unit.behaviour, unit.home, unit.radius_m) = (*behaviour, *p, *radius_m);
                    unit.agent = sim.add_soldier(x, y).expect("room checked");
                    // `start_wave` puts every agent back at its spawn spot.
                    (sim.spawn_x[unit.agent as usize], sim.spawn_y[unit.agent as usize]) = (x, y);
                    sim.towers.push(unit);
                }
            }
            (Effect::Strike { delay_s, radius_m, damage, pulses, interval_s }, Target::Point([x, y])) => {
                if !self.point_revealed(*x, *y) {
                    return Err(ActionError::OutsideRevealed);
                }
                let sim = &mut self.state.sim;
                let next_tick = sim.tick + self.cfg.ticks(*delay_s);
                let interval_ticks = self.cfg.ticks(*interval_s).max(1);
                sim.effects.push(AreaEffect { x: *x, y: *y, radius_m: *radius_m, damage: *damage, next_tick, interval_ticks, pulses: *pulses, pulses_left: *pulses, kills: 0 });
            }
            (Effect::Spikes { length_m, damage, slow_s }, Target::Polyline(pts)) => {
                let cells = self.trap_cells(pts, *length_m, "spike strip", &def.name)?;
                let slow_ticks = self.cfg.ticks(*slow_s).min(u16::MAX as u32) as u16;
                self.state.sim.spikes.push(SpikeStrip { cells, damage: *damage, slow_ticks });
            }
            (Effect::Ditch { length_m, damage, interval_s, burn_s }, Target::Polyline(pts)) => {
                let cells = self.trap_cells(pts, *length_m, "fuel ditch", &def.name)?;
                let (interval_ticks, burn_ticks) = (self.cfg.ticks(*interval_s).max(1), self.cfg.ticks(*burn_s).max(1));
                self.state.sim.ditches.push(FuelDitch { cells, damage: *damage, interval_ticks, burn_ticks, lit: None });
            }
            (Effect::Gas { radius_m, damage, interval_s }, Target::Point([x, y])) => {
                if !self.point_revealed(*x, *y) {
                    return Err(ActionError::OutsideRevealed);
                }
                let interval_ticks = self.cfg.ticks(*interval_s).max(1);
                self.state.sim.gas.push(GasTrap { x: *x, y: *y, radius_m: *radius_m, damage: *damage, interval_ticks });
            }
            (Effect::Mines { mines, scatter_m, trigger_m, radius_m, damage }, Target::Point(p)) => {
                if !self.point_revealed(p[0], p[1]) {
                    return Err(ActionError::OutsideRevealed);
                }
                // All spots first: a refusal leaves no mine behind.
                let spots = (0..*mines).map(|_| self.scatter(*p, *scatter_m)).collect::<Result<Vec<_>, _>>()?;
                for [x, y] in spots {
                    self.state.sim.mines.push(Mine { x, y, trigger_m: *trigger_m, radius_m: *radius_m, damage: *damage });
                }
            }
            (Effect::Lure { radius_m, hp, duration_s }, Target::Point([x, y])) => {
                if !self.point_revealed(*x, *y) {
                    return Err(ActionError::OutsideRevealed);
                }
                // On open ground, where zombies can reach it.
                let [x, y] = self.open_ground([*x, *y])?;
                let sim = &mut self.state.sim;
                let hp = (*hp > 0.0).then_some(*hp);
                let until_tick = (*duration_s > 0.0).then(|| sim.tick + self.cfg.ticks(*duration_s));
                sim.lures.push(Lure { x, y, radius_m: *radius_m, hp, until_tick });
            }
            // Drawn cards join the end of the hand, so `hand_index` below
            // is still the played card; it is discarded after it resolves.
            (Effect::Draw { cards }, Target::None) => self.state.cards.draw(*cards),
            (Effect::DrawFirst { kind }, Target::None) => {
                let (defs, cs) = (&self.cards.cards, &mut self.state.cards);
                if let Some(i) = cs.deck.iter().rposition(|&c| defs[c as usize].kind == *kind) {
                    let card = cs.deck.remove(i);
                    cs.hand.push(HandCard { card, keep: false });
                }
            }
            (Effect::Reorder { .. }, Target::Order(order)) => {
                let top = self.choices(&def.effect);
                let mut seen = vec![false; top.len()];
                let ok = order.len() == top.len() && order.iter().all(|&i| seen.get_mut(i as usize).is_some_and(|s| !std::mem::replace(s, true)));
                if !ok {
                    return Err(ActionError::BadOrder { card: def.id.clone(), cards: top.len() as u32 });
                }
                // The deck's next card is its last: the new top goes on last.
                let deck = &mut self.state.cards.deck;
                deck.truncate(deck.len() - top.len());
                deck.extend(order.iter().rev().map(|&i| top[i as usize]));
            }
            (Effect::Recover, Target::Discard(index)) => {
                let cs = &mut self.state.cards;
                if *index as usize >= cs.discard.len() {
                    return Err(ActionError::NotInDiscard { index: *index });
                }
                let card = cs.discard.remove(*index as usize);
                cs.hand.push(HandCard { card, keep: false });
            }
            _ => return Err(ActionError::WrongTarget { card: def.id.clone(), expected }),
        }
        let cs = &mut self.state.cards;
        if let Some(kind) = structure {
            let id = cs.next_structure_id;
            cs.next_structure_id += 1;
            cs.structures.push(Structure { id, card: def.id.clone(), cost: def.cost, wave, kind });
            cs.repair_reach = None;
        }
        cs.supply -= def.cost;
        cs.hand.remove(hand_index as usize);
        if def.has(Keyword::Consumable) {
            cs.exile.push(hc.card);
        } else {
            cs.discard.push(hc.card);
        }
        cs.played_this_wave += 1;
        if self.state.phase == Phase::Prep {
            cs.played_this_prep += 1;
        }
        if expected == TargetKind::Buildings {
            self.update_garrison_weapons();
        }
        Ok(())
    }

    /// An evacuation corridor's route and placed length: the cells under
    /// `pts` up to the safe zone its last point is on (excluded), all open
    /// ground and revealed; the length is the drawn length's share of
    /// those cells, like a fence's.
    fn corridor_cells(&self, pts: &[[f32; 2]]) -> Result<(Vec<u32>, f32), ActionError> {
        let refuse = |reason: &str| Err(ActionError::Placement { reason: reason.into() });
        if pts.len() < 2 {
            return refuse("a corridor needs at least two points");
        }
        if pts.iter().any(|p| !self.point_revealed(p[0], p[1])) {
            return Err(ActionError::OutsideRevealed);
        }
        let sim = &self.state.sim;
        let g = &sim.grid;
        let [ex, ey] = pts[pts.len() - 1];
        let b = g.building[g.cell_of(ex, ey)];
        if !sim.towers.iter().any(|t| t.capacity > 0 && t.building == b) {
            return refuse("a corridor ends on a safe zone");
        }
        let all = g.rasterize_polyline(pts);
        let end = all.iter().position(|&c| g.building[c] == b).expect("the last point is on it");
        if end == 0 || all[..end].iter().any(|&c| g.kind[c] != WALK) {
            return refuse("a corridor runs on open ground to its safe zone");
        }
        let drawn: f32 = pts.windows(2).map(|s| ((s[1][0] - s[0][0]) * (s[1][0] - s[0][0]) + (s[1][1] - s[0][1]) * (s[1][1] - s[0][1])).sqrt()).sum();
        Ok((all[..end].iter().map(|&c| c as u32).collect(), drawn * end as f32 / all.len() as f32))
    }

    /// `p` if it is on open ground, else the centre of the nearest open cell.
    fn open_ground(&self, p: [f32; 2]) -> Result<[f32; 2], ActionError> {
        let sim = &self.state.sim;
        let c = sim.grid.cell_of(p[0], p[1]);
        if sim.grid.kind[c] == WALK {
            return Ok(p);
        }
        match sim.nearest_walkable(c) {
            Some(t) => Ok(sim.grid.cell_center(t)),
            None => Err(ActionError::Placement { reason: "no open ground near this point".into() }),
        }
    }

    /// A safe zone's tower on building `bs[0]` (checked like any building
    /// card's target, one building), empty: `capacity` scaled by the
    /// building's band, the band's building HP times `hp_factor`.
    fn safe_zone(&self, card: &str, bs: &[u32], capacity: u32, hp_factor: f32) -> Result<Tower, ActionError> {
        self.check_buildings(card, bs, 1)?;
        let mc = &self.cfg.match_;
        let sim = &self.state.sim;
        let b = bs[0];
        let info = &sim.grid.buildings[b as usize];
        let band = mc.building_band(info.area_m2);
        let mut t = Tower::shelter(b, info.centroid[0], info.centroid[1], (capacity as f32 * mc.building_band_scale[band]).round() as u32);
        (t.max_hp, t.hp) = (mc.building_hp[band] * hp_factor, mc.building_hp[band] * hp_factor);
        t.doors = sim.building_doors(b);
        Ok(t)
    }

    /// Engineer corps at work, once per running tick: every standing cell of
    /// the fence segments they cover and every held building (garrison, safe
    /// zone, broadcast station) not overrun they reach gets the strongest
    /// covering engineers' `hp_per_s` back, up to full HP (`repair_reach`):
    /// several engineers don't add up. Broken cells and overrun buildings
    /// stay as they are.
    fn repair_structures(&mut self) {
        if self.state.cards.repair_reach.as_ref().is_none_or(|r| r.grid_version != self.state.sim.grid.version) {
            self.state.cards.repair_reach = Some(self.repair_reach());
        }
        let reach = self.state.cards.repair_reach.as_ref().expect("just built");
        let sim = &mut self.state.sim;
        for &(c, cell_hp, gain) in &reach.cells {
            let hp = &mut sim.grid.fence_hp[c as usize];
            *hp = (*hp + gain).min(cell_hp);
        }
        for &(b, gain) in &reach.buildings {
            for t in sim.towers.iter_mut().filter(|t| t.building == b && t.hp > 0.0) {
                t.hp = (t.hp + gain).min(t.max_hp);
            }
        }
    }

    /// The engineer corps' reach now (DECISIONS.md, "Engineers repair by
    /// segment"), measured from their building's walls, the radius scaled by
    /// its band: the fence segments with a cell centre within it, and the
    /// held buildings with any part within it.
    /// A cell covered by several engineers gets the strongest one's gain.
    fn repair_reach(&self) -> RepairReach {
        let dt = self.cfg.dt();
        let segments = self.fence_segments();
        let mut cells: BTreeMap<u32, (f32, f32)> = BTreeMap::new();
        for st in &self.state.cards.structures {
            let (StructureKind::Buff { building }, Effect::Repair { radius_m, hp_per_s }) = (&st.kind, &self.cards.get(&st.card).expect("known card").effect) else { continue };
            let gain = hp_per_s * dt;
            for (c, cell_hp) in self.covered_cells(&segments, *building, *radius_m) {
                let e = cells.entry(c).or_insert((cell_hp, gain));
                e.1 = e.1.max(gain);
            }
        }
        RepairReach {
            grid_version: self.state.sim.grid.version,
            cells: cells.into_iter().map(|(c, (cell_hp, gain))| (c, cell_hp, gain)).collect(),
            buildings: self.applied_buffs().iter().filter(|a| a.buff == BuffType::Repair).map(|a| (a.building, a.bonus * dt)).collect(),
        }
    }

    /// The buffs applying to each building (DECISIONS.md, "Buffs don't
    /// stack"): a garrison buff's range and fire-rate bonuses to the
    /// garrisons with any part within its radius (scaled by its building's
    /// band) of its building's walls, an engineer corps' repair to the held
    /// buildings within its radius the same way. Of each type, only the
    /// largest bonus applies to a building, the older structure's on a tie;
    /// types combine. In structure order of the first buff of each type.
    pub fn applied_buffs(&self) -> Vec<AppliedBuff> {
        let (mc, sim) = (&self.cfg.match_, &self.state.sim);
        let structures = &self.state.cards.structures;
        let garrisons: Vec<u32> = structures.iter().flat_map(|st| if let StructureKind::Garrison { buildings } = &st.kind { buildings.as_slice() } else { &[] }).copied().collect();
        let held: Vec<u32> = sim.towers.iter().filter(|t| !t.is_unit()).map(|t| t.building).collect();
        let mut applied: Vec<AppliedBuff> = Vec::new();
        for st in structures {
            let StructureKind::Buff { building } = st.kind else { continue };
            let (radius_m, offers, targets) = match self.cards.get(&st.card).expect("known card").effect {
                Effect::GarrisonBuff { radius_m, range_bonus, fire_rate_bonus } => (radius_m, vec![(BuffType::Range, range_bonus), (BuffType::FireRate, fire_rate_bonus)], &garrisons),
                Effect::Repair { radius_m, hp_per_s } => (radius_m, vec![(BuffType::Repair, hp_per_s)], &held),
                _ => continue,
            };
            let info = &sim.grid.buildings[building as usize];
            let r = radius_m * mc.building_band_scale[mc.building_band(info.area_m2)];
            for &b in targets {
                if level::dist2_between_polygons(&sim.grid.buildings[b as usize].polygon, &info.polygon) > r * r {
                    continue;
                }
                for &(buff, bonus) in offers.iter().filter(|o| o.1 > 0.0) {
                    let new = AppliedBuff { building: b, structure: st.id, buff, bonus };
                    match applied.iter_mut().find(|a| a.building == b && a.buff == buff) {
                        Some(a) if bonus > a.bonus => *a = new,
                        Some(_) => {}
                        None => applied.push(new),
                    }
                }
            }
        }
        applied
    }

    /// The fence segments: maximal 8-connected runs of standing fence and
    /// gate cells (`FENCE`, `GATE`) placed by cards, whichever cards, each
    /// cell with its card's cell HP. A breach splits a segment; touching
    /// fences make one.
    fn fence_segments(&self) -> Vec<Vec<(u32, f32)>> {
        let g = &self.state.sim.grid;
        let mut left: BTreeMap<u32, f32> = BTreeMap::new();
        for st in &self.state.cards.structures {
            if let StructureKind::Fence { cells, cell_hp, .. } = &st.kind {
                left.extend(cells.iter().filter(|&&c| matches!(g.kind[c as usize], FENCE | GATE)).map(|&c| (c, *cell_hp)));
            }
        }
        let mut segments = Vec::new();
        while let Some(first) = left.pop_first() {
            let (mut segment, mut k) = (vec![first], 0);
            while k < segment.len() {
                let c = segment[k].0 as usize;
                let (cx, cy) = (c % g.w, c / g.w);
                for y in cy.saturating_sub(1)..=(cy + 1).min(g.h - 1) {
                    for x in cx.saturating_sub(1)..=(cx + 1).min(g.w - 1) {
                        let n = (y * g.w + x) as u32;
                        if let Some(cell_hp) = left.remove(&n) {
                            segment.push((n, cell_hp));
                        }
                    }
                }
                k += 1;
            }
            segments.push(segment);
        }
        segments
    }

    /// The cells (with their cell HP) of the fence segments an engineer
    /// corps of `radius_m` on `building` covers: those with a cell centre
    /// within the radius, scaled by the building's band, of its walls.
    fn covered_cells<'a>(&self, segments: &'a [Vec<(u32, f32)>], building: u32, radius_m: f32) -> impl Iterator<Item = (u32, f32)> + 'a {
        let (mc, g) = (&self.cfg.match_, &self.state.sim.grid);
        let info = &g.buildings[building as usize];
        let r = radius_m * mc.building_band_scale[mc.building_band(info.area_m2)];
        let covered: Vec<bool> = segments
            .iter()
            .map(|s| s.iter().any(|&(c, _)| {
                let [x, y] = g.cell_center(c as usize);
                level::dist2_to_polygon_edge(x, y, &info.polygon) <= r * r
            }))
            .collect();
        segments.iter().zip(covered).filter(|(_, c)| *c).flat_map(|(s, _)| s.iter().copied())
    }

    /// The fence cells an engineer corps of `radius_m` (the card's) on
    /// `building` would repair now: the browser's targeting preview.
    pub fn repair_cover(&self, building: u32, radius_m: f32) -> Vec<u32> {
        if building as usize >= self.state.sim.grid.buildings.len() {
            return Vec::new();
        }
        self.covered_cells(&self.fence_segments(), building, radius_m).map(|(c, _)| c).collect()
    }

    /// The fence cells the placed engineer corps repair, sorted (the
    /// browser highlights them).
    pub fn repaired_cells(&self) -> Vec<u32> {
        self.repair_reach().cells.iter().map(|&(c, ..)| c).collect()
    }

    /// The open cells, sorted, under a trap's line (spike strip, fuel ditch):
    /// measured and refused like a fence's, at most `length_m` placed.
    fn trap_cells(&self, pts: &[[f32; 2]], length_m: f32, what: &str, card: &str) -> Result<Vec<u32>, ActionError> {
        let sim = &self.state.sim;
        let (len, open) = sim.fence_preview(pts).map_err(|reason| ActionError::Placement { reason })?;
        if len > length_m + 1e-3 {
            return Err(ActionError::Placement { reason: format!("{what} is {len:.0} m, {card} allows {length_m:.0} m") });
        }
        let mut cells: Vec<u32> = open.iter().filter(|&&c| sim.grid.kind[c] == WALK).map(|&c| c as u32).collect();
        if cells.is_empty() {
            return Err(ActionError::Placement { reason: format!("a {what} goes on open ground") });
        }
        cells.sort_unstable();
        cells.dedup();
        Ok(cells)
    }

    /// A spot uniform in the disc of radius `s` around `p` (rejection, no
    /// trig; `p` itself if the spot drawn is not revealed), moved to the
    /// nearest open cell. Draws from the card effects stream.
    fn scatter(&mut self, p: [f32; 2], s: f32) -> Result<[f32; 2], ActionError> {
        let [mut x, mut y] = p;
        let rng = &mut self.state.cards.effects_rng;
        for _ in 0..16 {
            let dx = (rng.f32() * 2.0 - 1.0) * s;
            let dy = (rng.f32() * 2.0 - 1.0) * s;
            if dx * dx + dy * dy <= s * s {
                if self.point_revealed(x + dx, y + dy) {
                    x += dx;
                    y += dy;
                }
                break;
            }
        }
        let sim = &self.state.sim;
        let c = sim.grid.cell_of(x, y);
        if sim.grid.kind[c] != WALK {
            match sim.nearest_walkable(c) {
                Some(t) => [x, y] = sim.grid.cell_center(t),
                None => return Err(ActionError::Placement { reason: "no open ground near this point".into() }),
            }
        }
        Ok([x, y])
    }

    /// A building card's target: 1 to `max` distinct revealed buildings that
    /// hold no card yet.
    fn check_buildings(&self, card: &str, bs: &[u32], max: u32) -> Result<(), ActionError> {
        if bs.is_empty() {
            return Err(ActionError::Placement { reason: "choose at least one building".into() });
        }
        if bs.len() as u32 > max {
            return Err(ActionError::TooManyBuildings { card: card.to_string(), max });
        }
        for (k, &b) in bs.iter().enumerate() {
            if bs[..k].contains(&b) {
                return Err(ActionError::Placement { reason: "the same building is chosen twice".into() });
            }
            if !self.building_revealed(b) {
                return Err(ActionError::NotRevealed { building: b });
            }
            if self.structure_of_building(b).is_some() {
                return Err(ActionError::BuildingHasCard { building: b });
            }
        }
        Ok(())
    }

    /// Every garrison's weapon from its card: the range scaled by its
    /// building's band, then range and fire rate raised by the buffs that
    /// apply to it (`applied_buffs`: the strongest of each type); its reach
    /// mask is rebuilt when its range changed. Run whenever a garrison or a
    /// buff comes or goes.
    fn update_garrison_weapons(&mut self) {
        let applied = self.applied_buffs();
        let bonus = |b: u32, buff: BuffType| applied.iter().find(|a| a.building == b && a.buff == buff).map_or(0.0, |a| a.bonus);
        let mc = &self.cfg.match_;
        let sim = &mut self.state.sim;
        let grid = &sim.grid;
        let scale = |b: u32| mc.building_band_scale[mc.building_band(grid.buildings[b as usize].area_m2)];
        let mut garrisons = Vec::new();
        for st in &self.state.cards.structures {
            if let (StructureKind::Garrison { buildings }, Effect::Garrison { weapon, .. }) = (&st.kind, &self.cards.get(&st.card).expect("known card").effect) {
                garrisons.extend(buildings.iter().map(|&b| (b, *weapon)));
            }
        }
        for t in sim.towers.iter_mut() {
            let Some(&(b, def)) = garrisons.iter().find(|g| g.0 == t.building) else { continue };
            let (range_bonus, rate_bonus) = (bonus(b, BuffType::Range), bonus(b, BuffType::FireRate));
            let w = WeaponDef { fire_rate: def.fire_rate * (1.0 + rate_bonus), ..def }.weapon(&self.cfg);
            let range_m = w.range_m * scale(b) * (1.0 + range_bonus);
            if t.reach.dist.is_empty() || range_m != t.weapon.range_m {
                t.reach = grid.reach(b, range_m);
            }
            t.weapon = Weapon { range_m, ..w };
        }
    }

    fn mulligan(&mut self) -> Result<(), ActionError> {
        let cost = self.cfg.match_.mulligan_cost;
        let cs = &mut self.state.cards;
        if cs.mulligan_used {
            return Err(ActionError::MulliganUsed);
        }
        if cs.played_this_prep > 0 {
            return Err(ActionError::MulliganAfterPlay);
        }
        if cs.hand.is_empty() {
            return Err(ActionError::EmptyHand);
        }
        if cs.supply < cost {
            return Err(ActionError::NotEnoughSupply { need: cost, have: cs.supply });
        }
        cs.supply -= cost;
        cs.mulligan_used = true;
        // The keep marks pointed into the old hand: a choice made before the
        // mulligan no longer counts (T3 review).
        cs.keep_chosen = false;
        let n = cs.hand.len() as u32;
        // Draw the new hand first, the old one set aside: if the deck runs
        // short the discard is reshuffled into it (`draw`), so an old card
        // only comes back once every other card has been drawn.
        let old: Vec<u16> = cs.hand.drain(..).map(|h| h.card).collect();
        cs.draw(n);
        let short = n - cs.hand.len() as u32;
        // Bottom of the deck (index 0), hand order kept: the first old card
        // ends up at the very bottom.
        cs.deck.splice(0..0, old);
        if short > 0 {
            // Deck and discard ran dry: the rest comes from the old hand.
            cs.draw(short);
        }
        Ok(())
    }

    fn keep_cards(&mut self, idx: &[u32]) -> Result<(), ActionError> {
        let max = self.cfg.match_.hand_keep;
        let cs = &mut self.state.cards;
        if idx.len() as u32 > max {
            return Err(ActionError::TooManyKept { max });
        }
        for (k, &i) in idx.iter().enumerate() {
            if i as usize >= cs.hand.len() {
                return Err(ActionError::NoSuchCard { hand_index: i });
            }
            if idx[..k].contains(&i) {
                return Err(ActionError::DuplicateIndex { hand_index: i });
            }
        }
        for (i, h) in cs.hand.iter_mut().enumerate() {
            h.keep = idx.contains(&(i as u32));
        }
        cs.keep_chosen = true;
        Ok(())
    }

    /// (missing hp, total hp) of a fence structure's cells or a garrison's
    /// buildings.
    fn structure_damage(&self, st: &Structure) -> Option<(f32, f32)> {
        let (cells, cell_hp) = match &st.kind {
            StructureKind::Fence { cells, cell_hp, .. } => (cells, cell_hp),
            StructureKind::Garrison { .. } | StructureKind::Shelter { .. } | StructureKind::Broadcast { .. } => {
                let buildings = st.kind.buildings();
                let ts = self.state.sim.towers.iter().filter(|t| !t.is_unit() && buildings.contains(&t.building));
                return Some(ts.fold((0.0, 0.0), |(m, t0), t| (m + (t.max_hp - t.hp), t0 + t.max_hp)));
            }
            StructureKind::Quarantine { .. } | StructureKind::Buff { .. } | StructureKind::Corridor { .. } => return None,
        };
        let g = &self.state.sim.grid;
        let mut missing = 0.0f32;
        let mut total = 0.0f32;
        for &c in cells {
            let c = c as usize;
            match g.kind[c] {
                FENCE | GATE => missing += (cell_hp - g.fence_hp[c]).max(0.0),
                WALK => missing += cell_hp,
                _ => continue,
            }
            total += cell_hp;
        }
        Some((missing, total))
    }

    /// Supply cost of repairing structure `fence_id` now (`None`: no such
    /// fence or garrison, or not damaged).
    pub fn repair_cost(&self, fence_id: u32) -> Option<u32> {
        let st = self.state.cards.structures.iter().find(|s| s.id == fence_id)?;
        let (missing, total) = self.structure_damage(st)?;
        if missing <= 0.0 || total <= 0.0 {
            return None;
        }
        let c = (st.cost as f32 * self.cfg.match_.repair_cost_factor * (missing / total)).ceil();
        Some((c as u32).max(1))
    }

    /// Supply refunded by pulling down structure `id` now.
    pub fn pull_down_refund(&self, id: u32) -> Option<u32> {
        let st = self.state.cards.structures.iter().find(|s| s.id == id)?;
        if st.wave == self.state.wave && self.state.phase == Phase::Prep {
            return Some(st.cost);
        }
        let condition = match self.structure_damage(st) {
            Some((missing, total)) if total > 0.0 => (total - missing) / total,
            Some(_) => 0.0,
            None => 1.0,
        };
        Some((st.cost as f32 * self.cfg.match_.pull_down_refund * condition).floor() as u32)
    }

    fn repair(&mut self, fence_id: u32) -> Result<(), ActionError> {
        let Some(k) = self.state.cards.structures.iter().position(|s| s.id == fence_id) else {
            return Err(ActionError::NoSuchFence { fence_id });
        };
        let cost = self.repair_cost(fence_id).ok_or(ActionError::NothingToRepair { fence_id })?;
        let have = self.state.cards.supply;
        if have < cost {
            return Err(ActionError::NotEnoughSupply { need: cost, have });
        }
        let sim = &mut self.state.sim;
        match self.state.cards.structures[k].kind.clone() {
            StructureKind::Fence { cells, cell_hp, gate, .. } => {
                let kind = if gate { GATE } else { FENCE };
                for &c in &cells {
                    let c = c as usize;
                    if sim.grid.kind[c] == WALK {
                        sim.grid.set_kind(c, kind);
                    }
                    if sim.grid.kind[c] == kind {
                        sim.grid.fence_hp[c] = cell_hp;
                    }
                }
                sim.push_agents_off_blocked_cells();
            }
            StructureKind::Garrison { .. } | StructureKind::Broadcast { .. } => {
                let buildings = self.state.cards.structures[k].kind.buildings();
                for t in sim.towers.iter_mut().filter(|t| !t.is_unit() && buildings.contains(&t.building)) {
                    t.hp = t.max_hp;
                    t.crew = self.cfg.match_.garrison_crew;
                }
            }
            // Empty in prep: the people inside came out at the wave's end.
            StructureKind::Shelter { building } => sim.towers.iter_mut().filter(|t| t.building == building).for_each(|t| t.hp = t.max_hp),
            _ => unreachable!(),
        }
        self.state.cards.supply -= cost;
        Ok(())
    }

    fn pull_down(&mut self, id: u32) -> Result<(), ActionError> {
        let k = self.state.cards.structures.iter().position(|s| s.id == id).ok_or(ActionError::NoSuchStructure { placement_id: id })?;
        let refund = self.pull_down_refund(id).expect("structure exists");
        let st = self.state.cards.structures.remove(k);
        self.state.cards.repair_reach = None;
        let sim = &mut self.state.sim;
        match &st.kind {
            StructureKind::Fence { cells, taken_over, .. } => {
                for &c in cells {
                    let c = c as usize;
                    if sim.grid.kind[c] == FENCE || sim.grid.kind[c] == GATE {
                        sim.grid.set_kind(c, WALK);
                        sim.grid.fence_hp[c] = 0.0;
                    }
                }
                // Cells taken over from older fences go back to them, broken
                // as they were (open ground, 0 hp), at their old position.
                // Only those this fence still holds, and only to a fence that
                // still stands. Ascending original index rebuilds the order.
                for t in taken_over {
                    if !cells.contains(&t.cell) {
                        continue;
                    }
                    let owner = self.state.cards.structures.iter_mut().find(|s| s.id == t.from);
                    if let Some(Structure { kind: StructureKind::Fence { cells: old, .. }, .. }) = owner {
                        let at = (t.index as usize).min(old.len());
                        old.insert(at, t.cell);
                    }
                }
                // Cells newer fences took over from this one are re-pointed to
                // where this fence got them from (its own `TakenCell`), or no
                // longer go back anywhere if it built them. Without this a
                // cell taken over twice was lost once both newer fences were
                // pulled down (T3 review).
                for other in self.state.cards.structures.iter_mut() {
                    if let StructureKind::Fence { taken_over: theirs, .. } = &mut other.kind {
                        if !theirs.iter().any(|t| t.from == id) {
                            continue;
                        }
                        theirs.retain_mut(|t| {
                            if t.from != id {
                                return true;
                            }
                            match taken_over.iter().find(|o| o.cell == t.cell) {
                                Some(o) => {
                                    *t = *o;
                                    true
                                }
                                None => false,
                            }
                        });
                        // Give-back inserts in ascending index (stable sort).
                        theirs.sort_by_key(|t| t.index);
                    }
                }
            }
            StructureKind::Garrison { buildings } => sim.towers.retain(|t| !buildings.contains(&t.building)),
            StructureKind::Shelter { building } | StructureKind::Broadcast { building } => sim.towers.retain(|t| t.building != *building),
            StructureKind::Corridor { cells, .. } => {
                let k = sim.corridors.iter().position(|r| r == cells).expect("its route");
                sim.corridors.remove(k);
            }
            StructureKind::Quarantine { cells, .. } => {
                // Cells another zone also covers keep their junk.
                sim.grid.set_junk(cells, false);
                for other in &self.state.cards.structures {
                    if let StructureKind::Quarantine { cells, .. } = &other.kind {
                        sim.grid.set_junk(cells, true);
                    }
                }
            }
            StructureKind::Buff { .. } => self.update_garrison_weapons(),
        }
        let cs = &mut self.state.cards;
        cs.supply += refund;
        if st.wave == self.state.wave {
            // Placed this prep: the card comes back to the hand.
            let card = self.cards.index(&st.card).expect("known card") as u16;
            if let Some(p) = cs.discard.iter().rposition(|&c| c == card) {
                cs.discard.remove(p);
            } else if let Some(p) = cs.exile.iter().rposition(|&c| c == card) {
                cs.exile.remove(p);
            } else if let Some(p) = cs.deck.iter().rposition(|&c| c == card) {
                cs.deck.remove(p);
            }
            cs.hand.push(HandCard { card, keep: false });
            cs.played_this_prep = cs.played_this_prep.saturating_sub(1);
            cs.played_this_wave = cs.played_this_wave.saturating_sub(1);
        }
        Ok(())
    }

    fn building_revealed(&self, b: u32) -> bool {
        let g = &self.state.sim.grid;
        match g.buildings.get(b as usize) {
            Some(info) if info.cell_count > 0 => {
                let (lx, ly) = (info.centroid[0] + g.origin[0], info.centroid[1] + g.origin[1]);
                let (dx, dy) = (lx - self.center[0], ly - self.center[1]);
                let r = self.radius_m();
                dx * dx + dy * dy <= r * r
            }
            _ => false,
        }
    }

    // ------------------------------------------------------------ the loop

    pub fn step(&mut self) {
        self.step_timed(&mut NoClock);
    }

    /// One tick. Prep: cosmetic wander. Running: the wave. Otherwise idle.
    pub fn step_timed<C: Clock>(&mut self, clock: &mut C) {
        self.tick += 1;
        match self.state.phase {
            Phase::Prep => self.state.sim.step_timed(clock),
            Phase::Running => {
                self.repair_structures();
                let sim = &mut self.state.sim;
                let t = sim.tick as f32 / sim.cfg.tick_hz as f32;
                sim.fatigue = self.cfg.match_.fatigue_at(t);
                sim.step_timed(clock);
                if let Some(o) = sim.outcome() {
                    self.finish_wave(o);
                }
            }
            _ => {}
        }
    }

    /// Reveal the next wave's ring, add its newcomers and open its prep.
    fn enter_prep(&mut self) {
        let k = self.state.wave + 1;
        self.reveal(k);
        let st = &mut self.state;
        st.wave = k;
        let sim = &mut st.sim;
        sim.release_sheltered();
        sim.alerted.fill(false);
        sim.push_agents_off_blocked_cells();
        // Newcomers: buildings whose centroid is in this ring.
        let (origin, center, rings) = (sim.grid.origin, self.center, &self.rings);
        let ring_buildings: Vec<usize> = (0..sim.grid.buildings.len())
            .filter(|&b| {
                let [x, y] = sim.grid.buildings[b].centroid;
                let (dx, dy) = (x + origin[0] - center[0], y + origin[1] - center[1]);
                let d2 = dx * dx + dy * dy;
                let ring = rings.iter().position(|&r| d2 <= r * r).map_or(rings.len(), |w| w + 1);
                ring == k as usize
            })
            .collect();
        let mut rng = Pcg32::new(self.setup.seed, streams::stream(streams::SPAWN, k));
        st.newcomers = sim.spawn_newcomers(&ring_buildings, self.setup.population_multiplier as f64, &mut rng);
        for i in 0..sim.n {
            if sim.state[i] == DEAD {
                sim.timer[i] = 0; // no kill flash carried into prep
            }
            sim.vx[i] = 0.0;
            sim.vy[i] = 0.0;
        }
        sim.phase = GamePhase::Setup;
        sim.tick = 0;
        // Tactical units and strikes last one wave. A soldier still standing
        // leaves the map; its slot stays `ABSENT`.
        for t in sim.towers.iter().filter(|t| t.agent != NONE) {
            if sim.state[t.agent as usize] == SOLDIER {
                sim.state[t.agent as usize] = ABSENT;
            }
        }
        sim.towers.retain(|t| !t.is_unit());
        sim.effects.clear();
        // A fuel ditch still burning is used up.
        sim.ditches.retain(|d| d.lit.is_none());
        // Car alarms too; a bait stays until zombies destroy it.
        sim.lures.retain(|l| l.until_tick.is_none());
        sim.rng = Pcg32::new(self.setup.seed, streams::stream(streams::PREP_WANDER, k));
        sim.spawn_x.clone_from(&sim.x);
        sim.spawn_y.clone_from(&sim.y);
        st.phase = Phase::Prep;
        st.outbreak_sites.clear();
        // Cards: supply income, keep / discard, draw.
        let mc = &self.cfg.match_;
        let cs = &mut st.cards;
        let earned = st.results.last().filter(|r| r.wave + 1 == k).map_or(0, |r| r.supply_earned);
        cs.income = if k == 1 {
            SupplyIncome { base: mc.supply_start + mc.supply_base_income, civilians: 0 }
        } else {
            SupplyIncome { base: mc.supply_base_income, civilians: earned.saturating_sub(mc.supply_base_income) }
        };
        cs.supply += cs.income.base + cs.income.civilians;
        // Looting depots on the map (all played in an earlier prep) pay too.
        let grid = &st.sim.grid;
        for s in &cs.structures {
            if let (StructureKind::Buff { building }, Effect::Income { supply }) = (&s.kind, &self.cards.get(&s.card).expect("known card").effect) {
                let band = mc.building_band(grid.buildings[*building as usize].area_m2);
                cs.supply += (*supply as f32 * mc.building_band_scale[band]).floor() as u32;
            }
        }
        cs.deck_rng = Pcg32::new(self.setup.seed, streams::stream(streams::DECK, k));
        if k == 1 {
            cs.shuffle_deck();
        } else {
            let chosen = cs.keep_chosen;
            let mut kept = Vec::new();
            for (i, h) in cs.hand.drain(..).enumerate() {
                let keep = if chosen { h.keep } else { (i as u32) < mc.hand_keep };
                if keep && (kept.len() as u32) < mc.hand_keep {
                    kept.push(HandCard { card: h.card, keep: false });
                } else {
                    if self.cards.cards[h.card as usize].has(Keyword::Surplus) {
                        cs.supply += mc.surplus_supply;
                    }
                    cs.discard.push(h.card);
                }
            }
            cs.hand = kept;
        }
        cs.draw(mc.hand_draw);
        cs.mulligan_used = false;
        cs.keep_chosen = false;
        cs.played_this_prep = 0;
        cs.played_this_wave = 0;
        // The reveal may close pockets with the level's own fences: the map
        // shows them before any action (prep doesn't step in the page).
        self.state.sim.update_safe_areas();
        let h = self.state_hash();
        self.state.start_hash = h;
        self.prep_snapshot = self.state.snapshot();
        self.attempt_start = self.tick;
    }

    /// Open wave `k`'s disc: apply the chunks it touches (block-id order),
    /// restore the geometry inside it, add level fences of the new ring, and
    /// wall off pockets not connected to the area kept so far (wave 1: not
    /// in its largest region).
    fn reveal(&mut self, k: u8) {
        let r = self.rings[k as usize - 1];
        let st = &mut self.state;
        for (id, sc) in &self.chunks {
            if st.applied.contains(id) || !Match::bounds_due(&sc.chunk.bounds, self.center, r, self.cfg.match_.block_margin_m) {
                continue;
            }
            for b in &sc.chunk.buildings {
                let g = &mut st.sim.grid;
                let (mut info, mut cells) = g.rasterize_building(b, &st.base);
                // Only the cells not revealed yet (this ring, later rings and
                // cells beyond the last ring) take the building: the part of
                // a late block's building reaching into rings revealed
                // before stays open ground, and `building_at`, `base` and
                // `cell_count` agree with that (T2 review).
                let cr = &self.cell_ring;
                cells.retain(|&c| cr[c] == 0 || cr[c] >= k);
                info.cell_count = cells.len() as u32;
                let bi = g.buildings.len() as u32;
                for c in cells {
                    st.base[c] = BUILDING;
                    g.building[c] = bi;
                }
                g.buildings.push(info);
            }
            // Water: open ground of this block's cells only, not revealed
            // yet. Buildings win over water whatever the block order (a
            // building rasterizes over water, water only takes open ground).
            let g = &st.sim.grid;
            for c in g.water_cells(&sc.chunk.water, &sc.chunk.bridges, sc.chunk.bounds, self.cfg.bridge_half_width_m) {
                let cr = self.cell_ring[c];
                if st.base[c] == WALK && (cr == 0 || cr >= k) {
                    st.base[c] = WATER;
                }
            }
            // OSM walls (this block's cells on a wall line, and gates on
            // them) and slow ground (the slowest type on a cell), marked
            // now and laid with the ring (below).
            let g = &st.sim.grid;
            let local = |&[x, y]: &[f32; 2]| [x - g.origin[0], y - g.origin[1]];
            if let Some((x0, y0, x1, y1)) = g.cells_in_bounds(sc.chunk.bounds) {
                let inside = |c: usize| (x0..=x1).contains(&(c % g.w)) && (y0..=y1).contains(&(c / g.w));
                for b in &sc.chunk.barriers {
                    let pts: Vec<[f32; 2]> = b.line.iter().map(local).collect();
                    let t = slow_type(b.kind);
                    for c in g.rasterize_polyline(&pts).into_iter().filter(|&c| inside(c)) {
                        if b.kind == BarrierKind::Wall {
                            self.osm_wall[c] |= OSM_WALL;
                        } else if g.slow_speed[t as usize] < g.slow_speed[self.osm_slow[c] as usize] {
                            self.osm_slow[c] = t;
                        }
                    }
                }
            }
            // A gate marks its own cell, whatever block holds the cell's
            // centre: each gate is in one chunk only.
            for c in sc.chunk.gates.iter().flat_map(|p| g.rasterize_polyline(&[local(p)])) {
                self.osm_wall[c] |= OSM_GATE;
            }
            st.applied.push(*id);
        }
        let g = &mut st.sim.grid;
        // The area kept so far (walkable before this reveal): it is never
        // walled. WALK cells only: walling turns WALK into WALL but leaves
        // fences, so a level fence inside a walled pocket is still FENCE and
        // as an anchor reopened the pocket at the next reveal (T2 review).
        // Fences of the played area still join it through the flood (fences
        // count as open there).
        let kept: Vec<bool> = g.kind.iter().map(|&kd| kd == WALK).collect();
        for c in 0..g.kind.len() {
            let rc = self.cell_ring[c];
            if rc == 0 || rc > k {
                continue;
            }
            if rc == k {
                g.kind[c] = st.base[c];
                // Slow ground on open ground only, a wall winning over it.
                if st.base[c] == WALK && self.osm_wall[c] & OSM_WALL == 0 {
                    g.slow_ground[c] = self.osm_slow[c];
                }
                if self.osm_wall[c] & OSM_WALL != 0 && st.base[c] == WALK {
                    g.kind[c] = if self.osm_wall[c] & OSM_GATE != 0 { GATE } else { FENCE };
                    g.fence_hp[c] = self.cfg.osm_wall_cell_hp;
                } else if self.level_fence[c] && st.base[c] == WALK {
                    g.kind[c] = FENCE;
                    g.fence_hp[c] = self.cfg.fence_cell_hp;
                }
            } else if g.kind[c] == WALL && st.base[c] == WALK {
                g.kind[c] = WALK; // a pocket walled earlier may connect now
            }
        }
        // Wall the pockets: open regions connected to none of the cells kept
        // so far (wave 1: everything but the largest region). Not "keep the
        // largest", which walled the whole played area when the new ring
        // held a larger region not connected to it (T2 review).
        g.keep_regions_touching(|kd| kd == WALK || kd == FENCE || kd == GATE, |kd| kd == WALK, &kept);
        g.rebuild_step_masks();
    }

    fn start_wave(&mut self) {
        let k = self.state.wave;
        let mc = &self.cfg.match_;
        let st = &mut self.state;
        let sim = &mut st.sim;
        // Prep wandering was cosmetic: back to the prep-start positions.
        sim.x.copy_from_slice(&sim.spawn_x);
        sim.y.copy_from_slice(&sim.spawn_y);
        sim.vx.fill(0.0);
        sim.vy.fill(0.0);
        sim.rng = Pcg32::new(self.setup.seed, streams::stream(streams::WANDER, k));
        st.cards.effects_rng = Pcg32::new(self.setup.seed, streams::stream(streams::CARD_EFFECTS, k));
        st.cards.played_this_prep = 0;
        sim.push_agents_off_blocked_cells();
        sim.grid.rebuild_step_masks();
        sim.field_cells = sim.grid.kind.iter().filter(|&&k| crate::field::passable(k, crate::field::Mode::Chase)).count();
        sim.tick = 0;
        sim.reset_shelter();
        for t in sim.towers.iter_mut() {
            t.cooldown = 0;
        }
        let start = sim.stats.civilians;
        st.wave_start_civilians = start;
        sim.stats.initial_civilians = start;
        sim.stats.first_breach_tick = None;
        // f32 0.15 is a hair above 0.15 (relative error ~4e-8, so up to
        // ~0.006 at 100k civilians): without the tolerance an exact product
        // (15% of 760 = 114) would round up to 115.
        sim.loss_below = (mc.defeat_fraction as f64 * start as f64 - 1e-3).ceil() as u32;
        sim.fatigue = mc.fatigue_at(0.0);
        sim.runner_chance = mc.runner_chance[k as usize - 1];
        sim.heavy_chance = mc.heavy_chance[k as usize - 1];
        // No water on the map so far, no swimmers: those zombies stay walkers.
        let wet = sim.grid.kind.contains(&WATER);
        sim.swimmer_chance = if wet { mc.swimmer_chance[k as usize - 1] } else { 0.0 };
        sim.type_rng = Pcg32::new(self.setup.seed, streams::stream(streams::ZOMBIE_TYPE, k));
        st.counters0 = [sim.stats.zombies_killed, sim.stats.bites, sim.stats.fence_cells_broken];

        // Outbreak: wave 1 anywhere; later waves in the new ring, except
        // `inner_outbreaks` clusters inside earlier territory.
        let w = k as usize - 1;
        let mut rng = Pcg32::new(self.setup.seed, streams::stream(streams::OUTBREAK, k));
        let (clusters, n_inner) = self.outbreaks[w];
        let (clusters, n_inner) = (clusters as usize, n_inner as usize);
        let (origin, center) = (sim.grid.origin, self.center);
        let civilians: Vec<u32> = (0..sim.n as u32).filter(|&i| sim.state[i as usize] == CIVILIAN).collect();
        let mut seeds = Vec::new();
        if k == 1 {
            sim.pick_outbreak_seeds(&civilians, clusters, &mut rng, &mut seeds);
        } else {
            let r_prev = self.rings[w - 1];
            let inside = |i: u32| {
                let (dx, dy) = (sim.x[i as usize] + origin[0] - center[0], sim.y[i as usize] + origin[1] - center[1]);
                dx * dx + dy * dy <= r_prev * r_prev
            };
            let (inner, ring): (Vec<u32>, Vec<u32>) = civilians.iter().partition(|&&i| inside(i));
            sim.pick_outbreak_seeds(&inner, n_inner, &mut rng, &mut seeds);
            // An empty new ring (no buildings there) falls back to anywhere.
            let rest = if ring.is_empty() { &civilians } else { &ring };
            sim.pick_outbreak_seeds(rest, clusters - seeds.len(), &mut rng, &mut seeds);
        }
        st.outbreak_sites = seeds.iter().map(|&s| [sim.x[s], sim.y[s]]).collect();
        sim.infect_clusters(&seeds, mc.outbreak_radius_m[w], mc.outbreak_min_per_cluster[w] as usize);
        sim.phase = GamePhase::Running;
        sim.recompute_chase();
        sim.recompute_threat_and_flee();
        st.phase = Phase::Running;
    }

    fn finish_wave(&mut self, o: Outcome) {
        let k = self.state.wave;
        let won = o == Outcome::Win;
        self.state.phase = match (won, k >= self.waves()) {
            (true, true) => Phase::MatchWon,
            (true, false) => Phase::WaveWon,
            (false, _) => Phase::WaveLost,
        };
        let end_hash = self.state_hash();
        let mc = &self.cfg.match_;
        let st = &mut self.state;
        let s = &st.sim.stats;
        let supply_earned = if won && k < self.rings.len() as u8 { mc.supply_base_income + s.civilians / mc.supply_civilians_per_point[k as usize - 1] } else { 0 };
        let r = WaveResult {
            wave: k,
            won,
            ticks: st.sim.tick,
            radius_m: self.rings[k as usize - 1],
            newcomers: st.newcomers,
            start_civilians: st.wave_start_civilians,
            end_civilians: s.civilians,
            zombies_killed: s.zombies_killed - st.counters0[0],
            bites: s.bites - st.counters0[1],
            fence_cells_broken: s.fence_cells_broken - st.counters0[2],
            outbreak_clusters: st.outbreak_sites.len() as u32,
            supply_earned,
            cards_played: st.cards.played_this_wave,
            start_hash: st.start_hash,
            end_hash,
        };
        st.results.push(r);
        let prep_hash = st.start_hash;
        let result = if won { AttemptResult::Won } else { AttemptResult::Lost };
        self.attempts.push(WaveAttempt { wave: k, result, start_tick: self.attempt_start, end_tick: self.tick, prep_hash, end_hash });
    }

    // ------------------------------------------------------------ queries

    pub fn phase(&self) -> Phase {
        self.state.phase
    }
    /// Current wave, 1-based.
    pub fn wave(&self) -> u8 {
        self.state.wave
    }
    pub fn waves(&self) -> u8 {
        self.rings.len() as u8
    }
    /// Radius of wave `wave`'s disc (1-based), meters.
    pub fn ring_radius_m(&self, wave: u8) -> f32 {
        self.rings[(wave.max(1) as usize - 1).min(self.rings.len() - 1)]
    }
    /// The revealed radius (the current wave's), meters.
    pub fn radius_m(&self) -> f32 {
        if self.state.wave == 0 {
            0.0
        } else {
            self.ring_radius_m(self.state.wave)
        }
    }
    /// Play-area centre in sim coordinates.
    pub fn center(&self) -> [f32; 2] {
        let o = self.state.sim.grid.origin;
        [self.center[0] - o[0], self.center[1] - o[1]]
    }
    /// The sim, for rendering and inspection.
    pub fn sim(&self) -> &Sim {
        &self.state.sim
    }
    /// Direct access for tests and tools only: changes made here bypass the
    /// action log, so a replay will not reproduce them.
    pub fn debug_sim_mut(&mut self) -> &mut Sim {
        &mut self.state.sim
    }
    pub fn config(&self) -> &Config {
        &self.cfg
    }
    pub fn setup(&self) -> &MatchSetup {
        &self.setup
    }
    /// Ticks stepped since the match was created (any phase, never reset).
    pub fn tick(&self) -> u64 {
        self.tick
    }
    /// Ticks since the current wave started (or since its prep began).
    pub fn wave_tick(&self) -> u32 {
        self.state.sim.tick
    }
    pub fn log(&self) -> &[LoggedAction] {
        &self.log
    }
    /// Every wave attempt that ended so far, in order (won, lost and
    /// abandoned; retries and restarts never drop one).
    pub fn attempts(&self) -> &[WaveAttempt] {
        &self.attempts
    }
    /// Match tick when the current attempt's prep opened.
    pub fn attempt_start_tick(&self) -> u64 {
        self.attempt_start
    }
    /// The level shell as given to `new_streaming` (for `Match::new`: the
    /// level without its buildings).
    pub fn shell(&self) -> &LevelPack {
        &self.input_shell
    }
    /// Built by `Match::new` / `new_with_cards` from a whole level.
    pub fn is_whole_level(&self) -> bool {
        self.whole_level
    }
    /// Whether cell `c` lies on an OSM wall (a wall or gate cell when it
    /// opened, open ground once broken).
    pub fn is_osm_wall(&self, c: usize) -> bool {
        self.osm_wall[c] & OSM_WALL != 0
    }
    /// Every chunk the match holds (applied or not), in block-id order.
    pub fn chunks(&self) -> impl Iterator<Item = &BuildingChunk> {
        self.chunks.values().map(|s| &s.chunk)
    }
    /// The building on the cell under sim point (x, y): the clicked cell
    /// only, `None` off the grid, on a cell with no building or for a
    /// building with no cell (`cell_count == 0`). Unlike `Sim::building_at`
    /// there is no polygon fallback, which can name a half-applied building
    /// on its open part (DECISIONS.md, "Match"); the browser must use this.
    pub fn building_at(&self, x: f32, y: f32) -> Option<u32> {
        let g = &self.state.sim.grid;
        if !(x >= 0.0 && y >= 0.0 && x < g.w as f32 * g.cell && y < g.h as f32 * g.cell) {
            return None;
        }
        let b = g.building[g.cell_of(x, y)];
        if b == crate::grid::NO_BUILDING || g.buildings.get(b as usize).map_or(true, |i| i.cell_count == 0) {
            return None;
        }
        Some(b)
    }
    /// RetryWave + RestartMatch count (0 earns the no-retry bonus).
    pub fn retries(&self) -> u32 {
        self.retries
    }
    pub fn restarts(&self) -> u32 {
        self.restarts
    }
    /// Results of the waves played so far (the latest attempt of each).
    pub fn results(&self) -> &[WaveResult] {
        &self.state.results
    }
    /// Civilians added by the current wave's ring.
    pub fn newcomers(&self) -> u32 {
        self.state.newcomers
    }
    /// Civilians at the current wave's Start (0 before it).
    pub fn wave_start_civilians(&self) -> u32 {
        self.state.wave_start_civilians
    }
    /// The wave is lost when civilians drop below this.
    pub fn defeat_threshold(&self) -> u32 {
        self.state.sim.loss_below
    }
    /// Civilian speed factor now.
    pub fn fatigue(&self) -> f32 {
        self.state.sim.fatigue
    }
    /// Outbreak seed positions of the current wave (sim coordinates). Hidden
    /// information: for tests and debug views, not for the player.
    pub fn outbreak_sites(&self) -> &[[f32; 2]] {
        &self.state.outbreak_sites
    }
    // ------------------------------------------------------------ card queries

    /// The card list this match uses.
    pub fn cards(&self) -> &CardDb {
        &self.cards
    }
    /// Supply available now.
    pub fn supply(&self) -> u32 {
        self.state.cards.supply
    }
    /// Supply granted when the current prep opened.
    pub fn supply_income(&self) -> SupplyIncome {
        self.state.cards.income
    }
    /// The hand, in order, with what the UI needs to draw and grey out cards.
    pub fn hand(&self) -> Vec<HandCardView> {
        self.state
            .cards
            .hand
            .iter()
            .enumerate()
            .map(|(i, h)| {
                let d = self.card_def(h.card);
                HandCardView {
                    hand_index: i as u32,
                    card: d.id.clone(),
                    name: d.name.clone(),
                    kind: d.kind,
                    rarity: d.rarity,
                    cost: d.cost,
                    target: d.effect.target_kind(),
                    keywords: d.keywords.clone(),
                    keep: h.keep,
                    playable: self.can_play(i as u32).is_ok(),
                    choices: self.choices(&d.effect).into_iter().map(|c| self.card_def(c).id.clone()).collect(),
                }
            })
            .collect()
    }
    /// Card ids in hand, in order.
    pub fn hand_ids(&self) -> Vec<&str> {
        self.state.cards.hand.iter().map(|h| self.card_def(h.card).id.as_str()).collect()
    }
    /// Cards left in the draw pile (its order is hidden information).
    pub fn deck_count(&self) -> u32 {
        self.state.cards.deck.len() as u32
    }
    /// Draw pile, next card first. Hidden information: tests and debug only.
    pub fn debug_deck_ids(&self) -> Vec<&str> {
        self.state.cards.deck.iter().rev().map(|&c| self.card_def(c).id.as_str()).collect()
    }
    /// Change one piece of card state directly. Tests only (hash coverage).
    #[doc(hidden)]
    pub fn debug_edit_cards(&mut self, edit: DebugCardEdit) {
        let cs = &mut self.state.cards;
        match edit {
            DebugCardEdit::Supply(v) => cs.supply = v,
            DebugCardEdit::SwapHand(i, j) => cs.hand.swap(i, j),
            DebugCardEdit::SwapDeck(i, j) => cs.deck.swap(i, j),
            DebugCardEdit::SwapDiscard(i, j) => cs.discard.swap(i, j),
            DebugCardEdit::Keep(i, v) => cs.hand[i].keep = v,
            DebugCardEdit::KeepChosen(v) => cs.keep_chosen = v,
            DebugCardEdit::MulliganUsed(v) => cs.mulligan_used = v,
        }
    }
    /// The discard pile, oldest first (public information).
    pub fn discard_ids(&self) -> Vec<&str> {
        self.state.cards.discard.iter().map(|&c| self.card_def(c).id.as_str()).collect()
    }
    pub fn discard_count(&self) -> u32 {
        self.state.cards.discard.len() as u32
    }
    /// The exile pile (Consumable cards played), oldest first.
    pub fn exile_ids(&self) -> Vec<&str> {
        self.state.cards.exile.iter().map(|&c| self.card_def(c).id.as_str()).collect()
    }
    pub fn exile_count(&self) -> u32 {
        self.state.cards.exile.len() as u32
    }
    /// Times the discard was shuffled back into the deck so far.
    pub fn reshuffles(&self) -> u32 {
        self.state.cards.reshuffles
    }
    /// The match's deck list (setup order).
    pub fn deck_list(&self) -> &[String] {
        &self.setup.deck
    }
    /// Whether `Mulligan` would be accepted now (phase, unused, nothing
    /// played, non-empty hand, supply).
    pub fn mulligan_available(&self) -> bool {
        let cs = &self.state.cards;
        self.state.phase == Phase::Prep && !cs.mulligan_used && cs.played_this_prep == 0 && !cs.hand.is_empty() && cs.supply >= self.cfg.match_.mulligan_cost
    }
    pub fn mulligan_used(&self) -> bool {
        self.state.cards.mulligan_used
    }
    pub fn mulligan_cost(&self) -> u32 {
        self.cfg.match_.mulligan_cost
    }
    /// Everything cards left on the map (fences, garrisons), oldest first.
    pub fn structures(&self) -> &[Structure] {
        &self.state.cards.structures
    }
    /// The fence, quarantine zone or corridor that owns grid cell `c` (what a click
    /// on one selects for repair or pull-down).
    pub fn structure_at_cell(&self, c: u32) -> Option<&Structure> {
        self.state.cards.structures.iter().find(|s| matches!(&s.kind, StructureKind::Fence { cells, .. } | StructureKind::Quarantine { cells, .. } | StructureKind::Corridor { cells, .. } if cells.contains(&c)))
    }
    /// Size band of building `b` (`MatchConfig::building_band`), `None` if
    /// there is no such building.
    pub fn building_band(&self, b: u32) -> Option<usize> {
        self.state.sim.grid.buildings.get(b as usize).map(|i| self.cfg.match_.building_band(i.area_m2))
    }
    /// The building card's structure (garrison, buff, safe zone, broadcast
    /// station) on building `b`.
    pub fn structure_of_building(&self, b: u32) -> Option<&Structure> {
        self.state.cards.structures.iter().find(|s| s.kind.buildings().contains(&b))
    }
    /// Placed length (meters) a fence along `points` would have, or why it
    /// can't be placed: lets the UI show "312 / 400 m" while dragging.
    pub fn fence_length_m(&self, points: &[[f32; 2]]) -> Result<f32, String> {
        self.state.sim.fence_preview(points).map(|(l, _)| l)
    }
    /// Outbreak (clusters, inner clusters) of wave `wave` (1-based) after
    /// scaling to this level's rings.
    pub fn outbreak_count(&self, wave: u8) -> (u32, u32) {
        self.outbreaks[(wave.max(1) as usize - 1).min(self.outbreaks.len() - 1)]
    }
    /// Block ids applied to the grid so far, in application order.
    pub fn applied_blocks(&self) -> &[u64] {
        &self.state.applied
    }
    /// The first wave whose disc contains sim point (x, y) (`waves() + 1`
    /// outside the last).
    pub fn wave_of_point(&self, x: f32, y: f32) -> u8 {
        let [cx, cy] = self.center();
        let (dx, dy) = (x - cx, y - cy);
        let d2 = dx * dx + dy * dy;
        self.rings.iter().position(|&r| d2 <= r * r).map_or(self.waves() + 1, |w| w as u8 + 1)
    }
    /// `Match::state_hash` at the start of the current wave's prep.
    pub fn prep_hash(&self) -> u64 {
        self.state.start_hash
    }

    /// FNV-1a over everything the rest of the match depends on: the sim
    /// (`Sim::state_hash` plus `Sim::wave_state_hash`: RNG, defeat line,
    /// fatigue, spawn positions, stats and, while a wave runs, the published
    /// fields and the pending field jobs), the wave, phase, agents in play,
    /// applied blocks, the wave's starting civilians, newcomers and counters,
    /// the results so far (without their hashes), shooters, strikes, traps and
    /// the card state. Two matches with the same hash play on identically,
    /// so T4 can find the first tick where two runs diverge. Excludes inputs
    /// and what a retry must not reset (retries, the log, the match tick)
    /// and the prep snapshot (a copy of an earlier state). See DECISIONS.md,
    /// "Match", for what is left out and why.
    pub fn state_hash(&self) -> u64 {
        let mut h: u64 = 0xcbf2_9ce4_8422_2325;
        let mut eat = |bytes: &[u8]| {
            for &b in bytes {
                h ^= b as u64;
                h = h.wrapping_mul(0x0000_0100_0000_01b3);
            }
        };
        eat(&self.state.sim.state_hash().to_le_bytes());
        eat(&[self.state.wave, self.state.phase as u8]);
        eat(&(self.state.sim.n as u32).to_le_bytes());
        for id in &self.state.applied {
            eat(&id.to_le_bytes());
        }
        // Added in the T2 review fixes (the match fixture hash changed).
        let st = &self.state;
        eat(&st.sim.wave_state_hash().to_le_bytes());
        for v in [st.wave_start_civilians, st.newcomers, st.counters0[0], st.counters0[1], st.counters0[2], st.results.len() as u32] {
            eat(&v.to_le_bytes());
        }
        for r in &st.results {
            eat(&[r.wave, r.won as u8]);
            eat(&r.radius_m.to_bits().to_le_bytes());
            for v in [r.ticks, r.newcomers, r.start_civilians, r.end_civilians, r.zombies_killed, r.bites, r.fence_cells_broken, r.outbreak_clusters, r.supply_earned, r.cards_played] {
                eat(&v.to_le_bytes());
            }
        }
        // Shooters and strikes beyond what `Sim::state_hash` covers.
        let sim = &self.state.sim;
        for t in &sim.towers {
            for v in [t.x, t.y, t.weapon.range_m, t.weapon.min_range_m, t.weapon.splash_m, t.speed_m_tick] {
                eat(&v.to_bits().to_le_bytes());
            }
            eat(&t.weapon.damage.to_le_bytes());
            eat(&t.weapon.period_ticks.to_le_bytes());
            eat(&t.active_from.to_le_bytes());
            eat(&t.kills.to_le_bytes());
            // Soldiers only, so hashes without one are unchanged.
            if t.agent != NONE {
                eat(&t.agent.to_le_bytes());
            }
            // Troops only (paratroopers and garrisons hunt), likewise.
            if t.behaviour != Behaviour::Hunt {
                eat(&[t.behaviour as u8]);
                for v in [t.home[0], t.home[1], t.radius_m] {
                    eat(&v.to_bits().to_le_bytes());
                }
            }
            eat(&t.hp.to_bits().to_le_bytes());
            eat(&t.max_hp.to_bits().to_le_bytes());
            eat(&t.crew.to_le_bytes());
            // Safe zones only, so hashes without one are unchanged; training
            // centers and buses only, likewise.
            if t.capacity > 0 {
                eat(&t.capacity.to_le_bytes());
                if t.train_ticks > 0 || t.is_unit() {
                    eat(&t.train_ticks.to_le_bytes());
                    eat(&t.radius_m.to_bits().to_le_bytes());
                }
            }
            // Broadcast stations only (a building's reach), likewise.
            if !t.is_unit() && t.radius_m > 0.0 {
                eat(&t.radius_m.to_bits().to_le_bytes());
            }
            eat(&(t.doors.len() as u32).to_le_bytes());
            for c in &t.doors {
                eat(&c.to_le_bytes());
            }
            eat(&(t.path.len() as u32).to_le_bytes());
            for p in &t.path {
                eat(&p[0].to_bits().to_le_bytes());
                eat(&p[1].to_bits().to_le_bytes());
            }
        }
        for e in &sim.effects {
            for v in [e.x, e.y, e.radius_m] {
                eat(&v.to_bits().to_le_bytes());
            }
            for v in [e.damage as u32, e.next_tick, e.interval_ticks, e.pulses, e.pulses_left, e.kills] {
                eat(&v.to_le_bytes());
            }
        }
        // Traps and the zombies they slowed, only when some are on the map
        // (older hashes hold).
        if !sim.spikes.is_empty() {
            eat(&[5]);
            for s in &sim.spikes {
                eat(&(s.cells.len() as u32).to_le_bytes());
                for c in &s.cells {
                    eat(&c.to_le_bytes());
                }
                eat(&s.damage.to_le_bytes());
                eat(&s.slow_ticks.to_le_bytes());
            }
            for v in &sim.slow[..sim.n] {
                eat(&v.to_le_bytes());
            }
        }
        if !sim.mines.is_empty() {
            eat(&[6]);
            for m in &sim.mines {
                for v in [m.x, m.y, m.trigger_m, m.radius_m] {
                    eat(&v.to_bits().to_le_bytes());
                }
                eat(&m.damage.to_le_bytes());
            }
        }
        if !sim.gas.is_empty() {
            eat(&[8]);
            for g in &sim.gas {
                for v in [g.x, g.y, g.radius_m] {
                    eat(&v.to_bits().to_le_bytes());
                }
                eat(&g.damage.to_le_bytes());
                eat(&g.interval_ticks.to_le_bytes());
            }
        }
        if !sim.ditches.is_empty() {
            eat(&[9]);
            for d in &sim.ditches {
                eat(&(d.cells.len() as u32).to_le_bytes());
                for c in &d.cells {
                    eat(&c.to_le_bytes());
                }
                eat(&d.damage.to_le_bytes());
                for v in [d.interval_ticks, d.burn_ticks, d.lit.unwrap_or(u32::MAX)] {
                    eat(&v.to_le_bytes());
                }
            }
        }
        // Lures after a marker byte, only when there are some (runs
        // without a lure keep their hashes).
        if !sim.lures.is_empty() {
            eat(&[7]);
            for l in &sim.lures {
                for v in [l.x, l.y, l.radius_m, l.hp.unwrap_or(-1.0)] {
                    eat(&v.to_bits().to_le_bytes());
                }
                eat(&l.until_tick.unwrap_or(u32::MAX).to_le_bytes());
            }
        }
        // Cards: supply, hand, deck, discard, RNG positions, structures.
        let cs = &self.state.cards;
        let id = |c: u16| self.cards.cards[c as usize].id.as_bytes();
        let eat_ids = |tag: u8, list: &mut dyn Iterator<Item = u16>, eat: &mut dyn FnMut(&[u8])| {
            eat(&[tag]);
            for c in list {
                eat(id(c));
                eat(&[0]);
            }
        };
        let mut eat_dyn = |b: &[u8]| eat(b);
        eat_dyn(&cs.supply.to_le_bytes());
        eat_ids(1, &mut cs.hand.iter().map(|h| h.card), &mut eat_dyn);
        let keeps: Vec<u8> = cs.hand.iter().map(|h| h.keep as u8).collect();
        eat_dyn(&keeps);
        eat_ids(2, &mut cs.deck.iter().copied(), &mut eat_dyn);
        eat_ids(3, &mut cs.discard.iter().copied(), &mut eat_dyn);
        // Only when some card is exiled (new with the keywords), so the
        // hashes of runs without one still hold.
        if !cs.exile.is_empty() {
            eat_ids(4, &mut cs.exile.iter().copied(), &mut eat_dyn);
        }
        for r in [&cs.deck_rng, &cs.effects_rng] {
            let (a, b) = r.raw_state();
            eat_dyn(&a.to_le_bytes());
            eat_dyn(&b.to_le_bytes());
        }
        // Both flags in one byte: bit 1 (keep choice) is new in the T3
        // review fixes and 0 in every older run, so older hashes still hold.
        eat_dyn(&[cs.mulligan_used as u8 | (cs.keep_chosen as u8) << 1]);
        for v in [cs.played_this_prep, cs.played_this_wave, cs.next_structure_id, cs.reshuffles, cs.income.base, cs.income.civilians] {
            eat_dyn(&v.to_le_bytes());
        }
        for st in &cs.structures {
            eat_dyn(&st.id.to_le_bytes());
            eat_dyn(st.card.as_bytes());
            eat_dyn(&[0, st.wave]);
            eat_dyn(&st.cost.to_le_bytes());
            match &st.kind {
                StructureKind::Fence { cells, cell_hp, length_m, taken_over, gate } => {
                    eat_dyn(&[if *gate { 3 } else { 1 }]);
                    eat_dyn(&cell_hp.to_bits().to_le_bytes());
                    eat_dyn(&length_m.to_bits().to_le_bytes());
                    for c in cells {
                        eat_dyn(&c.to_le_bytes());
                    }
                    // Taken-over cells after a u32::MAX marker (never a cell
                    // index), only when there are some (older hashes hold).
                    if !taken_over.is_empty() {
                        eat_dyn(&u32::MAX.to_le_bytes());
                        for t in taken_over {
                            for v in [t.cell, t.from, t.index] {
                                eat_dyn(&v.to_le_bytes());
                            }
                        }
                    }
                }
                StructureKind::Garrison { buildings } => {
                    eat_dyn(&[2]);
                    for b in buildings {
                        eat_dyn(&b.to_le_bytes());
                    }
                }
                StructureKind::Quarantine { cells, length_m } => {
                    eat_dyn(&[3]);
                    eat_dyn(&length_m.to_bits().to_le_bytes());
                    for c in cells {
                        eat_dyn(&c.to_le_bytes());
                    }
                }
                StructureKind::Buff { building } => {
                    eat_dyn(&[4]);
                    eat_dyn(&building.to_le_bytes());
                }
                StructureKind::Shelter { building } => {
                    eat_dyn(&[5]);
                    eat_dyn(&building.to_le_bytes());
                }
                StructureKind::Broadcast { building } => {
                    eat_dyn(&[6]);
                    eat_dyn(&building.to_le_bytes());
                }
                StructureKind::Corridor { cells, length_m } => {
                    eat_dyn(&[7]);
                    eat_dyn(&length_m.to_bits().to_le_bytes());
                    for c in cells {
                        eat_dyn(&c.to_le_bytes());
                    }
                }
            }
        }
        h
    }

    /// Approximate heap bytes: the sim, the prep snapshot and the match's
    /// own per-cell arrays.
    pub fn memory_bytes(&self) -> usize {
        let snap = &self.prep_snapshot;
        let g = &snap.sim.grid;
        let snap_bytes = g.kind.len() * 11 + snap.base.len() + snap.sim.x.len() * 34;
        self.state.sim.memory_bytes() + self.state.base.len() + snap_bytes + self.cell_ring.len() * 4
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::field::INF;

    fn marais() -> LevelPack {
        let path = format!("{}/../../levels/paris-marais.json", env!("CARGO_MANIFEST_DIR"));
        LevelPack::from_json(&std::fs::read_to_string(path).unwrap()).unwrap()
    }

    /// Wave 1 of a Marais match, 13 ticks into the wave (field jobs in
    /// flight, one of them past a publish).
    fn running() -> Match {
        let cfg = Config::default_config();
        let mut m = Match::new(&marais(), cfg.clone(), MatchSetup::new(5, &cfg)).unwrap();
        crate::fixture::fixture_prep_plays(&mut m);
        m.apply(Action::StartWave).unwrap();
        for _ in 0..13 {
            m.step();
        }
        assert_eq!(m.phase(), Phase::Running);
        m
    }

    /// Changing any one piece of state the rest of a running wave depends
    /// on changes `Match::state_hash` (T2 review: the RNG, the defeat line,
    /// fatigue, spawn positions, the fields and the field jobs were left out).
    #[test]
    fn state_hash_covers_what_the_rest_of_a_wave_depends_on() {
        let base = running().state_hash();
        assert_eq!(running().state_hash(), base);
        type Edit = fn(&mut Match);
        let edits: Vec<(&str, Edit)> = vec![
            ("rng", |m| {
                m.state.sim.rng.next_u32();
            }),
            ("zombie type rng", |m| {
                m.state.sim.type_rng.next_u32();
            }),
            ("runner chance", |m| m.state.sim.runner_chance += 0.01),
            ("heavy chance", |m| m.state.sim.heavy_chance += 0.01),
            ("swimmer chance", |m| m.state.sim.swimmer_chance += 0.01),
            ("zombie type", |m| m.state.sim.zombie_type[3] ^= 1),
            ("loss_below", |m| m.state.sim.loss_below += 1),
            ("wave_start_civilians", |m| m.state.wave_start_civilians += 1),
            ("newcomers", |m| m.state.newcomers += 1),
            ("counters at start", |m| m.state.counters0[1] += 1),
            ("fatigue (one bit)", |m| m.state.sim.fatigue = f32::from_bits(m.state.sim.fatigue.to_bits() ^ 1)),
            ("spawn_x", |m| m.state.sim.spawn_x[3] += 0.25),
            ("spawn_y", |m| m.state.sim.spawn_y[3] += 0.25),
            ("n", |m| m.state.sim.n += 1),
            ("alerted", |m| m.state.sim.alerted[3] = true),
            ("corridor field", |m| {
                let s = &mut m.state.sim;
                s.corridor = vec![INF; s.grid.kind.len()];
                s.corridor[0] = 0;
            }),
            ("stats", |m| m.state.sim.stats.bites += 1),
            ("results", |m| {
                let r = WaveResult { wave: 1, won: true, ticks: 1, radius_m: 150.0, newcomers: 0, start_civilians: 0, end_civilians: 0, zombies_killed: 0, bites: 0, fence_cells_broken: 0, outbreak_clusters: 0, supply_earned: 0, cards_played: 0, start_hash: 0, end_hash: 0 };
                m.state.results.push(r);
            }),
            ("published chase field", |m| {
                let s = &mut m.state.sim;
                let c = (0..s.chase.len()).find(|&c| s.chase[c] < INF).unwrap();
                s.chase[c] += 1;
            }),
            ("published flee field", |m| {
                let s = &mut m.state.sim;
                let c = (0..s.flee.len()).find(|&c| s.flee[c] < INF).unwrap();
                s.flee[c] += 1;
            }),
            ("published threat field", |m| {
                let s = &mut m.state.sim;
                let lim = s.threat_limit();
                let c = (0..s.threat.len()).find(|&c| s.threat[c] < lim).unwrap();
                s.threat[c] += 1;
            }),
            ("chase job seeds", |m| m.state.sim.chase_dial.seeds[0].0 += 1),
            ("threat job seeds", |m| m.state.sim.threat_dial.seeds[0].0 += 1),
            ("chase job pending", |m| m.state.sim.chase_job = false),
            ("cells broken under the chase job", |m| m.state.sim.chase_breaks.push(7)),
            ("cells broken under the threat job", |m| m.state.sim.threat_breaks.push(7)),
            ("spike strip", |m| m.state.sim.spikes.push(SpikeStrip { cells: vec![7], damage: 20, slow_ticks: 40 })),
            ("mine", |m| m.state.sim.mines.push(Mine { x: 1.0, y: 2.0, trigger_m: 1.5, radius_m: 8.0, damage: 150 })),
            ("gas trap", |m| m.state.sim.gas.push(GasTrap { x: 1.0, y: 2.0, radius_m: 15.0, damage: 15, interval_ticks: 20 })),
            ("fuel ditch", |m| m.state.sim.ditches.push(FuelDitch { cells: vec![7], damage: 25, interval_ticks: 20, burn_ticks: 200, lit: None })),
            ("lure", |m| m.state.sim.lures.push(Lure { x: 1.0, y: 2.0, radius_m: 80.0, hp: Some(300.0), until_tick: None })),
            ("building hp", |m| m.state.sim.towers.iter_mut().find(|t| !t.is_unit()).unwrap().hp -= 0.5),
            ("building max hp", |m| m.state.sim.towers.iter_mut().find(|t| !t.is_unit()).unwrap().max_hp += 1.0),
            ("crew", |m| m.state.sim.towers.iter_mut().find(|t| !t.is_unit()).unwrap().crew += 1),
            ("doors", |m| m.state.sim.towers.iter_mut().find(|t| !t.is_unit()).unwrap().doors.push(7)),
            ("troop behaviour", |m| m.state.sim.towers[0].behaviour = Behaviour::Guard),
        ];
        for (name, edit) in edits {
            let mut m = running();
            edit(&mut m);
            assert_ne!(m.state_hash(), base, "{name} is not in the hash");
        }
        // A slowed zombie, with a spike strip on the map.
        let with_strip = || {
            let mut m = running();
            m.state.sim.spikes.push(SpikeStrip { cells: vec![7], damage: 20, slow_ticks: 40 });
            m
        };
        let mut slowed = with_strip();
        slowed.state.sim.slow[3] = 1;
        assert_ne!(slowed.state_hash(), with_strip().state_hash(), "slow is not in the hash");
        // A lit fuel ditch.
        let with_ditch = || {
            let mut m = running();
            m.state.sim.ditches.push(FuelDitch { cells: vec![7], damage: 25, interval_ticks: 20, burn_ticks: 200, lit: None });
            m
        };
        let mut lit = with_ditch();
        lit.state.sim.ditches[0].lit = Some(3);
        assert_ne!(lit.state_hash(), with_ditch().state_hash(), "a ditch's burn is not in the hash");
        // A clawed bait.
        let with_bait = || {
            let mut m = running();
            m.state.sim.lures.push(Lure { x: 1.0, y: 2.0, radius_m: 80.0, hp: Some(300.0), until_tick: None });
            m
        };
        let mut clawed = with_bait();
        clawed.state.sim.lures[0].hp = Some(299.5);
        assert_ne!(clawed.state_hash(), with_bait().state_hash(), "bait HP is not in the hash");
        // A training center's interval, a bus's reach and its path.
        let with_center = || {
            let mut m = running();
            let t = m.state.sim.towers.iter_mut().find(|t| !t.is_unit()).unwrap();
            (t.capacity, t.train_ticks) = (10, 200);
            let mut bus = Tower::shelter(NO_BUILDING, 1.0, 2.0, 30);
            bus.radius_m = 3.0;
            m.state.sim.towers.push(bus);
            m
        };
        let edits: Vec<(&str, Edit)> = vec![
            ("training interval", |m| m.state.sim.towers.iter_mut().find(|t| t.train_ticks > 0).unwrap().train_ticks = 100),
            ("bus reach", |m| m.state.sim.towers.last_mut().unwrap().radius_m = 4.0),
            ("bus path", |m| m.state.sim.towers.last_mut().unwrap().path.push([5.0, 6.0])),
        ];
        for (name, edit) in edits {
            let mut m = with_center();
            edit(&mut m);
            assert_ne!(m.state_hash(), with_center().state_hash(), "{name} is not in the hash");
        }
        // Threat values above `threat_limit` are never read exactly (the lazy
        // job leaves them unfinished): they don't count.
        let mut m = running();
        let s = &mut m.state.sim;
        let lim = s.threat_limit();
        let c = (0..s.threat.len()).find(|&c| s.threat[c] > lim + 1 && s.threat[c] < INF).unwrap();
        s.threat[c] += 1;
        assert_eq!(m.state_hash(), base);
    }
}
