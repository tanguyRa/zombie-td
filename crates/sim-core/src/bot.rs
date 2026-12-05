//! The scripted defence bot: a player that decides prep and mid-wave
//! actions from the match alone. `sim-headless match` plays with it, and
//! every golden-game runner (native, WASM, browser) can share it. No
//! wall clock, no randomness: the same match state gives the same actions.
//!
//! The script, per prep: mulligan a hand with no armament; play armaments
//! (buildings chosen by `pick_towers`), then fortifications as arcs of a
//! circle just inside the previous ring (wave 1: 60% of the core), while
//! supply lasts; keep tactical cards. While the wave runs: every 2 s, play
//! a tactical card on the densest visible group of zombies. After a lost
//! wave: retry with a different building choice and arc start.
//!
//! The bot only produces actions, which a run record stores and a replay
//! reads back, so its trig (fence arcs) is not part of the sim.

use std::collections::BTreeMap;

use crate::cards::{CardKind, Effect, TargetKind};
use crate::match_::{Action, Match, Phase, Target};
use crate::sim::ZOMBIE;

/// Wave ticks between two tactical plays (2 s at 20 Hz). A card is played
/// on the last tick of each period.
pub const TACTICAL_PERIOD_TICKS: u32 = 40;
/// Side of the squares zombies are counted in to find the densest group (m).
pub const HOTSPOT_CELL_M: f32 = 20.0;
/// Start angle of the first fence arc, per attempt (radians), so a retry
/// fences another stretch of the circle.
const ARC_START_PER_ATTEMPT: f32 = 0.37;

/// The scripted defence. Holds the attempt number of the current wave
/// (0 for the first try), which shifts the building choice and the fence
/// arcs on retries.
#[derive(Clone, Debug)]
pub struct DefenceBot {
    attempt: u32,
    tactical: bool,
}

impl Default for DefenceBot {
    fn default() -> Self {
        Self::new()
    }
}

impl DefenceBot {
    pub fn new() -> Self {
        Self { attempt: 0, tactical: true }
    }

    /// A bot that never plays a tactical card (to measure what they add).
    pub fn without_tactical(mut self) -> Self {
        self.tactical = false;
        self
    }

    /// A bot on the given attempt of the current wave (0 = first try).
    pub fn at_attempt(mut self, attempt: u32) -> Self {
        self.attempt = attempt;
        self
    }

    /// The attempt of the current wave (0 = first try).
    pub fn attempt(&self) -> u32 {
        self.attempt
    }

    /// Play the prep: mulligan, armaments, fortifications, then keep
    /// tactical cards (which ends with `KeepCards`). Call in prep, before
    /// `StartWave`. Returns the actions applied, in order.
    pub fn play_prep(&mut self, m: &mut Match) -> Vec<Action> {
        let mut done = Vec::new();
        let mut apply = |m: &mut Match, a: Action| m.apply(a.clone()).map(|()| done.push(a)).is_ok();
        let has_armament = m.hand().iter().any(|c| c.kind == CardKind::Armament);
        if !has_armament && m.mulligan_available() {
            assert!(apply(m, Action::Mulligan), "mulligan offered but refused");
        }
        let wave = m.wave();
        let [cx, cy] = m.center();
        let r = if wave == 1 { 0.6 * m.ring_radius_m(1) } else { m.ring_radius_m(wave - 1) - 4.0 };
        let mut arc = ARC_START_PER_ATTEMPT * self.attempt as f32;
        for kind in [CardKind::Armament, CardKind::Fortification] {
            loop {
                let hand = m.hand();
                let Some(c) = hand.iter().find(|c| c.kind == kind && c.playable) else { break };
                let def = m.cards().get(&c.card).expect("hand card in the card db").clone();
                let target = match (&def.effect, c.target) {
                    (Effect::Garrison { buildings, .. }, _) => Target::Buildings(pick_towers(m, self.attempt, *buildings as usize)),
                    (Effect::Fence { length_m, .. }, TargetKind::Polyline) => {
                        let (pts, end) = fence_arc(m, [cx, cy], r, arc, *length_m);
                        arc = end;
                        Target::Polyline(pts)
                    }
                    _ => break,
                };
                if !apply(m, Action::PlayCard { hand_index: c.hand_index, target }) {
                    break;
                }
            }
        }
        let keep: Vec<u32> = m.hand().iter().filter(|c| c.kind == CardKind::Tactical).map(|c| c.hand_index).take(m.config().match_.hand_keep as usize).collect();
        assert!(apply(m, Action::KeepCards { hand_indices: keep }), "keeping tactical cards refused");
        done
    }

    /// While the wave runs, call before every `step`: on the last tick of
    /// each tactical period, plays a tactical card on the densest group of
    /// zombies. Returns the action applied, if any.
    pub fn play_running(&mut self, m: &mut Match) -> Option<Action> {
        if !self.tactical || m.phase() != Phase::Running || m.wave_tick() % TACTICAL_PERIOD_TICKS != TACTICAL_PERIOD_TICKS - 1 {
            return None;
        }
        let c = m.hand().into_iter().find(|c| c.kind == CardKind::Tactical && c.playable && c.target == TargetKind::Point)?;
        let p = zombie_hotspot(m)?;
        let a = Action::PlayCard { hand_index: c.hand_index, target: Target::Point(p) };
        m.apply(a.clone()).ok().map(|()| a)
    }

    /// After a wave ends: on a win, the next wave; on a loss, a retry while
    /// fewer than `retries` retries were spent on this wave. Returns the
    /// action applied, or `None` when the bot stops (match over, retries
    /// spent, or the wave still running).
    pub fn after_wave(&mut self, m: &mut Match, retries: u32) -> Option<Action> {
        let (a, attempt) = match m.phase() {
            Phase::WaveWon => (Action::NextWave, 0),
            Phase::WaveLost if self.attempt < retries => (Action::RetryWave, self.attempt + 1),
            _ => return None,
        };
        m.apply(a.clone()).expect("next wave or retry refused");
        self.attempt = attempt;
        Some(a)
    }
}

/// Coverage picks: repeatedly the revealed building farthest from every
/// shooter already placed (and the play-area edge counts as covered), so
/// towers spread over the revealed disc. Among buildings at least 10 m²,
/// ties by index.
fn pick_spread(m: &Match, want: usize) -> Vec<u32> {
    let sim = m.sim();
    let taken: Vec<u32> = sim.towers.iter().map(|t| t.building).collect();
    let mut pts: Vec<[f32; 2]> = sim.towers.iter().filter(|t| !t.is_unit()).map(|t| [t.x, t.y]).collect();
    let [cx, cy] = m.center();
    let r = m.radius_m();
    let cands: Vec<(u32, [f32; 2])> = (0..sim.grid.buildings.len() as u32)
        .filter(|&b| {
            let i = &sim.grid.buildings[b as usize];
            i.cell_count > 0 && i.area_m2 >= 10.0 && !taken.contains(&b) && m.wave_of_point(i.centroid[0], i.centroid[1]) <= m.wave()
        })
        .map(|b| (b, sim.grid.buildings[b as usize].centroid))
        .collect();
    let mut out = Vec::new();
    while out.len() < want {
        let score = |p: [f32; 2]| {
            let edge = r - ((p[0] - cx).powi(2) + (p[1] - cy).powi(2)).sqrt();
            pts.iter().map(|q| ((q[0] - p[0]).powi(2) + (q[1] - p[1]).powi(2)).sqrt()).fold(edge.max(0.0) + 25.0, f32::min)
        };
        let best = cands.iter().filter(|(b, _)| !out.contains(b)).map(|&(b, p)| (score(p), b, p)).max_by(|a, b| a.0.partial_cmp(&b.0).unwrap().then(b.1.cmp(&a.1)));
        let Some((_, b, p)) = best else { break };
        out.push(b);
        pts.push(p);
    }
    out
}

/// Towers for this prep. Even attempts: coverage picks (`pick_spread`).
/// Odd attempts cycle through revealed buildings without a garrison:
/// newest ring first, largest first, 50 m apart; the same 80 m apart;
/// largest anywhere; nearest the centre.
fn pick_towers(m: &Match, attempt: u32, want: usize) -> Vec<u32> {
    if attempt % 2 == 0 {
        return pick_spread(m, want);
    }
    let variant = attempt / 2;
    let sim = m.sim();
    let wave = m.wave();
    let taken: Vec<u32> = sim.towers.iter().map(|t| t.building).collect();
    let mut cands: Vec<(u8, f32, u32)> = sim
        .grid
        .buildings
        .iter()
        .enumerate()
        .filter(|(b, info)| info.cell_count > 0 && !taken.contains(&(*b as u32)))
        .map(|(b, info)| (m.wave_of_point(info.centroid[0], info.centroid[1]), info.area_m2 * info.floors, b as u32))
        .filter(|&(w, _, _)| w <= wave)
        .collect();
    let [cx, cy] = m.center();
    let spacing: f32 = if variant % 4 == 1 { 80.0 } else { 50.0 };
    match variant % 4 {
        0 | 1 => cands.sort_by(|a, b| b.0.cmp(&a.0).then(b.1.partial_cmp(&a.1).unwrap()).then(a.2.cmp(&b.2))),
        2 => cands.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap().then(a.2.cmp(&b.2))),
        _ => {
            let d = |b: u32| {
                let c = sim.grid.buildings[b as usize].centroid;
                (c[0] - cx).powi(2) + (c[1] - cy).powi(2)
            };
            cands.sort_by(|a, b| d(a.2).partial_cmp(&d(b.2)).unwrap().then(a.2.cmp(&b.2)))
        }
    }
    let mut out: Vec<u32> = Vec::new();
    let far = |out: &[u32], b: u32| {
        let c = sim.grid.buildings[b as usize].centroid;
        out.iter().chain(taken.iter()).all(|&o| {
            let p = sim.grid.buildings[o as usize].centroid;
            (p[0] - c[0]).powi(2) + (p[1] - c[1]).powi(2) >= spacing * spacing
        })
    };
    for &(_, _, b) in &cands {
        if out.len() < want && far(&out, b) {
            out.push(b);
        }
    }
    for &(_, _, b) in &cands {
        if out.len() < want && !out.contains(&b) {
            out.push(b);
        }
    }
    out
}

/// Points of an arc of the circle (c, r) from angle `a0` (radians) growing
/// in 2° steps while the fence would stay within `limit_m` placed meters.
/// Returns the points and the end angle.
fn fence_arc(m: &Match, c: [f32; 2], r: f32, a0: f32, limit_m: f32) -> (Vec<[f32; 2]>, f32) {
    let at = |a: f32| [c[0] + r * a.cos(), c[1] + r * a.sin()];
    let step = 2.0f32.to_radians();
    let mut pts = vec![at(a0), at(a0 + step)];
    let mut a = a0 + step;
    while a < a0 + std::f32::consts::TAU {
        let next = at(a + step);
        pts.push(next);
        if !matches!(m.fence_length_m(&pts), Ok(l) if l <= limit_m) {
            pts.pop();
            break;
        }
        a += step;
    }
    (pts, a)
}

/// The densest group of zombies: the `HOTSPOT_CELL_M` square holding the
/// most (ties to the lowest cell), at the mean position of its zombies.
fn zombie_hotspot(m: &Match) -> Option<[f32; 2]> {
    let s = m.sim();
    let mut cells: BTreeMap<(i32, i32), (u32, f32, f32)> = BTreeMap::new();
    for i in 0..s.n {
        if s.state[i] == ZOMBIE {
            let e = cells.entry(((s.x[i] / HOTSPOT_CELL_M) as i32, (s.y[i] / HOTSPOT_CELL_M) as i32)).or_insert((0, 0.0, 0.0));
            e.0 += 1;
            e.1 += s.x[i];
            e.2 += s.y[i];
        }
    }
    let (_, &(n, x, y)) = cells.iter().max_by_key(|(k, v)| (v.0, std::cmp::Reverse(**k)))?;
    Some([x / n as f32, y / n as f32])
}
