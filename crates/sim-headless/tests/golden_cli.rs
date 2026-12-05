//! `sim-headless play --script` and `sim-headless golden` (golden/README.md).
use std::path::{Path, PathBuf};
use std::process::{Command, Output};

const BIN: &str = env!("CARGO_BIN_EXE_sim-headless");

const GAME: &str = "game   short\nlevel  paris-marais\nseed   2\ndeck   starter\nmultiplier 0.3\n\n\
start\nuntil wave_end\nexpect phase == wave_lost   # no defence\nretry\nplay 2 buildings 338,224,248\nplay rifles buildings 332,100,263\nplay rifles buildings 342,584,268\nstart\nuntil wave_end\nexpect wave == 1\nend\n";

fn tmp(name: &str) -> PathBuf {
    let d = std::env::temp_dir().join(format!("zt-golden-{name}-{}", std::process::id()));
    std::fs::remove_dir_all(&d).ok();
    std::fs::create_dir_all(&d).unwrap();
    d
}

fn run(args: &[&str]) -> (Option<i32>, String) {
    let Output { status, stdout, stderr } = Command::new(BIN).args(args).output().unwrap();
    (status.code(), format!("{}{}", String::from_utf8_lossy(&stdout), String::from_utf8_lossy(&stderr)))
}

fn fnv(bytes: &[u8]) -> String {
    format!("{:016x}", sim_core::mapsnap::fnv1a64(bytes))
}

fn write(dir: &Path, name: &str, body: &str) -> String {
    let p = dir.join(name);
    std::fs::write(&p, body).unwrap();
    p.to_str().unwrap().to_string()
}

#[test]
fn play_runs_a_script_and_a_failed_expect_names_the_line() {
    let dir = tmp("play");
    let ok = write(&dir, "short.zt", GAME);
    let rec = dir.join("run.json");
    let (code, out) = run(&["play", "--script", &ok, "--record", rec.to_str().unwrap()]);
    assert_eq!(code, Some(0), "{out}");
    assert!(out.contains("pass") && out.contains("verified"), "{out}");
    // The record it wrote verifies with the setup the script declared.
    let deck = sim_core::CardDb::default_cards().starter_deck_ids().join(",");
    let (code, out) = run(&["verify", rec.to_str().unwrap(), "--level", "paris-marais", "--quiet", "--expect-seed", "2", "--expect-multiplier", "0.3", "--expect-deck", &deck]);
    assert_eq!(code, Some(0), "{out}");
    let bad = write(&dir, "bad.zt", &GAME.replace("expect wave == 1", "expect wave == 2"));
    let (code, out) = run(&["play", "--script", &bad]);
    assert_eq!(code, Some(1), "{out}");
    assert!(out.contains("expectation: line 16 (`expect wave == 2`): wave is 1"), "{out}");
    let unparsable = write(&dir, "unparsable.zt", &GAME.replace("retry", "retry now"));
    let (code, out) = run(&["play", "--script", &unparsable]);
    assert_eq!(code, Some(1), "{out}");
    assert!(out.contains("parse: line 10: `retry` takes no argument"), "{out}");
    let (code, out) = run(&["play", "--script", &write(&dir, "nolevel.zt", &GAME.replace("paris-marais", "atlantis"))]);
    assert_eq!(code, Some(1), "{out}");
    assert!(out.contains("setup: ") && out.contains("atlantis"), "{out}");
    // Usage errors.
    assert_eq!(run(&["play"]).0, Some(2));
    assert_eq!(run(&["play", "--script", &ok, "--bogus"]).0, Some(2));
    std::fs::remove_dir_all(&dir).ok();
}

#[test]
fn golden_plays_every_game_and_checks_the_manifest() {
    let dir = tmp("set");
    let d = dir.to_str().unwrap();
    write(&dir, "short.zt", GAME);
    let other = GAME.replace("game   short", "game   other").replace("expect wave == 1", "expect wave == 2");
    write(&dir, "other.zt", &other);
    // No manifest entry yet: both games fail the manifest check.
    let (code, out) = run(&["golden", "--dir", d]);
    assert_eq!(code, Some(1), "{out}");
    assert!(out.contains("FAIL  other  manifest: not in MANIFEST"), "{out}");
    // `--add-new` records new games, never changes an entry.
    let (code, out) = run(&["golden", "--dir", d, "--add-new"]);
    assert_eq!(code, Some(0), "{out}");
    let manifest = std::fs::read_to_string(dir.join("MANIFEST")).unwrap();
    assert!(manifest.contains(&format!("{}  short.zt", fnv(GAME.as_bytes()))), "{manifest}");
    assert!(manifest.contains(&format!("{}  other.zt", fnv(other.as_bytes()))), "{manifest}");
    // One line per game; any failure makes the exit code 1.
    let (code, out) = run(&["golden", "--dir", d]);
    assert_eq!(code, Some(1), "{out}");
    assert!(out.lines().any(|l| l.starts_with("pass  short")), "{out}");
    assert!(out.contains("FAIL  other  expectation: line 16 (`expect wave == 2`): wave is 1"), "{out}");
    // `--game` plays one game.
    let (code, out) = run(&["golden", "--dir", d, "--game", "short"]);
    assert_eq!(code, Some(0), "{out}");
    assert!(!out.contains("other"), "{out}");
    assert_eq!(run(&["golden", "--dir", d, "--game", "nope"]).0, Some(2));
    // Editing a committed game fails it, even if it still plays.
    write(&dir, "other.zt", &other.replace("expect wave == 2", "expect wave == 1"));
    let (code, out) = run(&["golden", "--dir", d, "--game", "other"]);
    assert_eq!(code, Some(1), "{out}");
    assert!(out.contains("FAIL  other  manifest: content changed"), "{out}");
    let (code, _) = run(&["golden", "--dir", d, "--add-new"]);
    assert_eq!(code, Some(0));
    assert_eq!(std::fs::read_to_string(dir.join("MANIFEST")).unwrap(), manifest, "--add-new leaves entries alone");
    // Retired: moved unchanged to retired/, not played, still checked.
    std::fs::create_dir_all(dir.join("retired")).unwrap();
    std::fs::remove_file(dir.join("other.zt")).unwrap();
    write(&dir.join("retired"), "other.zt", &other);
    let (code, out) = run(&["golden", "--dir", d]);
    assert_eq!(code, Some(0), "{out}");
    assert!(out.contains("pass  short") && !out.contains("other"), "{out}");
    // A game deleted outright (not retired) fails.
    std::fs::remove_file(dir.join("retired/other.zt")).unwrap();
    let (code, out) = run(&["golden", "--dir", d]);
    assert_eq!(code, Some(1), "{out}");
    assert!(out.contains("FAIL  other  manifest: in MANIFEST but missing"), "{out}");
    // A game whose name is not its file's is a parse failure.
    std::fs::write(dir.join("MANIFEST"), "").unwrap();
    write(&dir, "renamed.zt", GAME);
    run(&["golden", "--dir", d, "--add-new"]);
    let (code, out) = run(&["golden", "--dir", d, "--game", "renamed"]);
    assert_eq!(code, Some(1), "{out}");
    assert!(out.contains("FAIL  renamed  parse: line 1: game \"short\" in a file named renamed.zt"), "{out}");
    std::fs::remove_dir_all(&dir).ok();
}
