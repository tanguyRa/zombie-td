//! Every tunable number of the simulation. Loaded from `config.default.json`.

use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Config {
    pub tick_hz: u32,
    pub cell_size_m: f32,
    pub target_population: u32,
    pub outbreak_clusters: u32,
    pub outbreak_radius_m: f32,
    pub outbreak_min_separation_m: f32,
    pub outbreak_min_per_cluster: u32,
    pub infection_delay_ticks: u16,
    pub civilian_wander_speed: f32,
    pub civilian_flee_speed: f32,
    pub zombie_speed: f32,
    pub zombie_hp: u16,
    /// Runner zombies (the other type is the walker: `zombie_speed`,
    /// `zombie_hp`). How many there are is `match.runner_chance`.
    pub runner_speed: f32,
    pub runner_hp: u16,
    /// A slowed zombie (spike strip) moves at this fraction of its speed.
    pub slow_factor: f32,
    /// Heavy zombies: slow, tough, and chew structures at `heavy_fence_dps`.
    /// How many there are is `match.heavy_chance`.
    pub heavy_speed: f32,
    pub heavy_hp: u16,
    /// Swimmer zombies: walkers (`zombie_speed`, `zombie_hp`) that also
    /// cross water, at this speed there. How many there are is
    /// `match.swimmer_chance`.
    pub swim_speed: f32,
    pub bite_radius_m: f32,
    pub bite_cooldown_ticks: u8,
    pub wake_radius_m: f32,
    pub field_interval_ticks: u32,
    pub fence_path_cost: i32,
    pub fence_cell_hp: f32,
    /// Starting HP of an OSM wall cell (and of a gate in one): walls from
    /// OpenStreetMap are fence cells, tougher than the player's.
    pub osm_wall_cell_hp: f32,
    /// Structure damage per second (fences, gates, bait, buildings) of a
    /// walker or runner; a heavy's is `heavy_fence_dps`.
    pub zombie_fence_dps: f32,
    pub heavy_fence_dps: f32,
    /// Speed of everyone (civilians and zombies) on a quarantine zone's
    /// junk cells, as a share of their speed elsewhere (`Grid::junk`).
    pub quarantine_speed_factor: f32,
    /// Speed of units on foot on slow ground (OSM fences, hedges and tree
    /// rows, `Grid::slow_ground`), as a share of their speed elsewhere;
    /// fields charge the matching extra cost to enter it (`slow_costs`).
    pub slow_ground_factor: SlowGroundFactor,
    /// Speed of civilians following an evacuation corridor, as a share of
    /// their flee speed (fatigue does not apply there).
    pub corridor_speed_factor: f32,
    /// A zombie this close to a bait claws at it (`zombie_fence_dps`, a
    /// heavy's `heavy_fence_dps`).
    pub lure_reach_m: f32,
    pub max_game_seconds: u32,

    pub tower_budget: u32,
    pub fence_budget_m: f32,
    pub tower_range_m: f32,
    pub tower_fire_rate: f32,
    pub tower_damage: u16,

    pub grid_margin_m: f32,
    /// A cell whose centre is within this distance of a bridge line is never
    /// water (bridges stay walkable; 4 m gives a 4-cell-wide deck).
    pub bridge_half_width_m: f32,
    pub spawn_radius_m: f32,
    pub hash_bucket_m: f32,
    pub dormant_period_ticks: u32,
    pub wander_turn_chance: f32,
    pub velocity_keep: f32,
    pub flee_multiplier: f32,
    pub flee_threat_cap_m: f32,
    pub zombie_seek_radius_m: f32,
    pub separation_radius_m: f32,
    pub separation_max_neighbors: u32,
    pub separation_max_scan: u32,
    pub kill_flash_seconds: f32,

    /// Playable radius of the last (8th) wave, in meters. The match loop (T2)
    /// grows the rings up to it. Chosen in T1 from the scale benchmarks.
    pub wave8_radius_m: f32,
    /// Most agents a match may hold (every civilian, zombie and corpse of
    /// all waves). Agent arrays are sized for it up front (T2).
    pub max_population: u32,

    /// The 8-wave match (`Match`, T2).
    #[serde(rename = "match")]
    pub match_: MatchConfig,
}

/// Match rules. Every per-wave list has one entry per wave (8).
/// `Config::slow_ground_factor`: one speed factor per slow-ground type.
#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
pub struct SlowGroundFactor {
    pub fence: f32,
    pub hedge: f32,
    pub tree_row: f32,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct MatchConfig {
    /// Playable radius of each wave, in meters from the level centre. The
    /// last entry must equal `wave8_radius_m`. Levels smaller than the wave-8
    /// cap squeeze the rings (see `Match::ring_radii`).
    pub ring_radius_m: Vec<f32>,
    /// Civilians per unit of building weight (area × floors × density by
    /// kind), before difficulty. Tuned so a 1.3 km disc of Marais-like
    /// density holds about `max_population`.
    pub population_multiplier: f32,
    /// A wave is lost when civilians drop below this share of the wave's
    /// starting civilians.
    pub defeat_fraction: f32,
    /// Outbreak clusters per wave.
    pub outbreak_clusters: Vec<u32>,
    /// Of those, clusters placed inside earlier territory (the rest are in
    /// the newly revealed ring). Wave 1 places everything at random.
    pub inner_outbreaks: Vec<u32>,
    /// Cluster size per wave: every civilian within this radius of a seed...
    pub outbreak_radius_m: Vec<f32>,
    /// ...or at least this many (the nearest).
    pub outbreak_min_per_cluster: Vec<u32>,
    /// Chance that a newly turned zombie is a runner, per wave (the rest are
    /// walkers).
    pub runner_chance: Vec<f32>,
    /// Chance that a newly turned zombie is a heavy, per wave.
    pub heavy_chance: Vec<f32>,
    /// Chance that a newly turned zombie is a swimmer, per wave, on a map
    /// with water (0 on a map without: those zombies stay walkers).
    pub swimmer_chance: Vec<f32>,
    /// Civilian speed multiplier by seconds since the wave started:
    /// `[seconds, factor]` points, linear in between, flat before the first
    /// and after the last. Zombies are not affected.
    pub fatigue_curve: Vec<[f32; 2]>,
    /// How far a block's buildings may stick out of its bounds (per axis). A
    /// reveal applies the blocks whose bounds come within its radius + this
    /// margin; a ring is ready once every cell within its radius + this
    /// margin + one cell diagonal is covered, so all of them have arrived
    /// (`match_::ring_band_m`).
    pub block_margin_m: f32,

    // Cards and supply (T3).
    /// Cards drawn at every prep.
    pub hand_draw: u32,
    /// Unplayed cards kept into the next wave (the rest are discarded).
    pub hand_keep: u32,
    /// Supply before wave 1's income.
    pub supply_start: u32,
    /// Supply granted when each wave's prep opens.
    pub supply_base_income: u32,
    /// +1 supply per this many civilians saved in a wave (per wave, paid
    /// into the next wave's prep).
    pub supply_civilians_per_point: Vec<u32>,
    /// Supply cost of the one mulligan per wave.
    pub mulligan_cost: u32,
    /// Supply for each Surplus card discarded unplayed when a prep opens.
    pub surplus_supply: u32,
    /// Repairing a fence or garrison costs `ceil(card cost × this × damaged
    /// share)`.
    pub repair_cost_factor: f32,
    /// Pulling down a structure from an earlier wave refunds
    /// `floor(card cost × this × condition)` (condition: share of hp left).
    pub pull_down_refund: f32,
    /// Ground area (m²) where each size band after the first starts: a
    /// building is small below the first, then medium, large, landmark.
    pub building_band_area_m2: Vec<f32>,
    /// What a building card on a building of each band (small, medium,
    /// large, landmark) scales its stat by (a garrison: its range).
    pub building_band_scale: Vec<f32>,
    /// HP of a building holding a card, by size band (small, medium, large,
    /// landmark). Zombies break its doors down at `zombie_fence_dps` (a heavy
    /// at `heavy_fence_dps`); at 0 it is overrun.
    pub building_hp: Vec<f32>,
    /// People inside a garrisoned building (half run out alive when it is
    /// overrun, the other half turn).
    pub garrison_crew: u32,
    /// Seconds between an overrun and its turned half coming out as zombies.
    pub overrun_turn_s: f32,
    /// The survivors of an overrun leave by doors at least this far from the
    /// breach (meters), so not through the breached wall.
    pub overrun_breach_m: f32,
}

impl MatchConfig {
    pub fn validate(&self, wave8_radius_m: f32) -> Result<(), String> {
        let w = self.ring_radius_m.len();
        if w == 0 {
            return Err("match.ring_radius_m is empty".into());
        }
        for (name, len) in [
            ("outbreak_clusters", self.outbreak_clusters.len()),
            ("inner_outbreaks", self.inner_outbreaks.len()),
            ("outbreak_radius_m", self.outbreak_radius_m.len()),
            ("outbreak_min_per_cluster", self.outbreak_min_per_cluster.len()),
            ("supply_civilians_per_point", self.supply_civilians_per_point.len()),
            ("runner_chance", self.runner_chance.len()),
            ("heavy_chance", self.heavy_chance.len()),
            ("swimmer_chance", self.swimmer_chance.len()),
        ] {
            if len != w {
                return Err(format!("match.{name} has {len} entries, ring_radius_m has {w}"));
            }
        }
        if self.ring_radius_m.windows(2).any(|p| p[1] <= p[0]) || self.ring_radius_m[0] <= 0.0 {
            return Err("match.ring_radius_m must be positive and increasing".into());
        }
        if self.ring_radius_m[w - 1] != wave8_radius_m {
            return Err(format!("match.ring_radius_m ends at {} but wave8_radius_m is {wave8_radius_m}", self.ring_radius_m[w - 1]));
        }
        if self.inner_outbreaks.iter().zip(&self.outbreak_clusters).any(|(i, c)| i > c) {
            return Err("match.inner_outbreaks exceeds outbreak_clusters".into());
        }
        if !(self.block_margin_m >= 0.0) {
            return Err("match.block_margin_m must be >= 0".into());
        }
        if self.supply_civilians_per_point.contains(&0) {
            return Err("match.supply_civilians_per_point must be > 0".into());
        }
        if !(self.repair_cost_factor >= 0.0) || !(0.0..=1.0).contains(&self.pull_down_refund) {
            return Err("match.repair_cost_factor must be >= 0 and pull_down_refund in [0, 1]".into());
        }
        let (areas, scales) = (&self.building_band_area_m2, &self.building_band_scale);
        if areas.len() != 3 || scales.len() != 4 || areas.windows(2).any(|p| p[1] <= p[0]) || !(areas[0] > 0.0) || scales.iter().any(|s| !(*s > 0.0)) {
            return Err("match.building_band_area_m2 must be 3 increasing areas > 0 and building_band_scale 4 factors > 0".into());
        }
        if self.building_hp.len() != 4 || self.building_hp.iter().any(|h| !(*h > 0.0)) || !(self.overrun_turn_s >= 0.0) || !(self.overrun_breach_m >= 0.0) {
            return Err("match.building_hp must be 4 values > 0, overrun_turn_s and overrun_breach_m >= 0".into());
        }
        let odds = self.runner_chance.iter().zip(&self.heavy_chance).zip(&self.swimmer_chance);
        if !odds.into_iter().all(|((r, h), s)| *r >= 0.0 && *h >= 0.0 && *s >= 0.0 && r + h + s <= 1.0) {
            return Err("match.runner_chance, heavy_chance and swimmer_chance must be >= 0 and sum to at most 1".into());
        }
        if self.fatigue_curve.windows(2).any(|p| p[1][0] <= p[0][0]) {
            return Err("match.fatigue_curve times must increase".into());
        }
        Ok(())
    }

    /// Size band (0 small, 1 medium, 2 large, 3 landmark) of a building
    /// with this ground area.
    pub fn building_band(&self, area_m2: f32) -> usize {
        self.building_band_area_m2.iter().filter(|&&a| area_m2 >= a).count()
    }

    /// Fatigue factor `t` seconds into a wave.
    pub fn fatigue_at(&self, t: f32) -> f32 {
        let c = &self.fatigue_curve;
        match c.first() {
            None => 1.0,
            Some(&[t0, f0]) if t <= t0 => f0,
            _ => {
                for p in c.windows(2) {
                    let ([ta, fa], [tb, fb]) = (p[0], p[1]);
                    if t <= tb {
                        return fa + (fb - fa) * ((t - ta) / (tb - ta));
                    }
                }
                c[c.len() - 1][1]
            }
        }
    }
}

/// The repository's `config.default.json`, embedded so tests and the WASM
/// build always have the defaults without touching the file system.
pub const DEFAULT_CONFIG_JSON: &str = include_str!("../../../config.default.json");

impl Config {
    pub fn from_json(s: &str) -> Result<Config, String> {
        serde_json::from_str(s).map_err(|e| format!("config: {e}"))
    }
    pub fn default_config() -> Config {
        Config::from_json(DEFAULT_CONFIG_JSON).expect("config.default.json is valid")
    }
    /// FNV-1a 64 of the config re-serialised as compact JSON (struct field
    /// order, shortest round-trip floats), so formatting and key order of
    /// the file don't matter, only the values. The run record's config hash.
    pub fn content_hash(&self) -> u64 {
        crate::mapsnap::fnv1a64(serde_json::to_string(self).expect("config serialises").as_bytes())
    }
    pub fn dt(&self) -> f32 {
        1.0 / self.tick_hz as f32
    }
    /// Field cost units per meter (a straight step of one cell costs 10).
    pub fn cost_per_m(&self) -> f32 {
        10.0 / self.cell_size_m
    }
    /// Extra field cost of a water cell for a swimmer: a step there takes
    /// `zombie_speed / swim_speed` times as long as on land.
    pub fn swim_water_cost(&self) -> i32 {
        (10.0 * (self.zombie_speed / self.swim_speed - 1.0)).round().max(0.0) as i32
    }
    /// Speed factor per slow-ground type (`grid::SLOW_*`: none, fence,
    /// hedge, tree row).
    pub fn slow_factors(&self) -> [f32; 4] {
        let f = self.slow_ground_factor;
        [1.0, f.fence, f.hedge, f.tree_row]
    }
    /// Extra field cost of entering a slow cell, per type: a straight step
    /// there takes `1 / factor` times as long, so `STRAIGHT × (1/factor −
    /// 1)`, rounded.
    pub fn slow_costs(&self) -> [i32; 4] {
        self.slow_factors().map(|f| (crate::field::STRAIGHT as f32 * (1.0 / f - 1.0)).round().max(0.0) as i32)
    }
    pub fn tower_period_ticks(&self) -> u32 {
        self.period_ticks(self.tower_fire_rate)
    }
    /// Ticks between shots at `rate` shots per second (at least 1).
    pub fn period_ticks(&self, rate: f32) -> u32 {
        ((self.tick_hz as f32 / rate).round() as u32).max(1)
    }
    /// Ticks in `s` seconds, rounded.
    pub fn ticks(&self, s: f32) -> u32 {
        (s * self.tick_hz as f32).round().max(0.0) as u32
    }
    /// The single-wave tower (and the base of the Rifles card).
    pub fn tower_weapon(&self) -> crate::sim::Weapon {
        crate::sim::Weapon { range_m: self.tower_range_m, min_range_m: 0.0, damage: self.tower_damage, period_ticks: self.tower_period_ticks(), splash_m: 0.0, aim: crate::cards::Aim::Nearest }
    }
    pub fn max_ticks(&self) -> u32 {
        self.max_game_seconds * self.tick_hz
    }
}
