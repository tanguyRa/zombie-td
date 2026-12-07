//! The scripted defence bot (`sim_core::bot`), the player `sim-headless
//! match` uses and golden-game runners share (DECISIONS.md, "Script for
//! `sim-headless match`").
mod common;

use sim_core::bot::DefenceBot;
use sim_core::match_::{Action, Match, MatchSetup, Phase};
use sim_core::{replay, CardDb, ExpectedRun, LevelPack, ReplayMap, RunRecord};

fn marais() -> LevelPack {
    common::level("paris-marais")
}

/// A bot match as `sim-headless match` plays it: prep, Start, tactical
/// plays before each step, then next wave or retry. Returns the match and
/// every action the bot applied.
fn bot_match(level: &LevelPack, seed: u64, retries: u32, max_wave_ticks: u32) -> (Match, Vec<Action>) {
    let cfg = common::cfg();
    let setup = MatchSetup::new(seed, &cfg).with_deck(CardDb::default_cards().starter_deck_ids());
    let mut m = Match::new_with_cards(level, cfg, CardDb::default_cards(), setup).unwrap();
    let mut bot = DefenceBot::new();
    let mut actions = Vec::new();
    loop {
        actions.extend(bot.play_prep(&mut m));
        m.apply(Action::StartWave).unwrap();
        actions.push(Action::StartWave);
        while m.phase() == Phase::Running && m.wave_tick() < max_wave_ticks {
            actions.extend(bot.play_running(&mut m));
            m.step();
        }
        match bot.after_wave(&mut m, retries) {
            Some(a) => actions.push(a),
            None => break,
        }
    }
    (m, actions)
}

/// Seed 17 on the Marais: the bot clears all 8 waves without a retry,
/// playing cards every wave (DECISIONS.md, "Cards (T3)", balance table;
/// seed 1 did until the Marais had OSM walls, #44).
#[test]
fn bot_clears_the_marais_on_seed_17() {
    let (m, actions) = bot_match(&marais(), 17, 3, 36_000);
    assert_eq!(m.phase(), Phase::MatchWon);
    assert!(m.results().iter().all(|r| r.won), "no retry needed");
    assert_eq!(m.results().len(), 8);
    let plays_per_wave = actions.split(|a| *a == Action::StartWave).take(8).map(|w| w.iter().filter(|a| matches!(a, Action::PlayCard { .. })).count());
    assert!(plays_per_wave.clone().all(|n| n >= 1), "{:?}", plays_per_wave.collect::<Vec<_>>());
    assert!(actions.iter().any(|a| matches!(a, Action::KeepCards { .. })));
}

/// The bot's actions are exactly the match's action log (it applies what
/// it returns, nothing else), the same match gives the same actions and
/// hashes, and the run record verifies against the issued setup.
#[test]
fn bot_is_deterministic_and_its_record_verifies() {
    let level = marais();
    // Seed 7 loses wave 1, so the bot retries (seed 8 did until buildings
    // had HP: its garrisons now draw the zombies in and it wins every wave).
    let (a, acts_a) = bot_match(&level, 7, 3, 12_000);
    let (b, acts_b) = bot_match(&level, 7, 3, 12_000);
    assert_eq!(acts_a, acts_b);
    assert_eq!(a.state_hash(), b.state_hash());
    assert!(acts_a.iter().filter(|x| **x == Action::RetryWave).count() >= 1, "seed 7 needs retries");
    let rec = RunRecord::from_match(&a);
    let logged: Vec<Action> = rec.actions.iter().map(|l| l.action.clone()).collect();
    assert_eq!(logged, acts_a);
    let issued = ExpectedRun { seed: Some(7), deck: Some(CardDb::default_cards().starter_deck_ids()), population_multiplier: Some(a.setup().population_multiplier) };
    let sum = sim_core::record::replay_with(&rec, ReplayMap::Level(&level), Some(&issued), common::cfg(), CardDb::default_cards(), &sim_core::record::ReplayLimits::for_config(&common::cfg()), &mut |_| true).unwrap();
    assert_eq!(sum.final_hash, a.state_hash());
    replay(&rec, ReplayMap::Level(&level)).unwrap();
}

/// Without tactical cards the bot never plays one mid-wave.
#[test]
fn bot_without_tactical_plays_nothing_while_running() {
    let cfg = common::cfg();
    let mut m = Match::new(&marais(), cfg.clone(), MatchSetup::new(1, &cfg)).unwrap();
    let mut bot = DefenceBot::new().without_tactical();
    bot.play_prep(&mut m);
    m.apply(Action::StartWave).unwrap();
    while m.phase() == Phase::Running {
        assert_eq!(bot.play_running(&mut m), None);
        m.step();
    }
}

/// After a loss the bot retries with the next attempt until `retries` are
/// spent; after a win it moves on and resets the attempt.
#[test]
fn bot_retries_then_stops() {
    let cfg = common::cfg();
    let mut m = Match::new(&marais(), cfg.clone(), MatchSetup::new(1, &cfg)).unwrap();
    let mut bot = DefenceBot::new();
    // No defence and no tactical play: wave 1 is lost.
    m.apply(Action::KeepCards { hand_indices: vec![] }).unwrap();
    m.apply(Action::StartWave).unwrap();
    while m.phase() == Phase::Running {
        m.step();
    }
    assert_eq!(m.phase(), Phase::WaveLost);
    assert_eq!(bot.after_wave(&mut m, 1), Some(Action::RetryWave));
    assert_eq!(bot.attempt(), 1);
    assert_eq!(m.phase(), Phase::Prep);
    m.apply(Action::StartWave).unwrap();
    while m.phase() == Phase::Running {
        m.step();
    }
    assert_eq!(m.phase(), Phase::WaveLost);
    assert_eq!(bot.after_wave(&mut m, 1), None, "retries spent");
}

/// The bot's prep (fence arcs use trig) for attempts 0 to 3 on seed 2026:
/// pinned so the WASM test can check WASM picks the same actions.
#[test]
fn bot_prep_fixture() {
    let path = format!("{}/tests/fixtures/bot_prep_hash.json", env!("CARGO_MANIFEST_DIR"));
    let got = sim_core::fixture::compute_bot_prep_fixture_hash(&marais());
    assert_eq!(got, sim_core::fixture::compute_bot_prep_fixture_hash(&marais()));
    if std::env::var("UPDATE_FIXTURES").is_ok() {
        std::fs::write(&path, format!("{{\"hash\": \"{got:016x}\"}}\n")).unwrap();
    }
    let s = std::fs::read_to_string(&path).expect("fixture missing: run with UPDATE_FIXTURES=1");
    assert!(s.contains(&format!("{got:016x}")), "native bot prep hash {got:016x} differs from fixture {s}");
}
