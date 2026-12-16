//! T3: cards, deck rules, hand / deck / discard, supply, card effects,
//! upkeep (repair, pull down), retries with cards.
mod common;
use sim_core::cards::{CardDb, CardKind, DeckError, Effect, Keyword, Rarity, TargetKind, STARTER_DECK};
use sim_core::grid::{FENCE, GATE, WALK, WALL};
use sim_core::level::{self, LevelPack};
use sim_core::match_::{Action, ActionError, AppliedBuff, BuffType, DebugCardEdit, Match, MatchError, MatchSetup, Phase, StructureKind, TakenCell, Target};
use sim_core::sim::{AreaEffect, FuelDitch, GasTrap, Mine, Sim, SpikeStrip, Tower, ABSENT, HEAVY, INFECTED, RUNNER, SHELTERED, SOLDIER, ZOMBIE};
use sim_core::Config;

fn marais() -> LevelPack {
    common::level("paris-marais")
}

fn ids(list: &[(&str, usize)]) -> Vec<String> {
    list.iter().flat_map(|&(c, n)| std::iter::repeat(c.to_string()).take(n)).collect()
}

/// The embedded cards with every copy limit lifted (test decks of one card).
fn relaxed() -> CardDb {
    let mut db = CardDb::default_cards();
    let mc = &mut db.deck_rules.max_copies;
    (mc.common, mc.uncommon, mc.rare, mc.legendary) = (20, 20, 20, 20);
    db.deck_rules.max_legendaries = 20;
    db
}

fn match_with(cfg: Config, deck: Vec<String>, seed: u64) -> Match {
    match_on(&marais(), cfg, deck, seed)
}

fn match_on(level: &LevelPack, cfg: Config, deck: Vec<String>, seed: u64) -> Match {
    let setup = MatchSetup::new(seed, &cfg).with_deck(deck);
    Match::new_with_cards(level, cfg, relaxed(), setup).unwrap()
}

/// The Marais without its OSM walls (#44): the courtyards they close are
/// fenced safe zones, which the safe-zone tests' fields leave out.
fn marais_without_walls() -> LevelPack {
    let mut l = marais();
    l.barriers.retain(|b| b.kind != sim_core::level::BarrierKind::Wall);
    l.gates.clear();
    l
}

/// A match whose deck is 20 copies of `card`.
fn mono(card: &str, seed: u64) -> Match {
    match_with(common::cfg(), vec![card.to_string(); 20], seed)
}

fn starter(seed: u64) -> Match {
    let cfg = common::cfg();
    let setup = MatchSetup::new(seed, &cfg);
    Match::new(&marais(), cfg, setup).unwrap()
}

fn clear_outbreak(m: &mut Match) {
    let sim = m.debug_sim_mut();
    for i in 0..sim.n {
        if sim.state[i] == ZOMBIE || sim.state[i] == INFECTED {
            sim.force_kill(i);
        }
    }
}

/// Start, run `ticks`, clear the outbreak: the next tick wins.
fn fast_win(m: &mut Match, ticks: u32) {
    m.apply(Action::StartWave).unwrap();
    for _ in 0..ticks {
        m.step();
    }
    clear_outbreak(m);
    m.step();
    assert!(matches!(m.phase(), Phase::WaveWon | Phase::MatchWon), "{:?}", m.phase());
}

/// The first `n` revealed buildings without a garrison.
fn free_buildings(m: &Match, n: usize) -> Vec<u32> {
    let sim = m.sim();
    (0..sim.grid.buildings.len() as u32)
        .filter(|&b| {
            let i = &sim.grid.buildings[b as usize];
            i.cell_count > 0 && m.wave_of_point(i.centroid[0], i.centroid[1]) <= m.wave() && !sim.towers.iter().any(|t| t.building == b)
        })
        .take(n)
        .collect()
}

fn hand_index_of(m: &Match, card: &str) -> u32 {
    m.hand().iter().find(|c| c.card == card).unwrap_or_else(|| panic!("{card} not in hand {:?}", m.hand_ids())).hand_index
}

/// Every card id in hand + deck + discard, sorted (conservation checks).
fn all_cards(m: &Match) -> Vec<String> {
    let mut v: Vec<String> = m.hand_ids().iter().chain(m.debug_deck_ids().iter()).chain(m.discard_ids().iter()).map(|s| s.to_string()).collect();
    v.sort();
    v
}

// ------------------------------------------------------------------ data

#[test]
fn cards_json_has_the_v1_cards() {
    let db = CardDb::default_cards();
    let get = |id: &str| db.get(id).unwrap_or_else(|| panic!("missing {id}"));
    assert!(matches!(get("light_fence").effect, Effect::Fence { length_m, .. } if length_m == 400.0));
    assert!(matches!(get("heavy_stockade").effect, Effect::Fence { length_m, .. } if length_m == 100.0));
    let (Effect::Fence { cell_hp: light, .. }, Effect::Fence { cell_hp: heavy, .. }) = (&get("light_fence").effect, &get("heavy_stockade").effect) else { panic!() };
    assert_eq!(*light, common::cfg().fence_cell_hp, "light fence = today's fence");
    assert!(*heavy >= 5.0 * light, "stockade is very resistant");
    let cfg = common::cfg();
    match &get("rifles").effect {
        Effect::Garrison { buildings: 3, weapon } => assert_eq!(weapon.weapon(&cfg), cfg.tower_weapon(), "rifles = today's tower"),
        e => panic!("{e:?}"),
    }
    match &get("mortar").effect {
        Effect::Garrison { buildings: 2, weapon } => {
            assert!(weapon.splash_m > 0.0 && weapon.min_range_m > 0.0 && weapon.fire_rate < cfg.tower_fire_rate);
        }
        e => panic!("{e:?}"),
    }
    assert!(matches!(get("paratrooper").effect, Effect::Unit { delay_s, .. } if delay_s == 10.0));
    assert_eq!(get("paratrooper").kind, CardKind::Tactical);
    for id in ["sniper_nest", "napalm", "concrete_barriers"] {
        assert_eq!(get(id).rarity, Rarity::Rare, "{id}");
    }
    for id in ["airstrike", "armored_patrol"] {
        assert_eq!(get(id).rarity, Rarity::Legendary, "{id}");
    }
    // Troops: played in prep; the armored patrol replaced the convoy.
    assert!(db.get("armored_convoy").is_none());
    assert!(matches!(get("armored_patrol").effect.target_kind(), TargetKind::Polyline));
    for (id, rarity, cost, units) in [("police_patrol", Rarity::Common, 2, 2), ("infantry_squad", Rarity::Uncommon, 4, 4), ("escort_team", Rarity::Uncommon, 3, 3), ("armored_patrol", Rarity::Legendary, 6, 1)] {
        let c = get(id);
        assert_eq!((c.kind, c.rarity, c.cost), (CardKind::Troop, rarity, cost), "{id}");
        assert!(matches!(c.effect, Effect::Troop { units: u, .. } if u == units), "{id}");
    }
    // The starter deck: 20 commons and uncommons, legal.
    let s = db.starter_deck(STARTER_DECK).unwrap();
    assert_eq!(s.name, "Civil Defence Issue");
    let deck = db.starter_deck_ids();
    assert_eq!(deck.len(), 20);
    assert!(deck.iter().all(|c| matches!(db.get(c).unwrap().rarity, Rarity::Common | Rarity::Uncommon)));
    assert_eq!(db.validate_deck(&deck), Ok(()));
    assert_eq!(sim_core::validate_deck(&deck), Ok(()));
    // Bad files are refused.
    let bad = sim_core::cards::DEFAULT_CARDS_JSON.replace("\"kind\": \"tactical\", \"cost\": 2", "\"kind\": \"armament\", \"cost\": 2");
    assert!(CardDb::from_json(&bad).unwrap_err().contains("paratrooper"));
}

#[test]
fn deck_rules_are_enforced_with_clear_errors() {
    let db = CardDb::default_cards();
    let base = db.starter_deck_ids();
    // Size.
    let short = base[..19].to_vec();
    assert_eq!(db.validate_deck(&short), Err(vec![DeckError::WrongSize { size: 19, expected: 20 }]));
    let mut long = base.clone();
    long.push("sniper_nest".into());
    assert_eq!(db.validate_deck(&long), Err(vec![DeckError::WrongSize { size: 21, expected: 20 }]));
    // Unknown card.
    let mut unknown = base.clone();
    unknown[0] = "laser_cannon".into();
    assert!(db.validate_deck(&unknown).unwrap_err().contains(&DeckError::UnknownCard { card: "laser_cannon".into() }));
    // Copies: 3 commons ok, 4 not; 2 uncommons ok, 3 not; 1 rare ok, 2 not.
    let rest = |n: usize| ids(&[("rifles", 3), ("hunting_rifles", 3), ("militia", 3), ("light_fence", 3), ("barbed_wire", 3), ("grenades", 3), ("machine_gun_nest", 2)])[..n].to_vec();
    let with = |extra: &[(&str, usize)]| {
        let e = ids(extra);
        let mut d = rest(20 - e.len());
        d.extend(e);
        d
    };
    assert_eq!(db.validate_deck(&rest(18).into_iter().chain(ids(&[("mortar", 2)])).collect::<Vec<_>>()), Ok(()));
    let four_rifles: Vec<String> = ids(&[("rifles", 4)]).into_iter().chain(rest(19)[3..].iter().cloned()).collect();
    assert_eq!(four_rifles.len(), 20);
    assert_eq!(db.validate_deck(&four_rifles), Err(vec![DeckError::TooManyCopies { card: "rifles".into(), rarity: Rarity::Common, copies: 4, max: 3 }]));
    assert_eq!(db.validate_deck(&with(&[("mortar", 3)])), Err(vec![DeckError::TooManyCopies { card: "mortar".into(), rarity: Rarity::Uncommon, copies: 3, max: 2 }]));
    assert_eq!(db.validate_deck(&with(&[("sniper_nest", 1), ("napalm", 1)])), Ok(()));
    assert_eq!(db.validate_deck(&with(&[("sniper_nest", 2)])), Err(vec![DeckError::TooManyCopies { card: "sniper_nest".into(), rarity: Rarity::Rare, copies: 2, max: 1 }]));
    // Legendaries: 1 copy each, at most 2 per deck.
    assert_eq!(db.validate_deck(&with(&[("airstrike", 1), ("armored_patrol", 1)])), Ok(()));
    assert_eq!(
        db.validate_deck(&with(&[("airstrike", 2)])),
        Err(vec![DeckError::TooManyCopies { card: "airstrike".into(), rarity: Rarity::Legendary, copies: 2, max: 1 }])
    );
    let mut three = db.clone();
    three.cards.push(sim_core::cards::CardDef { id: "orbital".into(), name: "Orbital".into(), ..three.get("airstrike").unwrap().clone() });
    assert_eq!(three.validate_deck(&with(&[("airstrike", 1), ("armored_patrol", 1), ("orbital", 1)])), Err(vec![DeckError::TooManyLegendaries { count: 3, max: 2 }]));
    // Every problem is reported, with readable messages.
    let mut many = with(&[("airstrike", 2), ("sniper_nest", 2)]);
    many.push("rifles".into());
    let errs = db.validate_deck(&many).unwrap_err();
    assert_eq!(errs.len(), 4, "size, rifles, airstrike, sniper: {errs:?}");
    assert!(errs.contains(&DeckError::TooManyCopies { card: "rifles".into(), rarity: Rarity::Common, copies: 4, max: 3 }));
    assert!(errs.iter().any(|e| e.to_string().contains("at most 1 of a legendary card")), "{errs:?}");
    assert!(errs[0].to_string().contains("exactly 20 cards"));
    // The match refuses an illegal deck.
    let cfg = common::cfg();
    let setup = MatchSetup::new(1, &cfg).with_deck(short);
    assert!(matches!(Match::new(&marais(), cfg, setup), Err(MatchError::InvalidDeck(_))));
}

// ------------------------------------------------------------------ hand

#[test]
fn draw_keep_discard_reshuffle_over_eight_waves() {
    let cfg = common::cfg();
    let (draw, keep) = (cfg.match_.hand_draw as usize, cfg.match_.hand_keep as usize);
    let run = |seed: u64| {
        let mut m = starter(seed);
        let deck: Vec<String> = {
            let mut d = m.deck_list().to_vec();
            d.sort();
            d
        };
        let mut hands = Vec::new();
        assert_eq!(m.hand_ids().len(), draw);
        assert_eq!(m.deck_count() as usize, 20 - draw);
        let mut reshuffles = 0;
        for wave in 1..=8u8 {
            assert_eq!(m.wave(), wave);
            hands.push(m.hand_ids().iter().map(|s| s.to_string()).collect::<Vec<_>>());
            assert_eq!(all_cards(&m), deck, "wave {wave}: cards are conserved");
            // Wave 3: play the first playable card; wave 5: mark the last two to keep.
            if wave == 3 {
                {
                    let c = m.hand().into_iter().find(|c| c.playable && c.kind == CardKind::Armament).expect("an armament in hand");
                    let card = c.card.clone();
                    let d0 = m.discard_count();
                    m.apply(Action::PlayCard { hand_index: c.hand_index, target: Target::Buildings(free_buildings(&m, 1)) }).unwrap();
                    assert_eq!(m.discard_ids().last().copied(), Some(card.as_str()), "a played card goes to the discard");
                    assert_eq!(m.discard_count(), d0 + 1);
                }
            }
            let hand_before: Vec<String> = m.hand_ids().iter().map(|s| s.to_string()).collect();
            let kept: Vec<String> = if wave == 5 {
                let n = hand_before.len() as u32;
                m.apply(Action::KeepCards { hand_indices: vec![n - 1, n - 2] }).unwrap();
                vec![hand_before[n as usize - 2].clone(), hand_before[n as usize - 1].clone()]
            } else {
                hand_before.iter().take(keep).cloned().collect()
            };
            fast_win(&mut m, 10);
            if wave == 8 {
                break;
            }
            let deck_before = m.deck_count() as usize;
            let discard_before = m.discard_count() as usize;
            m.apply(Action::NextWave).unwrap();
            let hand = m.hand_ids();
            // Kept cards first, in hand order, then 5 new ones.
            assert_eq!(hand[..kept.len()].iter().map(|s| s.to_string()).collect::<Vec<_>>(), kept, "wave {}", wave + 1);
            assert_eq!(hand.len(), kept.len() + draw);
            let discarded = hand_before.len() - kept.len();
            if deck_before >= draw {
                assert_eq!(m.deck_count() as usize, deck_before - draw);
                assert_eq!(m.discard_count() as usize, discard_before + discarded);
                assert_eq!(m.reshuffles(), reshuffles);
            } else {
                // The deck ran out: the discard was shuffled into it.
                reshuffles += 1;
                assert_eq!(m.reshuffles(), reshuffles);
                assert_eq!(m.discard_count(), 0);
                assert_eq!(m.deck_count() as usize, deck_before + discard_before + discarded - draw);
            }
        }
        assert!(reshuffles >= 1, "8 waves go through the deck at least once");
        (hands, m.state_hash())
    };
    let (a, ha) = run(21);
    let (b, hb) = run(21);
    assert_eq!((a.clone(), ha), (b, hb), "same seed, same draws");
    let (c, _) = run(22);
    assert_ne!(a, c, "another seed shuffles differently");
}

#[test]
fn mulligan_and_keep_rules() {
    let mut m = starter(23);
    let supply = m.supply();
    let hand: Vec<String> = m.hand_ids().iter().map(|s| s.to_string()).collect();
    assert!(m.mulligan_available());
    m.apply(Action::Mulligan).unwrap();
    assert_eq!(m.supply(), supply - m.mulligan_cost());
    assert_eq!(m.hand_ids().len(), hand.len());
    // The old hand is at the bottom of the deck, first card lowest.
    let deck = m.debug_deck_ids();
    let bottom: Vec<String> = deck.iter().rev().take(hand.len()).map(|s| s.to_string()).collect();
    assert_eq!(bottom, hand);
    assert_eq!(m.apply(Action::Mulligan), Err(ActionError::MulliganUsed));
    assert!(!m.mulligan_available());
    // Next wave: a mulligan again, but not after playing a card.
    fast_win(&mut m, 5);
    m.apply(Action::NextWave).unwrap();
    {
        let c = m.hand().into_iter().find(|c| c.playable && c.target == TargetKind::Buildings).expect("an armament in hand");
        m.apply(Action::PlayCard { hand_index: c.hand_index, target: Target::Buildings(free_buildings(&m, 1)) }).unwrap();
        assert_eq!(m.apply(Action::Mulligan), Err(ActionError::MulliganAfterPlay));
    }
    // Keep: at most hand_keep, valid and distinct indices.
    assert_eq!(m.apply(Action::KeepCards { hand_indices: vec![0, 1, 2] }), Err(ActionError::TooManyKept { max: 2 }));
    assert_eq!(m.apply(Action::KeepCards { hand_indices: vec![1, 1] }), Err(ActionError::DuplicateIndex { hand_index: 1 }));
    assert_eq!(m.apply(Action::KeepCards { hand_indices: vec![40] }), Err(ActionError::NoSuchCard { hand_index: 40 }));
    m.apply(Action::KeepCards { hand_indices: vec![2] }).unwrap();
    assert_eq!(m.hand().iter().map(|c| c.keep).collect::<Vec<_>>(), (0..m.hand_ids().len()).map(|i| i == 2).collect::<Vec<_>>());
    // Keeping nothing (an explicit empty choice) discards the whole hand.
    m.apply(Action::KeepCards { hand_indices: vec![] }).unwrap();
    fast_win(&mut m, 5);
    m.apply(Action::NextWave).unwrap();
    assert_eq!(m.hand_ids().len(), 5);
    // With no choice this wave, the first two stay.
    fast_win(&mut m, 5);
    m.apply(Action::NextWave).unwrap();
    assert_eq!(m.hand_ids().len(), 5 + 2);
    // Mulligan is a prep action; an empty hand can't mulligan; supply is checked.
    let mut e = mono("rifles", 24);
    e.apply(Action::StartWave).unwrap();
    assert_eq!(e.apply(Action::Mulligan), Err(ActionError::WrongPhase { action: "mulligan".into(), phase: Phase::Running }));
    let mut cfg = common::cfg();
    cfg.match_.mulligan_cost = 100;
    let mut p = match_with(cfg, vec!["rifles".into(); 20], 25);
    assert_eq!(p.apply(Action::Mulligan), Err(ActionError::NotEnoughSupply { need: 100, have: p.supply() }));
}

// ------------------------------------------------------------------ supply

#[test]
fn supply_income_and_carry_over() {
    let cfg = common::cfg();
    let mc = cfg.match_.clone();
    let mut m = mono("rifles", 26);
    assert_eq!(m.supply(), mc.supply_start + mc.supply_base_income);
    assert_eq!(m.supply_income().base, mc.supply_start + mc.supply_base_income);
    // Spend 3 on Rifles, carry the rest.
    m.apply(Action::PlayCard { hand_index: 0, target: Target::Buildings(free_buildings(&m, 3)) }).unwrap();
    let left = m.supply();
    assert_eq!(left, mc.supply_start + mc.supply_base_income - 3);
    fast_win(&mut m, 40);
    let r = m.results()[0].clone();
    let bonus = r.end_civilians / mc.supply_civilians_per_point[0];
    assert!(bonus > 0);
    assert_eq!(r.supply_earned, mc.supply_base_income + bonus);
    assert_eq!(r.cards_played, 1);
    m.apply(Action::NextWave).unwrap();
    assert_eq!(m.supply(), left + mc.supply_base_income + bonus, "carry-over + base + civilians");
    assert_eq!(m.supply_income().base, mc.supply_base_income);
    assert_eq!(m.supply_income().civilians, bonus);
    // Wave 2 uses the next N.
    let s2 = m.supply();
    fast_win(&mut m, 5);
    let r2 = m.results()[1].clone();
    assert_eq!(r2.supply_earned, mc.supply_base_income + r2.end_civilians / mc.supply_civilians_per_point[1]);
    m.apply(Action::NextWave).unwrap();
    assert_eq!(m.supply(), s2 + r2.supply_earned);
    // Not enough supply.
    let mut cfg = common::cfg();
    cfg.match_.supply_start = 0;
    cfg.match_.supply_base_income = 2;
    let mut p = match_with(cfg, vec!["rifles".into(); 20], 27);
    assert_eq!(p.can_play(0), Err(ActionError::NotEnoughSupply { need: 3, have: 2 }));
    assert_eq!(p.apply(Action::PlayCard { hand_index: 0, target: Target::Buildings(free_buildings(&p, 1)) }), Err(ActionError::NotEnoughSupply { need: 3, have: 2 }));
    assert!(p.hand().iter().all(|c| !c.playable));
    // A lost wave earns nothing.
    let mut lost = mono("rifles", 28);
    lost.apply(Action::StartWave).unwrap();
    while lost.phase() == Phase::Running {
        lost.step();
    }
    assert_eq!(lost.phase(), Phase::WaveLost);
    assert_eq!(lost.results()[0].supply_earned, 0);
}

// ------------------------------------------------------------------ phases

#[test]
fn phase_restrictions_use_the_right_error() {
    let mut m = match_with(common::cfg(), ids(&[("rifles", 7), ("light_fence", 7), ("paratrooper", 6)]), 29);
    // Make sure each kind is in hand (mulligan until it is, at most once).
    let has = |m: &Match, k: CardKind| m.hand().iter().any(|c| c.kind == k);
    if !(has(&m, CardKind::Tactical) && has(&m, CardKind::Armament)) {
        m.apply(Action::Mulligan).unwrap();
    }
    assert!(has(&m, CardKind::Tactical) && has(&m, CardKind::Armament), "{:?}", m.hand_ids());
    let tac = hand_index_of(&m, "paratrooper");
    let [cx, cy] = m.center();
    assert_eq!(
        m.apply(Action::PlayCard { hand_index: tac, target: Target::Point([cx, cy]) }),
        Err(ActionError::CardWrongPhase { card: "paratrooper".into(), kind: CardKind::Tactical, phase: Phase::Prep })
    );
    let msg = m.can_play(tac).unwrap_err().to_string();
    assert!(msg.contains("during a wave"), "{msg}");
    m.apply(Action::StartWave).unwrap();
    m.step();
    let arm = hand_index_of(&m, "rifles");
    assert_eq!(
        m.apply(Action::PlayCard { hand_index: arm, target: Target::Buildings(free_buildings(&m, 1)) }),
        Err(ActionError::CardWrongPhase { card: "rifles".into(), kind: CardKind::Armament, phase: Phase::Running })
    );
    assert!(m.can_play(arm).unwrap_err().to_string().contains("during prep"));
    {
        let f = m.hand().into_iter().find(|c| c.kind == CardKind::Fortification).expect("a fence in hand");
        assert_eq!(
            m.apply(Action::PlayCard { hand_index: f.hand_index, target: Target::Polyline(vec![[cx, cy], [cx + 10.0, cy]]) }),
            Err(ActionError::CardWrongPhase { card: "light_fence".into(), kind: CardKind::Fortification, phase: Phase::Running })
        );
    }
    for (a, name) in [(Action::Repair { fence_id: 1 }, "repair"), (Action::PullDown { placement_id: 1 }, "pull_down"), (Action::Mulligan, "mulligan")] {
        assert_eq!(m.apply(a), Err(ActionError::WrongPhase { action: name.into(), phase: Phase::Running }));
    }
    // Tactical works while running; nothing works on the result screen.
    let tac = hand_index_of(&m, "paratrooper");
    m.apply(Action::PlayCard { hand_index: tac, target: Target::Point([cx, cy]) }).unwrap();
    clear_outbreak(&mut m);
    m.step();
    assert_eq!(m.phase(), Phase::WaveWon);
    let any = m.hand()[0].clone();
    assert!(matches!(m.can_play(0), Err(ActionError::CardWrongPhase { phase: Phase::WaveWon, .. })), "{any:?}");
    // Wrong target kinds and bad indices.
    m.apply(Action::NextWave).unwrap();
    let arm = hand_index_of(&m, "rifles");
    assert_eq!(m.apply(Action::PlayCard { hand_index: arm, target: Target::Point([cx, cy]) }), Err(ActionError::WrongTarget { card: "rifles".into(), expected: TargetKind::Buildings }));
    assert_eq!(m.apply(Action::PlayCard { hand_index: 99, target: Target::Point([cx, cy]) }), Err(ActionError::NoSuchCard { hand_index: 99 }));
    let n = m.log().len();
    let _ = m.apply(Action::PlayCard { hand_index: 99, target: Target::Point([cx, cy]) });
    assert_eq!(m.log().len(), n, "refused plays are not logged");
}

// ------------------------------------------------------------------ effects

#[test]
fn garrison_cards_equip_buildings() {
    let mut m = match_with(common::cfg(), ids(&[("rifles", 10), ("hunting_rifles", 10)]), 30);
    let cfg = common::cfg();
    let r = hand_index_of(&m, "rifles");
    let four = free_buildings(&m, 4);
    assert_eq!(m.apply(Action::PlayCard { hand_index: r, target: Target::Buildings(four.clone()) }), Err(ActionError::TooManyBuildings { card: "rifles".into(), max: 3 }));
    assert!(matches!(m.apply(Action::PlayCard { hand_index: r, target: Target::Buildings(vec![four[0], four[0]]) }), Err(ActionError::Placement { .. })));
    let far = (0..m.sim().grid.buildings.len() as u32).find(|&b| {
        let c = m.sim().grid.buildings[b as usize].centroid;
        m.wave_of_point(c[0], c[1]) > 1
    });
    assert_eq!(m.apply(Action::PlayCard { hand_index: r, target: Target::Buildings(vec![far.unwrap()]) }), Err(ActionError::NotRevealed { building: far.unwrap() }));
    m.apply(Action::PlayCard { hand_index: r, target: Target::Buildings(four[..3].to_vec()) }).unwrap();
    let t = &m.sim().towers;
    assert_eq!(t.len(), 3);
    assert!(t.iter().all(|t| t.weapon.damage == cfg.tower_damage && !t.is_unit()));
    assert_eq!(m.structures().len(), 1);
    assert_eq!(m.structures()[0].kind, StructureKind::Garrison { buildings: four[..3].to_vec() });
    assert_eq!(m.structure_of_building(four[1]).unwrap().id, m.structures()[0].id);
    {
        let h = m.hand().into_iter().find(|c| c.card == "hunting_rifles").expect("hunting rifles in hand");
        assert_eq!(m.apply(Action::PlayCard { hand_index: h.hand_index, target: Target::Buildings(vec![four[2]]) }), Err(ActionError::BuildingHasCard { building: four[2] }));
        m.apply(Action::PlayCard { hand_index: h.hand_index, target: Target::Buildings(vec![four[3]]) }).unwrap();
        let w = m.sim().towers[3].weapon;
        assert_eq!((w.range_m, w.damage, w.period_ticks), (55.0 * band_scale(&m, four[3]), 50, 20));
    }
}

/// The range multiplier of building `b`'s size band.
fn band_scale(m: &Match, b: u32) -> f32 {
    m.config().match_.building_band_scale[m.building_band(b).unwrap()]
}

#[test]
fn building_bands_from_ground_area() {
    let cfg = common::cfg();
    let mc = &cfg.match_;
    let [a, b, c] = [mc.building_band_area_m2[0], mc.building_band_area_m2[1], mc.building_band_area_m2[2]];
    assert_eq!(mc.building_band_area_m2.len(), 3);
    assert_eq!(mc.building_band_scale, vec![0.75, 1.0, 1.25, 1.5]);
    for (area, band) in [(0.0, 0), (a - 0.5, 0), (a, 1), (b - 0.5, 1), (b, 2), (c - 0.5, 2), (c, 3), (c * 10.0, 3)] {
        assert_eq!(mc.building_band(area), band, "area {area}");
    }
    // Every building of a match has a band from its ground area, all four
    // bands occur on the Marais.
    let m = starter(1);
    let g = &m.sim().grid;
    let mut seen = [false; 4];
    for (i, info) in g.buildings.iter().enumerate() {
        let band = m.building_band(i as u32).unwrap();
        assert_eq!(band, mc.building_band(info.area_m2));
        seen[band] = true;
    }
    assert_eq!(seen, [true; 4]);
    assert_eq!(m.building_band(g.buildings.len() as u32), None);
    // The thresholds increase and every band has a positive scale.
    let mut bad = common::cfg();
    bad.match_.building_band_area_m2 = vec![300.0, 100.0, 1000.0];
    assert!(bad.match_.validate(bad.wave8_radius_m).is_err());
    let mut bad = common::cfg();
    bad.match_.building_band_scale = vec![1.0, 1.0, 1.0];
    assert!(bad.match_.validate(bad.wave8_radius_m).is_err());
    let mut bad = common::cfg();
    bad.match_.building_band_scale[0] = 0.0;
    assert!(bad.match_.validate(bad.wave8_radius_m).is_err());
}

/// Who a card's garrison shoots first, from (100, 100), among standing
/// zombies at the given (dx, heavy): the index of the one hit.
fn first_target(card: &str, zombies: &[(f32, bool)]) -> usize {
    let mut cfg = frozen_cfg();
    (cfg.heavy_speed, cfg.runner_speed) = (0.0, 0.0);
    let n = zombies.len();
    let mut sim = Sim::new(&sim_core::level::open_field(300.0), cfg.clone(), n as u32 + 1, 9);
    sim.x[n] = 280.0;
    sim.y[n] = 280.0;
    for (i, &(dx, heavy)) in zombies.iter().enumerate() {
        sim.heavy_chance = if heavy { 1.0 } else { 0.0 };
        sim.force_zombie(i, 100.0 + dx, 100.0);
        assert_eq!(sim.zombie_type[i] == HEAVY, heavy);
    }
    let db = CardDb::default_cards();
    let Effect::Garrison { weapon, .. } = &db.get(card).unwrap().effect else { panic!("{card} is no garrison") };
    sim.towers.push(Tower::garrison(0, 100.0, 100.0, weapon.weapon(&cfg)));
    let hp0 = sim.hp.clone();
    sim.start_without_outbreak();
    sim.step();
    let hit: Vec<usize> = (0..n).filter(|&i| sim.hp[i] < hp0[i]).collect();
    assert_eq!((sim.towers[0].shots, hit.len()), (1, 1), "{card}: one shot, one zombie hit");
    hit[0]
}

#[test]
fn garrisons_aim_by_their_card() {
    // An anti-tank team shoots the heavy, not the nearer walker; between
    // zombies as tough, the nearer.
    assert_eq!(first_target("anti_tank_team", &[(10.0, false), (40.0, true), (20.0, false)]), 1);
    assert_eq!(first_target("anti_tank_team", &[(30.0, false), (10.0, false), (60.0, true)]), 1);
    // A sniper shoots the farthest zombie in range, not one beyond it.
    assert_eq!(first_target("sniper_nest", &[(20.0, true), (100.0, false), (60.0, false), (130.0, false)]), 1);
    // The others still shoot the nearest.
    for card in ["rifles", "hunting_rifles", "militia", "machine_gun_nest"] {
        assert_eq!(first_target(card, &[(20.0, true), (10.0, false), (15.0, false)]), 1, "{card}");
    }
    assert_eq!(first_target("mortar", &[(10.0, false), (60.0, true), (40.0, false)]), 2);
    let db = CardDb::default_cards();
    let at = db.get("anti_tank_team").unwrap();
    assert_eq!((at.kind, at.rarity, at.cost), (CardKind::Armament, Rarity::Uncommon, 3));
    assert!(matches!(at.effect, Effect::Garrison { buildings: 1, weapon } if (weapon.range_m, weapon.damage, weapon.fire_rate) == (50.0, 200, 0.5)));
}

#[test]
fn garrison_range_scales_with_building_band() {
    let mut m = mono("sniper_nest", 30);
    let cfg = common::cfg();
    let free = free_buildings(&m, 10_000);
    // One building of each band.
    let mut by_band = [None; 4];
    for &b in &free {
        by_band[m.building_band(b).unwrap()].get_or_insert(b);
    }
    for (band, b) in by_band.iter().enumerate() {
        let b = b.unwrap_or_else(|| panic!("no revealed building in band {band}"));
        let h = hand_index_of(&m, "sniper_nest");
        m.apply(Action::PlayCard { hand_index: h, target: Target::Buildings(vec![b]) }).unwrap();
        let t = m.sim().towers.iter().find(|t| t.building == b).unwrap();
        assert_eq!(t.weapon.range_m, 120.0 * cfg.match_.building_band_scale[band], "band {band}");
    }
}

/// A frozen sim on a 300 m field holding one 80 × 40 m building, and the
/// building's centroid (its walls 40 m east and west of it, 20 m north and
/// south).
fn walled_building() -> (Sim, [f32; 2]) {
    let mut level = sim_core::level::open_field(300.0);
    let polygon = vec![[100.0, 100.0], [180.0, 100.0], [180.0, 140.0], [100.0, 140.0]];
    level.buildings.push(sim_core::level::Building { id: 1, kind: sim_core::level::BuildingKind::Residential, floors: 3.0, polygon });
    let mut cfg = frozen_cfg();
    (cfg.heavy_speed, cfg.runner_speed) = (0.0, 0.0);
    let sim = Sim::new(&level, cfg, 8, 9);
    let c = sim.grid.buildings[0].centroid;
    (sim, c)
}

/// `walled_building`, garrisoned with `card`'s weapon and its reach from
/// the walls.
fn walled_garrison(card: &str) -> (Sim, [f32; 2]) {
    let (mut sim, _) = walled_building();
    let db = CardDb::default_cards();
    let Effect::Garrison { weapon, .. } = &db.get(card).unwrap().effect else { panic!("{card} is no garrison") };
    let w = weapon.weapon(&sim.cfg);
    let c = sim.grid.buildings[0].centroid;
    let mut t = Tower::garrison(0, c[0], c[1], w);
    t.reach = sim.grid.reach(0, w.range_m);
    sim.towers.push(t);
    (sim, c)
}

/// Force zombies 0, 1, … at `zombies`, run `ticks`, and say which were hit.
fn hit_after(sim: &mut Sim, zombies: &[[f32; 2]], ticks: u32) -> Vec<bool> {
    for (i, &[x, y]) in zombies.iter().enumerate() {
        sim.force_zombie(i, x, y);
    }
    let hp0 = sim.hp.clone();
    sim.start_without_outbreak();
    for _ in 0..ticks {
        sim.step();
    }
    (0..zombies.len()).map(|i| sim.hp[i] < hp0[i]).collect()
}

#[test]
fn a_garrison_reaches_from_its_walls() {
    // 30 m past the east wall: 70 m from the centroid, beyond the rifles'
    // 40 m from it, within 40 m of the walls.
    let (mut sim, [cx, cy]) = walled_garrison("rifles");
    assert_eq!(hit_after(&mut sim, &[[cx + 70.0, cy]], 1), [true]);
    // 45 m past it: out of range.
    let (mut sim, [cx, cy]) = walled_garrison("rifles");
    assert_eq!(hit_after(&mut sim, &[[cx + 85.0, cy]], 20), [false]);
    assert_eq!(sim.towers[0].shots, 0);
}

#[test]
fn a_mortar_dead_zone_hugs_the_walls() {
    // 15 m past the east wall (55 m from the centroid): inside the 20 m
    // minimum range of the walls, never shot.
    let (mut sim, [cx, cy]) = walled_garrison("mortar");
    assert_eq!(hit_after(&mut sim, &[[cx + 55.0, cy]], 60), [false]);
    assert_eq!(sim.towers[0].shots, 0);
    // 25 m past the north wall: shot.
    let (mut sim, [cx, cy]) = walled_garrison("mortar");
    assert_eq!(hit_after(&mut sim, &[[cx + 55.0, cy], [cx, cy + 45.0]], 1), [false, true]);
}

#[test]
fn nearest_aim_ranks_by_distance_to_the_walls() {
    // 10 m past the east wall (50 m from the centroid) is nearer the walls
    // than 15 m past the north wall (35 m from the centroid).
    let (mut sim, [cx, cy]) = walled_garrison("rifles");
    assert_eq!(hit_after(&mut sim, &[[cx, cy + 35.0], [cx + 50.0, cy]], 1), [false, true]);
}

#[test]
fn equal_wall_distances_go_to_the_centroid_then_the_lower_id() {
    // Past the north wall, in one row of cells: the same distance to the walls.
    let (sim, [cx, cy]) = walled_garrison("rifles");
    let y = cy + 31.0;
    let mask = |x: f32| {
        let (r, cell) = (&sim.towers[0].reach, sim.grid.cell);
        r.dist[((y / cell) as usize - r.cy) * r.w + (x / cell) as usize - r.cx]
    };
    assert_eq!((mask(cx - 30.0), mask(cx + 5.0)), (mask(cx + 30.0), mask(cx + 30.0)));
    // The nearer the centroid, whatever its id.
    assert_eq!(hit_after(&mut walled_garrison("rifles").0, &[[cx + 30.0, y], [cx + 5.0, y]], 1), [false, true]);
    assert_eq!(hit_after(&mut walled_garrison("rifles").0, &[[cx + 5.0, y], [cx + 30.0, y]], 1), [true, false]);
    // As near the centroid too: the lower id.
    assert_eq!(hit_after(&mut walled_garrison("rifles").0, &[[cx + 30.0, y], [cx - 30.0, y]], 1), [true, false]);
    assert_eq!(hit_after(&mut walled_garrison("rifles").0, &[[cx - 30.0, y], [cx + 30.0, y]], 1), [true, false]);
}

#[test]
fn a_played_garrison_reaches_its_scaled_range_from_the_walls() {
    let mut m = dealt(ids(&[("rifles", 10), ("observation_post", 10)]), &[("rifles", 1), ("observation_post", 1)]);
    let free = free_buildings(&m, 10_000);
    let centroid = |m: &Match, b: u32| m.sim().grid.buildings[b as usize].centroid;
    let b = *free.iter().find(|&&b| band_scale(&m, b) > 1.0).expect("a large building");
    m.apply(Action::PlayCard { hand_index: hand_index_of(&m, "rifles"), target: Target::Buildings(vec![b]) }).unwrap();
    let range = 40.0 * band_scale(&m, b);
    let tower = |m: &Match| m.sim().towers.iter().find(|t| t.building == b).unwrap().clone();
    assert_eq!(tower(&m).weapon.range_m, range);
    assert_eq!(tower(&m).reach, m.sim().grid.reach(b, range));
    // A buff raising its range rebuilds its reach.
    let [bx, by] = centroid(&m, b);
    let buff = *free.iter().find(|&&f| f != b && (centroid(&m, f)[0] - bx).powi(2) + (centroid(&m, f)[1] - by).powi(2) <= 60.0f32.powi(2)).expect("a building the buff reaches from");
    m.apply(Action::PlayCard { hand_index: hand_index_of(&m, "observation_post"), target: Target::Buildings(vec![buff]) }).unwrap();
    let t = tower(&m);
    assert!(t.weapon.range_m > range);
    assert_eq!(t.reach, m.sim().grid.reach(b, t.weapon.range_m));
    // The band scale multiplies the reach: open ground past the card's 40 m
    // from the walls, within the scaled range, is shot at.
    let g = &m.sim().grid;
    let (r, cell_of) = (&t.reach, |k: usize| (t.reach.cy + k / t.reach.w) * g.w + t.reach.cx + k % t.reach.w);
    let k = (0..r.dist.len()).find(|&k| r.dist[k] > 44.0 && r.dist[k] < range - 2.0 && g.kind[cell_of(k)] == WALK).expect("open ground past the card's range");
    let at = g.cell_center(cell_of(k));
    let z = one_frozen_zombie(&mut m, at);
    let hp0 = m.sim().hp[z];
    m.step();
    assert!(m.sim().hp[z] < hp0, "the zombie at {at:?} is shot");
}

#[test]
fn a_building_holds_one_card() {
    let mut m = match_with(common::cfg(), ids(&[("rifles", 10), ("machine_gun_nest", 10)]), 30);
    let b = free_buildings(&m, 1)[0];
    let r = hand_index_of(&m, "rifles");
    m.apply(Action::PlayCard { hand_index: r, target: Target::Buildings(vec![b]) }).unwrap();
    let n = m.log().len();
    let mg = hand_index_of(&m, "machine_gun_nest");
    let e = m.apply(Action::PlayCard { hand_index: mg, target: Target::Buildings(vec![b]) }).unwrap_err();
    assert_eq!(e, ActionError::BuildingHasCard { building: b });
    assert_eq!(e.to_string(), "that building already holds a card");
    assert_eq!(m.log().len(), n);
    assert_eq!(m.sim().towers.len(), 1);
}

#[test]
fn a_held_building_has_hp_by_band_and_a_crew() {
    let mut m = mono("sniper_nest", 30);
    let mc = m.config().match_.clone();
    let mut by_band = [None; 4];
    for b in free_buildings(&m, 10_000) {
        by_band[m.building_band(b).unwrap()].get_or_insert(b);
    }
    for (band, b) in by_band.iter().enumerate() {
        let b = b.unwrap();
        let h = hand_index_of(&m, "sniper_nest");
        m.apply(Action::PlayCard { hand_index: h, target: Target::Buildings(vec![b]) }).unwrap();
        let t = m.sim().towers.iter().find(|t| t.building == b).unwrap();
        assert_eq!((t.hp, t.max_hp, t.crew), (mc.building_hp[band], mc.building_hp[band], mc.garrison_crew), "band {band}");
        // Its doors: every cell next to it that is not its own.
        let g = &m.sim().grid;
        let off = sim_core::field::offsets(g.w);
        let mut want: Vec<u32> = (0..g.kind.len()).filter(|&c| g.building[c] != b && off.iter().any(|&o| g.building.get((c as isize + o) as usize) == Some(&b))).map(|c| c as u32).collect();
        want.sort_unstable();
        assert_eq!(t.doors, want);
        assert!(t.doors.iter().any(|&c| g.kind[c as usize] == WALK));
    }
    assert_eq!(mc.building_hp, vec![1500.0, 3000.0, 6000.0, 12000.0]);
    let mut bad = common::cfg();
    bad.match_.building_hp = vec![1500.0, 3000.0, 6000.0];
    assert!(bad.match_.validate(bad.wave8_radius_m).is_err());
}

/// A match where zombies stand still, never bite or seek, and take long to
/// kill; buildings have 10 hp.
fn siege_cfg() -> Config {
    let mut cfg = frozen_cfg();
    cfg.zombie_seek_radius_m = 0.0;
    cfg.zombie_hp = 60_000;
    cfg.match_.building_hp = vec![10.0; 4];
    cfg
}

#[test]
fn zombies_overrun_a_garrisoned_building_and_repair_restores_it() {
    let cfg = siege_cfg();
    let mut m = match_with(cfg.clone(), vec!["machine_gun_nest".into(); 20], 31);
    let b = free_buildings(&m, 1)[0];
    m.apply(Action::PlayCard { hand_index: 0, target: Target::Buildings(vec![b]) }).unwrap();
    let doors = m.sim().towers[0].doors.clone();
    let open: Vec<usize> = doors.iter().map(|&c| c as usize).filter(|&c| m.sim().grid.kind[c] == WALK).collect();
    let breach = open[0];
    let at = m.sim().grid.cell_center(breach);
    let z = one_frozen_zombie(&mut m, at);
    // People inside draw zombies: every open door is a chase target.
    assert!(open.iter().all(|&c| m.sim().chase[c] == 0));

    // A zombie at a door breaks it down at its structure damage rate.
    let per_tick = cfg.zombie_fence_dps / cfg.tick_hz as f32;
    m.step();
    assert_eq!(m.sim().towers[0].hp, 10.0 - per_tick);
    assert!(m.sim().towers[0].shots > 0, "the garrison fires while it stands");
    let n0 = m.sim().n;
    let (civ0, inf0) = (m.sim().stats.civilians, m.sim().stats.infected);
    let mut ticks = 1;
    while !m.sim().towers[0].overrun() {
        m.step();
        ticks += 1;
        assert!(ticks <= 20, "overrun after 10 hp at {per_tick} a tick");
    }
    assert_eq!(ticks, 20);
    let t = &m.sim().towers[0];
    assert_eq!((t.hp, t.crew), (0.0, 0));

    // Half of the crew (4) runs out alive, away from the breach; the other
    // half comes out infected, spread around the building.
    let s = m.sim();
    assert_eq!(s.n, n0 + 4);
    assert_eq!((s.stats.civilians, s.stats.infected), (civ0 + 2, inf0 + 2));
    let g = &s.grid;
    let [bx, by] = g.cell_center(breach);
    for a in n0..n0 + 4 {
        let c = g.cell_of(s.x[a], s.y[a]);
        assert!(doors.contains(&(c as u32)) && g.kind[c] == WALK, "agent {a} at a door");
        let d2 = (s.x[a] - bx).powi(2) + (s.y[a] - by).powi(2);
        if a < n0 + 2 {
            assert_eq!(s.state[a], sim_core::sim::CIVILIAN);
            assert!(d2 >= cfg.match_.overrun_breach_m.powi(2), "survivor {a} leaves away from the breach");
        } else {
            assert_eq!(s.state[a], INFECTED);
        }
    }
    assert_ne!((s.x[n0 + 2], s.y[n0 + 2]), (s.x[n0 + 3], s.y[n0 + 3]), "spread, not stacked");

    // The card's effect ends: no more shots, no more damage.
    let shots = s.towers[0].shots;
    let turn = cfg.ticks(cfg.match_.overrun_turn_s);
    for _ in 0..turn - 1 {
        m.step();
    }
    assert_eq!(m.sim().state[n0 + 2], INFECTED);
    m.step();
    assert_eq!((m.sim().state[n0 + 2], m.sim().state[n0 + 3]), (ZOMBIE, ZOMBIE), "turned after {turn} ticks");
    assert_eq!(m.sim().towers[0].shots, shots);
    assert_eq!(m.sim().towers[0].hp, 0.0);
    assert_eq!(m.sim().state[z], ZOMBIE);
    // Zombies no longer go for its doors.
    for _ in 0..cfg.field_interval_ticks * 2 {
        m.step();
    }
    assert!(open.iter().any(|&c| m.sim().chase[c] > 0));

    // Next prep: the overrun building can be repaired like a fence.
    clear_outbreak(&mut m);
    m.step();
    assert_eq!(m.phase(), Phase::WaveWon);
    m.apply(Action::NextWave).unwrap();
    let id = m.structures()[0].id;
    let cost = (3.0 * cfg.match_.repair_cost_factor).ceil() as u32;
    assert_eq!(m.repair_cost(id), Some(cost));
    assert_eq!(m.pull_down_refund(id), Some(0), "nothing left standing");
    let s0 = m.supply();
    m.apply(Action::Repair { fence_id: id }).unwrap();
    assert_eq!(m.supply(), s0 - cost);
    let t = &m.sim().towers[0];
    assert_eq!((t.hp, t.crew, t.overrun()), (10.0, cfg.match_.garrison_crew, false));
    assert_eq!(m.repair_cost(id), None);
    assert_eq!(m.apply(Action::Repair { fence_id: id }), Err(ActionError::NothingToRepair { fence_id: id }));
}

/// A heavy breaks a garrisoned building's doors at its own rate
/// (`heavy_fence_dps`, 3x a walker's).
#[test]
fn a_heavy_breaks_building_doors_at_its_own_rate() {
    let mut cfg = siege_cfg();
    cfg.heavy_speed = 0.0;
    cfg.match_.building_hp = vec![100.0; 4];
    let mut m = match_with(cfg.clone(), vec!["machine_gun_nest".into(); 20], 31);
    let b = free_buildings(&m, 1)[0];
    m.apply(Action::PlayCard { hand_index: 0, target: Target::Buildings(vec![b]) }).unwrap();
    let door = m.sim().towers[0].doors.iter().map(|&c| c as usize).find(|&c| m.sim().grid.kind[c] == WALK).unwrap();
    let at = m.sim().grid.cell_center(door);
    let z = one_frozen_zombie(&mut m, at);
    m.debug_sim_mut().zombie_type[z] = HEAVY;
    m.step();
    let per_tick = cfg.heavy_fence_dps / cfg.tick_hz as f32;
    assert_eq!(m.sim().towers[0].hp, 100.0 - per_tick);
}

/// A heavy claws a bait down at its own rate (`heavy_fence_dps`).
#[test]
fn a_heavy_claws_bait_at_its_own_rate() {
    let cfg = lure_cfg();
    let mut m = match_with(cfg.clone(), vec!["bait".into(); 20], 60);
    let (bait, start) = open_run(&m, 15);
    m.apply(Action::PlayCard { hand_index: 0, target: Target::Point(bait) }).unwrap();
    let z = lone_zombie(&mut m, start);
    m.debug_sim_mut().zombie_type[z] = HEAVY;
    // 30 m at 5 m/s: there in about 6 s.
    for _ in 0..200 {
        m.step();
    }
    assert!(dist(&m, z, bait) <= cfg.lure_reach_m, "at the bait: {}", dist(&m, z, bait));
    let hp0 = m.sim().lures[0].hp.unwrap();
    for _ in 0..cfg.tick_hz {
        m.step();
    }
    let lost = hp0 - m.sim().lures[0].hp.unwrap();
    assert!((lost - cfg.heavy_fence_dps).abs() < 0.01, "{lost} HP in 1 s");
}

/// A lure outranks a held building: a zombie at its doors inside a lure's
/// radius claws at the lure, not the building.
#[test]
fn a_lure_pulls_zombies_off_a_held_building() {
    let mut m = match_with(siege_cfg(), vec!["machine_gun_nest".into(); 20], 31);
    let b = free_buildings(&m, 1)[0];
    m.apply(Action::PlayCard { hand_index: 0, target: Target::Buildings(vec![b]) }).unwrap();
    let door = m.sim().towers[0].doors.iter().map(|&c| c as usize).find(|&c| m.sim().grid.kind[c] == WALK).unwrap();
    let at = m.sim().grid.cell_center(door);
    one_frozen_zombie(&mut m, at);
    m.debug_sim_mut().lures.push(sim_core::sim::Lure { x: at[0], y: at[1], radius_m: 50.0, hp: Some(1e6), until_tick: None });
    for _ in 0..10 {
        m.step();
    }
    assert_eq!(m.sim().towers[0].hp, 10.0, "the building is untouched");
    assert!(m.sim().lures[0].hp.unwrap() < 1e6, "the lure is clawed instead");
}

/// The pull needs a clear line: a zombie at a door with the building
/// between it and the lure keeps breaking the doors.
#[test]
fn a_lure_behind_the_held_building_leaves_its_siege() {
    let mut m = match_with(siege_cfg(), vec!["machine_gun_nest".into(); 20], 31);
    let b = free_buildings(&m, 1)[0];
    m.apply(Action::PlayCard { hand_index: 0, target: Target::Buildings(vec![b]) }).unwrap();
    let g = &m.sim().grid;
    let open: Vec<usize> = m.sim().towers[0].doors.iter().map(|&c| c as usize).filter(|&c| g.kind[c] == WALK).collect();
    // Two doors on opposite sides: the straight line between them runs through the building.
    let (door, far) = open
        .iter()
        .flat_map(|&a| open.iter().map(move |&b| (a, b)))
        .find(|&(a, b)| {
            let ([ax, ay], [bx, by]) = (g.cell_center(a), g.cell_center(b));
            !g.clear_line(ax, ay, bx, by)
        })
        .expect("doors on opposite sides");
    let (at, lure) = (g.cell_center(door), g.cell_center(far));
    let d = ((at[0] - lure[0]).powi(2) + (at[1] - lure[1]).powi(2)).sqrt();
    assert!(d < 80.0, "the zombie is inside the lure's radius ({d} m)");
    one_frozen_zombie(&mut m, at);
    m.debug_sim_mut().lures.push(sim_core::sim::Lure { x: lure[0], y: lure[1], radius_m: 80.0, hp: Some(1e6), until_tick: None });
    for _ in 0..3 {
        m.step();
    }
    assert!(m.sim().towers[0].hp < 10.0, "the building is still clawed");
    assert_eq!(m.sim().lures[0].hp, Some(1e6), "the lure is out of sight");
}

/// A match whose opening hand holds at least `n` copies of each card (the
/// first seed that deals them).
fn dealt(deck: Vec<String>, need: &[(&str, usize)]) -> Match {
    for seed in 1..500 {
        let m = match_with(common::cfg(), deck.clone(), seed);
        if need.iter().all(|&(c, n)| m.hand_ids().iter().filter(|&&h| h == c).count() >= n) {
            return m;
        }
    }
    panic!("no seed deals {need:?}");
}

#[test]
fn polygon_distance_is_zero_on_overlap_else_wall_to_wall() {
    let sq = |x: f32, y: f32, w: f32, h: f32| vec![[x, y], [x + w, y], [x + w, y + h], [x, y + h]];
    let d = |a: &[[f32; 2]], b: &[[f32; 2]]| (level::dist2_between_polygons(a, b).sqrt(), level::dist2_between_polygons(b, a).sqrt());
    // Side by side, 30 m apart: wall to wall, not centroid to centroid (40 m).
    assert_eq!(d(&sq(0.0, 0.0, 10.0, 10.0), &sq(40.0, 0.0, 10.0, 10.0)), (30.0, 30.0));
    // Corner to corner: 3-4-5.
    assert_eq!(d(&sq(0.0, 0.0, 10.0, 10.0), &sq(13.0, 14.0, 10.0, 10.0)), (5.0, 5.0));
    // A vertex of one inside the other, one inside the other, a cross whose
    // corners are all outside the other: they overlap.
    assert_eq!(d(&sq(0.0, 0.0, 10.0, 10.0), &sq(5.0, 5.0, 10.0, 10.0)), (0.0, 0.0));
    assert_eq!(d(&sq(0.0, 0.0, 10.0, 10.0), &sq(2.0, 2.0, 2.0, 2.0)), (0.0, 0.0));
    assert_eq!(d(&sq(0.0, 4.0, 20.0, 2.0), &sq(9.0, -5.0, 2.0, 20.0)), (0.0, 0.0));
}

#[test]
fn garrison_buffs_reach_the_garrisons_within_their_radius_of_its_walls() {
    let mut m = dealt(ids(&[("rifles", 4), ("observation_post", 8), ("ammo_depot", 8)]), &[("rifles", 1), ("observation_post", 2), ("ammo_depot", 1)]);
    m.debug_edit_cards(DebugCardEdit::Supply(50));
    let cfg = common::cfg();
    let free = free_buildings(&m, 10_000);
    let grid = &m.sim().grid;
    let pos: Vec<[f32; 2]> = grid.buildings.iter().map(|i| i.centroid).collect();
    let scale: Vec<f32> = (0..pos.len() as u32).map(|b| band_scale(&m, b)).collect();
    let centres = |a: u32, b: u32| ((pos[a as usize][0] - pos[b as usize][0]).powi(2) + (pos[a as usize][1] - pos[b as usize][1]).powi(2)).sqrt();
    let walls = |a: u32, b: u32| level::dist2_between_polygons(&grid.buildings[a as usize].polygon, &grid.buildings[b as usize].polygon).sqrt();
    // A buff's radius (60 m) is measured from its building's walls to the
    // garrison's, and scales with the buff building's band.
    let reaches = |buff: u32, g: u32| walls(buff, g) <= 60.0 * scale[buff as usize];
    // A garrison `near` three buff buildings reach: the first a big building
    // only reaching it thanks to its band, the second only from its walls
    // (the centroids are farther apart than its radius); and a garrison
    // `far` none of them reaches.
    let (near, buffs, far) = free
        .iter()
        .find_map(|&g| {
            let mut bs: Vec<u32> = free.iter().copied().filter(|&b| b != g && reaches(b, g)).collect();
            let b0 = bs.remove(bs.iter().position(|&b| scale[b as usize] > 1.0 && walls(b, g) > 60.0)?);
            let b1 = bs.remove(bs.iter().position(|&b| centres(b, g) > 60.0 * scale[b as usize])?);
            let buffs = [b0, b1, *bs.first()?];
            let far = free.iter().copied().find(|&f| f != g && !buffs.contains(&f) && buffs.iter().all(|&b| !reaches(b, f)))?;
            Some((g, buffs, far))
        })
        .expect("a garrison three buff buildings reach");
    let tower = |m: &Match, b: u32| m.sim().towers.iter().find(|t| t.building == b).unwrap().weapon;
    let base = |b: u32| 40.0 * scale[b as usize];
    let close = |a: f32, b: f32| (a - b).abs() < 1e-3;

    // A buff placed before the garrison applies to it.
    m.apply(Action::PlayCard { hand_index: hand_index_of(&m, "observation_post"), target: Target::Buildings(vec![buffs[0]]) }).unwrap();
    m.apply(Action::PlayCard { hand_index: hand_index_of(&m, "rifles"), target: Target::Buildings(vec![near, far]) }).unwrap();
    assert!(close(tower(&m, near).range_m, base(near) * 1.15), "{:?}", tower(&m, near));
    assert_eq!(tower(&m, far).range_m, base(far), "out of reach: no buff");
    // A second buff of the same kind doesn't stack: +15%, not +30%, the
    // older one applying (a tie); a fire-rate buff combines with it.
    m.apply(Action::PlayCard { hand_index: hand_index_of(&m, "observation_post"), target: Target::Buildings(vec![buffs[1]]) }).unwrap();
    assert!(close(tower(&m, near).range_m, base(near) * 1.15), "{:?}", tower(&m, near));
    m.apply(Action::PlayCard { hand_index: hand_index_of(&m, "ammo_depot"), target: Target::Buildings(vec![buffs[2]]) }).unwrap();
    assert_eq!(tower(&m, near).period_ticks, cfg.period_ticks(2.0 * 1.25));
    assert_eq!(tower(&m, far).period_ticks, cfg.period_ticks(2.0));
    assert!(close(tower(&m, near).range_m, base(near) * 1.15));
    assert_eq!(tower(&m, far).range_m, base(far));
    let id = |m: &Match, b: u32| m.structure_of_building(b).unwrap().id;
    let on_near: Vec<AppliedBuff> = m.applied_buffs().into_iter().filter(|a| a.building == near).collect();
    assert_eq!(
        on_near,
        [
            AppliedBuff { building: near, structure: id(&m, buffs[0]), buff: BuffType::Range, bonus: 0.15 },
            AppliedBuff { building: near, structure: id(&m, buffs[2]), buff: BuffType::FireRate, bonus: 0.25 },
        ]
    );
    assert!(m.applied_buffs().iter().all(|a| a.building != far));
    assert_eq!(m.structures()[2].kind, StructureKind::Buff { building: buffs[1] });
    // Buffs are building cards: one card per building, one building per buff.
    assert_eq!(m.structure_of_building(buffs[0]).unwrap().card, "observation_post");
    m.debug_edit_cards(DebugCardEdit::Supply(50));
    // Pulling a buff down takes its bonus away: the other Observation post
    // applies in its place.
    m.apply(Action::PullDown { placement_id: id(&m, buffs[0]) }).unwrap();
    assert!(close(tower(&m, near).range_m, base(near) * 1.15), "{:?}", tower(&m, near));
    assert_eq!(tower(&m, near).period_ticks, cfg.period_ticks(2.5));
    assert_eq!(m.applied_buffs().iter().find(|a| a.building == near && a.buff == BuffType::Range).unwrap().structure, id(&m, buffs[1]));
    let op = hand_index_of(&m, "observation_post");
    assert_eq!(m.apply(Action::PlayCard { hand_index: op, target: Target::Buildings(vec![near]) }), Err(ActionError::BuildingHasCard { building: near }));
    assert_eq!(m.apply(Action::PlayCard { hand_index: op, target: Target::Buildings(vec![buffs[1]]) }), Err(ActionError::BuildingHasCard { building: buffs[1] }));
    assert_eq!(
        m.apply(Action::PlayCard { hand_index: op, target: Target::Buildings(vec![buffs[0], free[0]]) }),
        Err(ActionError::TooManyBuildings { card: "observation_post".into(), max: 1 })
    );
    m.apply(Action::PullDown { placement_id: id(&m, buffs[1]) }).unwrap();
    assert_eq!(tower(&m, near).range_m, base(near));
}

#[test]
fn of_two_range_buffs_only_the_larger_applies() {
    // A made-up stronger Observation post (+40% range).
    let mut db = relaxed();
    let mut strong = db.get("observation_post").unwrap().clone();
    strong.id = "strong_post".into();
    strong.effect = Effect::GarrisonBuff { radius_m: 60.0, range_bonus: 0.4, fire_rate_bonus: 0.0 };
    db.cards.push(strong);
    let deck = ids(&[("rifles", 4), ("observation_post", 8), ("strong_post", 8)]);
    let mut m = (1..500)
        .map(|seed| Match::new_with_cards(&marais(), common::cfg(), db.clone(), MatchSetup::new(seed, &common::cfg()).with_deck(deck.clone())).unwrap())
        .find(|m| ["rifles", "observation_post", "strong_post"].iter().all(|c| m.hand_ids().contains(c)))
        .expect("a seed deals all three");
    m.debug_edit_cards(DebugCardEdit::Supply(50));
    let free = free_buildings(&m, 10_000);
    let grid = &m.sim().grid;
    let reaches = |buff: u32, g: u32| level::dist2_between_polygons(&grid.buildings[buff as usize].polygon, &grid.buildings[g as usize].polygon).sqrt() <= 60.0 * band_scale(&m, buff);
    let (g, a, b) = free
        .iter()
        .find_map(|&g| {
            let mut bs = free.iter().copied().filter(|&b| b != g && reaches(b, g));
            Some((g, bs.next()?, bs.next()?))
        })
        .expect("a garrison two buff buildings reach");
    m.apply(Action::PlayCard { hand_index: hand_index_of(&m, "rifles"), target: Target::Buildings(vec![g]) }).unwrap();
    let range = |m: &Match| m.sim().towers.iter().find(|t| t.building == g).unwrap().weapon.range_m;
    let base = range(&m);
    // The stronger one, placed second, outranks the older.
    m.apply(Action::PlayCard { hand_index: hand_index_of(&m, "observation_post"), target: Target::Buildings(vec![a]) }).unwrap();
    m.apply(Action::PlayCard { hand_index: hand_index_of(&m, "strong_post"), target: Target::Buildings(vec![b]) }).unwrap();
    assert!((range(&m) - base * 1.4).abs() < 1e-3, "{} vs {base}", range(&m));
    let strong_id = m.structure_of_building(b).unwrap().id;
    assert_eq!(m.applied_buffs(), [AppliedBuff { building: g, structure: strong_id, buff: BuffType::Range, bonus: 0.4 }]);
}

#[test]
fn buff_cards_are_played_in_prep_on_one_building() {
    let db = CardDb::default_cards();
    for (id, range, rate) in [("observation_post", 0.15, 0.0), ("ammo_depot", 0.0, 0.25)] {
        let c = db.get(id).unwrap();
        assert_eq!((c.kind, c.effect.target_kind()), (CardKind::Buff, TargetKind::Buildings));
        assert_eq!(c.effect, Effect::GarrisonBuff { radius_m: 60.0, range_bonus: range, fire_rate_bonus: rate });
    }
    assert_eq!((db.get("observation_post").unwrap().rarity, db.get("ammo_depot").unwrap().rarity), (Rarity::Common, Rarity::Uncommon));
}

/// A single-wave sim with a few civilians and frozen, harmless zombies.
fn frozen_sim() -> Sim {
    let mut cfg = common::cfg();
    cfg.zombie_speed = 0.0;
    cfg.bite_radius_m = 0.0;
    cfg.civilian_wander_speed = 0.0;
    cfg.civilian_flee_speed = 0.0;
    Sim::new(&marais(), cfg, 40, 31)
}

#[test]
fn mortar_splash_and_minimum_range() {
    let db = CardDb::default_cards();
    let Effect::Garrison { weapon, .. } = db.get("mortar").unwrap().effect.clone() else { panic!() };
    let mut sim = frozen_sim();
    let w = weapon.weapon(&sim.cfg);
    assert_eq!((w.min_range_m, w.splash_m, w.period_ticks), (20.0, 8.0, 40));
    let [tx, ty] = sim.to_sim(0.0, 0.0);
    sim.towers.push(Tower::garrison(0, tx, ty, w));
    // A zombie inside the minimum range is never targeted.
    sim.force_zombie(0, tx + 10.0, ty);
    sim.start_without_outbreak();
    for _ in 0..60 {
        sim.step();
    }
    assert_eq!(sim.towers[0].shots, 0, "within the minimum range");
    assert_eq!(sim.hp[0], sim.cfg.zombie_hp);
    // Target at 50 m; a second zombie 5 m from it is splashed, one 15 m away is not.
    sim.force_zombie(1, tx, ty + 50.0);
    sim.force_zombie(2, tx + 4.0, ty + 53.0);
    sim.force_zombie(3, tx - 15.0, ty + 50.0);
    sim.step();
    assert_eq!(sim.towers[0].shots, 1);
    let hp = sim.cfg.zombie_hp - w.damage;
    assert_eq!((sim.hp[0], sim.hp[1], sim.hp[2], sim.hp[3]), (sim.cfg.zombie_hp, hp, hp, sim.cfg.zombie_hp));
    // Slow: the next shot comes 40 ticks later and kills both.
    for _ in 0..39 {
        sim.step();
    }
    assert_eq!(sim.towers[0].shots, 1);
    sim.step();
    assert_eq!(sim.towers[0].shots, 2);
    assert_eq!((sim.state[1], sim.state[2]), (sim_core::sim::DEAD, sim_core::sim::DEAD));
    assert_eq!(sim.towers[0].kills, 2);
}

#[test]
fn fences_from_cards_have_their_length_and_hp() {
    let mut m = match_with(common::cfg(), ids(&[("heavy_stockade", 10), ("light_fence", 10)]), 32);
    let [cx, cy] = m.center();
    let s = hand_index_of(&m, "heavy_stockade");
    // 100 m max: a 150 m open line is refused, with a reason.
    let line = |y: f32, len: f32| vec![[cx - len / 2.0, cy + y], [cx + len / 2.0, cy + y]];
    let long: Vec<[f32; 2]> = (0..6).map(|k| [cx - 60.0 + 24.0 * k as f32, cy + 2.0 * (k % 2) as f32]).collect();
    let l = m.fence_length_m(&long).unwrap();
    assert!(l > 30.0 && l < 100.0, "test line is {l} m");
    // The limit, on a stockade shortened to 30 m (no straight 100 m street here).
    let mut short = relaxed();
    short.cards.iter_mut().find(|c| c.id == "heavy_stockade").unwrap().effect = Effect::Fence { length_m: 30.0, cell_hp: 2400.0 };
    let cfg = common::cfg();
    let mut m2 = Match::new_with_cards(&marais(), cfg.clone(), short, MatchSetup::new(32, &cfg).with_deck(vec!["heavy_stockade".into(); 20])).unwrap();
    let e = m2.apply(Action::PlayCard { hand_index: 0, target: Target::Polyline(long.clone()) }).unwrap_err();
    assert!(matches!(&e, ActionError::Placement { reason } if reason.contains("allows 30 m")), "{e}");
    assert_eq!(m.apply(Action::PlayCard { hand_index: s, target: Target::Point([cx, cy]) }), Err(ActionError::WrongTarget { card: "heavy_stockade".into(), expected: TargetKind::Polyline }));
    m.apply(Action::PlayCard { hand_index: s, target: Target::Polyline(line(-50.0, 30.0)) }).unwrap();
    let st = m.structures()[0].clone();
    let StructureKind::Fence { cells, cell_hp, length_m, .. } = &st.kind else { panic!() };
    assert_eq!(*cell_hp, 2400.0);
    assert!(*length_m <= 100.0 && !cells.is_empty());
    assert!(cells.iter().all(|&c| m.sim().grid.kind[c as usize] == FENCE && m.sim().grid.fence_hp[c as usize] == 2400.0));
    assert_eq!(m.structure_at_cell(cells[0]).unwrap().id, st.id);
    {
        let f = m.hand().into_iter().find(|c| c.card == "light_fence").expect("light fence in hand");
        m.apply(Action::PlayCard { hand_index: f.hand_index, target: Target::Polyline(line(-60.0, 30.0)) }).unwrap();
        let StructureKind::Fence { cells, cell_hp, .. } = &m.structures()[1].kind else { panic!() };
        assert_eq!(*cell_hp, 300.0);
        assert!(cells.iter().all(|&c| m.sim().grid.fence_hp[c as usize] == 300.0));
    }
    // Zombies chew at 10 hp/s: a stockade cell takes 240 zombie-seconds.
    let cfg = common::cfg();
    assert_eq!(2400.0 / cfg.zombie_fence_dps, 240.0);
}

#[test]
fn checkpoint_is_a_common_fortification_of_two_gates() {
    let db = CardDb::default_cards();
    let c = db.get("checkpoint").expect("checkpoint card");
    assert_eq!((c.rarity, c.kind, c.cost), (Rarity::Common, CardKind::Fortification, 1));
    assert!(matches!(c.effect, Effect::Gate { gates: 2, cell_hp, .. } if cell_hp == 600.0), "{:?}", c.effect);
    assert_eq!(c.effect.target_kind(), TargetKind::Points);
}

/// A match with a light fence placed across open ground north of the
/// centre (prep of wave 1), checkpoints in hand. Returns the fence's line.
fn fenced_with_checkpoints(seed: u64) -> (Match, Vec<[f32; 2]>) {
    let mut m = match_with(common::cfg(), ids(&[("light_fence", 10), ("checkpoint", 10)]), seed);
    while !(m.hand_ids().contains(&"light_fence") && m.hand_ids().contains(&"checkpoint")) {
        m.apply(Action::Mulligan).unwrap();
    }
    let [cx, cy] = m.center();
    let line = vec![[cx - 20.0, cy - 50.0], [cx + 20.0, cy - 50.0]];
    m.apply(Action::PlayCard { hand_index: hand_index_of(&m, "light_fence"), target: Target::Polyline(line.clone()) }).unwrap();
    (m, line)
}

/// A point on the fence's line at `t` (0..1), at a fence cell's centre.
fn on_fence(m: &Match, line: &[[f32; 2]], t: f32) -> [f32; 2] {
    let g = &m.sim().grid;
    let p = [line[0][0] + (line[1][0] - line[0][0]) * t, line[0][1]];
    let c = g.cell_of(p[0], p[1]);
    assert_eq!(g.kind[c], FENCE, "the test point is on the fence");
    g.cell_center(c)
}

#[test]
fn gates_can_only_be_placed_on_fences() {
    let (mut m, line) = fenced_with_checkpoints(41);
    let fence = m.structures()[0].clone();
    let StructureKind::Fence { cells: fence_cells, .. } = &fence.kind else { panic!() };
    let k = hand_index_of(&m, "checkpoint");
    let [cx, cy] = m.center();
    let off = [cx, cy - 30.0];
    assert_ne!(m.sim().grid.kind[m.sim().grid.cell_of(off[0], off[1])], FENCE, "the test point is off the fence");
    let (a, b) = (on_fence(&m, &line, 0.25), on_fence(&m, &line, 0.75));
    let refused = |m: &mut Match, t: Target| m.apply(Action::PlayCard { hand_index: k, target: t }).unwrap_err();
    // The Marais's OSM walls hold gates of their own (#44).
    let gates = |m: &Match| m.sim().grid.kind.iter().filter(|&&k| k == GATE).count();
    let osm_gates = gates(&m);
    assert_eq!(refused(&mut m, Target::Point(a)), ActionError::WrongTarget { card: "checkpoint".into(), expected: TargetKind::Points });
    assert!(matches!(refused(&mut m, Target::Points(vec![a, off])), ActionError::Placement { reason } if reason.contains("fence")));
    assert!(matches!(refused(&mut m, Target::Points(vec![a, b, a])), ActionError::Placement { reason } if reason.contains("at most 2")));
    assert!(matches!(refused(&mut m, Target::Points(vec![])), ActionError::Placement { .. }));
    assert_eq!(gates(&m), osm_gates, "a refused play places nothing");
    let supply = m.supply();
    m.apply(Action::PlayCard { hand_index: k, target: Target::Points(vec![a, b]) }).unwrap();
    assert_eq!(m.supply(), supply - 1);
    let gate = m.structures()[1].clone();
    let StructureKind::Fence { cells, cell_hp, gate: true, taken_over, .. } = &gate.kind else { panic!("{:?}", gate.kind) };
    assert_eq!(*cell_hp, 600.0);
    let g = &m.sim().grid;
    assert!(cells.len() >= 2 && cells.iter().all(|&c| g.kind[c as usize] == GATE && g.fence_hp[c as usize] == 600.0));
    assert!(cells.iter().all(|c| fence_cells.contains(c)), "gates sit on the fence's cells");
    assert!(cells.contains(&(g.cell_of(a[0], a[1]) as u32)) && cells.contains(&(g.cell_of(b[0], b[1]) as u32)), "one gate at each point");
    assert_eq!(taken_over.len(), cells.len(), "the fence gave its cells to the gates");
    let StructureKind::Fence { cells: left, .. } = &m.structures()[0].kind else { panic!() };
    assert!(left.iter().all(|c| !cells.contains(c)));
    assert_eq!(m.structure_at_cell(cells[0]).unwrap().id, gate.id, "a click on a gate selects it");
    // A gate is not a fence: a second checkpoint can't go on it.
    let k = hand_index_of(&m, "checkpoint");
    assert!(matches!(m.apply(Action::PlayCard { hand_index: k, target: Target::Points(vec![a]) }), Err(ActionError::Placement { .. })));
}

#[test]
fn gates_are_repaired_and_pulled_down_like_fences() {
    let (mut m, line) = fenced_with_checkpoints(42);
    let fence = m.structures()[0].clone();
    let a = on_fence(&m, &line, 0.5);
    m.apply(Action::PlayCard { hand_index: hand_index_of(&m, "checkpoint"), target: Target::Points(vec![a]) }).unwrap();
    let gate = m.structures()[1].clone();
    let StructureKind::Fence { cells, .. } = gate.kind.clone() else { panic!() };
    let h_gate = m.state_hash();
    fast_win(&mut m, 5);
    m.apply(Action::NextWave).unwrap();
    assert_eq!(m.repair_cost(gate.id), None, "intact");
    // Broken: open ground, then repaired back to a full gate.
    break_cell(&mut m, cells[0]);
    assert_eq!((m.sim().grid.kind[cells[0] as usize], m.sim().grid.fence_hp[cells[0] as usize]), (WALK, 0.0));
    let cost = m.repair_cost(gate.id).expect("a broken gate can be repaired");
    let supply = m.supply();
    m.apply(Action::Repair { fence_id: gate.id }).unwrap();
    assert_eq!(m.supply(), supply - cost);
    assert!(cells.iter().all(|&c| m.sim().grid.kind[c as usize] == GATE && m.sim().grid.fence_hp[c as usize] == 600.0), "repaired");
    assert_eq!(m.repair_cost(fence.id), None, "the fence's damage doesn't count the gate");
    // Pulled down: its cells go back to the fence, broken, to repair.
    m.apply(Action::PullDown { placement_id: gate.id }).unwrap();
    assert!(cells.iter().all(|&c| m.sim().grid.kind[c as usize] == WALK));
    let StructureKind::Fence { cells: back, .. } = &m.structures()[0].kind else { panic!() };
    let StructureKind::Fence { cells: orig, .. } = &fence.kind else { panic!() };
    assert_eq!(back, orig);
    assert!(m.repair_cost(fence.id).is_some());
    m.apply(Action::Repair { fence_id: fence.id }).unwrap();
    assert!(orig.iter().all(|&c| m.sim().grid.kind[c as usize] == FENCE));
    assert_ne!(h_gate, m.state_hash());
}

#[test]
fn quarantine_junk_stays_off_gates() {
    let cards = ["light_fence", "checkpoint", "quarantine_zone"];
    let mut m = match_with(common::cfg(), ids(&[(cards[0], 7), (cards[1], 7), (cards[2], 6)]), 43);
    while !cards.iter().all(|c| m.hand_ids().contains(c)) {
        m.apply(Action::Mulligan).unwrap();
    }
    let [cx, cy] = m.center();
    let line = vec![[cx - 20.0, cy - 50.0], [cx + 20.0, cy - 50.0]];
    m.apply(Action::PlayCard { hand_index: hand_index_of(&m, "light_fence"), target: Target::Polyline(line.clone()) }).unwrap();
    let a = on_fence(&m, &line, 0.5);
    m.apply(Action::PlayCard { hand_index: hand_index_of(&m, "checkpoint"), target: Target::Points(vec![a]) }).unwrap();
    // A zone laid along the fence and its gate: junk on the open ground on
    // either side, none on the gate (nor the fence).
    m.apply(Action::PlayCard { hand_index: hand_index_of(&m, "quarantine_zone"), target: Target::Polyline(line) }).unwrap();
    let StructureKind::Fence { cells: gate, gate: true, .. } = m.structures()[1].kind.clone() else { panic!() };
    let g = &m.sim().grid;
    assert!(gate.iter().all(|&c| g.kind[c as usize] == GATE && !g.junk[c as usize]), "junk on a gate");
    assert!(g.junk.iter().zip(&g.kind).all(|(&j, &k)| !j || k == WALK), "junk off open ground");
    assert!(g.junk.iter().any(|&j| j), "the zone has junk");
}

/// Start the wave with no outbreak left and one frozen zombie at `p`.
fn one_frozen_zombie(m: &mut Match, p: [f32; 2]) -> usize {
    m.apply(Action::StartWave).unwrap();
    clear_outbreak(m);
    let sim = m.debug_sim_mut();
    let i = (0..sim.n).find(|&i| sim.state[i] == sim_core::sim::CIVILIAN).unwrap();
    sim.force_zombie(i, p[0], p[1]);
    i
}

fn frozen_cfg() -> Config {
    let mut cfg = common::cfg();
    cfg.zombie_speed = 0.0;
    cfg.bite_radius_m = 0.0;
    cfg
}

#[test]
fn paratrooper_lands_after_ten_seconds_and_shoots() {
    let mut m = match_with(frozen_cfg(), vec!["paratrooper".into(); 20], 33);
    let [cx, cy] = m.center();
    // Target an open cell near the centre.
    let c = m.sim().grid.cell_of(cx, cy);
    let target = m.sim().grid.cell_center((c..).find(|&c| m.sim().grid.kind[c] == WALK).unwrap());
    let z = one_frozen_zombie(&mut m, target);
    let supply = m.supply();
    let t0 = m.wave_tick();
    m.apply(Action::PlayCard { hand_index: 0, target: Target::Point(target) }).unwrap();
    assert_eq!(m.supply(), supply - 2);
    let u = m.sim().towers.last().unwrap().clone();
    assert!(u.is_unit());
    assert_eq!(u.active_from, t0 + 200, "10 s at 20 Hz");
    let d = ((u.x - target[0]).powi(2) + (u.y - target[1]).powi(2)).sqrt();
    assert!(d <= 15.0 + 3.0, "lands within the scatter (+ one cell): {d}");
    assert_eq!(m.sim().grid.kind[m.sim().grid.cell_of(u.x, u.y)], WALK, "on open ground");
    assert_eq!(u.weapon.range_m, 30.0);
    for _ in 0..200 {
        m.step();
        assert_eq!(m.sim().towers.last().unwrap().shots, 0, "no shot before landing");
    }
    assert_eq!(m.sim().hp[z], m.sim().cfg.zombie_hp);
    m.step();
    assert_eq!(m.sim().towers.last().unwrap().shots, 1, "fires on landing");
    // Assault rifle: 5 shots/s, 34 damage: dead on the third shot, 8 ticks later.
    for _ in 0..8 {
        m.step();
    }
    assert_eq!(m.phase(), Phase::WaveWon);
    assert_eq!(m.sim().towers.last().unwrap().kills, 1);
    // The landing spot comes from the match seed: same seed, same spot.
    let mut m2 = match_with(frozen_cfg(), vec!["paratrooper".into(); 20], 33);
    one_frozen_zombie(&mut m2, target);
    m2.apply(Action::PlayCard { hand_index: 0, target: Target::Point(target) }).unwrap();
    let u2 = m2.sim().towers.last().unwrap();
    assert_eq!((u2.x, u2.y), (u.x, u.y));
    // Units leave at the end of the wave; outside the revealed area is refused.
    assert_eq!(m.sim().state[u.agent as usize], SOLDIER);
    m.apply(Action::NextWave).unwrap();
    assert!(m.sim().towers.iter().all(|t| !t.is_unit()));
    assert_eq!(m.sim().state[u.agent as usize], ABSENT, "the soldier leaves with its unit");
    one_frozen_zombie(&mut m, target);
    let far = m.radius_m() + 30.0;
    assert_eq!(m.apply(Action::PlayCard { hand_index: 0, target: Target::Point([cx + far, cy]) }), Err(ActionError::OutsideRevealed));
}

/// The agent of the last unit played (a soldier).
fn soldier_of(m: &Match) -> usize {
    m.sim().towers.last().unwrap().agent as usize
}

#[test]
fn a_paratrooper_moves_toward_and_shoots_the_nearest_zombie() {
    let mut m = match_with(frozen_cfg(), vec!["paratrooper".into(); 20], 33);
    let [cx, cy] = m.center();
    let sim = m.sim();
    let c = sim.grid.cell_of(cx, cy);
    let target = sim.grid.cell_center((c..).find(|&c| sim.grid.kind[c] == WALK).unwrap());
    let z = one_frozen_zombie(&mut m, target);
    m.apply(Action::PlayCard { hand_index: 0, target: Target::Point(target) }).unwrap();
    let a = soldier_of(&m);
    assert_eq!(m.sim().state[a], ABSENT, "not on the map before landing");
    // Move the zombie out of the rifle's 30 m range, onto open ground.
    let (lx, ly) = (m.sim().x[a], m.sim().y[a]);
    let far = {
        let g = &m.sim().grid;
        (0..g.kind.len()).filter(|&c| g.kind[c] == WALK).map(|c| g.cell_center(c)).find(|p| {
            let d2 = (p[0] - lx).powi(2) + (p[1] - ly).powi(2);
            d2 > 45.0 * 45.0 && d2 < 50.0 * 50.0
        })
    }
    .unwrap();
    {
        let sim = m.debug_sim_mut();
        sim.x[z] = far[0];
        sim.y[z] = far[1];
    }
    let dist = |m: &Match| ((m.sim().x[a] - far[0]).powi(2) + (m.sim().y[a] - far[1]).powi(2)).sqrt();
    for _ in 0..201 {
        m.step();
    }
    assert_eq!(m.sim().state[a], SOLDIER, "landed");
    let d0 = dist(&m);
    assert!(d0 > 30.0, "lands out of range: {d0}");
    assert_eq!(m.sim().towers.last().unwrap().shots, 0);
    for _ in 0..20 * 30 {
        m.step();
        if m.phase() != Phase::Running {
            break;
        }
    }
    assert_eq!(m.phase(), Phase::WaveWon, "the paratrooper walked up and shot the zombie");
    assert_eq!(m.sim().towers.last().unwrap().kills, 1);
    assert!(dist(&m) <= 30.0 + 1.0, "within range of where the zombie was: {}", dist(&m));
}

#[test]
fn a_bitten_paratrooper_turns_into_a_zombie_and_is_never_a_civilian() {
    let mut cfg = frozen_cfg();
    cfg.bite_radius_m = 0.8;
    cfg.zombie_hp = 10_000; // survives the soldier's shots
    // Civilians stand still: since the Marais has OSM walls (#44) some
    // walked past the zombie and were bitten.
    (cfg.civilian_wander_speed, cfg.civilian_flee_speed) = (0.0, 0.0);
    let delay = cfg.infection_delay_ticks as usize;
    let mut m = match_with(cfg, vec!["paratrooper".into(); 20], 33);
    let [cx, cy] = m.center();
    let sim = m.sim();
    let c = sim.grid.cell_of(cx, cy);
    let target = sim.grid.cell_center((c..).find(|&c| sim.grid.kind[c] == WALK).unwrap());
    let z = one_frozen_zombie(&mut m, target);
    let civilians = m.sim().stats.civilians;
    let start = m.wave_start_civilians();
    let threshold = m.defeat_threshold();
    m.apply(Action::PlayCard { hand_index: 0, target: Target::Point(target) }).unwrap();
    let a = soldier_of(&m);
    {
        // The zombie (a walker) waits on the landing spot; every zombie made
        // from now on rolls a runner.
        let sim = m.debug_sim_mut();
        sim.x[z] = sim.x[a] + 0.3;
        sim.y[z] = sim.y[a];
        sim.runner_chance = 1.0;
    }
    let check = |m: &Match| {
        assert_eq!(m.sim().stats.civilians, civilians, "soldiers are not civilians");
        assert_eq!((m.wave_start_civilians(), m.defeat_threshold()), (start, threshold));
    };
    for _ in 0..201 {
        m.step();
    }
    assert_eq!(m.sim().state[a], SOLDIER);
    check(&m);
    m.step();
    assert_eq!(m.sim().state[a], INFECTED, "bitten the tick after landing");
    assert_eq!(m.sim().stats.bites, 1);
    check(&m);
    let shots = m.sim().towers.last().unwrap().shots;
    for _ in 0..delay - 1 {
        m.step();
    }
    assert_eq!(m.sim().state[a], INFECTED, "still infected one tick before the delay");
    m.step();
    assert_eq!(m.sim().state[a], ZOMBIE, "turned after the infection delay");
    // A bitten soldier rolls its zombie type like a civilian.
    assert_eq!((m.sim().zombie_type[a], m.sim().hp[a]), (RUNNER, m.sim().cfg.runner_hp));
    assert_eq!(m.sim().stats.zombies, 2);
    assert_eq!(m.sim().towers.last().unwrap().shots, shots, "an infected soldier no longer shoots");
    check(&m);
}

/// An open cell near the level centre.
fn open_near_centre(m: &Match) -> [f32; 2] {
    let [cx, cy] = m.center();
    let g = &m.sim().grid;
    g.cell_center((g.cell_of(cx, cy)..).find(|&c| g.kind[c] == WALK).unwrap())
}

/// An open cell between `lo` and `hi` meters (straight line) from `p`.
fn open_between(m: &Match, p: [f32; 2], lo: f32, hi: f32) -> [f32; 2] {
    let g = &m.sim().grid;
    (0..g.kind.len())
        .filter(|&c| g.kind[c] == WALK)
        .map(|c| g.cell_center(c))
        .find(|q| {
            let d2 = (q[0] - p[0]).powi(2) + (q[1] - p[1]).powi(2);
            d2 > lo * lo && d2 < hi * hi
        })
        .unwrap()
}

/// Plays the troop `card` (in prep) at `target`; returns its soldiers' agents.
fn deploy(m: &mut Match, card: &str, target: Target) -> Vec<usize> {
    let before = m.sim().towers.len();
    m.apply(Action::PlayCard { hand_index: hand_index_of(m, card), target }).unwrap();
    m.sim().towers[before..].iter().map(|t| t.agent as usize).collect()
}

#[test]
fn a_troop_is_played_in_prep_and_deploys_at_the_wave_start_for_the_whole_wave() {
    let mut m = match_with(frozen_cfg(), ids(&[("police_patrol", 20)]), 33);
    let p = open_near_centre(&m);
    assert_eq!(m.phase(), Phase::Prep);
    let supply = m.supply();
    let agents = deploy(&mut m, "police_patrol", Target::Point(p));
    assert_eq!(m.supply(), supply - 2);
    assert_eq!(agents.len(), 2, "2 officers");
    let spots: Vec<[f32; 2]> = agents.iter().map(|&a| [m.sim().x[a], m.sim().y[a]]).collect();
    for (k, &a) in agents.iter().enumerate() {
        assert_eq!(m.sim().state[a], ABSENT, "not on the map in prep");
        assert!(dist(&m, a, p) <= 5.0 + 1.5, "within the scatter (+ a cell)");
        assert_eq!(m.sim().grid.kind[m.sim().grid.cell_of(spots[k][0], spots[k][1])], WALK);
    }
    // Prep goes on (its ticks count) before the wave starts.
    for _ in 0..50 {
        m.step();
    }
    assert!(agents.iter().all(|&a| m.sim().state[a] == ABSENT));
    let z = {
        let q = open_between(&m, p, 150.0, 200.0);
        one_frozen_zombie(&mut m, q)
    };
    m.step();
    for (k, &a) in agents.iter().enumerate() {
        assert_eq!(m.sim().state[a], SOLDIER, "deployed on the first tick");
        assert!(dist(&m, a, spots[k]) < 1.0, "where it was played");
    }
    // Still there late in the wave, then gone with the next prep.
    for _ in 0..20 * 60 {
        m.step();
    }
    assert!(agents.iter().all(|&a| m.sim().state[a] == SOLDIER));
    m.debug_sim_mut().force_kill(z);
    m.step();
    assert_eq!(m.phase(), Phase::WaveWon);
    m.apply(Action::NextWave).unwrap();
    assert!(m.sim().towers.iter().all(|t| !t.is_unit()));
    assert!(agents.iter().all(|&a| m.sim().state[a] == ABSENT));
    // A troop can't be called in during a wave.
    {
        let q = open_between(&m, p, 150.0, 200.0);
        one_frozen_zombie(&mut m, q)
    };
    let h = hand_index_of(&m, "police_patrol");
    assert!(matches!(m.apply(Action::PlayCard { hand_index: h, target: Target::Point(p) }), Err(ActionError::CardWrongPhase { .. })));
}

#[test]
fn an_infantry_squad_hunts_the_nearest_zombie() {
    let mut m = match_with(frozen_cfg(), ids(&[("infantry_squad", 20)]), 33);
    let p = open_near_centre(&m);
    let agents = deploy(&mut m, "infantry_squad", Target::Point(p));
    assert_eq!(agents.len(), 4);
    let far = open_between(&m, p, 55.0, 60.0);
    one_frozen_zombie(&mut m, far);
    m.step();
    assert!(agents.iter().all(|&a| dist(&m, a, far) > 40.0), "deployed out of range");
    for _ in 0..20 * 40 {
        m.step();
        if m.phase() != Phase::Running {
            break;
        }
    }
    assert_eq!(m.phase(), Phase::WaveWon, "the squad walked up and shot the zombie");
    assert!(agents.iter().any(|&a| dist(&m, a, far) <= 40.0 + 1.0));
}

#[test]
fn a_police_patrol_never_strays_more_than_its_radius_from_its_point() {
    let mut m = match_with(frozen_cfg(), ids(&[("police_patrol", 20)]), 33);
    let p = open_near_centre(&m);
    let agents = deploy(&mut m, "police_patrol", Target::Point(p));
    // Out of reach: 30 m of guard radius + 25 m of pistol range is less.
    let far = open_between(&m, p, 65.0, 70.0);
    let z = one_frozen_zombie(&mut m, far);
    m.step();
    let start: Vec<f32> = agents.iter().map(|&a| dist(&m, a, far)).collect();
    for _ in 0..20 * 40 {
        m.step();
        for &a in &agents {
            assert!(dist(&m, a, p) <= 30.0 + 1.5, "strayed {} m", dist(&m, a, p));
        }
    }
    assert!(agents.iter().zip(&start).any(|(&a, &d0)| dist(&m, a, far) < d0 - 5.0), "walked toward the zombie");
    assert_eq!((m.phase(), m.sim().state[z]), (Phase::Running, ZOMBIE), "out of the guards' reach");
}

#[test]
fn an_escort_team_follows_the_fleeing_civilians_nearby() {
    let mut cfg = frozen_cfg();
    let mut m = match_with(cfg.clone(), ids(&[("escort_team", 20)]), 33);
    let p = open_near_centre(&m);
    let agents = deploy(&mut m, "escort_team", Target::Point(p));
    // Far from the only zombie, every civilian is asleep: the escort holds.
    {
        let q = open_between(&m, p, 150.0, 200.0);
        one_frozen_zombie(&mut m, q)
    };
    m.step();
    let spots: Vec<[f32; 2]> = agents.iter().map(|&a| [m.sim().x[a], m.sim().y[a]]).collect();
    for _ in 0..40 {
        m.step();
    }
    for (k, &a) in agents.iter().enumerate() {
        assert!(dist(&m, a, spots[k]) < 0.5, "no one to escort: holds");
    }
    // Same match with every civilian awake: the escort heads for the middle
    // of those within 60 m.
    cfg.wake_radius_m = 1000.0;
    let mut m = match_with(cfg, ids(&[("escort_team", 20)]), 33);
    let agents = deploy(&mut m, "escort_team", Target::Point(p));
    {
        let q = open_between(&m, p, 150.0, 200.0);
        one_frozen_zombie(&mut m, q)
    };
    m.step();
    let a = agents[0];
    let centre = |m: &Match| {
        let s = m.sim();
        let near: Vec<usize> = (0..s.n).filter(|&j| s.state[j] == sim_core::sim::CIVILIAN && dist(m, a, [s.x[j], s.y[j]]) <= 60.0).collect();
        let k = near.len() as f32;
        [near.iter().map(|&j| s.x[j]).sum::<f32>() / k, near.iter().map(|&j| s.y[j]).sum::<f32>() / k]
    };
    let c0 = centre(&m);
    let d0 = dist(&m, a, c0);
    assert!(d0 > 8.0, "not already among them: {d0}");
    for _ in 0..40 {
        m.step();
    }
    // 2 s at 4 m/s, toward where they were (they flee meanwhile).
    let d1 = dist(&m, a, c0);
    assert!(d1 < d0 - 5.0, "went for the fleeing civilians: {d0} -> {d1}");
}

#[test]
fn a_bitten_troop_soldier_turns_and_is_never_a_civilian() {
    let mut cfg = frozen_cfg();
    cfg.bite_radius_m = 0.8;
    cfg.zombie_hp = 10_000; // survives the shots
    let delay = cfg.infection_delay_ticks as usize;
    let mut m = match_with(cfg, ids(&[("infantry_squad", 20)]), 33);
    let p = open_near_centre(&m);
    let agents = deploy(&mut m, "infantry_squad", Target::Point(p));
    let a = agents[0];
    let z = one_frozen_zombie(&mut m, p);
    let civilians = m.sim().stats.civilians;
    {
        let sim = m.debug_sim_mut();
        sim.x[z] = sim.x[a] + 0.3;
        sim.y[z] = sim.y[a];
    }
    m.step();
    m.step();
    assert_eq!(m.sim().state[a], INFECTED, "bitten");
    for _ in 0..delay {
        m.step();
    }
    assert_eq!(m.sim().state[a], ZOMBIE, "turned");
    assert_eq!(m.sim().stats.civilians, civilians, "soldiers are not civilians");
}

#[test]
fn an_armored_patrol_loops_its_route_from_the_wave_start() {
    let mut m = match_with(frozen_cfg(), ids(&[("armored_patrol", 20)]), 35);
    let [cx, cy] = m.center();
    let h = hand_index_of(&m, "armored_patrol");
    assert_eq!(
        m.apply(Action::PlayCard { hand_index: h, target: Target::Point([cx, cy]) }),
        Err(ActionError::WrongTarget { card: "armored_patrol".into(), expected: TargetKind::Polyline })
    );
    let route = vec![[cx - 45.0, cy + 30.0], [cx - 45.0, cy - 30.0]];
    m.apply(Action::PlayCard { hand_index: h, target: Target::Polyline(route.clone()) }).unwrap();
    let k = m.sim().towers.len() - 1;
    let car = &m.sim().towers[k];
    assert_eq!((car.agent, car.hp, car.max_hp), (sim_core::sim::NONE, 1000.0, 1000.0), "a vehicle: no agent to bite");
    for _ in 0..30 {
        m.step(); // prep: it waits
    }
    assert_eq!((m.sim().towers[k].x, m.sim().towers[k].y), (route[0][0], route[0][1]));
    one_frozen_zombie(&mut m, [cx + 100.0, cy]);
    let y = |m: &Match| m.sim().towers[k].y;
    // 5 m/s: 60 m out in 12 s, 60 m back in 12 s, then out again.
    for _ in 0..40 {
        m.step();
    }
    assert!((route[0][1] - y(&m) - 10.0).abs() < 0.1, "10 m after 2 s: {}", route[0][1] - y(&m));
    for _ in 0..200 + 240 + 40 {
        m.step();
    }
    assert!((route[0][1] - y(&m) - 10.0).abs() < 0.5, "back past its start and out again: {}", route[0][1] - y(&m));
}

#[test]
fn zombies_clawing_at_an_armored_patrol_wreck_it_at_zero_hp() {
    let mut cfg = frozen_cfg();
    cfg.zombie_hp = 10_000; // survives the machine gun
    let mut m = match_with(cfg, ids(&[("armored_patrol", 20)]), 35);
    let s = open_near_centre(&m);
    let route = vec![s, [s[0], s[1] - 60.0]];
    m.apply(Action::PlayCard { hand_index: 0, target: Target::Polyline(route.clone()) }).unwrap();
    let k = m.sim().towers.len() - 1;
    // A zombie at the car's start, within reach: it claws at 10 HP/s.
    one_frozen_zombie(&mut m, s);
    m.debug_sim_mut().towers[k].hp = 2.0;
    for _ in 0..4 {
        m.step();
    }
    let car = m.sim().towers[k].clone();
    assert_eq!(car.hp, 0.0, "wrecked at 0 HP");
    assert!(car.overrun());
    for _ in 0..100 {
        m.step();
    }
    let after = &m.sim().towers[k];
    assert_eq!((after.x, after.y, after.shots), (car.x, car.y, car.shots), "a wreck neither moves nor fires");
}

#[test]
fn strikes_hit_an_area_after_their_delay() {
    let mut m = match_with(frozen_cfg(), ids(&[("grenades", 10), ("napalm", 10)]), 34);
    let [cx, cy] = m.center();
    let near = one_frozen_zombie(&mut m, [cx + 5.0, cy]);
    let far = {
        let sim = m.debug_sim_mut();
        let i = (0..sim.n).find(|&i| sim.state[i] == sim_core::sim::CIVILIAN).unwrap();
        sim.force_zombie(i, cx + 14.0, cy);
        i
    };
    let hp = m.sim().cfg.zombie_hp;
    assert!(m.hand_ids().contains(&"grenades") && m.hand_ids().contains(&"napalm"), "{:?}", m.hand_ids());
    {
        let g = hand_index_of(&m, "grenades");
        m.apply(Action::PlayCard { hand_index: g, target: Target::Point([cx, cy]) }).unwrap();
        for _ in 0..20 {
            m.step();
        }
        assert_eq!(m.sim().hp[near], hp, "1 s delay");
        m.step();
        assert_eq!(m.sim().state[near], sim_core::sim::DEAD, "inside 8 m");
        assert_eq!((m.sim().state[far], m.sim().hp[far]), (ZOMBIE, hp), "outside 8 m");
        assert_eq!(m.sim().effects[0].kills, 1);
    }
    {
        let n = hand_index_of(&m, "napalm");
        // Napalm: 3 s delay, then 25 per second: 4 pulses kill.
        m.apply(Action::PlayCard { hand_index: n, target: Target::Point([cx + 10.0, cy]) }).unwrap();
        for _ in 0..60 {
            m.step();
        }
        assert_eq!(m.sim().hp[far], hp);
        m.step();
        assert_eq!(m.sim().hp[far], hp - 25);
        for _ in 0..60 {
            m.step();
        }
        assert_eq!(m.sim().state[far], sim_core::sim::DEAD);
    }
}

#[test]
fn airstrike_kills_everything_in_its_area_after_five_seconds() {
    let mut m = match_with(frozen_cfg(), ids(&[("airstrike", 20)]), 35);
    let [cx, cy] = m.center();
    let z = one_frozen_zombie(&mut m, [cx + 30.0, cy]);
    let other = {
        let sim = m.debug_sim_mut();
        let i = (0..sim.n).find(|&i| sim.state[i] == sim_core::sim::CIVILIAN).unwrap();
        sim.force_zombie(i, cx - 45.0, cy - 100.0);
        i
    };
    m.apply(Action::PlayCard { hand_index: 0, target: Target::Point([cx, cy]) }).unwrap();
    for _ in 0..100 {
        m.step();
    }
    assert_eq!(m.sim().state[z], ZOMBIE);
    m.step();
    assert_eq!(m.sim().state[z], sim_core::sim::DEAD);
    assert_eq!(m.sim().state[other], ZOMBIE, "outside 40 m");
}

// ------------------------------------------------------------------ upkeep

#[test]
fn repair_and_pull_down() {
    let cfg = common::cfg();
    let mc = cfg.match_.clone();
    let mut m = match_with(cfg, ids(&[("light_fence", 10), ("rifles", 10)]), 36);
    let [cx, cy] = m.center();
    let ensure = |m: &mut Match| {
        if !(m.hand_ids().contains(&"light_fence") && m.hand_ids().contains(&"rifles")) {
            m.apply(Action::Mulligan).unwrap();
        }
    };
    ensure(&mut m);
    let f = hand_index_of(&m, "light_fence");
    m.apply(Action::PlayCard { hand_index: f, target: Target::Polyline(vec![[cx - 20.0, cy - 50.0], [cx + 20.0, cy - 50.0]]) }).unwrap();
    let fence = m.structures()[0].clone();
    let r = hand_index_of(&m, "rifles");
    m.apply(Action::PlayCard { hand_index: r, target: Target::Buildings(free_buildings(&m, 3)) }).unwrap();
    let garrison = m.structures()[1].clone();
    assert_eq!(m.repair_cost(fence.id), None, "intact");
    assert_eq!(m.apply(Action::Repair { fence_id: fence.id }), Err(ActionError::NothingToRepair { fence_id: fence.id }));
    assert_eq!(m.apply(Action::Repair { fence_id: garrison.id }), Err(ActionError::NothingToRepair { fence_id: garrison.id }));
    assert_eq!(m.apply(Action::PullDown { placement_id: 999 }), Err(ActionError::NoSuchStructure { placement_id: 999 }));

    // Same prep: pulling down refunds everything and gives the card back.
    let (supply, hand, discard) = (m.supply(), m.hand_ids().len(), m.discard_count());
    assert_eq!(m.pull_down_refund(garrison.id), Some(3));
    m.apply(Action::PullDown { placement_id: garrison.id }).unwrap();
    assert_eq!((m.supply(), m.hand_ids().len(), m.discard_count()), (supply + 3, hand + 1, discard - 1));
    assert_eq!(*m.hand_ids().last().unwrap(), "rifles");
    assert!(m.sim().towers.is_empty());
    let r = hand_index_of(&m, "rifles");
    m.apply(Action::PlayCard { hand_index: r, target: Target::Buildings(free_buildings(&m, 3)) }).unwrap();
    let garrison = m.structures()[1].clone();

    // Next wave: damage the fence (half hp everywhere, one cell broken).
    fast_win(&mut m, 5);
    m.apply(Action::NextWave).unwrap();
    let StructureKind::Fence { cells, cell_hp, .. } = fence.kind.clone() else { panic!() };
    {
        let s = m.debug_sim_mut();
        for &c in &cells {
            s.grid.fence_hp[c as usize] = cell_hp * 0.5;
        }
        s.debug_break_fence_cell(cells[0] as usize);
    }
    let n = cells.len() as f32;
    let missing = 0.5 * cell_hp * (n - 1.0) + cell_hp;
    let share = missing / (n * cell_hp);
    let cost = (fence.cost as f32 * mc.repair_cost_factor * share).ceil() as u32;
    assert_eq!(m.repair_cost(fence.id), Some(cost.max(1)));
    let condition = 1.0 - share;
    assert_eq!(m.pull_down_refund(fence.id), Some((fence.cost as f32 * mc.pull_down_refund * condition).floor() as u32));
    let s0 = m.supply();
    m.apply(Action::Repair { fence_id: fence.id }).unwrap();
    assert_eq!(m.supply(), s0 - cost.max(1));
    assert!(cells.iter().all(|&c| m.sim().grid.kind[c as usize] == FENCE && m.sim().grid.fence_hp[c as usize] == cell_hp), "repaired, broken cell too");

    // Older structures refund part of their cost; the card stays in the discard.
    let (s1, hand1, discard1) = (m.supply(), m.hand_ids().len(), m.discard_count());
    let refund = (garrison.cost as f32 * mc.pull_down_refund).floor() as u32;
    m.apply(Action::PullDown { placement_id: garrison.id }).unwrap();
    assert_eq!((m.supply(), m.hand_ids().len(), m.discard_count()), (s1 + refund, hand1, discard1));
    assert!(m.sim().towers.is_empty());
    m.apply(Action::PullDown { placement_id: fence.id }).unwrap();
    assert_eq!(m.supply(), s1 + refund + (fence.cost as f32 * mc.pull_down_refund).floor() as u32);
    assert!(cells.iter().all(|&c| m.sim().grid.kind[c as usize] == WALK));
    assert!(m.structures().is_empty());
}

// ------------------------------------------------------------------ retries

#[test]
fn retry_restores_hand_deck_supply_and_structures() {
    let mut m = starter(37);
    fast_win(&mut m, 20);
    m.apply(Action::NextWave).unwrap();
    let prep = m.state_hash();
    let snap = |m: &Match| (m.supply(), m.hand_ids().iter().map(|s| s.to_string()).collect::<Vec<_>>(), m.debug_deck_ids().iter().map(|s| s.to_string()).collect::<Vec<_>>(), m.discard_ids().iter().map(|s| s.to_string()).collect::<Vec<_>>(), m.structures().to_vec());
    let before = snap(&m);
    let play = |m: &mut Match| {
        m.apply(Action::Mulligan).unwrap();
        sim_core::fixture::fixture_prep_plays(m);
        m.apply(Action::StartWave).unwrap();
        for t in 0..120 {
            if t == 30 {
                let [cx, cy] = m.center();
                if let Some(c) = m.hand().into_iter().find(|c| c.playable && c.target == TargetKind::Point) {
                    m.apply(Action::PlayCard { hand_index: c.hand_index, target: Target::Point([cx, cy]) }).unwrap();
                }
            }
            m.step();
        }
        m.state_hash()
    };
    let h1 = play(&mut m);
    assert_ne!(snap(&m), before);
    m.apply(Action::RetryWave).unwrap();
    assert_eq!(snap(&m), before, "hand, deck, discard, supply and structures restored");
    assert_eq!(m.state_hash(), prep);
    assert!(m.mulligan_available(), "the mulligan is available again");
    let h2 = play(&mut m);
    assert_eq!(h1, h2, "same actions after a retry: same draws, same wave");
    // Restart: back to the first hand.
    let first = starter(37).hand_ids().iter().map(|s| s.to_string()).collect::<Vec<_>>();
    m.apply(Action::RestartMatch).unwrap();
    assert_eq!(m.hand_ids().iter().map(|s| s.to_string()).collect::<Vec<_>>(), first);
    assert_eq!(m.state_hash(), starter(37).state_hash());
}

// ------------------------------------------------------------------ outbreaks

#[test]
fn outbreaks_scale_with_squeezed_rings() {
    let cfg = common::cfg();
    let full = Match::outbreak_counts(&cfg, &cfg.match_.ring_radius_m);
    let expect: Vec<(u32, u32)> = cfg.match_.outbreak_clusters.iter().zip(&cfg.match_.inner_outbreaks).map(|(&c, &i)| (c, i)).collect();
    assert_eq!(full, expect, "full-size rings keep the config counts");
    let rings = Match::ring_radii(&cfg, 400.0);
    let small = Match::outbreak_counts(&cfg, &rings);
    for (w, &(c, i)) in small.iter().enumerate() {
        let q = rings[w] / cfg.match_.ring_radius_m[w];
        let want = ((cfg.match_.outbreak_clusters[w] as f32 * q * q).round() as u32).max(1);
        assert_eq!(c, want, "wave {}", w + 1);
        assert!(i <= c);
    }
    assert!(small[7].0 < cfg.match_.outbreak_clusters[7]);
    let m = starter(38);
    assert_eq!((1..=8).map(|w| m.outbreak_count(w)).collect::<Vec<_>>(), small);
}

// ------------------------------------------------------------------ a whole match

#[test]
fn scripted_match_with_the_starter_deck() {
    // Every playable prep card each wave (fixture script), a tactical card
    // mid-wave, until the match ends or a wave is lost twice in a row.
    let cfg = common::cfg();
    let mc = cfg.match_.clone();
    let mut m = starter(1);
    let mut lost = 0;
    let mut attempts = Vec::new(); // (wave, won)
    let mut prev_end_hand: Option<usize> = None;
    let mut spent_total = 0u32;
    let mut earned_total = mc.supply_start + mc.supply_base_income;
    assert_eq!(m.supply(), earned_total);
    while m.phase() != Phase::MatchWon {
        // Hand size when the prep opens: 5 on wave 1, else up to 2 kept + 5.
        let expect_hand = prev_end_hand.map_or(5, |n| n.min(2) + 5);
        assert_eq!(m.hand_ids().len(), expect_hand, "wave {} prep hand", m.wave());
        assert_eq!(all_cards(&m).len(), 20);
        let (wave, supply0) = (m.wave(), m.supply());
        let ids0: Vec<u32> = m.structures().iter().map(|s| s.id).collect();
        sim_core::fixture::fixture_prep_plays(&mut m);
        let placed: Vec<_> = m.structures().iter().filter(|s| !ids0.contains(&s.id)).cloned().collect();
        assert!(placed.iter().all(|s| s.wave == wave));
        let cost: u32 = placed.iter().map(|s| s.cost).sum();
        assert_eq!(m.supply(), supply0 - cost, "wave {wave}: prep plays pay their cost");
        assert!(!placed.is_empty(), "wave {wave}: the script played something");
        // Nothing playable is left in prep that the supply could pay for.
        assert!(m.hand().iter().all(|c| !c.playable || c.kind == CardKind::Tactical));
        m.apply(Action::StartWave).unwrap();
        let mut tactical = 0;
        while m.phase() == Phase::Running {
            if m.wave_tick() == 40 {
                if let Some(c) = m.hand().into_iter().find(|c| c.playable && c.target == TargetKind::Point) {
                    let [cx, cy] = m.center();
                    if m.apply(Action::PlayCard { hand_index: c.hand_index, target: Target::Point([cx, cy]) }).is_ok() {
                        tactical += c.cost;
                    }
                }
            }
            m.step();
            assert!(m.wave_tick() < 20 * 1800, "wave {} stalled", m.wave());
        }
        assert_eq!(m.supply(), supply0 - cost - tactical);
        let r = m.results().last().unwrap().clone();
        assert_eq!((r.wave, r.cards_played as usize), (wave, placed.len() + (tactical > 0) as usize));
        attempts.push((wave, r.won));
        match m.phase() {
            Phase::WaveWon => {
                // Earned: base income + one supply per N civilians saved.
                let n = mc.supply_civilians_per_point[wave as usize - 1];
                assert_eq!(r.supply_earned, mc.supply_base_income + r.end_civilians / n, "wave {wave}");
                lost = 0;
                spent_total += cost + tactical;
                prev_end_hand = Some(m.hand_ids().len());
                let before = m.supply();
                m.apply(Action::NextWave).unwrap();
                let inc = m.supply_income();
                assert_eq!(inc.base + inc.civilians, r.supply_earned);
                assert_eq!(m.supply(), before + r.supply_earned, "wave {}: unspent supply carries over", wave + 1);
                earned_total += r.supply_earned;
                assert_eq!(m.supply(), earned_total - spent_total);
            }
            Phase::WaveLost if lost < 2 => {
                assert_eq!(r.supply_earned, 0);
                lost += 1;
                m.apply(Action::RetryWave).unwrap();
                // The retry restores the prep: same supply and hand as it opened with.
                assert_eq!(m.supply(), supply0);
            }
            Phase::MatchWon => {
                assert_eq!(r.supply_earned, 0, "wave 8 earns nothing");
                spent_total += cost + tactical;
            }
            _ => break,
        }
    }
    // Seed 1 with this script: every wave held on the first try (seed 39
    // lost wave 5 once heavies came in; seed 1 lost wave 7 since the Marais
    // has OSM walls, #44, and seed 2 lost it once garrisons reached from
    // their walls, #66).
    assert_eq!(attempts, (1..=8).map(|w| (w, true)).collect::<Vec<_>>());
    assert_eq!(m.phase(), Phase::MatchWon);
    assert_eq!(m.results().len(), 8);
    let played: Vec<u32> = m.results().iter().map(|r| r.cards_played).collect();
    // Was [5, 5, 3, 4, 3, 4, 4, 3] before the match grid's margin grew to
    // `ring_band_m` + one cell (second T2 review): the grid origin, so every
    // sim coordinate, moved and the play diverges from wave 3. Was
    // [5, 5, 4, 3, 3, 3, 4, 3] before garrison ranges scaled with the
    // building's size band, then [5, 5, 5, 3, 4, 4, 3, 3] until runners
    // (zombie types) from wave 3, then [5, 5, 5, 3, 5, 3, 4, 3] until
    // buildings had HP and could be overrun, then [5, 5, 5, 3, 4, 3, 3, 3]
    // on seed 39 until heavies from wave 5, then [5, 4, 5, 4, 4, 5, 5, 4]
    // on seed 1 until the Marais had OSM walls, then [5, 4, 5, 3, 4, 4, 5, 3]
    // on seed 2 until garrisons reached from their walls.
    assert_eq!(played, vec![5, 4, 4, 3, 4, 2, 2, 3], "cards played per wave");
    let total: u32 = m.deck_count() + m.discard_count() + m.hand_ids().len() as u32;
    assert_eq!(total, 20);
}

// ------------------------------------------------------------------ review fixes

fn owned(v: Vec<&str>) -> Vec<String> {
    v.into_iter().map(|s| s.to_string()).collect()
}

fn sorted(mut v: Vec<String>) -> Vec<String> {
    v.sort();
    v
}

#[test]
fn an_empty_keep_choice_keeps_nothing() {
    // Explicit empty choice in prep: the whole hand is discarded.
    let mut m = starter(5);
    let hand = owned(m.hand_ids());
    let h_none = m.state_hash();
    m.apply(Action::KeepCards { hand_indices: vec![] }).unwrap();
    assert_ne!(m.state_hash(), h_none, "the choice is part of the state");
    fast_win(&mut m, 10);
    m.apply(Action::NextWave).unwrap();
    assert_eq!(m.hand_ids().len(), 5, "kept nothing, drew 5");
    assert_eq!(owned(m.discard_ids()), hand, "the whole hand went to the discard, in hand order");
    // The choice lasts one prep: next wave, no choice, the first two stay.
    let hand2 = owned(m.hand_ids());
    fast_win(&mut m, 10);
    m.apply(Action::NextWave).unwrap();
    assert_eq!(owned(m.hand_ids())[..2], hand2[..2]);
    assert_eq!(m.hand_ids().len(), 7);
    // An empty choice made on the result screen counts too, and the last choice wins.
    m.apply(Action::KeepCards { hand_indices: vec![0, 1] }).unwrap();
    fast_win(&mut m, 10);
    m.apply(Action::KeepCards { hand_indices: vec![] }).unwrap();
    m.apply(Action::NextWave).unwrap();
    assert_eq!(m.hand_ids().len(), 5);
}

#[test]
fn a_mulligan_on_an_empty_deck_draws_from_the_reshuffled_discard() {
    // Starter deck: 20 cards, 5 drawn per prep, so wave 4's draw empties it.
    let mut m = starter(5);
    for _ in 1..=3 {
        fast_win(&mut m, 10);
        m.apply(Action::NextWave).unwrap();
    }
    assert_eq!((m.wave(), m.deck_count(), m.discard_count(), m.hand_ids().len()), (4, 0, 13, 7));
    let old = owned(m.hand_ids());
    let discard = sorted(owned(m.discard_ids()));
    let (supply, reshuffles) = (m.supply(), m.reshuffles());
    m.apply(Action::Mulligan).unwrap();
    assert_eq!(m.supply(), supply - m.mulligan_cost());
    assert_eq!(m.reshuffles(), reshuffles + 1, "the discard was shuffled into the deck");
    let new = owned(m.hand_ids());
    assert_eq!(new.len(), 7);
    // The new hand comes from the old discard only...
    let mut rest = discard.clone();
    for c in &new {
        let p = rest.iter().position(|d| d == c).unwrap_or_else(|| panic!("{c} not from the discard {discard:?}"));
        rest.remove(p);
    }
    // ...and the old hand sits at the bottom of the deck, first card lowest,
    // under the 6 discard cards not drawn.
    let deck = owned(m.debug_deck_ids());
    assert_eq!((deck.len(), m.discard_count()), (13, 0));
    assert_eq!(deck.iter().rev().take(7).cloned().collect::<Vec<_>>(), old);
    assert_eq!(sorted(deck[..6].to_vec()), sorted(rest));
    assert_eq!(all_cards(&m), sorted(m.deck_list().to_vec()));
    // Deterministic: same seed, same mulligan draw (DECK stream of wave 4).
    let mut m2 = starter(5);
    for _ in 1..=3 {
        fast_win(&mut m2, 10);
        m2.apply(Action::NextWave).unwrap();
    }
    m2.apply(Action::Mulligan).unwrap();
    assert_eq!(m2.state_hash(), m.state_hash());
    // A short deck (fewer cards than the hand) also draws the rest from the
    // reshuffled discard before any old card: probe every prep of a match.
    let mut short_decks = 0;
    for seed in 1..=4u64 {
        let mut p = starter(seed);
        for _ in 1..8 {
            let (deck_n, hand_n) = (p.deck_count() as usize, p.hand_ids().len());
            if deck_n < hand_n && p.mulligan_available() {
                short_decks += (deck_n > 0) as u32;
                let (before, top) = (owned(p.hand_ids()), owned(p.debug_deck_ids()));
                let discard = sorted(owned(p.discard_ids()));
                p.apply(Action::Mulligan).unwrap();
                let new = owned(p.hand_ids());
                assert_eq!(new[..deck_n], top[..], "seed {seed}: the deck's cards first");
                let mut pool = discard.clone();
                for c in &new[deck_n..] {
                    let k = pool.iter().position(|d| d == c).unwrap_or_else(|| panic!("seed {seed}: {c} not from the discard"));
                    pool.remove(k);
                }
                assert_eq!(owned(p.debug_deck_ids()).iter().rev().take(before.len()).cloned().collect::<Vec<_>>(), before);
            }
            fast_win(&mut p, 5);
            p.apply(Action::NextWave).unwrap();
        }
    }
    assert!(short_decks > 0, "the probe met a deck with fewer cards than the hand");
}

#[test]
fn pulling_down_a_fence_gives_taken_over_cells_back() {
    let cfg = common::cfg();
    let mut m = match_with(cfg, ids(&[("light_fence", 10), ("barbed_wire", 10)]), 40);
    let [cx, cy] = m.center();
    let line = vec![[cx - 20.0, cy - 50.0], [cx + 20.0, cy - 50.0]];
    while !m.hand_ids().contains(&"light_fence") {
        m.apply(Action::Mulligan).unwrap();
    }
    m.apply(Action::PlayCard { hand_index: hand_index_of(&m, "light_fence"), target: Target::Polyline(line.clone()) }).unwrap();
    let fence = m.structures()[0].clone();
    let StructureKind::Fence { cells, cell_hp, .. } = fence.kind.clone() else { panic!() };
    assert!(cells.len() > 4);
    fast_win(&mut m, 5);
    m.apply(Action::NextWave).unwrap();
    if !m.hand_ids().contains(&"barbed_wire") {
        m.apply(Action::Mulligan).unwrap();
    }
    // Break the first cell, then draw barbed wire over it: it takes the cell over.
    {
        let s = m.debug_sim_mut();
        s.debug_break_fence_cell(cells[0] as usize);
    }
    let before = m.structures().to_vec();
    let repair = m.repair_cost(fence.id);
    assert!(repair.is_some());
    m.apply(Action::PlayCard { hand_index: hand_index_of(&m, "barbed_wire"), target: Target::Polyline(line.clone()) }).unwrap();
    let wire = m.structures()[1].clone();
    let StructureKind::Fence { cells: wc, taken_over, .. } = &wire.kind else { panic!() };
    assert_eq!(wc, &vec![cells[0]]);
    assert_eq!(taken_over, &vec![TakenCell { cell: cells[0], from: fence.id, index: 0 }]);
    let StructureKind::Fence { cells: left, .. } = &m.structures()[0].kind else { panic!() };
    assert_eq!(left[..], cells[1..], "the old fence lost the cell");
    // Same-prep pull-down: the cell is broken again and back with its old fence, at its place.
    m.apply(Action::PullDown { placement_id: wire.id }).unwrap();
    assert_eq!(m.structures(), &before[..]);
    assert_eq!((m.sim().grid.kind[cells[0] as usize], m.sim().grid.fence_hp[cells[0] as usize]), (WALK, 0.0));
    assert_eq!(m.repair_cost(fence.id), repair, "the gap can be repaired again");
    m.apply(Action::Repair { fence_id: fence.id }).unwrap();
    assert!(cells.iter().all(|&c| m.sim().grid.kind[c as usize] == FENCE && m.sim().grid.fence_hp[c as usize] == cell_hp));

    // An older fence pulled down later also gives back the cells it still holds.
    {
        let s = m.debug_sim_mut();
        s.debug_break_fence_cell(cells[1] as usize);
    }
    m.apply(Action::PlayCard { hand_index: hand_index_of(&m, "barbed_wire"), target: Target::Polyline(line) }).unwrap();
    let wire = m.structures()[1].clone();
    let h_taken = m.state_hash();
    fast_win(&mut m, 5);
    m.apply(Action::NextWave).unwrap();
    assert_ne!(h_taken, m.state_hash());
    m.apply(Action::PullDown { placement_id: wire.id }).unwrap();
    let StructureKind::Fence { cells: back, .. } = &m.structures()[0].kind else { panic!() };
    assert_eq!(back, &cells);
}

/// Break cell `c` (open ground, 0 hp), as a lost fight would.
fn break_cell(m: &mut Match, c: u32) {
    let s = m.debug_sim_mut();
    s.debug_break_fence_cell(c as usize);
}

#[test]
fn a_cell_taken_over_twice_goes_back_whatever_the_pull_down_order() {
    for b_first in [true, false] {
        let mut m = mono("light_fence", 40);
        let [cx, cy] = m.center();
        let line = vec![[cx - 20.0, cy - 50.0], [cx + 20.0, cy - 50.0]];
        // Wave 1: fence A; its first cell X breaks.
        m.apply(Action::PlayCard { hand_index: 0, target: Target::Polyline(line.clone()) }).unwrap();
        let a = m.structures()[0].clone();
        let StructureKind::Fence { cells, .. } = a.kind.clone() else { panic!() };
        let x = cells[0];
        fast_win(&mut m, 5);
        break_cell(&mut m, x);
        m.apply(Action::NextWave).unwrap();
        // Wave 2: B over X, and X breaks again.
        m.apply(Action::PlayCard { hand_index: 0, target: Target::Polyline(line.clone()) }).unwrap();
        let b = m.structures()[1].id;
        assert_eq!(m.structure_at_cell(x).map(|s| s.id), Some(b));
        fast_win(&mut m, 5);
        break_cell(&mut m, x);
        m.apply(Action::NextWave).unwrap();
        // Wave 3: C over X.
        m.apply(Action::PlayCard { hand_index: 0, target: Target::Polyline(line.clone()) }).unwrap();
        let c = m.structures()[2].id;
        assert_eq!(m.structure_at_cell(x).map(|s| s.id), Some(c));
        let order = if b_first { [b, c] } else { [c, b] };
        m.apply(Action::PullDown { placement_id: order[0] }).unwrap();
        m.apply(Action::PullDown { placement_id: order[1] }).unwrap();
        // X is A's again, broken, in its place, and A can repair it.
        assert_eq!(m.structures().len(), 1);
        assert_eq!(m.structure_at_cell(x).map(|s| s.id), Some(a.id), "b_first {b_first}");
        let StructureKind::Fence { cells: back, .. } = &m.structures()[0].kind else { panic!() };
        assert_eq!(back, &cells, "b_first {b_first}");
        assert_eq!((m.sim().grid.kind[x as usize], m.sim().grid.fence_hp[x as usize]), (WALK, 0.0));
        assert!(m.repair_cost(a.id).is_some(), "b_first {b_first}");
        m.apply(Action::Repair { fence_id: a.id }).unwrap();
        assert_eq!(m.sim().grid.kind[x as usize], FENCE);
    }
}

#[test]
fn a_mulligan_drops_an_earlier_keep_choice() {
    // The keep marks pointed into the old hand: after a mulligan the default
    // (first two stay) applies again.
    let mut m = starter(5);
    m.apply(Action::KeepCards { hand_indices: vec![0, 1] }).unwrap();
    m.apply(Action::Mulligan).unwrap();
    assert!(m.hand().iter().all(|c| !c.keep));
    let mut plain = starter(5);
    plain.apply(Action::Mulligan).unwrap();
    assert_eq!(m.state_hash(), plain.state_hash(), "no trace of the old choice");
    fast_win(&mut m, 10);
    m.apply(Action::NextWave).unwrap();
    assert_eq!(m.hand_ids().len(), 7);
    // A choice made after the mulligan still counts.
    let mut k = starter(5);
    k.apply(Action::Mulligan).unwrap();
    k.apply(Action::KeepCards { hand_indices: vec![] }).unwrap();
    fast_win(&mut k, 10);
    k.apply(Action::NextWave).unwrap();
    assert_eq!(k.hand_ids().len(), 5);
}

#[test]
fn huge_fence_coordinates_are_refused_quickly() {
    let mut m = mono("light_fence", 41);
    let [cx, cy] = m.center();
    for far in [1e12f32, 1e30, -1e30, f32::MAX] {
        for pts in [vec![[cx, cy], [far, cy]], vec![[far, cy], [cx, cy]], vec![[cx, cy], [cx, far]]] {
            let t = std::time::Instant::now();
            let e = m.apply(Action::PlayCard { hand_index: 0, target: Target::Polyline(pts.clone()) }).unwrap_err();
            assert!(matches!(&e, ActionError::Placement { reason } if reason.contains("on the map")), "{e}");
            assert!(m.fence_length_m(&pts).is_err());
            assert!(t.elapsed() < std::time::Duration::from_millis(10), "{far}: {:?}", t.elapsed());
        }
    }
    // On the map but absurdly long as drawn (a zigzag): refused before rasterizing.
    let zig: Vec<[f32; 2]> = (0..400).map(|k| [cx + if k % 2 == 0 { -100.0 } else { 100.0 }, cy + 0.01 * k as f32]).collect();
    let t = std::time::Instant::now();
    let e = m.apply(Action::PlayCard { hand_index: 0, target: Target::Polyline(zig) }).unwrap_err();
    assert!(matches!(&e, ActionError::Placement { reason } if reason.contains("as drawn")), "{e}");
    assert!(t.elapsed() < std::time::Duration::from_millis(10), "{:?}", t.elapsed());
    assert!(m.structures().is_empty() && m.log().is_empty());
}

#[test]
fn card_state_is_in_the_state_hash() {
    // Wave 2's prep: 7 in hand, 10 in the deck, 3 in the discard.
    let base = || {
        let mut m = starter(42);
        fast_win(&mut m, 5);
        m.apply(Action::NextWave).unwrap();
        m
    };
    let h0 = base().state_hash();
    assert_eq!(h0, base().state_hash());
    let m = base();
    let differing = |v: &[&str]| -> (usize, usize) {
        let j = v.iter().position(|c| *c != v[0]).expect("two different cards");
        (0, j)
    };
    let (hi, hj) = differing(&m.hand_ids());
    let deck = m.debug_deck_ids();
    let (di, dj) = differing(&deck);
    let (di, dj) = (deck.len() - 1 - di, deck.len() - 1 - dj); // raw: next card last
    let (xi, xj) = differing(&m.discard_ids());
    let edits = [
        ("supply", DebugCardEdit::Supply(m.supply() + 1)),
        ("hand order", DebugCardEdit::SwapHand(hi, hj)),
        ("deck order", DebugCardEdit::SwapDeck(di, dj)),
        ("discard order", DebugCardEdit::SwapDiscard(xi, xj)),
        ("keep mark", DebugCardEdit::Keep(0, true)),
        ("keep choice", DebugCardEdit::KeepChosen(true)),
        ("mulligan flag", DebugCardEdit::MulliganUsed(true)),
    ];
    for (name, e) in edits {
        let mut m = base();
        m.debug_edit_cards(e);
        assert_ne!(m.state_hash(), h0, "{name} must change the hash");
    }
    // Same through actions: two keep choices differing in one mark.
    let (mut a, mut b) = (base(), base());
    a.apply(Action::KeepCards { hand_indices: vec![0] }).unwrap();
    b.apply(Action::KeepCards { hand_indices: vec![1] }).unwrap();
    assert_ne!(a.state_hash(), b.state_hash());
    // Discard content (not just order): play a card on each, then undo one.
    let (mut a, mut b) = (base(), base());
    for m in [&mut a, &mut b] {
        let c = m.hand().into_iter().find(|c| c.playable && c.kind == CardKind::Armament).expect("an armament");
        m.apply(Action::PlayCard { hand_index: c.hand_index, target: Target::Buildings(free_buildings(m, 1)) }).unwrap();
    }
    assert_eq!(a.state_hash(), b.state_hash());
    let id = a.structures()[0].id;
    a.apply(Action::PullDown { placement_id: id }).unwrap();
    assert_ne!(a.state_hash(), b.state_hash());
}

// ------------------------------------------------------------------ keywords

#[test]
fn airstrike_is_consumable_and_barbed_wire_has_surplus() {
    let db = CardDb::default_cards();
    assert_eq!(db.get("airstrike").unwrap().keywords, vec![Keyword::Consumable]);
    assert_eq!(db.get("barbed_wire").unwrap().keywords, vec![Keyword::Surplus]);
    assert!(db.get("rifles").unwrap().keywords.is_empty());
    // The hand view carries them for the UI.
    let m = match_with(common::cfg(), ids(&[("airstrike", 10), ("barbed_wire", 10)]), 50);
    for c in m.hand() {
        let want = if c.card == "airstrike" { vec![Keyword::Consumable] } else { vec![Keyword::Surplus] };
        assert_eq!(c.keywords, want, "{}", c.card);
    }
}

/// Play the first airstrike in hand on the centre (the wave must be running).
fn play_airstrike(m: &mut Match) {
    let a = hand_index_of(m, "airstrike");
    let [cx, cy] = m.center();
    m.apply(Action::PlayCard { hand_index: a, target: Target::Point([cx, cy]) }).unwrap();
}

#[test]
fn a_played_airstrike_is_exiled_and_never_reshuffled() {
    let mut m = mono("airstrike", 51);
    m.apply(Action::StartWave).unwrap();
    play_airstrike(&mut m);
    assert_eq!(m.exile_ids(), ["airstrike"]);
    assert_eq!(m.exile_count(), 1);
    assert_eq!(m.discard_count(), 0, "not discarded");
    for _ in 0..10 {
        m.step();
    }
    clear_outbreak(&mut m);
    m.step();
    // Through the reshuffles of the next waves, 19 airstrikes circulate.
    while m.reshuffles() < 2 {
        assert_eq!(m.phase(), Phase::WaveWon);
        m.apply(Action::NextWave).unwrap();
        assert_eq!(all_cards(&m).len(), 19, "wave {}", m.wave());
        assert_eq!(m.exile_ids(), ["airstrike"]);
        fast_win(&mut m, 5);
    }
}

#[test]
fn retry_and_restart_restore_the_exile_pile() {
    let mut m = mono("airstrike", 52);
    let fresh = m.state_hash();
    m.apply(Action::StartWave).unwrap();
    play_airstrike(&mut m);
    m.apply(Action::RetryWave).unwrap();
    assert_eq!(m.exile_count(), 0, "wave 1's prep had nothing exiled");
    assert_eq!(m.state_hash(), fresh);
    m.apply(Action::StartWave).unwrap();
    play_airstrike(&mut m);
    for _ in 0..5 {
        m.step();
    }
    clear_outbreak(&mut m);
    m.step();
    m.apply(Action::NextWave).unwrap();
    let prep2 = m.state_hash();
    m.apply(Action::StartWave).unwrap();
    play_airstrike(&mut m);
    assert_eq!(m.exile_count(), 2);
    m.apply(Action::RetryWave).unwrap();
    assert_eq!(m.exile_ids(), ["airstrike"], "back to wave 2's prep");
    assert_eq!(m.state_hash(), prep2);
    m.apply(Action::RestartMatch).unwrap();
    assert_eq!(m.exile_count(), 0);
    assert_eq!(m.state_hash(), fresh);
}

#[test]
fn barbed_wire_discarded_unplayed_gives_surplus_supply() {
    let cfg = common::cfg();
    let mc = cfg.match_.clone();
    assert_eq!(mc.surplus_supply, 1);
    // Five barbed wires: one played, two kept, two discarded unplayed.
    let mut m = mono("barbed_wire", 53);
    let [cx, cy] = m.center();
    m.apply(Action::PlayCard { hand_index: 0, target: Target::Polyline(vec![[cx - 15.0, cy - 50.0], [cx + 15.0, cy - 50.0]]) }).unwrap();
    m.apply(Action::KeepCards { hand_indices: vec![0, 1] }).unwrap();
    fast_win(&mut m, 5);
    let left = m.supply();
    m.apply(Action::NextWave).unwrap();
    let income = m.supply_income();
    assert_eq!(m.supply(), left + income.base + income.civilians + 2 * mc.surplus_supply);
    // The same with a card without Surplus: nothing extra.
    let mut g = mono("grenades", 53);
    fast_win(&mut g, 5);
    let left = g.supply();
    g.apply(Action::NextWave).unwrap();
    let income = g.supply_income();
    assert_eq!(g.supply(), left + income.base + income.civilians);
}

// ------------------------------------------------------------------ quarantine zone

/// A 40 m line across the street 50 m south of the centre (used by the
/// fence tests too).
fn quarantine_line(m: &Match) -> Vec<[f32; 2]> {
    let [cx, cy] = m.center();
    vec![[cx - 20.0, cy - 50.0], [cx + 20.0, cy - 50.0]]
}

fn quarantine_cells(m: &Match, id: u32) -> Vec<u32> {
    match &m.structures().iter().find(|s| s.id == id).unwrap().kind {
        StructureKind::Quarantine { cells, .. } => cells.clone(),
        k => panic!("{k:?}"),
    }
}

#[test]
fn quarantine_zone_puts_a_band_of_junk_on_open_ground() {
    let db = CardDb::default_cards();
    let def = db.get("quarantine_zone").unwrap();
    assert_eq!((def.rarity, def.kind, def.cost), (Rarity::Uncommon, CardKind::Fortification, 2));
    assert!(matches!(def.effect, Effect::Quarantine { length_m, .. } if length_m == 150.0));
    assert_eq!(def.effect.target_kind(), TargetKind::Polyline);
    assert_eq!(common::cfg().quarantine_speed_factor, 0.4);

    let mut m = mono("quarantine_zone", 60);
    let line = quarantine_line(&m);
    m.apply(Action::PlayCard { hand_index: 0, target: Target::Polyline(line.clone()) }).unwrap();
    let st = m.structures()[0].clone();
    let StructureKind::Quarantine { cells, length_m } = &st.kind else { panic!("{:?}", st.kind) };
    assert!(*length_m > 0.0 && *length_m <= 40.5, "{length_m}");
    let g = &m.sim().grid;
    assert!(cells.iter().all(|&c| g.junk[c as usize] && g.kind[c as usize] == WALK), "junk on open ground only");
    assert_eq!(g.junk.iter().filter(|&&j| j).count(), cells.len());
    // A band, not a line: several cells across.
    assert!(cells.len() as f32 > 2.0 * length_m / g.cell, "{} cells for {length_m} m", cells.len());
    assert_eq!(m.structure_at_cell(cells[0]).unwrap().id, st.id);
    assert_eq!(m.apply(Action::PlayCard { hand_index: 0, target: Target::Point(line[0]) }), Err(ActionError::WrongTarget { card: "quarantine_zone".into(), expected: TargetKind::Polyline }));

    // Longer than the card allows: refused with a reason.
    let mut short = relaxed();
    short.cards.iter_mut().find(|c| c.id == "quarantine_zone").unwrap().effect = Effect::Quarantine { length_m: 10.0, width_m: 6.0 };
    let cfg = common::cfg();
    let mut m2 = Match::new_with_cards(&marais(), cfg.clone(), short, MatchSetup::new(60, &cfg).with_deck(vec!["quarantine_zone".into(); 20])).unwrap();
    let e = m2.apply(Action::PlayCard { hand_index: 0, target: Target::Polyline(line) }).unwrap_err();
    assert!(matches!(&e, ActionError::Placement { reason } if reason.contains("allows 10 m")), "{e}");
}

#[test]
fn quarantine_zone_lasts_the_match_until_pulled_down() {
    let mut m = mono("quarantine_zone", 61);
    let line = quarantine_line(&m);
    m.apply(Action::PlayCard { hand_index: 0, target: Target::Polyline(line.clone()) }).unwrap();
    let a = m.structures()[0].id;
    let cells = quarantine_cells(&m, a);
    // A second zone overlapping the first.
    let shifted: Vec<[f32; 2]> = line.iter().map(|p| [p[0] + 10.0, p[1]]).collect();
    m.apply(Action::PlayCard { hand_index: 0, target: Target::Polyline(shifted) }).unwrap();
    let b = m.structures()[1].id;
    let cells_b = quarantine_cells(&m, b);
    assert!(cells.iter().any(|c| cells_b.contains(c)), "the zones overlap");
    // Waves come and go: no wear.
    for _ in 0..2 {
        fast_win(&mut m, 200);
        m.apply(Action::NextWave).unwrap();
    }
    assert_eq!(m.structures().len(), 2);
    assert!(cells.iter().chain(&cells_b).all(|&c| m.sim().grid.junk[c as usize]));
    assert_eq!(m.repair_cost(a), None, "nothing to repair");
    assert_eq!(m.pull_down_refund(a), Some((2.0 * m.config().match_.pull_down_refund).floor() as u32), "full condition");
    // Pulling one down clears its junk but not the cells the other covers.
    m.apply(Action::PullDown { placement_id: a }).unwrap();
    let g = &m.sim().grid;
    for &c in &cells {
        assert_eq!(g.junk[c as usize], cells_b.contains(&c), "cell {c}");
    }
    m.apply(Action::PullDown { placement_id: b }).unwrap();
    assert!(!m.sim().grid.junk.iter().any(|&j| j));
    // The zone is part of the match state (retries, replays).
    let mut fresh = mono("quarantine_zone", 61);
    let before = fresh.state_hash();
    fresh.apply(Action::PlayCard { hand_index: 0, target: Target::Polyline(line) }).unwrap();
    assert_ne!(fresh.state_hash(), before);
}

#[test]
fn everyone_inside_a_quarantine_zone_moves_at_its_speed_factor() {
    let cfg = common::cfg();
    let f = cfg.quarantine_speed_factor;
    let mut m = mono("quarantine_zone", 62);
    let line = quarantine_line(&m);
    m.apply(Action::PlayCard { hand_index: 0, target: Target::Polyline(line.clone()) }).unwrap();
    let cells = quarantine_cells(&m, m.structures()[0].id);
    m.apply(Action::StartWave).unwrap();
    clear_outbreak(&mut m);
    // A zombie and a civilian 4 m apart on the zone's centre line.
    let [cx, y] = [(line[0][0] + line[1][0]) / 2.0, line[0][1]];
    let (z, c) = {
        let sim = m.debug_sim_mut();
        let mut civ = (0..sim.n).filter(|&i| sim.state[i] == sim_core::sim::CIVILIAN);
        let (z, c) = (civ.next().unwrap(), civ.next().unwrap());
        sim.force_zombie(z, cx, y);
        (sim.x[c], sim.y[c]) = (cx + 4.0, y);
        sim.recompute_chase();
        sim.recompute_threat_and_flee();
        (z, c)
    };
    assert!(cells.contains(&(m.sim().grid.cell_of(cx, y) as u32)) && cells.contains(&(m.sim().grid.cell_of(cx + 4.0, y) as u32)));
    let speed = |m: &Match, i: usize| (m.sim().vx[i] * m.sim().vx[i] + m.sim().vy[i] * m.sim().vy[i]).sqrt();
    let (mut top_z, mut top_c) = (0.0f32, 0.0f32);
    for _ in 0..20 {
        let sim = m.sim();
        let inside = |i: usize| sim.grid.junk[sim.grid.cell_of(sim.x[i], sim.y[i])];
        let (zin, cin) = (inside(z) && sim.state[z] == ZOMBIE, inside(c) && sim.state[c] == sim_core::sim::CIVILIAN);
        m.step();
        if zin {
            top_z = top_z.max(speed(&m, z));
        }
        if cin {
            top_c = top_c.max(speed(&m, c));
        }
    }
    assert!(top_z > 0.0 && top_z <= cfg.zombie_speed * f + 1e-4, "zombie at {top_z} m/s");
    assert!(top_c > 0.0 && top_c <= cfg.civilian_flee_speed * f + 1e-4, "civilian at {top_c} m/s");
}

/// A 2-agent open field: a zombie 40 m west of a civilian that doesn't
/// move, a 4 m band of junk between them from the south edge up to
/// `junk_to_y` (level meters; the field is 60 m). Returns whether the
/// zombie ever stood on junk before biting.
fn zombie_crosses_junk(junk_to_y: f32) -> bool {
    let mut cfg = common::cfg();
    (cfg.civilian_flee_speed, cfg.civilian_wander_speed) = (0.0, 0.0);
    let mut sim = Sim::new(&sim_core::level::open_field(60.0), cfg, 2, 9);
    let [ox, oy] = sim.grid.origin;
    let band: Vec<u32> = (0..sim.grid.kind.len() as u32)
        .filter(|&c| {
            let [x, y] = sim.grid.cell_center(c as usize);
            (28.0..32.0).contains(&(x + ox)) && y + oy < junk_to_y
        })
        .collect();
    sim.grid.set_junk(&band, true);
    (sim.x[1], sim.y[1]) = (50.0 - ox, 30.0 - oy);
    sim.force_zombie(0, 10.0 - ox, 30.0 - oy);
    sim.start_without_outbreak();
    let mut crossed = false;
    for _ in 0..2000 {
        crossed |= sim.grid.junk[sim.grid.cell_of(sim.x[0], sim.y[0])];
        sim.step();
        if sim.state[1] != sim_core::sim::CIVILIAN {
            return crossed;
        }
    }
    panic!("the zombie never reached the civilian (junk to y = {junk_to_y})");
}

#[test]
fn zombies_go_around_a_quarantine_zone_when_they_can() {
    assert!(!zombie_crosses_junk(48.0), "a 12 m gap at the north end: detour");
    assert!(zombie_crosses_junk(100.0), "no gap: through the junk, slowly");
}

#[test]
fn runners_on_junk_move_at_the_speed_factor_of_their_own_speed() {
    let cfg = common::cfg();
    let f = cfg.quarantine_speed_factor;
    let mut sim = Sim::new(&sim_core::level::open_field(60.0), cfg.clone(), 2, 9);
    let all: Vec<u32> = (0..sim.grid.kind.len() as u32).filter(|&c| sim.grid.kind[c as usize] == WALK).collect();
    sim.grid.set_junk(&all, true);
    let [ox, oy] = sim.grid.origin;
    (sim.x[1], sim.y[1]) = (50.0 - ox, 30.0 - oy);
    sim.force_zombie(0, 10.0 - ox, 30.0 - oy);
    sim.zombie_type[0] = RUNNER;
    sim.start_without_outbreak();
    let mut top = 0.0f32;
    for _ in 0..40 {
        sim.step();
        top = top.max((sim.vx[0] * sim.vx[0] + sim.vy[0] * sim.vy[0]).sqrt());
    }
    assert!(top > cfg.zombie_speed * f + 1e-3 && top <= cfg.runner_speed * f + 1e-4, "runner at {top} m/s");
}

// ------------------------------------------------------------------ traps

/// The centre of an open cell near (x, y).
fn open_spot(sim: &Sim, x: f32, y: f32) -> [f32; 2] {
    let c = sim.grid.cell_of(x, y);
    sim.grid.cell_center((c..).find(|&c| sim.grid.kind[c] == WALK).unwrap())
}

/// A civilian turned into a frozen zombie at `p` (mid-wave).
fn zombie_at(m: &mut Match, p: [f32; 2]) -> usize {
    let sim = m.debug_sim_mut();
    let i = (0..sim.n).find(|&i| sim.state[i] == sim_core::sim::CIVILIAN).unwrap();
    sim.force_zombie(i, p[0], p[1]);
    i
}

#[test]
fn trap_cards_in_cards_json() {
    let db = CardDb::default_cards();
    let spikes = db.get("spike_strip").unwrap();
    assert_eq!((spikes.kind, spikes.rarity, spikes.cost), (CardKind::Trap, Rarity::Common, 1));
    assert_eq!(spikes.effect, Effect::Spikes { length_m: 30.0, damage: 20, slow_s: 2.0 });
    assert_eq!(spikes.effect.target_kind(), TargetKind::Polyline);
    let mines = db.get("landmines").unwrap();
    assert_eq!((mines.kind, mines.rarity, mines.cost), (CardKind::Trap, Rarity::Common, 2));
    assert!(matches!(mines.effect, Effect::Mines { mines: 3, radius_m, damage: 150, .. } if radius_m == 8.0));
    assert_eq!(mines.effect.target_kind(), TargetKind::Point);
}

#[test]
fn a_spike_strip_hurts_and_slows_each_zombie_crossing_it_all_match() {
    let mut m = match_with(frozen_cfg(), ids(&[("spike_strip", 20)]), 36);
    let [cx, cy] = m.center();
    // At most 30 m placed: a longer line is refused, with a reason.
    let long: Vec<[f32; 2]> = (0..6).map(|k| [cx - 60.0 + 24.0 * k as f32, cy + 2.0 * (k % 2) as f32]).collect();
    let e = m.apply(Action::PlayCard { hand_index: 0, target: Target::Polyline(long) }).unwrap_err();
    assert!(matches!(&e, ActionError::Placement { reason } if reason.contains("allows 30 m")), "{e}");
    let supply = m.supply();
    m.apply(Action::PlayCard { hand_index: 0, target: Target::Polyline(vec![[cx - 10.0, cy - 50.0], [cx + 10.0, cy - 50.0]]) }).unwrap();
    assert_eq!(m.supply(), supply - 1);
    assert_eq!(m.sim().spikes.len(), 1);
    let strip = m.sim().spikes[0].clone();
    assert!(!strip.cells.is_empty() && strip.cells.iter().all(|&c| m.sim().grid.kind[c as usize] == WALK), "spikes lie on open ground");
    assert_eq!((strip.damage, strip.slow_ticks), (20, 40));
    let on = |k: usize| m.sim().grid.cell_center(strip.cells[k] as usize);
    let (p, q) = (on(0), on(strip.cells.len() - 1));

    // Each zombie on the strip takes 20 and is slowed for 2 s (40 ticks);
    // one still on it when the slow wears off is hit again.
    let a = one_frozen_zombie(&mut m, p);
    let b = zombie_at(&mut m, q);
    let hp = m.sim().cfg.zombie_hp;
    m.step();
    assert_eq!((m.sim().hp[a], m.sim().hp[b]), (hp - 20, hp - 20));
    assert_eq!((m.sim().slow[a], m.sim().slow[b]), (40, 40));
    for _ in 0..40 {
        m.step();
    }
    assert_eq!(m.sim().hp[a], hp - 20, "no second hit while slowed");
    assert_eq!(m.sim().slow[a], 0);
    m.step();
    assert_eq!(m.sim().hp[a], hp - 40);

    // It stays for the rest of the match.
    clear_outbreak(&mut m);
    m.step();
    assert_eq!(m.phase(), Phase::WaveWon);
    m.apply(Action::NextWave).unwrap();
    assert_eq!(m.sim().spikes, vec![strip]);
    let c = one_frozen_zombie(&mut m, p);
    m.step();
    assert_eq!(m.sim().hp[c], hp - 20);
}

#[test]
fn a_slowed_zombie_moves_at_the_slow_factor() {
    let cfg = common::cfg();
    let mut sim = Sim::new(&marais(), cfg.clone(), 400, 37);
    let [cx, cy] = sim.to_sim(0.0, 0.0);
    let p = open_spot(&sim, cx, cy);
    sim.force_zombie(0, p[0], p[1]);
    sim.spikes.push(SpikeStrip { cells: vec![sim.grid.cell_of(p[0], p[1]) as u32], damage: 20, slow_ticks: 40 });
    sim.start_without_outbreak();
    let speed = |s: &Sim| (s.vx[0] * s.vx[0] + s.vy[0] * s.vy[0]).sqrt();
    sim.step();
    assert_eq!((sim.hp[0], sim.slow[0]), (cfg.zombie_hp - 20, 40));
    let slowed = cfg.zombie_speed * cfg.slow_factor;
    for _ in 0..40 {
        sim.step();
        assert!(speed(&sim) <= slowed + 1e-4, "slowed: {} > {slowed}", speed(&sim));
    }
    let mut top = 0.0f32;
    for _ in 0..40 {
        sim.step();
        top = top.max(speed(&sim));
    }
    assert!(top > slowed + 1.0, "full speed again once the slow wears off: {top}");
}

#[test]
fn a_mine_bursts_once_on_the_first_zombie_and_hurts_everyone_near() {
    use sim_core::sim::{CIVILIAN, DEAD};
    let mut sim = frozen_sim();
    let [cx, cy] = sim.to_sim(0.0, 0.0);
    let [x, y] = open_spot(&sim, cx, cy);
    sim.mines.push(Mine { x, y, trigger_m: 1.5, radius_m: 8.0, damage: 150 });
    sim.force_zombie(0, x + 5.0, y); // in the blast, not on the mine
    (sim.x[1], sim.y[1]) = (x, y + 4.0); // a civilian in the blast
    (sim.x[2], sim.y[2]) = (x - 12.0, y); // a civilian out of it
    sim.force_zombie(3, x, y - 12.0); // a zombie out of it
    sim.start_without_outbreak();
    let hp = sim.cfg.zombie_hp;
    for _ in 0..20 {
        sim.step();
    }
    assert_eq!(sim.mines.len(), 1, "no zombie on the mine yet");
    assert_eq!((sim.hp[0], sim.state[1]), (hp, CIVILIAN));
    // A zombie reaches it: everyone within 8 m is hit, civilians included.
    sim.force_zombie(4, x + 0.5, y);
    let near: Vec<usize> = (0..sim.n).filter(|&i| ((sim.x[i] - x).powi(2) + (sim.y[i] - y).powi(2)).sqrt() <= 8.0).collect();
    let civilians = sim.stats.civilians;
    let near_civilians = near.iter().filter(|&&i| sim.state[i] == CIVILIAN).count() as u32;
    assert!(near.contains(&1) && near_civilians >= 1);
    sim.step();
    assert!(sim.mines.is_empty(), "a burst mine is gone");
    for &i in &near {
        assert_eq!(sim.state[i], DEAD, "agent {i} within 8 m");
    }
    assert_eq!(sim.stats.civilians, civilians - near_civilians);
    assert_eq!((sim.state[2], sim.state[3], sim.hp[3]), (CIVILIAN, ZOMBIE, hp), "out of the blast");
    // Once only.
    sim.force_zombie(5, x, y);
    sim.step();
    assert_eq!((sim.state[5], sim.hp[5]), (ZOMBIE, hp));
}

#[test]
fn landmines_lay_three_mines_near_the_point_until_they_burst() {
    let mut m = match_with(frozen_cfg(), ids(&[("landmines", 20)]), 38);
    let [cx, cy] = m.center();
    let target = open_spot(m.sim(), cx, cy);
    let supply = m.supply();
    m.apply(Action::PlayCard { hand_index: 0, target: Target::Point(target) }).unwrap();
    assert_eq!(m.supply(), supply - 2);
    let mines = m.sim().mines.clone();
    assert_eq!(mines.len(), 3);
    for k in &mines {
        let d = ((k.x - target[0]).powi(2) + (k.y - target[1]).powi(2)).sqrt();
        assert!(d <= 10.0 + 3.0, "within the scatter (+ one cell): {d}");
        assert_eq!(m.sim().grid.kind[m.sim().grid.cell_of(k.x, k.y)], WALK, "on open ground");
        assert_eq!((k.radius_m, k.damage), (8.0, 150));
    }
    // From the match seed: same seed, same spots.
    let mut m2 = match_with(frozen_cfg(), ids(&[("landmines", 20)]), 38);
    m2.apply(Action::PlayCard { hand_index: 0, target: Target::Point(target) }).unwrap();
    assert_eq!(m2.sim().mines, mines);
    // Outside the revealed area: refused.
    let far = m.radius_m() + 30.0;
    assert_eq!(m.apply(Action::PlayCard { hand_index: 0, target: Target::Point([cx + far, cy]) }), Err(ActionError::OutsideRevealed));

    // A zombie on the first mine bursts it: gone from the map; the others stay.
    let z = one_frozen_zombie(&mut m, [mines[0].x, mines[0].y]);
    assert_eq!(
        m.apply(Action::PlayCard { hand_index: 0, target: Target::Point(target) }),
        Err(ActionError::CardWrongPhase { card: "landmines".into(), kind: CardKind::Trap, phase: Phase::Running })
    );
    m.step();
    assert_eq!(m.sim().state[z], sim_core::sim::DEAD);
    assert!(!m.sim().mines.contains(&mines[0]));
    let left = m.sim().mines.clone();
    assert!(!left.is_empty() && left.iter().all(|k| mines.contains(k)));
    m.step();
    assert_eq!(m.phase(), Phase::WaveWon);
    m.apply(Action::NextWave).unwrap();
    assert_eq!(m.sim().mines, left, "unburst mines stay for the next wave");
}

/// The top speed of a zombie (a runner when `runner`) chasing a civilian
/// across an open field, over the 40 ticks a spike strip under its start
/// slows it; the whole field is junk when `junk`.
fn top_slowed_speed(runner: bool, junk: bool) -> f32 {
    let mut cfg = common::cfg();
    (cfg.civilian_flee_speed, cfg.civilian_wander_speed) = (0.0, 0.0);
    let mut sim = Sim::new(&sim_core::level::open_field(60.0), cfg, 2, 9);
    if junk {
        let all: Vec<u32> = (0..sim.grid.kind.len() as u32).filter(|&c| sim.grid.kind[c as usize] == WALK).collect();
        sim.grid.set_junk(&all, true);
    }
    let [ox, oy] = sim.grid.origin;
    (sim.x[1], sim.y[1]) = (50.0 - ox, 30.0 - oy);
    sim.force_zombie(0, 10.0 - ox, 30.0 - oy);
    sim.zombie_type[0] = if runner { RUNNER } else { sim_core::sim::WALKER };
    sim.spikes.push(SpikeStrip { cells: vec![sim.grid.cell_of(sim.x[0], sim.y[0]) as u32], damage: 0, slow_ticks: 40 });
    sim.start_without_outbreak();
    let mut top = 0.0f32;
    for _ in 0..40 {
        sim.step();
        assert!(sim.slow[0] > 0, "still slowed");
        top = top.max((sim.vx[0] * sim.vx[0] + sim.vy[0] * sim.vy[0]).sqrt());
    }
    top
}

#[test]
fn runners_are_slowed_from_their_own_speed_and_junk_slows_on_top() {
    let cfg = common::cfg();
    let s = cfg.slow_factor;
    let runner = top_slowed_speed(true, false);
    assert!(runner > cfg.zombie_speed * s + 1e-3 && runner <= cfg.runner_speed * s + 1e-4, "runner at {runner} m/s");
    // Spikes on quarantine junk: both slows apply.
    let both = cfg.zombie_speed * s * cfg.quarantine_speed_factor;
    let walker = top_slowed_speed(false, true);
    assert!(walker > 0.0 && walker <= both + 1e-4, "walker at {walker} m/s, at most {both}");
}

#[test]
fn a_spike_strip_goes_on_quarantine_junk() {
    let cards = ["spike_strip", "quarantine_zone"];
    let mut m = match_with(frozen_cfg(), ids(&[(cards[0], 10), (cards[1], 10)]), 36);
    while !cards.iter().all(|c| m.hand_ids().contains(c)) {
        m.apply(Action::Mulligan).unwrap();
    }
    let [cx, cy] = m.center();
    let line = vec![[cx - 10.0, cy - 50.0], [cx + 10.0, cy - 50.0]];
    m.apply(Action::PlayCard { hand_index: hand_index_of(&m, "quarantine_zone"), target: Target::Polyline(line.clone()) }).unwrap();
    m.apply(Action::PlayCard { hand_index: hand_index_of(&m, "spike_strip"), target: Target::Polyline(line) }).unwrap();
    let g = &m.sim().grid;
    let strip = &m.sim().spikes[0];
    assert!(!strip.cells.is_empty() && strip.cells.iter().all(|&c| g.kind[c as usize] == WALK && g.junk[c as usize]), "spikes on the zone's junk");
}

#[test]
fn a_mine_blast_kills_a_soldier_without_counting_it_as_a_civilian() {
    use sim_core::sim::DEAD;
    let mut m = match_with(frozen_cfg(), vec!["paratrooper".into(); 20], 33);
    let [cx, cy] = m.center();
    let sim = m.sim();
    let c = sim.grid.cell_of(cx, cy);
    let target = sim.grid.cell_center((c..).find(|&c| sim.grid.kind[c] == WALK).unwrap());
    let z = one_frozen_zombie(&mut m, target);
    m.apply(Action::PlayCard { hand_index: 0, target: Target::Point(target) }).unwrap();
    let a = soldier_of(&m);
    // The soldier holds its fire, so the zombie lives to set the mine off.
    m.debug_sim_mut().towers.last_mut().unwrap().cooldown = 100_000;
    for _ in 0..201 {
        m.step();
    }
    assert_eq!(m.sim().state[a], SOLDIER, "landed");
    let (civilians, dead) = (m.sim().stats.civilians, m.sim().stats.dead);
    {
        let sim = m.debug_sim_mut();
        let (x, y) = (sim.x[a], sim.y[a]);
        // A 1 m blast: since the Marais has OSM walls (#44), civilians
        // stood within 8 m of the soldier.
        sim.mines.push(Mine { x, y, trigger_m: 1.5, radius_m: 1.0, damage: 0 });
        (sim.x[z], sim.y[z]) = (x + 0.5, y);
    }
    m.step();
    assert!(m.sim().mines.is_empty(), "burst");
    assert_eq!(m.sim().state[a], DEAD, "the soldier is in the blast");
    assert_eq!(m.sim().stats.civilians, civilians, "a soldier is not a civilian");
    assert_eq!(m.sim().stats.dead, dead + 1);
    assert_eq!(m.sim().state[z], ZOMBIE, "no damage: the zombie stands");
    m.debug_sim_mut().towers.last_mut().unwrap().cooldown = 0;
    m.step();
    assert_eq!(m.sim().towers.last().unwrap().shots, 0, "a dead soldier's unit never fires");
}

// ------------------------------------------------------------------ lures

/// Seek and bite off: zombies never steer to or bite civilians, so only the
/// chase field and lures move them.
fn lure_cfg() -> Config {
    let mut cfg = common::cfg();
    cfg.zombie_seek_radius_m = 0.0;
    cfg.bite_radius_m = 0.0;
    cfg
}

/// Two open points `cells` cells apart on one straight run of open ground
/// (same grid row) near the centre: (lure point, zombie start).
fn open_run(m: &Match, cells: usize) -> ([f32; 2], [f32; 2]) {
    let g = &m.sim().grid;
    let [cx, cy] = m.center();
    let c0 = g.cell_of(cx, cy);
    let c = (0..g.kind.len())
        .map(|k| if k % 2 == 0 { c0 + k / 2 } else { c0 - k / 2 - 1 })
        .find(|&c| c % g.w + cells < g.w && (c..=c + cells).all(|k| g.kind[k] == WALK))
        .expect("a straight run of open ground");
    (g.cell_center(c), g.cell_center(c + cells))
}

fn dist(m: &Match, i: usize, p: [f32; 2]) -> f32 {
    ((m.sim().x[i] - p[0]).powi(2) + (m.sim().y[i] - p[1]).powi(2)).sqrt()
}

/// One zombie at `p` once the wave runs (outbreak cleared).
fn lone_zombie(m: &mut Match, p: [f32; 2]) -> usize {
    m.apply(Action::StartWave).unwrap();
    clear_outbreak(m);
    let sim = m.debug_sim_mut();
    let i = (0..sim.n).find(|&i| sim.state[i] == sim_core::sim::CIVILIAN).unwrap();
    sim.force_zombie(i, p[0], p[1]);
    i
}

#[test]
fn cards_json_has_the_lures() {
    let db = CardDb::default_cards();
    let bait = db.get("bait").unwrap();
    assert_eq!((bait.rarity, bait.kind, bait.cost), (Rarity::Common, CardKind::Lure, 1));
    assert_eq!(bait.effect, Effect::Lure { radius_m: 80.0, hp: 300.0, duration_s: 0.0 });
    assert_eq!(bait.effect.target_kind(), TargetKind::Point);
    let alarm = db.get("car_alarm").unwrap();
    assert_eq!((alarm.rarity, alarm.kind, alarm.cost), (Rarity::Common, CardKind::Tactical, 1));
    assert_eq!(alarm.effect, Effect::Lure { radius_m: 100.0, hp: 0.0, duration_s: 10.0 });
    // A lure with neither HP nor a duration would never stop: refused.
    let bad = sim_core::cards::DEFAULT_CARDS_JSON.replace("\"radius_m\": 80.0, \"hp\": 300.0", "\"radius_m\": 80.0");
    assert!(CardDb::from_json(&bad).unwrap_err().contains("bait"));
}

#[test]
fn bait_pulls_zombies_until_they_destroy_it() {
    let cfg = lure_cfg();
    let mut m = match_with(cfg.clone(), vec!["bait".into(); 20], 60);
    let (bait, start) = open_run(&m, 15);
    // Bait is a prep card; car alarms are not in this deck.
    m.apply(Action::PlayCard { hand_index: 0, target: Target::Point(bait) }).unwrap();
    assert_eq!(m.sim().lures.len(), 1);
    assert_eq!((m.sim().lures[0].x, m.sim().lures[0].y, m.sim().lures[0].radius_m, m.sim().lures[0].hp), (bait[0], bait[1], 80.0, Some(300.0)));
    let z = lone_zombie(&mut m, start);
    assert_eq!(m.apply(Action::PlayCard { hand_index: 0, target: Target::Point(bait) }), Err(ActionError::CardWrongPhase { card: "bait".into(), kind: CardKind::Lure, phase: Phase::Running }));
    // 30 m at 7.5 m/s: there in about 4 s, then it claws at the bait.
    for _ in 0..120 {
        m.step();
    }
    assert!(dist(&m, z, bait) <= cfg.lure_reach_m, "at the bait: {}", dist(&m, z, bait));
    let hp = m.sim().lures[0].hp.unwrap();
    assert!(hp < 300.0, "{hp}");
    // 300 HP at 10 HP/s: gone within 30 s of arriving, and then no pull.
    let mut ticks = 0;
    while !m.sim().lures.is_empty() {
        m.step();
        ticks += 1;
        assert!(ticks <= 600, "the bait outlives 30 s of clawing");
    }
    assert_eq!(m.phase(), Phase::Running);

    // Without the bait the same zombie follows the chase route elsewhere.
    let mut n = match_with(cfg, vec!["bait".into(); 20], 60);
    let z = lone_zombie(&mut n, start);
    for _ in 0..120 {
        n.step();
    }
    assert!(dist(&n, z, bait) > 10.0, "no bait, no pull: {}", dist(&n, z, bait));
}

#[test]
fn bait_only_pulls_zombies_within_its_radius_and_outlasts_the_wave() {
    let mut m = match_with(lure_cfg(), vec!["bait".into(); 20], 61);
    let (bait, _) = open_run(&m, 1);
    m.apply(Action::PlayCard { hand_index: 0, target: Target::Point(bait) }).unwrap();
    // Point the zombie at the same place with and without the bait: beyond
    // 80 m it moves the same way.
    let g = &m.sim().grid;
    let c = g.cell_of(bait[0] + 85.0, bait[1]);
    let far = g.cell_center((c..).find(|&c| g.kind[c] == WALK).unwrap());
    let z = lone_zombie(&mut m, far);
    let mut n = match_with(lure_cfg(), vec!["bait".into(); 20], 61);
    let zn = lone_zombie(&mut n, far);
    assert_eq!(z, zn);
    for _ in 0..3 {
        m.step();
        n.step();
    }
    assert_eq!((m.sim().x[z], m.sim().y[z]), (n.sim().x[z], n.sim().y[z]));
    // An untouched bait stays for the next wave.
    clear_outbreak(&mut m);
    m.step();
    assert_eq!(m.phase(), Phase::WaveWon);
    m.apply(Action::NextWave).unwrap();
    assert_eq!(m.sim().lures.len(), 1);
}

#[test]
fn car_alarm_pulls_for_ten_seconds() {
    let cfg = lure_cfg();
    let mut m = match_with(cfg.clone(), vec!["car_alarm".into(); 20], 62);
    let (alarm, start) = open_run(&m, 15);
    assert_eq!(m.apply(Action::PlayCard { hand_index: 0, target: Target::Point(alarm) }), Err(ActionError::CardWrongPhase { card: "car_alarm".into(), kind: CardKind::Tactical, phase: Phase::Prep }));
    let z = lone_zombie(&mut m, start);
    m.apply(Action::PlayCard { hand_index: 0, target: Target::Point(alarm) }).unwrap();
    assert_eq!(m.sim().lures[0].hp, None);
    for _ in 0..199 {
        m.step();
    }
    assert_eq!(m.sim().lures.len(), 1, "still ringing after 199 ticks");
    assert!(dist(&m, z, alarm) <= cfg.lure_reach_m, "at the alarm: {}", dist(&m, z, alarm));
    m.step();
    assert!(m.sim().lures.is_empty(), "silent after 10 s (200 ticks)");
    // Outside the revealed area is refused; alarms end with the wave.
    let far = m.radius_m() + 30.0;
    let [cx, cy] = m.center();
    assert_eq!(m.apply(Action::PlayCard { hand_index: 0, target: Target::Point([cx + far, cy]) }), Err(ActionError::OutsideRevealed));
    m.apply(Action::PlayCard { hand_index: 0, target: Target::Point(alarm) }).unwrap();
    clear_outbreak(&mut m);
    m.step();
    m.apply(Action::NextWave).unwrap();
    assert!(m.sim().lures.is_empty());
}

#[test]
fn a_lured_zombie_still_bites_civilians_in_reach() {
    let mut m = match_with(common::cfg(), vec!["bait".into(); 20], 63);
    let (bait, _) = open_run(&m, 1);
    m.apply(Action::PlayCard { hand_index: 0, target: Target::Point(bait) }).unwrap();
    m.apply(Action::StartWave).unwrap();
    clear_outbreak(&mut m);
    let sim = m.debug_sim_mut();
    let civ: Vec<usize> = (0..sim.n).filter(|&i| sim.state[i] == sim_core::sim::CIVILIAN).take(2).collect();
    let (z, c) = (civ[0], civ[1]);
    sim.x[c] = bait[0] + 20.0;
    sim.y[c] = bait[1];
    sim.force_zombie(z, bait[0] + 20.0, bait[1]);
    m.step();
    assert_eq!(m.sim().state[c], INFECTED);
}

#[test]
fn lures_are_in_the_state_hash() {
    let with_bait = |dx: f32| {
        let mut m = match_with(lure_cfg(), vec!["bait".into(); 20], 64);
        let (bait, _) = open_run(&m, 2);
        m.apply(Action::PlayCard { hand_index: 0, target: Target::Point([bait[0] + dx, bait[1]]) }).unwrap();
        m.state_hash()
    };
    assert_eq!(with_bait(0.0), with_bait(0.0));
    assert_ne!(with_bait(0.0), with_bait(2.0));
}

#[test]
fn a_lure_played_on_water_or_a_gate_lands_on_open_ground() {
    let mut m = match_with(lure_cfg(), vec!["bait".into(); 20], 65);
    let (p, q) = open_run(&m, 4);
    for (point, kind) in [(p, sim_core::grid::WATER), (q, GATE)] {
        let c = m.sim().grid.cell_of(point[0], point[1]);
        m.debug_sim_mut().grid.set_kind(c, kind);
        m.apply(Action::PlayCard { hand_index: 0, target: Target::Point(point) }).unwrap();
        let l = m.sim().lures.last().unwrap();
        let lc = m.sim().grid.cell_of(l.x, l.y);
        assert_ne!(lc, c);
        assert_eq!(m.sim().grid.kind[lc], WALK, "zombies can reach it");
    }
}

#[test]
fn a_wall_between_a_zombie_and_the_bait_blocks_the_pull() {
    // A building wall across the straight line, 24 m tall: the zombie
    // behind it moves as if there were no bait (it follows the chase route
    // instead of stalling against the wall).
    let walled = |bait_played: bool| {
        let mut m = match_with(lure_cfg(), vec!["bait".into(); 20], 66);
        let (bait, start) = open_run(&m, 15);
        if bait_played {
            m.apply(Action::PlayCard { hand_index: 0, target: Target::Point(bait) }).unwrap();
        }
        let g = &m.sim().grid;
        let mid = g.cell_of(bait[0], bait[1]) + 7;
        let w = g.w;
        for r in 0..25 {
            m.debug_sim_mut().grid.set_kind(mid + r * w - 12 * w, WALL);
        }
        let z = lone_zombie(&mut m, start);
        for _ in 0..60 {
            m.step();
        }
        (m.sim().x[z], m.sim().y[z])
    };
    assert_eq!(walled(true), walled(false));
}

// ------------------------------------------------------------------ logistics

#[test]
fn radio_hq_and_quartermaster_are_untargeted_prep_cards() {
    let db = CardDb::default_cards();
    for (id, effect) in [("radio_hq", Effect::Draw { cards: 2 }), ("quartermaster", Effect::DrawFirst { kind: CardKind::Fortification })] {
        let c = db.get(id).unwrap();
        assert_eq!((c.kind, c.rarity, c.cost, &c.effect), (CardKind::Logistics, Rarity::Common, 1, &effect), "{id}");
        assert_eq!(c.effect.target_kind(), TargetKind::None);
    }
    let mut m = mono("radio_hq", 60);
    let [cx, cy] = m.center();
    assert_eq!(m.apply(Action::PlayCard { hand_index: 0, target: Target::Point([cx, cy]) }), Err(ActionError::WrongTarget { card: "radio_hq".into(), expected: TargetKind::None }));
    m.apply(Action::StartWave).unwrap();
    assert_eq!(
        m.apply(Action::PlayCard { hand_index: 0, target: Target::None }),
        Err(ActionError::CardWrongPhase { card: "radio_hq".into(), kind: CardKind::Logistics, phase: Phase::Running })
    );
}

#[test]
fn radio_hq_draws_two_and_reshuffles_the_discard_when_the_deck_runs_out() {
    let mut m = mono("radio_hq", 61);
    m.debug_edit_cards(DebugCardEdit::Supply(100));
    let (hand, deck, supply) = (m.hand_ids().len(), owned(m.debug_deck_ids()), m.supply());
    m.apply(Action::PlayCard { hand_index: 0, target: Target::None }).unwrap();
    assert_eq!(m.hand_ids().len(), hand + 1, "one played, two drawn");
    assert_eq!(owned(m.debug_deck_ids()), deck[2..], "the top two cards were drawn");
    assert_eq!((m.discard_ids(), m.supply()), (vec!["radio_hq"], supply - 1));
    // Keep playing: the deck runs out and the discard is reshuffled into it.
    while m.reshuffles() == 0 {
        let (hand, deck) = (m.hand_ids().len(), m.deck_count());
        m.apply(Action::PlayCard { hand_index: 0, target: Target::None }).unwrap();
        if m.reshuffles() > 0 {
            assert!(deck < 2, "reshuffled with {deck} cards left");
            assert_eq!(m.hand_ids().len(), hand + 1, "still drew two");
        }
    }
    assert_eq!(all_cards(&m).len(), 20);
}

#[test]
fn quartermaster_draws_the_topmost_fortification_and_leaves_the_rest_in_order() {
    let deck = ids(&[("quartermaster", 5), ("rifles", 12), ("light_fence", 3)]);
    // A seed whose deck has a fortification under at least one other card,
    // and the quartermaster in hand.
    let mut m = (1..200u64)
        .map(|seed| match_with(common::cfg(), deck.clone(), seed))
        .find(|m| m.hand_ids().contains(&"quartermaster") && m.debug_deck_ids().iter().position(|&c| c == "light_fence").is_some_and(|p| p > 0))
        .expect("a seed with a buried fence");
    let before = owned(m.debug_deck_ids());
    let top = before.iter().position(|c| c == "light_fence").unwrap();
    let hand = m.hand_ids().len();
    let supply = m.supply();
    m.apply(Action::PlayCard { hand_index: hand_index_of(&m, "quartermaster"), target: Target::None }).unwrap();
    assert_eq!(m.hand_ids().len(), hand);
    assert_eq!(m.hand_ids().last(), Some(&"light_fence"));
    let mut rest = before.clone();
    rest.remove(top);
    assert_eq!(owned(m.debug_deck_ids()), rest, "the others keep their order");
    assert_eq!((m.discard_ids(), m.supply()), (vec!["quartermaster"], supply - 1));
}

#[test]
fn quartermaster_without_a_fortification_in_the_deck_draws_nothing_and_is_spent() {
    let mut m = match_with(common::cfg(), ids(&[("quartermaster", 10), ("rifles", 10)]), 62);
    let q = hand_index_of(&m, "quartermaster");
    let (hand, deck, supply) = (m.hand_ids().len(), owned(m.debug_deck_ids()), m.supply());
    m.apply(Action::PlayCard { hand_index: q, target: Target::None }).unwrap();
    assert_eq!(m.hand_ids().len(), hand - 1);
    assert_eq!(owned(m.debug_deck_ids()), deck, "no reshuffle, same order");
    assert_eq!((m.discard_ids(), m.supply(), m.reshuffles()), (vec!["quartermaster"], supply - 1, 0));
}

#[test]
fn quartermaster_skips_traps_and_lures_and_draws_a_checkpoint_or_quarantine_zone() {
    let safe = ["checkpoint", "quarantine_zone"];
    let deck = ids(&[("quartermaster", 5), ("spike_strip", 4), ("landmines", 3), ("bait", 4), ("checkpoint", 2), ("quarantine_zone", 2)]);
    // A seed whose deck has a trap or lure above every safe-area card.
    let mut m = (1..500u64)
        .map(|seed| match_with(common::cfg(), deck.clone(), seed))
        .find(|m| m.hand_ids().contains(&"quartermaster") && m.debug_deck_ids().iter().position(|c| safe.contains(c)).is_some_and(|p| p > 0))
        .expect("a seed with a buried safe-area card");
    let before = owned(m.debug_deck_ids());
    let top = before.iter().position(|c| safe.contains(&c.as_str())).unwrap();
    m.apply(Action::PlayCard { hand_index: hand_index_of(&m, "quartermaster"), target: Target::None }).unwrap();
    assert_eq!(m.hand_ids().last().copied(), Some(before[top].as_str()));
    let mut rest = before.clone();
    rest.remove(top);
    assert_eq!(owned(m.debug_deck_ids()), rest, "traps and lures above it stay in order");
}

#[test]
fn logistics_officer_and_scavenge_in_cards_json() {
    let db = CardDb::default_cards();
    let lo = db.get("logistics_officer").unwrap();
    assert_eq!((lo.kind, lo.rarity, lo.cost, &lo.effect, &lo.keywords), (CardKind::Logistics, Rarity::Common, 1, &Effect::Reorder { cards: 3 }, &vec![Keyword::Surplus]));
    assert_eq!(lo.effect.target_kind(), TargetKind::Order);
    let sc = db.get("scavenge").unwrap();
    assert_eq!((sc.kind, sc.rarity, sc.cost, &sc.effect), (CardKind::Logistics, Rarity::Uncommon, 1, &Effect::Recover));
    assert_eq!(sc.effect.target_kind(), TargetKind::Discard);
}

#[test]
fn logistics_officer_shows_the_top_three_and_puts_them_back_in_the_chosen_order() {
    let deck = ids(&[("logistics_officer", 5), ("rifles", 5), ("light_fence", 5), ("grenades", 5)]);
    let mut m = (1..200u64).map(|seed| match_with(common::cfg(), deck.clone(), seed)).find(|m| m.hand_ids().contains(&"logistics_officer")).unwrap();
    let lo = hand_index_of(&m, "logistics_officer");
    let before = owned(m.debug_deck_ids());
    assert_eq!(owned(m.hand()[lo as usize].choices.iter().map(String::as_str).collect()), before[..3], "the top 3, next first");
    let others: Vec<_> = m.hand().iter().filter(|h| h.card != "logistics_officer").map(|h| h.choices.clone()).collect();
    assert!(others.iter().all(Vec::is_empty), "other cards show no choices");
    let (hand, supply) = (m.hand_ids().len(), m.supply());
    // Not an order of the top 3: refused, nothing spent.
    for bad in [vec![0, 1], vec![0, 1, 1], vec![0, 1, 3], vec![0, 1, 2, 3]] {
        assert_eq!(m.apply(Action::PlayCard { hand_index: lo, target: Target::Order(bad) }), Err(ActionError::BadOrder { card: "logistics_officer".into(), cards: 3 }));
    }
    assert_eq!((m.hand_ids().len(), m.supply()), (hand, supply));
    m.apply(Action::PlayCard { hand_index: lo, target: Target::Order(vec![2, 0, 1]) }).unwrap();
    let want: Vec<String> = [&before[2], &before[0], &before[1]].into_iter().chain(&before[3..]).cloned().collect();
    assert_eq!(owned(m.debug_deck_ids()), want);
    assert_eq!((m.hand_ids().len(), m.discard_ids(), m.supply()), (hand - 1, vec!["logistics_officer"], supply - 1));
}

#[test]
fn logistics_officer_with_a_short_deck_orders_what_is_left_without_a_reshuffle() {
    let deck = ids(&[("logistics_officer", 2), ("radio_hq", 18)]);
    let mut m = (1..200u64).map(|seed| match_with(common::cfg(), deck.clone(), seed)).find(|m| m.hand_ids().contains(&"logistics_officer")).unwrap();
    m.debug_edit_cards(DebugCardEdit::Supply(100));
    // Radio HQs draw the deck down to one card (15 - 2 - 2 ...).
    while m.deck_count() > 1 {
        m.apply(Action::PlayCard { hand_index: hand_index_of(&m, "radio_hq"), target: Target::None }).unwrap();
    }
    let lo = hand_index_of(&m, "logistics_officer");
    let deck = owned(m.debug_deck_ids());
    assert_eq!(m.hand()[lo as usize].choices, deck);
    assert_eq!(m.apply(Action::PlayCard { hand_index: lo, target: Target::Order(vec![0, 1, 2]) }), Err(ActionError::BadOrder { card: "logistics_officer".into(), cards: 1 }));
    m.apply(Action::PlayCard { hand_index: lo, target: Target::Order(vec![0]) }).unwrap();
    assert_eq!((owned(m.debug_deck_ids()), m.reshuffles()), (deck, 0), "the discard is not shuffled in to look at 3");
}

#[test]
fn scavenge_returns_the_chosen_discard_card_to_the_hand() {
    let deck = ids(&[("scavenge", 5), ("radio_hq", 15)]);
    let mut m = (1..200u64).map(|seed| match_with(common::cfg(), deck.clone(), seed)).find(|m| m.hand_ids().contains(&"scavenge") && m.hand_ids().iter().filter(|&&c| c == "radio_hq").count() >= 2).unwrap();
    m.debug_edit_cards(DebugCardEdit::Supply(100));
    let s = hand_index_of(&m, "scavenge");
    // Empty discard: nothing to take, nothing spent.
    assert!(m.hand()[s as usize].choices.is_empty());
    assert_eq!(m.apply(Action::PlayCard { hand_index: s, target: Target::Discard(0) }), Err(ActionError::NotInDiscard { index: 0 }));
    // Two radio HQs played: the discard holds them.
    for _ in 0..2 {
        m.apply(Action::PlayCard { hand_index: hand_index_of(&m, "radio_hq"), target: Target::None }).unwrap();
    }
    let s = hand_index_of(&m, "scavenge");
    let discard = owned(m.discard_ids());
    assert_eq!(m.hand()[s as usize].choices, discard, "the discard, oldest first");
    assert_eq!(m.apply(Action::PlayCard { hand_index: s, target: Target::Discard(2) }), Err(ActionError::NotInDiscard { index: 2 }));
    let (hand, supply) = (m.hand_ids().len(), m.supply());
    m.apply(Action::PlayCard { hand_index: s, target: Target::Discard(0) }).unwrap();
    assert_eq!(m.hand_ids().len(), hand, "one played, one back");
    assert_eq!(m.hand_ids().last(), Some(&"radio_hq"));
    assert_eq!((m.discard_ids(), m.supply()), (vec!["radio_hq", "scavenge"], supply - 1));
    assert_eq!(all_cards(&m).len(), 20);
}

#[test]
fn gas_trap_and_fuel_ditch_in_cards_json() {
    let db = CardDb::default_cards();
    let gas = db.get("gas_trap").unwrap();
    assert_eq!((gas.kind, gas.rarity, gas.cost), (CardKind::Trap, Rarity::Uncommon, 3));
    assert_eq!(gas.effect, Effect::Gas { radius_m: 15.0, damage: 15, interval_s: 1.0 });
    assert_eq!(gas.effect.target_kind(), TargetKind::Point);
    let ditch = db.get("fuel_ditch").unwrap();
    assert_eq!((ditch.kind, ditch.rarity, ditch.cost), (CardKind::Trap, Rarity::Rare, 4));
    assert_eq!(ditch.effect, Effect::Ditch { length_m: 60.0, damage: 25, interval_s: 1.0, burn_s: 10.0 });
    assert_eq!(ditch.effect.target_kind(), TargetKind::Polyline);
}

/// Agent `i` made a soldier on foot at `p` (it no longer counts as a civilian).
fn soldier_at(sim: &mut Sim, i: usize, p: [f32; 2]) {
    sim.state[i] = SOLDIER;
    sim.stats.civilians -= 1;
    (sim.x[i], sim.y[i]) = (p[0], p[1]);
}

#[test]
fn a_gas_trap_hurts_everyone_inside_it_every_second() {
    use sim_core::sim::{CIVILIAN, DEAD};
    let mut sim = frozen_sim();
    let [cx, cy] = sim.to_sim(0.0, 0.0);
    let [x, y] = open_spot(&sim, cx, cy);
    sim.gas.push(GasTrap { x, y, radius_m: 15.0, damage: 15, interval_ticks: 20 });
    sim.force_zombie(0, x + 10.0, y); // inside
    sim.force_zombie(1, x, y + 20.0); // outside
    (sim.x[2], sim.y[2]) = (x - 5.0, y); // a civilian inside
    (sim.x[3], sim.y[3]) = (x - 20.0, y); // a civilian outside
    soldier_at(&mut sim, 4, [x, y - 5.0]);
    sim.start_without_outbreak();
    let (hp, civilians, dead) = (sim.cfg.zombie_hp, sim.stats.civilians, sim.stats.dead);
    // 3 s: 3 pulses of 15.
    for _ in 0..60 {
        sim.step();
    }
    assert_eq!((sim.state[0], sim.hp[0]), (ZOMBIE, hp - 45));
    assert_eq!((sim.state[1], sim.hp[1]), (ZOMBIE, hp));
    assert_eq!((sim.state[2], sim.state[3], sim.state[4]), (DEAD, CIVILIAN, DEAD), "people inside die");
    assert_eq!((sim.stats.civilians, sim.stats.dead), (civilians - 1, dead + 2), "a soldier is not a civilian");
    assert_eq!(sim.gas.len(), 1, "it stays");
}

#[test]
fn a_fuel_ditch_lights_on_the_first_zombie_burns_10_s_then_is_gone() {
    use sim_core::sim::{CIVILIAN, DEAD};
    let mut sim = frozen_sim();
    let [cx, cy] = sim.to_sim(0.0, 0.0);
    let p = open_spot(&sim, cx, cy);
    let q = open_spot(&sim, cx + 20.0, cy);
    let mut cells = vec![sim.grid.cell_of(p[0], p[1]) as u32, sim.grid.cell_of(q[0], q[1]) as u32];
    cells.sort_unstable();
    sim.ditches.push(FuelDitch { cells, damage: 25, interval_ticks: 20, burn_ticks: 200, lit: None });
    sim.force_zombie(0, p[0], p[1] + 15.0); // off the ditch
    sim.hp[0] = 1000;
    (sim.x[1], sim.y[1]) = (q[0], q[1]); // a civilian on it
    soldier_at(&mut sim, 2, q);
    (sim.x[3], sim.y[3]) = (p[0], p[1] - 15.0); // a civilian off it
    sim.start_without_outbreak();
    for _ in 0..20 {
        sim.step();
    }
    assert_eq!(sim.ditches[0].lit, None, "civilians on it don't light it");
    assert_eq!((sim.state[1], sim.hp[0]), (CIVILIAN, 1000));
    // The zombie reaches it: lit, the first pulse at once, everyone on it hit.
    (sim.x[0], sim.y[0]) = (p[0], p[1]);
    sim.step();
    assert_eq!(sim.ditches[0].lit, Some(1));
    assert_eq!((sim.hp[0], sim.state[1], sim.state[2], sim.state[3]), (975, DEAD, DEAD, CIVILIAN));
    // 25 a second for 10 s (200 ticks), then gone.
    for _ in 0..198 {
        sim.step();
    }
    assert_eq!(sim.ditches.len(), 1);
    sim.step();
    assert!(sim.ditches.is_empty(), "used up");
    assert_eq!(sim.hp[0], 1000 - 250);
    for _ in 0..40 {
        sim.step();
    }
    assert_eq!(sim.hp[0], 750, "nothing burns any more");
}

/// A strike at (x, y), 15 m: `pulses` pulses of `damage` every
/// `interval_ticks` from tick 0 (napalm; 1 pulse: a one-shot strike).
fn burning(x: f32, y: f32, damage: u16, interval_ticks: u32, pulses: u32) -> AreaEffect {
    AreaEffect { x, y, radius_m: 15.0, damage, next_tick: 0, interval_ticks, pulses, pulses_left: pulses, kills: 0 }
}

#[test]
fn overlapping_gas_traps_hurt_like_one() {
    let mut sim = frozen_sim();
    let [cx, cy] = sim.to_sim(0.0, 0.0);
    let [x, y] = open_spot(&sim, cx, cy);
    for _ in 0..2 {
        sim.gas.push(GasTrap { x, y, radius_m: 15.0, damage: 15, interval_ticks: 20 });
    }
    sim.force_zombie(0, x, y);
    sim.start_without_outbreak();
    let hp = sim.cfg.zombie_hp;
    for _ in 0..60 {
        sim.step();
    }
    assert_eq!(sim.hp[0], hp - 45, "3 pulses of one trap");
}

#[test]
fn of_overlapping_zones_of_one_type_only_the_strongest_hits_the_older_on_a_tie() {
    let mut sim = frozen_sim();
    let [cx, cy] = sim.to_sim(0.0, 0.0);
    let [x, y] = open_spot(&sim, cx, cy);
    sim.gas.push(GasTrap { x, y, radius_m: 15.0, damage: 15, interval_ticks: 20 });
    // Stronger (30 per second), placed later: it alone hits zombie 0.
    sim.gas.push(GasTrap { x, y, radius_m: 15.0, damage: 30, interval_ticks: 20 });
    // As strong as the first (15 per second), placed later: the first wins.
    sim.gas.push(GasTrap { x: x + 30.0, y, radius_m: 15.0, damage: 15, interval_ticks: 20 });
    sim.gas.push(GasTrap { x: x + 30.0, y, radius_m: 15.0, damage: 30, interval_ticks: 40 });
    sim.force_zombie(0, x, y);
    sim.force_zombie(1, x + 30.0, y);
    // Napalm: the stronger one only, on its own schedule.
    sim.effects.push(burning(x, y + 30.0, 25, 20, 12));
    sim.effects.push(burning(x, y + 30.0, 40, 20, 12));
    sim.force_zombie(2, x, y + 30.0);
    sim.start_without_outbreak();
    for i in 0..3 {
        sim.hp[i] = 1000;
    }
    for _ in 0..60 {
        sim.step();
    }
    assert_eq!(sim.hp[0], 1000 - 90, "3 pulses of the 30 only");
    assert_eq!(sim.hp[1], 1000 - 45, "3 pulses of the older 15 only");
    assert_eq!(sim.hp[2], 1000 - 120, "3 pulses of the 40 only");
}

#[test]
fn zones_of_different_types_and_one_shot_strikes_still_add_up() {
    let mut sim = frozen_sim();
    let [cx, cy] = sim.to_sim(0.0, 0.0);
    let [x, y] = open_spot(&sim, cx, cy);
    sim.gas.push(GasTrap { x, y, radius_m: 15.0, damage: 15, interval_ticks: 20 });
    sim.effects.push(burning(x, y, 25, 20, 3));
    // Two one-shot strikes on the same spot: both hit.
    sim.effects.push(burning(x, y, 7, 20, 1));
    sim.effects.push(burning(x, y, 7, 20, 1));
    sim.force_zombie(0, x, y);
    sim.start_without_outbreak();
    sim.hp[0] = 1000;
    for _ in 0..60 {
        sim.step();
    }
    assert_eq!(sim.hp[0], 1000 - 3 * 15 - 3 * 25 - 2 * 7, "gas, napalm and both strikes");
}

#[test]
fn overlapping_napalm_takes_over_once_the_older_burns_out() {
    let mut sim = frozen_sim();
    let [cx, cy] = sim.to_sim(0.0, 0.0);
    let [x, y] = open_spot(&sim, cx, cy);
    sim.effects.push(burning(x, y, 25, 20, 2));
    sim.effects.push(burning(x, y, 25, 20, 4));
    sim.force_zombie(0, x, y);
    sim.start_without_outbreak();
    sim.hp[0] = 1000;
    for _ in 0..100 {
        sim.step();
    }
    assert_eq!(sim.hp[0], 1000 - 4 * 25, "the older's 2 pulses, then the newer's last 2");
}

#[test]
fn overlapping_spike_strips_give_one_hit_and_one_slow() {
    let mut sim = frozen_sim();
    let [cx, cy] = sim.to_sim(0.0, 0.0);
    let p = open_spot(&sim, cx, cy);
    let c = sim.grid.cell_of(p[0], p[1]) as u32;
    sim.spikes.push(SpikeStrip { cells: vec![c], damage: 20, slow_ticks: 40 });
    sim.spikes.push(SpikeStrip { cells: vec![c], damage: 30, slow_ticks: 40 });
    sim.force_zombie(0, p[0], p[1]);
    sim.start_without_outbreak();
    let hp = sim.cfg.zombie_hp;
    sim.step();
    assert_eq!((sim.hp[0], sim.slow[0]), (hp - 30, 40), "the stronger strip, once");
}

#[test]
fn overlapping_fuel_ditches_burn_like_one() {
    let mut sim = frozen_sim();
    let [cx, cy] = sim.to_sim(0.0, 0.0);
    let p = open_spot(&sim, cx, cy);
    let c = sim.grid.cell_of(p[0], p[1]) as u32;
    for _ in 0..2 {
        sim.ditches.push(FuelDitch { cells: vec![c], damage: 25, interval_ticks: 20, burn_ticks: 200, lit: None });
    }
    sim.force_zombie(0, p[0], p[1]);
    sim.start_without_outbreak();
    sim.hp[0] = 1000;
    for _ in 0..60 {
        sim.step();
    }
    assert_eq!(sim.ditches.iter().map(|d| d.lit).collect::<Vec<_>>(), vec![Some(60), Some(60)], "both lit");
    assert_eq!(sim.hp[0], 1000 - 3 * 25, "3 pulses of one ditch");
}

#[test]
fn gas_traps_are_played_in_prep_and_stay_all_match() {
    let mut m = match_with(frozen_cfg(), ids(&[("gas_trap", 20)]), 39);
    let [cx, cy] = m.center();
    let target = open_spot(m.sim(), cx, cy);
    let far = m.radius_m() + 30.0;
    assert_eq!(m.apply(Action::PlayCard { hand_index: 0, target: Target::Point([cx + far, cy]) }), Err(ActionError::OutsideRevealed));
    let supply = m.supply();
    m.apply(Action::PlayCard { hand_index: 0, target: Target::Point(target) }).unwrap();
    assert_eq!(m.supply(), supply - 3);
    let gas = m.sim().gas.clone();
    assert_eq!(gas, vec![GasTrap { x: target[0], y: target[1], radius_m: 15.0, damage: 15, interval_ticks: 20 }]);
    let hp = m.sim().cfg.zombie_hp;
    let z = one_frozen_zombie(&mut m, [target[0] + 5.0, target[1]]);
    for _ in 0..20 {
        m.step();
    }
    assert_eq!(m.sim().hp[z], hp - 15);
    clear_outbreak(&mut m);
    m.step();
    assert_eq!(m.phase(), Phase::WaveWon);
    m.apply(Action::NextWave).unwrap();
    assert_eq!(m.sim().gas, gas, "it stays for the next wave");
}

#[test]
fn a_fuel_ditch_is_a_60_m_line_that_waits_until_lit_and_burns_out_with_the_wave() {
    let mut m = match_with(frozen_cfg(), ids(&[("fuel_ditch", 20)]), 36);
    let [cx, cy] = m.center();
    let long: Vec<[f32; 2]> = (0..8).map(|k| [cx - 90.0 + 24.0 * k as f32, cy + 2.0 * (k % 2) as f32]).collect();
    let e = m.apply(Action::PlayCard { hand_index: 0, target: Target::Polyline(long) }).unwrap_err();
    assert!(matches!(&e, ActionError::Placement { reason } if reason.contains("allows 60 m")), "{e}");
    let supply = m.supply();
    m.apply(Action::PlayCard { hand_index: 0, target: Target::Polyline(vec![[cx - 25.0, cy - 50.0], [cx + 25.0, cy - 50.0]]) }).unwrap();
    assert_eq!(m.supply(), supply - 4);
    let ditch = m.sim().ditches[0].clone();
    assert!(!ditch.cells.is_empty() && ditch.cells.iter().all(|&c| m.sim().grid.kind[c as usize] == WALK), "on open ground");
    assert_eq!((ditch.damage, ditch.interval_ticks, ditch.burn_ticks, ditch.lit), (25, 20, 200, None));
    // A wave with no zombie on it: it waits for the next one.
    m.apply(Action::StartWave).unwrap();
    clear_outbreak(&mut m);
    m.step();
    m.apply(Action::NextWave).unwrap();
    assert_eq!(m.sim().ditches, vec![ditch.clone()]);
    // Lit, then the wave is won: a ditch still burning is used up.
    let p = m.sim().grid.cell_center(ditch.cells[0] as usize);
    let z = one_frozen_zombie(&mut m, p);
    m.step();
    assert_eq!(m.sim().ditches[0].lit, Some(1));
    assert_eq!(m.sim().hp[z], m.sim().cfg.zombie_hp - 25);
    clear_outbreak(&mut m);
    m.step();
    assert_eq!(m.phase(), Phase::WaveWon);
    m.apply(Action::NextWave).unwrap();
    assert!(m.sim().ditches.is_empty());
}

#[test]
fn gas_hits_a_swimmer_in_the_water_and_a_ditch_cannot_cross_water() {
    use sim_core::grid::WATER;
    use sim_core::sim::SWIMMER;
    let mut sim = frozen_sim();
    let [cx, cy] = sim.to_sim(0.0, 0.0);
    let [x, y] = open_spot(&sim, cx, cy);
    let w = sim.grid.cell_of(x + 10.0, y);
    sim.grid.set_kind(w, WATER);
    sim.gas.push(GasTrap { x, y, radius_m: 15.0, damage: 15, interval_ticks: 20 });
    let [wx, wy] = sim.grid.cell_center(w);
    sim.force_zombie(0, wx, wy);
    sim.zombie_type[0] = SWIMMER;
    sim.start_without_outbreak();
    let hp = sim.hp[0];
    for _ in 0..20 {
        sim.step();
    }
    assert_eq!(sim.hp[0], hp - 15, "the cloud covers the water");

    // A ditch, like a spike strip, can't be dragged across water.
    let mut m = match_with(frozen_cfg(), ids(&[("fuel_ditch", 20)]), 36);
    let [cx, cy] = m.center();
    let line = vec![[cx - 25.0, cy - 50.0], [cx + 25.0, cy - 50.0]];
    let (_, open) = m.sim().fence_preview(&line).unwrap();
    let wet = *open.iter().find(|&&c| m.sim().grid.kind[c] == WALK).unwrap();
    m.debug_sim_mut().grid.set_kind(wet, WATER);
    let e = m.apply(Action::PlayCard { hand_index: 0, target: Target::Polyline(line) }).unwrap_err();
    assert!(matches!(&e, ActionError::Placement { reason } if reason.contains("water")), "{e}");
    assert!(m.sim().ditches.is_empty());
}

#[test]
fn gas_spares_the_armored_patrol_car() {
    let mut cfg = frozen_cfg();
    cfg.zombie_hp = 10_000; // keeps the wave running under the machine gun
    let mut m = match_with(cfg, ids(&[("armored_patrol", 20)]), 35);
    let s = open_near_centre(&m);
    m.apply(Action::PlayCard { hand_index: 0, target: Target::Polyline(vec![s, [s[0], s[1] - 60.0]]) }).unwrap();
    let k = m.sim().towers.len() - 1;
    m.debug_sim_mut().gas.push(GasTrap { x: s[0], y: s[1], radius_m: 80.0, damage: 15, interval_ticks: 20 });
    let far = open_between(&m, s, 90.0, 200.0);
    one_frozen_zombie(&mut m, far);
    for _ in 0..60 {
        m.step();
    }
    let car = &m.sim().towers[k];
    assert!(car.max_hp > 0.0 && car.hp == car.max_hp, "armored: gas only hurts agents ({} / {})", car.hp, car.max_hp);
}

// ------------------------------------------------------------ safe zones

#[test]
fn safe_house_and_fortified_shelter_are_building_fortifications() {
    let db = CardDb::default_cards();
    for (id, rarity, cost, hp_factor) in [("safe_house", Rarity::Common, 2, 1.0), ("fortified_shelter", Rarity::Uncommon, 4, 3.0)] {
        let c = db.get(id).unwrap();
        assert_eq!((c.kind, c.rarity, c.cost), (CardKind::Fortification, rarity, cost), "{id}");
        assert_eq!(c.effect, Effect::Shelter { capacity: 40, hp_factor }, "{id}");
        assert_eq!(c.effect.target_kind(), TargetKind::Buildings, "{id}");
    }
}

#[test]
fn a_safe_zone_takes_in_civilians_by_band_and_has_hp_by_band() {
    for (card, hp_factor) in [("safe_house", 1.0), ("fortified_shelter", 3.0)] {
        let mut m = mono(card, 30);
        m.debug_edit_cards(DebugCardEdit::Supply(100));
        let mc = m.config().match_.clone();
        let mut by_band = [None; 4];
        for b in free_buildings(&m, 10_000) {
            by_band[m.building_band(b).unwrap()].get_or_insert(b);
        }
        for (band, b) in by_band.iter().enumerate() {
            let b = b.unwrap();
            m.apply(Action::PlayCard { hand_index: 0, target: Target::Buildings(vec![b]) }).unwrap();
            let t = m.sim().towers.iter().find(|t| t.building == b).unwrap();
            let capacity = (40.0 * mc.building_band_scale[band]).round() as u32;
            let hp = mc.building_hp[band] * hp_factor;
            assert_eq!((t.capacity, t.crew, t.hp, t.max_hp), (capacity, 0, hp, hp), "{card} band {band}");
            assert_eq!(t.doors, m.sim().building_doors(b));
            assert!(matches!(m.structure_of_building(b).unwrap().kind, StructureKind::Shelter { building } if building == b));
        }
        assert_eq!(m.sim().towers.iter().map(|t| t.capacity).collect::<Vec<_>>(), vec![30, 40, 50, 60]);
    }
}

/// Every civilian awake, zombies frozen (biting only with `bite`), and safe
/// houses on the first `n` free buildings (towers `0..n`), on the Marais
/// without its walls.
fn sheltering(n: usize, bite: bool, seed: u64) -> Match {
    let mut cfg = frozen_cfg();
    cfg.wake_radius_m = 10_000.0;
    if bite {
        cfg.bite_radius_m = common::cfg().bite_radius_m;
    }
    let mut m = match_on(&marais_without_walls(), cfg, ids(&[("safe_house", 20)]), seed);
    m.debug_edit_cards(DebugCardEdit::Supply(100));
    for b in free_buildings(&m, n) {
        m.apply(Action::PlayCard { hand_index: 0, target: Target::Buildings(vec![b]) }).unwrap();
    }
    m
}

/// An open cell 150 to 200 m from the centre (a frozen zombie there keeps
/// the wave running).
fn away(m: &Match) -> [f32; 2] {
    open_between(m, open_near_centre(m), 150.0, 200.0)
}

/// The shelter field from the open doors of towers `ts`, by brute force.
fn shelter_from(m: &Match, ts: &[usize]) -> Vec<i32> {
    let g = &m.sim().grid;
    let seeds: Vec<(u32, i32)> = ts.iter().flat_map(|&t| m.sim().towers[t].doors.iter()).filter(|&&c| g.kind[c as usize] == WALK).map(|&c| (c, 0)).collect();
    sim_core::field::brute_force(g, sim_core::field::Mode::Flee, 0, &seeds)
}

fn sheltered_in(m: &Match, t: usize) -> Vec<usize> {
    let s = m.sim();
    (0..s.n).filter(|&i| s.state[i] == SHELTERED && s.timer[i] as usize == t).collect()
}

/// Stats agree with the agents: sheltered civilians count as civilians.
fn assert_counts(m: &Match) {
    let s = m.sim();
    let count = |st: &[u8]| (0..s.n).filter(|&i| st.contains(&s.state[i])).count() as u32;
    assert_eq!(s.stats.civilians, count(&[sim_core::sim::CIVILIAN, SHELTERED]));
    assert_eq!(s.stats.infected, count(&[INFECTED]));
}

#[test]
fn fleeing_civilians_go_to_the_nearest_safe_zone_with_room_then_the_next() {
    let mut m = sheltering(2, false, 40);
    m.debug_sim_mut().towers[0].capacity = 3;
    m.debug_sim_mut().towers[1].capacity = 10_000;
    let far = away(&m);
    one_frozen_zombie(&mut m, far);
    m.step();
    assert_eq!(m.sim().shelter, shelter_from(&m, &[0, 1]), "toward the nearest open door of either");
    let mut ticks = 0;
    while m.sim().towers[0].crew < 3 {
        m.step();
        ticks += 1;
        assert!(ticks < 600, "civilians reach the first safe house");
    }
    // Full: no one else gets in, and the field leads to the other one only.
    for _ in 0..200 {
        m.step();
        assert_eq!(m.sim().towers[0].crew, 3);
        assert_eq!(sheltered_in(&m, 0).len(), 3);
        assert_counts(&m);
    }
    assert_eq!(m.sim().shelter, shelter_from(&m, &[1]), "toward the one with room");
    assert!(m.sim().towers[1].crew > 0, "the next one takes them in");
    assert_eq!(sheltered_in(&m, 1).len() as u32, m.sim().towers[1].crew);
    assert_eq!(m.phase(), Phase::Running);
}

#[test]
fn civilians_inside_are_never_bitten_until_the_building_is_overrun() {
    let mut m = sheltering(1, true, 41);
    m.debug_sim_mut().towers[0].capacity = 6;
    let far = away(&m);
    one_frozen_zombie(&mut m, far);
    let mut ticks = 0;
    while m.sim().towers[0].crew < 6 {
        m.step();
        ticks += 1;
        assert!(ticks < 600, "civilians reach the safe house");
    }
    let inside = sheltered_in(&m, 0);
    let hp0 = m.sim().towers[0].hp;
    // A zombie right on top of them at the door: it can't bite them, and
    // breaks the doors of the building with people inside instead.
    let at = [m.sim().x[inside[0]], m.sim().y[inside[0]]];
    let breach = m.sim().grid.cell_of(at[0], at[1]);
    zombie_at(&mut m, at);
    for _ in 0..40 {
        m.step();
        assert!(inside.iter().all(|&i| m.sim().state[i] == SHELTERED), "never bitten inside");
    }
    assert!(m.sim().towers[0].hp < hp0, "zombies attack a safe house holding people");
    // Overrun: half run out away from the breach, half come out infected.
    m.debug_sim_mut().towers[0].hp = 0.01;
    m.step();
    let s = m.sim();
    assert_eq!((s.towers[0].hp, s.towers[0].crew), (0.0, 0));
    let g = &s.grid;
    let [bx, by] = g.cell_center(breach);
    let doors = &s.towers[0].doors;
    let civ: Vec<usize> = inside.iter().copied().filter(|&i| s.state[i] == sim_core::sim::CIVILIAN).collect();
    let inf: Vec<usize> = inside.iter().copied().filter(|&i| s.state[i] == INFECTED).collect();
    assert_eq!((civ.len(), inf.len()), (3, 3));
    for &i in &inside {
        let c = g.cell_of(s.x[i], s.y[i]);
        assert!(doors.contains(&(c as u32)) && g.kind[c] == WALK, "agent {i} out at a door");
    }
    for &i in &civ {
        assert!((s.x[i] - bx).powi(2) + (s.y[i] - by).powi(2) >= s.cfg.match_.overrun_breach_m.powi(2), "survivor {i} away from the breach");
    }
    assert_counts(&m);
    m.step();
    assert!(m.sim().shelter.is_empty(), "no longer a safe zone");
}

#[test]
fn an_empty_safe_house_draws_no_zombies() {
    let mut cfg = siege_cfg();
    cfg.wake_radius_m = 0.0;
    let mut m = match_with(cfg, vec!["safe_house".into(); 20], 31);
    let b = free_buildings(&m, 1)[0];
    m.apply(Action::PlayCard { hand_index: 0, target: Target::Buildings(vec![b]) }).unwrap();
    let door = m.sim().towers[0].doors.iter().map(|&c| c as usize).find(|&c| m.sim().grid.kind[c] == WALK).unwrap();
    let at = m.sim().grid.cell_center(door);
    one_frozen_zombie(&mut m, at);
    for _ in 0..20 {
        m.step();
    }
    assert_eq!((m.sim().towers[0].hp, m.sim().towers[0].crew), (10.0, 0));
}

#[test]
fn sheltered_civilians_are_saved_and_come_out_after_the_wave() {
    let mut m = sheltering(1, false, 42);
    let far = away(&m);
    one_frozen_zombie(&mut m, far);
    for _ in 0..300 {
        m.step();
    }
    let inside = sheltered_in(&m, 0);
    assert!(!inside.is_empty());
    clear_outbreak(&mut m);
    m.step();
    assert_eq!(m.phase(), Phase::WaveWon);
    assert_eq!(m.results().last().unwrap().end_civilians, m.sim().stats.civilians, "saved: alive at the end");
    assert_counts(&m);
    m.apply(Action::NextWave).unwrap();
    let s = m.sim();
    assert_eq!(s.towers[0].crew, 0);
    for &i in &inside {
        assert_eq!(s.state[i], sim_core::sim::CIVILIAN);
        let c = s.grid.cell_of(s.x[i], s.y[i]);
        assert!(s.towers[0].doors.contains(&(c as u32)) && s.grid.kind[c] == WALK, "out at a door");
    }
    assert_counts(&m);
    // Repaired in prep like a garrison, still empty.
    let id = m.structures()[0].id;
    m.debug_sim_mut().towers[0].hp = 1.0;
    m.apply(Action::Repair { fence_id: id }).unwrap();
    let t = &m.sim().towers[0];
    assert_eq!((t.hp, t.crew), (t.max_hp, 0));
    m.apply(Action::PullDown { placement_id: id }).unwrap();
    assert!(m.sim().towers.is_empty());
}

// ------------------------------------------------------- moving civilians

#[test]
fn corridor_broadcast_station_and_megaphone_move_civilians() {
    let db = CardDb::default_cards();
    for (id, rarity, kind, cost, effect, target) in [
        ("evacuation_corridor", Rarity::Common, CardKind::Fortification, 2, Effect::Corridor { length_m: 300.0 }, TargetKind::Polyline),
        ("broadcast_station", Rarity::Uncommon, CardKind::Fortification, 2, Effect::Broadcast { radius_m: 150.0 }, TargetKind::Buildings),
        ("megaphone", Rarity::Common, CardKind::Tactical, 1, Effect::Alert { radius_m: 60.0 }, TargetKind::Point),
    ] {
        let c = db.get(id).unwrap();
        assert_eq!((c.rarity, c.kind, c.cost), (rarity, kind, cost), "{id}");
        assert_eq!((&c.effect, c.effect.target_kind()), (&effect, target), "{id}");
    }
}

/// A safe zone for `capacity` civilians on building `b`, as its card puts
/// it (no card played: the deck holds the card under test). Its tower index.
fn add_safe_zone(m: &mut Match, b: u32, capacity: u32) -> usize {
    let sim = m.debug_sim_mut();
    let [x, y] = sim.grid.buildings[b as usize].centroid;
    let mut t = Tower::shelter(b, x, y, capacity);
    (t.hp, t.max_hp) = (1000.0, 1000.0);
    t.doors = sim.building_doors(b);
    sim.towers.push(t);
    sim.towers.len() - 1
}

/// A straight corridor line from a revealed open cell 40 to 80 m away over
/// open ground into building `b`, and the open cells under it.
fn corridor_into(m: &Match, b: u32) -> (Vec<[f32; 2]>, Vec<u32>) {
    let g = &m.sim().grid;
    let r = (80.0 / g.cell) as i64;
    for q in (0..g.kind.len()).filter(|&c| g.building[c] == b) {
        let (qx, qy) = ((q % g.w) as i64, (q / g.w) as i64);
        for dy in -r..=r {
            for dx in -r..=r {
                let (px, py) = (qx + dx, qy + dy);
                if px < 0 || py < 0 || px >= g.w as i64 || py >= g.h as i64 || dx * dx + dy * dy < (r / 2) * (r / 2) || dx * dx + dy * dy > r * r {
                    continue;
                }
                let (from, to) = (g.cell_center(py as usize * g.w + px as usize), g.cell_center(q));
                if !m.point_revealed(from[0], from[1]) || !m.point_revealed(to[0], to[1]) {
                    continue;
                }
                let line = g.rasterize_polyline(&[from, to]);
                let end = line.iter().position(|&c| g.building[c] == b).unwrap();
                if end > 0 && line[..end].iter().all(|&c| g.kind[c] == WALK) {
                    return (vec![from, to], line[..end].iter().map(|&c| c as u32).collect());
                }
            }
        }
    }
    panic!("no corridor into building {b}");
}

/// Civilians dormant unless sent somewhere (no wake radius), zombies frozen.
fn calm_cfg() -> Config {
    let mut cfg = frozen_cfg();
    cfg.wake_radius_m = 0.0;
    cfg
}

#[test]
fn a_corridor_runs_on_open_ground_to_a_safe_zone() {
    let mut m = match_with(calm_cfg(), vec!["evacuation_corridor".into(); 20], 50);
    m.debug_edit_cards(DebugCardEdit::Supply(100));
    let [b, other] = free_buildings(&m, 2)[..] else { panic!() };
    let (line, cells) = corridor_into(&m, b);
    let play = |m: &mut Match, pts: Vec<[f32; 2]>| m.apply(Action::PlayCard { hand_index: 0, target: Target::Polyline(pts) });
    let placement = |r| matches!(r, Err(ActionError::Placement { .. }));
    assert!(placement(play(&mut m, line.clone())), "no safe zone there yet");
    add_safe_zone(&mut m, other, 10);
    assert!(placement(play(&mut m, line.clone())), "the safe zone is on another building");
    let t = add_safe_zone(&mut m, b, 10);
    assert!(placement(play(&mut m, vec![line[0], line[0]])), "it ends off the safe zone");
    play(&mut m, line.clone()).unwrap();
    let st = m.structures().last().unwrap();
    let StructureKind::Corridor { cells: placed, length_m } = &st.kind else { panic!("{:?}", st.kind) };
    assert_eq!(placed, &cells);
    assert!(m.sim().towers[t].doors.contains(placed.last().unwrap()), "it ends at the safe zone's door");
    assert!(*length_m > 0.0 && *length_m < 80.0, "{length_m}");
    assert_eq!(m.sim().corridors, vec![cells.clone()]);
    assert_eq!(m.structure_at_cell(cells[0]).map(|s| s.id), Some(st.id));
    // Pulled down: gone from the sim too.
    let id = st.id;
    m.apply(Action::PullDown { placement_id: id }).unwrap();
    assert!(m.sim().corridors.is_empty());
}

#[test]
fn civilians_on_a_corridor_are_faster_untired_and_reach_its_safe_zone() {
    let mut cfg = calm_cfg();
    cfg.match_.fatigue_curve = vec![[0.0, 0.5], [1.0, 0.5]];
    let mut m = match_with(cfg.clone(), vec!["evacuation_corridor".into(); 20], 51);
    let b = free_buildings(&m, 1)[0];
    let t = add_safe_zone(&mut m, b, 10_000);
    let (line, cells) = corridor_into(&m, b);
    m.apply(Action::PlayCard { hand_index: 0, target: Target::Polyline(line) }).unwrap();
    let far = away(&m);
    one_frozen_zombie(&mut m, far);
    // A civilian at the start of the corridor.
    let i = (0..m.sim().n).find(|&i| m.sim().state[i] == sim_core::sim::CIVILIAN).unwrap();
    let start = m.sim().grid.cell_center(cells[0] as usize);
    (m.debug_sim_mut().x[i], m.debug_sim_mut().y[i]) = (start[0], start[1]);
    let (flee, fast) = (cfg.civilian_flee_speed, cfg.civilian_flee_speed * cfg.corridor_speed_factor);
    let mut top = 0.0f32;
    for tick in 0.. {
        m.step();
        let s = m.sim();
        assert_eq!(s.fatigue, 0.5, "tired everywhere else");
        if s.state[i] == SHELTERED {
            assert_eq!(s.timer[i] as usize, t, "in its safe zone");
            break;
        }
        assert!(s.corridor[s.grid.cell_of(s.x[i], s.y[i])] < sim_core::field::INF, "still on the corridor");
        top = top.max((s.vx[i] * s.vx[i] + s.vy[i] * s.vy[i]).sqrt());
        assert!(tick < 600, "reaches the end");
    }
    assert!(top > flee * 1.2 && top <= fast + 1e-3, "×1.5 untired: {top} vs flee {flee}");
}

#[test]
fn a_corridor_to_a_full_safe_zone_is_not_followed() {
    let mut m = match_with(calm_cfg(), vec!["evacuation_corridor".into(); 20], 52);
    let b = free_buildings(&m, 1)[0];
    let t = add_safe_zone(&mut m, b, 10);
    let (line, _) = corridor_into(&m, b);
    m.apply(Action::PlayCard { hand_index: 0, target: Target::Polyline(line) }).unwrap();
    let far = away(&m);
    one_frozen_zombie(&mut m, far);
    m.step();
    assert!(!m.sim().corridor.is_empty());
    m.debug_sim_mut().towers[t].crew = 10;
    m.step();
    assert!(m.sim().corridor.is_empty(), "no room at its end");
}

#[test]
fn a_broadcast_station_sends_civilians_within_its_radius_to_a_safe_zone() {
    let mut m = match_with(calm_cfg(), vec!["broadcast_station".into(); 20], 53);
    let mc = m.config().match_.clone();
    let free = free_buildings(&m, 10_000);
    // A large building: its band scales the radius.
    let b = *free.iter().find(|&&b| band_scale(&m, b) > 1.0).expect("a large building");
    let home = *free.iter().find(|&&h| h != b).unwrap();
    let t = add_safe_zone(&mut m, home, 10_000);
    m.apply(Action::PlayCard { hand_index: 0, target: Target::Buildings(vec![b]) }).unwrap();
    assert!(matches!(m.structure_of_building(b).unwrap().kind, StructureKind::Broadcast { building } if building == b));
    let band = m.building_band(b).unwrap();
    let st = m.sim().towers.last().unwrap().clone();
    let r = 150.0 * mc.building_band_scale[band];
    assert_eq!((st.radius_m, st.hp, st.crew), (r, mc.building_hp[band], mc.garrison_crew), "its reach and HP scale, manned");
    assert_eq!(st.reach, m.sim().grid.reach(b, r), "its reach from the walls, at the scaled radius");
    let far = away(&m);
    one_frozen_zombie(&mut m, far);
    // Within the radius of the building's walls (the mask at its cell).
    let near = |s: &Sim, i: usize| {
        let c = s.grid.cell_of(s.x[i], s.y[i]);
        st.reach.at(c % s.grid.w, c / s.grid.w).is_some_and(|d| d <= r)
    };
    let by_centroid = |s: &Sim, i: usize| (s.x[i] - st.x).powi(2) + (s.y[i] - st.y).powi(2) <= r * r;
    let civ = |s: &Sim| (0..s.n).filter(|&i| s.state[i] == sim_core::sim::CIVILIAN).collect::<Vec<_>>();
    let inside: Vec<usize> = civ(m.sim()).into_iter().filter(|&i| near(m.sim(), i)).collect();
    assert!(inside.iter().any(|&i| !by_centroid(m.sim(), i)), "some civilian is past the old centroid circle, within the walls' radius");
    assert!(civ(m.sim()).iter().any(|&i| !near(m.sim(), i)), "some civilian is beyond it");
    m.step();
    let s = m.sim();
    for i in civ(s) {
        assert_eq!(s.alerted[i], near(s, i), "civilian {i}");
    }
    // Awake only when sent, though no zombie is near.
    let sent = civ(s).iter().filter(|&&i| s.alerted[i]).count() as u32;
    assert_eq!(s.stats.dormant, civ(s).len() as u32 - sent);
    for _ in 0..600 {
        m.step();
    }
    assert!(m.sim().towers[t].crew > 0, "they reach the safe zone");
    // Overrun: it no longer sends anyone.
    m.debug_sim_mut().alerted.fill(false);
    let k = m.sim().towers.len() - 1;
    m.debug_sim_mut().towers[k].hp = 0.0;
    m.step();
    assert!(!m.sim().alerted.contains(&true), "a fallen station is silent");
}

#[test]
fn a_broadcast_station_reaches_from_its_walls() {
    // A 30 m station on the 80 × 40 m building: 20 m past the east wall is
    // 60 m from the centroid, past a 30 m circle around it, but within 30 m
    // of the walls; 35 m past it is beyond.
    let (mut sim, [cx, cy]) = walled_building();
    let mut t = Tower::broadcast(0, cx, cy, 30.0);
    t.hp = 100.0;
    t.reach = sim.grid.reach(0, 30.0);
    sim.towers.push(t);
    let civ: Vec<usize> = (0..sim.n).filter(|&i| sim.state[i] == sim_core::sim::CIVILIAN).take(2).collect();
    let [within, beyond] = civ[..] else { panic!("two civilians") };
    (sim.x[within], sim.y[within]) = (cx + 60.0, cy);
    (sim.x[beyond], sim.y[beyond]) = (cx + 75.0, cy);
    sim.start_without_outbreak();
    sim.step();
    assert!(sim.alerted[within], "20 m past the wall wakes");
    assert!(!sim.alerted[beyond], "35 m past it does not");
}

#[test]
fn the_megaphone_sends_civilians_nearby_to_a_safe_zone_at_once() {
    let mut m = match_with(calm_cfg(), vec!["megaphone".into(); 20], 54);
    let home = free_buildings(&m, 1)[0];
    add_safe_zone(&mut m, home, 10_000);
    let p = m.sim().grid.buildings[home as usize].centroid;
    let wrong = m.apply(Action::PlayCard { hand_index: 0, target: Target::Point(p) });
    assert!(matches!(wrong, Err(ActionError::CardWrongPhase { .. })), "{wrong:?}");
    let far = away(&m);
    one_frozen_zombie(&mut m, far);
    m.step();
    let s = m.sim();
    let near = |s: &Sim, i: usize| (s.x[i] - p[0]).powi(2) + (s.y[i] - p[1]).powi(2) <= 60.0 * 60.0;
    let sent: Vec<usize> = (0..s.n).filter(|&i| s.state[i] == sim_core::sim::CIVILIAN && near(s, i)).collect();
    assert!(!sent.is_empty() && !s.alerted.contains(&true));
    m.apply(Action::PlayCard { hand_index: 0, target: Target::Point(p) }).unwrap();
    let s = m.sim();
    for i in 0..s.n {
        assert_eq!(s.alerted[i], sent.contains(&i), "agent {i}");
    }
    let dormant = m.sim().stats.dormant;
    m.step();
    assert_eq!(m.sim().stats.dormant, dormant - sent.len() as u32, "on their way now");
    // Only for this wave.
    clear_outbreak(&mut m);
    m.step();
    m.apply(Action::NextWave).unwrap();
    assert!(!m.sim().alerted.contains(&true));
}

// ------------------------------------------- support cards (#41)

#[test]
fn engineer_depot_training_bus_and_river_patrol_in_cards_json() {
    use sim_core::cards::{Behaviour, WeaponDef};
    let db = CardDb::default_cards();
    let get = |id: &str| db.get(id).unwrap_or_else(|| panic!("missing {id}"));
    for (id, kind, rarity, cost, target) in [
        ("engineer_corps", CardKind::Buff, Rarity::Uncommon, 3, TargetKind::Buildings),
        ("looting_depot", CardKind::Buff, Rarity::Uncommon, 3, TargetKind::Buildings),
        ("training_center", CardKind::Buff, Rarity::Rare, 4, TargetKind::Buildings),
        ("evac_bus", CardKind::Troop, Rarity::Rare, 4, TargetKind::Point),
        ("river_patrol", CardKind::Troop, Rarity::Rare, 4, TargetKind::Point),
    ] {
        let c = get(id);
        assert_eq!((c.kind, c.rarity, c.cost, c.effect.target_kind()), (kind, rarity, cost, target), "{id}");
    }
    assert_eq!(get("engineer_corps").effect, Effect::Repair { radius_m: 80.0, hp_per_s: 5.0 });
    assert_eq!(get("looting_depot").effect, Effect::Income { supply: 2 });
    assert!(get("looting_depot").has(Keyword::Consumable));
    let shotgun = WeaponDef { range_m: 25.0, min_range_m: 0.0, damage: 34, fire_rate: 1.0, splash_m: 0.0, aim: Default::default() };
    assert_eq!(get("training_center").effect, Effect::Training { capacity: 10, interval_s: 10.0, speed_m_s: 4.0, weapon: shotgun });
    assert_eq!(get("evac_bus").effect, Effect::Bus { seats: 30, speed_m_s: 10.0, hp: 500.0, reach_m: 3.0 });
    let Effect::Troop { units: 1, behaviour: Behaviour::River, weapon, .. } = get("river_patrol").effect else { panic!("{:?}", get("river_patrol").effect) };
    assert_eq!((weapon.range_m, weapon.damage, weapon.fire_rate), (35.0, 25, 8.0));
}

#[test]
fn engineer_corps_repairs_fences_and_buildings_in_reach_during_the_wave() {
    let mut cfg = frozen_cfg();
    cfg.zombie_hp = 60_000; // nothing dies: the wave runs on
    let deck = ids(&[("rifles", 6), ("light_fence", 6), ("engineer_corps", 8)]);
    let mut m = (1..500)
        .map(|seed| match_with(cfg.clone(), deck.clone(), seed))
        .find(|m| ["rifles", "light_fence", "engineer_corps"].iter().all(|c| m.hand_ids().contains(c)))
        .expect("a seed deals all three");
    m.debug_edit_cards(DebugCardEdit::Supply(50));
    let g = &m.sim().grid;
    let free = free_buildings(&m, 10_000);
    let centroid = |b: u32| g.buildings[b as usize].centroid;
    let d = |p: [f32; 2], q: [f32; 2]| ((p[0] - q[0]).powi(2) + (p[1] - q[1]).powi(2)).sqrt();
    // The engineers' building `e` (80 m scaled by its band, from its walls),
    // a building `near` and a short fence within reach, a building `far` out
    // of it.
    let [cx, cy] = m.center();
    let e = *free.iter().min_by(|&&a, &&b| d(centroid(a), [cx, cy]).total_cmp(&d(centroid(b), [cx, cy]))).unwrap();
    let r = 80.0 * band_scale(&m, e);
    let walls = |b: u32| level::dist2_between_polygons(&g.buildings[b as usize].polygon, &g.buildings[e as usize].polygon).sqrt();
    let near = *free.iter().find(|&&b| b != e && d(centroid(b), centroid(e)) < r - 5.0).unwrap();
    let far = *free.iter().find(|&&b| walls(b) > r + 5.0).unwrap();
    let c = (0..g.kind.len())
        .find(|&c| c % g.w + 4 < g.w && (c..=c + 4).all(|k| g.kind[k] == WALK) && d(g.cell_center(c), centroid(e)) < r / 2.0)
        .expect("open ground near the engineers");
    let line = vec![g.cell_center(c), g.cell_center(c + 4)];
    m.apply(Action::PlayCard { hand_index: hand_index_of(&m, "engineer_corps"), target: Target::Buildings(vec![e]) }).unwrap();
    m.apply(Action::PlayCard { hand_index: hand_index_of(&m, "rifles"), target: Target::Buildings(vec![near, far]) }).unwrap();
    m.apply(Action::PlayCard { hand_index: hand_index_of(&m, "light_fence"), target: Target::Polyline(line) }).unwrap();
    assert!(matches!(m.structure_of_building(e).unwrap().kind, StructureKind::Buff { building } if building == e));
    let fence: Vec<usize> = m.structures().iter().find_map(|s| match &s.kind {
        StructureKind::Fence { cells, .. } => Some(cells.iter().map(|&c| c as usize).collect()),
        _ => None,
    }).unwrap();
    assert!(!fence.is_empty());
    let tower = |m: &Match, b: u32| m.sim().towers.iter().position(|t| t.building == b).unwrap();
    let (tn, tf) = (tower(&m, near), tower(&m, far));
    let max = m.sim().towers[tn].max_hp;
    let damage = |m: &mut Match| {
        let s = m.debug_sim_mut();
        for &c in &fence {
            s.grid.fence_hp[c] = 100.0;
        }
        s.towers[tn].hp = max - 100.0;
        s.towers[tf].hp = s.towers[tf].max_hp - 100.0;
    };
    // Not in prep.
    damage(&mut m);
    for _ in 0..20 {
        m.step();
    }
    assert!(fence.iter().all(|&c| m.sim().grid.fence_hp[c] == 100.0));
    assert_eq!(m.sim().towers[tn].hp, max - 100.0);
    // During the wave: 5 HP/s to the fence and the building in reach.
    let far_point = away(&m);
    one_frozen_zombie(&mut m, far_point);
    damage(&mut m);
    for _ in 0..20 {
        m.step();
    }
    assert_eq!(m.phase(), Phase::Running);
    let s = m.sim();
    for &c in &fence {
        assert!((s.grid.fence_hp[c] - 105.0).abs() < 1e-3, "fence cell {c}: {}", s.grid.fence_hp[c]);
    }
    assert!((s.towers[tn].hp - (max - 95.0)).abs() < 1e-3, "{}", s.towers[tn].hp);
    assert_eq!(s.towers[tf].hp, s.towers[tf].max_hp - 100.0, "out of reach");
    // Up to full HP, never past it; a broken cell and an overrun building stay so.
    {
        let s = m.debug_sim_mut();
        s.grid.fence_hp[fence[0]] = 299.9;
        s.towers[tn].hp = max - 0.1;
        s.debug_break_fence_cell(fence[1]);
    }
    m.step();
    assert_eq!((m.sim().grid.fence_hp[fence[0]], m.sim().towers[tn].hp), (300.0, max));
    assert_eq!((m.sim().grid.kind[fence[1]], m.sim().grid.fence_hp[fence[1]]), (WALK, 0.0));
    m.debug_sim_mut().towers[tn].hp = 0.0;
    m.step();
    assert_eq!(m.sim().towers[tn].hp, 0.0);
}

#[test]
fn a_looting_depot_pays_every_later_wave_while_it_stands_and_is_exiled() {
    let mut m = mono("looting_depot", 50);
    m.debug_edit_cards(DebugCardEdit::Supply(50));
    let mc = m.config().match_.clone();
    let free = free_buildings(&m, 10_000);
    // A small building (x0.75: 1 supply) and a large one (x1.25: 2).
    let small = *free.iter().find(|&&b| m.building_band(b) == Some(0)).unwrap();
    let large = *free.iter().find(|&&b| m.building_band(b) == Some(2)).unwrap();
    for b in [small, large] {
        m.apply(Action::PlayCard { hand_index: 0, target: Target::Buildings(vec![b]) }).unwrap();
    }
    assert_eq!(m.supply(), 50 - 6, "nothing this wave");
    assert_eq!(m.exile_ids(), vec!["looting_depot"; 2], "consumable");
    assert!(!m.discard_ids().contains(&"looting_depot"));
    let depots = (2.0 * 0.75f32).floor() as u32 + (2.0 * 1.25f32).floor() as u32;
    assert_eq!(depots, 3);
    let next = |m: &mut Match| {
        fast_win(m, 5);
        let left = m.supply();
        m.apply(Action::NextWave).unwrap();
        m.supply() - left - m.supply_income().base - m.supply_income().civilians
    };
    assert_eq!(next(&mut m), depots, "wave 2");
    assert_eq!(next(&mut m), depots, "and every later wave");
    // Pulled down: it no longer pays (and stays exiled).
    let id = m.structure_of_building(large).unwrap().id;
    m.apply(Action::PullDown { placement_id: id }).unwrap();
    assert_eq!(next(&mut m), (2.0 * 0.75f32).floor() as u32);
    assert_eq!(m.exile_ids(), vec!["looting_depot"; 2]);
    assert_eq!(mc.building_band_scale, vec![0.75, 1.0, 1.25, 1.5]);
}

#[test]
fn a_training_center_shelters_civilians_and_releases_militia_that_hunt_zombies() {
    let mut cfg = frozen_cfg();
    cfg.wake_radius_m = 10_000.0;
    let mut m = match_with(cfg.clone(), ids(&[("training_center", 20)]), 43);
    let b = free_buildings(&m, 1)[0];
    m.apply(Action::PlayCard { hand_index: 0, target: Target::Buildings(vec![b]) }).unwrap();
    assert!(matches!(m.structure_of_building(b).unwrap().kind, StructureKind::Shelter { building } if building == b));
    let t = m.sim().towers[0].clone();
    let band = m.building_band(b).unwrap();
    assert_eq!((t.capacity, t.hp, t.train_ticks), ((10.0 * band_scale(&m, b)).round() as u32, m.config().match_.building_hp[band], 200));
    let far = away(&m);
    one_frozen_zombie(&mut m, far);
    // Fleeing civilians take refuge inside, as in a safe house.
    for _ in 0..200 {
        m.step();
    }
    let inside = sheltered_in(&m, 0);
    assert!(!inside.is_empty(), "civilians inside within 10 s");
    assert_eq!(m.sim().towers.len(), 1, "no militia before 10 s");
    let civilians = m.sim().stats.civilians;
    m.step();
    // At 10 s the first one inside comes out at a door as militia.
    let s = m.sim();
    assert_eq!(s.towers.len(), 2);
    let militia = s.towers[1].clone();
    let a = militia.agent as usize;
    assert_eq!(a, inside[0]);
    assert_eq!(s.state[a], SOLDIER);
    assert_eq!(s.stats.civilians, civilians - 1, "militia are not civilians");
    let c = s.grid.cell_of(s.x[a], s.y[a]);
    assert!(s.towers[0].doors.contains(&(c as u32)) && s.grid.kind[c] == WALK, "out at a door");
    assert_eq!((militia.weapon.range_m, militia.weapon.damage, militia.behaviour), (25.0, 34, sim_core::cards::Behaviour::Hunt));
    assert_eq!(s.towers[0].crew as usize, sheltered_in(&m, 0).len());
    // It hunts: a zombie 40 m off is walked up to and shot.
    let z = {
        let p = open_between(&m, [s.x[a], s.y[a]], 35.0, 40.0);
        zombie_at(&mut m, p)
    };
    let other = z_far(&m, z);
    m.debug_sim_mut().force_kill(other);
    for _ in 0..20 * 30 {
        m.step();
        if m.sim().state[z] != ZOMBIE {
            break;
        }
    }
    assert_ne!(m.sim().state[z], ZOMBIE, "the militia shot the zombie");
    assert!(m.sim().towers[1].kills >= 1);
}

/// The zombie other than `z` (the frozen one keeping the wave running).
fn z_far(m: &Match, z: usize) -> usize {
    (0..m.sim().n).find(|&i| i != z && m.sim().state[i] == ZOMBIE).unwrap()
}

/// Passengers of bus tower `t`.
fn on_board(m: &Match, t: usize) -> usize {
    sheltered_in(m, t).len()
}

#[test]
fn an_evac_bus_fills_up_unloads_at_a_safe_zone_and_repeats() {
    let mut cfg = frozen_cfg();
    cfg.zombie_hp = 60_000;
    let deck = ids(&[("evac_bus", 10), ("safe_house", 10)]);
    let mut m = (1..500)
        .map(|seed| match_with(cfg.clone(), deck.clone(), seed))
        .find(|m| ["evac_bus", "safe_house"].iter().all(|c| m.hand_ids().contains(c)))
        .expect("a seed deals both");
    let b = free_buildings(&m, 1)[0];
    m.apply(Action::PlayCard { hand_index: hand_index_of(&m, "safe_house"), target: Target::Buildings(vec![b]) }).unwrap();
    let p = open_near_centre(&m);
    m.apply(Action::PlayCard { hand_index: hand_index_of(&m, "evac_bus"), target: Target::Point(p) }).unwrap();
    let k = m.sim().towers.len() - 1;
    let bus = m.sim().towers[k].clone();
    assert!(bus.is_bus() && bus.is_unit());
    assert_eq!((bus.capacity, bus.hp, bus.max_hp, bus.radius_m, bus.agent), (30, 500.0, 500.0, 3.0, sim_core::sim::NONE));
    assert_eq!((bus.x, bus.y), (p[0], p[1]));
    for _ in 0..20 {
        m.step();
    }
    assert_eq!((m.sim().towers[k].x, m.sim().towers[k].y), (p[0], p[1]), "waits for the wave");
    // A small bus (3 seats) and room for everyone in the safe house.
    m.debug_sim_mut().towers[k].capacity = 3;
    m.debug_sim_mut().towers[0].capacity = 10_000;
    let far = away(&m);
    one_frozen_zombie(&mut m, far);
    for round in 0..3 {
        let mut ticks = 0;
        while on_board(&m, k) < 3 {
            m.step();
            ticks += 1;
            assert!(ticks < 20 * 60, "round {round}: fills up");
            assert_counts(&m);
        }
        let s = m.sim();
        assert_eq!(s.towers[k].crew, 3);
        let inside = s.towers[0].crew;
        let mut ticks = 0;
        while m.sim().towers[k].crew > 0 {
            m.step();
            ticks += 1;
            assert!(ticks < 20 * 120, "round {round}: unloads");
            assert_counts(&m);
        }
        assert_eq!(m.sim().towers[0].crew, inside + 3, "round {round}: all three into the safe house");
        assert_eq!(sheltered_in(&m, 0).len() as u32, m.sim().towers[0].crew);
        let c = m.sim().grid.cell_of(m.sim().towers[k].x, m.sim().towers[k].y);
        assert!(m.sim().towers[0].doors.contains(&(c as u32)), "at its door");
    }
    assert_eq!(m.phase(), Phase::Running);
}

#[test]
fn a_wrecked_evac_bus_lets_its_passengers_out_and_stops() {
    let mut cfg = frozen_cfg();
    cfg.zombie_hp = 60_000;
    let mut m = match_with(cfg, ids(&[("evac_bus", 20)]), 44);
    let p = open_near_centre(&m);
    m.apply(Action::PlayCard { hand_index: 0, target: Target::Point(p) }).unwrap();
    let k = m.sim().towers.len() - 1;
    let far = away(&m);
    one_frozen_zombie(&mut m, far);
    // No safe zone: it fills up and waits, full.
    let mut ticks = 0;
    while m.sim().towers[k].crew < 30 {
        m.step();
        ticks += 1;
        assert!(ticks < 20 * 120, "fills up");
    }
    let riders = sheltered_in(&m, k);
    assert_eq!(riders.len(), 30);
    // Zombies claw at it like the armored car (here: one at its side).
    let at = [m.sim().towers[k].x, m.sim().towers[k].y];
    m.debug_sim_mut().towers[k].hp = 0.2;
    let z = zombie_at(&mut m, at);
    m.debug_sim_mut().zombie_type[z] = HEAVY;
    m.step();
    m.step();
    let s = m.sim();
    assert!(s.towers[k].overrun(), "wrecked");
    assert_eq!(s.towers[k].crew, 0);
    for &i in &riders {
        assert_eq!(s.state[i], sim_core::sim::CIVILIAN, "out of the wreck");
        assert!(((s.x[i] - at[0]).powi(2) + (s.y[i] - at[1]).powi(2)).sqrt() < 1.0, "where it stopped");
    }
    assert_counts(&m);
    for _ in 0..100 {
        m.step();
    }
    assert_eq!([m.sim().towers[k].x, m.sim().towers[k].y], at, "a wreck stays put");
    assert_eq!(m.sim().towers[k].crew, 0, "and takes no one");
}

#[test]
fn people_on_an_evac_bus_get_off_when_the_wave_ends() {
    let mut cfg = frozen_cfg();
    cfg.zombie_hp = 60_000;
    let mut m = match_with(cfg, ids(&[("evac_bus", 20)]), 44);
    let p = open_near_centre(&m);
    m.apply(Action::PlayCard { hand_index: 0, target: Target::Point(p) }).unwrap();
    let k = m.sim().towers.len() - 1;
    let far = away(&m);
    one_frozen_zombie(&mut m, far);
    while m.sim().towers[k].crew == 0 {
        m.step();
    }
    let riders = sheltered_in(&m, k);
    clear_outbreak(&mut m);
    m.step();
    assert_eq!(m.phase(), Phase::WaveWon);
    assert_eq!(m.results().last().unwrap().end_civilians, m.sim().stats.civilians, "riders are saved");
    m.apply(Action::NextWave).unwrap();
    assert!(m.sim().towers.iter().all(|t| !t.is_unit()), "the bus is gone");
    assert!(riders.iter().all(|&i| m.sim().state[i] == sim_core::sim::CIVILIAN));
    assert_counts(&m);
}

#[test]
fn a_river_patrol_is_played_on_water_and_guards_it() {
    use sim_core::grid::WATER;
    let mut m = match_with(frozen_cfg(), ids(&[("river_patrol", 20)]), 45);
    // A canal: one row of 26 cells (52 m) of water.
    let (a, b) = open_run(&m, 25);
    let row: Vec<usize> = {
        let g = &m.sim().grid;
        (g.cell_of(a[0], a[1])..=g.cell_of(b[0], b[1])).collect()
    };
    for &c in &row {
        m.debug_sim_mut().grid.set_kind(c, WATER);
    }
    let land = open_near_centre(&m);
    let e = m.apply(Action::PlayCard { hand_index: 0, target: Target::Point(land) }).unwrap_err();
    assert!(matches!(&e, ActionError::Placement { reason } if reason.contains("water")), "{e}");
    m.apply(Action::PlayCard { hand_index: 0, target: Target::Point(a) }).unwrap();
    let k = m.sim().towers.len() - 1;
    let boat = m.sim().towers[k].clone();
    assert_eq!((boat.agent, boat.behaviour, boat.home, boat.radius_m, boat.max_hp), (sim_core::sim::NONE, sim_core::cards::Behaviour::River, a, 60.0, 0.0));
    assert_eq!((boat.weapon.range_m, boat.weapon.damage), (35.0, 25));
    // A zombie on the bank by the far end, 50 m away: out of range, within
    // the 60 m the boat guards.
    let z = one_frozen_zombie(&mut m, [b[0], b[1] + 2.0]);
    let mut shot = false;
    for _ in 0..20 * 20 {
        m.step();
        let t = &m.sim().towers[k];
        let g = &m.sim().grid;
        assert_eq!(g.kind[g.cell_of(t.x, t.y)], WATER, "stays on the water");
        assert!(((t.x - a[0]).powi(2) + (t.y - a[1]).powi(2)).sqrt() <= 60.0 + 1e-3);
        if m.sim().state[z] != ZOMBIE {
            shot = true;
            break;
        }
    }
    assert!(shot, "sailed up and shot it");
    assert!(m.sim().towers[k].x > a[0] + 10.0, "it moved along the canal");
    assert_eq!(m.sim().towers[k].kills, 1);
}

// ------------------------------------------------------- fenced safe zones

/// A match in wave 1's prep with a light fence and a checkpoint in hand,
/// on the Marais without its walls.
fn fence_and_gate_hand(cfg: Config, seed: u64) -> Match {
    let mut m = match_on(&marais_without_walls(), cfg, ids(&[("light_fence", 10), ("checkpoint", 10)]), seed);
    m.debug_edit_cards(DebugCardEdit::Supply(100));
    while !(m.hand_ids().contains(&"light_fence") && m.hand_ids().contains(&"checkpoint")) {
        m.apply(Action::Mulligan).unwrap();
    }
    m
}

/// Play a light fence as a closed square of side `2 × half` m around `p`;
/// returns its cells.
fn fence_square(m: &mut Match, p: [f32; 2], half: f32) -> Vec<u32> {
    let [x, y] = p;
    let square = vec![[x - half, y - half], [x + half, y - half], [x + half, y + half], [x - half, y + half], [x - half, y - half]];
    m.apply(Action::PlayCard { hand_index: hand_index_of(m, "light_fence"), target: Target::Polyline(square) }).unwrap();
    let StructureKind::Fence { cells, .. } = m.structures().last().unwrap().kind.clone() else { panic!() };
    cells
}

/// Put a checkpoint gate on a fence cell with open ground north and south
/// of it (a way through the square); returns that cell.
fn gate_in(m: &mut Match, cells: &[u32]) -> usize {
    let g = &m.sim().grid;
    let c = cells.iter().map(|&c| c as usize).find(|&c| g.kind[c - g.w] == WALK && g.kind[c + g.w] == WALK).expect("a fence cell between open cells");
    let at = g.cell_center(c);
    m.apply(Action::PlayCard { hand_index: hand_index_of(m, "checkpoint"), target: Target::Points(vec![at]) }).unwrap();
    assert_eq!(m.sim().grid.kind[c], GATE);
    c
}

fn safe_at(m: &Match, p: [f32; 2]) -> bool {
    m.sim().in_safe_area(m.sim().grid.cell_of(p[0], p[1]))
}

#[test]
fn a_closed_fence_loop_with_or_without_gates_is_a_safe_zone() {
    let mut m = fence_and_gate_hand(common::cfg(), 50);
    let p = open_near_centre(&m);
    let out = [p[0] + 30.0, p[1]];
    m.step();
    assert!(m.sim().safe_area.iter().all(|&a| a == sim_core::sim::NONE), "no fence loop, no safe zone");
    let cells = fence_square(&mut m, p, 10.0);
    assert!(safe_at(&m, p), "enclosed by the fence, as soon as it is played");
    assert!(!safe_at(&m, out), "the town outside is not");
    let s = m.sim();
    assert!(cells.iter().all(|&c| !s.in_safe_area(c as usize)), "the fence itself is not");
    assert!((0..s.grid.kind.len()).all(|c| !s.in_safe_area(c) || s.grid.kind[c] == WALK), "open ground only");
    // Pulled down: checked again when fences change.
    m.apply(Action::PullDown { placement_id: m.structures()[0].id }).unwrap();
    assert!(!safe_at(&m, p), "no longer enclosed");
    // Rebuilt with a gate in it: still a safe zone.
    let cells = fence_square(&mut m, p, 10.0);
    let gate = gate_in(&mut m, &cells);
    assert!(safe_at(&m, p), "gates close the loop too");
    assert!(!m.sim().in_safe_area(gate));
}

#[test]
fn fleeing_civilians_head_into_a_fenced_safe_zone_through_its_gate() {
    let mut cfg = frozen_cfg();
    cfg.wake_radius_m = 10_000.0;
    let mut m = fence_and_gate_hand(cfg, 51);
    let p = open_near_centre(&m);
    let cells = fence_square(&mut m, p, 10.0);
    gate_in(&mut m, &cells);
    let far = away(&m);
    one_frozen_zombie(&mut m, far);
    let inside = |m: &Match| {
        let s = m.sim();
        (0..s.n).filter(|&i| s.state[i] == sim_core::sim::CIVILIAN && s.in_safe_area(s.grid.cell_of(s.x[i], s.y[i]))).count()
    };
    let before = inside(&m);
    m.step();
    let g = &m.sim().grid;
    let seeds: Vec<(u32, i32)> = (0..g.kind.len()).filter(|&c| m.sim().in_safe_area(c)).map(|c| (c as u32, 0)).collect();
    assert!(!seeds.is_empty());
    assert_eq!(m.sim().shelter, sim_core::field::brute_force(g, sim_core::field::Mode::Flee, 0, &seeds), "toward the nearest safe cell");
    for _ in 0..300 {
        m.step();
    }
    assert!(inside(&m) > before, "civilians walked in ({before} -> {})", inside(&m));
    assert_eq!(m.phase(), Phase::Running);
}

#[test]
fn a_breach_ends_a_fenced_safe_zone_during_the_wave() {
    let mut m = fence_and_gate_hand(frozen_cfg(), 52);
    let p = open_near_centre(&m);
    let cells = fence_square(&mut m, p, 10.0);
    let far = away(&m);
    one_frozen_zombie(&mut m, far);
    m.step();
    assert!(safe_at(&m, p));
    assert!(!m.sim().shelter.is_empty());
    // A fence cell with the safe zone's open ground right behind it.
    let s = m.sim();
    let w = s.grid.w;
    let c = cells.iter().map(|&c| c as usize).find(|&c| [c - 1, c + 1, c - w, c + w].iter().any(|&nb| s.in_safe_area(nb))).unwrap();
    m.debug_sim_mut().debug_break_fence_cell(c);
    m.step();
    assert!(!safe_at(&m, p), "breached: no longer safe");
    assert!(m.sim().shelter.is_empty(), "no safe zone left to head for");
}

#[test]
fn a_zombie_inside_ends_a_fenced_safe_zone_until_the_next_prep() {
    let mut m = fence_and_gate_hand(frozen_cfg(), 53);
    let p = open_near_centre(&m);
    fence_square(&mut m, p, 10.0);
    one_frozen_zombie(&mut m, p);
    m.step();
    assert!(!safe_at(&m, p), "a zombie inside: not safe");
    for _ in 0..5 {
        m.step();
        assert!(!safe_at(&m, p), "it stays ended");
    }
    clear_outbreak(&mut m);
    m.step();
    assert_eq!(m.phase(), Phase::WaveWon);
    m.apply(Action::NextWave).unwrap();
    m.step();
    assert!(safe_at(&m, p), "enclosed and empty again in the next prep");
}

#[test]
fn a_pocket_closed_by_the_levels_own_fences_is_a_safe_zone_from_the_first_prep() {
    let m = match_with(common::cfg(), ids(&[("light_fence", 20)]), 54);
    let p = open_near_centre(&m);
    let [ox, oy] = m.sim().grid.origin;
    let (x, y, h) = (p[0] + ox, p[1] + oy, 10.0);
    let mut level = marais();
    level.fences.push(vec![[x - h, y - h], [x + h, y - h], [x + h, y + h], [x - h, y + h], [x - h, y - h]]);
    let cfg = common::cfg();
    let setup = MatchSetup::new(54, &cfg).with_deck(ids(&[("light_fence", 20)]));
    let m = Match::new_with_cards(&level, cfg, relaxed(), setup).unwrap();
    assert_eq!(m.phase(), Phase::Prep);
    assert!(safe_at(&m, p), "enclosed by the level's fences, before any action or step");
}

#[test]
fn an_evac_bus_lets_its_passengers_out_in_a_fenced_safe_zone_and_leaves_them_there() {
    let mut cfg = frozen_cfg();
    cfg.zombie_hp = 60_000;
    let deck = ids(&[("evac_bus", 6), ("light_fence", 7), ("checkpoint", 7)]);
    let mut m = match_with(cfg, deck, 55);
    m.debug_edit_cards(DebugCardEdit::Supply(100));
    while !["evac_bus", "light_fence", "checkpoint"].iter().all(|c| m.hand_ids().contains(c)) {
        m.apply(Action::Mulligan).unwrap();
    }
    let p = open_near_centre(&m);
    let cells = fence_square(&mut m, p, 10.0);
    gate_in(&mut m, &cells);
    let start = open_between(&m, p, 25.0, 40.0);
    m.apply(Action::PlayCard { hand_index: hand_index_of(&m, "evac_bus"), target: Target::Point(start) }).unwrap();
    let k = m.sim().towers.len() - 1;
    m.debug_sim_mut().towers[k].capacity = 3;
    let far = away(&m);
    one_frozen_zombie(&mut m, far);
    let mut ticks = 0;
    while on_board(&m, k) < 3 {
        m.step();
        ticks += 1;
        assert!(ticks < 20 * 60, "fills up");
    }
    let riders = sheltered_in(&m, k);
    let mut ticks = 0;
    while m.sim().towers[k].crew > 0 {
        m.step();
        ticks += 1;
        assert!(ticks < 20 * 120, "lets them out in the safe zone");
        assert_counts(&m);
    }
    let s = m.sim();
    for &i in &riders {
        assert_eq!(s.state[i], sim_core::sim::CIVILIAN, "out of the bus");
        assert!(s.in_safe_area(s.grid.cell_of(s.x[i], s.y[i])), "inside the fence");
    }
    // It carries on, but never takes anyone standing in the safe zone.
    for _ in 0..20 * 30 {
        let s = m.sim();
        let safe: Vec<usize> = (0..s.n).filter(|&i| s.state[i] == sim_core::sim::CIVILIAN && s.in_safe_area(s.grid.cell_of(s.x[i], s.y[i]))).collect();
        m.step();
        assert!(safe.iter().all(|&i| !sheltered_in(&m, k).contains(&i)), "picked up someone already safe");
        assert_counts(&m);
    }
    assert_eq!(m.phase(), Phase::Running);
}
