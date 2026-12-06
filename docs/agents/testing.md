# Testing and repo rules for agents

Read by every coding agent, and by the `implement-ticket` and `verify-ticket` skills. The README's "Tests" section is the long form; this is what an agent working in a ticket worktree needs.

## Full suite

The full suite is the headless suite plus the browser suite. Run from the worktree root, in this order. Every command must pass. `<port>` is the port the coordinator gave you.

**Headless suite** (a few minutes; run for every ticket):

```bash
cargo test --release --workspace
CARGO_PROFILE_RELEASE_DEBUG_ASSERTIONS=true cargo test --release --workspace
wasm-pack test --node --release crates/sim-wasm
cd web && npm run typecheck
cd web && npm run test:unit
```

**Browser suite** (about 10 min in three browsers, longer under load; `/implement-tickets` runs it once per batch of stacked tickets, not per ticket):

```bash
cd web && npm run wasm && PW_PORT=<port> npx playwright test
```

- The host has cargo, wasm-pack (wasm32 target) and Node 22: run commands directly, not through `./dev.sh`.
- Playwright builds the WASM and starts its own Vite server on `PW_PORT` with `--strictPort`. Several worktrees test at once, so always pass your port; never `PW_REUSE`. Leave nothing listening on it afterwards.
- If `web/node_modules` is missing in the worktree, run `cd web && npm ci` first.
- Firefox runs from a patched copy of Playwright's build (`web/e2e/firefox.ts`), made on the first run; if Juggler changes after a Playwright upgrade, that file says so.
- Tests never hit the network: committed levels in `levels/`, fixture Overpass responses through Playwright routing.
- Send each command's output to a log in your tmpdir (`> <tmpdir>/<name>.log 2>&1`) and read only its tail or its failures: full output floods your context. Run anything over two minutes in the background.

### Load flakes

Browser tests (Firefox most, then WebKit) time out when the machine is loaded: other worktrees' builds, other Playwright runs. A timeout with no wrong value is not yet a failure. Note the load (`uptime`), then rerun each failing test alone: `PW_PORT=<port> npx playwright test <spec>:<line> --project=<browser> --workers=1 --repeat-each=3`. It is a **load flake** if all reruns pass, a **real failure** if any fails; report both kinds, with the rerun result. A test that fails serially is a bug to understand, not a timeout to raise.

## Rules version and golden files

Any change that changes a sim hash (sim logic, `config.default.json`, `cards.json`) bumps `SIM_RULES_VERSION` and regenerates the golden files (DECISIONS.md, "Golden record"):

1. Bump `SIM_RULES_VERSION` by one.
2. `ZT_REGEN_GOLDEN=1 cargo test --release -p sim-core --test t4_records golden`, then add the `GOLDEN_HASHES` entry it prints to `crates/sim-core/tests/t4_records.rs`.
3. A fixture test that now fails only because its expected hash or record moved: rerun that test with `UPDATE_FIXTURES=1`, and check the diff of the fixture is the change you meant.

Two tickets that both bump the version conflict on the same lines. When one is rebased onto the other, take the target's entries, give this ticket the next number, and regenerate: never hand-merge hashes.

## While developing

- Rust, one test file: `cargo test --release -p sim-core --test <file stem>`.
- Web, one unit test: `cd web && npx vitest run <path>`; one e2e spec in one browser: `cd web && PW_PORT=<port> npx playwright test <spec> --project=chromium`.
- Typecheck after every web change: `cd web && npm run typecheck`.
- E2e specs you add or change: run them in all three browsers, serially (`--workers=1`), before you report: the per-ticket checks don't run the browser suite.

## Worktrees

- Cache dirs cloned into a new worktree: `target web/node_modules`.
- Ports: the coordinator gives each in-flight ticket its own slot port, `5201` to `5200 + concurrency`.
- Temp dir: each in-flight ticket also gets its own `tmpdir` (from `worktree.sh add`). Export `TMPDIR=<tmpdir>` before every command: several tests write fixed names under `std::env::temp_dir()` (for example `zombie-td-bench-wasm.json`), which collide when worktrees test at once.

## Repo rules (hard rules for review)

- **Determinism**: all randomness from the match seed through per-system PCG32 streams (`Pcg32::new(seed, stream_id)`, a named constant per system). f32, no FMA contraction, no trig, no hash-map iteration order, index-order loops. The UI never mutates sim state; it sends actions applied on a tick.
- All game logic lives in `sim-core`. `sim-wasm` only marshals. The browser only renders and sends actions.
- Tunable numbers live in `config.default.json` or a data file (`cards.json`, `rewards.json`), not in code.
- Every non-obvious choice gets one bullet in `DECISIONS.md`, in its existing style.
- Docker must keep working (`./run-all.sh`); a change to build steps or dependencies updates the `Dockerfile` too.
