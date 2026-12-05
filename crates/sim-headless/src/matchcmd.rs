//! `sim-headless match`: play an 8-wave match with the starter deck and
//! the scripted defence bot (`sim_core::bot::DefenceBot`), and print one
//! row per wave.

use std::time::Instant;

use sim_core::bot::DefenceBot;
use sim_core::match_::{Action, Match, MatchSetup, Phase};
use sim_core::sim::{CIVILIAN, INFECTED, ZOMBIE};
use sim_core::LevelPack;

use crate::common::*;

pub struct MatchOpts {
    pub level: String,
    pub seed: u64,
    /// Retries per lost wave (each with a different tower choice).
    pub retries: u32,
    /// Safety cap on one wave's length (game seconds); the match has no timeout.
    pub max_wave_s: u32,
    /// Waves below this are won instantly (zombies removed right after the
    /// outbreak) to reach a late wave quickly. Benchmarks only.
    pub fast_forward_to: u8,
    pub multiplier: Option<f32>,
    /// Play no tactical card (to measure what they add).
    pub no_tactical: bool,
}

pub struct WaveRow {
    pub wave: u8,
    pub attempt: u32,
    pub radius_m: f32,
    pub newcomers: u32,
    pub start_civ: u32,
    pub end_civ: u32,
    pub saved: f32,
    pub killed: u32,
    pub bites: u32,
    pub towers: usize,
    /// Supply at Start (after the prep's plays) and cards played this wave.
    pub supply: u32,
    pub played: u32,
    pub ticks: u32,
    pub outcome: &'static str,
    pub p50_ms: f64,
    pub p95_ms: f64,
    pub max_ms: f64,
    pub hash: u64,
}

pub fn load_any_level(name: &str) -> LevelPack {
    match name.strip_prefix("marais-tiled:") {
        Some(r) => crate::scale::marais_tiled(r.parse().expect("marais-tiled:<radius m>")),
        None => load_level(name),
    }
}

pub fn run(o: &MatchOpts) -> (Match, Vec<WaveRow>) {
    let level = load_any_level(&o.level);
    let cfg = load_config();
    let cards = load_cards();
    let mut setup = MatchSetup::new(o.seed, &cfg).with_deck(cards.starter_deck_ids());
    if let Some(k) = o.multiplier {
        setup.population_multiplier = k;
    }
    let mut m = Match::new_with_cards(&level, cfg, cards, setup).expect("match");
    let max_ticks = o.max_wave_s * m.config().tick_hz;
    let mut rows = Vec::new();
    let mut bot = if o.no_tactical { DefenceBot::new().without_tactical() } else { DefenceBot::new() };
    let mut clock = WallClock::new();
    let plays = |actions: &[Action]| actions.iter().filter(|a| matches!(a, Action::PlayCard { .. })).count() as u32;
    loop {
        let wave = m.wave();
        let attempt = bot.attempt();
        let mut played = plays(&bot.play_prep(&mut m));
        let supply = m.supply();
        m.apply(Action::StartWave).unwrap();
        let mut times = Vec::new();
        if wave < o.fast_forward_to {
            let sim = m.debug_sim_mut();
            for i in 0..sim.n {
                if sim.state[i] == ZOMBIE || sim.state[i] == INFECTED {
                    sim.force_kill(i);
                }
            }
        }
        let mut stalled = false;
        while m.phase() == Phase::Running {
            played += plays(bot.play_running(&mut m).as_slice());
            let t = clock_ms(&mut clock);
            m.step_timed(&mut clock);
            times.push(clock_ms(&mut clock) - t);
            if m.wave_tick() >= max_ticks {
                stalled = true;
                break;
            }
        }
        times.sort_by(|a, b| a.partial_cmp(b).unwrap());
        let sim = m.sim();
        let (outcome, start_civ, end_civ, newcomers, killed, bites, ticks, hash) = match m.results().last().filter(|r| r.wave == wave && !stalled) {
            Some(r) => (if r.won { "won" } else { "lost" }, r.start_civilians, r.end_civilians, r.newcomers, r.zombies_killed, r.bites, r.ticks, r.end_hash),
            None => ("stalled", m.wave_start_civilians(), sim.stats.civilians, m.newcomers(), 0, 0, m.wave_tick(), m.state_hash()),
        };
        let outcome = if wave < o.fast_forward_to && outcome == "won" { "skipped" } else { outcome };
        rows.push(WaveRow {
            wave,
            attempt,
            radius_m: m.radius_m(),
            newcomers,
            start_civ,
            end_civ,
            saved: if start_civ > 0 { end_civ as f32 / start_civ as f32 } else { 0.0 },
            killed,
            bites,
            towers: sim.towers.iter().filter(|t| !t.is_unit()).count(),
            supply,
            played,
            ticks,
            outcome,
            p50_ms: percentile(&times, 50.0),
            p95_ms: percentile(&times, 95.0),
            max_ms: times.last().copied().unwrap_or(0.0),
            hash,
        });
        if bot.after_wave(&mut m, o.retries).is_none() {
            break;
        }
    }
    (m, rows)
}

fn clock_ms(c: &mut WallClock) -> f64 {
    use sim_core::sim::Clock;
    c.now_ms()
}

pub fn table(m: &Match, rows: &[WaveRow]) -> String {
    let mut s = String::from("| wave | try | radius m | newcomers | start civ | end civ | saved | killed | bites | towers | cards | supply left | game s | result | tick p50 ms | p95 ms | max ms | end hash |\n|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|\n");
    for r in rows {
        s += &format!(
            "| {} | {} | {:.0} | {} | {} | {} | {:.0}% | {} | {} | {} | {} | {} | {:.0} | {} | {:.2} | {:.2} | {:.2} | {:016x} |\n",
            r.wave,
            r.attempt + 1,
            r.radius_m,
            r.newcomers,
            r.start_civ,
            r.end_civ,
            100.0 * r.saved,
            r.killed,
            r.bites,
            r.towers,
            r.played,
            r.supply,
            r.ticks as f32 / 20.0,
            r.outcome,
            r.p50_ms,
            r.p95_ms,
            r.max_ms,
            r.hash
        );
    }
    let alive = (0..m.sim().n).filter(|&i| m.sim().state[i] == CIVILIAN).count();
    s += &format!(
        "\nphase {:?} at wave {}/{}, retries {}, civilians alive {}, agents in play {} of {}, memory ~{:.0} MB\n",
        m.phase(),
        m.wave(),
        m.waves(),
        m.retries(),
        alive,
        m.sim().n,
        m.sim().x.len(),
        m.memory_bytes() as f64 / 1e6
    );
    s
}

pub fn cmd(args: &[String]) {
    let o = MatchOpts {
        level: crate::arg(args, "--level", "paris-marais".to_string()),
        seed: crate::arg(args, "--seed", 1),
        retries: crate::arg(args, "--retries", 3),
        max_wave_s: crate::arg(args, "--max-wave-s", 1800),
        fast_forward_to: crate::arg(args, "--fast-forward-to", 0),
        multiplier: crate::arg::<String>(args, "--multiplier", String::new()).parse().ok(),
        no_tactical: args.iter().any(|a| a == "--no-tactical"),
    };
    let record: String = crate::arg(args, "--record", String::new());
    if !record.is_empty() && o.fast_forward_to > 0 {
        eprintln!("--record can't be used with --fast-forward-to: it removes zombies outside the action log, so the run would not replay");
        std::process::exit(2);
    }
    let t0 = Instant::now();
    let (m, rows) = run(&o);
    println!("match on {} seed {} (population multiplier {}, starter deck, {} reshuffles)", o.level, o.seed, m.setup().population_multiplier, m.reshuffles());
    print!("{}", table(&m, &rows));
    println!("wall {:.1}s", t0.elapsed().as_secs_f64());
    if !record.is_empty() {
        let r = sim_core::RunRecord::from_match(&m);
        std::fs::write(&record, r.to_json_pretty() + "\n").unwrap_or_else(|e| panic!("{record}: {e}"));
        println!("run record: {record} ({} actions, {} attempts, {} ticks{})", r.actions.len(), r.attempts.len(), r.end.tick, if r.end.abandoned { ", abandoned" } else { "" });
    }
}
