//! Generates one `#[test]` per golden game (`tests/golden.rs` includes
//! `$OUT_DIR/golden_games.rs`), so `cargo test` runs the golden set game by
//! game. Reruns when a file of `golden/` changes. No golden folder (e.g. a
//! build outside the repo): no game test.

use std::path::Path;

fn main() {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../golden");
    println!("cargo:rerun-if-changed=build.rs");
    if dir.is_dir() {
        println!("cargo:rerun-if-changed={}", dir.display());
    }
    let mut games: Vec<String> = std::fs::read_dir(&dir)
        .map(|rd| rd.filter_map(|e| e.ok()).filter_map(|e| e.file_name().to_str().and_then(|n| n.strip_suffix(".zt")).map(String::from)).collect())
        .unwrap_or_default();
    games.sort();
    let mut out = String::new();
    for g in &games {
        let f: String = g.chars().map(|c| if c.is_ascii_alphanumeric() { c } else { '_' }).collect();
        out += &format!("#[test]\nfn game_{f}() {{\n    golden_game({g:?});\n}}\n");
    }
    std::fs::write(Path::new(&std::env::var("OUT_DIR").unwrap()).join("golden_games.rs"), out).unwrap();
}
