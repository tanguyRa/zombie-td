//! Engineer corps repair by fence segment and by building, measured from
//! their building's walls (issue #70, DECISIONS.md "Engineers repair by
//! segment"), on a small made-up map.
mod common;
use sim_core::cards::CardDb;
use sim_core::grid::{GATE, WALK};
use sim_core::level::{self, Building, BuildingKind, LevelPack};
use sim_core::match_::{Action, AppliedBuff, BuffType, BuildingChunk, DebugCardEdit, Match, MatchSetup, Phase, StructureKind, Target};
use sim_core::sim::{CIVILIAN, INFECTED, ZOMBIE};
use sim_core::Config;

/// The default config with rings at 100 and 200 m (two waves), zombies that
/// neither move nor bite.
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
    cfg.zombie_speed = 0.0;
    cfg.bite_radius_m = 0.0;
    cfg
}

fn building(id: u64, [x0, y0, x1, y1]: [f32; 4]) -> Building {
    Building { id, kind: BuildingKind::Residential, floors: 3.0, polygon: vec![[x0, y0], [x1, y0], [x1, y1], [x0, y1]] }
}

/// The engineers' building (0): an 8 m square at the centre, 64 m², the
/// small band: 80 m × 0.75 = 60 m of reach.
const R: f32 = 60.0;

/// A match on an open field holding building 0, `others`, then a block of
/// flats south-west for people to live in, with `need` in its first hand
/// (a card twice: two copies) and 50 supply.
fn dealt(others: &[[f32; 4]], deck: &[(&str, usize)], need: &[&str]) -> Match {
    let cfg = cfg();
    let mut db = CardDb::default_cards();
    let mc = &mut db.deck_rules.max_copies;
    (mc.common, mc.uncommon, mc.rare) = (20, 20, 20);
    let shell = LevelPack { name: "engineers".into(), radius_m: Some(200.0), bounds: None, ..level::open_field(0.0) };
    let mut buildings = vec![building(1, [-4.0, -4.0, 4.0, 4.0])];
    buildings.extend(others.iter().chain(&[[-60.0, -70.0, -30.0, -50.0]]).enumerate().map(|(i, &b)| building(i as u64 + 2, b)));
    let chunk = BuildingChunk { block_id: 1, bounds: [-1000.0, -1000.0, 1000.0, 1000.0], buildings, water: Vec::new(), bridges: Vec::new(), barriers: Vec::new(), gates: Vec::new() };
    let deck: Vec<String> = deck.iter().flat_map(|&(c, n)| std::iter::repeat(c.to_string()).take(n)).collect();
    let mut m = (1..5000)
        .map(|seed| Match::new_streaming_with_cards(&shell, cfg.clone(), db.clone(), MatchSetup::new(seed, &cfg).with_deck(deck.clone()), vec![chunk.clone()]).unwrap())
        .find(|m| need.iter().all(|c| m.hand_ids().iter().filter(|h| *h == c).count() >= need.iter().filter(|n| *n == c).count()))
        .expect("a seed deals every card needed");
    m.debug_edit_cards(DebugCardEdit::Supply(50));
    assert_eq!(m.building_band(0), Some(0));
    m
}

fn play(m: &mut Match, card: &str, target: Target) {
    let i = m.hand().iter().find(|c| c.card == card).unwrap().hand_index;
    m.apply(Action::PlayCard { hand_index: i, target }).unwrap();
}

/// A level-local point in sim coordinates.
fn at(m: &Match, x: f32, y: f32) -> [f32; 2] {
    let o = m.sim().grid.origin;
    [x - o[0], y - o[1]]
}

/// The cells of the fence structures played with `card`.
fn cells_of(m: &Match, card: &str) -> Vec<usize> {
    m.structures()
        .iter()
        .filter(|s| s.card == card)
        .flat_map(|s| match &s.kind {
            StructureKind::Fence { cells, .. } => cells.iter().map(|&c| c as usize).collect(),
            _ => Vec::new(),
        })
        .collect()
}

/// How far cell `c`'s centre is from the engineers' walls.
fn from_walls(m: &Match, c: usize) -> f32 {
    let g = &m.sim().grid;
    let [x, y] = g.cell_center(c);
    level::dist2_to_polygon_edge(x, y, &g.buildings[0].polygon).sqrt()
}

/// Start the wave with one frozen zombie far from everything, so it runs on.
fn start(m: &mut Match) {
    m.apply(Action::StartWave).unwrap();
    let p = at(m, 0.0, -90.0);
    let s = m.debug_sim_mut();
    for i in 0..s.n {
        if s.state[i] == ZOMBIE || s.state[i] == INFECTED {
            s.force_kill(i);
        }
    }
    let i = (0..s.n).find(|&i| s.state[i] == CIVILIAN).unwrap();
    s.force_zombie(i, p[0], p[1]);
}

fn set_hp(m: &mut Match, cells: &[usize], hp: f32) {
    let s = m.debug_sim_mut();
    for &c in cells {
        s.grid.fence_hp[c] = hp;
    }
}

/// One second of the wave (20 ticks).
fn second(m: &mut Match) {
    for _ in 0..20 {
        m.step();
    }
    assert_eq!(m.phase(), Phase::Running);
}

fn hp(m: &Match, c: usize) -> f32 {
    m.sim().grid.fence_hp[c]
}

#[test]
fn a_long_fence_with_only_its_end_in_reach_heals_whole_until_a_breach_splits_it() {
    let mut m = dealt(&[], &[("engineer_corps", 10), ("light_fence", 10)], &["engineer_corps", "light_fence"]);
    play(&mut m, "engineer_corps", Target::Buildings(vec![0]));
    // 59 m east of the engineers' wall, heading north away from it.
    let line = vec![at(&m, 63.0, 4.0), at(&m, 63.0, 74.0)];
    play(&mut m, "light_fence", Target::Polyline(line));
    let fence = cells_of(&m, "light_fence");
    let reached = fence.iter().filter(|&&c| from_walls(&m, c) <= R).count();
    assert!(reached >= 1 && reached * 4 < fence.len(), "only the south end is within reach: {reached} of {}", fence.len());
    assert!(fence.iter().any(|&c| from_walls(&m, c) > R + 25.0), "the north end is far out of reach");
    // What the browser highlights: the placed engineers' cells, and a
    // preview of the same card on the same building.
    let mut sorted = fence.iter().map(|&c| c as u32).collect::<Vec<_>>();
    sorted.sort_unstable();
    assert_eq!(m.repaired_cells(), sorted);
    let mut preview = m.repair_cover(0, 80.0);
    preview.sort_unstable();
    assert_eq!(preview, sorted);
    start(&mut m);
    set_hp(&mut m, &fence, 100.0);
    second(&mut m);
    for &c in &fence {
        assert!((hp(&m, c) - 105.0).abs() < 1e-3, "the whole segment heals 5 HP/s, cell {c} at {:.0} m: {}", from_walls(&m, c), hp(&m, c));
    }
    // A breach in the middle: only the south part, still touching the
    // reach, heals on; the broken cell stays broken.
    let g = &m.sim().grid;
    let y = |c: usize| g.cell_center(c)[1];
    let mut by_y = fence.clone();
    by_y.sort_by(|&a, &b| y(a).total_cmp(&y(b)));
    let mid = by_y[by_y.len() / 2];
    let (south, north): (Vec<usize>, Vec<usize>) = fence.iter().filter(|&&c| c != mid).partition(|&&c| y(c) < y(mid));
    m.debug_sim_mut().debug_break_fence_cell(mid);
    set_hp(&mut m, &south, 100.0);
    set_hp(&mut m, &north, 100.0);
    second(&mut m);
    assert!(south.iter().all(|&c| (hp(&m, c) - 105.0).abs() < 1e-3), "the part in reach heals");
    assert!(north.iter().all(|&c| hp(&m, c) == 100.0), "the part cut off does not");
    assert_eq!((m.sim().grid.kind[mid], hp(&m, mid)), (WALK, 0.0), "broken cells are not restored during a wave");
}

#[test]
fn touching_fences_and_gates_make_one_segment_each_cell_up_to_its_card_hp() {
    let deck = [("engineer_corps", 5), ("light_fence", 5), ("barbed_wire", 5), ("checkpoint", 5)];
    let mut m = dealt(&[], &deck, &["engineer_corps", "light_fence", "barbed_wire", "checkpoint"]);
    play(&mut m, "engineer_corps", Target::Buildings(vec![0]));
    // A light fence whose south end is in reach, barbed wire on from its
    // north end, out of reach, and a gate on the wire.
    let (a, b, gate) = ([at(&m, 63.0, 4.0), at(&m, 63.0, 40.0)], at(&m, 30.0, 74.0), at(&m, 46.5, 57.0));
    play(&mut m, "light_fence", Target::Polyline(a.to_vec()));
    play(&mut m, "barbed_wire", Target::Polyline(vec![a[1], b]));
    play(&mut m, "checkpoint", Target::Points(vec![gate]));
    let wire = cells_of(&m, "barbed_wire");
    let gates = cells_of(&m, "checkpoint");
    assert!(!gates.is_empty() && gates.iter().all(|&c| m.sim().grid.kind[c] == GATE));
    assert!(wire.iter().chain(&gates).all(|&c| from_walls(&m, c) > R), "the wire and the gate are out of reach");
    let all: Vec<usize> = cells_of(&m, "light_fence").into_iter().chain(wire.iter().copied()).chain(gates.iter().copied()).collect();
    start(&mut m);
    set_hp(&mut m, &all, 100.0);
    second(&mut m);
    for &c in &all {
        assert!((hp(&m, c) - 105.0).abs() < 1e-3, "one segment: cell {c} at {:.0} m: {}", from_walls(&m, c), hp(&m, c));
    }
    // Barbed wire cells heal up to 120 HP, the gate's up to 600.
    set_hp(&mut m, &wire, 119.9);
    set_hp(&mut m, &gates, 599.9);
    m.step();
    assert!(wire.iter().all(|&c| hp(&m, c) == 120.0) && gates.iter().all(|&c| hp(&m, c) == 600.0));
}

#[test]
fn a_held_building_with_only_a_corner_in_reach_heals_an_overrun_one_does_not() {
    // `corner`: its corner 58 m from the engineers' corner, its centre 72 m
    // from theirs; `overrun` next door; `far` 64 m away.
    let (corner, overrun, far) = ([45.0, 45.0, 57.0, 57.0], [-30.0, -6.0, -18.0, 6.0], [-80.0, -6.0, -68.0, 6.0]);
    let mut m = dealt(&[corner, overrun, far], &[("engineer_corps", 10), ("rifles", 10)], &["engineer_corps", "rifles"]);
    play(&mut m, "engineer_corps", Target::Buildings(vec![0]));
    play(&mut m, "rifles", Target::Buildings(vec![1, 2, 3]));
    let tower = |m: &Match, b: u32| m.sim().towers.iter().position(|t| t.building == b).unwrap();
    let (tc, to, tf) = (tower(&m, 1), tower(&m, 2), tower(&m, 3));
    start(&mut m);
    let s = m.debug_sim_mut();
    let max = s.towers[tc].max_hp;
    (s.towers[tc].hp, s.towers[to].hp, s.towers[tf].hp) = (max - 100.0, 0.0, max - 100.0);
    second(&mut m);
    let t = &m.sim().towers;
    assert!((t[tc].hp - (max - 95.0)).abs() < 1e-3, "a corner in reach is enough: {}", t[tc].hp);
    assert_eq!(t[to].hp, 0.0, "overrun buildings stay overrun");
    assert_eq!(t[tf].hp, max - 100.0, "out of reach");
}

#[test]
fn two_engineers_on_one_segment_and_one_building_heal_at_one_rate() {
    // A second engineers' building 12 m east of the first, a garrison both
    // reach, and a fence both cover.
    let need = ["engineer_corps", "engineer_corps", "rifles", "light_fence"];
    let mut m = dealt(&[[16.0, -4.0, 24.0, 4.0], [10.0, 20.0, 22.0, 32.0]], &[("engineer_corps", 10), ("rifles", 5), ("light_fence", 5)], &need);
    play(&mut m, "engineer_corps", Target::Buildings(vec![0]));
    play(&mut m, "engineer_corps", Target::Buildings(vec![1]));
    play(&mut m, "rifles", Target::Buildings(vec![2]));
    let line = vec![at(&m, 40.0, -20.0), at(&m, 40.0, -40.0)];
    play(&mut m, "light_fence", Target::Polyline(line));
    let fence = cells_of(&m, "light_fence");
    // One engineer corps applies to the garrison: the older on this tie.
    let older = m.structures()[0].id;
    let repairs: Vec<_> = m.applied_buffs().into_iter().filter(|a| a.buff == BuffType::Repair).collect();
    assert_eq!(repairs, [AppliedBuff { building: 2, structure: older, buff: BuffType::Repair, bonus: 5.0 }]);
    let t = m.sim().towers.iter().position(|t| t.building == 2).unwrap();
    start(&mut m);
    set_hp(&mut m, &fence, 100.0);
    let s = m.debug_sim_mut();
    let max = s.towers[t].max_hp;
    s.towers[t].hp = max - 100.0;
    second(&mut m);
    assert!(fence.iter().all(|&c| (hp(&m, c) - 105.0).abs() < 1e-3), "5 HP/s, not 10: {:?}", fence.iter().map(|&c| hp(&m, c)).collect::<Vec<_>>());
    assert!((m.sim().towers[t].hp - (max - 95.0)).abs() < 1e-3, "5 HP/s, not 10: {}", m.sim().towers[t].hp);
}
