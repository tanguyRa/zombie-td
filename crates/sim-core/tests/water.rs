//! Water areas (issue #23): rivers, canals and lakes from the map data.
//! Nobody walks on water, bridges stay walkable, fences can't cross water,
//! and a streamed block's water stays inside its block (DECISIONS.md, "Water").
mod common;
use sim_core::field::{self, Mode, INF};
use sim_core::grid::{Grid, WALK, WATER};
use sim_core::level::{self, LevelPack};
use sim_core::mapsnap;
use sim_core::match_::{Action, BuildingChunk, Match, MatchError, MatchSetup, StructureKind, Target};
use sim_core::sim::{ABSENT, RUNNER, ZOMBIE};
use sim_core::Sim;

fn rect(x0: f32, y0: f32, x1: f32, y1: f32) -> Vec<[f32; 2]> {
    vec![[x0, y0], [x1, y0], [x1, y1], [x0, y1]]
}

/// A 6 × 6 grid city (30 m blocks, 12 m streets, 264 m square) with a river
/// filling the street column x 126..138 from edge to edge, and a bridge
/// along the street row y 84..96 when `bridge`.
fn river_city(bridge: bool) -> LevelPack {
    let mut l = level::grid_city(6, 30.0, 12.0, 1);
    l.water = vec![vec![rect(124.0, -10.0, 140.0, 274.0)]];
    if bridge {
        l.bridges = vec![vec![[118.0, 90.0], [146.0, 90.0]]];
    }
    l
}

fn kind_at(g: &Grid, x: f32, y: f32) -> u8 {
    g.kind[g.cell_of(x - g.origin[0], y - g.origin[1])]
}

#[test]
fn water_cells_are_water_and_a_bridge_deck_is_walkable() {
    let g = Grid::from_level(&river_city(true), &common::cfg());
    // Cell centres are at odd meters; the deck is 4 m either side of y = 90.
    assert_eq!(kind_at(&g, 133.0, 31.0), WATER);
    assert_eq!(kind_at(&g, 133.0, 95.0), WATER);
    assert_eq!(kind_at(&g, 133.0, 93.0), WALK);
    assert_eq!(kind_at(&g, 133.0, 89.0), WALK);
    assert_eq!(kind_at(&g, 133.0, 85.0), WATER);
    // Buildings are not drowned (the river polygon overlaps their edge).
    assert_eq!(kind_at(&g, 125.0, 31.0), sim_core::grid::BUILDING);
}

#[test]
fn routes_cross_water_over_bridges_only() {
    let cfg = common::cfg();
    let g = Grid::from_level(&river_city(true), &cfg);
    let cell = |x: f32, y: f32| g.cell_of(x - g.origin[0], y - g.origin[1]);
    let (west, east) = (cell(61.0, 7.0), cell(201.0, 7.0));
    for mode in [Mode::Chase, Mode::Flee] {
        let d = field::brute_force(&g, mode, cfg.fence_path_cost, &[(west as u32, 0)]);
        // Straight across is 70 cells (700); over the bridge it is ~2 × 84 m longer.
        assert!(d[east] < INF && d[east] > 1400, "{mode:?}: {}", d[east]);
        assert!(g.kind.iter().zip(&d).all(|(&k, &v)| k != WATER || v == INF), "{mode:?}: a route enters water");
    }
    // Without the bridge the river cuts the city in two: one side is walled off.
    let g = Grid::from_level(&river_city(false), &cfg);
    assert!(kind_at(&g, 61.0, 7.0) != WALK || kind_at(&g, 201.0, 7.0) != WALK);
}

#[test]
fn an_island_is_not_water() {
    let mut l = level::open_field(100.0);
    l.water = vec![vec![rect(20.0, 20.0, 80.0, 80.0), rect(40.0, 40.0, 60.0, 60.0)]];
    let g = Grid::from_level(&l, &common::cfg());
    assert_eq!(kind_at(&g, 31.0, 31.0), WATER);
    assert_ne!(kind_at(&g, 51.0, 51.0), WATER);
    assert_eq!(kind_at(&g, 11.0, 11.0), WALK);
}

#[test]
fn agents_never_enter_water() {
    agents_stay_out_of_water(0.0);
}

#[test]
fn runners_never_enter_water() {
    agents_stay_out_of_water(1.0);
}

/// Runs the bridged river city 600 ticks with every new zombie a runner
/// at `runner_chance` 1, and checks nobody stands on a water cell.
fn agents_stay_out_of_water(runner_chance: f32) {
    let mut sim = Sim::new(&river_city(true), common::cfg(), 1500, 3);
    sim.runner_chance = runner_chance;
    sim.start();
    let mut runners = false;
    for t in 0..600 {
        sim.step();
        for i in 0..sim.n {
            if sim.state[i] != ABSENT {
                let c = sim.grid.cell_of(sim.x[i], sim.y[i]);
                assert_ne!(sim.grid.kind[c], WATER, "tick {t}: agent {i} in the water at ({}, {})", sim.x[i], sim.y[i]);
                runners |= sim.state[i] == ZOMBIE && sim.zombie_type[i] == RUNNER;
            }
        }
    }
    assert_eq!(runners, runner_chance > 0.0, "runners in play");
}

#[test]
fn a_fence_crossing_water_is_refused() {
    let mut sim = Sim::new(&river_city(true), common::cfg(), 10, 3);
    let (a, b) = (sim.to_sim(118.0, 31.0), sim.to_sim(146.0, 31.0));
    let err = sim.place_fence(&[a, b]).unwrap_err();
    assert!(err.contains("water"), "{err}");
    // On land, next to the river, it is fine.
    let (a, b) = (sim.to_sim(100.0, 7.0), sim.to_sim(120.0, 7.0));
    sim.place_fence(&[a, b]).unwrap();
}

#[test]
fn a_whole_level_match_has_its_water() {
    let cfg = common::cfg();
    let m = Match::new(&river_city(true), cfg.clone(), MatchSetup::new(1, &cfg)).unwrap();
    // Wave 1's disc on this small level is 15 m around the centre (132, 132).
    let g = &m.sim().grid;
    assert_eq!(kind_at(g, 133.0, 121.0), WATER);
    assert_eq!(kind_at(g, 121.0, 133.0), WALK);
}

fn shell() -> LevelPack {
    LevelPack { name: "water-shell".into(), radius_m: Some(200.0), bounds: None, ..level::open_field(0.0) }
}

fn chunk(id: u64, bounds: [f32; 4]) -> BuildingChunk {
    BuildingChunk { block_id: id, bounds, buildings: Vec::new(), water: Vec::new(), bridges: Vec::new() }
}

#[test]
fn a_streamed_block_applies_its_water_inside_its_bounds_only() {
    let cfg = common::cfg();
    let mut west = chunk(1, [-1000.0, -1000.0, 0.0, 1000.0]);
    // The area reaches 30 m into the east block: that part is not applied.
    west.water = vec![vec![rect(-30.0, -60.0, 30.0, 60.0)]];
    let east = chunk(2, [0.0, -1000.0, 1000.0, 1000.0]);
    let m = Match::new_streaming(&shell(), cfg.clone(), MatchSetup::new(1, &cfg), vec![west, east]).unwrap();
    let g = &m.sim().grid;
    assert_eq!(kind_at(g, -11.0, 1.0), WATER);
    assert_eq!(kind_at(g, 11.0, 1.0), WALK);
}

#[test]
fn a_streamed_shell_carries_no_water() {
    let cfg = common::cfg();
    let mut s = shell();
    s.water = vec![vec![rect(-30.0, -60.0, 30.0, 60.0)]];
    let r = Match::new_streaming(&s, cfg.clone(), MatchSetup::new(1, &cfg), vec![chunk(1, [-1000.0, -1000.0, 1000.0, 1000.0])]);
    assert!(matches!(r, Err(MatchError::LevelHasBuildings)));
}

#[test]
fn water_enters_the_map_snapshot_hash_only_when_present() {
    let dry = chunk(5, [0.0, 0.0, 10.0, 10.0]);
    assert_eq!(mapsnap::canonical_chunk(&dry), "[5,[0,0,1000,1000],[]]");
    let mut wet = dry.clone();
    wet.water = vec![vec![rect(1.0, 1.0, 2.0, 2.0)]];
    wet.bridges = vec![vec![[1.0, 1.5], [2.0, 1.5]]];
    assert_eq!(mapsnap::canonical_chunk(&wet), "[5,[0,0,1000,1000],[],[[[100,100,200,100,200,200,100,200]]],[[100,150,200,150]]]");
    let mut bridged = dry.clone();
    bridged.bridges = wet.bridges.clone();
    assert_eq!(mapsnap::canonical_chunk(&bridged), "[5,[0,0,1000,1000],[],[],[[100,150,200,150]]]");
    // A whole level's water counts too.
    let l = river_city(true);
    let dry_level = LevelPack { water: Vec::new(), bridges: Vec::new(), ..l.clone() };
    assert_ne!(mapsnap::level_snapshot_hash(&l), mapsnap::level_snapshot_hash(&dry_level));
}

#[test]
fn a_level_record_hashes_its_water_and_bridges() {
    use sim_core::record::{replay, ReplayMap, RunRecord, VerifyError};
    let cfg = common::cfg();
    let l = river_city(true);
    let m = Match::new(&l, cfg.clone(), MatchSetup::new(1, &cfg)).unwrap();
    let rec = RunRecord::from_match(&m);
    assert_eq!(rec.map.snapshot_hash, mapsnap::level_snapshot_hash(&l));
    // The same level without its river, or with it moved, fails on the map.
    let dry = LevelPack { water: Vec::new(), bridges: Vec::new(), ..l.clone() };
    let mut moved = l.clone();
    moved.water = vec![vec![rect(82.0, -10.0, 98.0, 274.0)]];
    for other in [&dry, &moved] {
        assert!(matches!(replay(&rec, ReplayMap::Level(other)), Err(VerifyError::MapHash { .. })));
    }
}

#[test]
fn a_quarantine_zone_puts_no_junk_on_water() {
    let cfg = common::cfg();
    let mut db = sim_core::cards::CardDb::default_cards();
    db.deck_rules.max_copies.uncommon = 20;
    let setup = MatchSetup::new(1, &cfg).with_deck(vec!["quarantine_zone".into(); 20]);
    let mut m = Match::new_with_cards(&river_city(true), cfg, db, setup).unwrap();
    let play = |m: &mut Match, a: [f32; 2], b: [f32; 2]| {
        let (a, b) = (m.sim().to_sim(a[0], a[1]), m.sim().to_sim(b[0], b[1]));
        m.apply(Action::PlayCard { hand_index: 0, target: Target::Polyline(vec![a, b]) })
    };
    // Across the river: refused like a fence.
    let err = play(&mut m, [120.0, 132.0], [144.0, 132.0]).unwrap_err();
    assert!(err.to_string().contains("water"), "{err}");
    // Up to the bank (wave 1 opens 15 m around the centre, 132, 132): its 6 m band reaches into the river, its junk does not.
    play(&mut m, [119.0, 132.0], [123.0, 132.0]).unwrap();
    let StructureKind::Quarantine { cells, .. } = &m.structures()[0].kind else { panic!() };
    let g = &m.sim().grid;
    assert!(!cells.is_empty() && cells.iter().all(|&c| g.kind[c as usize] == WALK));
    assert!(g.kind.iter().zip(&g.junk).all(|(&k, &j)| !j || k != WATER), "junk on water");
    let band = g.cells_near_polyline(&[m.sim().to_sim(119.0, 132.0), m.sim().to_sim(123.0, 132.0)], 3.0);
    assert!(band.iter().any(|&c| g.kind[c] == WATER), "the band touches the river");
}

#[test]
fn a_gate_goes_on_a_fence_never_on_water() {
    let cfg = common::cfg();
    let mut db = sim_core::cards::CardDb::default_cards();
    db.deck_rules.max_copies.common = 20;
    let deck: Vec<String> = ["light_fence", "checkpoint"].iter().flat_map(|c| vec![c.to_string(); 10]).collect();
    let mut m = Match::new_with_cards(&river_city(true), cfg.clone(), db, MatchSetup::new(1, &cfg).with_deck(deck)).unwrap();
    while !(m.hand_ids().contains(&"light_fence") && m.hand_ids().contains(&"checkpoint")) {
        m.apply(Action::Mulligan).unwrap();
    }
    let at = |m: &Match, x: f32, y: f32| m.sim().to_sim(x, y);
    let index = |m: &Match, card: &str| m.hand_ids().iter().position(|&c| c == card).unwrap() as u32;
    // A fence along the west bank, across the street row by the river.
    let line = vec![at(&m, 121.0, 127.0), at(&m, 121.0, 137.0)];
    m.apply(Action::PlayCard { hand_index: index(&m, "light_fence"), target: Target::Polyline(line) }).unwrap();
    // A gate in the river: refused, no fence there.
    assert_eq!(kind_at(&m.sim().grid, 131.0, 132.0), WATER);
    let k = index(&m, "checkpoint");
    let err = m.apply(Action::PlayCard { hand_index: k, target: Target::Points(vec![at(&m, 131.0, 132.0)]) }).unwrap_err();
    assert!(err.to_string().contains("fence"), "{err}");
    m.apply(Action::PlayCard { hand_index: k, target: Target::Points(vec![at(&m, 121.0, 132.0)]) }).unwrap();
    let StructureKind::Fence { cells, gate: true, .. } = &m.structures()[1].kind else { panic!() };
    let g = &m.sim().grid;
    assert!(!cells.is_empty() && cells.iter().all(|&c| g.kind[c as usize] == sim_core::grid::GATE));
}

/// A match on the bridged river city whose deck is 20 copies of `card`.
fn trap_match(card: &str) -> Match {
    let cfg = common::cfg();
    let mut db = sim_core::cards::CardDb::default_cards();
    (db.deck_rules.max_copies.common, db.deck_rules.max_copies.uncommon) = (20, 20);
    Match::new_with_cards(&river_city(true), cfg.clone(), db, MatchSetup::new(1, &cfg).with_deck(vec![card.into(); 20])).unwrap()
}

#[test]
fn a_spike_strip_crossing_water_is_refused_and_lies_on_land_only() {
    let mut m = trap_match("spike_strip");
    let play = |m: &mut Match, a: [f32; 2], b: [f32; 2]| {
        let (a, b) = (m.sim().to_sim(a[0], a[1]), m.sim().to_sim(b[0], b[1]));
        m.apply(Action::PlayCard { hand_index: 0, target: Target::Polyline(vec![a, b]) })
    };
    let err = play(&mut m, [120.0, 132.0], [144.0, 132.0]).unwrap_err();
    assert!(err.to_string().contains("water"), "{err}");
    assert!(m.sim().spikes.is_empty());
    // Up to the bank: spikes on the open ground only.
    play(&mut m, [112.0, 132.0], [123.0, 132.0]).unwrap();
    let g = &m.sim().grid;
    assert!(m.sim().spikes[0].cells.iter().all(|&c| g.kind[c as usize] == WALK));
}

#[test]
fn mines_aimed_at_water_land_on_open_ground() {
    let mut m = trap_match("landmines");
    // The river's middle, inside wave 1's revealed disc (15 m around 132, 132).
    assert_eq!(kind_at(&m.sim().grid, 131.0, 132.0), WATER);
    let p = m.sim().to_sim(131.0, 132.0);
    m.apply(Action::PlayCard { hand_index: 0, target: Target::Point(p) }).unwrap();
    let sim = m.sim();
    assert_eq!(sim.mines.len(), 3);
    assert!(sim.mines.iter().all(|k| sim.grid.kind[sim.grid.cell_of(k.x, k.y)] == WALK), "a mine in the water");
}
