//! OSM walls (issue #42): walls from OpenStreetMap are fence cells at
//! `osm_wall_cell_hp`, laid on open ground inside their block when their
//! ring opens, with gates on them as gate cells; everything else follows
//! from the fence-cell rules (DECISIONS.md, "OSM walls").
mod common;
use sim_core::cards::CardDb;
use sim_core::field::{self, Mode, INF};
use sim_core::grid::{Grid, BUILDING, FENCE, GATE, WALK};
use sim_core::level::{self, Barrier, BarrierKind, Building, BuildingKind, LevelPack};
use sim_core::mapsnap;
use sim_core::match_::{Action, BuildingChunk, DebugCardEdit, Match, MatchSetup, Phase, Target};
use sim_core::sim::{CIVILIAN, INFECTED, ZOMBIE};
use sim_core::Config;

/// The default config with rings at 100 and 200 m (two waves).
fn cfg() -> Config {
    let mut cfg = common::cfg();
    let mc = &mut cfg.match_;
    mc.ring_radius_m = vec![100.0, 200.0];
    for v in [&mut mc.outbreak_radius_m, &mut mc.runner_chance, &mut mc.heavy_chance, &mut mc.swimmer_chance] {
        v.truncate(2);
    }
    mc.outbreak_clusters.truncate(2);
    mc.inner_outbreaks.truncate(2);
    mc.outbreak_min_per_cluster.truncate(2);
    mc.supply_civilians_per_point.truncate(2);
    cfg.wave8_radius_m = 200.0;
    cfg.max_population = 5_000;
    cfg
}

fn shell() -> LevelPack {
    LevelPack { name: "osm-walls".into(), radius_m: Some(200.0), bounds: None, ..level::open_field(0.0) }
}

fn chunk(id: u64, bounds: [f32; 4]) -> BuildingChunk {
    BuildingChunk { block_id: id, bounds, buildings: Vec::new(), water: Vec::new(), bridges: Vec::new(), barriers: Vec::new(), gates: Vec::new() }
}

fn wall(line: &[[f32; 2]]) -> Barrier {
    Barrier { kind: BarrierKind::Wall, line: line.to_vec() }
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

fn clear_outbreak(m: &mut Match) {
    let sim = m.debug_sim_mut();
    for i in 0..sim.n {
        if sim.state[i] == ZOMBIE || sim.state[i] == INFECTED {
            sim.force_kill(i);
        }
    }
}

#[test]
fn the_canonical_line_has_barriers_only_when_present() {
    // The same strings as web/test/unit/chunks.test.ts.
    let bare = chunk(5, [0.0, 0.0, 10.0, 10.0]);
    assert_eq!(mapsnap::canonical_chunk(&bare), "[5,[0,0,1000,1000],[]]");
    let mut walled = bare.clone();
    walled.barriers = vec![wall(&[[1.0, 1.0], [2.0, 1.0]]), Barrier { kind: BarrierKind::TreeRow, line: vec![[1.0, 2.0], [2.0, 2.5]] }];
    walled.gates = vec![[1.5, 1.0]];
    assert_eq!(mapsnap::canonical_chunk(&walled), r#"[5,[0,0,1000,1000],[],[],[],[["wall",[100,100,200,100]],["tree_row",[100,200,200,250]]],[150,100]]"#);
    let mut gated = bare.clone();
    gated.gates = walled.gates.clone();
    assert_eq!(mapsnap::canonical_chunk(&gated), "[5,[0,0,1000,1000],[],[],[],[],[150,100]]");
    let mut bridged = walled.clone();
    bridged.bridges = vec![vec![[1.0, 1.5], [2.0, 1.5]]];
    assert_eq!(mapsnap::canonical_chunk(&bridged), r#"[5,[0,0,1000,1000],[],[],[[100,150,200,150]],[["wall",[100,100,200,100]],["tree_row",[100,200,200,250]]],[150,100]]"#);
    // Barriers change the snapshot hash; a chunk without them hashes as before.
    let h = mapsnap::snapshot_hash(std::slice::from_ref(&bare)).unwrap();
    assert_ne!(mapsnap::snapshot_hash(&[walled.clone()]).unwrap(), h);
    // The JSON form leaves them out when empty, and reads them back.
    assert!(!serde_json::to_string(&bare).unwrap().contains("barriers"));
    let back: BuildingChunk = serde_json::from_str(&serde_json::to_string(&walled).unwrap()).unwrap();
    assert_eq!(mapsnap::canonical_chunk(&back), mapsnap::canonical_chunk(&walled));
}

#[test]
fn a_wall_is_tough_fence_cells_on_open_ground_inside_its_block_and_ring() {
    let cfg = cfg();
    assert_eq!(Match::ring_radii(&cfg, 200.0), vec![100.0, 200.0]);
    let mut west = chunk(1, [-1000.0, -1000.0, 0.0, 1000.0]);
    // Along y = 21 from x = -150 (ring 2) through a building to x = 40, in
    // the east block: only the west block's part is laid. A gate on it.
    west.barriers = vec![
        wall(&[[-150.0, 21.0], [40.0, 21.0]]),
        Barrier { kind: BarrierKind::Fence, line: vec![[-60.0, -21.0], [-2.0, -21.0]] },
        Barrier { kind: BarrierKind::Hedge, line: vec![[-60.0, -31.0], [-2.0, -31.0]] },
        Barrier { kind: BarrierKind::TreeRow, line: vec![[-60.0, -41.0], [-2.0, -41.0]] },
    ];
    west.gates = vec![[-21.0, 21.0], [-21.0, -21.0]];
    west.buildings = vec![building(1, [-60.0, 15.0, -40.0, 27.0])];
    let east = chunk(2, [0.0, -1000.0, 1000.0, 1000.0]);
    let mut m = Match::new_streaming(&shell(), cfg.clone(), MatchSetup::new(1, &cfg), vec![west, east]).unwrap();
    let g = &m.sim().grid;
    let at = |g: &Grid, x: f32, y: f32| (g.kind[cell(g, x, y)], g.fence_hp[cell(g, x, y)]);
    assert_eq!(at(g, -11.0, 21.0), (FENCE, 1200.0));
    assert_eq!(cfg.osm_wall_cell_hp, 1200.0);
    assert_eq!(at(g, -21.0, 21.0), (GATE, 1200.0), "a gate on the wall");
    assert_eq!(at(g, -1.0, 21.0), (FENCE, 1200.0), "the block's last cells");
    assert_eq!(at(g, 1.0, 21.0).0, WALK, "the east block's part is not laid by the west block");
    assert_eq!(at(g, -51.0, 21.0).0, BUILDING, "buildings win");
    assert!(m.is_osm_wall(cell(g, -11.0, 21.0)) && !m.is_osm_wall(cell(g, 1.0, 21.0)));
    // Fences, hedges and tree rows stay open ground (slow ground,
    // `slow_ground.rs`), and a gate off a wall does nothing.
    for y in [-21.0, -31.0, -41.0] {
        assert_eq!(at(g, -11.0, y).0, WALK);
        assert_eq!(at(g, -21.0, y).0, WALK);
    }
    // Ring 2's part waits for its ring.
    let far = cell(g, -131.0, 21.0);
    assert!(g.kind[far] != FENCE);
    m.apply(Action::StartWave).unwrap();
    m.step();
    clear_outbreak(&mut m);
    m.step();
    assert!(matches!(m.phase(), Phase::WaveWon), "{:?}", m.phase());
    m.apply(Action::NextWave).unwrap();
    assert_eq!(m.wave(), 2);
    let g = &m.sim().grid;
    assert_eq!((g.kind[far], g.fence_hp[far]), (FENCE, 1200.0));
    assert_eq!(at(g, -11.0, 21.0), (FENCE, 1200.0), "ring 1 untouched");
}

#[test]
fn a_wall_line_in_two_blocks_is_laid_by_each_on_its_side() {
    let cfg = cfg();
    let line = wall(&[[-30.0, 21.0], [30.0, 21.0]]);
    let mut west = chunk(1, [-1000.0, -1000.0, 0.0, 1000.0]);
    let mut east = chunk(2, [0.0, -1000.0, 1000.0, 1000.0]);
    west.barriers = vec![line.clone()];
    east.barriers = vec![line];
    // A gate near the block edge, held by the east block only.
    east.gates = vec![[0.5, 21.0]];
    let m = Match::new_streaming(&shell(), cfg.clone(), MatchSetup::new(1, &cfg), vec![west, east]).unwrap();
    let g = &m.sim().grid;
    let kinds: Vec<u8> = (-29..30).step_by(2).map(|x| g.kind[cell(g, x as f32, 21.0)]).collect();
    assert!(kinds.iter().all(|&k| k == FENCE || k == GATE), "{kinds:?}");
    assert_eq!(kinds.iter().filter(|&&k| k == GATE).count(), 1);
}

/// A closed walled square (40 m) around homes, with nothing else on the map:
/// a fenced safe zone in prep, civilians can't leave, and a zombie outside
/// breaks in.
#[test]
fn a_walled_courtyard_is_a_safe_zone_civilians_cannot_leave_until_zombies_break_in() {
    let mut cfg = cfg();
    cfg.osm_wall_cell_hp = 60.0; // 6 s for one walker, not 2 min
    cfg.wake_radius_m = 10_000.0;
    let mut all = chunk(1, [-1000.0, -1000.0, 1000.0, 1000.0]);
    all.barriers = vec![wall(&square(0.0, 0.0, 20.0))];
    all.buildings = vec![Building { floors: 10.0, ..building(1, [-8.0, -8.0, 8.0, 8.0]) }];
    let mut m = Match::new_streaming(&shell(), cfg.clone(), MatchSetup::new(3, &cfg), vec![all]).unwrap();
    m.step();
    let g = &m.sim().grid;
    let inside = cell(g, 13.0, 13.0);
    let outside = cell(g, 41.0, 1.0);
    assert!(m.sim().in_safe_area(inside), "a fully walled area is a fenced safe zone");
    assert!(!m.sim().in_safe_area(outside));
    // Civilians have no way out; zombies do, through the wall.
    assert_eq!(field::brute_force(g, Mode::Flee, cfg.fence_path_cost, &[(inside as u32, 0)])[outside], INF);
    assert!(field::brute_force(g, Mode::Chase, cfg.fence_path_cost, &[(inside as u32, 0)])[outside] < INF);
    let walls: Vec<usize> = (0..g.kind.len()).filter(|&c| m.is_osm_wall(c)).collect();
    assert!(walls.len() > 70 && walls.iter().all(|&c| g.kind[c] == FENCE));

    m.apply(Action::StartWave).unwrap();
    clear_outbreak(&mut m);
    let in_square = |m: &Match, i: usize| {
        let o = m.sim().grid.origin;
        let (x, y) = (m.sim().x[i] + o[0], m.sim().y[i] + o[1]);
        x.abs() < 20.0 && y.abs() < 20.0
    };
    let civilians: Vec<usize> = (0..m.sim().n).filter(|&i| m.sim().state[i] == CIVILIAN).collect();
    assert!(civilians.len() > 5 && civilians.iter().all(|&i| in_square(&m, i)));
    let z = civilians[0];
    let [ox, oy] = m.sim().grid.origin;
    m.debug_sim_mut().force_zombie(z, 45.0 - ox, 1.0 - oy);
    let mut broke = None;
    for t in 0..2_000 {
        m.step();
        let s = m.sim();
        if let Some(c) = walls.iter().copied().find(|&c| s.grid.kind[c] == WALK) {
            broke = Some((t, c));
            break;
        }
        for &i in &civilians[1..] {
            assert!(s.state[i] != CIVILIAN || in_square(&m, i), "tick {t}: civilian {i} got out through the wall");
        }
    }
    let (t, c) = broke.expect("the zombie broke the wall");
    let s = m.sim();
    assert!(t > 100, "60 HP at 10 HP/s takes 6 s, not one tick ({t})");
    assert_eq!((s.grid.kind[c], s.grid.fence_hp[c]), (WALK, 0.0), "a broken wall cell is open ground");
    assert!(s.stats.fence_cells_broken >= 1);
    assert!(!s.in_safe_area(inside), "breached: no longer safe");
}

#[test]
fn engineers_do_not_repair_walls() {
    let mut cfg = cfg();
    cfg.zombie_speed = 0.0;
    cfg.bite_radius_m = 0.0;
    let mut db = CardDb::default_cards();
    db.deck_rules.max_copies.uncommon = 20;
    let mut all = chunk(1, [-1000.0, -1000.0, 1000.0, 1000.0]);
    all.barriers = vec![wall(&[[-20.0, 21.0], [20.0, 21.0]])];
    all.buildings = vec![building(1, [-8.0, -8.0, 8.0, 8.0])];
    let setup = MatchSetup::new(4, &cfg).with_deck(vec!["engineer_corps".to_string(); 20]);
    let mut m = Match::new_streaming_with_cards(&shell(), cfg.clone(), db, setup, vec![all]).unwrap();
    m.debug_edit_cards(DebugCardEdit::Supply(50));
    m.apply(Action::PlayCard { hand_index: 0, target: Target::Buildings(vec![0]) }).unwrap();
    let c = cell(&m.sim().grid, 1.0, 21.0);
    assert_eq!(m.sim().grid.kind[c], FENCE);
    m.apply(Action::StartWave).unwrap();
    clear_outbreak(&mut m);
    let s = m.debug_sim_mut();
    let i = (0..s.n).find(|&i| s.state[i] == CIVILIAN).unwrap();
    s.force_zombie(i, 150.0, 150.0);
    s.grid.fence_hp[c] = 100.0;
    for _ in 0..40 {
        m.step();
    }
    assert_eq!(m.phase(), Phase::Running);
    assert_eq!(m.sim().grid.fence_hp[c], 100.0, "the engineers repair the player's fences only");
}

#[test]
fn a_chunk_with_a_non_finite_barrier_or_gate_is_refused() {
    let cfg = cfg();
    let mut m = Match::new_streaming(&shell(), cfg.clone(), MatchSetup::new(1, &cfg), vec![chunk(1, [-1000.0, -1000.0, 1000.0, 1000.0])]).unwrap();
    let mut bad = chunk(2, [2000.0, 2000.0, 2100.0, 2100.0]);
    bad.barriers = vec![wall(&[[2000.0, 2000.0], [f32::NAN, 2010.0]])];
    assert!(m.add_buildings(bad).is_err());
    let mut bad = chunk(3, [2000.0, 2000.0, 2100.0, 2100.0]);
    bad.gates = vec![[f32::INFINITY, 2000.0]];
    assert!(m.add_buildings(bad).is_err());
}

/// Issue #44: a level pack's walls and gates are laid by `Grid::from_level`
/// (building > water > wall > slow ground) and by a whole-level match.
#[test]
fn a_level_pack_lays_its_walls_and_gates_too() {
    let cfg = cfg();
    let mut lvl = level::open_field(100.0);
    lvl.buildings = vec![building(1, [40.0, 40.0, 60.0, 60.0])];
    lvl.barriers = vec![wall(&[[11.0, 51.0], [89.0, 51.0]]), Barrier { kind: BarrierKind::Hedge, line: vec![[21.0, 41.0], [21.0, 61.0]] }];
    lvl.gates = vec![[31.0, 51.0]];
    lvl.fences = vec![vec![[71.0, 41.0], [71.0, 61.0]]];
    let g = Grid::from_level(&lvl, &cfg);
    let at = |g: &Grid, x: f32, y: f32| (g.kind[cell(g, x, y)], g.fence_hp[cell(g, x, y)], g.slow_ground[cell(g, x, y)]);
    assert_eq!(at(&g, 15.0, 51.0), (FENCE, cfg.osm_wall_cell_hp, 0));
    assert_eq!(at(&g, 21.0, 51.0), (FENCE, cfg.osm_wall_cell_hp, 0), "a wall wins over a hedge");
    assert_eq!(at(&g, 21.0, 45.0).2, sim_core::grid::SLOW_HEDGE);
    assert_eq!(at(&g, 31.0, 51.0), (GATE, cfg.osm_wall_cell_hp, 0), "a gate on the wall");
    assert_eq!(at(&g, 51.0, 51.0).0, BUILDING, "buildings win");
    assert_eq!(at(&g, 71.0, 51.0), (FENCE, cfg.osm_wall_cell_hp, 0), "a wall wins over a level fence");
    assert_eq!(at(&g, 71.0, 45.0), (FENCE, cfg.fence_cell_hp, 0));
    // A whole-level match lays them at its reveal, gates included.
    let mut lvl = shell();
    lvl.barriers = vec![wall(&[[-31.0, 21.0], [31.0, 21.0]])];
    lvl.gates = vec![[1.0, 21.0]];
    let m = Match::new(&lvl, cfg.clone(), MatchSetup::new(1, &cfg)).unwrap();
    let g = &m.sim().grid;
    assert_eq!(at(g, -11.0, 21.0).0, FENCE);
    assert_eq!(at(g, 1.0, 21.0).0, GATE);
    // And the level's gates are part of its map hash.
    let gateless = LevelPack { gates: Vec::new(), ..lvl.clone() };
    assert_ne!(mapsnap::level_snapshot_hash(&lvl), mapsnap::level_snapshot_hash(&gateless));
    // Its run record carries that hash, so the verifier takes it.
    assert_eq!(sim_core::record::RunRecord::from_match(&m).map.snapshot_hash, mapsnap::level_snapshot_hash(&lvl));
}

/// Issue #44: the committed levels carry OSM obstacles, laid in wave 1's
/// ring. The Marais has walls, gates and slow ground; OSM maps only tree
/// rows within the suburb's 250 m (DECISIONS.md, "Level data").
#[test]
fn the_committed_levels_have_walls_and_slow_ground_in_play() {
    let cfg = common::cfg();
    for (name, walled) in [("paris-marais", true), ("suburb", false)] {
        let lvl = common::level(name);
        assert_eq!(lvl.barriers.iter().any(|b| b.kind == BarrierKind::Wall), walled, "{name}: walls");
        assert_eq!(!lvl.gates.is_empty(), walled, "{name}: gates");
        let m = Match::new(&lvl, cfg.clone(), MatchSetup::new(1, &cfg)).unwrap();
        let g = &m.sim().grid;
        let cells = 0..g.kind.len();
        let walls = cells.clone().filter(|&c| m.is_osm_wall(c) && g.kind[c] == FENCE && g.fence_hp[c] == cfg.osm_wall_cell_hp).count();
        let gates = cells.clone().filter(|&c| m.is_osm_wall(c) && g.kind[c] == GATE).count();
        let slow: Vec<usize> = cells.filter(|&c| g.slow_ground[c] != sim_core::grid::SLOW_NONE).collect();
        assert_eq!(walls > 0 && gates > 0, walled, "{name}: {walls} wall cells, {gates} gate cells in wave 1");
        assert!(!slow.is_empty() && g.slow_factor(slow[0]) < 1.0, "{name}: no slow ground in wave 1");
    }
}
