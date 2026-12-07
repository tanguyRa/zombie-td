//! Slow ground (issue #43): OSM fences, hedges and tree rows slow units on
//! foot, cost the fields extra to enter, and stop vehicles (DECISIONS.md,
//! "Slow ground").
mod common;
use sim_core::cards::CardDb;
use sim_core::field::{self, Dial, Mode, INF};
use sim_core::grid::{Grid, BUILDING, FENCE, SLOW_FENCE, SLOW_HEDGE, SLOW_NONE, SLOW_TREE_ROW, WALK};
use sim_core::level::{self, Barrier, BarrierKind, Building, BuildingKind, LevelPack};
use sim_core::match_::{Action, ActionError, BuildingChunk, DebugCardEdit, Match, MatchSetup, Phase, StructureKind, Target};
use sim_core::sim::{CIVILIAN, INFECTED, SOLDIER, ZOMBIE};
use sim_core::Config;

/// The default config with rings at 100 and 200 m (two waves), walkers only.
fn cfg() -> Config {
    let mut cfg = common::cfg();
    let mc = &mut cfg.match_;
    mc.ring_radius_m = vec![100.0, 200.0];
    for v in [&mut mc.outbreak_radius_m, &mut mc.runner_chance, &mut mc.heavy_chance, &mut mc.swimmer_chance] {
        v.truncate(2);
    }
    mc.runner_chance = vec![0.0; 2];
    mc.heavy_chance = vec![0.0; 2];
    mc.swimmer_chance = vec![0.0; 2];
    mc.outbreak_clusters.truncate(2);
    mc.inner_outbreaks.truncate(2);
    mc.outbreak_min_per_cluster.truncate(2);
    mc.supply_civilians_per_point.truncate(2);
    cfg.wave8_radius_m = 200.0;
    cfg.max_population = 5_000;
    cfg
}

/// Zombies that never move nor bite.
fn frozen() -> Config {
    let mut cfg = cfg();
    cfg.zombie_speed = 0.0;
    cfg.bite_radius_m = 0.0;
    cfg
}

fn shell() -> LevelPack {
    LevelPack { name: "slow-ground".into(), radius_m: Some(200.0), bounds: None, ..level::open_field(0.0) }
}

fn chunk(id: u64, bounds: [f32; 4]) -> BuildingChunk {
    BuildingChunk { block_id: id, bounds, buildings: Vec::new(), water: Vec::new(), bridges: Vec::new(), barriers: Vec::new(), gates: Vec::new() }
}

/// One chunk holding the whole map.
fn all() -> BuildingChunk {
    chunk(1, [-1000.0, -1000.0, 1000.0, 1000.0])
}

fn line(kind: BarrierKind, pts: &[[f32; 2]]) -> Barrier {
    Barrier { kind, line: pts.to_vec() }
}

/// A closed square of side `2 × half` around (x, y), as a line.
fn square(x: f32, y: f32, half: f32) -> Vec<[f32; 2]> {
    vec![[x - half, y - half], [x + half, y - half], [x + half, y + half], [x - half, y + half], [x - half, y - half]]
}

fn building(id: u64, [x0, y0, x1, y1]: [f32; 4]) -> Building {
    Building { id, kind: BuildingKind::Residential, floors: 3.0, polygon: vec![[x0, y0], [x1, y0], [x1, y1], [x0, y1]] }
}

/// The cell under a level-local point.
fn cell(g: &Grid, x: f32, y: f32) -> usize {
    g.cell_of(x - g.origin[0], y - g.origin[1])
}

/// A level-local point in sim coordinates (action targets).
fn sim_pt(m: &Match, x: f32, y: f32) -> [f32; 2] {
    let o = m.sim().grid.origin;
    [x - o[0], y - o[1]]
}

/// A match on `chunks` whose deck is 20 copies of `card`, with supply.
fn mono(cfg: &Config, card: &str, chunks: Vec<BuildingChunk>) -> Match {
    let mut db = CardDb::default_cards();
    let mc = &mut db.deck_rules.max_copies;
    (mc.common, mc.uncommon, mc.rare, mc.legendary) = (20, 20, 20, 20);
    db.deck_rules.max_legendaries = 20;
    let setup = MatchSetup::new(5, cfg).with_deck(vec![card.to_string(); 20]);
    let mut m = Match::new_streaming_with_cards(&shell(), cfg.clone(), db, setup, chunks).unwrap();
    m.debug_edit_cards(DebugCardEdit::Supply(100));
    m
}

/// Start the wave with one zombie at level-local `p` and no other.
fn start_with_one_zombie(m: &mut Match, p: [f32; 2]) -> usize {
    m.apply(Action::StartWave).unwrap();
    let [x, y] = sim_pt(m, p[0], p[1]);
    let sim = m.debug_sim_mut();
    for i in 0..sim.n {
        if sim.state[i] == ZOMBIE || sim.state[i] == INFECTED {
            sim.force_kill(i);
        }
    }
    let i = (0..sim.n).find(|&i| sim.state[i] == CIVILIAN).unwrap();
    sim.force_zombie(i, x, y);
    i
}

fn speed(m: &Match, i: usize) -> f32 {
    let s = m.sim();
    (s.vx[i] * s.vx[i] + s.vy[i] * s.vy[i]).sqrt()
}

#[test]
fn slow_ground_is_laid_on_open_ground_inside_its_block_and_ring_slowest_first() {
    let cfg = cfg();
    assert_eq!((cfg.slow_ground_factor.fence, cfg.slow_ground_factor.hedge, cfg.slow_ground_factor.tree_row), (0.5, 0.35, 0.75));
    // STRAIGHT × (1/factor − 1), rounded once.
    assert_eq!(cfg.slow_costs(), [0, 10, 19, 3]);
    let mut west = chunk(1, [-1000.0, -1000.0, 0.0, 1000.0]);
    west.barriers = vec![
        // From ring 2 through a building into the east block.
        line(BarrierKind::Hedge, &[[-150.0, 21.0], [40.0, 21.0]]),
        // Crossing the hedge: the hedge (slower) keeps the shared cell.
        line(BarrierKind::TreeRow, &[[-29.0, 11.0], [-29.0, 31.0]]),
        // The same cells twice: the fence (slower) wins, whatever the order.
        line(BarrierKind::TreeRow, &[[-21.0, -21.0], [-3.0, -21.0]]),
        line(BarrierKind::Fence, &[[-21.0, -21.0], [-3.0, -21.0]]),
        line(BarrierKind::TreeRow, &[[-21.0, -21.0], [-3.0, -21.0]]),
        // A wall across the hedge: the wall wins.
        line(BarrierKind::Wall, &[[-9.0, 15.0], [-9.0, 27.0]]),
    ];
    west.buildings = vec![building(1, [-60.0, 15.0, -40.0, 27.0])];
    let east = chunk(2, [0.0, -1000.0, 1000.0, 1000.0]);
    let mut m = Match::new_streaming(&shell(), cfg.clone(), MatchSetup::new(1, &cfg), vec![west, east]).unwrap();
    let at = |m: &Match, x: f32, y: f32| {
        let g = &m.sim().grid;
        (g.kind[cell(g, x, y)], g.slow_ground[cell(g, x, y)])
    };
    assert_eq!(at(&m, -21.0, 21.0), (WALK, SLOW_HEDGE), "slow ground is open ground");
    assert_eq!(at(&m, -29.0, 21.0), (WALK, SLOW_HEDGE), "the slowest type where lines cross");
    assert_eq!(at(&m, -29.0, 13.0), (WALK, SLOW_TREE_ROW));
    assert_eq!(at(&m, -11.0, -21.0), (WALK, SLOW_FENCE));
    assert_eq!(at(&m, -9.0, 21.0), (FENCE, SLOW_NONE), "a wall wins over slow ground");
    assert_eq!(at(&m, -51.0, 21.0), (BUILDING, SLOW_NONE), "a building wins");
    assert_eq!(at(&m, -1.0, 21.0), (WALK, SLOW_HEDGE), "the block's last cell");
    assert_eq!(at(&m, 1.0, 21.0), (WALK, SLOW_NONE), "the east block's part is not laid by the west block");
    assert_eq!(at(&m, -131.0, 21.0).1, SLOW_NONE, "ring 2 waits for its ring");
    m.apply(Action::StartWave).unwrap();
    let sim = m.debug_sim_mut();
    for i in 0..sim.n {
        if sim.state[i] == ZOMBIE || sim.state[i] == INFECTED {
            sim.force_kill(i);
        }
    }
    m.step();
    assert!(matches!(m.phase(), Phase::WaveWon), "{:?}", m.phase());
    m.apply(Action::NextWave).unwrap();
    assert_eq!(at(&m, -131.0, 21.0), (WALK, SLOW_HEDGE));
    assert_eq!(at(&m, -21.0, 21.0), (WALK, SLOW_HEDGE), "ring 1 untouched");
}

#[test]
fn a_level_pack_lays_its_slow_ground_too() {
    let cfg = cfg();
    let mut lvl = level::open_field(100.0);
    lvl.buildings = vec![building(1, [40.0, 40.0, 60.0, 60.0])];
    lvl.barriers = vec![line(BarrierKind::Hedge, &[[11.0, 51.0], [89.0, 51.0]]), line(BarrierKind::TreeRow, &[[31.0, 41.0], [31.0, 61.0]])];
    let g = Grid::from_level(&lvl, &cfg);
    assert_eq!(g.slow_ground[cell(&g, 21.0, 51.0)], SLOW_HEDGE);
    assert_eq!(g.slow_ground[cell(&g, 31.0, 51.0)], SLOW_HEDGE);
    assert_eq!(g.slow_ground[cell(&g, 31.0, 43.0)], SLOW_TREE_ROW);
    assert_eq!((g.kind[cell(&g, 51.0, 51.0)], g.slow_ground[cell(&g, 51.0, 51.0)]), (BUILDING, SLOW_NONE));
    // A whole-level match lays it at its reveal.
    let mut lvl = lvl.clone();
    (lvl.radius_m, lvl.bounds) = (Some(200.0), None);
    lvl.barriers = vec![line(BarrierKind::Hedge, &[[-31.0, 21.0], [31.0, 21.0]])];
    lvl.buildings = vec![building(1, [-8.0, -8.0, 8.0, 8.0])];
    let m = Match::new(&lvl, cfg.clone(), MatchSetup::new(1, &cfg)).unwrap();
    assert_eq!(m.sim().grid.slow_ground[cell(&m.sim().grid, 1.0, 21.0)], SLOW_HEDGE);
    // And the level's barriers are part of its map hash.
    let bare = LevelPack { barriers: Vec::new(), ..lvl.clone() };
    assert_ne!(sim_core::mapsnap::level_snapshot_hash(&lvl), sim_core::mapsnap::level_snapshot_hash(&bare));
}

/// Hedges on every row of the ring-1 disc: everyone stands on slow ground.
fn hedge_field() -> BuildingChunk {
    let mut c = all();
    c.barriers = (0..100).map(|k| line(BarrierKind::Hedge, &[[-99.0, -99.0 + 2.0 * k as f32], [99.0, -99.0 + 2.0 * k as f32]])).collect();
    c.buildings = towers();
    c
}

/// Four tall blocks round the centre, 20 to 40 m out: a few hundred people.
fn towers() -> Vec<Building> {
    [[-40.0, -40.0], [20.0, -40.0], [-40.0, 20.0], [20.0, 20.0]]
        .iter()
        .enumerate()
        .map(|(k, &[x, y])| Building { floors: 10.0, ..building(k as u64 + 1, [x, y, x + 20.0, y + 20.0]) })
        .collect()
}

/// Civilians and zombies cross slow ground at its factor; on junk too,
/// the two factors multiply.
#[test]
fn civilians_and_zombies_cross_slow_ground_at_its_factor_times_junk() {
    for junk in [false, true] {
        let mut cfg = cfg();
        cfg.bite_radius_m = 0.0;
        // Field costs grow on slow ground and junk: wake everyone anyway,
        // and let the flee field reach them all.
        cfg.wake_radius_m = 10_000.0;
        cfg.flee_threat_cap_m = 2_000.0;
        let mut m = Match::new_streaming(&shell(), cfg.clone(), MatchSetup::new(2, &cfg), vec![hedge_field()]).unwrap();
        if junk {
            let g = &mut m.debug_sim_mut().grid;
            let cells: Vec<u32> = (0..g.kind.len() as u32).filter(|&c| g.kind[c as usize] == WALK).collect();
            g.set_junk(&cells, true);
        }
        let z = start_with_one_zombie(&mut m, [1.0, 1.0]);
        let factor = 0.35 * if junk { cfg.quarantine_speed_factor } else { 1.0 };
        for _ in 0..60 {
            m.step();
        }
        let s = m.sim();
        assert_eq!(s.grid.slow_ground[s.grid.cell_of(s.x[z], s.y[z])], SLOW_HEDGE);
        let zv = cfg.zombie_speed * factor;
        assert!(speed(&m, z) <= zv * 1.001 && speed(&m, z) >= zv * 0.9, "zombie at {} m/s, expected {zv} (junk {junk})", speed(&m, z));
        let flee = cfg.civilian_flee_speed * s.fatigue * factor;
        let civ: Vec<usize> = (0..s.n).filter(|&i| s.state[i] == CIVILIAN).collect();
        assert!(civ.len() > 10);
        let top = civ.iter().map(|&i| speed(&m, i)).fold(0.0f32, f32::max);
        assert!(top <= flee * 1.001 && top >= flee * 0.9, "civilians up to {top} m/s, expected {flee} (junk {junk})");
    }
}

#[test]
fn soldiers_cross_slow_ground_at_its_factor() {
    let mut cfg = frozen();
    // Hunters walk the threat field up to its exact part (`threat_limit`),
    // which slow ground shortens: make it reach.
    cfg.wake_radius_m = 10_000.0;
    let mut m = mono(&cfg, "infantry_squad", vec![hedge_field()]);
    let p = sim_pt(&m, -61.0, 1.0);
    m.apply(Action::PlayCard { hand_index: 0, target: Target::Point(p) }).unwrap();
    start_with_one_zombie(&mut m, [41.0, 1.0]);
    for _ in 0..40 {
        m.step();
    }
    let s = m.sim();
    let soldiers: Vec<usize> = (0..s.n).filter(|&i| s.state[i] == SOLDIER).collect();
    assert_eq!(soldiers.len(), 4);
    let v = 4.0 * 0.35;
    for &i in &soldiers {
        assert!(speed(&m, i) <= v * 1.001 && speed(&m, i) >= v * 0.9, "soldier {i} at {} m/s, expected {v}", speed(&m, i));
    }
}

/// The route down a field from level-local `from` (`field::downhill`), as
/// cells, until the field's bottom.
fn route(g: &Grid, dist: &[i32], from: usize, mode: Mode) -> Vec<usize> {
    let off = field::offsets(g.w);
    let mut out = vec![from];
    let mut c = from;
    while let Some(d) = field::downhill(&g.kind, dist, c, &off, mode) {
        c = (c as isize + off[d]) as usize;
        out.push(c);
    }
    out
}

/// Zombies (chase) and fleeing civilians (flee) go through a short gap in
/// a hedge, and cross it where the nearest gap is far.
#[test]
fn zombies_and_civilians_use_a_nearby_gap_and_cross_a_hedge_without_one() {
    let cfg = cfg();
    for (gap, uses_gap) in [(Some(53.0), true), (Some(89.0), false), (None, false)] {
        let mut lvl = level::open_field(100.0);
        lvl.barriers = match gap {
            Some(x) => vec![line(BarrierKind::Hedge, &[[1.0, 51.0], [x - 2.0, 51.0]]), line(BarrierKind::Hedge, &[[x + 2.0, 51.0], [99.0, 51.0]])],
            None => vec![line(BarrierKind::Hedge, &[[1.0, 51.0], [99.0, 51.0]])],
        };
        let g = Grid::from_level(&lvl, &cfg);
        let (seed, start) = (cell(&g, 49.0, 59.0), cell(&g, 49.0, 43.0));
        for (mode, fence) in [(Mode::Chase, cfg.fence_path_cost), (Mode::Flee, 0)] {
            let mut dist = vec![INF; g.kind.len()];
            Dial::new(cfg.fence_path_cost + 19).run(&g, mode, fence, &mut dist, [(seed as u32, 0)], false);
            assert_eq!(dist, field::brute_force(&g, mode, fence, &[(seed as u32, 0)]));
            let r = route(&g, &dist, start, mode);
            assert_eq!(*r.last().unwrap(), seed);
            let slow = r.iter().filter(|&&c| g.slow_ground[c] != SLOW_NONE).count();
            assert_eq!(slow == 0, uses_gap, "gap {gap:?} {mode:?}: {slow} hedge cells on the way");
        }
    }
}

#[test]
fn a_quarantine_zone_put_down_and_pulled_down_over_a_hedge_leaves_it_slow() {
    let cfg = cfg();
    let mut c = all();
    c.barriers = vec![line(BarrierKind::Hedge, &[[-31.0, 21.0], [31.0, 21.0]])];
    c.buildings = vec![building(1, [-8.0, -8.0, 8.0, 8.0])];
    let mut m = mono(&cfg, "quarantine_zone", vec![c]);
    let hedge: Vec<usize> = {
        let g = &m.sim().grid;
        (0..g.kind.len()).filter(|&c| g.slow_ground[c] == SLOW_HEDGE).collect()
    };
    assert!(hedge.len() >= 30);
    let target = Target::Polyline(vec![sim_pt(&m, -40.0, 21.0), sim_pt(&m, 40.0, 21.0)]);
    m.apply(Action::PlayCard { hand_index: 0, target }).unwrap();
    let id = m.structures()[0].id;
    assert!(matches!(m.structures()[0].kind, StructureKind::Quarantine { .. }));
    assert!(hedge.iter().all(|&c| m.sim().grid.junk[c]), "junk on the hedge");
    m.apply(Action::PullDown { placement_id: id }).unwrap();
    let g = &m.sim().grid;
    assert!(hedge.iter().all(|&c| !g.junk[c] && g.slow_ground[c] == SLOW_HEDGE), "the hedge is still a hedge");
}

#[test]
fn a_fence_built_on_a_hedge_lets_it_slow_again_once_broken() {
    let mut c = all();
    c.barriers = vec![line(BarrierKind::Hedge, &[[-31.0, 21.0], [31.0, 21.0]])];
    c.buildings = vec![building(1, [-8.0, -8.0, 8.0, 8.0])];
    let mut m = mono(&cfg(), "light_fence", vec![c]);
    // Across the whole disc: the zombie north of it must break through.
    let target = Target::Polyline(vec![sim_pt(&m, -99.0, 21.0), sim_pt(&m, 99.0, 21.0)]);
    m.apply(Action::PlayCard { hand_index: 0, target }).unwrap();
    let hedge: Vec<usize> = {
        let g = &m.sim().grid;
        (0..g.kind.len()).filter(|&c| g.slow_ground[c] == SLOW_HEDGE).collect()
    };
    assert!(hedge.iter().all(|&c| m.sim().grid.kind[c] == FENCE), "the fence is built over the hedge");
    start_with_one_zombie(&mut m, [1.0, 31.0]);
    for c in hedge.iter().copied() {
        m.debug_sim_mut().grid.fence_hp[c] = 1.0;
    }
    let mut broken = None;
    for _ in 0..20 * 30 {
        m.step();
        broken = hedge.iter().copied().find(|&c| m.sim().grid.kind[c] == WALK);
        if broken.is_some() {
            break;
        }
    }
    let k = broken.expect("the zombie breaks the fence");
    assert_eq!(m.sim().grid.slow_ground[k], SLOW_HEDGE, "the hedge is back");
}

/// The bus's cell is never slow ground nor a standing wall cell.
fn assert_bus_on_open_road(m: &Match, k: usize, t: u32) {
    let s = m.sim();
    let c = s.grid.cell_of(s.towers[k].x, s.towers[k].y);
    assert_eq!(s.grid.slow_ground[c], SLOW_NONE, "tick {t}: the bus on slow ground");
    assert!(s.grid.kind[c] != FENCE, "tick {t}: the bus on a wall");
}

/// A hedge between the bus and the civilians, open at its east end only;
/// a walled courtyard with a gate on the bus's side: the bus drives round
/// the hedge to the civilians and back, in through the gate.
#[test]
fn an_evac_bus_drives_round_a_hedge_and_in_through_a_gate_in_a_wall() {
    let cfg = frozen();
    let mut c = all();
    c.buildings = vec![Building { floors: 10.0, ..building(1, [-15.0, -85.0, 15.0, -65.0]) }];
    c.barriers = vec![line(BarrierKind::Hedge, &[[-139.0, -41.0], [31.0, -41.0]]), line(BarrierKind::Wall, &square(1.0, 41.0, 16.0))];
    c.gates = vec![[1.0, 25.0]];
    let mut m = mono(&cfg, "evac_bus", vec![c]);
    // Not on the hedge.
    let e = m.apply(Action::PlayCard { hand_index: 0, target: Target::Point(sim_pt(&m, -21.0, -41.0)) }).unwrap_err();
    assert!(matches!(&e, ActionError::Placement { reason } if reason.contains("can't stand on")), "{e}");
    m.apply(Action::PlayCard { hand_index: 0, target: Target::Point(sim_pt(&m, 1.0, -21.0)) }).unwrap();
    let k = m.sim().towers.len() - 1;
    assert!(m.sim().towers[k].is_bus());
    start_with_one_zombie(&mut m, [-71.0, 71.0]);
    m.debug_sim_mut().towers[k].capacity = 3;
    let g = &m.sim().grid;
    let gate = cell(g, 1.0, 25.0);
    assert!(m.sim().in_safe_area(cell(g, 1.0, 41.0)), "the courtyard is a fenced safe zone");
    let (mut loaded, mut unloaded, mut east_of_hedge, mut through_gate) = (false, false, false, false);
    for t in 0..20 * 90 {
        m.step();
        assert_bus_on_open_road(&m, k, t);
        let s = m.sim();
        let tw = &s.towers[k];
        let [x, y] = [tw.x + s.grid.origin[0], tw.y + s.grid.origin[1]];
        east_of_hedge |= x > 31.0 && (y + 41.0).abs() < 4.0;
        through_gate |= s.grid.cell_of(tw.x, tw.y) == gate;
        loaded |= tw.crew == 3;
        if loaded && tw.crew == 0 {
            assert!(s.in_safe_area(s.grid.cell_of(tw.x, tw.y)), "lets them out in the courtyard");
            unloaded = true;
            break;
        }
        assert_eq!(m.phase(), Phase::Running);
    }
    assert!(loaded && unloaded && east_of_hedge && through_gate, "loaded {loaded} unloaded {unloaded} round the hedge {east_of_hedge} through the gate {through_gate}");
}

#[test]
fn an_evac_bus_hemmed_in_by_a_hedge_gives_up_and_waits() {
    let cfg = frozen();
    let mut c = all();
    c.buildings = vec![building(1, [-8.0, -78.0, 8.0, -66.0])];
    c.barriers = vec![line(BarrierKind::Hedge, &square(1.0, -19.0, 10.0))];
    let mut m = mono(&cfg, "evac_bus", vec![c]);
    let p = sim_pt(&m, 1.0, -19.0);
    m.apply(Action::PlayCard { hand_index: 0, target: Target::Point(p) }).unwrap();
    let k = m.sim().towers.len() - 1;
    start_with_one_zombie(&mut m, [-71.0, 71.0]);
    let mut waited = false;
    for _ in 0..200 {
        m.step();
        let tw = &m.sim().towers[k];
        assert_eq!((tw.x, tw.y, tw.crew), (p[0], p[1], 0), "it stays put");
        waited |= tw.cooldown > 0;
    }
    assert!(waited, "it looks again a second later");
}

#[test]
fn an_armored_patrol_route_may_not_cross_a_wall_or_slow_ground() {
    let cfg = frozen();
    let mut c = all();
    c.buildings = vec![building(1, [-8.0, -78.0, 8.0, -66.0])];
    c.barriers = vec![
        line(BarrierKind::Hedge, &[[-41.0, -31.0], [-41.0, 31.0]]),
        line(BarrierKind::TreeRow, &[[-61.0, -31.0], [-61.0, 31.0]]),
        line(BarrierKind::Fence, &[[-81.0, -31.0], [-81.0, 31.0]]),
        line(BarrierKind::Wall, &square(1.0, 41.0, 16.0)),
    ];
    c.gates = vec![[1.0, 25.0]];
    let mut m = mono(&cfg, "armored_patrol", vec![c]);
    for (x, what) in [(-41.0, "hedge"), (-61.0, "tree row"), (-81.0, "fence")] {
        let route = vec![sim_pt(&m, x - 10.0, 1.0), sim_pt(&m, x + 10.0, 1.0)];
        let e = m.apply(Action::PlayCard { hand_index: 0, target: Target::Polyline(route) }).unwrap_err();
        assert!(matches!(&e, ActionError::Placement { reason } if reason.contains("can't drive across a wall, fence, hedge or tree row")), "{what}: {e}");
    }
    // Into the courtyard across its wall: refused; through its gate: fine.
    let wall = vec![sim_pt(&m, 11.0, 11.0), sim_pt(&m, 11.0, 41.0)];
    assert!(matches!(m.apply(Action::PlayCard { hand_index: 0, target: Target::Polyline(wall) }), Err(ActionError::Placement { .. })));
    // The loop closes back along the same line: open ground both ways.
    let open = vec![sim_pt(&m, 21.0, -31.0), sim_pt(&m, 21.0, 11.0)];
    m.apply(Action::PlayCard { hand_index: 0, target: Target::Polyline(open) }).unwrap();
    let gate = vec![sim_pt(&m, 1.0, 11.0), sim_pt(&m, 1.0, 41.0)];
    m.apply(Action::PlayCard { hand_index: 0, target: Target::Polyline(gate) }).unwrap();
}
