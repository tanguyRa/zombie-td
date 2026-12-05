#!/usr/bin/env bash
# Golden-game test tiers (golden/README.md):
#   ./test.sh fast      native: `sim-headless golden` plays every game of
#                       golden/ (manifest, expectations, anti-cheat)
#   ./test.sh all       every tier available
# The `wasm` and `browser` tiers come with their runners (not yet).
set -euo pipefail
cd "$(dirname "$0")"

fast() { cargo run --release -q -p sim-headless -- golden; }

case "${1:-}" in
  fast | all) fast ;;
  wasm | browser) echo "test.sh: the $1 tier has no runner yet" >&2; exit 2 ;;
  *) echo "usage: ./test.sh fast|all" >&2; exit 2 ;;
esac
