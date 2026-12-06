# Testing and repo rules for agents

Read by every coding agent, and by the `implement-ticket` and `verify-ticket` skills. The README's "Tests" section is the long form; this is what an agent working in a ticket worktree needs.

## Full suite

Run from the worktree root, in this order. Every command must pass. `<port>` is the port the coordinator gave you.

```bash
cargo test --release --workspace
CARGO_PROFILE_RELEASE_DEBUG_ASSERTIONS=true cargo test --release --workspace
wasm-pack test --node --release crates/sim-wasm
cd web && npm run typecheck
cd web && npm run test:unit
cd web && PW_PORT=<port> npx playwright test
```

- The host has cargo, wasm-pack (wasm32 target) and Node 22: run commands directly, not through `./dev.sh`.
- Playwright builds the WASM and starts its own Vite server on `PW_PORT` with `--strictPort`. Several worktrees test at once, so always pass your port; never `PW_REUSE`.
- If `web/node_modules` is missing in the worktree, run `cd web && npm ci` first.
- Firefox runs from a patched copy of Playwright's build (`web/e2e/firefox.ts`), made on the first run; if Juggler changes after a Playwright upgrade, that file says so.
- Tests never hit the network: committed levels in `levels/`, fixture Overpass responses through Playwright routing.

## While developing

- Rust, one test file: `cargo test --release -p sim-core --test <file stem>`.
- Web, one unit test: `cd web && npx vitest run <path>`; one e2e spec in one browser: `cd web && PW_PORT=<port> npx playwright test <spec> --project=chromium`.
- Typecheck after every web change: `cd web && npm run typecheck`.

## Worktrees

- Cache dirs cloned into a new worktree: `target web/node_modules`.
- Ports: the coordinator gives each in-flight ticket its own slot port, `5201` to `5200 + concurrency`.

## Repo rules (hard rules for review)

- **Determinism**: all randomness from the match seed through per-system PCG32 streams (`Pcg32::new(seed, stream_id)`, a named constant per system). f32, no FMA contraction, no trig, no hash-map iteration order, index-order loops. The UI never mutates sim state; it sends actions applied on a tick.
- All game logic lives in `sim-core`. `sim-wasm` only marshals. The browser only renders and sends actions.
- Tunable numbers live in `config.default.json` or a data file (`cards.json`, `rewards.json`), not in code.
- Every non-obvious choice gets one bullet in `DECISIONS.md`, in its existing style.
- Docker must keep working (`./run-all.sh`); a change to build steps or dependencies updates the `Dockerfile` too.
