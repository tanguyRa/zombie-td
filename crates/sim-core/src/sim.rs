//! The simulation: struct-of-arrays agents, spatial hash, flow fields, rules,
//! towers and fences, advanced by a fixed-order tick.

use crate::cards::{Aim, Behaviour};
use crate::config::Config;
use crate::field::{self, Dial, FieldGrid, Mode, DIR_UNIT, INF};
use crate::grid::{Grid, Reach, BUILDING, FENCE, GATE, NO_BUILDING, WALK, WATER};
use crate::level::{self, BuildingKind, LevelPack};
use crate::rng::Pcg32;

pub const CIVILIAN: u8 = 0;
pub const INFECTED: u8 = 1;
pub const ZOMBIE: u8 = 2;
pub const DEAD: u8 = 3;
/// A slot not in play yet (the match sizes agent arrays for every wave up
/// front). Never moves, pushes, bites or gets bitten. Render state 4.
pub const ABSENT: u8 = 4;
/// A soldier on foot (a unit's agent): it moves, shoots through its unit's
/// `Tower` and can be bitten, but is not a civilian. Its render state is
/// `sim_wasm::SOLDIER_RENDER`, since render states 5 and 6 are taken.
pub const SOLDIER: u8 = 5;
/// A civilian inside a safe zone (`Tower::capacity`): never moves, bites or
/// gets bitten, and still counts in `Stats::civilians`. Its `timer` holds
/// the safe zone's tower index. Rendered hidden (render state 4).
pub const SHELTERED: u8 = 6;

/// Zombie types (`Sim::zombie_type`): the baseline walker, the runner
/// (faster, less HP), the heavy (slow, tough, chews structures faster) and
/// the swimmer (a walker that also crosses water), rolled when a zombie is
/// made (`Sim::runner_chance`, `heavy_chance`, `swimmer_chance`).
pub const WALKER: u8 = 0;
pub const RUNNER: u8 = 1;
pub const HEAVY: u8 = 2;
pub const SWIMMER: u8 = 3;

pub const NONE: u32 = u32::MAX;
/// `nearest_slot_beyond`'s state for what zombies bite: civilians and soldiers.
const PREY: u8 = u8::MAX;

#[inline]
fn is_prey(state: u8) -> bool {
    state == CIVILIAN || state == SOLDIER
}

/// Longest fence polyline accepted as drawn, before clipping (meters). Caps
/// the rasterization work of one fence action (DoS guard for replays); far
/// above any card (400 m placed) even when most of the line is clipped.
pub const MAX_FENCE_DRAWN_M: f32 = 10_000.0;

/// 16 unit directions for the random walk (precomputed, no trig at runtime).
const WANDER_DIRS: [[f32; 2]; 16] = [
    [1.0, 0.0],
    [0.923_879_5, 0.382_683_43],
    [0.707_106_77, 0.707_106_77],
    [0.382_683_43, 0.923_879_5],
    [0.0, 1.0],
    [-0.382_683_43, 0.923_879_5],
    [-0.707_106_77, 0.707_106_77],
    [-0.923_879_5, 0.382_683_43],
    [-1.0, 0.0],
    [-0.923_879_5, -0.382_683_43],
    [-0.707_106_77, -0.707_106_77],
    [-0.382_683_43, -0.923_879_5],
    [0.0, -1.0],
    [0.382_683_43, -0.923_879_5],
    [0.707_106_77, -0.707_106_77],
    [0.923_879_5, -0.382_683_43],
];

pub const PHASES: [&str; 9] = ["hash", "fields", "civilians", "zombies", "infected", "separation", "integrate", "towers", "fences"];

/// Time source for per-phase timing (milliseconds). The core does no I/O, so
/// the caller provides it.
pub trait Clock {
    fn now_ms(&mut self) -> f64;
}
pub struct NoClock;
impl Clock for NoClock {
    fn now_ms(&mut self) -> f64 {
        0.0
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Outcome {
    Win,
    Loss,
    Timeout,
}

impl Outcome {
    pub fn as_str(&self) -> &'static str {
        match self {
            Outcome::Win => "win",
            Outcome::Loss => "loss",
            Outcome::Timeout => "timeout",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum GamePhase {
    Setup,
    Running,
    Ended(Outcome),
}

#[derive(Clone, Debug, Default)]
pub struct Stats {
    pub civilians: u32,
    pub infected: u32,
    pub zombies: u32,
    pub dead: u32,
    pub dormant: u32,
    pub initial_civilians: u32,
    pub zombies_killed: u32,
    pub bites: u32,
    pub fence_cells_broken: u32,
    pub first_breach_tick: Option<u32>,
}

/// What a tower (or a unit) shoots with.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Weapon {
    pub range_m: f32,
    /// Zombies closer than this are not targeted (mortars). 0: none.
    pub min_range_m: f32,
    pub damage: u16,
    /// Ticks between shots.
    pub period_ticks: u32,
    /// Every zombie within this radius of the target is hit too. 0: none.
    pub splash_m: f32,
    /// Which zombie in range it shoots.
    pub aim: Aim,
}

/// A shooter: a garrisoned building, or a unit (`building == NO_BUILDING`)
/// such as a paratrooper, a troop's soldier or a patrol vehicle. A soldier
/// unit is also an agent (`agent`): it moves by its `behaviour` and can be
/// bitten as one, and shoots from where it stands while it is a `SOLDIER`.
#[derive(Clone, Debug)]
pub struct Tower {
    pub building: u32,
    pub x: f32,
    pub y: f32,
    pub cooldown: u32,
    pub shots: u32,
    pub kills: u32,
    pub weapon: Weapon,
    /// Sim tick from which it acts (a paratrooper landing). 0: at once.
    pub active_from: u32,
    /// Waypoints still ahead, sim coordinates (a patrol vehicle, which
    /// moves each one reached to the back: it loops). Empty: static.
    pub path: Vec<[f32; 2]>,
    /// Meters per tick along `path`, or a soldier's speed.
    pub speed_m_tick: f32,
    /// The soldier's agent slot. `NONE`: not a person (garrison, vehicle).
    pub agent: u32,
    /// How a soldier moves (`Hunt` for everything else).
    pub behaviour: Behaviour,
    /// A guard's point and how far it strays from it; an escort's radius;
    /// a broadcast station's reach (a building tower with no weapon).
    pub home: [f32; 2],
    pub radius_m: f32,
    /// A match garrison's building HP: zombies at its doors break it down,
    /// and at 0 the building is overrun (`Tower::overrun`); a patrol
    /// vehicle's HP, wrecked at 0 (also `overrun`). `max_hp` 0: the tower
    /// can't be attacked (soldiers, single-wave towers).
    pub hp: f32,
    pub max_hp: f32,
    /// People inside (the garrison's crew, a safe zone's sheltered
    /// civilians); 0 once overrun.
    pub crew: u32,
    /// A safe zone (safe house): how many civilians it takes in; an evac
    /// bus (a unit with a capacity): its seats. 0: neither. Neither fires
    /// (a training center's `weapon` is its militia's).
    pub capacity: u32,
    /// A training center: ticks between two militia coming out (0: not one).
    pub train_ticks: u32,
    /// Cells next to the building (any kind): the open ones are where
    /// zombies attack it and where its people come out.
    pub doors: Vec<u32>,
    /// A match garrison's reach from its building's walls (`Grid::reach`,
    /// rebuilt when its range changes). Empty: it reaches in a circle around
    /// (x, y), like a unit.
    pub reach: Reach,
}

/// A timed area attack (airstrike, napalm): `pulses` pulses of `damage`
/// to every zombie within `radius_m`, the first at `next_tick`, then every
/// `interval_ticks`; `pulses_left` still to come. One of more than one
/// pulse (napalm) is a zone: overlapping ones don't stack.
#[derive(Clone, Debug, PartialEq)]
pub struct AreaEffect {
    pub x: f32,
    pub y: f32,
    pub radius_m: f32,
    pub damage: u16,
    pub next_tick: u32,
    pub interval_ticks: u32,
    pub pulses: u32,
    pub pulses_left: u32,
    pub kills: u32,
}

/// A spike strip (trap card): the open cells it lies on, sorted. A zombie
/// on one of them takes `damage` and is slowed for `slow_ticks`; it is hit
/// again only once the slow has worn off.
#[derive(Clone, Debug, PartialEq)]
pub struct SpikeStrip {
    pub cells: Vec<u32>,
    pub damage: u16,
    pub slow_ticks: u16,
}

/// A mine (trap card), gone once burst: the first zombie within
/// `trigger_m` sets it off, `damage` to every zombie within `radius_m`, and
/// civilians, soldiers and infected there die.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Mine {
    pub x: f32,
    pub y: f32,
    pub trigger_m: f32,
    pub radius_m: f32,
    pub damage: u16,
}

/// A gas trap (trap card), for the whole match: while a wave runs, every
/// `interval_ticks` (on sim ticks that are multiples of it) `damage` to
/// every zombie within `radius_m`, and people there die.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct GasTrap {
    pub x: f32,
    pub y: f32,
    pub radius_m: f32,
    pub damage: u16,
    pub interval_ticks: u32,
}

/// A fuel ditch (trap card): the open cells it lies on, sorted. The first
/// zombie on one lights it; then every `interval_ticks` from that tick
/// `damage` to every zombie on it, and people on it die, until it has burnt
/// `burn_ticks` and is gone. `lit`: ticks it has burnt (None: not lit).
#[derive(Clone, Debug, PartialEq)]
pub struct FuelDitch {
    pub cells: Vec<u32>,
    pub damage: u16,
    pub interval_ticks: u32,
    pub burn_ticks: u32,
    pub lit: Option<u32>,
}

/// A point zombies head for (bait, car alarm): every zombie within
/// `radius_m` that has no civilian to steer to walks straight at it, and
/// within `Config::lure_reach_m` claws at it. `hp`: HP left (None: can't be
/// destroyed); `until_tick`: sim tick it stops at (None: no time limit).
#[derive(Clone, Debug, PartialEq)]
pub struct Lure {
    pub x: f32,
    pub y: f32,
    pub radius_m: f32,
    pub hp: Option<f32>,
    pub until_tick: Option<u32>,
}

impl Lure {
    /// Still pulling at sim tick `tick`.
    pub fn active(&self, tick: u32) -> bool {
        self.hp.is_none_or(|h| h > 0.0) && self.until_tick.is_none_or(|t| tick < t)
    }
}

impl Tower {
    /// A static garrison in `building`, at (x, y), active at once.
    pub fn garrison(building: u32, x: f32, y: f32, weapon: Weapon) -> Tower {
        Tower { building, x, y, cooldown: 0, shots: 0, kills: 0, weapon, active_from: 0, path: Vec::new(), speed_m_tick: 0.0, hp: 0.0, max_hp: 0.0, crew: 0, capacity: 0, train_ticks: 0, doors: Vec::new(), agent: NONE, behaviour: Behaviour::Hunt, home: [0.0, 0.0], radius_m: 0.0, reach: Reach::default() }
    }
    /// A unit (no building) that starts acting at sim tick `active_from`.
    pub fn unit(x: f32, y: f32, weapon: Weapon, active_from: u32, path: Vec<[f32; 2]>, speed_m_tick: f32) -> Tower {
        Tower { building: NO_BUILDING, x, y, cooldown: 0, shots: 0, kills: 0, weapon, active_from, path, speed_m_tick, hp: 0.0, max_hp: 0.0, crew: 0, capacity: 0, train_ticks: 0, doors: Vec::new(), agent: NONE, behaviour: Behaviour::Hunt, home: [0.0, 0.0], radius_m: 0.0, reach: Reach::default() }
    }
    /// A safe zone in `building`, at (x, y), for `capacity` civilians,
    /// empty. It has no weapon.
    pub fn shelter(building: u32, x: f32, y: f32, capacity: u32) -> Tower {
        let none = Weapon { range_m: 0.0, min_range_m: 0.0, damage: 0, period_ticks: 0, splash_m: 0.0, aim: crate::cards::Aim::Nearest };
        Tower { capacity, ..Tower::garrison(building, x, y, none) }
    }
    /// A broadcast station in `building`, at (x, y), reaching `radius_m`.
    /// It has no weapon.
    pub fn broadcast(building: u32, x: f32, y: f32, radius_m: f32) -> Tower {
        Tower { radius_m, ..Tower::shelter(building, x, y, 0) }
    }
    /// A broadcast station still standing: civilians within `radius_m` wake.
    pub fn broadcasting(&self) -> bool {
        !self.is_unit() && self.radius_m > 0.0 && self.hp > 0.0
    }
    pub fn is_unit(&self) -> bool {
        self.building == NO_BUILDING
    }
    /// An evac bus: a unit with seats.
    pub fn is_bus(&self) -> bool {
        self.is_unit() && self.capacity > 0
    }
    /// Its building was overrun (or the vehicle wrecked): the card's effect has ended.
    pub fn overrun(&self) -> bool {
        self.max_hp > 0.0 && self.hp <= 0.0
    }
    /// Zombies attack it: a building with HP left and people inside (a
    /// garrison always has its crew; a safe zone only once someone is in).
    pub fn attackable(&self) -> bool {
        self.hp > 0.0 && (self.capacity == 0 || self.crew > 0)
    }
    /// A safe zone still standing with room for one more civilian (a bus
    /// is not a safe zone).
    pub fn has_room(&self) -> bool {
        self.crew < self.capacity && self.hp > 0.0 && !self.is_unit()
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ThreatJob {
    Idle,
    Threat,
    /// Building the flee seeds, `flee_scan` cells done so far.
    FleeScan,
    Flee,
    Done,
}

/// Where a field job reads the grid: the live grid (unchanged since the
/// job started) or one of the two frozen copies.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum JobGrid {
    Live,
    Frozen(usize),
}

/// A copy of the grid's field inputs (`FieldGrid`), taken just before a
/// fence break changes the grid under a job in flight.
#[derive(Clone, Default)]
struct FrozenGrid {
    kind: Vec<u8>,
    step_chase: Vec<u8>,
    step_flee: Vec<u8>,
    step_swim: Vec<u8>,
}

impl FrozenGrid {
    fn copy_from(&mut self, g: &Grid) {
        for (dst, src) in [(&mut self.kind, &g.kind), (&mut self.step_chase, &g.step_chase), (&mut self.step_flee, &g.step_flee), (&mut self.step_swim, &g.step_swim)] {
            dst.clear();
            dst.extend_from_slice(src);
        }
    }

    fn bytes(&self) -> usize {
        self.kind.capacity() + self.step_chase.capacity() + self.step_flee.capacity() + self.step_swim.capacity()
    }
}

/// The grid a job reads: the live one, or its frozen copy. A job reading
/// the live grid must have started on the current `Grid::version`.
#[inline]
fn job_grid<'a>(grid: &'a Grid, frozen: &'a [FrozenGrid; 2], src: JobGrid, version: u32) -> FieldGrid<'a> {
    match src {
        JobGrid::Live => {
            // Release check too (one compare per call): an in-wave grid write
            // that skipped `freeze_job_grids` would make fields depend on the
            // budget. Every such write goes through `Sim::break_fence_cell`.
            assert_eq!(grid.version, version, "the grid changed under a field job without a frozen copy");
            grid.into()
        }
        JobGrid::Frozen(e) => {
            let f = &frozen[e];
            // Junk and slow ground only change in prep, never under a job:
            // the live copy.
            FieldGrid { w: grid.w, kind: &f.kind, step_chase: &f.step_chase, step_flee: &f.step_flee, step_swim: &f.step_swim, junk: &grid.junk, slow_ground: &grid.slow_ground, slow_cost: grid.slow_cost }
        }
    }
}

#[derive(Clone, Debug)]
pub enum Placement {
    Tower(u32),
    Fence { cells: Vec<u32>, length_m: f32 },
}

#[derive(Clone)]
pub struct Sim {
    pub cfg: Config,
    pub grid: Grid,
    pub seed: u64,
    pub(crate) rng: Pcg32,
    /// Zombie type rolls (a match reseeds it every wave).
    pub(crate) type_rng: Pcg32,

    /// Slots in play: agents `0..n`. The arrays may be longer (a match sizes
    /// them for all waves); slots past `n` are `ABSENT`.
    pub n: usize,
    pub x: Vec<f32>,
    pub y: Vec<f32>,
    pub vx: Vec<f32>,
    pub vy: Vec<f32>,
    pub state: Vec<u8>,
    pub timer: Vec<u16>,
    pub hp: Vec<u16>,
    /// `WALKER`, `RUNNER`, `HEAVY` or `SWIMMER`, rolled when the agent
    /// became a zombie.
    pub zombie_type: Vec<u8>,
    pub bite_cd: Vec<u8>,
    /// Ticks a zombie stays slowed (spike strips), 0: not slowed.
    pub slow: Vec<u16>,
    /// Movement multiplier this tick: 0 = not updated, 1 = awake, P = dormant update.
    pub(crate) step_mul: Vec<u8>,
    pub sep_x: Vec<f32>,
    pub sep_y: Vec<f32>,
    /// Positions `start` resets to (the spawn, or a match wave's prep start).
    pub(crate) spawn_x: Vec<f32>,
    pub(crate) spawn_y: Vec<f32>,

    // Spatial hash (counting sort into flat arrays).
    pub hash_w: usize,
    pub hash_h: usize,
    bucket_m: f32,
    bucket_start: Vec<u32>,
    /// End of the civilian run inside each bucket (civilians are stored first).
    bucket_civ_end: Vec<u32>,
    bucket_fill: Vec<u32>,
    agent_ids: Vec<u32>,
    agent_bucket: Vec<u32>,
    /// Positions and states copied in bucket order at hash time, so
    /// neighbour scans read contiguous memory.
    hx: Vec<f32>,
    hy: Vec<f32>,
    hs: Vec<u8>,

    // Flow fields.
    pub chase: Vec<i32>,
    pub threat: Vec<i32>,
    pub flee: Vec<i32>,
    /// The swimmers' chase field (water passable, `Mode::Swim`): computed
    /// with the chase field, from its seeds, while `swimmer_chance > 0`
    /// (empty until then).
    pub swim: Vec<i32>,
    /// Back buffers the field jobs write into (see `update_fields`).
    chase_next: Vec<i32>,
    swim_next: Vec<i32>,
    threat_next: Vec<i32>,
    flee_next: Vec<i32>,
    pub(crate) chase_dial: Dial,
    swim_dial: Dial,
    /// Threat stops at `threat_limit` (the flee cap, or the wake radius if
    /// larger); cells beyond hold values above it.
    pub(crate) threat_dial: Dial,
    flee_dial: Dial,
    pub(crate) chase_job: bool,
    threat_job: ThreatJob,
    /// The grid each job reads (see `freeze_job_grids`), and the grid
    /// version at the job's start.
    chase_src: JobGrid,
    threat_src: JobGrid,
    chase_version: u32,
    threat_version: u32,
    /// Copies of the grid for jobs whose grid changed after they started.
    /// Two jobs, so two copies at most.
    frozen: [FrozenGrid; 2],
    /// Cells a fence break turned into `WALK` since the pending chase job
    /// (threat + flee job) started, in break order. With the live grid they
    /// give the grid that job reads; only the state hash uses them, the same
    /// whether the job reads a frozen copy or already finished (eager).
    pub(crate) chase_breaks: Vec<u32>,
    pub(crate) threat_breaks: Vec<u32>,
    /// Tests: replaces the per-tick work budget of the jobs
    /// (`f(tick, job, budget)`, job 0 chase, 1 threat + flee). Budgets never
    /// change results.
    #[doc(hidden)]
    pub test_budget: Option<fn(u32, usize, usize) -> usize>,
    /// Tests: ticks that ended with a job paused part-way, per stage (chase,
    /// threat, flee seed scan, flee).
    #[doc(hidden)]
    pub job_pauses: [u32; 4],
    /// Cells a field can reach (walkable or fence): bounds the job budgets.
    pub(crate) field_cells: usize,
    /// Cells finalized by the last job of each kind (sizes the budgets).
    chase_work: usize,
    threat_work: usize,
    /// Flee field start values (0 on walkable cells, INF elsewhere), cached
    /// for one `Grid::version`.
    flee_base: Vec<i32>,
    flee_base_version: Option<u32>,
    flee_counts: Vec<u32>,
    /// Zone cells found by the flee scan, in index order.
    flee_zone: Vec<u32>,
    flee_scan: usize,
    /// Compute every field in full, the pre-T1 way (reference for the
    /// equivalence tests; same results, slower).
    pub eager_fields: bool,
    pub field_recomputes: u32,

    // Fences.
    fence_damage: Vec<f32>,
    fence_touched: Vec<u32>,

    pub towers: Vec<Tower>,
    /// Path distance (field units, `Mode::Flee`) to the nearest open door
    /// of a safe zone with room or cell of a fenced safe zone (`safe_area`):
    /// awake civilians walk down it. Empty: no safe zone has room.
    /// Recomputed only when `shelter_for` (the towers with room) or the
    /// fenced safe zones change, so it keeps the grid of that moment: a
    /// fence broken later is not a way in until then.
    pub shelter: Vec<i32>,
    /// The towers `shelter` was computed for (None: recompute next tick).
    pub(crate) shelter_for: Option<Vec<u32>>,
    /// Evacuation corridors: each route's open cells in order, the last a
    /// door of a safe zone.
    pub corridors: Vec<Vec<u32>>,
    /// Steps left to the end of the nearest corridor route a cell is on or
    /// next to (`INF` elsewhere), over the routes whose last cell is an open
    /// door of a safe zone with room (`shelter` 0). Empty: none. Rebuilt
    /// with `shelter`.
    pub corridor: Vec<i32>,
    /// Civilians sent to a safe zone this wave (broadcast station,
    /// megaphone, corridor): awake while one can be reached, even with no
    /// zombie near. Cleared when the next prep opens.
    pub alerted: Vec<bool>,
    /// Fenced safe zones (DECISIONS.md, "Safe zones: fenced areas"): per
    /// cell, the enclosed area it is in, `NONE` outside one. Empty until a
    /// fence first encloses an area. Fleeing civilians head there like to a
    /// safe house's doors (`shelter`).
    pub safe_area: Vec<u32>,
    /// The grid version `safe_area` was found for (None: look again next tick).
    pub(crate) safe_area_for: Option<u32>,
    /// Area attacks in progress (match tactical cards).
    pub effects: Vec<AreaEffect>,
    /// Traps on the map (match trap cards); they last the whole match.
    pub spikes: Vec<SpikeStrip>,
    pub mines: Vec<Mine>,
    pub gas: Vec<GasTrap>,
    pub ditches: Vec<FuelDitch>,
    /// Active lures (match lure cards), in play order.
    pub lures: Vec<Lure>,
    pub placements: Vec<Placement>,
    pub fence_used_m: f32,
    /// Civilians spawned per building (index = building index).
    pub spawn_counts: Vec<u32>,
    /// Raw (unscaled) population weight per building.
    pub spawn_weights: Vec<f64>,

    pub tick: u32,
    pub phase: GamePhase,
    pub stats: Stats,

    // Rules a match changes per wave (the single-wave defaults are neutral).
    /// Civilian speed multiplier (fatigue), 1 outside a match.
    pub fatigue: f32,
    /// Chance that a new zombie is a runner (0 outside a match: no draw).
    pub runner_chance: f32,
    /// Chance that a new zombie is a heavy (0 outside a match).
    pub heavy_chance: f32,
    /// Chance that a new zombie is a swimmer (0 outside a match and on maps
    /// without water). Above 0 it also turns the swim field on.
    pub swimmer_chance: f32,
    /// The game is lost when civilians drop below this (1: when none are left).
    pub loss_below: u32,
    /// End with `Timeout` after `max_game_seconds` (a match has no timeout).
    pub timeout: bool,
    /// Towers / fence meters allowed in total (placed ones included).
    pub tower_budget: u32,
    pub fence_budget_m: f32,
    /// Milliseconds spent in each phase during the last tick (see `PHASES`).
    pub phase_ms: [f64; 9],
}

#[inline]
fn density(kind: BuildingKind) -> f64 {
    match kind {
        BuildingKind::Residential => 1.0 / 30.0,
        BuildingKind::Commercial => 1.0 / 60.0,
        BuildingKind::Other => 1.0 / 100.0,
    }
}

/// Split `population` over weights `raw` (total > 0): floors first, then one
/// more to the biggest fractional parts (ties by index).
fn largest_remainder(raw: &[f64], population: u32) -> Vec<u32> {
    let nb = raw.len();
    let total: f64 = raw.iter().sum();
    let mut counts = vec![0u32; nb];
    let quotas: Vec<f64> = raw.iter().map(|r| r / total * population as f64).collect();
    let mut assigned = 0u32;
    for b in 0..nb {
        counts[b] = quotas[b].floor() as u32;
        assigned += counts[b];
    }
    let mut order: Vec<usize> = (0..nb).filter(|&b| raw[b] > 0.0).collect();
    order.sort_by(|&a, &b| {
        let fa = quotas[a] - quotas[a].floor();
        let fb = quotas[b] - quotas[b].floor();
        fb.partial_cmp(&fa).unwrap().then(a.cmp(&b))
    });
    let mut k = 0;
    while assigned < population {
        counts[order[k % order.len()]] += 1;
        assigned += 1;
        k += 1;
    }
    counts
}

impl Sim {
    pub fn new(level: &LevelPack, cfg: Config, population: u32, seed: u64) -> Sim {
        let grid = Grid::from_level(level, &cfg);
        let mut sim = Sim::with_capacity(grid, cfg, population as usize, seed);
        sim.n = population as usize;
        sim.spawn_population(population);
        sim.spawn_x = sim.x.clone();
        sim.spawn_y = sim.y.clone();
        sim.stats.civilians = population;
        sim.stats.initial_civilians = population;
        sim
    }

    /// A sim on `grid` with room for `capacity` agents and none in play (all
    /// slots `ABSENT`). The match adds civilians wave by wave.
    pub fn with_capacity(grid: Grid, cfg: Config, capacity: usize, seed: u64) -> Sim {
        let cells = grid.w * grid.h;
        let bucket_m = cfg.hash_bucket_m;
        // The largest extra cost of entering a slow cell (`Dial::new`).
        let slow = cfg.slow_costs().into_iter().max().unwrap_or(0);
        let hash_w = ((grid.w as f32 * grid.cell) / bucket_m).ceil() as usize + 1;
        let hash_h = ((grid.h as f32 * grid.cell) / bucket_m).ceil() as usize + 1;
        let n = capacity;
        Sim {
            rng: Pcg32::new(seed, 0x7a6f_6d62),
            type_rng: Pcg32::new(seed, 0x7479_7065),
            seed,
            n: 0,
            x: vec![0.0; n],
            y: vec![0.0; n],
            vx: vec![0.0; n],
            vy: vec![0.0; n],
            state: vec![ABSENT; n],
            timer: vec![0; n],
            hp: vec![0; n],
            zombie_type: vec![WALKER; n],
            bite_cd: vec![0; n],
            slow: vec![0; n],
            step_mul: vec![0; n],
            sep_x: vec![0.0; n],
            sep_y: vec![0.0; n],
            spawn_x: Vec::new(),
            spawn_y: Vec::new(),
            hash_w,
            hash_h,
            bucket_m,
            bucket_start: vec![0; hash_w * hash_h + 1],
            bucket_civ_end: vec![0; hash_w * hash_h],
            bucket_fill: vec![0; hash_w * hash_h],
            agent_ids: vec![0; n],
            agent_bucket: vec![NONE; n],
            hx: vec![0.0; n],
            hy: vec![0.0; n],
            hs: vec![0; n],
            chase: vec![INF; cells],
            threat: vec![INF; cells],
            flee: vec![INF; cells],
            swim: Vec::new(),
            chase_next: vec![INF; cells],
            swim_next: Vec::new(),
            threat_next: vec![INF; cells],
            flee_next: vec![INF; cells],
            chase_job: false,
            threat_job: ThreatJob::Idle,
            chase_src: JobGrid::Live,
            threat_src: JobGrid::Live,
            chase_version: 0,
            threat_version: 0,
            frozen: Default::default(),
            chase_breaks: Vec::new(),
            threat_breaks: Vec::new(),
            test_budget: None,
            job_pauses: [0; 4],
            field_cells: cells,
            chase_work: cells,
            threat_work: 2 * cells,
            chase_dial: Dial::new(cfg.fence_path_cost + slow),
            swim_dial: Dial::new(cfg.fence_path_cost + cfg.swim_water_cost() + slow),
            threat_dial: Dial::new(cfg.fence_path_cost + slow),
            flee_dial: Dial::new(slow),
            flee_base: Vec::new(),
            flee_base_version: None,
            flee_counts: Vec::new(),
            flee_zone: Vec::new(),
            flee_scan: 0,
            eager_fields: false,
            field_recomputes: 0,
            fence_damage: vec![0.0; cells],
            fence_touched: Vec::with_capacity(cells),
            towers: Vec::new(),
            shelter: Vec::new(),
            shelter_for: None,
            corridors: Vec::new(),
            corridor: Vec::new(),
            alerted: vec![false; n],
            safe_area: Vec::new(),
            safe_area_for: None,
            effects: Vec::new(),
            spikes: Vec::new(),
            mines: Vec::new(),
            gas: Vec::new(),
            ditches: Vec::new(),
            lures: Vec::new(),
            placements: Vec::new(),
            fence_used_m: 0.0,
            spawn_counts: Vec::new(),
            spawn_weights: Vec::new(),
            tick: 0,
            phase: GamePhase::Setup,
            stats: Stats::default(),
            phase_ms: [0.0; 9],
            fatigue: 1.0,
            runner_chance: 0.0,
            heavy_chance: 0.0,
            swimmer_chance: 0.0,
            loss_below: 1,
            timeout: true,
            tower_budget: cfg.tower_budget,
            fence_budget_m: cfg.fence_budget_m,
            grid,
            cfg,
        }
    }

    // ------------------------------------------------------------------ setup

    /// Walkable cells within `r` meters of each building's polygon.
    fn spawn_candidates(&self, b: usize, r: f32) -> Vec<u32> {
        let g = &self.grid;
        let poly = &g.buildings[b].polygon;
        let (mut x0, mut y0, mut x1, mut y1) = (f32::MAX, f32::MAX, f32::MIN, f32::MIN);
        for &[x, y] in poly {
            x0 = x0.min(x);
            y0 = y0.min(y);
            x1 = x1.max(x);
            y1 = y1.max(y);
        }
        let cx0 = (((x0 - r) / g.cell).floor().max(0.0)) as usize;
        let cy0 = (((y0 - r) / g.cell).floor().max(0.0)) as usize;
        let cx1 = (((x1 + r) / g.cell).ceil() as usize).min(g.w - 1);
        let cy1 = (((y1 + r) / g.cell).ceil() as usize).min(g.h - 1);
        let mut out = Vec::new();
        for cy in cy0..=cy1 {
            for cx in cx0..=cx1 {
                let i = cy * g.w + cx;
                if g.kind[i] != WALK {
                    continue;
                }
                let [px, py] = g.cell_center(i);
                if level::point_in_polygon(px, py, poly) || level::dist2_to_polygon_edge(px, py, poly) <= r * r {
                    out.push(i as u32);
                }
            }
        }
        out
    }

    /// Spawn cells of building `b` (the radius grows in steps if it has none)
    /// and its raw population weight (0 without cells).
    pub(crate) fn building_spawn(&self, b: usize) -> (Vec<u32>, f64) {
        let mut r = self.cfg.spawn_radius_m;
        let mut c = self.spawn_candidates(b, r);
        while c.is_empty() && r < self.cfg.spawn_radius_m * 5.0 {
            r += self.cfg.spawn_radius_m;
            c = self.spawn_candidates(b, r);
        }
        let info = &self.grid.buildings[b];
        let w = if c.is_empty() { 0.0 } else { info.area_m2 as f64 * info.floors.max(1.0) as f64 * density(info.kind) };
        (c, w)
    }

    /// Put civilian slot `a` on a random cell of `list`, jittered inside it.
    fn place_civilian(&mut self, list: &[u32], a: usize, rng: &mut Pcg32) {
        let cell = self.grid.cell;
        let c = list[rng.below(list.len() as u32) as usize] as usize;
        let jx = 0.1 + 0.8 * rng.f32();
        let jy = 0.1 + 0.8 * rng.f32();
        self.x[a] = ((c % self.grid.w) as f32 + jx) * cell;
        self.y[a] = ((c / self.grid.w) as f32 + jy) * cell;
    }

    fn spawn_population(&mut self, population: u32) {
        let nb = self.grid.buildings.len();
        let mut candidates: Vec<Vec<u32>> = Vec::with_capacity(nb);
        let mut raw: Vec<f64> = Vec::with_capacity(nb);
        for b in 0..nb {
            let (c, w) = self.building_spawn(b);
            raw.push(w);
            candidates.push(c);
        }
        let total: f64 = raw.iter().sum();
        let counts = if total > 0.0 { largest_remainder(&raw, population) } else { vec![0u32; nb] };
        // Levels with no buildings (open_field): scatter over all walkable cells.
        let all_walk: Vec<u32> = if total > 0.0 {
            Vec::new()
        } else {
            (0..self.grid.kind.len()).filter(|&i| self.grid.kind[i] == WALK).map(|i| i as u32).collect()
        };
        let mut rng = self.rng.clone();
        let mut a = 0usize;
        for b in 0..nb {
            for _ in 0..counts[b] {
                self.place_civilian(&candidates[b], a, &mut rng);
                a += 1;
            }
        }
        if !all_walk.is_empty() {
            while a < self.n {
                self.place_civilian(&all_walk, a, &mut rng);
                a += 1;
            }
        }
        self.rng = rng;
        debug_assert_eq!(a, self.n);
        for i in 0..self.n {
            self.state[i] = CIVILIAN;
        }
        self.spawn_counts = counts;
        self.spawn_weights = raw;
    }

    /// Add the civilians of `buildings` (a match ring): `round(sum of raw
    /// weights × multiplier)`, capped by the free slots, split by largest
    /// remainder and placed in building order from `rng`. Returns how many.
    pub(crate) fn spawn_newcomers(&mut self, buildings: &[usize], multiplier: f64, rng: &mut Pcg32) -> u32 {
        let nb = self.grid.buildings.len();
        self.spawn_counts.resize(nb, 0);
        self.spawn_weights.resize(nb, 0.0);
        let mut candidates = Vec::with_capacity(buildings.len());
        let mut raw = Vec::with_capacity(buildings.len());
        for &b in buildings {
            let (c, w) = self.building_spawn(b);
            self.spawn_weights[b] = w;
            raw.push(w);
            candidates.push(c);
        }
        let total: f64 = raw.iter().sum();
        if total <= 0.0 {
            return 0;
        }
        let free = (self.x.len() - self.n) as f64;
        let want = (total * multiplier).round().clamp(0.0, free) as u32;
        let counts = largest_remainder(&raw, want);
        for (k, &b) in buildings.iter().enumerate() {
            for _ in 0..counts[k] {
                let a = self.n;
                self.place_civilian(&candidates[k], a, rng);
                self.state[a] = CIVILIAN;
                self.n += 1;
            }
            self.spawn_counts[b] += counts[k];
        }
        self.stats.civilians += want;
        want
    }

    /// Building index under a sim-space point (cell lookup, then polygons).
    pub fn building_at(&self, x: f32, y: f32) -> Option<u32> {
        if x < 0.0 || y < 0.0 {
            return None;
        }
        let c = self.grid.cell_of(x, y);
        if self.grid.building[c] != NO_BUILDING {
            return Some(self.grid.building[c]);
        }
        self.grid.buildings.iter().position(|b| level::point_in_polygon(x, y, &b.polygon)).map(|b| b as u32)
    }

    /// Cells next to building `b` (8-neighbours of its cells) that are not
    /// its own, in index order, whatever their kind now: `Tower::doors`.
    pub fn building_doors(&self, b: u32) -> Vec<u32> {
        let g = &self.grid;
        let (mut x0, mut y0, mut x1, mut y1) = (f32::MAX, f32::MAX, f32::MIN, f32::MIN);
        for &[x, y] in &g.buildings[b as usize].polygon {
            x0 = x0.min(x);
            y0 = y0.min(y);
            x1 = x1.max(x);
            y1 = y1.max(y);
        }
        // Two cells of slack: the polygon's cells and their neighbours.
        let cx0 = ((x0 / g.cell).floor() - 2.0).max(1.0) as usize;
        let cy0 = ((y0 / g.cell).floor() - 2.0).max(1.0) as usize;
        let cx1 = (((x1 / g.cell).ceil() + 2.0).max(1.0) as usize).min(g.w - 2);
        let cy1 = (((y1 / g.cell).ceil() + 2.0).max(1.0) as usize).min(g.h - 2);
        let off = field::offsets(g.w);
        let mut out = Vec::new();
        for cy in cy0..=cy1 {
            for cx in cx0..=cx1 {
                let c = cy * g.w + cx;
                if g.building[c] != b && off.iter().any(|&o| g.building[(c as isize + o) as usize] == b) {
                    out.push(c as u32);
                }
            }
        }
        out
    }

    pub fn towers_left(&self) -> u32 {
        self.tower_budget.saturating_sub(self.towers.len() as u32)
    }
    pub fn fence_left_m(&self) -> f32 {
        (self.fence_budget_m - self.fence_used_m).max(0.0)
    }

    pub fn place_tower(&mut self, building: u32) -> Result<(), String> {
        if self.phase != GamePhase::Setup {
            return Err("towers can only be placed during setup".into());
        }
        if building as usize >= self.grid.buildings.len() {
            return Err("no such building".into());
        }
        if self.towers.iter().any(|t| t.building == building) {
            return Err("this building already has a garrison".into());
        }
        if self.towers_left() == 0 {
            return Err("tower budget exhausted".into());
        }
        let [x, y] = self.grid.buildings[building as usize].centroid;
        self.towers.push(Tower::garrison(building, x, y, self.cfg.tower_weapon()));
        self.placements.push(Placement::Tower(building));
        Ok(())
    }

    /// The placed length (meters) and open cells of a fence polyline (sim
    /// coordinates, every point on the map, at most `MAX_FENCE_DRAWN_M` as
    /// drawn), without placing it. A line crossing water is refused. Cells
    /// on buildings or the map edge are clipped away: a fence drawn from wall to wall seals the street,
    /// and only the share of the line actually placed counts.
    pub fn fence_preview(&self, pts: &[[f32; 2]]) -> Result<(f32, Vec<usize>), String> {
        if pts.len() < 2 {
            return Err("a fence needs at least two points".into());
        }
        if pts.iter().any(|p| !p[0].is_finite() || !p[1].is_finite()) {
            return Err("fence points must be finite".into());
        }
        // Bounds first, so rasterizing costs at most the drawn length in
        // cells (no walk through off-map cells, no i64 overflow).
        let (gw, gh) = (self.grid.w as f32 * self.grid.cell, self.grid.h as f32 * self.grid.cell);
        if pts.iter().any(|p| p[0] < 0.0 || p[1] < 0.0 || p[0] > gw || p[1] > gh) {
            return Err("fence points must be on the map".into());
        }
        let length: f32 = pts
            .windows(2)
            .map(|s| {
                let (dx, dy) = (s[1][0] - s[0][0], s[1][1] - s[0][1]);
                (dx * dx + dy * dy).sqrt()
            })
            .sum();
        if length > MAX_FENCE_DRAWN_M {
            return Err(format!("a fence line can be at most {MAX_FENCE_DRAWN_M:.0} m long as drawn"));
        }
        let cells = self.grid.rasterize_polyline(pts);
        if cells.iter().any(|&c| self.grid.kind[c] == WATER) {
            return Err("fences cannot cross water".into());
        }
        let open: Vec<usize> = cells.iter().copied().filter(|&c| self.grid.kind[c] == WALK || self.grid.kind[c] == FENCE).collect();
        if open.is_empty() {
            return Err("fences cannot be placed on buildings or the map edge".into());
        }
        let length = (length * open.len() as f32 / cells.len() as f32).max(self.grid.cell);
        Ok((length, open))
    }

    /// Turn the walkable cells among `cells` into fence cells with `hp` each
    /// (cells that already are fences are left alone). Returns the new cells.
    pub(crate) fn build_fence_cells(&mut self, cells: &[usize], hp: f32) -> Vec<u32> {
        let mut new_cells = Vec::new();
        for &c in cells {
            if self.grid.kind[c] == WALK {
                self.grid.set_kind(c, FENCE);
                self.grid.fence_hp[c] = hp;
                new_cells.push(c as u32);
            }
        }
        self.push_agents_off_blocked_cells();
        new_cells
    }

    /// Place a fence polyline (sim coordinates). Returns its length in meters.
    pub fn place_fence(&mut self, pts: &[[f32; 2]]) -> Result<f32, String> {
        if self.phase != GamePhase::Setup {
            return Err("fences can only be placed during setup".into());
        }
        let (length, open) = self.fence_preview(pts)?;
        if length > self.fence_left_m() + 1e-3 {
            return Err(format!("fence is {:.0} m, only {:.0} m left", length, self.fence_left_m()));
        }
        let new_cells = self.build_fence_cells(&open, self.cfg.fence_cell_hp);
        self.fence_used_m += length;
        self.placements.push(Placement::Fence { cells: new_cells, length_m: length });
        Ok(length)
    }

    pub fn undo(&mut self) -> bool {
        if self.phase != GamePhase::Setup {
            return false;
        }
        match self.placements.pop() {
            Some(Placement::Tower(b)) => {
                self.towers.retain(|t| t.building != b);
                true
            }
            Some(Placement::Fence { cells, length_m }) => {
                for c in cells {
                    self.grid.set_kind(c as usize, WALK);
                    self.grid.fence_hp[c as usize] = 0.0;
                }
                self.fence_used_m = (self.fence_used_m - length_m).max(0.0);
                true
            }
            None => false,
        }
    }

    pub fn clear_placements(&mut self) {
        while self.undo() {}
    }

    /// The nearest `WALK` cell within 31 cells of `c` (squared distance,
    /// then lowest index).
    pub(crate) fn nearest_walkable(&self, c: usize) -> Option<usize> {
        self.nearest_walkable_within(c, 32)
    }

    /// `nearest_walkable` searching rings `1..max_r` (`Grid::nearest_walk_within`).
    fn nearest_walkable_within(&self, c: usize, max_r: i64) -> Option<usize> {
        self.grid.nearest_walk_within(c, max_r)
    }

    /// Move every live agent standing on a cell that is not `WALK` to the
    /// centre of the nearest `WALK` cell, searching the whole grid if needed
    /// (only a grid with no walkable cell at all leaves an agent in place).
    pub(crate) fn push_agents_off_blocked_cells(&mut self) {
        for i in 0..self.n {
            if self.state[i] == DEAD || self.state[i] == ABSENT {
                continue;
            }
            let c = self.grid.cell_of(self.x[i], self.y[i]);
            if self.grid.kind[c] != WALK {
                // Usually a few cells away; a whole area walled by a reveal
                // can put it farther (T2 review: 32 cells left agents in
                // walls), so fall back to searching the whole grid.
                let t = self.nearest_walkable(c).or_else(|| self.nearest_walkable_within(c, self.grid.w.max(self.grid.h) as i64 + 1));
                if let Some(t) = t {
                    let [px, py] = self.grid.cell_center(t);
                    self.x[i] = px;
                    self.y[i] = py;
                }
            }
        }
    }

    /// Start the game: reset agents to their spawn, seed the outbreak, compute fields.
    pub fn start(&mut self) {
        if self.phase != GamePhase::Setup {
            return;
        }
        self.x.copy_from_slice(&self.spawn_x);
        self.y.copy_from_slice(&self.spawn_y);
        self.vx.fill(0.0);
        self.vy.fill(0.0);
        self.rng = Pcg32::new(self.seed, 0x6f75_7462);
        self.push_agents_off_blocked_cells();
        self.grid.rebuild_step_masks();
        self.field_cells = self.grid.kind.iter().filter(|&&k| field::passable(k, Mode::Chase)).count();
        self.tick = 0;
        self.seed_outbreak();
        self.phase = GamePhase::Running;
        self.recompute_chase();
        self.recompute_threat_and_flee();
    }

    fn seed_outbreak(&mut self) {
        let n = self.n;
        if n == 0 {
            return;
        }
        let all: Vec<u32> = (0..n as u32).collect();
        let mut rng = self.rng.clone();
        let mut seeds = Vec::new();
        self.pick_outbreak_seeds(&all, self.cfg.outbreak_clusters as usize, &mut rng, &mut seeds);
        self.rng = rng;
        self.infect_clusters(&seeds, self.cfg.outbreak_radius_m, self.cfg.outbreak_min_per_cluster as usize);
    }

    /// Add up to `count` cluster seeds drawn uniformly from `candidates`
    /// (agent indices), each at least `outbreak_min_separation_m` from every
    /// seed already in `seeds`. After 5,000 failed tries any distinct
    /// candidate is accepted, so small maps still start.
    pub(crate) fn pick_outbreak_seeds(&self, candidates: &[u32], count: usize, rng: &mut Pcg32, seeds: &mut Vec<usize>) {
        if candidates.is_empty() {
            return;
        }
        let min_sep2 = self.cfg.outbreak_min_separation_m * self.cfg.outbreak_min_separation_m;
        let target = seeds.len() + count;
        let mut tries = 0;
        while seeds.len() < target && tries < 10_000 {
            tries += 1;
            let c = candidates[rng.below(candidates.len() as u32) as usize] as usize;
            let ok = seeds.iter().all(|&s| {
                let (dx, dy) = (self.x[s] - self.x[c], self.y[s] - self.y[c]);
                dx * dx + dy * dy >= min_sep2
            });
            if ok || (tries > 5_000 && !seeds.contains(&c)) {
                seeds.push(c);
            }
        }
    }

    /// Around each seed, every civilian within `radius` becomes a zombie (the
    /// `min_per` nearest if fewer).
    pub(crate) fn infect_clusters(&mut self, seeds: &[usize], radius: f32, min_per: usize) {
        let n = self.n;
        let r2 = radius * radius;
        for &s in seeds {
            let (sx, sy) = (self.x[s], self.y[s]);
            let mut near: Vec<(f32, usize)> = (0..n)
                .filter(|&i| self.state[i] == CIVILIAN)
                .map(|i| {
                    let (dx, dy) = (self.x[i] - sx, self.y[i] - sy);
                    (dx * dx + dy * dy, i)
                })
                .collect();
            near.sort_by(|a, b| a.0.partial_cmp(&b.0).unwrap().then(a.1.cmp(&b.1)));
            for (k, &(d2, i)) in near.iter().enumerate() {
                if d2 <= r2 || k < min_per {
                    self.make_zombie(i);
                } else {
                    break;
                }
            }
        }
    }

    fn make_zombie(&mut self, i: usize) {
        match self.state[i] {
            CIVILIAN => self.stats.civilians -= 1,
            INFECTED => self.stats.infected -= 1,
            _ => {}
        }
        self.state[i] = ZOMBIE;
        // One draw: runner below `runner_chance`, heavy in the next
        // `heavy_chance`, swimmer in the next `swimmer_chance`. No draw at
        // chance 0, so walker-only waves keep their old streams (and waves
        // without heavies or swimmers their old types).
        let (pr, ph, ps) = (self.runner_chance, self.heavy_chance, self.swimmer_chance);
        let u = if pr + ph + ps > 0.0 { self.type_rng.f32() } else { 1.0 };
        let (t, hp) = if u < pr {
            (RUNNER, self.cfg.runner_hp)
        } else if u < pr + ph {
            (HEAVY, self.cfg.heavy_hp)
        } else if u < pr + ph + ps {
            (SWIMMER, self.cfg.zombie_hp)
        } else {
            (WALKER, self.cfg.zombie_hp)
        };
        self.zombie_type[i] = t;
        self.hp[i] = hp;
        self.bite_cd[i] = 0;
        self.timer[i] = 0;
        self.stats.zombies += 1;
    }

    /// Spawn a zombie at a position (tests and scripted scenarios).
    pub fn force_zombie(&mut self, i: usize, x: f32, y: f32) {
        self.x[i] = x;
        self.y[i] = y;
        if self.state[i] != ZOMBIE {
            self.make_zombie(i);
        }
    }

    /// Turn a civilian into an Infected agent (tests).
    pub fn force_infected(&mut self, i: usize) {
        if self.state[i] == CIVILIAN {
            self.stats.civilians -= 1;
            self.stats.infected += 1;
            self.state[i] = INFECTED;
            self.timer[i] = self.cfg.infection_delay_ticks;
        }
    }

    /// Kill a zombie or infected agent outright (tests and tools).
    pub fn force_kill(&mut self, i: usize) {
        match self.state[i] {
            ZOMBIE => self.stats.zombies -= 1,
            INFECTED => self.stats.infected -= 1,
            _ => return,
        }
        self.state[i] = DEAD;
        self.timer[i] = 0;
        self.vx[i] = 0.0;
        self.vy[i] = 0.0;
        self.stats.dead += 1;
    }

    /// A new agent slot for a soldier at (x, y), `ABSENT` until its unit
    /// lands (`update_soldiers`). None when every slot is taken.
    pub(crate) fn add_soldier(&mut self, x: f32, y: f32) -> Option<u32> {
        let a = self.n;
        if a >= self.x.len() {
            return None;
        }
        self.n += 1;
        (self.x[a], self.y[a]) = (x, y);
        self.state[a] = ABSENT;
        Some(a as u32)
    }

    /// Convert local level coordinates (meters from the level centre) to sim coordinates.
    pub fn to_sim(&self, x: f32, y: f32) -> [f32; 2] {
        [x - self.grid.origin[0], y - self.grid.origin[1]]
    }

    /// Start without an outbreak (tests place zombies themselves).
    pub fn start_without_outbreak(&mut self) {
        self.grid.rebuild_step_masks();
        self.field_cells = self.grid.kind.iter().filter(|&&k| field::passable(k, Mode::Chase)).count();
        self.phase = GamePhase::Running;
        self.tick = 0;
        self.recompute_chase();
        self.recompute_threat_and_flee();
    }

    // ------------------------------------------------------------- the tick

    pub fn step(&mut self) {
        self.step_timed(&mut NoClock);
    }

    pub fn step_timed<C: Clock>(&mut self, clock: &mut C) {
        if let GamePhase::Ended(_) = self.phase {
            return;
        }
        let running = self.phase == GamePhase::Running;
        let mut t = clock.now_ms();
        let mut mark = |k: usize, clock: &mut C, ms: &mut [f64; 9]| {
            let now = clock.now_ms();
            ms[k] = now - t;
            t = now;
        };
        let mut ms = [0.0f64; 9];

        self.rebuild_hash();
        mark(0, clock, &mut ms);
        if running {
            self.update_fields();
        }
        mark(1, clock, &mut ms);
        self.update_civilians(running);
        if running {
            self.train_militia();
            self.update_soldiers();
            self.update_vehicles();
        }
        mark(2, clock, &mut ms);
        if running {
            self.update_zombies();
        }
        mark(3, clock, &mut ms);
        self.update_infected_and_dead();
        mark(4, clock, &mut ms);
        self.compute_separation();
        mark(5, clock, &mut ms);
        self.integrate();
        mark(6, clock, &mut ms);
        if running {
            self.fire_towers();
            self.trigger_traps();
        }
        mark(7, clock, &mut ms);
        if running {
            self.apply_fence_damage();
        }
        mark(8, clock, &mut ms);
        self.phase_ms = ms;

        if running {
            let s = &self.stats;
            if s.zombies == 0 && s.infected == 0 {
                self.phase = GamePhase::Ended(Outcome::Win);
            } else if s.civilians < self.loss_below {
                self.phase = GamePhase::Ended(Outcome::Loss);
            } else if self.timeout && self.tick + 1 >= self.cfg.max_ticks() {
                self.phase = GamePhase::Ended(Outcome::Timeout);
            }
        }
        self.tick += 1;
    }

    #[inline]
    fn bucket_of(&self, x: f32, y: f32) -> usize {
        let bx = ((x / self.bucket_m) as usize).min(self.hash_w - 1);
        let by = ((y / self.bucket_m) as usize).min(self.hash_h - 1);
        by * self.hash_w + bx
    }

    /// Counting sort of agents into buckets. Inside a bucket, the prey
    /// (civilians and soldiers) come first, so queries for prey (bites) or
    /// for zombies (towers) only scan their own run.
    fn rebuild_hash(&mut self) {
        let nb = self.hash_w * self.hash_h;
        self.bucket_start.fill(0);
        self.bucket_civ_end[..nb].fill(0);
        for i in 0..self.n {
            if self.state[i] == DEAD || self.state[i] == ABSENT || self.state[i] == SHELTERED {
                self.agent_bucket[i] = NONE;
                continue;
            }
            let b = self.bucket_of(self.x[i], self.y[i]);
            self.agent_bucket[i] = b as u32;
            self.bucket_start[b + 1] += 1;
            if is_prey(self.state[i]) {
                self.bucket_civ_end[b] += 1; // prey count for now
            }
        }
        for b in 0..nb {
            self.bucket_start[b + 1] += self.bucket_start[b];
        }
        for b in 0..nb {
            let civ = self.bucket_civ_end[b];
            self.bucket_civ_end[b] = self.bucket_start[b] + civ;
            self.bucket_fill[b] = self.bucket_start[b];
        }
        // Prey first...
        for i in 0..self.n {
            let b = self.agent_bucket[i];
            if b != NONE && is_prey(self.state[i]) {
                let slot = self.bucket_fill[b as usize] as usize;
                self.bucket_fill[b as usize] += 1;
                self.agent_ids[slot] = i as u32;
                self.hx[slot] = self.x[i];
                self.hy[slot] = self.y[i];
                self.hs[slot] = self.state[i];
            }
        }
        // ...then everyone else, after the prey run.
        for b in 0..nb {
            self.bucket_fill[b] = self.bucket_civ_end[b];
        }
        for i in 0..self.n {
            let b = self.agent_bucket[i];
            if b != NONE && !is_prey(self.state[i]) {
                let slot = self.bucket_fill[b as usize] as usize;
                self.bucket_fill[b as usize] += 1;
                self.agent_ids[slot] = i as u32;
                self.hx[slot] = self.x[i];
                self.hy[slot] = self.y[i];
                self.hs[slot] = self.state[i];
            }
        }
    }

    /// Nearest agent in `state` (or any prey for `PREY`) within `r` of
    /// (x, y), excluding `skip`.
    fn nearest_of_state(&self, x: f32, y: f32, r: f32, state: u8, skip: usize) -> Option<(usize, f32)> {
        self.nearest_of_state_beyond(x, y, r, 0.0, state, skip)
    }

    /// Like `nearest_of_state`, ignoring agents closer than `min_r`. With
    /// `min_r == 0` the result is the same (`d2 >= 0` always holds).
    fn nearest_of_state_beyond(&self, x: f32, y: f32, r: f32, min_r: f32, state: u8, skip: usize) -> Option<(usize, f32)> {
        self.nearest_slot_beyond(x, y, r, min_r, state, skip).map(|(j, d2, _)| (j, d2))
    }

    /// `nearest_of_state_beyond` plus the agent's spatial-hash slot (its
    /// hash-time position is `hx[slot]`, `hy[slot]`).
    fn nearest_slot_beyond(&self, x: f32, y: f32, r: f32, min_r: f32, state: u8, skip: usize) -> Option<(usize, f32, usize)> {
        self.aimed_slot_beyond(x, y, r, min_r, state, skip, Aim::Nearest)
    }

    /// `nearest_slot_beyond`, picking the agent `aim` says instead of the
    /// nearest.
    fn aimed_slot_beyond(&self, x: f32, y: f32, r: f32, min_r: f32, state: u8, skip: usize, aim: Aim) -> Option<(usize, f32, usize)> {
        let (min2, r2) = (min_r * min_r, r * r);
        self.aimed_slot_in([x - r, y - r, x + r, y + r], state, skip, aim, |k| {
            let (dx, dy) = (self.hx[k] - x, self.hy[k] - y);
            let d2 = dx * dx + dy * dy;
            (d2 <= r2 && d2 >= min2).then_some((d2, d2))
        })
        .map(|(j, (d2, _), k)| (j, d2, k))
    }

    /// The zombie a garrison with a reach mask shoots (DECISIONS.md,
    /// "Garrison reach"): its mask at the zombie's hash-time cell within
    /// [min range, range], ranked by the mask distance, then the distance to
    /// the tower's centroid, then the agent id. Its slot, as the hash holds it.
    fn reach_slot(&self, t: &Tower) -> Option<(usize, usize)> {
        let (re, w, cell) = (&t.reach, t.weapon, self.grid.cell);
        let bounds = [re.cx as f32 * cell, re.cy as f32 * cell, (re.cx + re.w) as f32 * cell, (re.cy + re.h) as f32 * cell];
        self.aimed_slot_in(bounds, ZOMBIE, usize::MAX, w.aim, |k| {
            let (cx, cy) = ((self.hx[k] / cell) as usize, (self.hy[k] / cell) as usize);
            if cx < re.cx || cy < re.cy || cx >= re.cx + re.w || cy >= re.cy + re.h {
                return None;
            }
            let d = re.dist[(cy - re.cy) * re.w + cx - re.cx];
            let (dx, dy) = (self.hx[k] - t.x, self.hy[k] - t.y);
            (d <= w.range_m && d >= w.min_range_m).then_some((d, dx * dx + dy * dy))
        })
        .map(|(j, _, k)| (j, k))
    }

    /// The agent in `state` (or any prey for `PREY`) in the hash buckets
    /// over `[x0, y0, x1, y1]`, excluding `skip`, that `aim` picks by the
    /// distance `key` gives its slot (None: out of reach) and its tie-break,
    /// then the lowest agent index.
    fn aimed_slot_in(&self, [x0, y0, x1, y1]: [f32; 4], state: u8, skip: usize, aim: Aim, key: impl Fn(usize) -> Option<(f32, f32)>) -> Option<(usize, (f32, f32), usize)> {
        let bm = self.bucket_m;
        let bx0 = ((x0 / bm).max(0.0)) as usize;
        let by0 = ((y0 / bm).max(0.0)) as usize;
        let bx1 = ((x1 / bm) as usize).min(self.hash_w - 1);
        let by1 = ((y1 / bm) as usize).min(self.hash_h - 1);
        let mut best: Option<(usize, (f32, f32), usize)> = None;
        for by in by0..=by1 {
            for bx in bx0..=bx1 {
                let b = by * self.hash_w + bx;
                let range = if state == CIVILIAN || state == PREY {
                    self.bucket_start[b]..self.bucket_civ_end[b]
                } else {
                    self.bucket_civ_end[b]..self.bucket_start[b + 1]
                };
                for k in range {
                    let k = k as usize;
                    let j = self.agent_ids[k] as usize;
                    let want = if state == PREY { is_prey(self.state[j]) } else { self.state[j] == state };
                    if j == skip || !want {
                        continue;
                    }
                    let Some(d) = key(k) else { continue };
                    let better = best.map_or(true, |(bj, bd, _)| {
                        let nearer = d < bd || (d == bd && j < bj);
                        match aim {
                            Aim::Nearest => nearer,
                            Aim::Farthest => d > bd || (d == bd && j < bj),
                            Aim::Toughest => self.hp[j] > self.hp[bj] || (self.hp[j] == self.hp[bj] && nearer),
                        }
                    });
                    if better {
                        best = Some((j, d, k));
                    }
                }
            }
        }
        best
    }

    // ------------------------------------------------------------- fields
    //
    // Each field is a job: its seeds are a snapshot of the agents at the
    // job's start tick, the Dijkstra runs a budget of cells per tick, and the
    // result is published (swapped into the front buffer the agents read)
    // one interval later. Chase starts on tick % interval == 0, threat + flee
    // on tick % interval == interval / 2. A job reads the grid as it was at
    // its start tick: a fence break during a job is picked up by the next
    // job of that kind (the grid is copied just before the break, see
    // `freeze_job_grids`). So a job's result depends only on its start tick's
    // agents and grid, never on the budget, which is free to adapt. Steering
    // always uses the live grid. See DECISIONS.md, "Scale".

    fn update_fields(&mut self) {
        let iv = self.cfg.field_interval_ticks.max(1);
        let phase = self.tick % iv;
        if phase == 0 {
            self.publish_chase();
            self.start_chase_job();
        }
        if phase == iv / 2 {
            self.publish_threat();
            self.start_threat_job();
        }
        // Budgets: the last job's work + 50%, never more than an upper bound
        // (a chase job finalizes each passable cell at most once, twice
        // with the swim field, threat + flee at most twice, plus the flee
        // seed scan), spread over the
        // interval. Whatever is left at
        // the publish tick is finished there. Budgets never change results.
        let slots = iv as usize;
        let est = |last: usize, bound: usize| (last + last / 2).min(bound).div_ceil(slots).max(1024);
        let mut chase_budget = est(self.chase_work, 2 * self.field_cells);
        let mut threat_budget = est(self.threat_work, 2 * self.field_cells + self.grid.kind.len() / 2);
        if let Some(f) = self.test_budget {
            chase_budget = f(self.tick, 0, chase_budget);
            threat_budget = f(self.tick, 1, threat_budget);
        }
        self.advance_chase_job(chase_budget);
        self.advance_threat_job(threat_budget);
        if self.chase_job && !(self.chase_dial.finished() && self.swim_dial.finished()) {
            self.job_pauses[0] += 1;
        }
        match self.threat_job {
            ThreatJob::Threat => self.job_pauses[1] += 1,
            ThreatJob::FleeScan => self.job_pauses[2] += 1,
            ThreatJob::Flee => self.job_pauses[3] += 1,
            _ => {}
        }
    }

    fn threat_cap(&self) -> i32 {
        (self.cfg.flee_threat_cap_m * self.cfg.cost_per_m()) as i32
    }

    /// The wake radius in field units: civilians on cells with threat above
    /// it are dormant.
    fn wake_threshold(&self) -> i32 {
        (self.cfg.wake_radius_m * self.cfg.cost_per_m()) as i32
    }

    /// The lazy threat job stops once every cell up to this value is final.
    /// Values are read exactly up to `cap - 1` (flee caps the threat) and up
    /// to the wake threshold (dormancy is `threat > wake`), so it must cover
    /// both, also when the wake radius is beyond the flee cap.
    pub(crate) fn threat_limit(&self) -> i32 {
        (self.threat_cap() - 1).max(self.wake_threshold())
    }

    /// Recompute the chase field from the current state and publish it now.
    pub fn recompute_chase(&mut self) {
        self.start_chase_job();
        self.publish_chase();
        self.field_recomputes += 1;
    }

    /// Recompute threat and flee from the current state and publish them now.
    pub fn recompute_threat_and_flee(&mut self) {
        self.start_threat_job();
        self.publish_threat();
        self.field_recomputes += 1;
    }

    fn start_chase_job(&mut self) {
        let (grid, x, y, state) = (&self.grid, &self.x, &self.y, &self.state);
        let d = &mut self.chase_dial;
        d.seeds.clear();
        d.seeds.extend((0..self.n).filter(|&i| state[i] == CIVILIAN).map(|i| (grid.cell_of(x[i], y[i]) as u32, 0)));
        // People inside a building draw zombies to its open doors too.
        for t in self.towers.iter().filter(|t| t.attackable()) {
            d.seeds.extend(t.doors.iter().filter(|&&c| grid.kind[c as usize] == WALK).map(|&c| (c, 0)));
        }
        self.chase_src = JobGrid::Live;
        self.chase_version = self.grid.version;
        self.chase_breaks.clear();
        self.chase_next.fill(INF);
        self.chase_dial.begin(Mode::Chase, self.cfg.fence_path_cost, false);
        // The swim field: same seeds, water passable.
        self.swim_dial.seeds.clear();
        if self.swimmer_chance > 0.0 {
            self.swim_dial.seeds.extend_from_slice(&self.chase_dial.seeds);
            self.swim_next.clear();
            self.swim_next.resize(self.grid.kind.len(), INF);
        }
        self.swim_dial.begin(Mode::Swim(self.cfg.swim_water_cost()), self.cfg.fence_path_cost, false);
        self.chase_job = true;
        if self.eager_fields {
            self.advance_chase_job(usize::MAX);
        }
    }

    /// Chase, then swim (each `budget` cells a tick).
    fn advance_chase_job(&mut self, budget: usize) {
        if !self.chase_job || (self.chase_dial.finished() && self.swim_dial.finished()) {
            return;
        }
        let g = job_grid(&self.grid, &self.frozen, self.chase_src, self.chase_version);
        if !self.chase_dial.finished() {
            self.chase_dial.advance_budget(g, &mut self.chase_next, i32::MAX, budget);
        } else if !self.swim_dial.finished() {
            self.swim_dial.advance_budget(g, &mut self.swim_next, i32::MAX, budget);
        }
    }

    fn publish_chase(&mut self) {
        if !self.chase_job {
            return;
        }
        while !self.chase_dial.finished() || !self.swim_dial.finished() {
            self.advance_chase_job(usize::MAX);
        }
        std::mem::swap(&mut self.chase, &mut self.chase_next);
        if self.swimmer_chance > 0.0 {
            std::mem::swap(&mut self.swim, &mut self.swim_next);
        }
        self.chase_work = self.chase_dial.pops + self.swim_dial.pops;
        self.chase_job = false;
    }

    fn start_threat_job(&mut self) {
        let (grid, x, y, state) = (&self.grid, &self.x, &self.y, &self.state);
        let d = &mut self.threat_dial;
        d.seeds.clear();
        d.seeds.extend((0..self.n).filter(|&i| state[i] == ZOMBIE).map(|i| (grid.cell_of(x[i], y[i]) as u32, 0)));
        self.threat_src = JobGrid::Live;
        self.threat_version = self.grid.version;
        self.threat_breaks.clear();
        self.threat_next.fill(INF);
        // The reference flee seeding reads the finalization order.
        let order = self.eager_fields || self.cfg.flee_multiplier < 0.0;
        self.threat_dial.begin(Mode::Chase, self.cfg.fence_path_cost, order);
        self.threat_job = ThreatJob::Threat;
        if self.eager_fields {
            self.advance_threat_job(usize::MAX);
        }
    }

    fn advance_threat_job(&mut self, budget: usize) {
        let before = self.threat_dial.pops;
        if self.threat_job == ThreatJob::Threat {
            // Only values up to `threat_limit` are ever read exactly: stop there.
            let limit = if self.eager_fields { i32::MAX } else { self.threat_limit() };
            let g = job_grid(&self.grid, &self.frozen, self.threat_src, self.threat_version);
            self.threat_dial.advance_budget(g, &mut self.threat_next, limit, budget);
            if self.threat_dial.settled < limit {
                return;
            }
            self.setup_flee();
        }
        // Work spent in this call, in finalized-cell units; a scanned (or
        // placed) flee seed cell costs about a quarter of one.
        let mut spent = self.threat_dial.pops - before;
        if self.threat_job == ThreatJob::FleeScan {
            let cells = budget.saturating_sub(spent).max(1).saturating_mul(4);
            let (scanned, done) = self.scan_flee_zone(cells);
            spent += scanned / 4;
            if !done {
                return;
            }
            spent += self.flee_zone.len() / 4;
        }
        if self.threat_job == ThreatJob::Flee {
            if spent >= budget {
                return;
            }
            let left = budget - spent;
            let g = job_grid(&self.grid, &self.frozen, self.threat_src, self.threat_version);
            self.flee_dial.advance_budget(g, &mut self.flee_next, i32::MAX, left);
            if self.flee_dial.finished() {
                self.threat_job = ThreatJob::Done;
            }
        }
    }

    fn publish_threat(&mut self) {
        if self.threat_job == ThreatJob::Idle {
            return;
        }
        self.advance_threat_job(usize::MAX);
        std::mem::swap(&mut self.threat, &mut self.threat_next);
        std::mem::swap(&mut self.flee, &mut self.flee_next);
        // Same units as `advance_threat_job` (a scanned cell is a quarter).
        let scan = if self.eager_fields { 0 } else { (self.grid.kind.len() + self.flee_zone.len()) / 4 };
        self.threat_work = self.threat_dial.pops + self.flee_dial.pops + scan;
        self.threat_job = ThreatJob::Idle;
    }

    /// Flee field (Brogue): -k × threat, then one more Dijkstra pass over it.
    /// Prepares the flee job from the finished threat job (`threat_next`).
    fn setup_flee(&mut self) {
        let cap = self.threat_cap();
        let k = self.cfg.flee_multiplier;
        let off = (cap as f32 * k) as i32;
        if self.eager_fields || k < 0.0 {
            // Reference version: seeds sorted by value come for free (capped
            // cells first, then the threat's finalization order reversed).
            let kind = job_grid(&self.grid, &self.frozen, self.threat_src, self.threat_version).kind;
            let fd = &mut self.flee_dial;
            fd.seeds.clear();
            for c in 0..kind.len() {
                if field::passable(kind[c], Mode::Flee) && self.threat_next[c] >= cap {
                    fd.seeds.push((c as u32, 0));
                }
            }
            for &c in self.threat_dial.order.iter().rev() {
                let c = c as usize;
                let th = self.threat_next[c];
                if field::passable(kind[c], Mode::Flee) && th < cap {
                    fd.seeds.push((c as u32, off - (th as f32 * k) as i32));
                }
            }
            self.flee_next.fill(INF);
            fd.begin(Mode::Flee, 0, false);
            self.threat_job = ThreatJob::Flee;
        } else {
            self.start_flee_zone_scan(off);
        }
    }

    /// The same flee field, computed only inside the threat zone (cells with
    /// threat < cap). Capped cells are seeds at 0, so they end at exactly 0
    /// and only matter through their zone neighbours: each zone cell next to
    /// one is seeded with min(its own seed, that step's cost). Seeds are >= 0
    /// because k >= 0, which is what makes capped cells final at 0.
    /// Seeds are counting-sorted by value over cells in index order
    /// (sequential memory); the order among equal values doesn't change any
    /// distance.
    fn start_flee_zone_scan(&mut self, off: i32) {
        // Keyed by the job's grid version (versions only grow within a run;
        // `restore_from` forgets the cache).
        if self.flee_base_version != Some(self.threat_version) {
            let g = job_grid(&self.grid, &self.frozen, self.threat_src, self.threat_version);
            self.flee_base.clear();
            self.flee_base.extend(g.kind.iter().map(|&kd| if field::passable(kd, Mode::Flee) { 0 } else { INF }));
            self.flee_base_version = Some(self.threat_version);
        }
        // Capped walkable cells end at 0; zone cells start at their seed.
        self.flee_next.copy_from_slice(&self.flee_base);
        self.flee_counts.clear();
        self.flee_counts.resize(off.max(0) as usize + 2, 0);
        self.flee_zone.clear();
        self.flee_scan = 0;
        self.threat_job = ThreatJob::FleeScan;
    }

    /// Scan up to `cells` more cells for the flee seeds. Returns the cells
    /// scanned and whether the scan is complete (the flee Dijkstra has then
    /// begun).
    fn scan_flee_zone(&mut self, cells: usize) -> (usize, bool) {
        let cap = self.threat_cap();
        let k = self.cfg.flee_multiplier;
        let off = (cap as f32 * k) as i32;
        let g = job_grid(&self.grid, &self.frozen, self.threat_src, self.threat_version);
        let threat = &self.threat_next;
        let flee = &mut self.flee_next;
        let offs = field::offsets(g.w);
        let counts = &mut self.flee_counts;
        let start = self.flee_scan;
        let end = start.saturating_add(cells).min(g.kind.len());
        for c in self.flee_scan..end {
            let th = threat[c];
            if th >= cap || !field::passable(g.kind[c], Mode::Flee) {
                continue;
            }
            let seed = off - (th as f32 * k) as i32;
            let mut best = seed;
            let mut m = g.step_flee[c];
            // A step in from a capped cell also pays this cell's slow ground.
            let slow = g.slow_cost[g.slow_ground[c] as usize];
            while m != 0 {
                let d = m.trailing_zeros() as usize;
                m &= m - 1;
                if threat[(c as isize + offs[d]) as usize] >= cap {
                    best = best.min(slow + if d < 4 { field::STRAIGHT } else { field::DIAGONAL });
                    if d < 4 {
                        break;
                    }
                }
            }
            flee[c] = best;
            counts[best as usize + 1] += 1;
            self.flee_zone.push(c as u32);
        }
        self.flee_scan = end;
        if end < g.kind.len() {
            return (end - start, false);
        }
        for v in 1..counts.len() {
            counts[v] += counts[v - 1];
        }
        let fd = &mut self.flee_dial;
        fd.seeds.clear();
        fd.seeds.resize(self.flee_zone.len(), (0, 0));
        for &c in &self.flee_zone {
            let v = flee[c as usize];
            let slot = &mut counts[v as usize];
            fd.seeds[*slot as usize] = (c, v);
            *slot += 1;
        }
        fd.begin_preset(Mode::Flee, 0);
        self.threat_job = ThreatJob::Flee;
        (end - start, true)
    }

    /// The grid is about to change during a wave (a fence breaks): every job
    /// still reading the live grid gets a frozen copy of it, so it finishes
    /// on the grid of its start tick. Jobs on the same grid share one copy.
    /// At most once per job (afterwards it reads its copy).
    fn freeze_job_grids(&mut self) {
        let chase_live = self.chase_job && !(self.chase_dial.finished() && self.swim_dial.finished()) && self.chase_src == JobGrid::Live;
        let threat_live = matches!(self.threat_job, ThreatJob::Threat | ThreatJob::FleeScan | ThreatJob::Flee) && self.threat_src == JobGrid::Live;
        if !chase_live && !threat_live {
            return;
        }
        // The copy no other job in flight reads.
        let other = if chase_live { self.threat_src } else { self.chase_src };
        let e = if other == JobGrid::Frozen(0) { 1 } else { 0 };
        self.frozen[e].copy_from(&self.grid);
        if chase_live {
            self.chase_src = JobGrid::Frozen(e);
        }
        if threat_live {
            self.threat_src = JobGrid::Frozen(e);
        }
    }

    /// Recompute `shelter` if the safe zones with room changed since it was
    /// computed (`update_safe_areas` forgets it when the fenced ones change):
    /// seeded at 0 on their open (`WALK`) doors and on the fenced safe zones'
    /// cells, on the live grid.
    fn update_shelter(&mut self) {
        let open: Vec<u32> = (0..self.towers.len() as u32).filter(|&t| self.towers[t as usize].has_room()).collect();
        if self.shelter_for.as_ref() == Some(&open) {
            return;
        }
        self.shelter.clear();
        let g = &self.grid;
        let mut doors: Vec<u32> = open.iter().flat_map(|&t| self.towers[t as usize].doors.iter().copied()).filter(|&c| g.kind[c as usize] == WALK).collect();
        doors.extend((0..self.safe_area.len() as u32).filter(|&c| self.safe_area[c as usize] != NONE));
        if !doors.is_empty() {
            doors.sort_unstable();
            doors.dedup();
            self.shelter.resize(g.kind.len(), INF);
            let slow = g.slow_cost.into_iter().max().unwrap_or(0);
            Dial::new(slow).run(g, Mode::Flee, 0, &mut self.shelter, doors.into_iter().map(|c| (c, 0)), false);
        }
        self.shelter_for = Some(open);
        // The corridors leading to an open door of a safe zone with room.
        self.corridor.clear();
        let active: Vec<&Vec<u32>> = self.corridors.iter().filter(|r| r.last().is_some_and(|&end| self.shelter.get(end as usize) == Some(&0))).collect();
        if active.is_empty() {
            return;
        }
        self.corridor.resize(self.grid.kind.len(), INF);
        for route in &active {
            for (k, &c) in route.iter().enumerate() {
                let v = &mut self.corridor[c as usize];
                *v = (*v).min((route.len() - 1 - k) as i32);
            }
        }
        // And one cell around the route, one step farther: someone cutting
        // a corner of its staircase stays on it.
        let off = field::offsets(self.grid.w);
        for route in &active {
            for &c in route.iter() {
                let v = self.corridor[c as usize] + 1;
                for o in off {
                    if let Some(n) = self.corridor.get_mut((c as isize + o) as usize) {
                        *n = (*n).min(v);
                    }
                }
            }
        }
    }

    /// Whether cell `c` is in a fenced safe zone.
    pub fn in_safe_area(&self, c: usize) -> bool {
        self.safe_area.get(c).is_some_and(|&a| a != NONE)
    }

    /// Find the fenced safe zones again if the grid changed since (a fence
    /// placed, pulled down or repaired; a new wave), then end every one with
    /// a zombie or an infected person in it. An area is a region of open
    /// ground zombies cross without going through a fence or gate (their
    /// 8-connected steps, `step_chase`), other than the largest one (the
    /// town outside).
    pub(crate) fn update_safe_areas(&mut self) {
        if self.safe_area_for != Some(self.grid.version) {
            self.safe_area_for = Some(self.grid.version);
            let g = &self.grid;
            let off = field::offsets(g.w);
            let mut label = vec![NONE; g.kind.len()];
            let mut sizes: Vec<usize> = Vec::new();
            let mut stack = Vec::new();
            for start in 0..label.len() {
                if g.kind[start] != WALK || label[start] != NONE {
                    continue;
                }
                let id = sizes.len() as u32;
                label[start] = id;
                stack.push(start);
                let mut size = 0;
                while let Some(c) = stack.pop() {
                    size += 1;
                    for (d, o) in off.iter().enumerate() {
                        let nb = (c as isize + o) as usize;
                        if g.step_chase[c] & (1 << d) != 0 && g.kind[nb] == WALK && label[nb] == NONE {
                            label[nb] = id;
                            stack.push(nb);
                        }
                    }
                }
                sizes.push(size);
            }
            // The town: the largest region (the first on ties).
            let town = (0..sizes.len()).fold(0, |b, k| if sizes[k] > sizes[b] { k } else { b }) as u32;
            let old = std::mem::take(&mut self.safe_area);
            if sizes.len() > 1 {
                label.iter_mut().filter(|l| **l == town).for_each(|l| *l = NONE);
                self.safe_area = label;
            }
            if self.safe_area != old {
                self.reset_shelter();
            }
        }
        if self.safe_area.is_empty() {
            return;
        }
        for i in 0..self.n {
            if self.state[i] == ZOMBIE || self.state[i] == INFECTED {
                let a = self.safe_area[self.grid.cell_of(self.x[i], self.y[i])];
                if a != NONE {
                    self.end_safe_area(a);
                }
            }
        }
    }

    /// Area `a` is no longer a safe zone (breached, or a zombie inside).
    fn end_safe_area(&mut self, a: u32) {
        self.safe_area.iter_mut().filter(|l| **l == a).for_each(|l| *l = NONE);
        self.reset_shelter();
    }

    /// The wave is over: everyone inside a safe zone or a bus comes out as
    /// a civilian (`let_out`); the next `push_agents_off_blocked_cells`
    /// moves those let out at a building's centre to open ground.
    pub(crate) fn release_sheltered(&mut self) {
        for t in 0..self.towers.len() {
            if self.towers[t].capacity > 0 {
                self.let_out(t);
            }
        }
        self.reset_shelter();
    }

    /// Everyone inside tower `t` (a safe zone, a bus) comes out as a
    /// civilian, spread over its open doors (`door_ring`; with none, as for
    /// a bus, where the tower stands).
    fn let_out(&mut self, t: usize) {
        self.towers[t].crew = 0;
        let inside: Vec<usize> = (0..self.n).filter(|&i| self.state[i] == SHELTERED && self.timer[i] as usize == t).collect();
        let doors = self.door_ring(t);
        for (k, &i) in inside.iter().enumerate() {
            [self.x[i], self.y[i]] = if doors.is_empty() { [self.towers[t].x, self.towers[t].y] } else { self.grid.cell_center(doors[k * doors.len() / inside.len()] as usize) };
            self.state[i] = CIVILIAN;
            self.timer[i] = 0;
        }
    }

    /// Every `train_ticks` into the wave, a training center still standing with people
    /// inside sends one out as militia: the lowest-index civilian inside
    /// comes out at its first open door (`door_ring`; none open: no one) as
    /// a soldier, no longer a civilian, with a new unit tower that hunts
    /// with the center's weapon at its speed (`update_soldiers`). Like any
    /// soldier it can be bitten and leaves the map when the wave ends.
    fn train_militia(&mut self) {
        for t in 0..self.towers.len() {
            let tw = &self.towers[t];
            if tw.train_ticks == 0 || self.tick == 0 || !self.tick.is_multiple_of(tw.train_ticks) || tw.crew == 0 || tw.hp <= 0.0 {
                continue;
            }
            let Some(&door) = self.door_ring(t).first() else { continue };
            let Some(i) = (0..self.n).find(|&i| self.state[i] == SHELTERED && self.timer[i] as usize == t) else { continue };
            let [x, y] = self.grid.cell_center(door as usize);
            let mut militia = Tower::unit(x, y, self.towers[t].weapon, 0, Vec::new(), self.towers[t].speed_m_tick);
            militia.agent = i as u32;
            self.towers[t].crew -= 1;
            (self.x[i], self.y[i], self.vx[i], self.vy[i]) = (x, y, 0.0, 0.0);
            (self.state[i], self.timer[i]) = (SOLDIER, 0);
            self.stats.civilians -= 1;
            self.towers.push(militia);
        }
    }

    /// River patrol boats and evac buses move (`drive_bus`). A boat with no
    /// zombie in range heads straight for the nearest zombie within its
    /// radius of its point, moving only onto water within that radius
    /// (sliding along one axis when the straight step leaves it).
    fn update_vehicles(&mut self) {
        for t in 0..self.towers.len() {
            if self.towers[t].is_bus() {
                self.drive_bus(t);
                continue;
            }
            let tw = &self.towers[t];
            if tw.behaviour != Behaviour::River || self.nearest_of_state(tw.x, tw.y, tw.weapon.range_m, ZOMBIE, usize::MAX).is_some() {
                continue;
            }
            let (x, y, [hx, hy], r, step) = (tw.x, tw.y, tw.home, tw.radius_m, tw.speed_m_tick);
            let Some((j, _)) = self.nearest_of_state(hx, hy, r, ZOMBIE, usize::MAX) else { continue };
            let (dx, dy) = (self.x[j] - x, self.y[j] - y);
            let d = (dx * dx + dy * dy).sqrt();
            if d <= 0.0 {
                continue;
            }
            let k = step.min(d) / d;
            let g = &self.grid;
            let afloat = |px: f32, py: f32| px >= 0.0 && py >= 0.0 && g.kind[g.cell_of(px, py)] == WATER && (px - hx) * (px - hx) + (py - hy) * (py - hy) <= r * r;
            if let Some((nx, ny)) = [(x + dx * k, y + dy * k), (x + dx * k, y), (x, y + dy * k)].into_iter().find(|&(px, py)| afloat(px, py)) {
                (self.towers[t].x, self.towers[t].y) = (nx, ny);
            }
        }
    }

    /// Evac bus `t`. Wrecked (no HP left): its people get out where it
    /// stands, as civilians, and it stays there. Otherwise the civilians
    /// within its reach (`radius_m`) get on while it has seats, in index
    /// order (`SHELTERED` with the bus's tower index: still civilians, never
    /// bitten). With seats left it drives its `path` to the nearest cell
    /// holding a civilian (`bus_route`, planned again when it ends; none
    /// found: it looks again a second later, `cooldown`). Full, or with
    /// people on board and no civilians to drive to, it drives its `path`
    /// to the nearest cell where the shelter field is 0 (with seats left it
    /// still looks for civilians every second); on an open door of a safe
    /// zone with room, as many as fit go in, and in a fenced safe zone
    /// (`safe_area`) everyone gets out there as a civilian. Civilians
    /// standing in a fenced safe zone are never picked up nor driven to.
    /// It keeps to the cells vehicles drive (`Grid::step_drive`: no slow
    /// ground), one cell centre at a time.
    fn drive_bus(&mut self, t: usize) {
        let tw = &mut self.towers[t];
        if tw.hp <= 0.0 {
            if tw.crew > 0 {
                self.let_out(t);
            }
            return;
        }
        tw.cooldown = tw.cooldown.saturating_sub(1);
        let (x, y, reach, seats) = (tw.x, tw.y, tw.radius_m, tw.capacity);
        for i in 0..self.n {
            if self.towers[t].crew == seats {
                break;
            }
            if self.state[i] == CIVILIAN && (self.x[i] - x) * (self.x[i] - x) + (self.y[i] - y) * (self.y[i] - y) <= reach * reach && !self.in_safe_area(self.grid.cell_of(self.x[i], self.y[i])) {
                (self.state[i], self.timer[i], self.vx[i], self.vy[i]) = (SHELTERED, t as u16, 0.0, 0.0);
                self.towers[t].crew += 1;
            }
        }
        let crew = self.towers[t].crew;
        let c = self.grid.cell_of(x, y);
        let to_shelter = self.towers[t].path.last().is_some_and(|p| self.shelter.get(self.grid.cell_of(p[0], p[1])) == Some(&0));
        if crew == seats && !to_shelter {
            self.towers[t].path.clear();
        }
        if (self.towers[t].path.is_empty() || (to_shelter && crew < seats)) && self.towers[t].cooldown == 0 {
            let (path, civilians) = self.bus_route(c, crew < seats, crew > 0);
            if !civilians {
                self.towers[t].cooldown = self.cfg.tick_hz;
            }
            self.towers[t].path = path;
        }
        let Some(&[tx, ty]) = self.towers[t].path.first() else {
            if crew > 0 && self.shelter.get(c) == Some(&0) {
                if self.in_safe_area(c) {
                    self.let_out(t);
                } else if let Some(s) = self.towers.iter().position(|s| s.has_room() && s.doors.binary_search(&(c as u32)).is_ok()) {
                    for i in 0..self.n {
                        if !self.towers[s].has_room() {
                            break;
                        }
                        if self.state[i] == SHELTERED && self.timer[i] as usize == t {
                            self.timer[i] = s as u16;
                            self.towers[s].crew += 1;
                            self.towers[t].crew -= 1;
                        }
                    }
                }
            }
            return;
        };
        let tw = &mut self.towers[t];
        let (dx, dy) = (tx - x, ty - y);
        let dist = (dx * dx + dy * dy).sqrt();
        if dist <= tw.speed_m_tick {
            (tw.x, tw.y) = (tx, ty);
            if tw.path.first() == Some(&[tx, ty]) {
                tw.path.remove(0);
            }
        } else {
            let k = tw.speed_m_tick / dist;
            (tw.x, tw.y) = (x + dx * k, y + dy * k);
        }
    }

    /// A bus's route from cell `from`: cell centres (`from` excluded,
    /// unless it is the end) to the nearest cell holding a civilian outside
    /// a fenced safe zone (when `civilians`), else to the nearest cell where
    /// the shelter field is 0 (when `shelter`), by breadth-first search over
    /// the steps vehicles take (`Grid::step_drive`, directions in order).
    /// Also whether it leads to civilians. Empty: nothing can be reached.
    fn bus_route(&self, from: usize, civilians: bool, shelter: bool) -> (Vec<[f32; 2]>, bool) {
        let mut people: Vec<u32> = Vec::new();
        if civilians {
            people = (0..self.n).filter(|&i| self.state[i] == CIVILIAN).map(|i| self.grid.cell_of(self.x[i], self.y[i]) as u32).filter(|&c| !self.in_safe_area(c as usize)).collect();
            people.sort_unstable();
        }
        let shelter = shelter && !self.shelter.is_empty();
        let off = field::offsets(self.grid.w);
        // Each reached cell's previous cell + 1 (0: not reached yet).
        let mut parent = vec![0u32; self.grid.kind.len()];
        parent[from] = from as u32 + 1;
        let route = |parent: &[u32], end: usize| {
            let mut path = Vec::new();
            let mut k = end;
            while k != from || path.is_empty() {
                path.push(self.grid.cell_center(k));
                k = parent[k] as usize - 1;
            }
            path.reverse();
            path
        };
        let mut nearest_shelter = None;
        let mut queue = std::collections::VecDeque::from([from]);
        while let Some(c) = queue.pop_front() {
            if people.binary_search(&(c as u32)).is_ok() {
                return (route(&parent, c), true);
            }
            if shelter && nearest_shelter.is_none() && self.shelter[c] == 0 {
                nearest_shelter = Some(c);
                if people.is_empty() {
                    break;
                }
            }
            let mask = self.grid.step_drive(c);
            for (d, o) in off.iter().enumerate() {
                let n = (c as isize + o) as usize;
                if (mask >> d) & 1 != 0 && parent[n] == 0 {
                    parent[n] = c as u32 + 1;
                    queue.push_back(n);
                }
            }
        }
        (nearest_shelter.map_or(Vec::new(), |c| route(&parent, c)), false)
    }

    /// Forget the shelter and corridor fields: they are recomputed on the
    /// next running tick (a new wave: the grid may have changed in prep).
    pub(crate) fn reset_shelter(&mut self) {
        self.shelter.clear();
        self.corridor.clear();
        self.shelter_for = None;
    }

    /// Send the civilians within `r` of (x, y) to a safe zone (`alerted`).
    pub(crate) fn alert_civilians(&mut self, x: f32, y: f32, r: f32) {
        for i in 0..self.n {
            if self.state[i] == CIVILIAN && (self.x[i] - x) * (self.x[i] - x) + (self.y[i] - y) * (self.y[i] - y) <= r * r {
                self.alerted[i] = true;
            }
        }
    }

    fn update_civilians(&mut self, running: bool) {
        self.update_safe_areas();
        if running {
            self.update_shelter();
        }
        let cfg = &self.cfg;
        let wake = if running { self.wake_threshold() } else { -1 };
        let period = cfg.dormant_period_ticks.max(1);
        let slot = self.tick % period;
        let keep = cfg.velocity_keep;
        let blend = 1.0 - keep;
        let off = field::offsets(self.grid.w);
        // Fatigue slows civilians only (1 outside a match: same floats).
        let wander_v = cfg.civilian_wander_speed * self.fatigue;
        let flee_v = cfg.civilian_flee_speed * self.fatigue;
        // Corridors: untired.
        let corridor_v = cfg.civilian_flee_speed * cfg.corridor_speed_factor;
        let broadcasts: Vec<(f32, f32, f32)> = if running { self.towers.iter().filter(|t| t.broadcasting()).map(|t| (t.x, t.y, t.radius_m * t.radius_m)).collect() } else { Vec::new() };
        let mut dormant = 0u32;
        for i in 0..self.n {
            if self.state[i] != CIVILIAN {
                continue;
            }
            let c = self.grid.cell_of(self.x[i], self.y[i]);
            // Quarantine junk and slow ground multiply.
            let slow = if self.grid.junk[c] { cfg.quarantine_speed_factor } else { 1.0 } * self.grid.slow_factor(c);
            let on_corridor = self.corridor.get(c).is_some_and(|&v| v < INF);
            let (x, y) = (self.x[i], self.y[i]);
            if running && !self.alerted[i] && (on_corridor || broadcasts.iter().any(|&(bx, by, r2)| (x - bx) * (x - bx) + (y - by) * (y - by) <= r2)) {
                self.alerted[i] = true;
            }
            let to_shelter = self.shelter.get(c).is_some_and(|&v| v < INF);
            // Asleep with no zombie near, unless on a corridor or sent to a
            // safe zone that can be reached.
            let is_dormant = !running || (self.threat[c] > wake && !on_corridor && !(self.alerted[i] && to_shelter));
            let (dx, dy, vmax);
            if is_dormant {
                dormant += 1;
                if (i as u32) % period != slot {
                    self.step_mul[i] = 0;
                    continue;
                }
                self.step_mul[i] = period as u8;
                vmax = wander_v * slow;
                if self.rng.f32() < cfg.wander_turn_chance || (self.vx[i] == 0.0 && self.vy[i] == 0.0) {
                    let d = WANDER_DIRS[(self.rng.next_u32() & 15) as usize];
                    dx = d[0] * vmax;
                    dy = d[1] * vmax;
                } else {
                    dx = self.vx[i];
                    dy = self.vy[i];
                }
            } else {
                // Awake: along a corridor to its end, or to the nearest safe
                // zone with room if one can be reached, in at its door;
                // otherwise away from the zombies.
                if to_shelter && self.shelter[c] == 0 {
                    if let Some(t) = self.towers.iter().position(|t| t.has_room() && t.doors.binary_search(&(c as u32)).is_ok()) {
                        self.towers[t].crew += 1;
                        self.state[i] = SHELTERED;
                        self.timer[i] = t as u16;
                        self.vx[i] = 0.0;
                        self.vy[i] = 0.0;
                        self.step_mul[i] = 0;
                        continue;
                    }
                }
                self.step_mul[i] = 1;
                let along = if on_corridor { field::downhill_masked(self.grid.step_flee[c], &self.corridor, c, &off) } else { None };
                let step = match along {
                    Some(d) => {
                        vmax = corridor_v * slow;
                        Some(d)
                    }
                    None => {
                        vmax = flee_v * slow;
                        let field = if to_shelter { &self.shelter } else { &self.flee };
                        field::downhill_masked(self.grid.step_flee[c], field, c, &off)
                    }
                };
                match step {
                    Some(d) => {
                        dx = DIR_UNIT[d][0] * vmax;
                        dy = DIR_UNIT[d][1] * vmax;
                    }
                    None => {
                        dx = 0.0;
                        dy = 0.0;
                    }
                }
            }
            let (vx, vy) = clamp_speed(keep * self.vx[i] + blend * dx, keep * self.vy[i] + blend * dy, vmax);
            self.vx[i] = vx;
            self.vy[i] = vy;
        }
        self.stats.dormant = if running { dormant } else { 0 };
    }

    /// Soldiers land at their unit's `active_from`, then move by their
    /// `behaviour`. Hunters walk down the threat field toward the nearest
    /// zombie (by path) and stop once one is within their weapon's range;
    /// beyond the threat field's exact part (`threat_limit`) they hold their
    /// ground. Guards hunt too, but hold rather than step onto a cell
    /// farther than their radius from their point. Escorts head for the
    /// middle of the fleeing (awake) civilians within their radius, and
    /// hold when there are none.
    fn update_soldiers(&mut self) {
        let keep = self.cfg.velocity_keep;
        let blend = 1.0 - keep;
        let off = field::offsets(self.grid.w);
        let limit = self.threat_limit();
        for t in 0..self.towers.len() {
            let tw = &self.towers[t];
            let i = tw.agent as usize;
            if tw.agent == NONE || self.tick < tw.active_from {
                continue;
            }
            if self.state[i] == ABSENT {
                self.state[i] = SOLDIER;
            }
            if self.state[i] != SOLDIER {
                continue;
            }
            let (step, range, behaviour, [hx, hy], r) = (tw.speed_m_tick, tw.weapon.range_m, tw.behaviour, tw.home, tw.radius_m);
            let (x, y) = (self.x[i], self.y[i]);
            let c = self.grid.cell_of(x, y);
            // On foot: slow ground slows them.
            let speed = step / self.cfg.dt() * self.grid.slow_factor(c);
            self.step_mul[i] = 1;
            let (dx, dy) = if behaviour == Behaviour::Protect {
                match self.fleeing_centre(x, y, r) {
                    Some((mx, my)) => {
                        let d = ((mx - x) * (mx - x) + (my - y) * (my - y)).sqrt();
                        if d > step {
                            ((mx - x) * speed / d, (my - y) * speed / d)
                        } else {
                            (0.0, 0.0)
                        }
                    }
                    None => (0.0, 0.0),
                }
            } else {
                let in_range = self.nearest_of_state(x, y, range, ZOMBIE, usize::MAX).is_some();
                match field::downhill_masked(self.grid.step_flee[c], &self.threat, c, &off) {
                    Some(d) if !in_range && self.threat[c] <= limit => {
                        let [nx, ny] = self.grid.cell_center((c as isize + off[d]) as usize);
                        if behaviour == Behaviour::Guard && (nx - hx) * (nx - hx) + (ny - hy) * (ny - hy) > r * r {
                            (0.0, 0.0)
                        } else {
                            (DIR_UNIT[d][0] * speed, DIR_UNIT[d][1] * speed)
                        }
                    }
                    _ => (0.0, 0.0),
                }
            };
            let (vx, vy) = clamp_speed(keep * self.vx[i] + blend * dx, keep * self.vy[i] + blend * dy, speed);
            self.vx[i] = vx;
            self.vy[i] = vy;
        }
    }

    /// The mean position (hash-time) of the awake civilians within `r` of
    /// (x, y), in bucket order; None if there are none.
    fn fleeing_centre(&self, x: f32, y: f32, r: f32) -> Option<(f32, f32)> {
        let wake = self.wake_threshold();
        let bm = self.bucket_m;
        let bx0 = (((x - r) / bm).max(0.0)) as usize;
        let by0 = (((y - r) / bm).max(0.0)) as usize;
        let bx1 = (((x + r) / bm) as usize).min(self.hash_w - 1);
        let by1 = (((y + r) / bm) as usize).min(self.hash_h - 1);
        let (mut sx, mut sy, mut n) = (0.0f32, 0.0f32, 0u32);
        for by in by0..=by1 {
            for bx in bx0..=bx1 {
                let b = by * self.hash_w + bx;
                for k in self.bucket_start[b] as usize..self.bucket_civ_end[b] as usize {
                    let (px, py) = (self.hx[k], self.hy[k]);
                    let j = self.agent_ids[k] as usize;
                    if self.state[j] != CIVILIAN || (px - x) * (px - x) + (py - y) * (py - y) > r * r || self.threat[self.grid.cell_of(px, py)] > wake {
                        continue;
                    }
                    (sx, sy, n) = (sx + px, sy + py, n + 1);
                }
            }
        }
        (n > 0).then(|| (sx / n as f32, sy / n as f32))
    }

    fn update_zombies(&mut self) {
        let keep = self.cfg.velocity_keep;
        let blend = 1.0 - keep;
        let off = field::offsets(self.grid.w);
        let bite_r = self.cfg.bite_radius_m;
        let seek_r = self.cfg.zombie_seek_radius_m.max(bite_r);
        let dt = self.cfg.dt();
        let tick = self.tick;
        let reach2 = self.cfg.lure_reach_m * self.cfg.lure_reach_m;
        // Vehicles on the road (patrol car, evac bus, empty or not: only
        // units with HP).
        let cars: Vec<usize> = (0..self.towers.len()).filter(|&t| self.towers[t].is_unit() && self.towers[t].hp > 0.0 && tick >= self.towers[t].active_from).collect();
        for i in 0..self.n {
            if self.state[i] != ZOMBIE {
                continue;
            }
            self.step_mul[i] = 1;
            let (x, y) = (self.x[i], self.y[i]);
            let c = self.grid.cell_of(x, y);
            // Speed and structure damage (fences, gates, bait, buildings) by
            // type; only a swimmer is ever in water.
            let (mut base_speed, dps) = match self.zombie_type[i] {
                RUNNER => (self.cfg.runner_speed, self.cfg.zombie_fence_dps),
                HEAVY => (self.cfg.heavy_speed, self.cfg.heavy_fence_dps),
                _ if self.grid.kind[c] == WATER => (self.cfg.swim_speed, self.cfg.zombie_fence_dps),
                _ => (self.cfg.zombie_speed, self.cfg.zombie_fence_dps),
            };
            let dps_tick = dps * dt;
            if self.slow[i] > 0 {
                base_speed *= self.cfg.slow_factor;
            }
            if self.bite_cd[i] > 0 {
                self.bite_cd[i] -= 1;
            }
            // A swimmer follows the swim field while it is on.
            let (chase, masks) = if self.zombie_type[i] == SWIMMER && self.swimmer_chance > 0.0 { (&self.swim, &self.grid.step_swim) } else { (&self.chase, &self.grid.step_chase) };
            let speed = if self.grid.junk[c] { base_speed * self.cfg.quarantine_speed_factor } else { base_speed } * self.grid.slow_factor(c);
            let mut target = self.nearest_of_state(x, y, seek_r, PREY, i);
            if let Some((j, d2)) = target {
                if self.bite_cd[i] == 0 && d2 <= bite_r * bite_r {
                    if self.state[j] == CIVILIAN {
                        self.stats.civilians -= 1;
                    }
                    self.state[j] = INFECTED;
                    // +1: the Infected phase of this same tick decrements it once.
                    self.timer[j] = self.cfg.infection_delay_ticks + 1;
                    self.vx[j] = 0.0;
                    self.vy[j] = 0.0;
                    self.stats.infected += 1;
                    self.stats.bites += 1;
                    self.bite_cd[i] = self.cfg.bite_cooldown_ticks;
                    target = None;
                }
            }
            // Steer straight at close prey only when it is in this cell or
            // a reachable open neighbour; otherwise follow the chase field.
            let mut desired = None;
            if let Some((j, d2)) = target {
                let tc = self.grid.cell_of(self.x[j], self.y[j]);
                let reachable = tc == c
                    || (0..8).any(|d| (c as isize + off[d]) as usize == tc && self.grid.kind[tc] == WALK && (self.grid.step_flee[c] >> d) & 1 != 0);
                if reachable && d2 > 0.0 {
                    let inv = speed / d2.sqrt();
                    desired = Some(((self.x[j] - x) * inv, (self.y[j] - y) * inv));
                }
            }
            // Otherwise a vehicle it sees (within the seek radius, open
            // ground between) draws it like prey; within reach it stops and
            // claws at it, wrecking it at 0 HP.
            if desired.is_none() {
                let mut best: Option<(usize, f32)> = None;
                for &t in &cars {
                    let tw = &self.towers[t];
                    let d2 = (tw.x - x) * (tw.x - x) + (tw.y - y) * (tw.y - y);
                    if tw.hp > 0.0 && d2 <= seek_r * seek_r && best.is_none_or(|(_, b)| d2 < b) && self.grid.clear_line(x, y, tw.x, tw.y) {
                        best = Some((t, d2));
                    }
                }
                if let Some((t, d2)) = best {
                    let tw = &mut self.towers[t];
                    if d2 <= reach2 {
                        tw.hp = (tw.hp - dps_tick).max(0.0);
                        desired = Some((0.0, 0.0));
                    } else {
                        let inv = speed / d2.sqrt();
                        desired = Some(((tw.x - x) * inv, (tw.y - y) * inv));
                    }
                }
            }
            // Otherwise the nearest active lure that covers it, with open
            // ground all the way (a wall, water or fence in between blocks
            // the pull, so nobody stalls against it), pulls it in a straight
            // line; within reach it stops and claws at it.
            if desired.is_none() {
                let mut best: Option<(usize, f32)> = None;
                for (k, l) in self.lures.iter().enumerate() {
                    let d2 = (l.x - x) * (l.x - x) + (l.y - y) * (l.y - y);
                    if l.active(tick)
                        && d2 <= l.radius_m * l.radius_m
                        && best.is_none_or(|(_, b)| d2 < b)
                        && self.grid.clear_line(x, y, l.x, l.y)
                    {
                        best = Some((k, d2));
                    }
                }
                if let Some((k, d2)) = best {
                    let l = &mut self.lures[k];
                    if d2 <= reach2 {
                        if let Some(hp) = &mut l.hp {
                            *hp -= dps_tick;
                        }
                        desired = Some((0.0, 0.0));
                    } else {
                        let inv = speed / d2.sqrt();
                        desired = Some(((l.x - x) * inv, (l.y - y) * inv));
                    }
                }
            }
            let (dx, dy) = match desired {
                Some(v) => v,
                None => match field::downhill_masked(masks[c], chase, c, &off) {
                    Some(d) => {
                        let nc = (c as isize + off[d]) as usize;
                        if self.grid.kind[nc] == FENCE || self.grid.kind[nc] == GATE {
                            if self.fence_damage[nc] == 0.0 {
                                self.fence_touched.push(nc as u32);
                            }
                            self.fence_damage[nc] += dps_tick;
                            (0.0, 0.0)
                        } else {
                            (DIR_UNIT[d][0] * speed, DIR_UNIT[d][1] * speed)
                        }
                    }
                    None => {
                        // At the bottom of the chase field: break down the
                        // doors of a building with people inside next to it.
                        let held = (0..8).find_map(|d| {
                            let b = self.grid.building[(c as isize + off[d]) as usize];
                            if b == NO_BUILDING {
                                return None;
                            }
                            self.towers.iter().position(|t| t.building == b && t.attackable())
                        });
                        if let Some(t) = held {
                            self.towers[t].hp -= dps_tick;
                            if self.towers[t].hp <= 0.0 {
                                self.overrun(t, c);
                            }
                        }
                        (0.0, 0.0)
                    }
                },
            };
            let (vx, vy) = clamp_speed(keep * self.vx[i] + blend * dx, keep * self.vy[i] + blend * dy, speed);
            self.vx[i] = vx;
            self.vy[i] = vy;
        }
        // A destroyed bait or a silent alarm leaves the map.
        self.lures.retain(|l| l.active(tick + 1));
    }

    /// Tower `t`'s open (`WALK`) doors ordered around its building (a
    /// trig-free pseudo-angle from the tower's point, then cell index).
    fn door_ring(&self, t: usize) -> Vec<u32> {
        let tw = &self.towers[t];
        let (cx, cy) = (tw.x, tw.y);
        let g = &self.grid;
        let mut doors: Vec<(f32, u32)> = tw
            .doors
            .iter()
            .filter(|&&c| g.kind[c as usize] == WALK)
            .map(|&c| {
                // Order around the building: a pseudo-angle in [0, 4) (no trig).
                let [x, y] = g.cell_center(c as usize);
                let (dx, dy) = (x - cx, y - cy);
                let p = dy / (dx.abs() + dy.abs()).max(1e-6);
                (if dx < 0.0 { 2.0 - p } else if dy < 0.0 { 4.0 + p } else { p }, c)
            })
            .collect();
        doors.sort_by(|a, b| a.0.partial_cmp(&b.0).unwrap().then(a.1.cmp(&b.1)));
        doors.into_iter().map(|d| d.1).collect()
    }

    /// Tower `t`'s building falls, breached from cell `breach`: the card's
    /// effect ends (`Tower::overrun`), half of the people inside run out by
    /// the open doors at least `overrun_breach_m` from the breach (any open
    /// door if none is that far), and the other half come out infected,
    /// turning after `overrun_turn_s`, spread evenly around the building.
    /// The people inside are a safe zone's sheltered civilians (their own
    /// slots, in index order) or a garrison's crew (new agents; those past
    /// the sim's capacity are not added).
    fn overrun(&mut self, t: usize, breach: usize) {
        let tw = &mut self.towers[t];
        tw.hp = 0.0;
        let crew = std::mem::take(&mut tw.crew);
        let all = self.door_ring(t);
        if all.is_empty() {
            return;
        }
        let g = &self.grid;
        let [bx, by] = g.cell_center(breach);
        let far2 = self.cfg.match_.overrun_breach_m * self.cfg.match_.overrun_breach_m;
        let exits: Vec<u32> = all
            .iter()
            .copied()
            .filter(|&c| {
                let [x, y] = g.cell_center(c as usize);
                (x - bx) * (x - bx) + (y - by) * (y - by) >= far2
            })
            .collect();
        let exits = if exits.is_empty() { all.clone() } else { exits };
        let mut inside = (0..self.n).filter(|&i| self.state[i] == SHELTERED && self.timer[i] as usize == t).collect::<Vec<_>>().into_iter();
        let alive = crew / 2;
        // +1: the Infected phase of this same tick decrements it once.
        let turn = (self.cfg.ticks(self.cfg.match_.overrun_turn_s) + 1).min(u16::MAX as u32) as u16;
        for (list, k, state) in [(&exits, alive, CIVILIAN), (&all, crew - alive, INFECTED)] {
            for j in 0..k as usize {
                let c = list[j * list.len() / k as usize] as usize;
                let a = match inside.next() {
                    Some(a) => {
                        self.stats.civilians -= 1; // counted again below if alive
                        a
                    }
                    None if self.n == self.x.len() => return,
                    None => {
                        self.n += 1;
                        self.n - 1
                    }
                };
                [self.x[a], self.y[a]] = self.grid.cell_center(c);
                self.vx[a] = 0.0;
                self.vy[a] = 0.0;
                self.bite_cd[a] = 0;
                self.state[a] = state;
                if state == CIVILIAN {
                    self.timer[a] = 0;
                    self.stats.civilians += 1;
                } else {
                    self.timer[a] = turn;
                    self.stats.infected += 1;
                }
            }
        }
    }

    fn update_infected_and_dead(&mut self) {
        for i in 0..self.n {
            match self.state[i] {
                INFECTED => {
                    self.step_mul[i] = 1;
                    self.timer[i] = self.timer[i].saturating_sub(1);
                    if self.timer[i] == 0 {
                        self.make_zombie(i);
                    }
                }
                DEAD => {
                    self.step_mul[i] = 0;
                    self.timer[i] = self.timer[i].saturating_sub(1);
                }
                _ => {}
            }
        }
    }

    fn compute_separation(&mut self) {
        let r = self.cfg.separation_radius_m;
        let r2 = r * r;
        let max_hits = self.cfg.separation_max_neighbors;
        let max_scan = self.cfg.separation_max_scan;
        let bm = self.bucket_m;
        self.sep_x[..self.n].fill(0.0);
        self.sep_y[..self.n].fill(0.0);
        // Visit agents in spatial-hash order so neighbouring agents (and their
        // buckets) are processed together: same per-agent result, far fewer
        // cache misses than index order. Only the live part of `agent_ids`
        // (dead agents aren't hashed; slots past it are stale).
        let live = self.bucket_start[self.hash_w * self.hash_h] as usize;
        for k0 in 0..live {
            let i = self.agent_ids[k0] as usize;
            if self.step_mul[i] == 0 || self.state[i] == DEAD {
                continue;
            }
            let (x, y) = (self.x[i], self.y[i]);
            let bx0 = (((x - r) / bm).max(0.0)) as usize;
            let by0 = (((y - r) / bm).max(0.0)) as usize;
            let bx1 = (((x + r) / bm) as usize).min(self.hash_w - 1);
            let by1 = (((y + r) / bm) as usize).min(self.hash_h - 1);
            let (mut sx, mut sy) = (0.0f32, 0.0f32);
            let (mut hits, mut scanned) = (0u32, 0u32);
            'outer: for by in by0..=by1 {
                for bx in bx0..=bx1 {
                    let b = by * self.hash_w + bx;
                    for k in self.bucket_start[b] as usize..self.bucket_start[b + 1] as usize {
                        let j = self.agent_ids[k] as usize;
                        if j == i {
                            continue;
                        }
                        scanned += 1;
                        if scanned > max_scan {
                            break 'outer;
                        }
                        // Hash-time state: infected are pushed but don't push.
                        if self.hs[k] == INFECTED {
                            continue;
                        }
                        let (dx, dy) = (x - self.hx[k], y - self.hy[k]);
                        let d2 = dx * dx + dy * dy;
                        if d2 >= r2 {
                            continue;
                        }
                        if d2 > 1e-8 {
                            let d = d2.sqrt();
                            let push = 0.5 * (r - d) / d;
                            sx += dx * push;
                            sy += dy * push;
                        } else {
                            let u = DIR_UNIT[(i ^ j) & 7];
                            let s = if i < j { 0.5 * r } else { -0.5 * r };
                            sx += u[0] * s;
                            sy += u[1] * s;
                        }
                        hits += 1;
                        if hits >= max_hits {
                            break 'outer;
                        }
                    }
                }
            }
            // Never push more than one radius per tick.
            let (sx, sy) = clamp_speed(sx, sy, r);
            self.sep_x[i] = sx;
            self.sep_y[i] = sy;
        }
    }

    fn integrate(&mut self) {
        let dt = self.cfg.dt();
        let g = &self.grid;
        for i in 0..self.n {
            let m = self.step_mul[i];
            if m == 0 {
                continue;
            }
            let (x, y) = (self.x[i], self.y[i]);
            let nx = x + self.vx[i] * dt * m as f32 + self.sep_x[i];
            let ny = y + self.vy[i] * dt * m as f32 + self.sep_y[i];
            // Open ground, gates for civilians and soldiers (people pass a
            // checkpoint) and water for swimmers. An agent already in a gate
            // (one who turned there) may move within it to leave.
            let person = is_prey(self.state[i]);
            let swimmer = self.state[i] == ZOMBIE && self.zombie_type[i] == SWIMMER;
            let open = |px: f32, py: f32| {
                if !(px >= 0.0 && py >= 0.0) {
                    return false;
                }
                let c = g.cell_of(px, py);
                match g.kind[c] {
                    WALK => true,
                    GATE => person || c == g.cell_of(x, y),
                    WATER => swimmer,
                    _ => false,
                }
            };
            if open(nx, ny) {
                self.x[i] = nx;
                self.y[i] = ny;
            } else if open(nx, y) {
                self.x[i] = nx;
                self.vy[i] = 0.0;
            } else if open(x, ny) {
                self.y[i] = ny;
                self.vx[i] = 0.0;
            } else {
                self.vx[i] = 0.0;
                self.vy[i] = 0.0;
            }
        }
    }

    /// Every zombie (hash-time position) within `r` of (x, y), in bucket order.
    fn zombies_within(&self, x: f32, y: f32, r: f32, out: &mut Vec<usize>) {
        out.clear();
        let bm = self.bucket_m;
        let bx0 = (((x - r) / bm).max(0.0)) as usize;
        let by0 = (((y - r) / bm).max(0.0)) as usize;
        let bx1 = (((x + r) / bm).max(0.0) as usize).min(self.hash_w - 1);
        let by1 = (((y + r) / bm).max(0.0) as usize).min(self.hash_h - 1);
        let r2 = r * r;
        for by in by0..=by1 {
            for bx in bx0..=bx1 {
                let b = by * self.hash_w + bx;
                for k in self.bucket_civ_end[b]..self.bucket_start[b + 1] {
                    let k = k as usize;
                    let j = self.agent_ids[k] as usize;
                    if self.state[j] != ZOMBIE {
                        continue;
                    }
                    let (dx, dy) = (self.hx[k] - x, self.hy[k] - y);
                    if dx * dx + dy * dy <= r2 {
                        out.push(j);
                    }
                }
            }
        }
    }

    /// Damage zombie `j`; returns whether it died.
    fn hit_zombie(&mut self, j: usize, dmg: u16, dead_ticks: u16) -> bool {
        self.hp[j] = self.hp[j].saturating_sub(dmg);
        if self.hp[j] == 0 {
            self.state[j] = DEAD;
            self.timer[j] = dead_ticks;
            self.vx[j] = 0.0;
            self.vy[j] = 0.0;
            self.stats.zombies -= 1;
            self.stats.dead += 1;
            self.stats.zombies_killed += 1;
            true
        } else {
            false
        }
    }

    fn fire_towers(&mut self) {
        let dead_ticks = (self.cfg.kill_flash_seconds * self.cfg.tick_hz as f32) as u16;
        let mut hits = Vec::new();
        for t in 0..self.towers.len() {
            // Safe zones and broadcast stations have no weapon.
            if self.tick < self.towers[t].active_from || self.towers[t].overrun() || self.towers[t].weapon.period_ticks == 0 {
                continue;
            }
            let a = self.towers[t].agent;
            if a != NONE {
                if self.state[a as usize] != SOLDIER {
                    continue;
                }
                self.towers[t].x = self.x[a as usize];
                self.towers[t].y = self.y[a as usize];
            } else if !self.towers[t].path.is_empty() {
                let tw = &mut self.towers[t];
                let [px, py] = tw.path[0];
                let (dx, dy) = (px - tw.x, py - tw.y);
                let d = (dx * dx + dy * dy).sqrt();
                if d <= tw.speed_m_tick {
                    tw.x = px;
                    tw.y = py;
                    tw.path.rotate_left(1);
                } else {
                    let k = tw.speed_m_tick / d;
                    tw.x += dx * k;
                    tw.y += dy * k;
                }
            }
            if self.towers[t].cooldown > 0 {
                self.towers[t].cooldown -= 1;
                if self.towers[t].cooldown > 0 {
                    continue;
                }
            }
            let tw = &self.towers[t];
            let w = tw.weapon;
            let target = if tw.reach.dist.is_empty() {
                self.aimed_slot_beyond(tw.x, tw.y, w.range_m, w.min_range_m, ZOMBIE, usize::MAX, w.aim).map(|(j, _, slot)| (j, slot))
            } else {
                self.reach_slot(tw)
            };
            if let Some((j, slot)) = target {
                self.towers[t].shots += 1;
                self.towers[t].cooldown = w.period_ticks;
                if w.splash_m > 0.0 {
                    // Centred on the target's hash-time position, like the
                    // scan itself, so the target is always among the hits.
                    self.zombies_within(self.hx[slot], self.hy[slot], w.splash_m, &mut hits);
                    debug_assert!(hits.contains(&j));
                    for k in 0..hits.len() {
                        if self.hit_zombie(hits[k], w.damage, dead_ticks) {
                            self.towers[t].kills += 1;
                        }
                    }
                } else if self.hit_zombie(j, w.damage, dead_ticks) {
                    self.towers[t].kills += 1;
                }
            }
        }
        // Napalm burning at the start of the tick (started, pulses left).
        let burning: Vec<bool> = self.effects.iter().map(|ef| ef.pulses > 1 && ef.pulses_left > 0 && (ef.pulses_left < ef.pulses || self.tick >= ef.next_tick)).collect();
        let mut outranked = Vec::new();
        for e in 0..self.effects.len() {
            let ef = &self.effects[e];
            if ef.pulses_left == 0 || self.tick < ef.next_tick {
                continue;
            }
            let (x, y, r, dmg) = (ef.x, ef.y, ef.radius_m, ef.damage);
            self.zombies_within(x, y, r, &mut hits);
            if burning[e] {
                // A zombie also in a stronger burning napalm is left to it.
                for f in 0..self.effects.len() {
                    let o = &self.effects[f];
                    if burning[f] && outranks((f, o.damage, o.interval_ticks), (e, dmg, ef.interval_ticks)) {
                        self.zombies_within(o.x, o.y, o.radius_m, &mut outranked);
                        hits.retain(|j| !outranked.contains(j));
                    }
                }
            }
            for k in 0..hits.len() {
                if self.hit_zombie(hits[k], dmg, dead_ticks) {
                    self.effects[e].kills += 1;
                }
            }
            let ef = &mut self.effects[e];
            ef.pulses_left -= 1;
            ef.next_tick += ef.interval_ticks.max(1);
        }
    }

    /// Spike strips hit the zombies on them, then mines burst, gas traps
    /// hurt and fuel ditches light and burn. Agents in index order, traps in
    /// placement order. Overlapping strips, gas traps or ditches don't
    /// stack: an agent is hit only by the strongest one it is in
    /// (`outranks`).
    fn trigger_traps(&mut self) {
        let dead_ticks = (self.cfg.kill_flash_seconds * self.cfg.tick_hz as f32) as u16;
        if !self.spikes.is_empty() {
            for i in 0..self.n {
                if self.state[i] != ZOMBIE {
                    continue;
                }
                if self.slow[i] > 0 {
                    self.slow[i] -= 1;
                    continue;
                }
                let c = self.grid.cell_of(self.x[i], self.y[i]) as u32;
                let on = self.spikes.iter().enumerate().filter(|(_, s)| s.cells.binary_search(&c).is_ok());
                if let Some((_, s)) = on.reduce(|a, b| if outranks((b.0, b.1.damage, b.1.slow_ticks as u32), (a.0, a.1.damage, a.1.slow_ticks as u32)) { b } else { a }) {
                    self.slow[i] = s.slow_ticks;
                    let damage = s.damage;
                    self.hit_zombie(i, damage, dead_ticks);
                }
            }
        }
        let mut near = Vec::new();
        let mut k = 0;
        while k < self.mines.len() {
            let m = self.mines[k];
            self.zombies_within(m.x, m.y, m.trigger_m, &mut near);
            if near.is_empty() {
                k += 1;
                continue;
            }
            self.mines.remove(k);
            self.hit_everyone_within(m.x, m.y, m.radius_m, m.damage, dead_ticks);
        }
        let gas = std::mem::take(&mut self.gas);
        let inside = |g: &GasTrap, x: f32, y: f32| (x - g.x) * (x - g.x) + (y - g.y) * (y - g.y) <= g.radius_m * g.radius_m;
        for (k, g) in gas.iter().enumerate() {
            if self.tick % g.interval_ticks != 0 {
                continue;
            }
            for i in 0..self.n {
                let (x, y) = (self.x[i], self.y[i]);
                if inside(g, x, y) && !gas.iter().enumerate().any(|(h, o)| outranks((h, o.damage, o.interval_ticks), (k, g.damage, g.interval_ticks)) && inside(o, x, y)) {
                    self.hit_agent(i, g.damage, dead_ticks);
                }
            }
        }
        self.gas = gas;
        if self.ditches.is_empty() {
            return;
        }
        let mut ditches = std::mem::take(&mut self.ditches);
        let cells: Vec<u32> = (0..self.n).map(|i| self.grid.cell_of(self.x[i], self.y[i]) as u32).collect();
        let on = |d: &FuelDitch, i: usize| d.cells.binary_search(&cells[i]).is_ok();
        for d in ditches.iter_mut() {
            if d.lit.is_none() && (0..self.n).any(|i| self.state[i] == ZOMBIE && on(d, i)) {
                d.lit = Some(0);
            }
        }
        for (k, d) in ditches.iter().enumerate() {
            let Some(t) = d.lit else { continue };
            if t % d.interval_ticks != 0 {
                continue;
            }
            for i in 0..self.n {
                if on(d, i) && !ditches.iter().enumerate().any(|(h, o)| o.lit.is_some() && outranks((h, o.damage, o.interval_ticks), (k, d.damage, d.interval_ticks)) && on(o, i)) {
                    self.hit_agent(i, d.damage, dead_ticks);
                }
            }
        }
        ditches.retain_mut(|d| {
            let Some(t) = d.lit else { return true };
            d.lit = Some(t + 1);
            t + 1 < d.burn_ticks
        });
        self.ditches = ditches;
    }

    /// Hit every agent within `r` of (x, y) (`hit_agent`), in index order.
    fn hit_everyone_within(&mut self, x: f32, y: f32, r: f32, damage: u16, dead_ticks: u16) {
        for i in 0..self.n {
            let (dx, dy) = (self.x[i] - x, self.y[i] - y);
            if dx * dx + dy * dy <= r * r {
                self.hit_agent(i, damage, dead_ticks);
            }
        }
    }

    /// `damage` to agent `i` if it is a zombie; a person (civilian, infected,
    /// soldier) has no HP: any hit kills.
    fn hit_agent(&mut self, i: usize, damage: u16, dead_ticks: u16) {
        match self.state[i] {
            ZOMBIE => {
                self.hit_zombie(i, damage, dead_ticks);
                return;
            }
            CIVILIAN => self.stats.civilians -= 1,
            INFECTED => self.stats.infected -= 1,
            SOLDIER => {}
            _ => return,
        }
        self.state[i] = DEAD;
        self.timer[i] = dead_ticks;
        self.vx[i] = 0.0;
        self.vy[i] = 0.0;
        self.stats.dead += 1;
    }

    /// Break fence cell `c` (open ground, 0 hp). The one way the grid
    /// changes during a wave: jobs in flight first get a frozen copy of the
    /// grid of their start tick, and the cell is recorded in their breaks.
    fn break_fence_cell(&mut self, c: usize) {
        self.freeze_job_grids();
        self.grid.fence_hp[c] = 0.0;
        self.grid.set_kind(c, WALK);
        if self.chase_job {
            self.chase_breaks.push(c as u32);
        }
        if self.threat_job != ThreatJob::Idle {
            self.threat_breaks.push(c as u32);
        }
        // A breach ends the fenced safe zones it opens; it only joins
        // regions, so no other area changes and none is looked for again.
        if self.safe_area_for.is_some() {
            self.safe_area_for = Some(self.grid.version);
        }
        let w = self.grid.w as isize;
        for o in [-w - 1, -w, -w + 1, -1, 1, w - 1, w, w + 1] {
            let a = self.safe_area.get((c as isize + o) as usize).copied().unwrap_or(NONE);
            if a != NONE {
                self.end_safe_area(a);
            }
        }
    }

    /// Break fence cell `c` as a lost fight would, at any phase (tests and
    /// tools; bypasses the stats). Never write `grid` directly mid-wave.
    #[doc(hidden)]
    pub fn debug_break_fence_cell(&mut self, c: usize) {
        self.break_fence_cell(c);
    }

    fn apply_fence_damage(&mut self) {
        for k in 0..self.fence_touched.len() {
            let c = self.fence_touched[k] as usize;
            let dmg = self.fence_damage[c];
            self.fence_damage[c] = 0.0;
            if self.grid.kind[c] != FENCE && self.grid.kind[c] != GATE {
                continue;
            }
            self.grid.fence_hp[c] -= dmg;
            if self.grid.fence_hp[c] <= 0.0 {
                self.break_fence_cell(c);
                self.stats.fence_cells_broken += 1;
                if self.stats.first_breach_tick.is_none() {
                    self.stats.first_breach_tick = Some(self.tick);
                }
            }
        }
        self.fence_touched.clear();
    }

    // ------------------------------------------------------------- queries

    /// FNV-1a over every simulation array.
    pub fn state_hash(&self) -> u64 {
        let mut h: u64 = 0xcbf2_9ce4_8422_2325;
        let mut eat = |bytes: &[u8]| {
            for &b in bytes {
                h ^= b as u64;
                h = h.wrapping_mul(0x0000_0100_0000_01b3);
            }
        };
        eat(&self.tick.to_le_bytes());
        for a in [&self.x, &self.y, &self.vx, &self.vy] {
            for v in a.iter() {
                eat(&v.to_bits().to_le_bytes());
            }
        }
        eat(&self.state);
        for v in &self.timer {
            eat(&v.to_le_bytes());
        }
        for v in &self.hp {
            eat(&v.to_le_bytes());
        }
        eat(&self.bite_cd);
        eat(&self.grid.kind);
        for v in &self.grid.fence_hp {
            eat(&v.to_bits().to_le_bytes());
        }
        for t in &self.towers {
            eat(&t.building.to_le_bytes());
            eat(&t.cooldown.to_le_bytes());
            eat(&t.shots.to_le_bytes());
        }
        h
    }

    /// What `state_hash` leaves out and a match needs (`Match::state_hash`
    /// eats it): the rest of a running wave depends on it. `state_hash`
    /// itself stays as it was, since the single-wave fixture hash is checked
    /// in every browser. Covers:
    /// - the RNG states (wander, zombie type), `n`, `loss_below`, `fatigue`,
    ///   `runner_chance`, `heavy_chance`, `swimmer_chance` (when above 0), `timeout`, the
    ///   stats counters and the spawn positions and zombie types of the
    ///   agents in play;
    /// - while running (`GamePhase::Running`; in setup every field is
    ///   recomputed at Start, and an ended game never steps again): the
    ///   published chase and flee fields, the swim field while it is on
    ///   (its job shares the chase job's seeds), the shelter field while a
    ///   safe zone has room, the corridor field while a corridor leads to
    ///   one, the alerted flags while any is set, the threat field clamped to
    ///   `threat_limit() + 1` (values above it are never read exactly, and
    ///   the lazy job leaves them unfinished), and for each pending job its
    ///   seeds and the cells broken since it started. A job's result depends
    ///   only on its seeds and the grid of its start tick, which is the live
    ///   grid with those cells put back to `FENCE`, so this is exact without
    ///   the half-built back buffers, the Dijkstra queues or the frozen
    ///   copies (those depend on the work budget and on `eager_fields`, and
    ///   the hash must not). The budgets themselves (`chase_work`,
    ///   `threat_work`, `field_cells`) never change a result.
    ///
    /// Not covered, because nothing reads them in a match or they are
    /// rebuilt every tick: the spatial hash, separation and fence-damage
    /// scratch, `step_mul`, `placements` / `fence_used_m` / budgets of the
    /// single-wave tools, `spawn_counts` / `spawn_weights`, timings and test
    /// counters. Bulk arrays are mixed a word at a time (a u64 per step), so
    /// it costs about as much as `state_hash` at wave-8 size.
    pub fn wave_state_hash(&self) -> u64 {
        let mut h = Words(0xcbf2_9ce4_8422_2325);
        for r in [&self.rng, &self.type_rng] {
            let (a, b) = r.raw_state();
            h.u64(a);
            h.u64(b);
        }
        h.u64(self.runner_chance.to_bits() as u64 | (self.heavy_chance.to_bits() as u64) << 32);
        // Only when on: dry maps and waves before swimmers keep their hashes.
        if self.swimmer_chance > 0.0 {
            h.u64(self.swimmer_chance.to_bits() as u64);
        }
        h.i32s(self.zombie_type[..self.n].iter().map(|&t| t as i32));
        h.u64(self.n as u64);
        h.u64(self.loss_below as u64);
        h.u64(self.fatigue.to_bits() as u64 | (self.timeout as u64) << 32);
        let s = &self.stats;
        for v in [s.civilians, s.infected, s.zombies, s.dead, s.dormant, s.initial_civilians, s.zombies_killed, s.bites, s.fence_cells_broken, s.first_breach_tick.map_or(u32::MAX, |t| t)] {
            h.u64(v as u64);
        }
        h.u64(s.first_breach_tick.is_some() as u64);
        h.f32s(&self.spawn_x[..self.n]);
        h.f32s(&self.spawn_y[..self.n]);
        // Only with slow ground, so hashes of maps without it are unchanged.
        if self.grid.slow_ground.iter().any(|&t| t != 0) {
            h.i32s(self.grid.slow_ground.iter().map(|&t| t as i32));
        }
        // Only once a fence encloses an area, so hashes without one are unchanged.
        if !self.safe_area.is_empty() {
            h.u64(self.safe_area_for.is_some() as u64);
            h.i32s(self.safe_area.iter().map(|&a| a as i32));
        }
        if self.phase != GamePhase::Running {
            h.u64(0);
            return h.0;
        }
        h.u64(1);
        h.i32s(self.chase.iter().copied());
        if self.swimmer_chance > 0.0 {
            h.i32s(self.swim.iter().copied());
        }
        h.i32s(self.flee.iter().copied());
        let top = self.threat_limit().saturating_add(1);
        h.i32s(self.threat.iter().map(|&v| v.min(top)));
        // Only with a safe zone, so hashes without one are unchanged.
        if !self.shelter.is_empty() || self.shelter_for.as_ref().is_some_and(|f| !f.is_empty()) {
            h.u64(self.shelter_for.is_some() as u64);
            h.i32s(self.shelter.iter().copied());
        }
        // Only with a corridor or an alerted civilian, likewise.
        if !self.corridor.is_empty() {
            h.i32s(self.corridor.iter().copied());
        }
        if self.alerted[..self.n].contains(&true) {
            h.i32s(self.alerted[..self.n].iter().map(|&a| a as i32));
        }
        for (pending, seeds, breaks) in [(self.chase_job, &self.chase_dial.seeds, &self.chase_breaks), (self.threat_job != ThreatJob::Idle, &self.threat_dial.seeds, &self.threat_breaks)] {
            h.u64(pending as u64);
            if !pending {
                continue;
            }
            h.u64(seeds.len() as u64);
            h.i32s(seeds.iter().flat_map(|&(c, v)| [c as i32, v]));
            h.u64(breaks.len() as u64);
            h.i32s(breaks.iter().map(|&c| c as i32));
        }
        h.0
    }

    /// Approximate heap bytes held by the sim (agent arrays, hash, fields,
    /// grid). Benchmarks report it; it excludes allocator overhead.
    pub fn memory_bytes(&self) -> usize {
        fn b<T>(v: &Vec<T>) -> usize {
            v.capacity() * std::mem::size_of::<T>()
        }
        let agents = b(&self.x) + b(&self.y) + b(&self.vx) + b(&self.vy) + b(&self.state) + b(&self.timer) + b(&self.hp) + b(&self.zombie_type) + b(&self.bite_cd) + b(&self.slow) + b(&self.step_mul) + b(&self.alerted);
        let agents = agents + b(&self.sep_x) + b(&self.sep_y) + b(&self.spawn_x) + b(&self.spawn_y);
        let hash = b(&self.bucket_start) + b(&self.bucket_civ_end) + b(&self.bucket_fill) + b(&self.agent_ids) + b(&self.agent_bucket) + b(&self.hx) + b(&self.hy) + b(&self.hs);
        let fields = b(&self.chase) + b(&self.threat) + b(&self.flee) + b(&self.chase_next) + b(&self.threat_next) + b(&self.flee_next) + self.chase_dial.memory_bytes() + self.threat_dial.memory_bytes() + self.flee_dial.memory_bytes();
        let fields = fields + b(&self.swim) + b(&self.swim_next) + self.swim_dial.memory_bytes() + b(&self.shelter) + b(&self.corridor) + b(&self.safe_area);
        let fields = fields + b(&self.flee_base) + b(&self.flee_counts) + b(&self.flee_zone) + self.frozen.iter().map(FrozenGrid::bytes).sum::<usize>();
        let fences = b(&self.fence_damage) + b(&self.fence_touched);
        let g = &self.grid;
        let grid = b(&g.kind) + b(&g.building) + b(&g.fence_hp) + b(&g.junk) + b(&g.step_chase) + b(&g.step_flee) + b(&g.step_swim) + g.buildings.iter().map(|bi| b(&bi.polygon) + std::mem::size_of_val(bi)).sum::<usize>();
        agents + hash + fields + fences + grid
    }

    pub fn is_building_cell(&self, i: usize) -> bool {
        self.grid.kind[i] == BUILDING
    }

    pub fn outcome(&self) -> Option<Outcome> {
        match self.phase {
            GamePhase::Ended(o) => Some(o),
            _ => None,
        }
    }

    pub fn survival(&self) -> f32 {
        if self.stats.initial_civilians == 0 {
            return 0.0;
        }
        self.stats.civilians as f32 / self.stats.initial_civilians as f32
    }

    // ------------------------------------------------------------ snapshots

    /// Move the scratch buffers out (fields, field jobs, spatial hash,
    /// separation, fence damage). None of them carries state between ticks
    /// that a fresh field computation doesn't overwrite.
    fn take_scratch(&mut self) -> Scratch {
        use std::mem::take;
        let empty = || Dial::new(0);
        Scratch {
            fields: [take(&mut self.chase), take(&mut self.threat), take(&mut self.flee), take(&mut self.chase_next), take(&mut self.threat_next), take(&mut self.flee_next), take(&mut self.flee_base), take(&mut self.swim), take(&mut self.swim_next)],
            dials: [std::mem::replace(&mut self.chase_dial, empty()), std::mem::replace(&mut self.threat_dial, empty()), std::mem::replace(&mut self.flee_dial, empty()), std::mem::replace(&mut self.swim_dial, empty())],
            u32s: [take(&mut self.flee_counts), take(&mut self.flee_zone), take(&mut self.bucket_start), take(&mut self.bucket_civ_end), take(&mut self.bucket_fill), take(&mut self.agent_ids), take(&mut self.agent_bucket), take(&mut self.fence_touched)],
            f32s: [take(&mut self.hx), take(&mut self.hy), take(&mut self.sep_x), take(&mut self.sep_y), take(&mut self.fence_damage)],
            hs: take(&mut self.hs),
            frozen: take(&mut self.frozen),
        }
    }

    fn put_scratch(&mut self, s: Scratch) {
        let Scratch { fields, dials, u32s, f32s, hs, frozen } = s;
        [self.chase, self.threat, self.flee, self.chase_next, self.threat_next, self.flee_next, self.flee_base, self.swim, self.swim_next] = fields;
        [self.chase_dial, self.threat_dial, self.flee_dial, self.swim_dial] = dials;
        [self.flee_counts, self.flee_zone, self.bucket_start, self.bucket_civ_end, self.bucket_fill, self.agent_ids, self.agent_bucket, self.fence_touched] = u32s;
        [self.hx, self.hy, self.sep_x, self.sep_y, self.fence_damage] = f32s;
        self.hs = hs;
        self.frozen = frozen;
    }

    /// A copy of the persistent state without the scratch buffers (about a
    /// sixth of the memory at wave-8 size). Only valid between ticks while
    /// no field job is needed until the next full recompute (a match prep:
    /// `start` recomputes every field). Restore it with `restore_from`.
    pub(crate) fn snapshot(&mut self) -> Sim {
        let scratch = self.take_scratch();
        let copy = self.clone();
        self.put_scratch(scratch);
        copy
    }

    /// Become `snap` (from `snapshot`), keeping this sim's scratch buffers.
    pub(crate) fn restore_from(&mut self, snap: &Sim) {
        let scratch = self.take_scratch();
        *self = snap.clone();
        self.put_scratch(scratch);
        self.flee_base_version = None;
        self.chase_job = false;
        self.threat_job = ThreatJob::Idle;
        self.chase_src = JobGrid::Live;
        self.threat_src = JobGrid::Live;
        self.chase_breaks.clear();
        self.threat_breaks.clear();
    }

    /// Run to the end of the game (or `max_ticks`), returning the outcome.
    pub fn run_to_end(&mut self) -> Outcome {
        loop {
            self.step();
            if let Some(o) = self.outcome() {
                return o;
            }
        }
    }
}

/// A word-at-a-time FNV-style mix (`h = (h ^ w) * prime`, one u64 per
/// step): each step is a bijection of `h`, so two inputs that differ in one
/// word always hash differently. For `Sim::wave_state_hash`.
struct Words(u64);

impl Words {
    #[inline]
    fn u64(&mut self, w: u64) {
        self.0 = (self.0 ^ w).wrapping_mul(0x0000_0100_0000_01b3);
    }
    /// Two values per word; an odd tail is padded with `u32::MAX`.
    fn i32s(&mut self, v: impl Iterator<Item = i32>) {
        let mut lo: Option<u32> = None;
        for x in v {
            match lo.take() {
                None => lo = Some(x as u32),
                Some(l) => self.u64(l as u64 | (x as u32 as u64) << 32),
            }
        }
        if let Some(l) = lo {
            self.u64(l as u64 | (u32::MAX as u64) << 32);
        }
    }
    fn f32s(&mut self, v: &[f32]) {
        self.u64(v.len() as u64);
        self.i32s(v.iter().map(|x| x.to_bits() as i32));
    }
}

/// Buffers moved aside by `Sim::snapshot` / `restore_from`.
struct Scratch {
    fields: [Vec<i32>; 9],
    dials: [Dial; 4],
    u32s: [Vec<u32>; 8],
    f32s: [Vec<f32>; 5],
    hs: Vec<u8>,
    frozen: [FrozenGrid; 2],
}

/// Zone `a` outranks zone `b` of the same type over one agent: each is
/// (placement index, `damage`, every so many ticks). More damage per tick
/// wins, the older (lower index) on a tie (DECISIONS.md, "Zones don't
/// stack").
fn outranks(a: (usize, u16, u32), b: (usize, u16, u32)) -> bool {
    let (x, y) = (a.1 as u64 * b.2 as u64, b.1 as u64 * a.2 as u64);
    x > y || (x == y && a.0 < b.0)
}

#[inline]
fn clamp_speed(vx: f32, vy: f32, max: f32) -> (f32, f32) {
    let s2 = vx * vx + vy * vy;
    if s2 > max * max {
        let k = max / s2.sqrt();
        (vx * k, vy * k)
    } else {
        (vx, vy)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// An agent deep inside a walled area (farther than the usual 32-cell
    /// search) still ends on a walkable cell (T2 review: a reveal could
    /// leave survivors in walls).
    #[test]
    fn agents_far_inside_walls_are_pushed_out() {
        let level = level::open_field(400.0);
        let mut sim = Sim::new(&level, Config::default_config(), 10, 1);
        let g = &mut sim.grid;
        let (w, h) = (g.w, g.h);
        for cy in 1..h - 1 {
            for cx in 1..w - 1 {
                if cx < w * 3 / 4 {
                    g.kind[cy * w + cx] = crate::grid::WALL;
                }
            }
        }
        g.rebuild_step_masks();
        let far = sim.grid.cell_center((h / 2) * w + w / 8);
        sim.x[0] = far[0];
        sim.y[0] = far[1];
        assert!(sim.nearest_walkable(sim.grid.cell_of(far[0], far[1])).is_none(), "the test needs an agent beyond the 32-cell search");
        sim.push_agents_off_blocked_cells();
        for i in 0..sim.n {
            let c = sim.grid.cell_of(sim.x[i], sim.y[i]);
            assert_eq!(sim.grid.kind[c], WALK, "agent {i}");
        }
        // The nearest one: the first open column, same row.
        assert_eq!(sim.grid.cell_of(sim.x[0], sim.y[0]), (h / 2) * w + w * 3 / 4);
    }

    /// The splash is centred on the target's hash-time position (where the
    /// scan found it), not where it moved to during this tick's integrate.
    #[test]
    fn splash_is_centred_on_the_hash_time_position() {
        let path = format!("{}/../../levels/paris-marais.json", env!("CARGO_MANIFEST_DIR"));
        let level = LevelPack::from_json(&std::fs::read_to_string(path).unwrap()).unwrap();
        let mut cfg = Config::default_config();
        cfg.zombie_speed = 0.0;
        cfg.civilian_wander_speed = 0.0;
        cfg.civilian_flee_speed = 0.0;
        let mut sim = Sim::new(&level, cfg, 40, 31);
        let db = crate::cards::CardDb::default_cards();
        let crate::cards::Effect::Garrison { weapon, .. } = db.get("mortar").unwrap().effect.clone() else { panic!() };
        let w = weapon.weapon(&sim.cfg);
        assert_eq!(w.splash_m, 8.0);
        let [tx, ty] = sim.to_sim(0.0, 0.0);
        sim.towers.push(Tower::garrison(0, tx, ty, w));
        sim.force_zombie(0, tx, ty + 50.0); // the target
        sim.force_zombie(1, tx + 6.0, ty + 50.0); // 6 m from where it was hashed
        sim.force_zombie(2, tx - 12.0, ty + 50.0); // 6 m from where it moves to
        sim.rebuild_hash();
        // The target moves 6 m west between the hash and the towers phase.
        sim.x[0] -= 6.0;
        sim.fire_towers();
        let hp = sim.cfg.zombie_hp - w.damage;
        assert_eq!(sim.towers[0].shots, 1);
        assert_eq!((sim.hp[0], sim.hp[1], sim.hp[2]), (hp, hp, sim.cfg.zombie_hp));
    }
}
