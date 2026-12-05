//! `sim-headless play --script <game.zt> [--record run.json]` plays one game
//! script; `sim-headless golden [--dir golden] [--game <name>] [--add-new]`
//! plays every game of the golden dataset (golden/README.md). Each game is
//! played by `sim_core::play` (native, ticks only, no clock), then its run
//! record is verified with the header's setup as the expected run. One line
//! per game: `pass  <game>  ...` or `FAIL  <game>  <check>: <why>`. Exit 0
//! when every game passes, 1 on any failure, 2 on bad arguments.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use sim_core::mapsnap::fnv1a64;
use sim_core::play::{self, Check, Failure, Played, Script};
use sim_core::LevelPack;

use crate::common::*;

const PLAY_USAGE: &str = "usage: sim-headless play --script <game.zt> [--record <run.json>]";
const GOLDEN_USAGE: &str = "usage: sim-headless golden [--dir <golden dir>] [--game <name>] [--add-new]";
const MANIFEST: &str = "MANIFEST";
const RETIRED: &str = "retired";

fn usage(msg: &str, usage: &str) -> ! {
    eprintln!("{msg}\n{usage}");
    std::process::exit(2);
}

/// `--flag value` pairs and switches, each at most once; anything else is a
/// usage error.
fn flags(args: &[String], valued: &[&'static str], switches: &[&'static str], u: &str) -> BTreeMap<&'static str, String> {
    let mut out = BTreeMap::new();
    let mut it = args[1..].iter();
    while let Some(a) = it.next() {
        let (name, v) = if let Some(&n) = valued.iter().find(|&&n| n == a) {
            match it.next() {
                Some(v) if !v.starts_with("--") => (n, v.clone()),
                _ => usage(&format!("{n} needs a value"), u),
            }
        } else if let Some(&n) = switches.iter().find(|&&n| n == a) {
            (n, String::new())
        } else {
            usage(&format!("unexpected argument {a:?}"), u)
        };
        if out.insert(name, v).is_some() {
            usage(&format!("{name} given twice"), u);
        }
    }
    out
}

/// A level of `levels/` by name; a missing or bad file is a setup failure.
fn level(name: &str) -> Result<LevelPack, Failure> {
    let p = repo_root().join("levels").join(format!("{name}.json"));
    let text = std::fs::read_to_string(&p).map_err(|e| Failure::new(Check::Setup, format!("level {name:?}: {}: {e}", p.display())))?;
    LevelPack::from_json(&text).map_err(|e| Failure::new(Check::Setup, format!("level {name:?}: {e}")))
}

/// Parse, play and verify one script. `name`: the file's game name, which
/// the header must declare (golden games only).
fn play_text(text: &str, name: Option<&str>) -> Result<Played, Failure> {
    let script = Script::parse(text)?;
    if let Some(name) = name.filter(|n| *n != script.header.game) {
        return Err(Failure { check: Check::Parse, line: Some(script.header.game_line), text: String::new(), message: format!("game {:?} in a file named {name}.zt", script.header.game) });
    }
    play::play_and_verify(&script, &level(&script.header.level)?, load_config(), load_cards())
}

fn pass_line(name: &str, p: &Played) -> String {
    let s = &p.summary;
    format!("pass  {name}  ({:?} at wave {}, {} waves won, {} retries, {} actions, {} ticks; verified)", s.phase, s.wave, s.waves_won, s.retries, s.actions, s.end_tick)
}

fn fail_line(name: &str, f: &Failure) -> String {
    format!("FAIL  {name}  {}: {f}", f.check)
}

pub fn cmd_play(args: &[String]) {
    let f = flags(args, &["--script", "--record"], &[], PLAY_USAGE);
    let Some(path) = f.get("--script") else { usage("--script is required", PLAY_USAGE) };
    let text = std::fs::read_to_string(path).unwrap_or_else(|e| usage(&format!("{path}: {e}"), PLAY_USAGE));
    match play_text(&text, None) {
        Ok(p) => {
            println!("{}", pass_line(path, &p));
            if let Some(out) = f.get("--record") {
                std::fs::write(out, p.record.to_json_pretty() + "\n").unwrap_or_else(|e| usage(&format!("{out}: {e}"), PLAY_USAGE));
                println!("run record: {out}");
            }
        }
        Err(e) => {
            println!("{}", fail_line(path, &e));
            std::process::exit(1);
        }
    }
}

/// `golden/MANIFEST`: `<fnv1a64 hex>  <file>` per committed game.
fn read_manifest(dir: &Path) -> BTreeMap<String, String> {
    let text = std::fs::read_to_string(dir.join(MANIFEST)).unwrap_or_default();
    text.lines()
        .map(|l| l.split('#').next().unwrap_or("").trim())
        .filter(|l| !l.is_empty())
        .map(|l| {
            let mut w = l.split_whitespace();
            let (Some(h), Some(f), None) = (w.next(), w.next(), w.next()) else { usage(&format!("{MANIFEST}: bad line {l:?}"), GOLDEN_USAGE) };
            (f.to_string(), h.to_string())
        })
        .collect()
}

fn content_hash(path: &Path) -> String {
    format!("{:016x}", fnv1a64(&std::fs::read(path).unwrap_or_else(|e| usage(&format!("{}: {e}", path.display()), GOLDEN_USAGE))))
}

/// The `.zt` files of `dir`, by name.
fn games_in(dir: &Path) -> Vec<String> {
    let mut out: Vec<String> = std::fs::read_dir(dir)
        .map(|rd| rd.filter_map(|e| e.ok()).map(|e| e.file_name().to_string_lossy().to_string()).filter(|n| n.ends_with(".zt")).collect())
        .unwrap_or_default();
    out.sort();
    out
}

/// The manifest check of one game file in `dir`.
fn manifest_check(manifest: &BTreeMap<String, String>, path: &Path, file: &str) -> Result<(), Failure> {
    let have = content_hash(path);
    match manifest.get(file) {
        None => Err(Failure::new(Check::Manifest, format!("not in {MANIFEST}: record a new game with `sim-headless golden --add-new`"))),
        Some(h) if *h != have => Err(Failure::new(
            Check::Manifest,
            format!("content changed since it was committed (hash {have}, {MANIFEST} {h}): a game is never edited; add a new game, or retire this one unchanged"),
        )),
        Some(_) => Ok(()),
    }
}

pub fn cmd_golden(args: &[String]) {
    let f = flags(args, &["--dir", "--game"], &["--add-new"], GOLDEN_USAGE);
    let dir = f.get("--dir").map(PathBuf::from).unwrap_or_else(|| repo_root().join("golden"));
    let manifest = read_manifest(&dir);
    let games = games_in(&dir);
    if f.contains_key("--add-new") {
        let mut add = String::new();
        for g in games.iter().filter(|g| !manifest.contains_key(*g)) {
            add += &format!("{}  {g}\n", content_hash(&dir.join(g)));
        }
        if !add.is_empty() {
            let mut text = std::fs::read_to_string(dir.join(MANIFEST)).unwrap_or_default();
            if !text.is_empty() && !text.ends_with('\n') {
                text.push('\n');
            }
            std::fs::write(dir.join(MANIFEST), text + &add).unwrap_or_else(|e| usage(&format!("{MANIFEST}: {e}"), GOLDEN_USAGE));
        }
        print!("{}", if add.is_empty() { format!("{MANIFEST}: no new game\n") } else { add });
        return;
    }
    let only = f.get("--game");
    let games: Vec<String> = games.into_iter().filter(|g| only.map_or(true, |o| format!("{o}.zt") == *g)).collect();
    if let (Some(o), true) = (only, games.is_empty()) {
        usage(&format!("no game {o}.zt in {}", dir.display()), GOLDEN_USAGE);
    }
    // Every committed game must still be here, or in retired/ unchanged.
    let mut lines: Vec<(String, Result<String, Failure>)> = Vec::new();
    if only.is_none() {
        for file in manifest.keys().filter(|f| !games.contains(f)) {
            let name = file.trim_end_matches(".zt").to_string();
            let retired = dir.join(RETIRED).join(file);
            let r = if retired.is_file() {
                manifest_check(&manifest, &retired, file).map(|()| String::new())
            } else {
                Err(Failure::new(Check::Manifest, format!("in {MANIFEST} but missing: a game is never deleted, move it to {RETIRED}/ with the reason")))
            };
            if r.is_err() {
                lines.push((name, r));
            }
        }
    }
    // Games in parallel, one per thread at a time; reported in name order.
    let threads = std::thread::available_parallelism().map_or(1, |n| n.get()).min(games.len().max(1));
    let next = std::sync::atomic::AtomicUsize::new(0);
    let mut results: Vec<(usize, String, Result<String, Failure>)> = std::thread::scope(|s| {
        let workers: Vec<_> = (0..threads)
            .map(|_| {
                s.spawn(|| {
                    let mut out = Vec::new();
                    loop {
                        let i = next.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                        let Some(file) = games.get(i) else { break };
                        let name = file.trim_end_matches(".zt").to_string();
                        let path = dir.join(file);
                        let r = manifest_check(&manifest, &path, file)
                            .and_then(|()| play_text(&std::fs::read_to_string(&path).map_err(|e| Failure::new(Check::Parse, format!("{e}")))?, Some(&name)))
                            .map(|p| pass_line(&name, &p));
                        out.push((i, name, r));
                    }
                    out
                })
            })
            .collect();
        workers.into_iter().flat_map(|w| w.join().expect("golden worker")).collect()
    });
    results.sort_by_key(|r| r.0);
    lines.extend(results.into_iter().map(|(_, n, r)| (n, r)));
    let failed = lines.iter().filter(|l| l.1.is_err()).count();
    for (name, r) in &lines {
        match r {
            Ok(line) => println!("{line}"),
            Err(e) => println!("{}", fail_line(name, e)),
        }
    }
    println!("golden: {} games, {failed} failed", games.len());
    if failed > 0 {
        std::process::exit(1);
    }
}
