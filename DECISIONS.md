# Decisions

Every choice the spec left open, and every simplification, in one place.

## Environment

- **Dev environment in Docker.** The owner asked for a Dockerfile-based dev
  environment instead of installing Rust on the host. `Dockerfile` +
  `docker-compose.yml` hold every tool; `./dev.sh <cmd>` runs a command inside
  it with the project folder mounted at `/work`. Rust build output and
  `web/node_modules` live in named Docker volumes, not in the checkout.
- **Pinned tools:** Rust stable (`rust:1-bookworm`, rustc 1.100 when this was
  built), wasm-bindgen 0.2.100 (crate pinned with `=0.2.100` so wasm-pack
  never downloads a CLI), wasm-pack 0.13.1, Node 22, Python 3.11 with
  requests and shapely from Debian.
- **`wasm-opt` is disabled** in `sim-wasm`'s wasm-pack metadata, so builds
  never download binaryen. The WASM is still built with `+simd128`.
- **sim-core depends on serde + serde_json** to read level packs and
  `config.default.json`. They are the only dependencies; everything else
  (PRNG, Dijkstra, hash) is hand-written.

## Level data

- **One Overpass query per level.** `levelgen.py` queries once at a generous
  radius (`--query-radius`, 500 m for Paris, 600 m for the suburb) and then
  grows the radius locally in 50 m steps until the building count is in range.
  Same result as querying at every step, with one request instead of up to
  ten.
- **Building kinds:** `building=yes` (most of Paris) counts as residential.
  `commercial, retail, office, supermarket, hotel, kiosk, shop, mall,
  restaurant, bank, warehouse, industrial` are commercial. Everything else is
  "other".
- **Floors:** `building:levels`, else `height / 3`, else 2, never below 1.
- **Clipping:** a footprint cut by the circle keeps its largest part. Inner
  rings (holes) are ignored. Footprints under 15 m² after clipping are
  dropped.
- **Paris Marais:** centre 48.8580, 2.3580 gives 659 buildings at 400 m.
- **Suburb:** Le Vésinet (Yvelines, France), centre **48.8935, 2.1330**. It
  gives 375 buildings at 250 m: detached houses with gardens.
- **Enclosed pockets become walls.** After rasterizing, only the largest
  4-connected walkable area is kept. Courtyards and gaps fully enclosed by
  buildings are marked as walls, so nobody spawns where zombies can never
  reach (which would otherwise force every game to time out). Level fences are
  applied after this step, so a fenced compound is not removed.
- **OSM obstacles merged in (#44).** `levelgen.py --merge <pack>` queries
  only the barrier lines and gate nodes of the pack's disc (its centre and
  `radius_m`, the block loader's tags), keeps the lines touching the disc
  whole and the gates inside it, both in OSM id order, and replaces the
  pack's `barriers` and `gates` (omitted when empty); every other field is
  written back as read, so the buildings of the committed levels did not
  move (the old file is a byte prefix of the new one). Both committed
  levels were merged from the OSM data of **2026-12-07**: the Marais has
  152 lines (69 walls, 73 fences, 6 hedges, 4 tree rows) and 71 gates;
  the suburb (Le Vésinet) has only 6 tree rows within its 250 m, as OSM
  maps no wall, fence, hedge or gate there, so it gains slow ground but no
  walls. The tool tries the browser's two Overpass servers in turn and
  waits on a 502 as on a 429 or 504.
- **Grid border:** the outermost ring of cells is always a wall, in addition
  to the circle edge. Synthetic levels carry rectangular `bounds` and cells
  outside them are walls.

## Population

- **Spawn cells:** walkable cells whose centre is inside, or within 6 m of,
  the building polygon. If a building has none, the radius grows in 6 m steps
  up to 30 m. A building still without cells gets zero weight.
- **Levels with no buildings** (open_field) scatter civilians uniformly over
  walkable cells.
- **Setup wandering is cosmetic.** Civilians wander during setup so the map
  looks alive, but `start()` puts every agent back on its spawn position and
  reseeds the PRNG. The outcome then depends only on seed + placements, not
  on how long the player spent in setup. Agents visibly snap back at Start.

## Simulation

- **Tick phases are exactly the spec's order.** No change. The game ends
  (win / loss / timeout) after the stats of the tick that caused it.
- **Infection timing:** a bite sets `timer = infection_delay_ticks + 1`
  because the Infected phase of the same tick decrements it once. So a
  civilian bitten at tick t is Infected from t and a Zombie exactly at t + 20
  (tested).
- **Field schedule (changed in T1, see "Scale"):** a chase job starts when
  `tick % 5 == 0` and a threat + flee job when `tick % 5 == 2`, each from a
  snapshot of the agents at that tick; each is published 5 ticks later.
  Start computes both at once. A job reads the grid of its start tick: a
  fence break during a job is picked up by the next job of that kind
  (within 10 ticks), see "Scale", *Fence breaks*.
- **Field units:** 10 per straight step = 5 cost units per meter. The wake
  radius (60 m) is therefore a threat value of 300.
- **Flee field:** threat is capped at `flee_threat_cap_m` (200 m) before
  multiplying by −1.2, so far-away regions are flat instead of infinite. The
  "one more Dijkstra pass" runs Dial's algorithm seeded with every walkable
  cell at its scaled value. Since T1 it only runs inside the threat zone (see
  "Scale"); the reference version (`eager_fields`) still seeds capped cells
  first, then the threat field's finalization order reversed.
- **Corner cutting:** a diagonal step is allowed only if neither orthogonal
  neighbour blocks (building, wall, and for civilians also fences). The same
  rule is used to build the fields and to steer.
- **Steering detail:** a zombie that has a civilian within
  `zombie_seek_radius_m` (3 m) in its own cell or an open neighbour cell
  steers straight at it instead of at the cell centre. Without this, zombies
  hover a cell away from targets (bite radius 0.8 m < cell size 2 m).
  Otherwise agents steer to the lowest of their 8 neighbours, as specified.
- **Dormant civilians** (threat > wake radius) update on 1 tick in 4 and then
  move 4 ticks' worth, so their average speed is unchanged. They are skipped by
  separation on their off ticks but still push others.
- **Random walk:** a dormant civilian keeps its heading and turns to one of
  16 fixed directions with probability `wander_turn_chance` per update. The
  table is literal constants (no sin/cos).
- **Separation:** pushes by half the overlap per neighbour, stops after 8
  overlapping neighbours or 48 scanned candidates, and is clamped to one
  radius per tick. It reads the hash-time state, so a civilian bitten this
  tick still pushes during this tick.
- **Separation visits agents in spatial-hash order** (not index order), so
  neighbouring agents are processed together. Each agent's push is computed
  exactly as before, so the state hash is unchanged.
- **Spatial hash:** besides `bucket_start` / `agent_ids`, the counting sort
  stores civilians first inside each bucket, plus bucket-ordered copies of x,
  y and state. Bites scan only civilians and towers only non-civilians. This
  cut the late-game zombie phase from 13 ms to under 1 ms at 20k agents.
- **Outbreak:** cluster seeds are drawn uniformly among civilians and
  rejected if closer than 150 m to an earlier seed (after 5,000 failed tries,
  any distinct civilian is accepted so tiny maps still start). Every civilian
  within 8 m becomes a zombie; if fewer than 5, the 5 nearest do.
- **Fence damage** accumulates as floats (10 hp/s = 0.5 hp per tick per
  zombie) and is applied in the fence phase. Several zombies on one cell
  stack.
- **Towers fire immediately** when a target first appears, then every 10
  ticks (2 shots/s), so a zombie at 30 m dies on ticks 0, 10, 20 (1 s).
- **Speeds (owner request, after the first hand-back):** civilians 2× (wander
  1.2 m/s, flee 4.4 m/s), zombies 3× (7.5 m/s) compared with the spec. Zombies
  now outrun fleeing civilians by 3.1 m/s instead of 0.3 m/s, so chases end
  quickly and games last minutes instead of timing out. A zombie still moves
  0.375 m per tick, well under one 2 m cell.
- **Dead zombies stay on the map.** A killed zombie keeps its slot with state
  Dead. For `kill_flash_seconds` (1 s) it renders as a pale "fresh kill",
  then as a violet corpse until the end of the game, so tower kills stay
  visible. Corpses don't move, push or block.
- **Determinism** relies on f32 arithmetic with no FMA contraction, no
  trig, sqrt only, PCG32, and index-order iteration. The fixture run (Paris,
  5k agents, seed 2026, one tower, one fence, 400 ticks) hashes identically
  native and in WASM under Node (tested).

## Scale (T1, wave-8 size)

- **Wave-8 caps: `wave8_radius_m` 1300, `max_population` 100,000** (in
  `config.default.json`; the 8-wave loop that reads them comes in T2). With
  them, the WASM tick p95 stays under 50 ms on the heaviest real geometry we
  have (the Marais tiled to 1.3 km), so 1× is playable in the browser
  worker. Measurements below and in `reports/scale.md`.
- **Benchmark (`sim-headless bench --scale`).** Levels: `grid_city_disc`
  (40 m blocks, 14 m streets, cut to a circle; 47% walkable) at 1.1, 1.3 and
  1.6 km, and the committed Marais tiled to 1.3 km (`marais-tiled:1300`;
  alternate tiles mirrored so streets meet at the seams; 68% walkable, real
  street geometry). 20k / 50k / 100k / 150k agents, no defense, seed 1, 12
  outbreak clusters ("wave 8 is massive"), run until civilians drop below
  15% (the T2 defeat rule; nothing runs past it). Native and WASM under Node
  (`tools/wasm-bench.mjs --level-file --config-file`). Single thread, host
  M1 Pro, macOS 14, not in Docker. Max tick is dominated by isolated host
  hiccups (different ticks on each run, also in phases that do no field
  work); p95/p99 are the figures to read.
- **No real 1.3 km level is committed.** One Overpass query at 1.3 km
  (48.862, 2.376, Paris 11e) got a 502 from overpass-api.de and a read
  timeout from the fallback instance; we did not insist. The tiled Marais
  stands in for real geometry offline and is generated in the bench.
- **Before (pre-T1 code), 1.3 km:** WASM p95 53 / 62 / 70 / 81 ms at 20k /
  50k / 100k / 150k on `grid_city_disc`, 74 / 75 / 86 / 93 ms on the tiled
  Marais. The cost was the fields, not the agents: one threat + flee
  recompute over the whole map (30–40 ms native, 2× that in WASM) landing
  on a single tick.
- **What changed (all in sim-core, native == WASM bit for bit):**
  - *Step masks* (`Grid::step_chase` / `step_flee`): one byte per cell with
    the allowed directions, so Dijkstra and steering skip the corner checks.
    Kept in sync by `Grid::set_kind`, rebuilt at start. Same results.
  - *Resumable Dial* (`Dial::begin` / `advance_budget` / `settle`): a run can
    pause at a bucket boundary and continue later; the result never depends
    on where it paused. Ring size rounded to a power of two (mask instead of
    `rem_euclid`). Same results.
  - *Threat stops at the flee cap* (200 m): values at or above the cap are
    only ever compared with the cap or the wake radius. Same results. The
    stop is `max(cap - 1, wake)` in field units (`Sim::threat_limit`):
    dormancy reads `threat > wake` exactly, so with `wake_radius_m` at or
    beyond `flee_threat_cap_m` the job runs on to the wake radius (a T1
    review finding: stopping at the cap made dormancy diverge from the
    reference at tick 0 with wake 250 m). Allowed rather than rejected in
    config; tested with wake 250 / cap 200 and wake 150 / cap 120.
  - *Flee only inside the threat zone*: capped cells end at exactly 0, so
    only zone cells are seeded (each next to a capped cell at min(seed,
    step cost)), counting-sorted by value over cells in index order, with
    their values preset. Bit-identical flee field (tested against the
    reference seeding every 7 ticks).
  - *Field jobs spread over ticks* (**rule change**): instead of computing a
    field inside the tick that needs it, each field is a job seeded from a
    snapshot, advanced by a budget every tick, and published one interval
    (5 ticks) later. Agents therefore steer on fields 5–9 ticks old instead
    of 0–4 (0.25 s more). Budget = the last job's work + 50%, capped by an
    upper bound (each passable cell finalized at most once for chase, twice
    for threat + flee, plus the flee seed scan at a quarter per cell); the
    flee seed scan is itself incremental. Any leftover is finished at the
    publish tick. The budget never changes results, only where the work
    happens. This is the change that moved the hash: **fixture
    `db5a39a980ef2a0a` → `0ea142296a5795a9`**, updated on purpose. WASM
    under Node reproduces it.
  - *Fence breaks* (**rule change**, T1 review fix): a job reads the grid
    as it was at its start tick, and a break during a job is picked up by
    the next job of that kind, so the fields agents read reflect a break
    within two intervals (10 ticks) instead of one. Until T1's review a
    break restarted the jobs in flight on the new grid, and the leftover
    was finished on the publish tick: a whole chase job (~13–16 ms native
    at 1.3 km / 100k, 1.2–2× that in WASM) on one tick, every interval
    with a break. Now, just before the first break under a job still on
    the live grid, its field inputs (kind and both step masks, 3 bytes per
    cell, ~5 MB at 1.3 km) are copied into one of two frozen copies (jobs
    on the same grid share one; at most one copy per job) and the job
    finishes on the copy; the work stays spread out. Steering always uses
    the live grid and its step masks, so nobody walks through an intact
    fence because of a stale field (zombies still chew a fence cell the
    field leads them into; tested: no agent ever stands on a fence cell).
    The two existing fixtures have no fence break, so **their hashes do not
    change** (`native_hash.json` `0ea142296a5795a9`, `match_hash.json`
    `e1061f2da92f6c9f`); a new **break-heavy fixture**
    (`fence_break_hash.json`, `948428b482f65852`:
    `fixture::compute_fence_fixture_hash`, a 200 m city sealed by fences,
    4 hp fences, 1,200 ticks) pins the new rule natively and in WASM under
    Node. Rejected: postponing the publish after a break (simpler, but
    breaks every few ticks would starve the fields).
  - *Break-heavy bench* (`bench --scale --fenced 1300`, on by default):
    `grid_city_disc` with a fence through every block row and column
    (`level::grid_city_disc_fenced`: every street segment fenced once, no
    detour), fence hp 6, fence path cost 100, 12 clusters. 1.3 km, 100k,
    2,000 ticks, before → after the fix (same host as below): native p95
    20.5–29.1 → 14.0 ms, p99 29.7–45.7 → 14.9, fields max 34–124 → 10.2;
    WASM p95 29.5 → 18.0, p99 41.7 → 18.9 (273 fence cells broken on 231
    ticks before, 454 on 364 after: zombies now walk through a hole up to
    one interval later, so the game differs; native and WASM equal in
    both). Fence-free runs do no copies and are unchanged, so the caps
    below still hold. Re-run at the T1 second review (committed in
    `reports/scale.md`, "Break-heavy case"): native p95 14.2 ms, p99 14.9,
    fields max 11.5; WASM p95 18.0, p99 18.7; 454 cells on 364 ticks, the
    same game.
- **Tested:** `tests/t1_scale.rs` runs a sim and an `eager_fields` reference
  (every job computed in full the moment it starts, original flee seeding,
  uncapped threat) side by side on Paris with towers and fences, on a
  `grid_city_disc` and through fence breaks: same hash every tick, same
  chase and flee fields, same threat below the cap. Plus resumable Dial vs
  brute force and step masks vs `step_allowed`. Since the T1 review also:
  a config with the wake radius beyond the flee cap; the fence-break rule
  against an independent one-shot Dijkstra over the grid recorded at each
  job's start (published chase and threat, on jobs the grid changed
  under); and forced budgets (`Sim::test_budget`: 1 everywhere, a crawling
  flee scan, erratic 0 / 1 / small / 3×) equal to the default budget and
  the eager reference, with pauses counted in every stage (chase, threat,
  flee seed scan, flee).
- **Tried and dropped:** a lazy chase field (zombies settle it up to their
  own cell): civilians are everywhere, so it still settles almost the whole
  map, just inside the zombie phase. Coarser cells were not needed.
- **WASM inner loop:** the Dijkstra visits directions with a fixed 8-step
  loop in WASM (25% faster in V8) and with bit scanning natively (10%
  faster there). Same order, same results.
- **Measurements, tick p95 in ms (before → after T1), WASM under Node:**

  | Level | 20k | 50k | 100k | 150k |
  |---|---|---|---|---|
  | grid 1.1 km | – | – | 50.7 → 34.2 | – |
  | grid 1.3 km | 53.3 → 23.7 | 62.5 → 28.4 | 69.8 → 38.6 | 81.0 → 46.9 |
  | grid 1.6 km | – | – | 88.4 → 49.0 | – |
  | Marais tiled 1.3 km | 74.4 → 30.1 | 74.8 → 35.6 | 86.1 → **45.7** | 93.1 → 56.4 |

  Native, same order: grid 1.3 km 45.7 / 52.4 / 58.2 / 68.4 → 18.5 / 23.4 /
  32.8 / 41.0; Marais tiled 73.8 / 78.2 / 79.4 / 90.3 → 23.5 / 28.2 / 36.2
  / 45.2. Fields p95 at 1.3 km went from ~43 (native) / ~52 (WASM) to ~16 /
  ~20 on the grid and ~20 / ~26 on the Marais. Full table (p50, p99, max,
  memory, setup): `reports/scale.md`. Memory at the caps: ~125 MB native
  (`Sim::memory_bytes`, double-buffered fields included), ~135 MB WASM
  linear memory; setup (`Sim::new` + start) ~0.4 s in WASM.
- **Why 1.3 km / 100k:** the heaviest case we have (real Paris geometry,
  68% walkable) stays at 45.7 ms p95 / 47 ms p99 in WASM, with ~10% left
  for the browser's own overhead. 150k misses there (56 ms): agent phases
  (separation, zombie steering) grow with the population while the field
  work is set by the area. 1.6 km fits 100k only on the synthetic grid
  (49 ms); with real geometry, ~45% more walkable cells, it would hold about
  50k, too few for "wave 8 is massive". 1.3 km is the middle of the
  1.1–1.6 km target (about 5.3 km² per match, ~15 matches for 75% of
  Paris).
- **Firefox runs our WASM ~6× slower** (p50 8.3 ms vs 1.4 ms Chromium and
  1.3 ms WebKit, Marais 5k agents, same hash). Measured on Playwright's
  Firefox 151 (build 1532, macOS arm64): same speed outside Playwright (the
  binary launched directly, so not Juggler), same with a non-SIMD build, no
  tier-up after 2,500 ticks, and with `javascript.options.wasm_baselinejit`
  off the page fails with "no WebAssembly compiler available". So this build
  has no optimizing wasm tier and runs everything in the baseline compiler.
  Nothing in our code can fix that; stock Firefox (with Ion) was not
  available on the host to compare. Wave-8 sizes are therefore not playable
  in that Firefox build.

## Match (T2, the 8-wave loop)

- **`Match` owns a `Sim`** (`sim-core/src/match_.rs`). The only ways to
  change it are `Match::apply(Action) -> Result<(), ActionError>` between
  ticks, `Match::step()`, and `add_buildings` (map data, not a player
  action). `Action` is serde-tagged JSON (`{"type":"place_tower",
  "building":3}`); coordinates are sim meters, like the existing `Sim`
  API. Accepted actions are logged as `(tick, action)` where `tick` counts
  every `step()` since creation (all phases, never reset by a retry); T4
  turns that log into run records. Refused actions are not logged.
- **The single-wave `Sim` API is unchanged** and keeps its tests. The match
  needs a few per-sim rules, added as fields whose defaults are neutral:
  `fatigue` (1.0), `loss_below` (1: lose at 0 civilians), `timeout` (true),
  `tower_budget` / `fence_budget_m` (from config). Multiplying by 1.0 gives
  the same floats, so **the fixture hash is unchanged (`0ea142296a5795a9`)**;
  spawning and outbreak seeding were split into helpers that draw the PRNG
  in exactly the old order.
- **Phases:** `Prep → Running → WaveWon | WaveLost`; `WaveWon → NextWave →`
  the next wave's `Prep`; winning wave 8 goes straight to `MatchWon` (no
  `WaveWon` first). `WaveLost` only allows `RetryWave` or `RestartMatch`
  (zombies are still on the map, so there is no "next wave" from a loss).
  Victory is checked before defeat, after the tick's stats, as in `Sim`.
  Defeat: civilians < `ceil(defeat_fraction × civilians at Start)` (the
  starting count is taken before the outbreak converts anyone). No timeout;
  `sim-headless match` has a `--max-wave-s` safety cap only.
- **Rings:** `match.ring_radius_m` (150, 300, 450, 600, 775, 950, 1125,
  1300 m; the last must equal `wave8_radius_m`, checked). On a level smaller
  than the wave-8 cap the core keeps its 150 m and the other rings are
  squeezed linearly up to the level radius (Marais, 400 m: 150, 183, 215,
  248, 286, 324, 362, 400 m), so every wave still reveals a ring.
  Rectangular synthetic levels use the bounds' centre and half their
  smaller side. Cells whose centre is outside the current disc are `WALL`,
  so fields, steering and placements never see them (fences there are
  clipped like on buildings; towers there are refused with `NotRevealed`,
  judged by building centroid).
- **The grid is sized from the final radius only**, never from the
  buildings, so its origin (and every sim coordinate) doesn't depend on
  which blocks happened to be loaded. Its margin past the final disc (or
  bounds) is `max(grid_margin_m, ring_band_m + cell_size_m)`, 54.8 m with
  the defaults (`Match::grid_margin_m`; second T2 review). With the 20 m
  `grid_margin_m` the grid ended inside the `ring_ready` band of the last
  rings: a block lying wholly past the grid edge covered no cell, so
  `ring_ready` did not wait for it, yet the reveal applied it when present
  (its buildings may reach the margin into the disc) and refused it with
  `AreaRevealed` when late, so a cell of the last ring was building or
  open ground depending on arrival time (tested: a block at x 430–680 m
  with a building reaching x = 381 m on a 400 m disc). Now every block a
  reveal applies holds a grid cell centre inside the band. Cost: the
  Marais grid (400 m) grows from about 421² to 456² cells (+17%), the
  wave-8 grid (1300 m) from 1.74M to 1.84M cells (+5%), the extra cells
  all walls. The match fixture changed on purpose to
  **`b0b7f9703b3cc1c0`** (grid size only: with the old margin the other
  fixes of that review leave it at `524027b630e0338f`). Single-wave
  `Sim` grids keep `grid_margin_m`.
- **Reveal** happens when a wave's prep opens. The match keeps a `base`
  geometry per cell (walk / building / wall with all applied buildings);
  newly revealed cells take it (plus the level's own fences), older cells
  keep their kind (fences placed or broken stay as they are). Pockets walled
  off earlier are re-opened first, since a pocket cut by the ring edge may
  now connect; then every open region (fences counted as open) not
  connected to the cells open before this reveal is walled
  (`Grid::keep_regions_touching`). Wave 1 keeps its largest region. The
  anchors are the cells WALK before the reveal, not fences: walling turns
  WALK into WALL and leaves fences, so a level fence inside a walled pocket
  stayed FENCE, anchored the next reveal and reopened the pocket for good
  (second T2 review, tested with a fenced box pocket and a fence in a
  walled ring 2 outside a closed core). Fences of the played area still
  join it through the flood. Fences in a pocket are kept as fences, not
  walled: they are unreachable behind the walled cells, and if the pocket
  later connects to the played area the level fence is still there (a
  walled cell reopens as its base, WALK, which would erase it). Step
  masks are rebuilt. (T2 review: the rule used to be "keep the largest
  region" every wave, and a new ring with a larger open area not connected
  to the old one walled the whole territory already played: 0 walkable
  cells in the core, survivors stuck in walls. Now the played area is never
  walled; an unconnected part of a new ring is. Agents left on a cell that
  is not walkable go to the nearest walkable cell anywhere on the grid, no
  longer only within 32 cells. The Marais sweep, seeds 1–16, is unchanged
  row for row. The search, `Grid::nearest_walk_within`, walks only the
  perimeter of each square ring, clipped to the grid, and stops once a
  ring lies wholly outside it: O(cells) for a whole-grid search, also on
  a grid with no walkable cell; it scanned the full square per ring, which
  was cubic. Same result, tie order included: tested against the old scan
  on random grids.)
- **Buildings arrive in chunks** (`BuildingChunk { block_id, bounds,
  buildings }`, level-local meters). `add_buildings` works in any phase but
  refuses a chunk the revealed area already needed (below), a duplicate id,
  and (`BadChunk`, T2 review: `f32::clamp` panicked on them) bounds that are
  not finite, inverted or narrower than one cell on an axis, or a building
  with a non-finite coordinate or floor count; `new_streaming` checks its
  chunks the same way. Chunks are stored, not applied: each reveal applies,
  in block-id order, every stored chunk whose **bounds** come within the
  new radius + `block_margin_m` of the centre (Euclidean distance from the
  centre to the bounds box), and `add_buildings` refuses a chunk with
  `AreaRevealed` by the same test against the current radius. The
  buildings never enter that test (before the T2 review it used the bounds
  grown to the buildings): a building may stick out by the margin per axis,
  so margin × √2 at a block corner, and could make a block due that
  `ring_ready` didn't wait for. The part of such a building that reaches
  into rings revealed before its block is applied stays open ground, the
  same for any arrival order (tested), and is not the building's: only its
  cells in the new ring, later rings or past the last ring get `base`
  BUILDING, `grid.building` and count in `cell_count` (second T2 review:
  the open part used to count as building, tested). `Sim::building_at`
  still falls back to the polygon for points on no building cell, so it
  can name such a building on its open part; the match does not use it. Building indices therefore depend only on the chunks and
  the rings, never on arrival order or timing (tested: sorted, reversed,
  and staged arrival give the same per-wave hashes). `Match::new(level)`
  wraps a whole level as one chunk (id 0, infinite bounds).
- **`ring_ready(wave)`** (exact rule since the T2 review; the browser's map
  loader mirrors it): every grid cell whose centre `p` satisfies
  `|p − centre|² ≤ (r_k + block_margin_m + cell_size_m × SQRT_2)²` for some
  wave k ≤ `wave` (f32; `SQRT_2` is `std::f32::consts::SQRT_2`, no trig;
  `match_::ring_band_m`) is covered by a chunk, a cell being covered by a
  chunk when `min_x ≤ p.x < max_x` and `min_y ≤ p.y < max_y` (half-open, so
  blocks that tile the plane cover each cell once even when a shared edge
  runs through cell centres). Only cells of the grid count. Why the extra
  cell diagonal: a block is due at reveal k once its bounds come within
  `r_k + margin`, and a block at least one cell wide whose bounds come
  within that distance holds a cell centre within one cell diagonal of the
  nearest point, so it is always awaited before the reveal that would
  apply it, and so never refused afterwards. With `r_k + margin` alone, a
  block starting at x = 149.01 (r1 = 100, margin 50) held no cell centre in
  the band, was not awaited, was refused after the reveal, and
  `ring_ready(2)` never became true (tested, plus a sweep of sub-cell
  offsets on both sides of the band edge, straight out and at a diagonal,
  checking that a block wave 1 doesn't await is accepted after its reveal).
  The margin is needed: a block whose bounds stop short of a ring can still
  hold a building that reaches into it. Buildings sticking out of their
  block by more than the margin on either axis are refused
  (`BuildingOutsideBlock`). A loader fetching every block whose bounds meet
  the disc of radius `r_k + block_margin_m + cell_size_m × √2` (as the JS
  loader does, with 5 cm slack) always has what `ring_ready` needs; for an
  f32 tie exactly on the band edge it should fetch a little beyond, never
  less. Contract for T6: blocks tile the plane without
  overlapping and each building is in exactly one block. `NextWave` is
  refused with `RingNotLoaded` until the next ring is ready;
  `new_streaming` refuses to start without wave 1's ring.
- **Population:** agent arrays always have `max_population` slots (100k),
  whatever the level, so a streamed match and a fully loaded one hash the
  same; slots not in play are `ABSENT` (state 4, the reserved render
  state). `Sim::n` is the number of slots in play and every per-agent loop
  stops there; the hash covers all slots (absent ones are constant).
  Newcomers of wave k come from the applied buildings whose centroid is in
  ring k: `round(Σ weight × population_multiplier)` (weight = area × floors
  × density by kind, as before), capped by the free slots, split by largest
  remainder and placed from the `SPAWN` stream on walkable cells of the new
  disc. Survivors stay where they are. Corpses keep their slots for the
  whole match (as in T1's definition of `max_population`).
- **`population_multiplier` 0.5** (lowered to 0.3 in T3, see "Cards"): the 1.3 km tiled Marais then holds
  92,303 agents at wave 8 (1,266 in the core), under the 100k cap with room
  for denser places. The committed Marais (400 m) holds about 10.4k over
  the match. Difficulty (T7) scales `MatchSetup::population_multiplier`.
- **Prep is cosmetic, as before:** (the browser no longer steps prep at all
  since T5, see "Browser match (T5)") civilians wander from their own stream
  (`PREP_WANDER`), and Start puts everyone back where the prep began,
  zeroes velocities and reseeds `WANDER`. Kill flashes are cleared when a
  prep opens. So how long the player stays in prep never changes the game.
- **Fatigue:** `match.fatigue_curve`, `[seconds, factor]` points, linear in
  between (f32, no trig), flat outside; set on the sim before every running
  tick from the wave tick. It multiplies the civilians' wander and flee
  speeds only. Default: 1.0 for the first minute, 0.75 at 3 min, 0.5 at
  6 min, 0.35 from 10 min on.
- **Outbreaks** (wave 1 reduced and squeezed-ring scaling added in T3,
  see "Cards"): per-wave `outbreak_clusters` (2, 2, 3, 3, 4, 5, 6, 10),
  `inner_outbreaks` (0, 0, 0, 0, 1, 1, 2, 3), `outbreak_radius_m` and
  `outbreak_min_per_cluster` (5 to 12). Wave 1 draws among all civilians;
  later waves first draw the inner seeds among civilians inside the previous
  radius, then the rest among civilians in the new ring (an empty new ring
  falls back to anywhere). The 150 m separation applies across both groups,
  with the old fallback after 5,000 tries. Seed positions are kept
  (`outbreak_sites`, hidden information for tests and debug views).
- **Temporary tools until T3 (removed in T3: `PlaceTower`, `PlaceFence`
  and `Undo` are gone, cards replace them):** each prep grants `tower_budget` towers and
  `fence_budget_m` meters on top of what is placed; unused budget is lost.
  `Undo` only takes back this prep's placements. Placements persist; broken
  fence cells stay walkable.
- **Retries:** one snapshot, taken when the current wave's prep opens. It
  leaves out the scratch buffers (fields and their back buffers, Dijkstra
  queues, spatial hash, separation, fence damage), which Start recomputes
  in full, so it is about 25 MB at the caps instead of a second ~125 MB.
  `RetryWave` (any phase except `MatchWon`) restores it and keeps the live
  scratch buffers. `RestartMatch` rebuilds wave 0 from the level shell and
  the stored chunks (no re-fetch) and reveals wave 1 again. Both count in
  `retries` (and `restarts` for the latter); neither is part of the state
  hash, so a retry lands on exactly the prep's hash (tested). The retried
  attempt's `WaveResult` is dropped; results keep the latest attempt of
  each wave.
- **RNG streams:** `Pcg32::new(match seed, ("matc" << 24) | (system << 8) |
  wave)` with fixed system ids: `SPAWN` 1, `OUTBREAK` 2, `WANDER` 3,
  `PREP_WANDER` 4, `DECK` 5 and `CARD_EFFECTS` 6 (reserved for T3). A
  stream is re-created whenever its wave starts, so a retry or a restart
  replays the same newcomers, outbreak and wander.
- **`Match::state_hash`** = FNV-1a over the sim's hash, wave, phase, agents
  in play and applied block ids (more since T3 and the T2 review, below). `WaveResult` stores it at prep start and
  after the tick that ended the wave. A second fixture, two waves of a
  Marais match (`fixture::compute_match_fixture_hash`), hashes
  `4909c13c5beea4e9` natively and in WASM under Node (tested both sides).
  (T3 changed it on purpose to `e1061f2da92f6c9f`, see "Cards"; the T2
  review changed it on purpose to `524027b630e0338f`, below.)
- **What the match hash covers (T2 review).** It left out state that
  changes the rest of a running wave, so two matches with equal hashes
  could diverge (equal hashes, different defeat line: one tick later one
  was Running, the other WaveLost). It now also eats
  `Sim::wave_state_hash`: the sim RNG (wander), `n`, `loss_below`, the
  `fatigue` bits, `timeout`, every `Stats` counter and `spawn_x`/`spawn_y`
  of the agents in play; and, only while the wave runs (in prep Start
  recomputes every field; an ended wave never steps), the published chase
  and flee fields, the threat field clamped to `threat_limit + 1` (higher
  values are never read exactly and the lazy job leaves them unfinished),
  and for each pending field job its seeds and the cells broken since it
  started. A job's result depends only on its seeds and the grid of its
  start tick, which is the live grid with those cells put back to fence, so
  this is exact without hashing the half-built back buffers, the Dijkstra
  queues or the frozen grid copies. Those depend on the work budget and on
  `eager_fields` and the hash must not (tested: per-tick match hashes are
  equal for lazy, eager and odd budgets with fences breaking under jobs in
  flight). The match itself adds `wave_start_civilians`, the newcomers,
  the counters taken at Start and the results so far (without their
  hashes). Left out: the spatial hash, separation and fence-damage scratch
  (rebuilt every tick), `step_mul`, the single-wave tool budgets and
  placements, spawn counts and weights, outbreak sites (debug only), the
  prep snapshot, timings and test counters. `Sim::state_hash` is
  unchanged, so the single-wave fixture (`0ea142296a5795a9`, checked in
  every browser) and the break fixture (`948428b482f65852`) hold; the match
  fixture changed on purpose to **`524027b630e0338f`** (native = WASM under
  Node). Bulk arrays in `wave_state_hash` are mixed one u64 word per step
  (a bijection per word, so a single-word change always shows). Cost at
  wave-8 size (100k agents, 1.75M cells, native M1 Pro): `Sim::state_hash`
  14.7 ms + `wave_state_hash` 9.3 ms, so ~24 ms per `Match::state_hash`
  (was ~15 ms). It runs twice per wave in a game; T4's divergence search
  calls it per tick only while bisecting a replay.
- **`sim-headless match`** (T2 version; since T3 it plays the starter
  deck) plays with 32 towers per wave (`--tower-budget`;
  the config keeps today's 8): with 8, wave 1 already ends at the 15% line
  on the Marais, as every single-wave scenario in the report already ended
  at 0% survival. Up to 3 retries per lost wave, each with a different
  tower choice (newest ring largest at 50 m or 80 m spacing, largest
  anywhere, nearest the centre). Seed 2 clears all 8 waves (6 retries);
  seeds 1 and 3 lose wave 7. Balance is left to the cards (T3). The
  squeezed Marais rings also keep the full wave-8 outbreak counts in much
  less area.
- **Perf re-check at the caps (native, M1 Pro, single thread):**
  `sim-headless match --level marais-tiled:1300 --seed 1 --fast-forward-to
  8 --max-wave-s 150`, so waves 1–7 are won instantly and wave 8 runs for
  real with 92,303 agents, 10 outbreak clusters and 256 towers for
  3,000 ticks: tick **p50 17.1 ms, p95 32.3 ms**, max 56.7 ms (one tick),
  memory ~159 MB including the prep snapshot. T1 measured 36.2 ms native
  p95 for 100k with no defence on the same level; with T1's WASM/native
  ratio there (1.26) that puts WASM around 41 ms p95, under the 50 ms
  target. It is an estimate: the WASM match bindings come in T5. All seven
  reveals and Starts together took under 1 s.

## Cards (T3)

- **Data:** `cards.json` at the repo root, embedded in `sim-core` like the
  config (`CardDb::default_cards()`; the headless CLI reads the file at run
  time and `ZT_CARDS` / `ZT_CONFIG` swap either file for balance sweeps).
  It holds the cards, the deck rules and the starter decks. Each card has
  an id, name, rarity, kind, supply cost, text and one effect, tagged by
  `type`:
  - `fence {length_m, cell_hp}`: a polyline of at most `length_m` placed
    meters (clipped at buildings as before).
  - `garrison {buildings, weapon}`: up to N distinct revealed buildings.
  - `unit {delay_s, scatter_m, follows_path, speed_m_s, weapon}`: a shooter
    with no building, at a point or along a polyline.
  - `strike {delay_s, radius_m, damage, pulses, interval_s}`: area damage.

  A weapon is `{range_m, min_range_m, damage, fire_rate, splash_m}`.
  Loading checks unique ids, that the kind matches the effect
  (fence = fortification, garrison = armament, unit/strike = tactical),
  sane numbers and that every starter deck is legal.
- **v1 cards** (cost, numbers):
  - Fortifications: Light fence (common, 2, 400 m, 300 hp per cell, i.e.
    today's fence), Barbed wire (common, 1, 200 m, 120 hp), Heavy stockade
    (uncommon, 3, 100 m, 2,400 hp: 240 zombie-seconds per cell), Concrete
    barriers (rare, 4, 300 m, 1,800 hp).
  - Armaments: Rifles (common, 3, 3 buildings, 40 m, 34 dmg, 2/s: today's
    tower), Hunting rifles (common, 2, 2 buildings, 55 m, 50 dmg, 1/s),
    Militia (common, 2, 4 buildings, 25 m, 34 dmg, 1/s), Machine-gun nest
    (uncommon, 3, 1 building, 35 m, 25 dmg, 8/s), Mortar (uncommon, 4, 2
    buildings, 90 m, minimum 20 m, 60 dmg, 0.5/s, 8 m splash), Sniper nest
    (rare, 3, 1 building, 120 m, 100 dmg, 0.67/s).
  - Tactical: Grenades (common, 1, 8 m, 100 dmg after 1 s), Paratrooper
    (uncommon, 2, lands within 15 m of the point after 10 s, assault rifle
    30 m, 34 dmg, 5/s), Napalm (rare, 4, 20 m, 25 dmg per second for 12 s
    after 3 s), Airstrike (legendary, 6, 40 m, 1,000 dmg after 5 s),
    Armored convoy (legendary, 6, drives a polyline at 5 m/s after 5 s,
    heavy machine gun 40 m, 34 dmg, 8/s).
- **Starter deck "Civil Defence Issue"** (`civil_defence_issue`): Rifles ×3,
  Hunting rifles ×3, Militia ×3, Light fence ×2, Barbed wire, Grenades,
  Machine-gun nest ×2, Mortar ×2, Heavy stockade ×2, Paratrooper.
  That is 13 armaments, 5 fortifications and 2 tactical cards. Militia was
  added in the balance pass: the first version averaged ~1 building per
  card (~5 towers per hand), and wave 1 needs about 9–12 spread towers.
- **Deck rules** (`deck_rules` in `cards.json`): exactly 20 cards; at most
  3 / 2 / 1 / 1 copies of a common / uncommon / rare / legendary; at most 2
  legendaries. `validate_deck` returns every problem (`WrongSize`,
  `UnknownCard`, `TooManyCopies`, `TooManyLegendaries`), in a fixed order,
  each with a readable `Display`. `Match::new` refuses an illegal deck
  (`MatchError::InvalidDeck`).
- **The deck is a match input:** `MatchSetup { seed, population_multiplier,
  deck }`, card ids in the order given (`MatchSetup::new` uses the starter
  deck). `Match::new_with_cards` / `new_streaming_with_cards` take another
  card list (tests use relaxed copy limits); `new` / `new_streaming` use
  the embedded one. `CardDb::content_hash` is there for T4's run record.
- **Hand, deck, discard:** at wave 1's prep the deck is shuffled
  (Fisher-Yates) from the `DECK` stream of wave 1. Every prep re-creates
  the stream for its wave (`stream(DECK, k)`), so a retry redraws exactly
  the same. Each prep then:
  1. gets its supply income;
  2. keeps up to `hand_keep` (2) unplayed cards and discards the rest in
     hand order. If `KeepCards` was applied since the last prep opened
     (`keep_chosen`, reset at every prep and by a mulligan, whose new hand
     carries no marks; before that fix a keep choice survived the mulligan
     and kept nothing, T3 review), the marked cards stay: an empty
     list is a choice and keeps nothing, and the last choice counts.
     Without a choice, the first two in hand order stay;
  3. draws `hand_draw` (5) on top, so a hand holds up to 7.

  The draw pile is a stack. When it is empty at a draw, the whole discard
  becomes the deck and is shuffled from the current prep's stream (counted
  in `reshuffles`). Played cards go to the discard right away, and their
  structures stay on the map.
- **Mulligan:** prep only, once per wave, only before any card is played
  this prep, costs `mulligan_cost` (1). The hand is set aside, the same
  number of cards is drawn (with the usual reshuffle of the discard,
  from the current prep's `DECK` stream and counted in `reshuffles`, if the
  deck runs out), and then the old hand goes to the bottom of the deck in
  hand order (no RNG), first card lowest. So an old card can only come
  back once every other card in the deck and discard has been drawn (with
  20 cards and a 7-card hand that never happens). Putting the cards at the
  bottom instead of discarding them keeps them in this pass of the deck;
  requiring "before any play" keeps the pull-down rule below simple.
  - The first version put the hand at the bottom and then drew. With an
    empty deck, which happens at every wave-4 prep with the starter deck
    (20 − 4 × 5 = 0), the same 7 cards came back and the supply was still
    paid (T3 review). When the deck holds at least the hand size, both
    orders draw the same cards, so the match fixture did not change.
- **Supply:** wave 1's prep grants `supply_start + supply_base_income`
  (8 + 6). A won wave k earns `supply_base_income + floor(civilians alive
  at the end / supply_civilians_per_point[k])`, with N = 150, 200, 250,
  300, 400, 500, 650, 800. It is paid when the next prep opens
  (`WaveResult::supply_earned`, `Match::supply_income()`). Lost waves and
  wave 8 earn nothing. Unspent supply carries over.
- **Actions** (`Action`, tagged `type`, snake_case):
  - `play_card {hand_index, target}`, where `target` is externally tagged:
    `{"buildings": [..]}`, `{"polyline": [[x, y], ..]}` or
    `{"point": [x, y]}`, in sim meters.
  - `mulligan`.
  - `keep_cards {hand_indices}`: Prep, Running or WaveWon.
  - `repair {fence_id}` and `pull_down {placement_id}`: prep only.

  Checks run in this order: card index, phase for the kind (fortification
  and armament in Prep, tactical in Running, so nothing on a result
  screen), supply, target kind, then the effect's own checks. A refused
  play changes nothing and is not logged.
- **Errors** (`ActionError`, tagged `error`):
  - `no_such_card`; `card_wrong_phase {card, kind, phase}`, whose message
    says "can only be played during prep / during a wave";
  - `not_enough_supply {need, have}`; `wrong_target {card, expected}`;
  - `too_many_buildings {card, max}`; `building_has_card {building}`
    (was `already_garrisoned`, see "Building size bands");
    `not_revealed {building}`;
  - `outside_revealed`: a point or route point outside the revealed disc;
  - `placement {reason}`: geometry, or a fence longer than its card, e.g.
    "fence is 512 m, Light fence allows 400 m";
  - `mulligan_used`, `mulligan_after_play`, `empty_hand`;
  - `too_many_kept {max}`, `duplicate_index`;
  - `no_such_structure`, `no_such_fence`, `nothing_to_repair`;
  - `wrong_phase` for non-card actions in the wrong phase.
- **Structures:** every fortification or armament play adds a `Structure
  {id, card, cost, wave, kind: fence {cells, cell_hp, length_m} | garrison
  {buildings}}`. Ids are never reused (the counter is part of the state, so
  a retry gives the same ids). A new fence over broken cells of an older
  fence takes those cells over, so each cell has one owner for repairs.
  The new fence records them in `taken_over` (`TakenCell {cell, from,
  index}`: the old owner and the cell's position in its list). Pulling the
  new fence down (in the same prep or later) gives each cell it still holds
  back to its old owner, if that fence still stands, at its old position
  and broken as it was (open ground, 0 hp), so the gap can be repaired
  again. Before this fix a same-prep undo left a permanent gap with no
  owner (T3 review). A cell can be taken over more than once (A, then B,
  then C): pulling a fence down re-points the other fences' `TakenCell`s
  that name it to its own `TakenCell` for that cell (the older owner and
  index), or drops them if it built the cell, then sorts that list by
  index so give-back stays in ascending order. So the cell always goes
  back to the newest fence still standing, whatever the pull-down order.
  Before this, pulling down B then C lost the cell for good (second T3
  review).
- **Repair:** costs `max(1, ceil(card cost × repair_cost_factor (0.5) ×
  damaged share))`. The damaged share is missing hp over full hp, and a
  broken cell counts as fully missing. Every cell goes back to full hp,
  and broken cells become fence again (agents on them are pushed off).
- **Pull down:** for a structure placed during this prep, the full cost
  comes back and the card returns to the hand (taken back from the discard;
  it is an undo, replacing T2's `Undo`). For an older structure the refund
  is `floor(cost × pull_down_refund (0.5) × condition)`, with condition =
  hp left / full hp for fences and 1 for garrisons, and the card stays in
  the discard. Fence cells become open ground; garrisons lose their
  towers.
- **Card effects in the sim:**
  - `Tower` now carries its `Weapon` (range, minimum range, damage, period,
    splash), plus `active_from` (the sim tick it starts acting), an
    optional `path` and a speed. A unit is a tower whose building is
    `NO_BUILDING`.
  - Targeting is the same nearest-zombie search with a minimum distance.
    A minimum of 0 accepts every `d² >= 0`, so the plain towers give the
    same floats as before.
  - Splash hits every zombie within `splash_m` of the target's hash-time
    position (where the targeting scan found it, not where it moved in
    this tick's integrate). It uses the spatial hash (bucket order,
    hash-time positions), so the target is always among the hits. (The
    first version centred on the current position and added the target by
    hand; T3 review.)
  - Strikes are `Sim::effects` (`AreaEffect`), pulsed in the towers phase
    after the towers.
  - Delays count from the play: an action applied before tick t with a
    10 s delay acts from tick t + 200, so 200 steps with no shot and a
    shot on the 201st (tested).
  - The paratrooper's landing spot is the point plus an offset drawn
    uniformly in the scatter disc (rejection sampling, at most 16 tries,
    no trig) from the `CARD_EFFECTS` stream of the wave. That stream is
    re-created at Start, so a retry lands it in the same place. The spot
    is moved to the nearest open cell if it is on a building.
  - The convoy starts at the route's first point and moves straight
    between points (it ignores buildings; a known simplification).
  - Units and strikes last one wave: they are removed when the next prep
    opens.
  - Units are not bitten and do not block. (Soldiers are now bitten:
    see "Soldiers".)
- **Single-wave `Sim` unchanged:** `place_tower` builds the tower from
  `Config::tower_weapon()` (the config values), `place_fence` is
  `fence_preview` + `build_fence_cells` with the same float operations,
  and the new tower fields and effects are not in `Sim::state_hash`.
  **The single-wave fixture stays `0ea142296a5795a9`** (native, WASM and
  the three browsers). `tower_budget` / `fence_budget_m` remain for the
  single-wave prototype only.
- **`Match::state_hash`** now also covers every shooter's position, weapon,
  activation tick, kills and route, the strikes, and the card state:
  supply, hand (ids and keep marks), deck order, discard, both RNG
  positions, the mulligan flag, the keep choice, play counters, income,
  reshuffles and the structures (with taken-over cells). A test changes
  each piece of card state alone (`Match::debug_edit_cards`, hidden) and
  checks the hash changes.
  - The keep choice shares the mulligan flag's byte (bit 1), and the
    taken-over cells follow a fence's cells after a `u32::MAX` marker
    (never a cell index), only when there are some. Both add nothing when
    unset, so runs without them hash as before.
- **Fence input limits** (T3 review, a guard for the server-side replay
  verifier): `Sim::fence_preview` (cards, `fence_length_m` and the
  single-wave `place_fence`) refuses a point off the map (outside `[0, w ×
  cell] × [0, h × cell]`, "fence points must be on the map") and a polyline
  longer than `MAX_FENCE_DRAWN_M` (10 km) as drawn, before rasterizing. That
  is far above any card (400 m placed) even when most of the line is
  clipped. `rasterize_polyline` removes repeated cells with a sort
  (first occurrence kept, so the cell order is unchanged) instead of an
  O(n²) `contains`. Previously `[1e12, y]` walked ~5e11 off-map cells and
  `1e30` overflowed the i64 Bresenham. Both are now refused in microseconds
  (tested under 10 ms). Points outside the revealed disc are still
  accepted and clipped, since cells outside it are walls.
- **Match fixture changed on purpose:** `4909c13c5beea4e9` →
  **`e1061f2da92f6c9f`** (native = WASM under Node, tested). The T3
  review fixes leave it unchanged: its only mulligan has 10 cards in the
  deck, it never uses `KeepCards` or a takeover, and the mortar's
  hash-time splash centre does not change its run. The fixture
  now plays cards: every playable prep card via
  `fixture::fixture_prep_plays`, a tactical card at tick 20 of wave 1, and
  a mulligan in wave 2. It also runs on the T3 defaults (population,
  wave-1 outbreak, supply).
- **Defeat line rounding fix:** `ceil(defeat_fraction × start)` is now
  computed with a 1e-3 tolerance. f32 0.15 is slightly above 0.15, so
  15% of 760 came out as 115 instead of 114. The f32 error is at most
  ~0.006 at 100k civilians, and decimal fractions times an integer have a
  fractional part of at least 0.05, so the tolerance never hides a real
  rounding.
- **Outbreaks on squeezed rings:** on a level smaller than the wave-8 cap
  the rings are squeezed (T2), and outbreak counts now scale with the disc
  area. Wave k gets `max(1, round(clusters[k] × (r_k / r_config_k)²))`
  clusters, and inner clusters likewise (at most the total), so outbreaks
  per km² match the full-size match. A level at least 1.3 km keeps the
  config counts (tested). The Marais (400 m) gets 1 cluster in every
  wave: wave 1's core is full size and its config count is 1. Cluster
  size is not scaled. `Match::outbreak_count(wave)` exposes the result.
- **Balance pass (first pass, Marais, `sim-headless match`, 3 retries per
  lost wave):**
  - Defaults changed: `population_multiplier` 0.5 → **0.3**; wave 1
    outbreak 2 clusters × (8 m, min 5) → **1 cluster × (2 m, min 3)**;
    `supply_start` 4 → **8**; Militia added to the starter deck (see
    above).
  - Tried (seeds 1–6 or 1–8, retries 0 unless noted):

    | variant | cleared 8 waves | wave 1 first try |
    |---|---|---|
    | first card set, T2 outbreak, multiplier 0.5 | 2/6 | 2/6 |
    | + 1 cluster in wave 1 | 2/6 | 2/6 |
    | + wave 1 cluster 4 m, min 3 | 4/8 | 4/8 |
    | + `supply_start` 10, coverage-greedy tower picks | 5/8 | 5/8 |
    | multiplier 0.3, `supply_start` 8 (A, retries 3) | 8/8 | 6/8 |
    | same on seeds 9–16 | 4/8 | 4/8 |
    | multiplier 0.35 (B, retries 3) | 6/8 | 6/8 |

    Once wave 1 is held, the later Marais waves are easy with
    area-scaled outbreaks.
  - A wave-1 probe with N spread rifle towers and no cards needed ~16–24
    towers against the T2 outbreak at multiplier 0.5. Against 1 × 3
    zombies at 0.3 it needed 9–12.
  - **Final (committed defaults), seeds 1–16, 3 retries per lost wave:
    13/16 clear all 8 waves, wave 1 held on the first try in 12/16.**
    Retries per seed: 0, 0, 0, 0, 0, 0, 1, 3 (fails wave 2), 0, 0, 3
    (fails wave 1), 0, 0, 4 (clears), 0, 3 (fails wave 1). Seed 1 clears
    with no retry (a test checks it). A retry replays the same draws, so
    a wave-1 hand that can't hold stays lost unless the player
    mulligans; the script only mulligans a hand with no armament.
    Rerun after the T3 review fixes (mulligan order, keep choice, splash
    centre): the same 13/16 and 12/16, with the same retries per seed.
    Rerun after the T2 review fixes (pockets walled by connection to the
    played area): every wave row of seeds 1–16 identical (13/16, 12/16).
  - Tactical cards barely change the scripted results. With
    `--no-tactical`, seeds 1–16 still give 13/16 and 12/16; only seed 5
    needs 2 retries instead of 0. The script plays them late, on the
    densest visible group.
  - One run on the full-size tiled Marais (1300 m, seed 1): waves 1–2
    won, wave 3 (3 full-size clusters at 450 m) still running at the
    240 s cap with 49% saved. Full-size levels are harder than the Marais
    with the starter deck; tune them with difficulty (T7).
  - With 0.3 the tiled 1.3 km Marais holds about 55k agents at wave 8
    (0.6 × T2's 92k), more headroom under the 100k cap.
- **Script for `sim-headless match`** (`sim_core::bot::DefenceBot`,
  moved from `matchcmd.rs` so golden-game runners share it):
  - In prep: mulligan if the hand has no armament; armaments on
    buildings chosen greedily for coverage (the revealed building farthest
    from every shooter and from the edge; odd retries use T2's
    "largest" variants); fences as arcs of a circle 4 m inside the
    previous ring (wave 1: 60% of the core), grown in 2° steps while the
    placed length fits the card; tactical cards kept.
  - While running: every 2 s, a tactical card at the mean position of the
    20 m square with the most zombies.
  - After a loss: retry (up to `--retries`) with the next attempt, which
    shifts the building choice and starts the fence arcs 0.37 rad further.
  - The script only produces actions, so its trig is not part of the sim.
    It lives in sim-core anyway (no wall clock, no randomness), with a
    native = WASM test on its prep (`bot_prep_hash.json`, attempts 0–3)
    that pins `cos`/`sin` agreeing on its angles. Moving it changed no
    output: same rows, hashes and run record for the same flags.

### Building size bands

- **Four bands by ground area** (`match.building_band_area_m2`, the
  polygon area `BuildingInfo::area_m2`, floors ignored): small below
  100 m², medium from 100, large from 300, landmark from 1,000. On the
  Marais that puts about 27% small, 49% medium, 21% large, 3% landmark
  (quartiles 91 / 172 / 293 m², 95th percentile 770 m²). A threshold
  belongs to the band above it.
- **Scale by band** (`match.building_band_scale`, ×0.75 / ×1 / ×1.25 /
  ×1.5). Garrisons scale their weapon's `range_m` only: a mortar's
  minimum range, damage, fire rate and splash stay the card's. The scaled
  range is the tower's own, so the reach outlines the browser draws show
  it with no extra code (circles until "Garrison reach").
- **One card per building.** A building card on a building that already
  holds one is refused with `building_has_card {building}`, "that
  building already holds a card", checked against the card structures
  (`Match::structure_of_building`), not the towers. It replaces
  `already_garrisoned`: a garrison is today's only building card, the
  rule is the card's.
- **The browser shows the band** on hover (deck.gl tooltip on the
  pickable `buildings` layer: "large building · garrison range ×1.25", or
  "large building · range 50 m" while a garrison card is selected) and,
  for the picked buildings, in the targeting hint ("(2/3: small, large)").
  `WasmMatch::building_info` grows to 8 numbers a building (band, scale):
  the band comes from the core, the browser only names it.
- **The ring's building comes from the core, not deck.gl's hover.** A
  building card's targeting ring takes the scale of the building at the
  selection's `hover` point, asked with the same `pick` query a click
  uses (an answer for an older point is dropped). deck.gl picks hovers a
  frame after the pointer event, on what it last drew: right after a pan
  it could find nothing and, with no later pointer move, leave the ring
  at ×1 (a race that made the targeting ring test flaky). The tooltip
  stays on deck.gl's hover.
- **Rules version 3.** Scaled ranges change the play and the config
  hash, so `SIM_RULES_VERSION` is 3 (on top of the card keywords' 2) and
  the golden record is regenerated (`GOLDEN_HASHES` entry: final
  `01385d9c5a5418b3`, config `0acbc07c34398642`); records of earlier
  versions no longer verify. Fixtures
  moved: `match_hash.json`, `bot_prep_hash.json`; the starter-deck script
  plays [5, 5, 5, 3, 4, 4, 3, 3] cards per wave (was [5, 5, 4, 3, 3, 3, 4,
  3]); the golden record's wave 1 ends with 616 civilians (was 627). The
  bot test's seed 8 still loses wave 2, but that wave now outlasts 6,000
  ticks, so its cap is 12,000. The full-match browser test moves from
  seed 2 to seed 1: seed 2's scenario no longer damages a fence, so it
  has no repair to click; seed 1 has the pull-down and repairs (23,337
  ticks, 9 attempts, under `node e2e/bot-check.mts 1`), checked among
  seeds 1–6.

### Checkpoint gates

- **A gate is a cell kind** (`GATE` in `grid.rs`), not a fence flag:
  civilians enter it (flee field, step masks, `integrate`), zombies treat
  it as a fence cell (chase and threat fields charge `fence_path_cost`,
  they stop and claw at it, `fence_hp` holds its hp, at 0 hp it breaks to
  open ground through `break_fence_cell` and counts in
  `fence_cells_broken`). For the flee field a gate is open ground: its
  cells are flee seeds like `WALK` cells, so the lazy zone scan and the
  eager reference agree. A zombie standing in a gate (a person who
  turned there) may move within that cell to leave it.
- **Soldiers pass gates like civilians** (`integrate` lets every
  `is_prey` agent, civilians and soldiers, into a gate). A soldier hunts
  down the threat field through the flee step mask, which already treats
  a gate as open ground; blocking soldiers there would leave one pushing
  against a gate its route goes through. A checkpoint lets people through,
  soldiers are people. An infected soldier is not let in, like an
  infected civilian.
- **Water and junk:** a gate goes only on `FENCE` cells, and fences never
  lie on water (`fence_preview` refuses the crossing), so a gate is never
  on water. Quarantine junk goes only on `WALK` cells, so a zone laid
  across a gate leaves the gate bare, and a gate placed on a fence finds
  no junk there. A broken gate cell is open ground a later zone may cover;
  repairing it then keeps the flag, as a repaired fence cell does (a cell
  costs zombies `fence_path_cost` once either way).
- **Card:** Checkpoint (common, 1, `gate {gates: 2, width_m: 4, cell_hp:
  600}`, fortification) targets `points` (new `Target::Points`, up to
  `gates` points). Each gate is every intact fence cell (level or card
  fence) whose centre is within `width_m / 2` of its point: 2 to 3 cells
  on a straight fence, enough for a staircase (diagonal) fence to stay
  passable. A point with no such cell is refused ("a gate goes on a
  fence"), and so is a gate on a gate. The 600 hp is per cell, as fences
  count it: a zombie breaks a gate cell like a fence cell.
- **A gate is a fence structure** (`StructureKind::Fence` with `gate:
  true`, omitted from the JSON and hashed with tag 3 instead of 1 only for
  gates, so older hashes hold): repair (back to `GATE` at full hp, broken
  cells too), pull-down refunds, damage share and the click to inspect all
  reuse the fence's. Its cells are taken over from the fences that held
  them (`TakenCell`, as a fence over a broken cell does), so the fence's
  repair cost no longer counts them. A pulled-down gate gives them back to
  that fence as broken cells (to repair); on a level fence they stay open
  ground. Zombies still pick their crossing by path cost alone, so they
  may claw at the fence beside a gate rather than the gate itself.
- **Browser:** `WasmMatch::fences` grows to 4 numbers a cell (gate 0/1);
  gates get their own amber `gates` layer (fences stay near-black), red as
  they wear. A checkpoint is placed with one click per gate on a fence
  (checked against the drawn fence cells first, the core checks again),
  played at the last one or with Place.
- **Rules version 8** (on top of the quarantine zone's 7). The new card
  changes the cards hash, so `SIM_RULES_VERSION` is 8 with its
  `GOLDEN_HASHES` entry and the regenerated golden record: only its cards
  hash moved (`745d04a51c232de4`); its final hash (`f513fbec30081b95`,
  still 7 repairs), the fixtures and every run without a gate are
  unchanged (no gate, no new code path: `integrate` only looks at the
  agent's own cell for a gate cell). `GATE` is cell kind 5 (water took 4).
  The starter deck is unchanged; the browser scenario keeps seed 1 (5
  repairs, 19,185 ticks under `node e2e/bot-check.mts 1`).

## Player tools

- **Fences are clipped at buildings.** Cells of the drawn line that fall on
  buildings or the map edge are simply not placed, so a line dragged from
  wall to wall seals a street. (Refusing the whole fence made sealing streets
  in Paris nearly impossible.) A line entirely on buildings is refused.
- **Fence cost** is the polyline's geometric length (min one cell) times the
  share of its cells actually placed. Cells that are already fences are
  reused.
- **Undo** is a placement history in the core (towers and fences in one
  stack). Clear undoes everything.
- **Garrison targeting** reaches from the building's walls (was its
  polygon centroid; see "Garrison reach"). There is no line-of-sight check
  (spec: known simplification, listed in the report).

## Headless harness

- **S2 towers:** "the 8 largest buildings nearest the centre" is read as the
  8 largest by footprint among the 24 buildings whose centroids are nearest
  the level centre.
- **S3 population:** 20k agents can't fit in a 40 × 40 m compound, so S3 uses
  400 civilians on random interior cells and 100 zombies on random cells at
  least 8 m outside the ring. Outbreak clusters are not used.
- **Time to 50% / 90% lost** counts Infected as lost (civilians remaining ≤
  50% / 10% of the initial count).
- **Scenario runs execute in parallel** (one sim per thread). Benchmarks
  are single-threaded and run one at a time.
- **WASM benchmark:** `tools/wasm-bench.mjs` loads the Node build of
  `sim-wasm` and runs the same level, seed and tick count. Phase timing in
  WASM uses `performance.now()`.
- **Test results in the report** come from running `cargo test --release
  --workspace` and `wasm-pack test --node` and parsing libtest's output.
- **Report charts** are hand-written SVG with an inline hover tooltip, using
  the game's own colours for civilians, infected and zombies. The phase chart
  shows 5-tick means; the tables keep the exact max.
- **Environment:** the report names the host CPU (passed in by `dev.sh` as
  `HOST_CPU`) and what the container sees, because benchmarks run in Docker's
  Linux VM.

## Browser

- **Triple buffering instead of double.** The main thread interpolates
  between the two latest ticks, so it reads two slots while the worker writes
  a third. With only two buffers the worker would overwrite the "previous"
  slot mid-read.
- **WASM memory is not shared** (that would need nightly `build-std` with
  atomics). The worker copies positions and render states from WASM memory
  into the SharedArrayBuffer after each step (about 1 MB at 100k agents).
- **Setup ticks run at 1×** regardless of the speed setting. Speed applies
  while running. (Single-wave prototype; since T5 prep is not stepped at
  all, see "Browser match (T5)".)
- **Commands** are applied by the worker between ticks. Since T5 they are
  queued and applied at the start of the worker's next loop turn, which is
  a tick boundary.
- **Replay same seed** (single-wave prototype, removed in T5) re-created the
  sim with the same level, population and seed and re-applied the placement
  history. The match has Retry wave / Restart match instead.
- **Debug heatmaps** are refreshed once per second while enabled.

## Production server

- **Node built-ins only, bundled** (`web/server/`, `node:http`,
  `node:sqlite`): no framework and no `node_modules` in the image. The
  server imports the profile code of `src/profile` as it is (extensionless
  imports, JSON imports, parameter properties), which Node's type stripping
  can't run, so `npm run build:server` bundles it with Vite's SSR build
  (no new dependency) into one `server-dist/main.js`; the web tests'
  tsconfig typechecks it.
- **Cache lifetimes:** everything under `/assets/` (Vite's hashed files,
  the WASM and the levels included) is `public, max-age=31536000,
  immutable`; everything else (the HTML) is `no-cache`, so a deploy shows
  on the next load. A missing `/assets/` file is a 404, never the HTML in
  its place (a page from an older deploy would parse it as JavaScript);
  any other unknown page path is the game's HTML. `/api/...` answers JSON.
- **COOP/COEP on every response**, the API's included: simpler than
  choosing, and harmless on JSON.
- **The image's build stages run on the build machine's platform**
  (`--platform=$BUILDPLATFORM`): the WASM and the site don't depend on it,
  so `make image` on an arm64 Mac builds without emulation whatever the
  target. Only the runtime stage is per platform.
- **No `.git` in the build context:** `make` and `deploy/deploy.sh` pass the commit as
  `ZT_GIT_HASH`, the variable sim-core's build script already reads.
- **The image's browser test is its own config** (`playwright.prod.config.ts`,
  `e2e/prod.spec.ts`, ignored by the main config): it builds and runs the
  image, which the browser suite should not wait for. It plays the
  scripted Marais match of `match.spec.ts` (seed 12) without the native
  verification, which that spec already does.
- **The outside services under the isolation headers** are checked by an
  opt-in test (`ZT_NETWORK=1`), since tests never hit the network
  otherwise. Run on 2026-12-08 against the image: OpenFreeMap tiles and
  fonts and a Nominatim search loaded in Chromium, Firefox and WebKit under
  `Cross-Origin-Embedder-Policy: require-corp`, and Firefox loaded a whole
  place's Overpass blocks. Overpass then went down (overpass-api.de
  refusing connections, overpass.private.coffee answering its own
  "runtime error"), so in Chromium and WebKit the check stopped at the
  blocks; there, a page fetch of overpass.private.coffee still read its
  answer (`Access-Control-Allow-Origin: *`). Every source answers CORS
  requests, so `credentialless` was not needed.
- **Deploys build on the VPS** (`deploy/deploy.sh`, from the repo's
  checkout there), not in CI or through a registry: the VPS has the cores
  and the build cache, and the logic lives in one script the workflow, `make
  deploy` or a shell on the VPS all run the same way. The workflow only
  SSHes in with a key whose `authorized_keys` entry forces that script, so
  the GitHub secret can do nothing else. A failed health check (the page
  over the container's own `fetch` within 60 s) only fails the run: a
  rollback is a revert on `main`, deployed the same way, so there is no
  image bookkeeping. No tests gate the deploy: what lands on `main` ships.
- **`deploy/compose.yml` has a fixed project name** (`zombie-td`), so the
  data volume keeps its name whatever folder it is in on the VPS.
- **Backups are a timer in the server** (`web/server/backup.ts`, on when
  `BACKUP_DIR` is set, as in the image), not a cron container: it backs
  up through the server's own connection with `node:sqlite`'s online
  backup, so writes go on during it, and the stack needs no second
  service or host cron. Every hour it takes the UTC day's backup if that
  file is missing (written as `.part`, then renamed), so a restart never
  skips or doubles a night; days before the last 14 are removed by the
  date in the name.

## Profile on the server

- **The server runs the profile service as it is**: each request opens a
  `LocalProfileService` on a `SqliteProfileBackend` for its account
  (`web/server/db.ts`), so the rules (payouts, crates, caps, tiers,
  coverage) are not rewritten. Opening per request costs one state read
  and keeps nothing per account in memory; two requests of one account at
  once are kept apart by the backend's revision check, as two tabs were.
- **Stored as the profile already is**: per account, one state document
  with its revision, match records and coverage cells, each as JSON. No
  normalisation. `commit` is one `BEGIN IMMEDIATE` transaction that checks
  and bumps the revision; `node:sqlite` is synchronous, so nothing
  interleaves with it. The same backend tests run on memory, IndexedDB and
  SQLite (`profile_backend.test.ts`).
- **Migrations are an array of SQL strings in `db.ts`**, entry i taking
  `PRAGMA user_version` from i to i + 1, each in its own transaction; a
  database newer than the server is refused at start-up. In code rather
  than in files, so the bundled server needs nothing beside it.
- **Anonymous accounts:** `POST /api/accounts` returns a random 256-bit
  token (base64url); only its SHA-256 is stored, so a leaked database
  holds no usable token. The browser keeps the token in `localStorage`
  (`ztd.token`). A stored token the server no longer knows (401) gets a new
  account instead of a profile that never opens.
- **Accounts on Better Auth's tables:** users, sessions and sign-in
  methods are Better Auth 1.7's SQLite tables, column for column (core,
  anonymous, username, passkey, twoFactor), written by our own code, not
  the library: `DATE` columns hold ISO-8601 text, booleans 0/1, ids text.
  A guest is a `"user"` with `isAnonymous = 1`, `name` "Guest" and email
  `<id>@guest.invalid`. The game tables keep their `account_id` column,
  now referencing `"user"`. The migration renames `accounts` to `"user"`
  first, so those foreign keys follow, then rebuilds it (SQLite's table
  rebuild): a migration can run with foreign keys off
  (`{ sql, foreignKeysOff: true }` in `MIGRATIONS`), checked with
  `foreign_key_check` before it commits. The other auth tables start empty.
- **Sessions:** each browser has its own `"session"` row; `POST
  /api/accounts` creates a guest and its first session, and every route
  finds its user through the bearer token's session. Unlike Better Auth,
  `session.token` holds the hex SHA-256 of the bearer token, never the
  token, so a leaked database still holds no usable token; each old
  account's token hash became a session, so every player stayed signed in
  and kept recovery codes work. A session lasts a year (365 days),
  sliding: used more than a day after its last renewal (`updatedAt`), its
  `expiresAt` moves to now + 1 year; past it, 401. `GET /api/me` answers
  the user (a guest: not registered, no display name, no sign-in methods)
  and its sessions (user agent, created, the current one marked; the IP is
  not stored). "Sign out" (`POST /api/me/sign-out`) ends this session and
  "Sign out everywhere" (`POST /api/me/sign-out-everywhere`) all of the
  user's; the browser then forgets the token and starts a fresh guest
  through `POST /api/accounts`, under its usual limit. A 401 from either
  route (the session already ended, from another browser or by expiry)
  counts as signed out: the token is forgotten all the same. A guest's recovery
  code is its session's token, so signing out makes it stop working: both
  buttons warn that the guest's progress is lost.
- **Passkeys are the default way to register** (`@simplewebauthn/server`
  and `@simplewebauthn/browser`, the auth work's one dependency, bundled
  into the server: `ssr.noExternal` in `vite.config.ts`, as the image has
  no `node_modules`). A guest picks a display name (prefilled
  `Survivor-<4 digits>`) and creates a passkey (`residentKey: required`,
  `userVerification: preferred`, `user.id` the user id, "none"
  attestation); the server stores it in `"passkey"` on the guest's own
  user and, in the same transaction, sets `displayUsername` (as typed),
  `username` (lowercased, `UNIQUE`: unique ignoring case) and `name`, and
  clears `isAnonymous`, so the user id, the profile and the sessions stay.
  A display name is 3 to 20 letters, digits, `_` and `-`; a taken or
  malformed one answers 400 `name_taken` / `bad_name`, checked when the
  options are asked for (before the browser's dialog) and again when the
  passkey is stored. A registered user renames itself with `POST /api/me
  { displayName }`, behind `requireRegistered` (403
  `registration_required` for a guest). Sign-in uses discoverable
  credentials (no username typed, also offered in the field's autofill,
  `mediation: "conditional"`) and answers a new session of the passkey's
  user and its display name; a guest left behind with progress is merged
  or kept apart, as the player chooses ("Merging a guest", below).
  `GET /api/me`'s `methods.passkeys` is the list (id, name, created,
  synced = backed up), renamed and removed through
  `/api/me/passkeys/<id>/{rename,remove}`; removing the user's last way to
  sign in (no other passkey, no `"account"` row) answers 400
  `last_method`. The relying-party ID is the page's host (the `Host`
  header, which Traefik keeps; the origin's scheme from
  `X-Forwarded-Proto`), so `zombies.racinet.net` in production and
  `localhost` in tests, with no setting.
- **Merging a guest, asked first:** signing in (with a passkey, a
  password or Google) on a browser whose guest has progress (any match, or any card
  beyond the starter deck: a saved deck alone is none) asks "Merge this
  guest's progress into *Name*?", **Merge** or **Keep apart**; without
  progress it just switches. The
  browser keeps the guest's token until the choice. Keep apart shows the
  guest's recovery code to copy, then switches ("Continue as *Name*"),
  the guest intact. Merge sends `POST /api/me/merge { guestToken }` under
  the account's token: refused (400 `bad_guest`, nothing changed) unless
  the token is a live session of another user that is a guest
  (`isAnonymous = 1`); then, in one transaction (`mergeGuest`, db.ts),
  the merged profile replaces the account's as one replace-all commit,
  the matches issued to the guest (so their stored runs and claims) and
  the blocks it uploaded become the account's, and the guest's user and
  profile rows are deleted, its sessions by cascade (its token answers
  401). An unclaimed match issued to the guest is then paid to the account,
  once; one the guest claimed is in the merged `claimedMatches`.
- **The merge rules** are one pure function on the two profiles,
  `mergeProfiles` (`src/profile/merge.ts`): the guest's non-starter cards,
  its tickets and its crates (opened ones too, so a moved card still names
  its crate) move over under new ids from the account's `nextSeq`, crates
  naming their cards' new ids; its starter cards stay behind, as the
  account has its own. Decks are copied under new ids, a guest starter
  card becoming an account starter card of the same card id not yet used
  in that deck (dropped when none is left: the deck is copied anyway and
  `checkDeck` flags it as usual). Matches, `claimedMatches` and
  `dailyKeys` are unioned (a match both have keeps the account's record);
  coverage keeps per cell the higher tier and per city of a cell the
  higher tier; achievements are unioned with the earliest date;
  `highestClearedTier` is the max, `hometownCrateClaimed` the or. The
  `daily` counts, the crate `rng`, the language and the profile id stay
  the account's: a guest's day never adds to today's caps.
- **Farming guard:** guests are free to create, so merging many of them
  would get around the daily caps. Every card merged in arrives with
  `tradeable: false`: fully playable, but it can never reach the market. A
  guest that registers itself (a passkey on its own user) keeps its cards
  as they are. Merges are also limited to 5 per user per hour
  (`LIMITS.mergesPerUser`, refusals counted).
- **Passkey challenges live in `"verification"`**, never in memory: each
  ceremony's options store `{ challenge, userId, displayName }` under
  `identifier` `passkey:<id>` for 5 minutes, and the browser sends the id
  back with its answer. Taking it deletes the row (`DELETE ... RETURNING`),
  so a challenge is used once, even when the answer is refused; an expired
  one is refused, and expired rows are swept when the next one is stored.
  A registration's challenge is bound to its user and is never a sign-in's.
  Every refused sign-in answers the same 400 `passkey_refused`, whatever
  failed (challenge, unknown credential, signature).
- **Email and password, the other way to register**: `POST
  /api/auth/password/set { email, password }` stores Better Auth's
  `"credential"` row in `"account"` (`accountId` the user id) and sets
  `"user".email` (trimmed, lowercased, `UNIQUE`: 400 `email_taken`;
  `emailVerified = 0`); a guest also gives its display name and is
  registered, as with a passkey, in the same transaction. Changing the
  password (or its email) asks for the current one (400
  `password_refused`, counted against the stored email's limit). A
  password is at least 10 characters, no other rule. `POST
  /api/auth/password/login` answers a new session and the display name,
  through the same Merge / Keep apart prompt as a passkey's sign-in
  ("Merging a guest"); a wrong password and an
  unknown email answer the same 400 `password_refused`, after the same
  scrypt (an unknown email runs it on a dummy hash). `POST
  /api/me/password/remove` refuses the last way to sign in (400
  `last_method`); the email stays the user's, so nobody else can take it,
  but `GET /api/me` only shows it while a password is set.
- **The email is only a sign-in name**: never verified, never mailed,
  never shown to other players, so there is no reset by email. A player
  who forgot its password signs in another way (a passkey or Google) and
  sets a new one; the Account section says so.
- **Password hashes are Better Auth's exact format** (`server/password.ts`,
  node's `crypto.scrypt`, no dependency): scrypt N=16384, r=16, p=1, a
  64-byte key, over the NFKC-normalised password, salted with a random
  16-byte salt written in hex (scrypt takes that hex string as the salt),
  stored as `salt:hexkey` and compared with `timingSafeEqual`, so a move
  to Better Auth keeps every password. A unit test checks it against a
  vector from Python's `hashlib.scrypt`.
- **Authenticator codes are a second factor on the password sign-in
  only** (`web/server/totp.ts`, routes in `api.ts`): a passkey is already
  two factors, and Google's sign-in is Google's, so neither asks. TOTP per
  RFC 6238 on `node:crypto`, no library: HMAC-SHA1, 6 digits, 30 s, one
  step of drift either side, a 20-byte secret in base32. `POST
  /api/auth/totp/setup` (a user with a password) writes an unverified
  `"twoFactor"` row and answers the secret and its `otpauth://` URI
  (issuer "Zombie TD", the display name as the account), which the Account
  section shows as a QR code (`uqr`'s `renderSVG`, MIT, no dependencies,
  as an `<img>` data URL so none of its markup enters the page), a link
  and the secret as text; `enable { code }`
  checks a first code, marks the row `verified`, sets
  `"user".twoFactorEnabled` and answers 10 backup codes (`xxxxx-xxxxx`,
  hex), shown once. Setting up again while on is refused (400
  `two_factor_on`), so a stolen session can't swap the secret.
  `/api/auth/password/login` then answers `{ twoFactorRequired: true }`
  (no session) to a right password without `otp`, and the browser asks for
  the code or a backup code and sends it with the email and password again
  (the delete-account re-sign-in asks with a prompt). A backup code
  counts wherever a code is asked (case and dash ignored) and is then
  removed from the list. Turning it off (`disable`) and regenerating the
  backup codes (`backup-codes`) need a current code too. Every code check
  shares one lockout: 5 wrong codes in a row (`LIMITS.twoFactorFails`) set
  `lockedUntil` 15 minutes ahead (`LIMITS.twoFactorLockMs`, 429
  `two_factor_locked`, even for a right code), in the row's
  `failedVerificationCount` and `lockedUntil`, so a restart keeps it; a
  right code resets the run. A code is not refused for being used twice
  within its window (no replay list): the lockout bounds guessing.
  Removing the password leaves the authenticator as it is, for when one is
  set again.
- **The authenticator's secret and backup codes are sealed under
  `AUTH_SECRET`**: AES-256-GCM, the key the SHA-256 of `AUTH_SECRET`, each
  value stored as base64url of a random 12-byte IV, the ciphertext and the
  16-byte tag, in Better Auth's `secret` and `backupCodes` columns (the
  codes as a sealed JSON list) but in our own format, so a leaked database
  holds no usable secret or code. Without `AUTH_SECRET` the routes are off
  (404) and `GET /api/me`'s `twoFactorOffered` is false; it must never
  change once in use, or no stored secret opens and every code is refused.
- **Deleting an account** (`DELETE /api/me`, "Delete account" in a
  registered player's Account section): only a registered user (a guest
  answers 403 `registration_required`: "Sign out" already discards one),
  and only from a session created in the last 5 minutes
  (`LIMITS.reauthMs`), else 403 `reauth_required` and nothing is deleted;
  the browser then signs in again, with the password typed beside the
  button if the user has one and typed it (and its authenticator code,
  asked for when it is on), else with a passkey, and
  retries under that new session. The UI warns that it can't be undone,
  then asks for the display name, which the request carries and the server
  checks (400 `wrong_name`), so a sign-in again with another account's
  passkey deletes nothing (that session is ended). One transaction
  (`deleteUser`) deletes the user's game rows (profile state, matches,
  coverage, issued matches and their stored runs) and its pending passkey
  challenges, then the user: sessions, sign-in methods (the password's
  `"credential"` row too), passkeys and two-factor rows go by cascade, so
  every token answers 401 and the display name and the email (a
  password's, or `<id>@guest.invalid`) are free. **The map blocks it
  uploaded stay**: they are shared, and other players' runs name those
  versions. `map_blocks.account_id` became nullable (`ON DELETE SET NULL`,
  a table rebuild), so they stay without an uploader. The browser forgets
  the token and starts a fresh guest. Google is not offered to sign in
  again: its sign-in leaves the page (the deletion would have to survive
  the round trip), and finishing it on the session's own Google account
  opens no new session. A user with only Google is told to sign out,
  continue with Google (a new session) and delete within 5 minutes.
- **Sign in with Google is authorization code with PKCE in plain `fetch`**
  (`googleStart`, `googleCallback` and `googleFinish` in
  `web/server/api.ts`), no OAuth library: scopes `openid email profile`.
  `POST /api/auth/google/start` (with the session's bearer) keeps a random
  state and PKCE verifier in `"verification"` under `google-state:<state>`
  for 10 minutes, with the session that started it, and answers Google's
  URL; `POST /api/auth/google/finish` (with the bearer) takes that row
  (used once, even when refused) and swaps the code for the ID token
  server-to-server. Every refusal (state, code, exchange, an ID token for
  another client) is the same 400 `google_refused`. Off without
  `GOOGLE_CLIENT_ID` (no button, no route); the token endpoint is
  `ApiOptions.google.tokenUrl` (`GOOGLE_TOKEN_URL`) so tests fake it, and
  the server refuses to start on a `GOOGLE_TOKEN_URL` that is not https
  unless its host is loopback (`googleFromEnv`), since the next bullet
  rests on TLS.
- **The game finishes a Google sign-in, with its own session:** the
  callback (no bearer: Google sends the browser there) judges nothing; the
  game, back on `/`, posts the code and state to `/finish` with its bearer,
  and the state must be that very session's. Else anyone could start a
  sign-in on their own session and send the Google URL to a victim: the
  victim's Google account would be linked to the attacker's user (with its
  verified email and name), and "Continue with Google" would then sign the
  victim in to it (account-linking CSRF). No cookie: the game has none
  anywhere else.
- **Google's ID token is read unsigned:** it comes straight from Google's
  token endpoint over TLS, in answer to the server's own request with the
  client secret, so per OIDC Core 3.1.3.7 its signature needs no check (no
  JWKS to fetch or cache). The server checks `aud` is its client id and
  reads `sub`, `email`, `email_verified` and `name`.
- **Never link by matching emails:** a Google account is found by its `sub`
  (`"account"`, `providerId` `google`, `accountId` the `sub`), or linked to
  the session that started the flow; an email match never signs anyone in
  to an existing user, since password emails are never verified (anyone can
  sign up with someone else's address). Found: a new session of that user
  (nothing new when it is the session's own). Not found: linked to the
  session's user; a guest is registered, named after Google's name made a
  display name ("Jane Doe" -> `Jane_Doe`, accents dropped) when it is free,
  else with no display name until it picks one (the account section asks,
  prefilled with that name); a registered user keeps its name. Google's
  email (lowercased) goes on the user, with `emailVerified = 1`, only when
  Google says it is verified, no other user holds it, and the user has no
  real email yet (its `<id>@guest.invalid` placeholder): it never replaces
  the email a user signs in with its password ("Email and password").
- **The callback hands the game Google's answer through `localStorage`**:
  it answers a tiny same-origin page that stores `{ code, state }` under
  `ztd.google`, then `location.replace("/")`, so the callback's URL (code
  and state) leaves the history and no token is ever in a URL. The game
  takes it out once when the profile opens and finishes; `/finish` answers
  `{ token, displayName }` (a session of another user) or `{ linked: true }`,
  and a refusal is a toast. A new session is this browser's at once,
  except for a guest with progress: the game opens the Account section on
  the same Merge / Keep apart prompt as a passkey or password sign-in
  ("Merging a guest"). The request log already keeps
  no query. A registered user links Google, and unlinks it (`POST
  /api/me/google/unlink`) unless it is its last way to sign in (400
  `last_method`, as for a passkey).
- **One RPC route**, `POST /api/rpc/<method>` with the arguments as a JSON
  array: the methods are a fixed list in `src/profile/remote.ts` (a
  `Record` over `ProfileService`'s keys, so the compiler checks it is
  complete), shared by the client and the server. `importProfile` is not in
  it: it would let a client write its own profile, crate RNG state
  included. A `ProfileError` answers 400 with its code and the client
  throws it again, so the UI's messages don't change. JSON turns an
  omitted argument into null, so the server reads null arguments as
  undefined.
- **The server's RNG and UTC day:** a new account's profile gets a random
  crate seed on the server, and every request runs on a clock whose UTC
  offset is 0, so crate rolls and daily caps follow the server. The deck
  rules on the server are the TS mirror of `cards.json` (`mirrorValidateDeck`),
  the same rules as the WASM validator the local profile uses.
- **The built game uses the server's profile, the Vite dev server the
  local one** (`import.meta.env.PROD` in `profileui.ts`): the Node server is
  the only thing that serves the build, and the existing browser tests run
  on Vite. A build served elsewhere would need the API.
- **The server's browser test is its own config**
  (`playwright.server.config.ts`, `e2e/server.spec.ts`): it builds the site
  and the server once, then starts the server itself, as it must restart
  it under the page. Ignored by the main config, like `prod.spec.ts`.
- **Rate and size limits** (`LIMITS` in `web/server/api.ts`, overridden
  through `ApiOptions.limits`, not environment variables): per hour, 20
  accounts per client IP, 60 issued matches, 60 claims, 600 block lookups
  and 1500 block uploads per account (a load looks up once, and uploads
  once per Overpass batch of 6 blocks: about 25 for a map nobody cached),
  10 failed passkey sign-ins per user (the credential's) and 50 per client
  IP, and 10 failed password sign-ins per email (known or not, so a 429
  doesn't tell emails apart) and 50 per client IP (only failures count,
  checked before the answer is verified), 5 guest merges per user;
  past one, 429 `rate_limited` with `Retry-After` (seconds) and
  `retryAfter` in the body. The windows are fixed and aligned on the
  clock, the counts in memory and cleared when the window turns, so they
  need no sweep and a restart forgets them (a burst at a window's edge can
  reach twice the limit). The client IP is the last `X-Forwarded-For`
  entry, the one Traefik adds; a claim is counted per account, after the
  token is checked, so one account's limit never touches another's. Bodies
  are capped at 64 KiB, a claim's (the run record and its block versions)
  at 16 MiB: a larger `Content-Length` answers 413
  `too_large` before any of it is read, a streamed body as soon as it
  passes the cap, and the connection is closed instead of drained.
- **The request log is one JSON line per request** on stdout (`time` at
  arrival, `route` as method and path without the query, `status`,
  `durationMs`, `account` once the token or the new account is known),
  written by `createServer` when the response closes. Headers, queries
  and bodies are never logged, so no token, recovery code or run record
  reaches it.
- **The recovery code is the token itself**, shown in an Account section
  at the foot of the Progress screen (only for the server's profile) with
  a Copy button. Using another code checks it first (format, then
  `info` under it: no new route), then asks for confirmation, then stores
  it and reopens the profile in place. A wrong or malformed code changes
  nothing; it only travels in the `Authorization` header, never a URL.
- **Issued matches:** `POST /api/matches` takes the deck as instance ids
  and the tier; the server refuses an unowned card or an illegal deck (400,
  `illegal_deck` with `checkDeck`'s problems) and a locked tier, picks the
  seed (`randomSeed`), and stores the seed, the deck's card ids and the
  f32 multiplier in `issued_matches`. It answers the id, seed, deck and
  multiplier, and the browser plays exactly those: the seed input shows
  the issued seed, and what was typed in it is ignored. The tier is
  stored too: the claim pays on the issued tier, not the client's.
- **Matches carry their centre:** the issue request names where the
  match is played, `level` (a built-in level's name: the server issues
  it at that level's own centre) or `center` `{ lat, lon }` for a
  streamed match, checked and rounded by `buildShell` as the browser's
  shell is (missing, not numbers, out of range, or next to a pole or the
  antimeridian: 400). `issued_matches` keeps it (`center_lat`,
  `center_lon`, added by a migration: null for the matches issued
  before, whose claims are refused). A claim whose record's shell centre
  is not exactly the issued one is refused (`run_refused`, verdict
  `wrong_centre`) without a replay, and kept as its verdict like any
  refusal. This is what the shared map cache checks block uploads
  against (only inside the play area of an unclaimed match issued to the
  uploader).
- **One claim route pays:** `claimMatch` is off the RPC list (404 there);
  `POST /api/matches/<id>/claim` pays only a match issued to this account,
  with the summary's match id replaced by the issued one. `issued_matches`
  has no "claimed" column: the profile's match record, written in the
  paying commit, is the claim (a check for "not claimed yet" reads the
  `matches` row of that account and id). A second claim is answered as
  `claimMatch` answers one (paid nothing), not refused. With the server's profile, "New match" asks "Start a new
  match?" without the typed seed, which the server ignores.
- **A fixed seed for the production e2e test:** the server issues every
  match on `ZT_MATCH_SEED` when it is set (`ApiOptions.matchSeed`);
  `playwright.prod.config.ts` runs the image with `ZT_MATCH_SEED=12`, so
  `prod.spec.ts` keeps its scenario scripted for seed 12 instead of a
  seed-independent one. A real deployment never sets it.
- **Verified claims:** the claim body is the client's summary, the run
  record and, for a streamed match, the version (`{ id, hash }`, the
  content hash of the raw block) of each block the record lists: the
  record itself holds only the block ids and one snapshot hash over all
  of them, and the map cache keeps every version, so a run names the ones
  it was played on. The server replays the record with the issued seed,
  deck and multiplier as the `ExpectedRun` (and refuses a summary whose
  `setup_checked` is false): a built-in level on the server's own copy
  (by the shell's name, bundled into the server), a streamed match on the
  shell the server builds for the issued centre (`buildShell`) and the
  named versions from its own `map_blocks`, current or not (a later
  upload doesn't break a run played before it), projected on that centre
  with the browser's `projectBlock`. The replay's map-hash check refuses
  versions that aren't the record's map. A claim whose ids aren't the
  record's answers 400 `bad_blocks`; one naming versions the server
  doesn't have answers 400 `unknown_block` with their ids. Neither judges
  the run, so the client uploads those blocks from its local cache (an
  upload like any other: inside the match, which is still unclaimed) and
  claims again; the tracker does this once per claim.
  It pays from the replay: waves won, furthest wave, civilians saved per
  wave and retries come from the `ReplaySummary` through the browser's own
  `buildSummary`, the tier from the issue, the centre from the verified
  shell (the issued one), the defended radius from the shell's ring radii. Only the city,
  district and city id are the client's, and the MVP card if it is a card
  of the issued deck (null otherwise: the replay keeps no per-card kills).
  The answer carries that summary, which the payout panel shows.
- **A run is judged once:** its first claim stores the record, its map
  hash, the block versions it was replayed on (with the map schema) and
  the verdict (`ok` with the replay's summary, or the verifier's error
  JSON) in `runs`; a later claim reads that verdict instead of replaying,
  so a refused run stays refused even with a genuine record, and two
  claims at once keep the first verdict. A stored run can be replayed
  later from its record and the versions in `map_blocks`. The runs stored
  before block versions keep their record and verdict with no blocks: the
  claimed chunks (`map_chunks`) were dropped with that migration. A refusal answers 400
  `run_refused` with the verdict; the UI shows "Verifying the run on the
  server…" in the payout panel while the claim is out, then the payout or
  "Run not verified" with the reason.
- **The verifier runs in one worker thread** (`web/server/verifier.ts`,
  the web WASM build loaded with `initSync`, no second `--target nodejs`
  build), so a replay never blocks the server's other requests. The worker
  runs the module it is defined in: the bundled `server-dist/main.js` in
  production (whose start-up is skipped off the main thread), the `.ts`
  file under the unit tests (Node strips its types, so it uses no
  parameter properties and imports only Node built-ins and the WASM glue).
  The WASM is read from `src/wasm/pkg/` next to `server-dist/`, which the
  image copies. Replays run one at a time, at most 16 claims waiting (more
  answer 503 `busy`, nothing stored), each under 5 minutes (a 1.3 km match
  replays in minutes): past it the worker is ended, the run refused as
  `timeout`, and the next replay gets a new worker.
- **The shared map cache** (`POST /api/blocks/lookup`, `POST /api/blocks`,
  both under the account's token): the server keeps raw lat/lon blocks as
  the browser's block cache does (schema, content hash), so one copy
  serves every match centre, and never queries Overpass itself. A lookup
  (at most 256 ids, `LIMITS.lookupBlocks`) sends the hash of each fresh
  local block and gets the server's current copy of every block it lacks
  or holds differently, and the ids the server doesn't have. Every upload
  of a version is kept in `map_blocks` (schema, block id, hash; the first
  uploader and time), and `current_blocks` names the current one: **the
  latest upload wins**, so uploading an older version again makes it
  current again. The server checks each uploaded block's schema (400
  `bad_schema`; a lookup on another schema too) and recomputes its hash
  with the browser's `makeCachedBlock` (400 `bad_block`, below); every block must touch the play area (the blocks the map
  loader loads: wave-8 radius + block margin + one cell diagonal) of a
  match issued to the uploader whose run is not stored yet, else the whole
  upload is refused (403 `not_in_match`). Uploads have their own body cap
  (4 MiB, `LIMITS.blockBodyBytes`): a dense block alone passes 64 KiB.
- **An uploaded block must have the shape of a block from Overpass**
  (`checkBlock`, `web/server/blocks.ts`): the server can't tell a real
  block from a made-up one without Overpass, and the hash alone would let
  through a block that breaks every client's `projectBlock` (`water: [5]`)
  or carries fields the hash doesn't cover. So it checks the structure
  (flat lat/lon arrays of even length and valid points, each water area a
  non-empty list of rings, known building and barrier kinds, a unique
  positive id per building) and the client's own rules: the id is a block
  of the grid, each building's smallest (lat, lon) vertex lies in it, each
  gate too (`blockAt`), every water vertex lies in the block plus its
  margin (`block_margin_m`, 50 m: clipped water stays within 0.1 m of it),
  and every bridge and barrier line touches that box (they are kept whole,
  so a long city wall may run far past it). Floors lie in 1 to 1000, a
  ring has at least 3 vertices and a building ring, bridge or barrier at
  most 2000 (one OSM way's cap; stitched water rings are bounded by the
  body cap only), and a block holds at most 5000 buildings (the densest
  Marais block holds 116); these are `LIMITS` too. The block is then
  rebuilt field by field, so nothing unchecked is stored. The first failing
  block refuses the whole upload with 400 `{ code: "bad_block", block,
  error }`, the error naming the block and the reason, and nothing of
  that request is stored.
- **The map loader asks the server before Overpass** (`MapLoader`'s
  `server`): one lookup per load, so waves 1–2 still wait only on their
  own blocks. **The server's copy wins** over a different local one and
  replaces it in the local cache, so players of a place share one
  version (the verifier replays whichever version the claim names); blocks only the local cache has are uploaded from it, and
  only the blocks neither has are downloaded, then uploaded. A lookup that
  fails or takes over 30 s falls back to today's flow (local cache, then
  Overpass); the local profile (the Vite dev server) has no server. The
  page holds its uploads until the server issued a match on that map (the
  map loads before the match is issued), then sends them in requests under
  the cap; a refused upload is only logged.
- **Still open: made-up blocks uploaded within a match.** The server
  never queries Overpass, so a modified client can upload a made-up
  version of the blocks in its own match's play area (while that match is
  unclaimed), play and claim on it, and later players are served it as
  the current version. Each version records its uploader and upload time
  in `map_blocks`, so an abuser's versions can be purged, making the
  previous version current again (no tooling for it yet). A deleted
  account's versions lose their uploader, so deleting the account hides
  whose they were. Built-in levels
  are not affected.

## Map screen and live levels

- **Base map:** MapLibre GL 5.24 with the OpenFreeMap "liberty" style (free,
  no API key, CORS headers so it works under COEP `require-corp`).
- **Search:** Nominatim, one request per submit (its usage policy forbids
  search-as-you-type). Clicking the map drops a pin and asks Nominatim's
  reverse endpoint for a street name.
- **Nominatim usage policy** (`web/src/nominatim.ts`): one client for the
  search and the dropped pin's reverse lookup. A search goes out 400 ms after
  the last submit (repeated Enter sends one request), every request at least
  1 s after the previous one (searches and reverse lookups share the slot), a
  newer request of the same kind aborts the one in flight and its answer is
  never shown, and each sends the page's origin as referrer
  (`strict-origin-when-cross-origin`; a browser can't set the user agent).
  The search still fires on submit only, not as the player types: the
  policy forbids client-side autocomplete even when debounced.
- **Play area preview:** the dashed circle on the map is the play area,
  the 1.3 km wave-8 disc (T6b; it was levelgen's 600 m query radius).
- **Live level generation** (`web/src/levelgen.ts`, retired by T6b:
  picked places now stream blocks, "Streaming map (T6b)") followed `levelgen.py`:
  one Overpass query at 600 m, radius grown from 100 m in 50 m steps until
  600–1,200 buildings, same kinds, floors and 15 m² minimum. Sparse places
  use the full 600 m; fewer than 40 buildings is refused with a message. It
  differs in clipping: without shapely, footprints crossing the circle are
  clipped with Sutherland–Hodgman against a 64-gon, so a footprint cut into
  pieces stays one polygon joined along the edge (those cells are walls
  anyway), and invalid rings are not repaired. If overpass-api.de fails, a
  second public instance (overpass.private.coffee) is tried.
- **Built-in levels** stay as presets on the map screen and need no network.
- **Downloaded levels are cached in memory** for the session (T6b: picked
  places use the IndexedDB block cache instead; the built-in level packs
  are still kept in memory), so going back
  to the map and starting the same pin again doesn't re-query Overpass. The
  last started place is remembered in `localStorage` (map position only).
- **One map for both screens.** The MapLibre map from the map screen stays
  on screen during setup and play; deck.gl draws the game on it through
  `MapboxOverlay` (non-interleaved: its own canvas on top, map events passed
  through). In game mode every `symbol` layer of the style (street names,
  POI icons, road shields) is hidden; buildings, roads, water and parks stay.
  A darkened mask covers everything outside the play circle. Map rotation is
  disabled.
- **Map ↔ sim coordinates.** The level pack uses an equirectangular
  projection around (lat0, lon0). Layers keep their data in sim meters and use
  `LNGLAT_OFFSETS` with a model matrix (translate by the grid centre, scale by
  1/(cos lat0 · 111320) and 1/110540), the exact inverse, so footprints sit on
  the map's buildings without per-frame conversion of 100k positions. Clicks
  and fence drags convert the map's lng/lat back the same way.
- **Our building footprints** are drawn only as a faint tint and outline,
  since the base map already draws the buildings. Fences are near-black
  (white vanished on the light map) and turn red as they take damage.
- **Replay** passes the level JSON itself to the worker, so replays never
  re-download.

## Browser tests

- **Playwright 1.61.1, pinned exactly**, with Chromium, Firefox and WebKit
  projects (`web/playwright.config.ts`). The Docker image installs the same
  version's browsers with `--with-deps` into `/ms-playwright`, outside the
  `node_modules` volume; `PLAYWRIGHT_VERSION` in the Dockerfile must follow
  `web/package.json`.
- **Why 1.61 and not the latest (1.65):** Playwright froze WebKit for macOS 14
  at build 2251, and from 1.62 on the driver sends a setting
  (`PushAPIEnabled`) that this build does not know, so every WebKit page
  fails to open on a macOS 14 host. 1.61.1 is the newest version that works
  there. Moving up is safe once the host runs macOS 15+.
- **The test server is Vite dev on port 5199**, not 5173, so tests can run
  while `npm run dev` is up. Its command runs `npm run wasm` first, so a bare
  `npx playwright test` never tests a stale WASM build (the rebuild is
  incremental, a few seconds).
  The port is `PW_PORT` (default 5199) and a running server is reused only
  with `PW_REUSE=1`: by default a busy port fails the run, so a leftover Vite
  or another worktree's server is never tested by mistake.
- **The smoke test sized its own timeout** from `max_game_seconds` (T0;
  the smoke test was replaced by the match tests in T5, which derive their
  timeouts from their own waits: `OPEN_LEVEL_MS` in `e2e/ui.ts` plus the
  play and verify budgets).
- **Tests run offline.** A shared fixture (`web/e2e/offline.ts`) routes every
  request: the Vite server passes, the OpenFreeMap style URL gets a blank
  local style (`e2e/fixtures/style.json`, one background layer) so MapLibre
  still loads and fires its events, and everything else (tiles, Nominatim,
  Overpass, fonts) is aborted. The tests only use the built-in levels.
  Since T5 the fixture's teardown checks, for every test, that each
  non-local request was handled by the router (answered or aborted),
  matched per `Request` object rather than per URL (the T0 smoke test
  checked URLs, once, at its end, so a URL aborted once could hide a later
  request to it that got through).
- **Test hook behind `?test=1`.** `main.ts` imports `src/testhook.ts`
  dynamically only in test mode, so the normal page never loads or runs it.
  `window.__zt` exposes read-only snapshots (screen, phase, tick, stats,
  placements, level summary, state hash) and helpers that send exactly the
  worker messages the UI sends. The only protocol addition is a `hash`
  request/reply, answered by the worker with the current tick and hash.
  (Version 2 since T5, see "Browser match (T5)".)
- **The smoke test clicked through the real UI** (preset chip, population
  slider, Tower/Fence tools, a click on a building, a drag for the fence,
  Start, 4×) and used the hook only to find screen positions and to assert.
  It played Le Vésinet at 5k agents. T5 replaced it with the match tests.
- **Chromium runs as full Chromium in new headless mode** (`channel:
  "chromium"`), not the default headless shell. With the shell, every input
  event waited about half a second on software-rendered frames and the smoke
  test took 1.5 minutes instead of under one.
- **Firefox WebGL in Docker:** headless Firefox on a GPU-less Linux refuses
  WebGL, so MapLibre can't start and the page never gets past the map. The
  Firefox project sets the `webgl.force-enabled` pref and the image sets
  `MOZ_WEBGL_FORCE_EGL=1`; together they give Mesa's llvmpipe (both are
  needed). A Linux host without a GPU needs the same variable.
- **Generous waits instead of retries:** level load and spawning get 60 s
  (they take a few seconds, but three browsers share the CPU) and the whole
  game 170 s (about 45–55 s at 4×). `retries` stays 0 so flakiness shows.
  The smoke test logs the end tick, kills and final state hash per browser;
  in practice all three end on the same tick, but that is not asserted
  because the placements come from browser-dependent pixel → meter
  conversions.
- **The cross-browser determinism test** runs the existing fixture through a
  small test page (`web/e2e/pages/fixture.html`) that loads the same WASM
  build as the game and calls the existing `fixture_hash` export. No new
  WASM export was needed. It runs on the main thread; the worker uses the
  same module, so the engine and the result are the same.

## Browser match (T5)

- **The worker owns a `WasmMatch`** built with `Match::new` on the whole
  level pack for the built-in levels, or `Match::new_streaming` on a shell
  and blocks for a picked place (T6b, "Streaming map"), with the setup from the profile (T7b: `setup {seed, deck, population_multiplier}`; T5 sent no deck, i.e. the starter deck; the deck
  builder is T7b, "Profile UI"). The seed is sent as a decimal string, end to end: the
  input is a text field parsed with `BigInt` (`web/src/seed.ts`, 0 to
  2^64 - 1, never through `Number`), so seeds above 2^53 are exact (a test
  checks the record's `setup.seed` for 2^53 + 1).
- **Protocol** (`web/src/protocol.ts`). To the worker: `init {levelJson,
  setup {seed, deck?}, test?}`, `stop`, `action {id, action}`, `pause`,
  `pause_toggle`, `speed`, `pause_at {tick}` (test only), `query {id, query}` (`pick`
  at a point, `fence_length` of a polyline, `costs` of a structure id,
  `agents` (test only)),
  `record {id}`, `field`, `hash` (test only). From the worker: `ready
  {level, shared}`, `geometry` (applied buildings, sent again when a reveal
  adds some), `frame` (fallback mode), `status` (the `status_json` HUD
  numbers and the clock: paused, speed, sim ms), `state` (hand,
  structures, results, attempts), `placements` (shooters and fence cells
  with their hp share), `action {id, action, error}`, `query`, `record`,
  `error`, `field`, `hash`. Actions are JSON `Action`s (sim-core's serde
  format) and refusals the `ActionError` JSON with its `message`.
- **Every request settles (T5 review).** On `stop` or a re-`init` the
  worker answers each queued action with an `aborted` error, and with no
  match it answers actions the same way and queries, records and hashes
  with `{aborted: true}` (also an `agents` query outside test mode). The
  page resolves the action promise with that error (no toast) and rejects
  the others with "aborted", so nothing waits forever and the pending maps
  don't grow.
- **Actions apply at a tick boundary.** The worker queues them and applies
  the queue at the start of its next loop turn, before stepping; the loop
  is the only place that steps, so that is always between two ticks (as the
  input log assumes: an action is logged with the match tick it was
  applied before). The worker posts `state`, then `status`, then the
  `action` replies, so whoever awaits an action (the UI, the test hook)
  already has the state it produced.
- **Prep is not stepped.** The worker steps the match only while a wave
  runs: prep and the result screens are static, with no cosmetic wander.
  `Match::step` in prep only moves the wander, which Start resets, so the
  game is the same; but each prep tick is in the record's tick count, is
  covered by the state hash and must be replayed at full cost (T4, "Prep
  ticks are replayed"). Not stepping keeps run records short (every prep
  is zero ticks: an attempt starts on the tick the previous one ended,
  which the match test checks) and the server's replays cheap, however
  long the player thinks in prep. It also matches `sim-headless match`,
  which never steps prep. The cost is a frozen crowd during prep.
- **Pause and speed never reach the sim.** They only decide how many ticks
  the worker steps per 50 ms of wall time (1, 2 or 4; result screens and
  prep step none). A pause belongs to its wave (T5 review): `pause` is
  ignored unless a wave runs, and entering prep (next wave, retry,
  restart) clears both the pause and `pause_at`, so a wave never starts
  paused because the previous one was. A test checks it: the same seed and actions run once
  with button clicks at 1×, paused, then 4×, and once as fast as possible,
  hash the same at the same wave tick. That test waits on the worker's
  status and on sim ticks after each click, never on wall-clock time.
- **Pause is toggled in the worker (T5 review).** The Pause button and
  Space send `pause_toggle`, which the worker applies to its own `paused`
  (only while a wave runs, like `pause`). They used to send `pause
  {paused: !perf.paused}`, but `perf` is only as fresh as the last
  `status`, so two presses before the next status both asked for "paused"
  and the second was lost. The worker owns the state and applies messages
  in order, so a toggle there needs no reconciliation; a page-side
  "wanted" flag reconciled from status was the alternative, but it cannot
  tell a stale in-flight status from the worker pausing itself on
  `pause_at` or a prep clearing the pause. `pause {paused}` stays for the
  test hook. A test clicks Pause twice, and presses Space twice, in one
  task and checks the wave is left unpaused and its ticks advance.
- **Labels redrawn on every status are only written when they change
  (pause fix).** `updateControls`, `updateHud`, `updateInspect` and the
  targeting panel go through `setText`. Writing `textContent` replaces the
  text node even with the same text, and WebKit fires no `click` when the
  node under the mousedown is gone by the mouseup: in a wave (a status
  about every 50 ms) Pause missed presses in Safari, and the e2e
  "phase buttons" test failed 1 to 2 runs in 10. The replay panel had the
  same bug: `render()` rewrote `#rv-pause` (and the position line) on
  every progress message, ~20 a second at 1×. `setText` lives in
  `web/src/ui/dom.ts`, shared by `main.ts` and `replayui.ts`. The e2e
  tests check that the text nodes of Pause, Mulligan, Start, the inspect
  panel's Repair and Pull down survive a running wave's statuses, and
  that the replay's Pause survives its progress messages at 1×. (The
  targeting panel's Place is not redrawn per status, so it has no check.)
- **Test-only speeds:** with `?test=1` (the page sends `test: true` in
  `init`; the worker refuses them otherwise) the speed may also be 16
  ticks per 50 ms or 0, "as fast as possible": the worker steps for 40 ms
  slices and yields between them so messages get through. `pause_at` makes
  the worker pause itself on a given match tick while a wave runs, so a
  test can act at an exact tick whatever the browser's speed; set to the
  prep's tick (the hook's `startPaused`), the next wave starts paused on
  its first tick. That replaced the tests' "pause in prep, then Start",
  which relied on the pause carrying over. Both are clock controls: they
  change when ticks run, never what a tick does.
- **Triple-buffered rendering is unchanged**, but the slots now hold the
  capacity (`max_population`, 100k: ~2.7 MB for the three slots) and a new
  header field `H_COUNT` says how many agents are in play, since newcomers
  join at each reveal. After any phase change (a reveal or a retry moves
  everyone) the worker publishes twice so both interpolation slots agree.
- **Targeting uses the core only.** Building clicks go through
  `WasmMatch.building_at` (the clicked cell, never the old `Sim` polygon
  fallback, DECISIONS "Run records"); valid armament targets are
  highlighted from `WasmMatch.building_info` (added in T5, marshalling
  only: centroid, area, floors, cell count and the centroid's wave), using
  the core's rule (cells > 0, centroid wave ≤ current wave, not
  garrisoned). The core still decides: a refused play shows its
  `ActionError` message (with a card id replaced by the card's name; the
  test hook gets the raw error). Fence drags ask the worker for the placed
  length (`fence_length_m`) at most every 80 ms plus once after the last
  move, and show it against the card's limit (from `cards.json`) and the
  cost. Repair and pull-down: a click with no card selected asks the worker
  for the structure within 3 m of the point (fence cells are 2 m, so a
  click needn't hit the exact cell) or the garrison on the clicked
  building, with its repair cost and refund. A click inside a garrisoned
  building picks that garrison even with a fence within 3 m (T5 review).
- **Building picks (T5 review).** An armament only takes highlighted
  buildings (`validBuildings`); a click on any other building leaves the
  picks as they are and says why ("Not available: already holds a card",
  "outside the revealed area", "too small to garrison"). A play the core
  refuses keeps the card selected (the picks too; a line draft is
  dropped), so the player fixes the target instead of starting over.
  While a play waits for its answer, clicks and drags are ignored.
- **A selection lives in one hand and one phase (T5 review).** It is
  dropped (with the targeting panel, hint, cursor, map-panning lock and
  line draft) when the card at its hand position is no longer the same
  card, on every phase change, and on a retry or restart, including one
  that stays in prep (the status's `retries`/`restarts` counters moved).
  Before, the selection silently became whatever card took the position,
  so the next map press could draft and play a fence nobody chose.
- **Phase buttons are one at a time (T5 review).** Start / Next wave,
  Retry, Restart (toolbar and result panel) and Mulligan are disabled while
  one of those actions waits for its answer, so a double click sends one
  action (no second retry, no refused second Start and its toast). Retry
  is disabled in prep: there it would only count a retry.
- **The inspect panel asks again (T5 review).** It holds the structure id
  and asks the worker for that id's repair cost and refund (`costs`) on
  every `state`, `placements` (fence damage, every 250 ms while a wave
  runs) and phase change, one query at a time. It closes when the
  structure is gone and on every retry or restart, since structure ids are
  reused after a restart. Its element carries `data-structure` for tests.
- **Seed changes commit on Enter or "New match" only** (a blur does
  nothing), and ask for confirmation while a wave runs or a result panel
  is up. The download name uses the seed of the match on screen, not the
  input.
- **Keep clicks build on each other.** The page keeps the list it last
  sent until every pending `keep_cards` is answered, so two quick clicks
  keep both cards; a refused toggle is taken back from that list.
- **Keyboard:** a focused hand card is selected with Enter or Space (it
  keeps the focus across the hand's re-render); Space on a focused card or
  button only activates that control, never also the pause shortcut.
- **Error wording (T5 review).** `ActionError`'s `Display` is player
  facing: `Phase`, `CardKind` and `TargetKind` have their own `Display`
  ("prep", "a wave in progress", "tactical", "a line", ...), action names
  read as words ("pull down is not allowed during a wave in progress"),
  and no building, fence, structure or hand index appears. Errors keep the
  card id (the error carries no card database); the page swaps a leading
  id for the card's name. Messages are not hashed: no fixture, golden
  record or hash changed.
- **Fog** is drawn from `radius_m` and `next_radius_m`: the next ring gets
  a light dark veil, everything past it a darker one. No agent can be in
  the fog (cells outside the revealed disc are walls; a test checks it), so
  nothing is filtered.
- **Keep marks** are per card toggles that send the whole new list
  (`keep_cards`); the core refuses a third. The UI cannot send an empty
  explicit choice other than by unmarking (the core's "no choice" default
  keeps the first two).
- **"Total saved" on the match panel** is the civilians alive at the end of
  wave 8 (survivors carry over from wave to wave, so summing the waves
  would count people several times), with its share of wave 8's starting
  civilians and a per-wave table.
- **The run record** comes from `WasmMatch.record()` in the worker and is
  saved with a Blob download named after the place and seed. It is
  `abandoned` unless the match is won (T4's rule); only the match panel
  offers it for now (the test hook can fetch it at any time).
- **The single-wave UI is gone** (population slider, Tower/Fence tools and
  their budgets, Undo/Clear, Replay same seed). `WasmSim` stays in
  `sim-wasm` for the cross-browser fixture test.
- **Test hook version 2** (`window.__zt`, `web/src/testhook.ts`): match
  snapshots (screen, phase, tick, wave, supply, status, hand, structures,
  results, attempts, towers, buildings, level, result panel, toast, hint,
  selection, what the last frame drew), `record()`, `stateHash()`, action
  helpers (`act`, `playCard`, `mulligan`, `keep`, `repair`, `pullDown`,
  `startWave`, `nextWave`, `retryWave`, `restartMatch`) that go through the
  same `act` function as the UI controls, read-only queries (`pick`,
  `fenceLength`, `agents`, `zombies`), the clock (`pause`, `speed` with
  the test-only 16 and 0, `pauseAt`, `startPaused`), the inspect panel
  (`inspected`), and screen helpers. `uiActions`
  counts the actions the UI controls sent and keeps the last refusal, so a
  test can wait for a click's outcome.
- **The full-match test** (`web/e2e/match.spec.ts`) plays a scripted
  scenario (`e2e/scenario.ts`) on the Marais with seed 2 (seed 1 since
  building size bands, see there): wave 1 lost with
  no defence and retried, a mulligan in wave 2, keep choices every wave,
  one armament by building clicks, one fence by a drag pulled down again
  by a click on it, the first repair by a click on the damaged fence and
  the panel's Repair button (after checking the panel shows the worker's
  current cost), the first tactical card by a click on the map, and a
  bot (`e2e/bot.ts`, a TypeScript port of `sim-headless match`'s
  strategy) for the rest. While a tactical card is playable it pauses on
  every 40th wave tick (`pause_at`), like the Node check, so the browser
  plays exactly the same actions on the same ticks as `node
  e2e/bot-check.mts 2` (8,463 ticks, 9 attempts, 69 actions in Chromium,
  Firefox and WebKit alike; UI clicks map to the same building indices,
  the pulled-down fence leaves no trace, and the tactical click's few
  centimetres of pixel rounding did not change the outcome). Seed 2 was
  picked among 1–10 for being quick and having both a pull-down and a
  repair. The record is downloaded with the panel's button and verified
  by the native `sim-headless verify` (`cargo run --release`, so it is
  rebuilt if needed); every attempt's end hash must equal the browser's
  (`attempts`), and the final hash the browser's state hash. Native
  rather than Node WASM: it needs no `pkg-node` build and checks the
  cross-platform claim (browser WASM = native) directly.
- **Losing wave 1 takes ~3,400 ticks** (no defence until the 15% line),
  about 40% of the test's ticks. A faster loss isn't available without
  changing the rules, and it runs at test speed.

## Map blocks (T6a)

The streaming-map library lives in `web/src/map/` (not wired into the game
yet: that comes after T5).

- **The grid is a lat/lon grid, not Web Mercator.** Rows are 1/440° of
  latitude (110540 / 440 = 251.2 m). Each row has a whole number of equal
  columns around the globe, `round(360 × 440 × cos(mid-lat) × 111320 /
  110540)`, so blocks are about 251 m square everywhere. Every block is a
  lat/lon rectangle, and the level projection is linear in lat and in lon
  separately, so a block projects to an exact axis-aligned rectangle for any
  match centre and neighbours share their projected edges bit for bit (the
  sim-core tiling contract). Web Mercator blocks would also be lat/lon
  rectangles, but their size in meters drifts with latitude and their edges
  need `atan(sinh())`. Rows don't align their columns, which tiling doesn't
  need. The antimeridian isn't handled (no match centre near ±180°).
- **Block id = `row × 2^18 + col`**, row 0 at the south pole. Columns per
  row are at most about 163 000 < 2^18 and rows 79 200, so ids are below
  2^35: a plain JS safe integer, a JSON number and a Rust `u64`, with no
  string encoding. The Paris fixture centre's block is 16016265130 (pinned
  in a test: changing the grid breaks every cache and run record).
- **`detCos` instead of `Math.cos`.** The column count and the projection
  use a cosine computed with + − × ÷ only (Taylor series to x^24, |x| ≤
  π/2), because `Math.cos` is implementation-defined and could differ by an
  ulp between browsers, moving a block edge or a building by a centimetre
  and so the snapshot hash. `levelgen.ts` (retired in T6b) used the same shared
  projection (`map/osm.ts`); the Python tool keeps `math.cos` (identical
  after cm rounding in practice).
- **A building belongs to the block containing its anchor vertex**: the
  lexicographically smallest (lat, then lon) vertex of its ring (closing
  vertex excluded), so the rule doesn't depend on the ring's starting
  vertex or direction. It has to be a vertex: Overpass `way(bbox)` returns
  a way only when one of its vertices or segments is in the box, and the
  vertex lies in its block's (padded) box, so that block's own query always
  returns it. The first version used the vertex mean, which can fall in a
  block that no vertex or segment enters (a C-shaped building around it):
  the building was then lost when that block was fetched alone, and found
  when it was batched with a neighbour, so a block's content depended on
  the batching. The Overpass query for a batch is a union of
  `way["building"](bbox)` boxes (each padded by 1e-6°); ways owned by other
  blocks are dropped. Only ways, like the retired `levelgen.ts` (no multipolygon
  relations). The test fake answers with the same vertex-or-segment rule.
- **An Overpass runtime error is a failure, never an empty block.** On a
  timeout or out-of-memory Overpass answers HTTP 200 with
  `remark: "runtime error: …"` and partial or empty `elements`. A `remark`
  containing "error", an unparsable body or a body whose `elements` is not
  an array counts as a failed endpoint (`overpassQuery` tries the next one,
  then the loader's retry), so it is never cached. The retired
  `levelgen.ts` had the same check; `tools/levelgen/levelgen.py` (static
  levels, run by hand) does not.
- **The cache stores raw lat/lon** (`[lat, lon, ...]`, not closed), the
  derived kind and floors, the fetch date and a content hash (FNV-1a 64 of
  `JSON.stringify([id, [[bid, kind, floors, ring], ...]])`). The schema
  version is the IndexedDB version: opening with another version drops the
  store (an older build opening a newer database deletes and recreates it).
  **Schema 2**: anchor-vertex assignment, error remarks rejected, floors
  rounded half up. Empty blocks are cached too, so a second visit makes no
  request. The cache is best effort both ways: a failed `put` or `getMany`
  doesn't fail the load (a failed read counts as nothing cached). When
  another tab opens a newer schema, `onversionchange` closes the connection
  and the cache marks itself closed: reads then return nothing and writes
  are no-ops. `openBlockCache()` falls back to `MemoryBlockCache` when
  IndexedDB is missing or the open fails or is blocked. Blocks never expire
  by default; `MapLoader`'s `maxAgeMs` option re-fetches older ones.
- **Projection rules** (`projectBlock`): the level projection relative to
  the match centre, rounded to cm like level packs (half up, see below); bounds are the projected
  block corners rounded to cm (the same rounding on a shared edge, so tiling
  stays exact). A building with a vertex more than 49.9 m outside its block
  is **clipped** to the block grown by 49.9 m (Sutherland–Hodgman), not
  dropped; the 0.1 m below `block_margin_m` absorbs cm rounding and f32.
  The part beyond is lost (no other block has it). Trade-off of the anchor
  vertex: it is the building's southernmost vertex, so the building can
  stick out of its block by up to its full depth (north) or width (east or
  west), against about half of it under the vertex mean. A building 50 to
  100 m across is therefore more likely to be clipped, and one much larger
  than 50 m (a station, a museum) loses whatever lies beyond 49.9 m. On the
  Marais fixture nothing is clipped, but the worst overshoot is 49.4 m
  (30.8 m with the vertex mean); `loader.test.ts` reports both. Buildings
  under 15 m² are dropped, as in `levelgen.ts`. Buildings are sorted by OSM
  id.
- **`abort()` is final, even with a warm cache.** `start()` checks the
  signal before and after loading the initial blocks, so it rejects with an
  AbortError even when every block came from the cache without a network
  wait. After an abort no block is added and no `chunk` or `ring` event is
  emitted: cache hits are skipped and the put loop checks the signal before
  each block. This holds when a listener aborts mid-event: the remaining
  `chunk`/`ring` listeners are skipped and no `ring` event follows the
  `chunk` that triggered the abort.
- **Listeners can't break the loader.** Each `chunk`, `ring` and `error`
  listener is called in its own try/catch: a throw (in the planned wiring,
  `match.add_buildings` returning an error) is not a network failure, so it
  causes no refetch, no extra query, no `error` event and no failed block,
  and `start()` still resolves. The error goes to the `listenerError` event;
  with no `listenerError` listener (or when that one throws) it is rethrown
  from `queueMicrotask`, so it shows as an uncaught error in the console
  without touching the load.
- **Map snapshot hash** (`snapshotHash`, for the run record in T4):
  FNV-1a 64 (offset 0xcbf29ce484222325, prime 0x100000001b3) over the UTF-8
  bytes of `"zt-map-v1\n"` followed by, for each chunk in ascending block
  id order, its canonical line and `"\n"`. The canonical line is the
  compact JSON `[block_id,[x0,y0,x1,y1],[[id,"kind",floors_dm,[x,y,x,y,...]],...]]`
  with buildings in id order, coordinates as integer centimetres
  (`floor(v × 100 + 0.5)`) and floors as integer tenths
  (`floor(floors × 10 + 0.5)`). Result: 16 lowercase hex digits. Integers
  make it portable: Rust gets the same bytes from its f32 chunks with
  `(v as f64 * 100.0 + 0.5).floor() as i64` and `serde_json::to_string`
  of the same tuple shape (`crates/sim-core/tests/t6_chunks.rs` does this
  and checks the fixture's hashes; since T4 it is `sim_core::mapsnap`). It hashes the
  projected chunks (what the sim consumes), so it depends on the match
  centre; the per-block content hash of the raw data is kept alongside
  (`MapLoader.blockHashes()`). JS computes FNV in 16-bit limbs, checked
  against a BigInt reference.
- **Rounding is `floor(v + 0.5)` everywhere** (cm coordinates and bounds,
  the canonical line's centimetres and tenths, floors from tags), written
  literally as `Math.floor(v + 0.5)` in JS (`roundHalfUp` in `map/osm.ts`).
  A server-side port must use that formula, not its language's `round`:
  Rust's `f64::round` rounds negative halves away from zero (−12.5 → −13,
  where JS gives −12), and coordinates west and south of the centre are
  negative.
- **Loader order:** waves are the rings of discs of radius
  `ring_radius + block_margin_m + coverageSlackM`; wave w's blocks touch
  disc w but not disc w−1 (a 5 cm slack counts tangent blocks).
  `coverageSlackM` defaults to one cell diagonal (`cell_size_m × √2`, read
  from `config.default.json`: 2.83 m): sim-core's `ring_ready` checked the
  cells within `ring_radius + block_margin_m`, and the T2 review fixes widened
  that to `+ cell_size_m × √2` (see "Match", `ring_ready`). The larger
  disc is a superset of both, so the JS loader is right with either rule
  (`MapLoader.ringReady` implies sim-core's). `start()` loads waves 1–2
  (cache first, then Overpass) and resolves with their chunks; the rest
  follows in wave order, closest block first, 6 blocks per query, 2
  queries in flight, 5 attempts with backoff from 1 s doubling. A
  background batch that still fails emits `error` and waits for
  `retryFailed()`. `start()`'s chunks are not emitted as `chunk` events, so
  each block reaches the sim once. `matchRingRadii` ports
  `Match::ring_radii` (f32 via `Math.fround`) for squeezed levels.
- **Loader failures and abort.** Every exit from a load (success, failure,
  abort) releases the blocks it claimed and didn't load, so `start()` can
  be called again after it rejects and only fetches the initial blocks
  still missing (concurrent calls share one load; after a success it
  returns the same chunks). `abort()` cuts requests and backoff sleeps
  short (the sleep is raced against the abort signal, whatever `sleep`
  option is given). Pending `whenRingReady(w)` promises reject with an
  `AbortError` on abort, and with "map ring w can't be loaded" once a block
  that wave needs failed all its attempts (initial or background); after
  `retryFailed()` or a new `start()` they can be awaited again.
- **Unit tests run under Vitest in Node** (`npm run test:unit`, config in
  `web/vitest.config.ts`, tests in `web/test/unit/`, typechecked with
  `@types/node` through `web/test/tsconfig.json` so the browser code keeps
  its DOM-only types). The fixtures rebuild Overpass ways from the committed
  `levels/paris-marais.json` (inverse projection, 7 decimals) and a fake
  Overpass server answers the bbox queries; no network.
- **Rust fixture:** `npm run fixtures:chunks` writes
  `crates/sim-core/tests/fixtures/map_chunks.json` (`BuildingChunk[]`, the
  Paris buildings as a 500 m streaming level) and `map_chunks.meta.json`
  (centre, schema, margin, slack, ring radii, waves 1–2 block ids, snapshot
  hashes); the unit test fails when they are stale. 500 m rather than the
  pack's 400 m because on a 400 m level ring 3 is only 33 m past ring 2 and
  the waves 1–2 blocks already cover it. `crates/sim-core/tests/t6_chunks.rs`
  reads it: `Match::new_streaming` with the waves 1–2 chunks gives
  `ring_ready(1)`, `ring_ready(2)` and not `ring_ready(3)`; every other chunk
  is accepted by `add_buildings`; then `ring_ready(8)`; and the snapshot
  hashes recomputed in Rust equal the JS ones.
- **`levelgen.ts`'s grow-the-radius logic** was retired by T6b (below).

## Streaming map (T6b)

- **Picked places stream; built-in levels don't.** A place picked on the map
  is played on a **shell**: its centre (rounded to 1e-6°, ~10 cm), radius
  `wave8_radius_m` (1300 m), no buildings, no fences (`stream.ts`
  `buildShell`, checked against the `ShellLimits` rules a radius-only shell
  can break, plus the block grid's own limits: no centre within 1° of the
  antimeridian or above 85° latitude). Its rings are the config's
  (`matchRingRadii` on a 1300 m level). The worker builds it with
  `WasmMatch.new_streaming(shell, setup, chunks)`. The built-in levels
  (Paris Le Marais, Le Vésinet) keep `WasmMatch::new` on their whole level
  pack, so their records, golden hashes and the T5 tests are unchanged.
- **`levelgen.ts` is retired.** Its single Overpass query and its sizing
  rule (grow the radius in 50 m steps until 600–1,200 buildings, up to
  600 m) are replaced by the fixed ring radii: every picked place is a
  1.3 km wave-8 match, the scale T1 chose, however dense. The "too empty to
  play" check stays, on the waves 1–2 blocks: fewer than 40 buildings there
  refuses the place ("Only n buildings around the pin"). The blocks reach
  past the wave-2 disc (350 m) by up to a block (~250 m), so the message
  names no distance. The map screen's dashed
  circle is now the 1.3 km play area. `tools/levelgen/levelgen.py` stays,
  for the committed levels only (they are whole-level packs, sized by its
  600–1,200 rule); it is not ported to blocks, since nothing else uses it.
  Its "One Overpass query per level" note (Level data) applies to it
  alone.
- **Flow.** "Start here" opens a `MapSession` (`mapsession.ts`): the shell,
  a `MapLoader` with the page's block cache (`openBlockCache()`, opened
  once) and its `DistrictGate`. `start()` loads waves 1–2 (cache, then
  Overpass), shown as "Downloading the map… n / m blocks" (polled every
  200 ms). Then `init` sends the shell and **every chunk loaded so far**
  (`loader.chunks()`), and every later `chunk` event is posted to the worker
  as it arrives. Chunks the loader emits before the first `init` are in
  that snapshot, so each block reaches a match once; "New match" (another
  seed) rebuilds on the same snapshot with no request.
- **Protocol additions.** To the worker: `init {map: {level} | {shell,
  chunks}, setup, test?}` (was `levelJson`) and `chunk {chunk}`. From the
  worker: `map {stored, queued, refused}` after an init and after each
  chunk is added or queued.
- **Chunks are added only while no wave runs.** The worker's `ChunkQueue`
  (`stream.ts`) adds a chunk at once in prep and on the result screens and
  queues it while a wave runs; the queue is flushed at the start of every
  loop turn (before the queued actions, so a Next wave posted after a chunk
  always finds it added). "At the next prep" in the plan would deadlock: the
  next ring's chunks that arrived mid-wave must be in before Next wave, which
  is pressed on the result screen. The core allows `add_buildings` in any
  phase and stores chunks outside the match state (applied at the reveal
  that first needs them, in block id order), so the timing never reaches a
  hash; holding them during a wave only keeps that work out of the wave's
  ticks. A block is handed over once (`ChunkQueue` drops repeats); `init`
  and `stop` drop the queue.
- **A refused chunk is a bug, reported loudly.** With the loader's superset
  rule (`MapLoader.ringReady` implies `ring_ready`) and chunks added before
  every Next wave, `AreaRevealed` can't happen. If the core refuses one
  anyway, the worker reports it in `map.refused`, the page logs
  `console.error`, shows a toast and keeps it in the test hook
  (`map.refused`, which every stream test asserts empty). A `ring_not_loaded`
  refusal of Next wave while the loader says the ring is in is logged the
  same way.
- **Next wave waits for its ring.** Start and Next wave go through
  `waveAct`: on a streamed map, when `loader.ringReady(wave)` is false
  (Next wave: the next wave; Start: the current one, always ready since
  `start()` covers waves 1–2), the `DistrictGate` shows a banner, "Loading
  the next district… n / m blocks" (`MapLoader.ringProgress`, the blocks of
  waves 1..w, updated on each `chunk` event), with Start and Next wave
  disabled, and sends the action as soon as `whenRingReady` resolves. When a
  block the ring needs failed all its attempts, `whenRingReady` rejects:
  the banner turns into the error with a **Retry loading** button
  (`loader.retryFailed()`, then it waits again). While the error shows, the
  loader goes on with the other rings' batches; their `chunk` events leave
  the banner alone (the gate's `failed` flag, cleared by Retry loading), or
  they would turn it back to "Loading…" and hide Retry loading with
  nothing waiting for the ring any more. Any phase change (a retry
  or restart from the result panel), a new match or leaving cancels the
  wait. The core still has the last word (`NextWave` refuses
  `ring_not_loaded`), so a page bug can't start a wave on partial data.
- **Retry and restart never re-fetch:** the match keeps its stored chunks
  and the loader keeps going (or is done) in the background; the cache
  only matters to the next visit. Leaving the match (← Map, New location)
  aborts the loader: no request and no chunk after it. A second visit to the
  same area is served from IndexedDB with zero requests.
- **Each Overpass request has a 90 s limit; a batch starts nothing new
  after 150 s, so it fails for good within 240 s.**
  `OVERPASS_REQUEST_TIMEOUT_MS` (`map/osm.ts`, 90 s, above the queries' own
  `[timeout:80]`): past it the endpoint counts as failed ("Overpass did not
  answer within 90 s") and the next one, then the loader's backoff, takes
  over. 90 s is well above the slow but working answers of the manual check
  below (one batch took 48 s, a single block 31 s), so those load on the
  first attempt. `batchBudgetMs` (`DEFAULT_BATCH_BUDGET_MS` in
  `map/loader.ts`, 150 s): once it has run out no new attempt, endpoint or
  backoff starts (a backoff under way is cut short), but the request in
  flight is never cut by the budget, only by its own limit, and its answer
  is used if it comes. Otherwise the batch has failed for good ("Overpass
  could not load these blocks in time (last error: …). Try again in a
  minute."; T8: the message used to say "within 150 s", which a batch whose
  last request started near the budget overshoots by up to 90 s, so it now
  names no duration), so the first load fails or the banner shows the error and
  Retry loading. Bound: budget + one request limit, 240 s (a request
  started just before 150 s runs to 240 s); servers that never answer fail
  at 180 s (both endpoints once), servers that answer 504 at once after the
  5 attempts and 15 s of backoff. Without the budget, servers that hold
  every request would take 5 attempts × 2 endpoints × 90 s plus the backoff,
  ~15 min, to count as failed. Cutting the request in flight at the budget
  (the first T6b fix, with a 45 s limit) failed a server that answers
  correctly in 48 s for good. Found in that check: the fallback instance
  held one request for 267 s; with no limit a request that never answers
  would never fail, so neither the retry nor Retry loading would ever come.
- **Test-only backoff and limits.** With `?test=1` a failed Overpass query
  is retried after 50 ms (doubling, 5 attempts) instead of 1 s, so the
  failure check sees the error in under a second, and the request limit
  and batch budget are an hour each instead of 90 s and 150 s: the stream
  E2E holds its "slow" request through waves 1–2, which is minutes in
  Firefox (with the real limits that hold itself turned into the failure).
  Clock controls: the blocks are the same. The real limits are unit-tested
  with fake timers and fetches that never answer (`loader.test.ts`, "time
  to a permanent failure").
- **Map bundle for headless verification.** The match panel of a streamed
  match has **Download map** next to Download run record: one JSON file,
  the shell (a `LevelPack` without buildings, so it is a valid `--shell`)
  plus `chunks`, the record's `map.blocks` in block id order. `sim-headless
  verify --chunks` (and `tools/verify-run.mjs`) now also takes that bundle
  as well as a plain `BuildingChunk[]` (a tooling change in sim-headless
  only; sim-core, sim-wasm and the record format are unchanged), so
  `verify run.json --chunks map.json --shell map.json` replays it. The
  record covers the blocks the match holds when it is saved (every chunk
  stored, applied or not), which the bundle reproduces exactly. A server
  never uses a client's bundle (Run records, "the server must replay only
  on map chunks it fetched itself"): it is a tester's tool.
- **Tests.** Unit (`stream.test.ts`): the shell, the chunk queue (added
  outside waves in block id order, held while a wave runs, repeats dropped,
  refusals reported), the gate on a real `MapLoader` with the fake
  Overpass (progress while a block is held, the error and Retry loading,
  the error kept while other rings' chunks arrive, cancel and abort), the
  bundle; `loader.test.ts` bounds the time to a permanent failure. E2E (`e2e/stream.spec.ts`, all three
  browsers) routes Overpass to per-block fixture answers built from the
  committed Marais level (the T6a fixtures' bbox parsing and
  vertex-or-segment rule), through `routeExternal` in `e2e/offline.ts`, so
  the network-leak teardown counts them as handled. One test, on seed 1
  (the default; the bot wins waves 1 and 2 on the first try there, seeds
  2–8 lose one of them, and the test asserts no lost attempt):
  the first load asks for exactly the 10 waves 1–2 blocks (2 queries)
  while every background query is held, so prep can't have waited for one;
  background blocks released during a paused wave 1 wait in the worker
  (`queued` > 0) and are added at its end; wave 2 opens without the banner;
  a held wave-3 batch makes Next wave show "Loading the next district… n /
  m blocks" with Start and Next wave disabled; that batch is then switched
  to 504 and let through: after its five attempts (test backoff) the banner
  shows the error and Retry loading; a held ring-8 batch let through after
  that leaves the error and Retry loading up (the gate's `failed` flag);
  with the server fixed, Retry loading opens wave 3's prep, all 109 blocks
  then held by the match; Retry wave (from prep 3) and Restart make zero
  requests; the record (chunks mode, 109 blocks, 4 attempts: waves 1–2 and
  wave 3's prep twice) and the map bundle verify with the native
  `sim-headless verify --chunks map.json --shell map.json`, every attempt
  hash and the final hash equal to the browser's (identical in the three
  browsers: snapshot `8bfb826a2d0cdf55`); ← Map aborts the loader; after a
  reload the same place gets to prep with zero requests (109 IndexedDB
  hits). Wave 3 is not played: its prep hash is already checked by the
  verifier.
  Run times (M1 Pro, the stream file alone on three workers, with other
  work on the machine): 1.4 min in Chromium and WebKit, 4.5–4.8 min in
  Firefox. Before this fix (two tests, waves 1–3 played): 3.8 + 0.7 min in
  Chromium, 3.9 + 0.7 min in WebKit, over 7.6 + 4.3 min in Firefox. In
  the whole suite (60 tests, 7.4 min) it takes 1.8, 1.3 and 5.0 min. The
  budgets (12 min a wave, 30 min the test) are wide because a wave's cost
  on the 1.3 km grid is minutes in Firefox under contention.
- **Manual check, a dense picked place** (central Paris, 48.8604 N 2.3470 E,
  live Overpass, Chromium in the desktop preview, M1 Pro, test speed "as
  fast as possible"). The 1.3 km shell has 110 blocks (6, 6, 10, 11, 15,
  20, 22, 20 per wave) and a 1357² grid. **Loading** depended entirely on
  the public Overpass servers, which were overloaded that evening: the
  first load (12 blocks, 2 queries) took 267 s, because overpass-api.de
  answered one batch 502 at once and the fallback instance held it for
  267 s (the other batch took 48 s; a single block by curl took 31 s). The
  background then fetched 12 more blocks, and later queries timed out
  (hence the request limit above, 120 s then, 90 s now). A second visit from the cache reached
  prep in 0.6 s with no request. **Sim cost** (wall ms per tick over the
  wave, and the worst sim p95 seen): wave 1 993 ticks, 2.8 ms, p95 3.8 ms,
  1.3k agents; wave 2 6,768 ticks, 3.3 ms, p95 4.8 ms, 5.2k agents; wave 3
  ~7,000 ticks, 4.2–4.6 ms, p95 5.6–11.5 ms, 7.1k agents; wave 4
  6,200–7,800 ticks, 5.5–5.7 ms, p95 8.1–8.5 ms, 7.9k agents. That is
  well inside the 50 ms of a 20 Hz tick at 1×, with headroom for waves 5–8.
  The number of buildings applied grew 540 → 884 → 1,638 → 2,428 over
  waves 1–4.

## Run records (T4)

- **`RunRecord`** (`sim-core/src/record.rs`, serde JSON, `format: 1`;
  every record struct, `LoggedAction` and `WaveAttempt` included, is
  `deny_unknown_fields`, so an extra key anywhere is refused at parse
  time and adding a field is a format change. `Action`, `Target` and the
  shell's `LevelPack` still ignore unknown keys: the browser sends actions
  and level files carry extra keys; neither is compared through them):
  - `sim {rules, crate_version, git}`: `rules` is `SIM_RULES_VERSION` (15 since swimmers),
    the only part a verifier compares; the crate version and the git commit
    of the build (`build.rs` runs `git rev-parse --short=12 HEAD`, no
    network; `ZT_GIT_HASH` overrides it, absent without git) are
    informational, so a rebuild or a docs commit doesn't invalidate runs.
    **Bump `SIM_RULES_VERSION` with any change that changes a hash** and
    regenerate the golden record.
  - `config_hash` (`Config::content_hash`: FNV-1a of the config
    re-serialised as compact JSON, so key order and formatting of the file
    don't count) and `cards_hash` (`CardDb::content_hash`).
  - `map {source: level|chunks, snapshot_hash, blocks, shell}`: the level
    without its buildings (centre lat/lon, radius or bounds, fences) and the
    snapshot of the buildings (below). The record's shell is only compared:
    a replay always builds on the verifier's own shell (the level's, or the
    one given with the chunks).
  - `setup {seed, population_multiplier, deck}`: the seed is a decimal
    string and every hash 16 hex digits, since JS numbers stop at 2^53.
  - `actions`: `Match::log()`, every accepted action with its match tick,
    retries, restarts, mulligans and keep choices included.
  - `attempts`: every wave attempt that ended, `{wave, result:
    won|lost|abandoned, start_tick, end_tick, prep_hash, end_hash}`. The
    match keeps them outside the retry state (`Match::attempts`; a retry
    drops the attempt's `WaveResult` but not this), so a lost attempt
    before a retry is verified too. A `RetryWave` / `RestartMatch` during
    prep or a running wave ends that attempt as `abandoned` with the hash
    just before the restore (one `state_hash`, ~24 ms at wave-8 size); one
    from a result screen adds nothing (the win or loss is recorded).
  - `end {tick, phase, wave, abandoned, hash, prep_hash,
    attempt_start_tick, waves_won, retries, restarts, waves: [{wave, won,
    start_civilians, end_civilians, saved}]}`: where the record stops, the
    state hash there and the outcome summary.
- **`RunRecord::from_match(&Match)`** takes no map argument: the match
  holds its chunks (`Match::chunks`) and knows whether it was built from a
  whole level (`Match::is_whole_level`), so it computes the snapshot itself.
- **Map snapshot.** Streamed matches: `mapsnap::snapshot_hash` (the JS
  `snapshotHash`, moved from `t6_chunks.rs`, which still checks it against
  the JS fixture) of **every chunk the match holds** at export, applied or
  not, with their ids in `blocks`. A chunk refused with `AreaRevealed` was
  never stored and is not in it. Stored but unapplied chunks don't change
  the sim, but including them keeps the rule "exactly what the match was
  given" (a replay gets them all up front, which the arrival-order tests
  of T2 show is equivalent). **Whole levels** (`Match::new`): the snapshot
  is `snapshot_hash` of one chunk with block id 0, bounds `[0, 0, 0, 0]`
  and every building of the level (`mapsnap::level_snapshot_hash`; the
  match's own block 0 has unbounded bounds, which have no centimetre form).
  The shell (radius, bounds, centre, fences) is compared bit for bit with
  the verifier's, for levels and chunks alike (T4 review: a chunks replay
  used to build on the record's own shell, unchecked, so a forged radius,
  centre or free fence ring verified against genuine chunks).
  Both hashes round to centimetres, so a building moved by 1 cm is refused
  as a map mismatch; a sub-centimetre change that alters the game still
  fails at the first wave hash. Because of that rounding **the server must
  replay only on map chunks it fetched itself** (from its own map source,
  keyed by the block ids of the record), never on chunks a client
  uploaded: two chunk sets that differ below a centimetre have the same
  snapshot hash, so a client-supplied set could carry a sub-centimetre
  edit that the snapshot doesn't see, and a server that stored it would
  then replay (and accept) a run played on that edited map.
- **`replay(record, ReplayMap::Level(&level) | ReplayMap::Chunks { shell:
  &shell, chunks: &chunks }) -> Result<ReplaySummary, VerifyError>`** uses
  the embedded config and cards, the default limits and no expectation;
  `replay_with(record, map, expected: Option<&ExpectedRun>, cfg, cards,
  &limits, &mut progress)` takes others. For chunks, the record's blocks
  are picked out of the chunks given (any order, extras ignored, a missing
  one is `missing_block`). The match is rebuilt from the setup and the
  verifier's map, each action is applied on its tick with plain `step()`s
  in between, and the replay stops at `end.tick`, never later. Checks, in
  order:
  1. no simulation: `format`, `sim_version`, the limits, action sizes, tick
     order (`out_of_order`), ticks past the end (`future_tick`), the end
     marker, `config_hash`, `cards_hash`, the record shell's bounds
     (`bad_shell`, below), then the expected setup (`unexpected {what:
     seed|deck|population_multiplier, record, expected}`);
  2. the map: `map_source`, `map_shell` (the verifier's shell against the
     record's, in both modes), `missing_block`, `map_hash`, then `setup`
     (the match can't be built: illegal deck, multiplier out of range,
     shell over its bounds, chunks...);
  3. replaying: `illegal_action {index, tick, action, reason: ActionError}`
     (card not in hand, wrong phase, not enough supply, bad target: the
     same checks as play), `too_long` (a wave or a prep over its limit),
     and `diverged {attempt, wave, tick, what, record, replay}` as soon as
     an attempt differs. Each attempt's wave, start tick and prep hash are
     checked when its prep opens, its end tick, result and end hash when it
     ends, and a recorded attempt still running past its end tick diverges
     right away. `attempt` indexes `attempts` (`attempts.len()` is the
     attempt open at the end);
  4. the end: phase, wave, the open attempt's `start_tick` and `prep_hash`
     (`end.attempt_start_tick`, `end.prep_hash`: checked here in every
     phase, since a record that ends on a result screen never reopened a
     prep; T4 review), `final_hash` (all as `diverged`), then the summary
     (`outcome`). `cancelled` if the callback stopped it.

  So an edited seed, deck or multiplier diverges at attempt 0's prep hash
  (tick 0), before any action; a changed play diverges at the attempt it
  was played in. The `ReplaySummary` echoes what was verified: `setup`
  (seed, multiplier, deck), `map_source`, `snapshot_hash` and `shell_hash`
  (`mapsnap::shell_hash`: FNV-1a 64 of the shell's bit patterns, centre,
  radius, bounds and fences; name and buildings excluded, so equal hashes
  mean "the verifier takes one shell for the other"), then the outcome
  and every attempt hash.
- **What the server must check** (the replay proves only that the record
  is a genuine run of *its own* setup on the map given):
  - **Seed:** the server issues it when the match starts and passes it as
    `ExpectedRun.seed`. Without that, a player can play many seeds offline
    and upload the best genuine record.
  - **Issued runs are single-use and bound to an account:** the server
    keys each issued `ExpectedRun` by a run id bound to the account it
    was issued to, and a submission names that run id (a record
    submitted by another account, or for an unknown id, is refused
    without a replay). The first submission for a run id marks it
    consumed, whether the replay accepts or rejects it; any later one is
    refused. A run that is issued but never submitted counts as
    abandoned (as a lost run would, for streaks and rewards). Together
    this ends seed rerolling at the run level: asking for new runs until
    a good seed comes up costs an abandoned run each time, and a record
    can't be replayed against a second issue of the same seed.
  - **Deck:** the server checks the player owns every card of the deck
    when issuing the run and passes it as `ExpectedRun.deck` (setup order).
    `Match::new` only checks the deck rules (`CardDb::validate_deck`), not
    ownership.
  - **Difficulty:** the server maps the chosen tier to the exact
    multiplier (`match.population_multiplier` × the tier's
    `population_multiplier` from the `difficulty` table, as an `f32`) and
    passes it as `ExpectedRun.population_multiplier` (compared bit for
    bit). The sim itself only refuses multipliers that are not finite or
    outside `population_multiplier_range` = [0.25, 4] × the config's base
    ([0.075, 1.2] by default; `POPULATION_SCALE_MIN/MAX` in `match_.rs`,
    `MatchError::InvalidSetup`): the tiers span 1.0–2.0, the rest is room
    for tuning. sim-core doesn't read the `difficulty` table (it isn't in
    the config hash, see below), so the range can't be derived from it.
  - **Map:** the level file, or for streamed runs the shell and the chunks
    from the server's own map source (never the client's, see "Map
    snapshot" above), the shell for the record's centre as the server
    computes it (the block versions the claim names, from the server's
    map cache: "Verified claims" and "Still open" under "Production
    server").
  - **Rewards:** paid from the `ReplaySummary`, never from the record's
    own `end`.
  `ExpectedRun` fields left `None` are not checked (`replay` passes no
  expectation at all: tests and tools); a server passes all three.
  `ReplaySummary.setup_checked` is `true` only when the seed, the deck
  **and** the multiplier were all checked (T8 fix: it used to be `true`
  for an expectation with at least one field, so a server bug that
  dropped the seed would still read as checked), and
  `ReplaySummary.checked {seed, deck, population_multiplier}` says which
  fields were; a server refuses to pay out on `false`. The CLI and
  `tools/verify-run.mjs` name the fields not checked in their verdict
  line ("(deck, multiplier not checked against an issued run: --expect-*)"). In WASM (`verify_level` / `verify_chunks`) only
  `undefined` means "no expectation": `""`, `"null"` and `{}` are refused
  as `bad_expected`, so a caller's bug can't switch every check off. The
  CLI (`sim-headless verify`) and `tools/verify-run.mjs` refuse an
  unknown flag, a flag given twice or a stray argument (exit 2), so a
  typo'd `--expect-*` can't be skipped silently. **One number grammar in
  both (T8):** a seed (and `--max-ticks`) is `^\d+$` up to 2^64 - 1, a
  multiplier a plain decimal `^\d+(\.\d+)?$`; a sign, spaces, `0x`, an
  exponent, `inf` or `nan` is a usage error (exit 2) naming the flag,
  before any file is read. Before, Rust's `parse` took `+3` and `inf`
  and JS's `Number` took `0x1`, ` 3 ` and `1e3`. `parse_integer` /
  `parse_decimal` (sim-core `record.rs`, also used by game scripts) have
  unit tests, and the CLI test runs the same refused and accepted values
  through both tools.
- **Shell bounds** (`ShellLimits::for_config`, checked by
  `Match::new_streaming` itself as `MatchError::BadShell` before the grid
  is allocated, and by the verifier on the record's shell as `bad_shell`
  before the map): centre a finite latitude / longitude; radius finite
  and positive (the match cuts it to the last ring, so its size costs
  nothing); bounds finite, ordered, every coordinate within `max_extent_m`
  = 2 × `wave8_radius_m` (2.6 km) of the origin and at most that wide and
  high, so the grid is never larger than about the wave-8 disc's; at most
  256 fences of 1,024 points, every point finite and within the extent,
  and at most 16 wave-8 circumferences of fence in total (~131 km, which
  rasterises in a few ms). Before this, a shell with ±8 km bounds took
  3.7 s to build (growing with the square), and fences had no cap (tested:
  ±8 km bounds, far bounds, a 100k-point fence, 10k fences, a 3,800 km
  fence set and a NaN radius are all refused in well under 500 ms).
- **A record that ends before the match is won must say `abandoned:
  true`**, else `unfinished` (checked before any tick; `abandoned` on a won
  match is `bad_record`). `from_match` sets it from the phase, so the
  marker means "the client exported this as a left match", and a truncated
  or hand-cut upload is refused rather than read as a run in progress.
  Abandoned records still verify (the server can pay per wave won).
- **DoS bounds** (`ReplayLimits::for_config`, verifier policy, not in the
  config hash): 20,000 actions, 256 attempts (and as many retries plus
  restarts), `end.tick` at most 4 h of game time (288,000 ticks at 20 Hz),
  one wave at most 30 min (36,000 ticks), one prep at most 30 min, 1,024
  points per polyline target, 64 entries per building list or keep list,
  64 waves in the summary. Everything but the per-phase lengths is checked
  before the first tick (tested: a 1M-action log, a 10^12-tick end, a
  100k-point polyline and 300 restarts are refused in well under 500 ms in
  total); a wave that never ends or a prep that lasts forever stops at its
  limit. The JSON itself must be size-capped by the server before parsing.
  Worst case at the bounds: 288,000 ticks at ~17 ms (wave-8 size) is
  ~80 min of CPU, so the server should still queue and time out replays;
  `--max-ticks` (CLI) or `ReplayLimits` tighten it.
- **Progress / cancel:** `replay_with`'s callback gets `{tick, end_tick,
  wave, attempts}` every 256 ticks and returns `false` to stop
  (`cancelled {tick}`); `sim-headless verify` uses it for progress lines.
- **Prep ticks are replayed** like any tick (`Match::step` in prep moves
  the cosmetic wander, which `state_hash` covers until Start resets it), so
  time a player idles in prep costs the verifier as much as wave time. T5
  can pause the sim in prep without breaking anything (pause and speed
  never reach the sim).
- **JSON floats round-trip exactly:** serde_json writes the shortest
  string that reads back to the same f32 (checked on 20M random values and
  on every record of the tests), so polyline and point targets replay bit
  for bit from the JSON.
- **CLI:** `sim-headless verify <run.json> (--level <name or level.json> |
  --chunks <chunks.json> --shell <shell.json or level>) [--expect-seed N]
  [--expect-deck id,id,... | --expect-deck deck.json] [--expect-multiplier
  K]` (exit 0 verified, 1 rejected, 2 usage or I/O; an `--expect-*` value
  that doesn't parse is a usage error, never skipped; `--shell` drops the
  buildings of a level given as the shell) and `sim-headless match ...
  --record out.json` (refused with `--fast-forward-to`, which removes
  zombies outside the log). Node: `tools/verify-run.mjs` with the
  `pkg-node` WASM build, same flags.
- **WASM** (`sim-wasm`, marshalling only): `WasmMatch` (`new(level_json,
  setup_json)`, `new_streaming(shell_json, setup_json, chunks_json)`,
  `add_buildings`, `ring_ready`, `apply(action_json)` throwing the
  `ActionError` JSON with a `message`, `step(ticks)`, render buffers like
  `WasmSim`, `status_json`, `hand_json`, `results_json`, `attempts_json`,
  `structures_json`, `repair_cost`, `pull_down_refund`, `structure_at`,
  `fence_length_m`, `building_at`, geometry, `state_hash`, `prep_hash`,
  `record()`), and `verify_level(record_json, level_json, expected_json?)`
  / `verify_chunks(record_json, shell_json, chunks_json, expected_json?)`
  returning the summary JSON or throwing the `VerifyError` JSON
  (`bad_expected` for an `expected_json` that doesn't parse;
  `expected_json` is the `ExpectedRun` JSON, `{"seed"?: "123" | 123,
  "deck"?: [ids], "population_multiplier"?: number}`, unknown keys
  refused; omitted, `null` or `""` checks nothing). The setup JSON takes the seed as a
  string or a number; config and cards are the embedded ones.
- **`Match::building_at(x, y)`** looks at the clicked cell only: `None`
  off the grid, on a cell with no building or for a building with
  `cell_count == 0`. `Sim::building_at`'s polygon fallback names a
  half-applied building on its open part (T2 review), so `WasmMatch` uses
  the match's (tested on the half-applied building of the T2 test).
- **Tests** (`crates/sim-core/tests/t4_records.rs`): a scripted 8-wave
  Marais match (seed 1, a test bot with no trig) with prep idling, a
  restart, a lost attempt, a retry, an attempt abandoned mid-wave, a
  mulligan, a same-prep pull-down, an older pull-down, a repair, a retry
  after a win and tactical cards mid-wave (90 actions, 12 attempts, 17,577
  ticks) replays 3 times with equal hashes, also after a JSON round trip.
  Tampering: a changed play, a changed tick, reordered actions, a card not
  in hand, wrong phases, not enough supply, an edited wave hash, a dropped
  attempt, an edited final hash or summary, seed, deck, multiplier,
  format, rules version, config, cards, a level building moved 1 cm, the
  level radius, a chunk building moved 1 cm, a missing block and the wrong
  map kind, each with its error and the right attempt. T4 review fixes: a
  forged chunks shell (radius, centre, a 64-point fence ring, bounds) in
  the record or from the verifier is `map_shell`; oversized shells are
  refused quickly (above); a seed, deck or multiplier other than the
  issued one is `unexpected` before any tick; multipliers out of range
  (0, negative, NaN, infinite, 0.05) are refused by `Match::new` and by a
  replay; `end.prep_hash` and `end.attempt_start_tick` edited on a record
  that ends on a result screen (and in prep) diverge; an extra key in any
  record struct is refused at parse time. The WASM tests cover
  `verify_chunks` with the shell, a forged shell and `expected_json`; the
  CLI test covers `--expect-*` and `--chunks --shell`. Streamed: the same
  match on the T6a `map_chunks.json` blocks given up front or staged
  (waves 1–2 reversed, the rest shuffled during wave 1's prep) records
  byte-identical JSON and verifies with the chunks reversed. WASM under
  Node verifies the golden record with every attempt hash equal and
  drives `WasmMatch` through its first three attempts. A CLI test records
  a match, verifies it and rejects a tampered copy.
- **Replay cost** (native M1 Pro, single thread; the server replays every
  claimed run). A replay costs what playing costs: the same ticks, plus a
  state hash per prep and per attempt end.

  | run | ticks | agents at the end | native | WASM (Node) |
  |---|---|---|---|---|
  | Marais, 8 waves won, `sim-headless match --seed 1` (no retry) | 9,120 | 6,257 | 3.9 s | 5.2 s |
  | Marais golden record (8 waves, 4 retries, 1 restart, 12 attempts) | 17,577 | ~6,300 | 9.0 s | 11.9 s |
  | Wave-8 size: 1.3 km tiled Marais, 150 s of one wave | 3,000 | 88,991 | 51.7 s (17.2 ms/tick) | — |

  The last row is a proxy, since the scripted defence can't win waves 3–8
  at 1.3 km (T3): a config whose first ring is already 1,265 m with wave
  8's outbreak (10 clusters, 14 m, min 12) and multiplier 0.5, played by
  `sim-headless match --level marais-tiled:1300 --max-wave-s 150 --record`
  and verified with the same `ZT_CONFIG` (peak RSS 217 MB; playing it took
  53 s). Its 17.2 ms/tick matches T2's live wave-8 p50 (17.1 ms). A full
  1.3 km match whose waves each run ~2.5 min would replay in roughly
  2–4 min native (smaller early waves are cheaper), so the server needs
  about one core-minute or more per claimed full-size run.
- **Golden record** `crates/sim-core/tests/fixtures/run_record_golden.json`
  (the scripted match; config `ceabf38252a0c4ba`, cards `3e157f5ac2531906`,
  map `e9b1fbac85820411`, final hash `b6f30157787dde36`). Its hashes are
  **pinned per rules version** in `GOLDEN_HASHES` (`t4_records.rs`:
  `(rules, final, config, cards, map)`, one entry per version, never
  edited). The test fails when the fixture differs from the entry of the
  current `SIM_RULES_VERSION` (a regeneration without a bump), when there
  is no entry, when the fixture no longer replays ("sim rules changed:
  bump SIM_RULES_VERSION …, regenerate … and add the GOLDEN_HASHES entry
  it prints") and when the script no longer records it byte for byte.
  `ZT_REGEN_GOLDEN=1 cargo test --release -p sim-core --test t4_records
  golden` refuses to write hashes that differ from the current version's
  entry (so the only way through is a bump); with equal hashes (a record
  format change only) it rewrites the file, and for a version with no
  entry it writes the file and prints the entry to add. Any balance change in
  `config.default.json` or `cards.json` changes the config or cards hash
  and needs the same bump (that is the point: a run replays only on the
  rules it was played with). No other fixture changed (`0ea142296a5795a9`,
  `b0b7f9703b3cc1c0`, the fence-break hash).
- **The config hash covers what the sim reads, not the file.** It hashes
  `Config` re-serialised, so keys sim-core doesn't parse (T7a's
  `difficulty` section, read only by the web profile) don't change it: the
  golden record held through the T7a merge. Difficulty reaches the sim
  through the record's setup (`population_multiplier`); when T7 makes
  `outbreak_scale` or `fatigue_scale` sim inputs they must become setup or
  `Config` fields (and the rules version is bumped), or a record could
  replay on other difficulty numbers.
- **Versions after the T4 review fixes:** `SIM_RULES_VERSION` stays 1 and
  `RECORD_FORMAT` stays 1. No hash changed (the golden record and every
  fixture are byte-identical; the new multiplier range and shell bounds
  accept every record the sim could produce with the default config). The
  record JSON shape is unchanged: the new fields are in the
  `ReplaySummary` (verifier output), not the record, and
  `deny_unknown_fields` only refuses keys no writer ever produced. The
  API changes (`ReplayMap::Chunks { shell, chunks }`, `replay_with`'s
  `expected`, `verify_chunks`' shell argument) are source-level only.

## Profile (T7a)

The local meta layer lives in `web/src/profile/` (library only: the deck
builder, collection, crate and coverage screens and the match wiring are
T7b, "Profile UI (T7b)" below).

- **`ProfileService` is the boundary to the future server.** Every method
  is async and takes and returns plain JSON (no Date, Map, bigint or class),
  so an HTTP/RPC client can implement the same interface. Errors are
  `ProfileError { code, message }` (`toJSON` gives the wire form); deck
  problems are data (`{ ok: false, errors }`), not exceptions.
  `LocalProfileService` is the v1 implementation. The server will re-run
  the run record before `claimMatch` pays, own the daily counters (its own
  clock, not the client's) and the crate RNG.
- **Storage: one IndexedDB database `zt-profile`, three stores**: `state`
  (one `ProfileState` document: collection, decks, tickets, crates, claimed
  match ids, tiers, daily counters, achievements, RNG state), `matches`
  (summary + run record by match id) and `coverage` (cells by id). The two
  that grow are separate so the state document stays small. Unlike the
  block cache this is the player's data: nothing is ever dropped. The
  IndexedDB version only describes the stores (upgrades only add stores);
  the data format is `ProfileState.schema` (1), migrated forward in JS on
  open (`migrateBundle`, one function per step over the whole bundle). A
  profile written by newer code (data schema or store layout) is refused
  with `schema_too_new`, never wiped and never replaced by an empty memory
  profile. `openProfileBackend` falls back to memory only when the browser
  has no usable IndexedDB (missing, or the open fails with `SecurityError`,
  `InvalidStateError`, `NotSupportedError` or `NotAllowedError`: private
  mode, storage denied); `service.persistent` tells the UI to warn. An open
  blocked by another tab is reported (`storage`), and any other open error
  is retried twice (50 ms, 100 ms) and then reported (`storage`): an empty
  memory profile must never hide the real one. The UI can offer
  `memoryProfile()` explicitly.
- **Every write is one transaction with a revision check.** The service
  reads the state, applies the change to a copy and commits state, matches
  and cells in one readwrite transaction that first checks the stored
  `revision`. If another tab wrote in between, the commit aborts with
  `conflict` and the operation reruns on fresh data (up to 8 times). So
  two tabs claiming the same match pay once (tested on fake-indexeddb and
  with a counting backend). Operations in one tab are also queued.
- **Card instances**: `<profile id prefix>-<kind><seq>` ids from a counter
  in the state (no randomness, stable in tests). The provenance stamp holds
  district, city, wave, tier, population saved, MVP card and the **local
  day** (`YYYY-MM-DD`, no time of day). The match id is kept on the crate
  record, not on the stamp, so a traded card doesn't carry a link to the
  match (and its centre). Starter cards: `source: "starter"`, `stamp:
  null`, `accountBound: true`, `tradeable: false`, `salvageable: false`,
  granted with the deck "Civil Defence Issue" when the profile is created
  (one commit that requires no existing profile, so it can't happen twice).
- **Place input contract: the privacy guarantee.** `MatchSummary.city` and
  `.district` (and `DailyEvent.city` / `.district`) come **only** from the
  place search's administrative fields, never from `road`,
  `house_number`, `postcode`, `display_name` or free text. The helper is
  `placeFromGeocoder(address, cityResult?)` (`web/src/profile/place.ts`):
  it reads a Nominatim-style `address` object, city = the first of `city`,
  `town`, `village`, `municipality` that sanitises to a name; district = the
  first of `suburb`, `city_district`, `borough`, `quarter`, `neighbourhood`
  that sanitises to a name other than the city ("" if none). Other keys
  are never read. Another geocoder maps its own admin levels to the same
  two fields. A blacklist sanitiser can never be complete and also hits
  real towns ("Piazza Armerina", "Road Town"), so the guarantee is this
  contract; `sanitizePlace` is defence in depth behind it. Tested on
  Nominatim-shaped addresses for Paris, Barcelona, Tokyo, Seoul, Istanbul,
  Moscow, Shanghai, Jakarta, London and New York: no output holds the
  road, house number or postcode.
- **`cityId` is an admin relation or nothing**: only
  `osm:relation:<1–12 digits>` is accepted (`isCityId`), in `claimMatch`,
  `cityProgress` and `cityKeyOf`. Any other value (a node or way id, an
  address pasted in by mistake) is ignored, not stored in the match
  history, and the city is keyed on its sanitised name. `placeFromGeocoder`
  sets `cityId` only from a city-level result with `osm_type ===
  "relation"` and an `addresstype` of city, town, village or
  municipality. Fail-closed: a result without `addresstype` (Photon, older
  Nominatim `format=json`) gives no `cityId`, since a building
  multipolygon relation would pin the player's address.
- **Stamp sanitiser** (`sanitizePlace(raw, field)`): defence in depth, not
  a complete street detector. Two modes. `"district"` (default) is strict:
  a street-looking segment is dropped, privacy before a pretty name.
  `"city"` is lenient, because the city field is an admin name and many
  towns start with a street word ("Strada in Chianti", "Plaza Huincul",
  "Crescent City", "Neustadt an der Weinstraße"): numbers and postcodes
  still go, a segment with a street abbreviation or a hyphenated street
  suffix ("Main St", "ul. Długa", "Teheran-ro") still goes, and a
  street-looking segment is skipped only when another segment is left
  ("Rue de Rivoli, Paris" → "Paris"; "Piazza Armerina" stays). In the
  city mode `Ave` starts a street only with a dot ("Ave. Foch" goes, the
  town "Ave Maria" stays). The city
  mode keeps a parenthesised qualifier, so the city key tells "Halle
  (Saale)" from "Halle (Westf.)". A numbered district that is the whole
  field, `<one word> <1–2 digits>`, keeps its name ("Praha 1" → "Praha",
  "Wien 3" → "Wien"); in a longer address the segment still goes ("Unter
  den Linden 77, Berlin" → "Berlin"). A segment starting or ending with an
  admin word (`Kreis`, `County`, `Mahallesi`, `Okrug`, ...) or in a short
  list of admin names with a street suffix ("Landstraße", Vienna's 3rd
  district) is never a street. Postcode patterns are removed (UK, Canada, NL, PL, PT,
  SE/CZ, US ZIP+4, any 3+ digit run); a segment (split on `, ; / | ( )`
  and ` - `) is dropped whole when it holds a house number or looks like a
  street (street words in a dozen languages next to a name, glued suffixes
  such as `-straße`, `-straat`, `-gatan`, abbreviations such as `St`, `Bd`,
  `ul.`); the first segment left is kept, minus every token with a digit.
  Also covered: Catalan (`carrer`, `passeig`, `avinguda`, `plaça`,
  `rambla`, `travessera`), dotted Italian and Spanish abbreviations (`V.le`,
  `P.za`, `C.so`, `Pº`/`P.º`, `Ctra.`), French `Imp.`, `Fbg`, `Rte`,
  Japanese `-dōri`, Korean `-ro`, `-gil`, `-daero` (only hyphenated: "San
  Gil" stays) and Chinese `Lu`, `Jie` as the last word ("Nanjing Lu";
  "Lu County" and "Lu-kang" stay). Review 2 added, where they don't hit a
  real name: Russian `ул`, `пр`, `наб`, `пер`, `ш` (with or without a dot,
  first or last), `улица`, `проспект`, `ulitsa`, `prospekt`; Turkish
  `Cd.`, `Cad.`, `Sk.`, `Blv.`, `Bulvarı` (dotless ı is folded), `Caddesi`,
  `Sokak`; Hungarian `út`, `u.`, `utca`; `Jalan`, `Jln`, `Jl.`, `Soi`,
  `Thanon`, `Đường`, `Phố`; `Marg`, `Path` (last word only), `Rehov`,
  `Sderot` (first word only: Sderot is a city); `-kaidō`, `-suji`;
  `Str.` last; `Pso.`, `Pg.`, `Rbla.`, `Avgda.`, `Ptge.`, `Calz.`,
  `Calzada`, `Jr.`, `Jirón`, `Diag.`, `Tv.`, `Lgo.`, `Pç.`, `Calçada`,
  `Ladeira`, `Sq.`, `All.`, `Ch.`, `Fg`; `Fondamenta`, `Salizada`; glued
  `-damm`, `-ufer`, `-dajie`, `-hutong`, `-suji`. **Skipped on purpose**:
  glued `-lu` (Honolulu), glued `-kaido` (Hokkaido), the word `Faubourg`
  (official Paris quartiers "Faubourg-Montmartre", "Faubourg-du-Roule";
  `Fbg`/`Fg` stay), `mahallesi` (it means neighbourhood: "Caferağa
  Mahallesi" is a district), and glued Finnish `-tie` without the genitive
  `n` (`-ntie` is kept: "Mannerheimintie" goes, "Carnoustie" stays).
  A lone street abbreviation ("Rd") names nothing and is skipped. District suffixes (`-gu`, `-ku`, `-dong`) are not street
  markers ("Gangnam-gu" stays). The tests check a hand-written list of real
  street names with their expected output, and a list of districts that
  must stay ("Roppongi", "Le Marais", "Gràcia", "Montmartre", ...), on
  top of the fuzz test. **A stamp never shows a digit**: ordinals go too,
  and when one goes the division word next to it goes with it ("Paris 4e
  Arrondissement" → "Paris", "1st Arrondissement" → "", so the stamp falls
  back to the city), rather than a mangled "Paris Arrondissement".
  Vietnamese `Quận`, `Phường`, `Huyện` are division words too ("Quận 1"
  → "", the stamp falls back to the city).
  A street word alone is a town ("Rue", "Largo"), and "St" counts only in
  last position ("St Albans" stays). Accepted false positives: areas named
  after a street ("Earls Court", "Jalan Besar") fall back to the city in
  the district field. Limit: a bare street name with no marker and no
  number ("Strøget"), or a street word in the lenient city field, is not
  caught; the input contract keeps those out. Match history stores the
  sanitised names too, so no screen can show a street. Lore writes the wave
  as a word ("the eighth wave"), so a lore line has no digit at all; a test
  checks every template is free of street words.
- **Decks**: named lists of instance ids. Ownership is checked by the
  profile (`not_owned`, `duplicate_instance`), then the core's rules run on
  the card ids of the owned, distinct instances. The validator is injected
  (`validateDeck: (cardIds) => DeckError[]`, sim-core's `validate_deck`
  through WASM in T5); the default is `mirrorValidateDeck`, a TS mirror of
  `CardDb::validate_deck` with the same error shape
  (`{ error: "wrong_size", ... }`, sim-core's serde tag) and the same
  order. `profile_deck.test.ts` replays the cases of `t3_cards.rs`.
- **Payout** (`computePayout`, numbers in `rewards.json` → `payout`):
  `furthest_wave_tickets[furthestWave − 1]` + `cleared_tickets` if wave 8 was
  won + `min(max_civilian_tickets, floor(max(savedPerWave) /
  civilians_per_ticket))` + `no_retry_bonus_tickets` if cleared with 0
  retries. Defaults: 0,1,1,2,2,3,3,4 by wave, +2 cleared, 1 per 4000
  civilians up to 4, +2 no retry: 12 tickets for a perfect clear, 4 for
  quitting in wave 4 with 8000 alive, 0 for quitting in wave 1 (no farming
  by starting and quitting). Civilians use the max over waves, not the sum:
  survivors carry over, a sum would count them up to 8 times. The tier
  doesn't change the ticket count: harder tiers pay better crates, not more
  of them. Idempotent on `matchId`: a second claim (even with other
  numbers) pays nothing and returns the first payout with `paid: false`.
- **Tickets carry their provenance** (match, sanitised district and city,
  tier, wave, population saved, MVP, local day), so the crate a ticket opens
  can name where it was recovered and stamp its cards, whenever it is
  opened.
- **Daily caps** (`rewards.json` → `daily`): first blood 1/day (1 ticket),
  wave victory 5/day (1 ticket), match victory 5/day (2 tickets, counted by
  `claimMatch` for a cleared match). The day is the **local day** from an
  injectable clock (`now()` and `utcOffsetMinutes()`), and it **never goes
  backwards**: the effective day is the later of today's local date and the
  stored day. Flying west after midnight (or setting the clock back) can't
  reopen a day whose caps are used; flying east starts the next day early,
  once. The stored day is held only while it is plausible: at most one day
  ahead of today's local day (or no later than today at UTC+14, for the
  date line). Further ahead, the clock was wrong when it was stored (set a
  year ahead, then corrected) and today is used, so the caps don't freeze
  for a year; the cost is one extra set of caps per such clock change, which
  the server (its own clock) removes. `recordDailyEvent` checks its event
  like `claimMatch` does: a known tier that is unlocked (`tier_locked`
  otherwise), an integer wave 1–8, a non-empty match id and a finite
  population ≥ 0 (`bad_summary` otherwise). Each event has a key (`wave_victory:<match>:<wave>`,
  `match_victory:<match>`, `first_blood:<day>`) kept for all time, so a
  retried or restarted wave never counts twice, even the next day.
- **Crates**: one ticket opens one crate of `cards_per_crate` (3) cards;
  the Hometown crate has `hometown_cards` (5), needs a cleared match in the
  history and is granted once per profile (the UI decides which match is
  the player's own address). Each card: rarity from the tier's odds
  (`rewards.json` → `crates.odds`, cumulative against one 24-bit float),
  then a card of that rarity uniformly in `cards.json` order, then foil
  against a second float. A ticket that can't open a crate (unknown tier or
  source, from a corrupt profile) is skipped by `openCrate()` and refused
  with `bad_ticket` by `openCrate(id)`; `rollCrate` and `crateLore` throw
  `bad_ticket` on it before the RNG moves. Lore: a template of the crate's source picked
  with the same RNG. The RNG is a **PCG32 port of sim-core's** (same
  seeding, same `below`, checked against the reference stream), stream
  `CRATE_STREAM`, seeded once per profile from `crypto.getRandomValues`
  (injectable), its state saved in the profile after each crate. It never
  sees the match seed: crates are not part of replays. Harder tiers: fewer
  commons, more rares, legendaries and foils (a test checks the table is
  monotonic and frequencies over 40 000 rolls are within 5 σ).
- **Difficulty tiers**: Recruit, Veteran, Elite, Nightmare. A tier unlocks
  when a match is cleared on the tier below (stored as the highest cleared
  tier index); claiming a match on a locked tier is refused. The
  multipliers are in `config.default.json` → `difficulty.<tier>`:
  `population_multiplier` (a factor on `match.population_multiplier`),
  `outbreak_scale` (number and size of outbreak clusters) and
  `fatigue_scale` (how much civilians slow down). The profile only reads
  them (`difficulty(tier)`); the sim consumes them later. sim-core's
  `Config` ignores the new key (no `deny_unknown_fields`).
- **Coverage grid = the map block grid** (`map/blocks.ts`, ~251 m cells),
  not a coarser one: a wave-8 disc (1300 m) is about 84 cells, Paris
  (105 km²) about 1700, so 75% of Paris takes about 15 non-overlapping
  matches, the 10–20 of GAMEPLAY.md. `defendedRadiusM` must be finite and at most
  `wave8_radius_m` × 1.5 (1950 m, `ProfileTables.maxDefendedRadiusM`, read
  from `config.default.json`), else `bad_summary`: the cells are
  enumerated from the radius. An unknown tier is a `bad_summary` too. A
  cell counts when its **centre** is
  inside the defended radius (not when it merely touches the disc), so
  the covered area matches the disc's on average (within 15%, tested). Only
  cleared matches add coverage. Each cell keeps its highest tier and its
  highest tier per city key (a cell on a border can count for two cities).
  `coverageInBox` reads the box's candidate cells (or scans all when the box
  spans more than 20 000 cells).
- **City cleared**: the area of the cells counted for the city at a tier or
  harder, over the city's area, ≥ `coverage.city_cleared_fraction` (0.75),
  one achievement per tier. The city key is the place search's `cityId`
  when it is an accepted `osm:relation:<digits>`, else the folded
  **sanitised** name ("Paris" = " PARIS " = "12 Rue de Rivoli, 75004 Paris";
  "Halle (Saale)" ≠ "Halle (Westf.)"): the key is stored in cells and
  achievement ids, so it goes through `sanitizePlace(city, "city")`
  like every other place name, in `claimMatch` and in `cityProgress`
  (which also returns the sanitised name). A city that sanitises to nothing,
  with no id, still adds coverage but tags no city. Homonyms in different countries merge until ids are
  passed. The area comes from an injected lookup (km², OSM admin boundary
  later); when it is unknown the **placeholder** `placeholder_city_area_km2`
  (100 km²) is used and the achievement is **provisional**. A provisional
  achievement becomes final when a later claim in that city has the real
  area and it still holds, and is dropped if the real area shows the city
  isn't cleared; final achievements are never taken away.
- **Privacy**: coverage cells and match centres stay in the local profile;
  nothing in `web/src/profile/` sends anything anywhere. The comments on
  `ProfileService.coverageInBox` and in `coverage.ts` say what a server
  would publish: aggregates only (the combined liberation map, per-city
  percentages over all players), never one player's cells or centres.
- **Match history**: `listMatches` (newest first, no run record) and
  `getMatch` (with the run record, opaque JSON until T4). `exportProfile` /
  `importProfile` dump and restore everything (state, matches, coverage, RNG
  state, claimed ids) for debugging; an older export is migrated, a newer
  one refused. The export reads the three stores in one transaction
  (`ProfileBackend.snapshot`). An import is validated in full after
  migration and before the commit (`validateBundle`: every state array,
  the counters, the RNG hex, the daily shape, deck `instanceIds` as
  strings, each cell's id, tiers and bounds, and each match in full:
  `checkSummary` with the same radius bound and card list as `claimMatch`,
  `cleared` a boolean, `claimedAt` an ISO date, `payout` five counts).
  Instance, deck, ticket, crate, match and cell ids must be unique, and
  the export's `schema` must equal `state.schema`. The place contract
  holds for imports too: a match `cityId` that fails `isCityId` is
  dropped, `summary.city` and `summary.district` are sanitised again
  (city and district mode), and every coverage city key must match
  `^(id:osm:relation:\d{1,12}|name:.+)$`. Anything malformed is
  `bad_import` and the current profile is left untouched (so a summary
  without `savedPerWave` can't be imported and crash
  `claimHometownCrate`). A valid export round-trips, fresh and after
  claims and crates, on memory and on IndexedDB (tested).
- **Import sanitises every place-bearing string, not only match
  summaries.** A hand-edited export can put an address anywhere, and card
  stamps are the provenance shown on tradeable cards. `validateBundle`
  also: sanitises again each instance stamp and each ticket (`district`
  in district mode, `city` in city mode; `mvpCard` must be `null` or a
  card); rebuilds each crate's lore (`rebuildLore`, crates.ts: the lore
  template the line reads as, with `{place}` made again from the sanitised
  stamps of the crate's cards, else from its match, keeping the wave word
  and tier name, which can only be fixed words), and refuses a line that
  reads as no template (other tables) when `looksLikeAddress` is true;
  sanitises each achievement `city` and refuses an achievement whose
  `cityKey` fails the key pattern, whose `name:` key isn't
  `cityKeyOf(city)`, or whose `id` isn't `city_cleared:<cityKey>:<tier>`
  (achievement ids must be unique too). A coverage `name:` key that isn't
  `cityKeyOf(sanitizePlace(<name>, "city"))` is **dropped** from its cell,
  not refused: the cell and its tier stay, only that key's progress goes
  (a cell's city entries are derived data; re-keying it to the sanitised
  name could credit another city). A key that fails the pattern is still
  refused. Sanitising is idempotent, so a valid export still round-trips
  byte for byte (tested, with a profile holding stamps, tickets, both
  crate kinds, an achievement and coverage, all hand-edited with "12 Rue
  de Rivoli, 75004 Paris"). Not place fields, left as they are: deck
  `name` (the player's own text), ids and dates, and the run record
  (opaque JSON until T4).
- **Summary field types**: `checkSummary` also requires `savedPerWave` to be
  finite integers ≥ 0 (no `Infinity`), `city` and `district` to be strings
  and `mvpCard` to be a card id of `cards.json` or `null`;
  `recordDailyEvent` requires string `city` and `district`.
- **Data tables**: `rewards.json` at the repo root (next to `cards.json`):
  payout, daily caps, crate odds, foil chance, lore templates, coverage
  threshold and placeholder area. `checkTables` validates them when a
  service is created (odds sum to 1, every tier present, lore not empty).

## Profile UI (T7b)

The profile library (T7a) wired into the page: `web/src/ui/profileui.ts`
(the map screen's match setup, the screens, coverage, the payout panel,
the test hook's `profile`), `web/src/ui/profilematch.ts` (match id, daily
events, the summary and the one claim per match),
`web/src/ui/deckvalidator.ts` and `web/src/ui/profile.css`. `main.ts` only
calls `matchSetup()`, `startMatch()`, the tracker's `abandon()` /
`onStatus()` / `onPhase()` and `onResult()`.

- **Opening.** `LocalProfileService.open` at page load, with sim-core's deck
  rules injected (`validateDeck`). When IndexedDB is unavailable the library
  falls back to memory and the map screen says the profile is temporary;
  when the open fails (`schema_too_new`, `storage`) the screen says why and
  offers **Use a temporary profile** (`memoryProfile()`), never silently. A
  match can't start without a profile.
- **The core's deck rules through WASM.** `sim-wasm` exports
  `validate_deck(card_ids_json) -> errors_json` (marshalling only:
  `CardDb::validate_deck` on the embedded cards, parsed once; `bad_deck`
  for anything but an array of strings). The page loads the web WASM build
  once on the main thread too (the worker has its own instance) and wraps
  it as the profile's validator; if it fails to load, the TS mirror (same
  rules and messages) is used with a console warning. The cases of
  `t3_cards.rs` are a shared fixture,
  `crates/sim-wasm/tests/fixtures/deck_cases.json` (decks and expected
  errors, written from the mirror with `UPDATE_FIXTURES=1`): the WASM test
  (`wasm_validate_deck_matches_the_cases`) checks the core gives exactly
  those errors, and `deck_wasm.test.ts` checks the mirror and the web WASM
  build give them too, plus 2,000 random decks on which WASM and the
  mirror agree. The "three legendaries" case needs a custom card table and
  stays in the mirror test only.
- **Match setup** (map screen, under the built-in levels): the deck (every
  saved deck; the starter deck by default), the difficulty (a select with
  **only the unlocked tiers**) and **This is my hometown** (a checkbox,
  read when the match starts). The active deck and tier are browser
  preferences in `localStorage` (`ztd.activeDeck`, `ztd.tier`), not
  profile data. A stored tier that is not unlocked (another profile
  imported) falls back to Recruit.
- **Every match is set up by the profile.** `newMatch` (a level, Enter or
  New match, Retry after a load error) asks `matchSetup()`: the active
  deck's card ids (`deckCardIds`, which refuses an illegal deck: the
  loading card then says 'The deck "…" is not legal: …. Fix it in the deck
  builder.' and no match is built), the tier (refused if locked) and the
  multiplier, then sends `init {setup: {seed, deck, population_multiplier}}`.
  The setup now waits for IndexedDB, so `newMatch` first sends `stop` to
  the old match (after asking for its record, see the claims): the old
  match must not keep posting its state while the new one is set up. A
  setup overtaken by another new match or by ← Map is dropped (`matchGen`).
- **The multiplier** is `Math.fround(match.population_multiplier ×
  difficulty[tier].population_multiplier)` (an f32, as the server will
  compute it for `ExpectedRun.population_multiplier`), checked against the
  verifier's range [0.25, 4] × the base before the match is built: 0.3,
  0.375, 0.45 and 0.6 for the four tiers with the default config. Recruit
  gives the f32 of 0.3, the config's own, so the T5 match and its hashes
  are unchanged (the full-match test still verifies).
- **`outbreak_scale` and `fatigue_scale` are not wired.** They are not sim
  inputs: making them so changes what a record replays, so they must
  become setup or `Config` fields with a `SIM_RULES_VERSION` bump (Run
  records (T4), "The config hash covers what the sim reads"). The match
  setup shows the tier's population factor and "Outbreak and fatigue
  scaling: coming soon"; the Progress screen lists their values as coming
  soon.
- **Place names.** The profile's `city`, `district` (and `cityId`) come
  only from `placeFromGeocoder` (`adminOf` in profilematch.ts):
  - the place search now asks Nominatim with `addressdetails=1` and keeps
    `placeFromGeocoder(result.address, result)` of the chosen result: the
    admin fields only, and a `cityId` only when the result itself is a
    city relation (the player searched the city; an address result gives
    none, fail-closed as in T7a);
  - a dropped pin's reverse geocode is now at **zoom 14** (suburb, an admin
    level) with `addressdetails=1`, so the answer names no street at all;
    its admin fields give the city and district, its display name the
    pin's label (which used to be street level, at zoom 17). If the reverse
    fails, the match has an empty city and district (it pays and is
    stored, but tags no city);
  - the built-in levels have fixed names: Le Marais / Paris, and "" / Le
    Vésinet, with no `cityId`: a searched "Paris" (keyed on its relation)
    and the Marais level (keyed on the name) are two city keys until a city
    lookup gives the level an id;
  - the display label (`Place.name`, from `display_name`) never reaches the
    profile. It is for the page's titles only (the pin, the game screen's
    place line). The run record carries the map's shell, and the profile
    stores the record, so a streamed shell's `name` is the constant
    `"streamed"` (`STREAMED_SHELL_NAME`, stream.ts), not the label (it used
    to be the label, so a searched address put its street and house number
    into every stored record). The verifier ignores shell names
    (`shells_equal` and `shell_hash` compare centre, radius, bounds and
    fences only), so verification is unchanged. The map bundle carries the
    same shell. Downloaded file names use `placeLabel(district, city)`, not
    the label. The last place remembered in `localStorage` (the map
    screen's pin, a UI convenience outside the profile) keeps the label for
    its title and its admin names, which go through `placeFromGeocoder`
    again when read back.
  Tests: Nominatim-shaped results with a road, a house number and a
  postcode give only the admin names (unit); the E2E routes the search and
  the reverse geocode to fixture answers and checks the pin's admin names
  and the request parameters; a streamed match started from a searched
  house ("12, Rue des Rosiers … 75004") stores a record whose shell is
  `"streamed"`, and no street, house number or postcode appears in the run
  record, the history entry, the profile export or the map bundle (E2E).
- **Match id and daily events** (`MatchTracker`). A UUID is made when the
  match is sent to the worker (`startMatch`); retries and restarts stay in
  the same match. The first status with `zombies_killed > 0` reports
  `first_blood` (once per match; the profile counts it once a day); each
  wave won (`wave_won`, or wave 8's `match_won`) reports `wave_victory`
  with that wave's end civilians (once per wave per match; the profile
  keys it per match and wave too, so a retried wave never counts twice).
- **One claim per match.** Wave 8 won claims at once ("cleared"). Leaving a
  match claims it ("abandoned") when it made progress: a wave started, won
  or lost, or a retry or restart (`hasProgress`; a wave-1 prep where cards
  were only placed is no claim and leaves no history). Leaving is ← Map
  (and New location), a new match (another seed, or New match), and
  entering another level while one is on screen. The tracker takes the
  snapshot and posts the `record` request synchronously, before the
  worker's `stop` or `init`, so the record is the abandoned match's (the
  worker answers a record at once, in message order). The claim is marked
  sent before the profile call, and the profile is idempotent on the match
  id, so a match is paid once whatever the UI does (a second claim pays
  nothing and returns the first payout).
  **The old match's messages.** A new match sends `stop`, then waits for
  the profile (IndexedDB) before its `init`. The old match's `status`,
  `state` and `placements` that were already queued arrive in that window.
  They used to put the old status back, so leaving the new match at once
  claimed it as "abandoned, paid" with the old match's data, and daily
  events could be credited to it. Now every `init` carries a `match` id
  (the page's match generation). The worker tags every message it posts
  with the id of the last `init` (0 after a `stop`), and the page drops
  every match message whose id is not the match on screen (none between a
  `stop` and the next `init`). Defence in depth: the tracker reports a
  daily event, or claims a match, only once it has seen a status after
  that match's own `ready` (`MatchContext.live`). E2E (each exit path,
  hook `newMatch`, a new seed with Enter, New match): during a running
  wave the main thread is kept busy for 300 ms, then the new match starts
  and ← Map is pressed as soon as it has an id. The old match only is
  claimed, and the new one is nowhere in the profile. Each guard alone
  passes the test, and with both removed it fails. Closing the tab is not a claim
  (IndexedDB can't be written reliably on unload): that match is lost, as
  an issued but never submitted server run counts as abandoned.
- **The summary** (`buildSummary`) comes from what the worker reported:
  waves won are the distinct waves with a won result (a retry drops the
  retried attempt's result, a restart drops them all), `savedPerWave` their
  end civilians, `retries` the wave retries plus match restarts,
  `defendedRadiusM` the ring radius of the last wave won (capped by the
  profile's bound), the centre the level's (or the shell's). The **MVP
  card** is the armament whose garrisons still on the map have the most
  kills (the towers' kill counts mapped to their garrison's card; ties by
  card id). The core keeps no per-card kill count, so tactical cards and
  pulled-down garrisons don't count, and a match without a garrison kill
  has none. It is cosmetic (it goes on stamps); a server derives it from
  the replay.
- **Rewards are not verified locally.** The claim stores the record but
  does not replay it first: the profile is the player's own data on their
  machine (IndexedDB can be edited anyway), and a replay costs what
  playing cost (about 5 s for a Marais match, minutes at 1.3 km, on the
  main thread or a second worker while the player is in the next match).
  The server re-runs every record before it pays (Run records, "What the
  server must check"). The E2E tests verify the stored records headless
  instead.
- **The payout** is shown where the claim happened: in the match panel
  after wave 8 (tickets with the breakdown by furthest wave, clear,
  civilians and the no-retry bonus, the match victory daily tickets,
  unlocked tiers, new achievements), or in a panel over the map screen for
  an abandoned match (also shown in a match after New match). "Already
  claimed: this match pays nothing more" when the profile says `paid:
  false`.
- **Hometown crate.** When the match was started with "This is my
  hometown" checked and it is cleared, the payout offers **Open the
  Hometown crate** (`claimHometownCrate(matchId)`, once per profile; the
  button is hidden once it was claimed). The checkbox is the player's
  word: nothing compares the place with an address.
- **Screens** (one modal on the map screen, with tabs): **Deck builder**
  (the collection grouped by card with owned and in-deck counts and Add,
  which prefers the newest stamped copy; the deck grouped by card with
  Remove; the live `checkDeck` problems in words with card names; Save,
  not for the starter deck, which can only be copied with "New deck from
  this one"; Save as new deck; Use for matches, only for a saved, unchanged
  and legal deck; Delete); **Collection** (every instance: name, rarity,
  foil, account-bound or its stamp: place, wave, tier, civilians saved,
  MVP, date); **Crates** (tickets, Open a crate with its lore and the three
  new cards, the crates opened); **Match history** (place, tier, cleared or
  abandoned in wave n, waves won, retries, saved, tickets, MVP, and
  Download run record from the stored record); **Progress** (tiers, the
  cities of the cleared matches with their defended share per tier,
  *provisional* while the area is the placeholder, achievements).
- **No map bundle in the history.** A streamed match's map (the shell and
  up to ~110 blocks) is several MB; the history stores only the run
  record, so the map bundle is still downloaded from the match panel at
  the end of the match (Streaming map (T6b)). The history says so.
- **Coverage on the map screen**: **Show my coverage** draws the
  `coverageInBox` cells of the visible map as a MapLibre fill layer
  coloured by the cell's highest tier (Recruit green, Veteran blue, Elite
  purple, Nightmare red), refreshed on every map move and after each
  claim, hidden during a match.
- **Test hook** `window.__zt.profile` (`ProfileHook`, testhook.ts):
  `state()` (cards, tickets, decks, active deck, tier, unlocked tiers,
  history count, hometown claimed), `settle()`, `claims()`, `match` (id,
  tier, deck, multiplier, place names), `coverageDrawn`, `payoutText`, the
  screens (`openScreen`, `closeScreen`), `setTier` / `setDeck` /
  `setHometown`, `claimAgain(matchId)`, `getMatch`, export / import and
  `refresh`; plus `__zt.picked` (the map screen's pin with its admin names)
  and `__zt.backToMap()`. The one test-only power is
  **`fastForwardClear()`**: it claims the match on screen as cleared with a
  synthetic 8-wave summary (and the real record) through the same claim
  path and payout panel. It writes the profile only, never the sim, and
  the real 8-wave clear stays in the suite (match.spec.ts checks its
  claim, the Veteran unlock, coverage and the history's record).
- **`crateLore` replacements (T7a review).** `{place}`, `{wave}` and
  `{tier}` are replaced with functions: a replacement string expanded `$&`,
  `` $` ``, `$'` and `$$` in a place label ("Saint-$&-Ville" read
  "Saint-{place}-Ville"). A unit test checks each pattern comes through as
  is.
- **Tests.** Unit: `deck_wasm.test.ts` (above), `profile_match.test.ts`
  (the summary, the MVP card, progress, the geocoder's admin names, and a
  tracker on a memory profile: first blood and wave victories once, one
  clear paid once, a pristine match never claimed, an abandoned match paid
  once and a second claim paying nothing), the `crateLore` test. E2E
  (`profile.spec.ts`, all three browsers; M1 Pro, the whole suite on three
  workers while other agents' builds shared the machine, load 4–10):
  1. a new profile: the starter deck (20 account-bound cards), only Recruit
     offered; an illegal deck (19 cards) refused by the deck builder and,
     imported, at match start (1–2 s);
  2. wave 1 won by the bot, then ← Map: first blood and wave victory
     tickets, the payout once, `claimAgain` pays nothing, a pristine match
     left is no claim, and the history's record verifies with the native
     `sim-headless verify` (4 s Chromium and WebKit, 8–15 s Firefox);
  3. a fast-forwarded clear with "This is my hometown": Veteran unlocked,
     the Hometown crate (5 cards), coverage drawn, a crate opened (stamps
     with the district and city, no street in stamps, lore or the screen),
     a deck built with a crate card in the builder used in a Veteran match
     (the record's `setup.deck` and multiplier 0.375), Elite unlocked by a
     Veteran clear, the city provisional on Progress (2–6 s);
  4. the place search and a dropped pin answered by fixture Nominatim
     results: admin names only, `addressdetails=1`, `zoom=14` (1–2 s).
  `match.spec.ts` (the real 8-wave clear) also checks the record's deck and
  multiplier, the one claim with no no-retry bonus, Veteran unlocked,
  coverage, and that the history's record equals the panel's (30 s
  Chromium and WebKit, 1.1–1.4 min Firefox, as before). Whole suite: 75
  tests in 13.6–16.6 min, green twice. One run had a WebKit failure in
  T5's "phase buttons" test (the Pause click did not register, in a 17 s
  run of a 4 s test under load); it passed 6 of 6 when rerun alone.

## Replay viewer and first session (T8)

- **The replay is sim-core's verifier, stepped.** `record::Replayer` is
  `replay_with` cut into steps: `Replayer::start(record, map, expected,
  cfg, cards, limits)` makes every check that needs no simulation and the
  map's, and builds the match from the record's setup on the given map;
  each `step(&mut match)` applies the action due on this tick, else steps
  one tick, else (at `end.tick`) makes the final checks, with the same
  checks in the same order as before. `replay_with` is now a loop over
  it (every T4 test, the golden record and the tamper tests unchanged).
  Every check that passes is kept as a `ReplayCheck {attempt, wave, tick,
  what: prep|end|final, hash, result}`; the first failure ends the replay
  and every later step returns it. The replayer doesn't own the match, so
  the viewer renders it between steps; `check_start` makes the opening
  check (attempt 0's prep) without stepping, so a record that diverges at
  tick 0 still shows its map.
- **In the browser** the worker runs it: `init` with `replay {record}` (and
  the map: the level, or the shell and every block of the record) builds
  `WasmMatch.replay_level` / `replay_chunks` (marshalling only: a
  `WasmMatch` holding a `Replayer`). `replay_run(max_ticks, max_actions,
  max_ms, stop_wave)` steps it within those budgets and returns the new
  checks, the position and the outcome (summary or `VerifyError` JSON).
  The worker's replay loop: the panel offers 1×, 4× and Max. 1× and 4×
  step that many ticks per 50 ms like a played match, one action per
  slice and then a hold of 400 ms / speed (the browser never steps prep,
  so a whole prep's plays are on one tick: the hold lets them be
  followed; the hold drops the slice's leftover time, so no catch-up
  turn follows it); Max runs 40 ms slices back to back. The replay speed
  is kept apart from the played speed (each carries over to the next
  match of its kind), so a replay at Max never makes the next played
  match run flat out;
  Step (`replay_ctl step`) is one tick plus the actions due before it,
  paused; Jump to wave n runs at Max until wave n's prep opens
  (`stop_wave`), then pauses, and a jump to the current wave or before
  rebuilds the match from the record first (the replay only goes
  forward), already paused (wave 1) or already jumping, so no slice
  without a stop wave runs after the rebuild. Pause works in any phase. The worker posts the usual
  `status` / `state` / `placements` / `geometry`, so the game view draws
  the replay as it draws a match, plus a `replay` progress message.
- **Read-only, and never the profile.** In replay mode `WasmMatch.apply`
  and `add_buildings` are refused (`read_only`), the worker answers every
  `action` with that error and ignores `chunk`, and the page hides the
  match controls (seed, start, retry, restart, speed buttons, mulligan,
  the tools panel and the result panel), renders the hand without click
  handlers, and never calls the match tracker (no claim, no daily event:
  `ready`, `status` and phase changes skip it). The history's Replay
  button only reads the stored record (`getMatch`). The E2E tests compare
  the whole profile state before and after a replay.
- **The checks on screen.** One row per recorded attempt (plus the
  attempt open at the end of a record that stops in a prep or a wave)
  with a prep and an end dot, and a last row for the end of the record:
  grey until reached, green when the replay made that check, red at the
  `diverged` error's attempt and check (`what`: wave, start tick or prep
  hash is the prep dot; end tick, result, end hash, extra or missing
  attempt the end dot; phase and final hash the end row). The verdict
  line says "Diverged at attempt k (wave w), tick t: the end hash is X in
  the replay, Y in the record." (attempts numbered from 1 for people,
  the hook keeps the 0-based index), or the rejection's message for the
  other errors (illegal action, map hash...), or "Verified".
- **Where the map comes from** (`web/src/replay.ts`). A level run: the
  built-in level whose centre and radius are the record shell's (the
  verifier then compares them bit for bit and hashes the buildings), or a
  level file given with the record: offline. A streamed run: a map bundle
  given with the record ("Download map"), else **the browser's block
  cache** when it still holds every block of the record (projected on the
  record's centre, exactly as the loader did, on a shell rebuilt with
  `buildShell` for that centre), else the picker says it needs the bundle
  and how many blocks are missing. The cache is a convenience for one's
  own recent runs: a block refreshed since (new OSM data) changes the
  snapshot hash and the replay says `map_hash`; the bundle is the sure
  way. The files are told apart by content (a record, a bundle with
  `chunks`, a level with buildings), so they can be dropped together or
  one after the other.
- **The history has no map** (T7b): Replay on a streamed match tries the
  cache, then asks for the bundle in the picker, the record already
  loaded. The first-session test empties the cache first (the test hook's
  `clearMapCache`, map data only) so it goes through the bundle.
- **The first-session E2E** (`web/e2e/first-session.spec.ts`, all three
  browsers, offline): a new profile; the place search answered by a
  fixture Nominatim (the Marais centre, admin names Le Marais / Paris),
  picked and marked as hometown; "Start here" on the streamed 1.3 km
  shell with the fixture Overpass of stream.spec.ts (now shared in
  `e2e/streamfixture.ts`); 8 waves cleared on seed 1 by the test bot
  (`playPrep` through the hook), the first armament of wave 1 played with
  real clicks on the buildings the bot would have picked (so the plays
  are the bot's, and the Node check below predicts the browser run tick
  for tick); the claim (cleared, paid, Veteran unlocked, the no-retry
  bonus); the Hometown crate (5 cards stamped Le Marais, Paris, wave 8);
  the run record and the map bundle downloaded from the match panel and
  equal to the history's record; then the block cache emptied (test hook
  `clearMapCache`), Replay in the history, the picker asking for the
  bundle, the bundle given, the replay run at Max to the end with all 17
  checks green (8 attempts × prep and end, and the end of the record),
  the profile unchanged by it; and `sim-headless verify --chunks` on the
  downloaded files with the browser's attempt and final hashes.
- **Its map is a village**, the Marais buildings within 150 m of the
  centre (109 buildings, `villageLevel` in `test/unit/fixtures.ts`), on
  the full 1.3 km streamed map (109 blocks, all fetched). The test bot
  can't clear 8 streamed waves on the whole Marais fixture: under Node
  (the WASM build, the same bot), seeds 1–20 with the simple bot or with
  tactical cards (`zombieHotspot` every 40 ticks, as the T5 scenario)
  mostly lose the dense wave 2 or 3, and the best (seed 1) wins waves
  1–7 and then loses wave 8 in 43 ticks: about 200 civilians are left by
  then (nothing lives past 400 m, so the outer rings bring no
  newcomers), and wave 8's inner outbreaks take the wave under 15% at
  once. Filling the outer rings with sparse copies of the Marais (one
  building in 4 to 64, over the whole disc, only in the outer rings, or
  thinning the core too) made it worse: the bot can't protect those
  newcomers, so the waves that reveal them fall under 15%. On the
  village every civilian and every garrison is in wave 1's ring and the
  outer outbreaks have to come to them: seed 1 clears all 8 waves at the
  first try (5,106 ticks); with tactical cards seed 3 clears it too (one
  lost attempt), and a 120 m village clears seeds 1 and 2. It keeps
  what the test is about (a streamed place, the loader, the 1.3 km grid
  and its flow fields, the full loop) without needing a better bot.
- **Run times** (M1 Pro, one browser at a time or two in parallel; the
  sim is identical, 5,106 ticks in each): Chromium 1.5 min (8 waves
  33 s, replay at Max 26 s), WebKit 1.2 min (32 s, 24 s), Firefox
  5.9 min (8 waves 173 s, replay 163 s: Firefox's WASM is several times
  slower in Playwright's build, as in the stream test). No shortened
  Firefox variant was needed. Replaying the golden record (17,577 ticks,
  the Marais level) at Max takes 12 s in Chromium and WebKit and 72 s in
  Firefox (`replay.spec.ts`).
- **Whole suite after T8:** 90 tests (30 per browser) in 9.1 min on three
  workers, green twice in a row; in it the first session takes 93 s in
  Chromium, 74 s in WebKit and 371 s in Firefox. The report was
  regenerated with `report --quick` (6.8 min; the full one's scale bench
  takes about an hour) and has a new **8-wave match** section: the
  per-wave table of `sim-headless match --level paris-marais --seed 1`,
  the time to play it (3.9 s native) and to replay its record (3.9 s
  native, 5.2 s WASM under Node with `tools/verify-run.mjs`).
- **Manual check (T8, the dev server in the desktop preview, Chromium):**
  a Marais match played with clicks only (rifles, a mortar and a fence
  placed by building clicks and a drag; wave 1 lost twice, retried, won;
  wave 2 won), ← Map with its payout panel, the deck builder, a crate
  opened (three stamped cards), the history's Replay run at 4× then Max
  to the end with every check green. A golden-record replay dropped in
  the picker, a jump back to wave 3 and a tampered record (attempt 3 in
  red with both hashes) were checked the same way. Nothing needed fixing.
  Seen and left as is: a wave's result panel covers the toolbar, so ← Map
  needs Close first (T5 behaviour); the abandoned match's payout says
  "Furthest wave 3" after two waves won (T7a's rule: the wave reached).

## Match overlay

- **Hand and HUD out of `main.ts` first.** `web/src/ui/hand.ts` (`HandUi`)
  draws the hand from explicit state (hand cards, selection, the fence
  card out of the hand, keep marks, read-only replay) and reports card and
  keep clicks through callbacks; `web/src/ui/hud.ts` (`MatchHud`) draws the
  HUD and the match controls from the match status and reports Start,
  Pause, speed, Retry, Restart and Mulligan clicks. The rendering code
  moved as it was, reading its state argument instead of `main.ts`'s
  globals; the DOM, texts and keyboard behaviour are unchanged, and the
  match, match-ui, match-review and replay e2e specs are the proof. The result
  panel's buttons, the targeting and inspect panels and the window
  shortcuts stay in `main.ts`. Done before the Peek layout and Poster
  cards so those two can change the hand and the corner panels apart.
- **Poster cards and the card face module.** `web/src/ui/cardface.ts` is
  pure: from a card definition (cards.json) it returns the phase (prep, or
  wave for tactical cards), kind, rarity, cost, the stat keywords as
  `[keyword, display value]` and the optional sentence. Keywords by effect
  type: fence → length, toughness; garrison → buildings, range, damage,
  fire rate, then dead zone and splash when present; strike → delay, area,
  damage (∞ at 1,000 or more), burn (pulses × interval, in s) when it pulses
  more than once; unit → delay, scatter or route (its speed), range, fire
  rate. Each keyword id is also its icon's id in the one inline sprite
  (`ui/icons.ts`), with the kinds, phases, supply and rarity. The one short
  sentence is a new optional `line` on four cards in `cards.json`; sim-core
  ignores it (serde drops unknown fields, so the cards hash and the records
  are unchanged) and `text` stays for the other screens. Placeholder art is
  the prototype's flat SVG scenes (`ui/cardart.ts`); a card without one gets
  a kind-tinted gradient with its kind icon. The badge on a card the core
  says can't be played follows the core's check order: the phase it waits
  for ("Wave only", "Prep only"), otherwise "Needs supply"; the hand
  re-renders on a phase change, since the worker sends the hand before the
  status. Kind, rarity, phase and keyword names stay in the DOM as visually
  hidden text, for screen readers and the e2e tests.
- **Peek corner panels replace the toolbar and the two side panels.** The
  map fills the screen; the match sits in four small slate panels at the
  corners (`web/index.html`, drawn by `MatchHud`): top left the wave,
  phase and wave clock, a ring gauge of the share of civilians alive with
  the defeat line as a red tick drawn over the fill, wider than the ring
  so a red fill does not hide it (the exact share and threshold in its
  tooltip) and civilian stamina; top right civilians / infected / zombies
  with their map colours, Pause and the speeds; bottom left supply and
  Mulligan; bottom right deck and discard counts and a round Start wave
  button that reads "Wave running" (disabled) while the wave runs. The
  hand sits between the bottom corners. The tools panel's phase help is
  gone (the Start button and the hint say what to do).
- **Menu button for the rare actions.** Retry wave, Restart match, Back to
  the map, and the seed with New match, move into a menu opened from the
  top-left panel, with the retries and zombies-killed counts. It only
  closes on its button, Esc or a new screen, not on an item click, so a
  double click on Retry stays one retry on the same button (the phase
  buttons test).
- **Debug panel off by default.** Sim ms/tick, render fps, the flow field
  and spatial-hash toggles, Frame level and the fallback-mode badge moved
  into a debug panel at the right, hidden by default: `D` toggles it in a
  match, `?debug=1` opens it. Players never see them.
- **Targeting and inspect float at the top centre.** Both are compact
  panels stacked under the top bar (see "One layout grid"), so they
  cover neither the corners nor the hand. A replay shows the same layout
  with every match-changing control hidden (Start, Pause, speeds,
  Mulligan, the menu's Retry, Restart and seed) and the replay panel
  under the top-left corner.
- **Fonts by name, not bundled.** The overlay names Barlow Condensed and
  Barlow (the prototype's fonts) with condensed and system fallbacks; the
  font files are not shipped yet (the tests never hit the network, and a
  font package is a dependency of its own); the Poster cards keep their
  system font. Bundling them is left for later.
- **Targeting ring from the card face.** `cardFace(card).reach` is the
  weapon's range (garrison, and unit: the paratrooper's and convoy's own
  gun) or the strike's area, with the weapon's dead zone (0 without one);
  fences have none and keep their corner-by-corner drawing. While a card
  is selected the map draws it as one `reach` ScatterplotLayer centred on
  the pointer (the selection's `hover`, now set for every card), the dead
  zone a darkened disc inside, in the kind's colour (copied from
  style.css's `--kc`, as deck.gl needs RGB). Nothing is sent; the ring
  goes with the pointer leaving the map, Esc, or the play. A replay draws
  none (read-only: nothing is targeted).
- **Keyword tooltips: a glossary table in the card face module, one shared
  tooltip.** `GLOSSARY` in `web/src/ui/cardface.ts` holds every stat
  keyword and card part (cost, prep and wave, the three kinds, the four
  rarities, the card keywords Consumable and Surplus): name, icon, a short text for contexts with no card, and
  `long(card, numbers)`, the rule in plain words with that card's numbers
  worked out (hits per zombie = ⌈zombie HP / damage⌉, damage per second,
  one zombie every hits / fire rate s, ~cell HP / zombie fence DPS s per
  segment, burn total = damage × pulses, how far zombies run during a
  strike's delay; toughness words ≤150 low, ≤500 medium, ≤2,000 high,
  above very high). The numbers (`GameNumbers`) come from
  config.default.json and cards.json's deck rules, never from the UI code.
  The hand writes each icon's tooltip into `data-tip*` attributes with a
  tab stop, and the HUD sets the corner panels' texts; `ui/tooltip.ts`
  shows any `[data-tip]` on hover and keyboard focus, above its target,
  flipped below near the top edge, clamped 8 px inside the viewport, and
  placed again whenever a CSS transition ends, as the fanned hand moves
  its target (Tab onto an icon of a resting hand opens it). The
  native `title` tooltips of the corner panels became `data-tip`, so only
  one tooltip ever shows. Each card keyword name on a Poster card
  (`.c-keywords`) carries its tooltip (Surplus's supply from
  `match.surplus_supply`), and the exile counter its count. The ticket's sample "about one zombie every
  1.0 s" for Rifles reads 1.5 s here: 34 damage needs 3 hits at 2 shots
  per second.
- **Fanned Peek hand, in CSS.** The prototype's variant C geometry, with
  `o = i - (n - 1) / 2` (set by `HandUi` as `--o`, and the outer cards'
  as `--omax`) and card width `cw = clamp(150px, 13vw, 184px)` (5:7): `x =
  o·step` from the centre, rotation `o·3.5°` about the bottom centre. The
  step is the prototype's `cw·0.78`, cut down when the open fan would leave
  the hand's layout cell, between the bottom corner panels (see "One layout
  grid"): the outer card's tilted box reaches up to `0.75·cw` past its
  centre, so `step ≤ (50cqw − 0.75·cw) / omax`, `cqw` being the hand's
  width, never under `0.25·cw`. On a phone (the narrow layout) cards are
  `clamp(120px, 34vw, 150px)` wide, so five fit beside the map controls.
  A smaller step rather than smaller cards or narrower corners: the cards
  stay readable and the piles keep their row, and only full hands pay.
  At rest `y = cw·1.4 − 82px + o²·3px`, so about 82 px of the middle card
  shows and every cost stays on screen. Open (pointer in an invisible
  zone along the bottom of the hand's cell, its full width, which
  grows to the cards' height once open; or keyboard focus in the hand,
  `:focus-visible`, so a mouse click leaves no hand open behind it)
  `y = (o² − omax²)·2px − 8px − |o|·cw·0.031`: the last term, not in the
  prototype, lifts each card by its tilted bottom corner's drop
  (`cw/2·sin(|o|·3.5°)`, linearised upwards), as the prototype's 8 px at
  the bottom centre left the outer cards' corners off screen. The card
  under the pointer, or holding keyboard focus on itself or one of its
  tooltip icons (else a neighbour could cover the icon): rotation 0, scale 1.2 from the bottom edge,
  `y = −14px`, in front; its neighbours do not move. Transitions 0.2 s,
  none under reduced motion. The selected card keeps its gold outline
  only (no lift, which would fight the fan's transforms). The hand's cell
  is an `overflow: clip` box down to the window's bottom edge, so focusing
  a resting card never scrolls the page, and it lies beside the corner
  panels, so the zone never takes a click meant for one.
- **One layout grid for both screens' panels.** Every panel of the map
  screen and the match (search box, pick card, the four corners, the menu
  and replay panel, the debug panel, the notices, the hand, and the map's
  zoom, locate and attribution controls) is an item of one CSS grid over
  the map (`#ui`, style.css "Layout"), placed by grid area, not by offsets
  from the window's edges, so no panel covers another at any window size
  (on a phone, the pick card covered the search results and the map
  controls, and the top and bottom corners covered each other). `#explore`
  and `#hud` stay as groups with `display: contents`. Wide (1000 px and
  up): side columns as wide as their widest panel, the centre column for
  the notices and the hand; rows top bar, middle, bottom bar. The top
  corner panels span the top row (left and right), so the side columns fit
  the bottom corners and the hand keeps about the room it had before. Narrow: one
  column, the corner panels wrapping in a top and a bottom bar, the pick
  card capped at half the screen (scrolling) and hidden while search
  results show. The map controls are added with `onAdd` into `#map-ctrls`
  instead of a map corner (`addControl`), and a match folds the
  attribution to its button, as dragging the map does. The toast,
  district banner and payout panel join the targeting and inspect panels
  in the top-centre notices (`#floats`). Only modals, the loading card,
  the tooltip and the hand's open cards lie over other panels.

## Golden games

- **One interpreter, in sim-core** (`sim-core/src/play.rs`): the parser,
  the interpreter and the native runner of the game-script language
  (golden/README.md). The interpreter is a pure state machine,
  `Interpreter::next(&View) -> Op` (apply an action, step until a
  condition, done, or fail); expectations are checked inside it on the
  view, so a runner only applies actions and steps, natively, in WASM or
  through the browser's worker.
- **Every header line is required** (`game`, `level`, `seed`, `deck`,
  `multiplier`): a committed game must not change meaning when a default
  (the config's base multiplier, the starter deck) changes. `deck starter`
  is resolved from the cards the game is played with.
- **The anti-cheat's expected run is the header's setup**, resolved
  (seed, deck ids, multiplier): all three are checked, as a server does.
- **Steps are bounded by the verifier's limits**
  (`ReplayLimits::for_config`): a `step` / `until` fails after a wave's or
  a prep's longest allowed length, or at the match's tick bound, instead of
  looping; a game the verifier would reject for its length fails earlier,
  at the line that caused it.
- **`until wave_end` outside a running wave is an error**, not a no-op:
  it would hide a `start` the match refused or forgot.
- **`saved` is a fraction** (`WaveResult::saved`, as in the run record),
  of the last ended wave.
- **Number grammar** as `sim-headless verify`: seeds and counts `^\d+$`,
  the multiplier and `saved` a plain decimal `^\d+(\.\d+)?$`.
- **Immutability by a manifest** (`golden/MANIFEST`: FNV-1a 64 of each
  game file and its name). A game missing from it, edited, or deleted
  (neither in `golden/` nor `golden/retired/`) fails the `manifest` check;
  `sim-headless golden --add-new` only appends. The game's `game` line must
  be its file name.
- **Failure checks** reported per game: `manifest`, `parse`, `setup`
  (unknown level or card), `action` (a refused action, a card not in hand,
  a step that doesn't reach its point), `expectation`, `anti-cheat`.
- **The `cargo test` wrapper** is generated: `sim-headless/build.rs` writes
  one `#[test]` per `golden/*.zt`, each running `sim-headless golden --game
  <name>`. Only the full `sim-headless golden` checks that no manifest game
  is gone. It plays games one after another, in name order; `cargo test`
  runs the per-game wrappers in parallel.
- **`./test.sh fast|all`** runs `sim-headless golden`; the `wasm` and
  `browser` tiers exit 2 until their runners exist. `run-all.sh` keeps its
  test steps for now.
- **The first game**, `wave1-lost-then-retried` (Marais, seed 2, starter
  deck, 0.3): wave 1 lost without a defence, retried with three rifle
  squads on the buildings `sim-headless match` picks, won (3,608 ticks,
  about 3 s).

## Card keywords

- **Data:** a card may list `keywords` in `cards.json` (`consumable`,
  `surplus`; `Keyword` in `cards.rs`). The field is omitted when empty, so
  the JSON of a card without keywords is unchanged. Airstrike is
  Consumable, Barbed wire has Surplus (docs/CARDS.md).
- **Consumable:** once played, the card goes to an exile pile
  (`CardState::exile`) instead of the discard. The exile is never shuffled
  back. It is part of the card state, so a retry restores it to the prep's
  snapshot and a restart empties it. A same-prep pull-down takes the card
  back from the exile like from the discard (no Consumable structure card
  exists yet).
- **Surplus:** when a prep opens, each Surplus card the hand discards
  (not kept, by choice or by the default keep) adds `match.surplus_supply`
  (1, `config.default.json`) to the supply. A played or kept card gives
  nothing, and neither does a mulligan (not the end of a wave). The bonus
  is not a `SupplyIncome` field: the HUD shows the supply only.
- **Hash:** the exile pile enters `Match::state_hash` only when not empty,
  so runs without an exiled card keep their hashes. The starter deck's
  Barbed wire now pays surplus, so a starter run that discards it replays
  differently, and the config and cards hashes changed: `SIM_RULES_VERSION`
  2. The golden record's final hash did not move (its script never
  discards the Barbed wire unplayed); only its config and cards hashes did.
- **UI:** the card face module (`ui/cardface.ts`) gives a card's keywords
  by name from its cards.json definition; the Poster card lists them
  between its title and its stats (`.c-keywords`, absent on a card without
  any). The HUD's deck line is "deck / discard / exiled".
- **Anti-cheat coverage** is a `t4_records` test (a run exiling an
  Airstrike and paying a Barbed wire's surplus verifies), not a golden
  game: the game-script language has no point targets yet.

## Zombie types

- **Walker and runner** (`docs/CARDS.md`, "Zombie types"): `Sim::zombie_type`
  per agent (`WALKER` 0, `RUNNER` 1), rolled in `make_zombie`, so every new
  zombie rolls, outbreak and bites alike. A runner takes `runner_hp` (60)
  and chases at `runner_speed` (11 m/s); a walker keeps `zombie_hp` and
  `zombie_speed`. Heavies and swimmers come later.
- **Odds per wave in the config**: `match.runner_chance`
  `[0, 0, 0.10, 0.14, 0.18, 0.22, 0.26, 0.30]` (none in waves 1-2, 10% at
  wave 3 rising linearly to 30% at wave 8). `start_wave` hands the wave's
  chance to the sim (`Sim::runner_chance`, 0 outside a match).
- **Its own RNG stream** (`streams::ZOMBIE_TYPE`, reseeded per wave), and
  no draw at chance 0, so waves 1-2 and the single-wave game draw exactly
  as before (the native fixture hash is unchanged).
- **The difficulty tier does not modify the odds yet**: like
  `outbreak_scale` and `fatigue_scale` (Profile UI (T7b)), a tier factor
  would have to become a setup or `Config` field with a rules bump, or a
  record could replay on other odds.
- **Hashes**: `wave_state_hash` covers the type RNG, `runner_chance` and
  the zombie types of the agents in play; `Sim::state_hash` (the
  single-wave fixture) is unchanged. `SIM_RULES_VERSION` 4 (on top of the
  size bands' 3): the golden record (`GOLDEN_HASHES` entry: final
  `8b992b652541bf51`, config `bc8fb7da422a37e2`), the match and bot-prep
  fixture hashes were regenerated; the starter-deck script plays
  [5, 5, 5, 3, 5, 3, 4, 3] cards per wave. The golden record's script
  plays no tactical card in wave 4: with runners, tactical cards in every
  wave left no fence damaged, so nothing was repaired, an action the
  record must cover (wave 2 also works but is in the quick tamper tests'
  prefix, which needs its tactical plays). The browser match scenario
  (`e2e/match.spec.ts`) keeps seed 1: it still pulls down and repairs
  (19,185 ticks, 5 repairs, under `node e2e/bot-check.mts 1`).
  `bot-check.mts` counts runners (render state 6) as zombies, like the
  test hook's `zombies()`, so it replays the browser scenario exactly.
- **On the map**: render state 6 (`RUNNER_ZOMBIE`, `sim_wasm::render_state`)
  draws runners in pink (`#ff4fc8`), walkers stay red.
- **Render states are allocated in one place**: the `sim_wasm` render state
  list (doc comment above `FRESH_KILL`) with the browser's `COLORS` table
  indexed by it. A new state takes the next free number there: runners
  took 6, soldiers (#24) 7, heavies (#31) 8 and swimmers (#32) 9, so the
  next is 10.
- **Heavies** (#31): `HEAVY` 2, `heavy_hp` (400), `heavy_speed` (5 m/s)
  and `heavy_fence_dps` (30/s, 3x a walker's `zombie_fence_dps`, which
  walkers and runners keep).
- **A heavy's rate is its damage to every structure zombies attack**:
  fence cells, gates, a bait and a garrisoned building's doors all take
  the attacking zombie's type rate (`docs/CARDS.md`: "breaks fences and
  doors fast"), one `dps_tick` per zombie in `update_zombies`. Traps and
  soldiers are untouched: spikes and mines hurt a heavy like any zombie
  (out of its 400 HP), a slowed heavy moves at `slow_factor` × 5 m/s, and
  quarantine junk slows it like the others; a heavy bites like a walker.
- **Heavy odds**: `match.heavy_chance`
  `[0, 0, 0, 0, 0.05, 0.08, 0.12, 0.15]` (none before wave 5, 5% at wave 5
  rising about linearly to 15% at wave 8, rounded to whole percents).
  `runner_chance` + `heavy_chance` is at most 1 per wave (config check).
- **One draw per zombie**: a runner below `runner_chance`, a heavy in the
  next `heavy_chance`, else a walker; no draw when both are 0. So waves
  1-4 roll exactly as before and, from wave 5, the same zombies are
  runners as before: heavies only replace walkers.
- **On the map**: render state 8 (`HEAVY_ZOMBIE`) in orange (`#d2691e`),
  after the soldiers' 7. The test hook's `zombies()` and `bot-check.mts`
  count 8 as a zombie.
- **Heavy hashes**: `wave_state_hash` covers `heavy_chance` (packed with
  `runner_chance`). `SIM_RULES_VERSION` 13, on top of building HP's 12
  (written as 5 before the batch with water, soldiers, quarantine, gates,
  traps, lures, logistics and building HP landed first). The match and
  bot-prep fixture hashes did not move (heavies come from wave 5). The
  starter-deck script (`t3_cards`) moved from seed 39 to seed 1 (every
  wave held first try, plays [5, 4, 5, 4, 4, 5, 5, 4]). The
  `sim-headless match` test (`match_cli.rs`) moved from seed 2 (now a
  retry at wave 8) to seed 3, which clears the Marais without one.
- **The golden record's script moved to seed 8, and its retries are
  played by the defence bot.** With heavies, seed 1's script lost wave 6
  for good: a retry restores the prep and the script made the same plays,
  so it replayed the same loss (seeds 2-12 failed too, most losing a wave
  for good; repairing garrisons as well did not save seed 1). A retry's prep is now
  `sim_core::bot::DefenceBot` at that attempt (as `sim-headless match`
  retries), which picks other buildings and fence arcs; seed 8 loses
  wave 8 once and wins the retry (`GOLDEN_HASHES` entry: final
  `2adbcffeb17f5f43`, config `6df1482f9ca00c81`; 17,007 ticks). The
  late-tactical tamper test moves the record's last tactical play: moving
  the first (wave 2) makes that wave outlast its recorded end, so the
  replay refuses the `next_wave` instead of reporting a divergence.
- **The browser match scenario moved from seed 9 to seed 14** (seed 9
  now loses wave 7 five times): it still loses wave 1, pulls down and
  repairs (21,709 ticks, 3 repairs, under `node e2e/bot-check.mts 14`).
- **Swimmers** (#32): `SWIMMER` 3, a walker (`zombie_hp`, `zombie_speed`,
  `zombie_fence_dps`) that also enters water, where it moves at
  `swim_speed` (3 m/s, `config.default.json`); slow and junk factors apply
  on top as for any zombie.
- **Swimmer odds**: `match.swimmer_chance`
  `[0, 0, 0, 0, 0, 0.1, 0.1, 0.1]` ("a fixed share from wave 6": 10%),
  drawn after the heavy band of the same one draw, so a swimmer only
  replaces a walker and runners and heavies roll as before. The three
  chances sum to at most 1 per wave (config check).
- **Maps with water only**: `start_wave` sets `Sim::swimmer_chance` to the
  wave's chance when the played grid has a water cell at that point (the
  rings revealed so far), else 0, so on a dry map those zombies stay
  walkers. A streamed map whose river is still beyond the revealed rings
  has no swimmers until it is revealed.
- **The swim field**: swimmers path on their own chase field,
  `Sim::swim` (`field::Mode::Swim`): the chase field's rules with water
  passable and never blocking a corner, a water cell costing
  `Config::swim_water_cost` on top of the step (15, so a straight water
  step costs 25 = 10 × 7.5 / 3: the same time as a land path), with its own
  step masks (`Grid::step_swim`). It is part of the chase job (same seeds,
  same grid of the start tick, frozen copy included), run after the chase
  Dijkstra within its budget, and published with it; the job's budget
  bound doubles. It runs only while `swimmer_chance > 0` (waves 6+ on
  water maps), so dry maps and earlier waves pay nothing; outside that a
  swimmer (tests only) follows the chase field.
- **Threat and swimmers**: the threat field (civilians' flee, soldiers'
  hunt) keeps chase rules: a swimmer in the water seeds its own cell, and
  its threat spreads onto the land next to it but not across the water. People
  never enter water, so they only react once it comes near the bank.
- **On the map**: render state 9 (`SWIMMER_ZOMBIE`) in cyan (`#00e5e5`),
  which stands out on the water's blue. The test hook's `zombies()` and
  `bot-check.mts` count 9 as a zombie.
- **Swimmer hashes**: `wave_state_hash` mixes `swimmer_chance` and the
  published swim field only while `swimmer_chance > 0`: the field is
  always freshly computed then (a wave start recomputes the chase job),
  and dry maps keep their hashes. The new config values (`swim_speed`,
  `swimmer_chance`) changed the config hash: `SIM_RULES_VERSION` 15, on
  top of garrison buffs' 14 (`GOLDEN_HASHES` entry: config
  `269787147abfb276`). The Marais has no water, so the golden record's
  final hash, the match and bot-prep fixtures and every seeded script
  did not move.

## Water

- **Data:** a level pack and a map block (`BuildingChunk`) may carry
  `water` (areas, each a list of rings in local meters) and `bridges`
  (polylines). A point is water when it is inside an odd number of an
  area's rings, so a multipolygon's islands are just more rings and no
  outer/inner roles are needed. Both fields are omitted when empty, so a
  level, a chunk and a record without water serialise as before.
- **Source:** OSM `natural=water` and `waterway=riverbank`, ways and
  multipolygon relations (rivers, canals, lakes, ponds), and road bridges
  (`highway` with `bridge` other than `no`). The browser's block query
  asks for them in every block box, and for the water areas containing
  each block's centre (Overpass `is_in`, then `way`/`rel(pivot)`): a block
  lying wholly inside a lake or wide river touches none of its ways, and
  such an area clips to the whole block. `tools/levelgen/levelgen.py` asks for
  them around the centre (committed levels were not regenerated: no water).
- **Per block, clipped:** a river crosses many blocks, so unlike a building
  (one block, by its anchor vertex) every block keeps its own part: water
  rings are clipped (Sutherland–Hodgman) to the block's padded query box,
  in lat/lon, when fetched. Bridges are short single ways, so a block keeps
  every bridge line touching its box, whole (sim-core only uses its own
  cells anyway). A way touching the box is in that box's query whatever
  the batch, so the cached block does not depend on the batching; the
  test is on the line, not its bounding box, which could take a bridge
  only when the batch fetched it for a neighbour. Relations' member ways
  are stitched end to end into rings; pieces that never close are dropped. Elements are
  taken ways first, then relations, by id. Block cache schema 3; the
  content hash appends `water, bridges` only when either is not empty.
- **Cells:** a cell is water (`grid::WATER`) when its centre is in a water
  area, not within `bridge_half_width_m` (4 m, `config.default.json`) of a
  bridge line, and on open ground: buildings win over water. A block's
  water is applied at the reveal with its buildings, to the block's own
  cells only (centre in its bounds, half-open, like `ring_ready`) and to
  cells not yet revealed, so the result does not depend on block order or
  arrival. A whole level's water goes in its one chunk (block 0); a
  streamed shell may not carry water (`LevelHasBuildings`).
- **Rules:** water is impassable in every mode and blocks diagonal corner
  cuts, like a building, so chase and flee fields route around it or over
  a bridge deck; a pocket cut off by water is walled like any other. A
  fence whose line crosses a water cell is refused ("fences cannot cross
  water"), not clipped like a line over a building: a fence across a river
  would be a fence nobody needs. Swimmers (#32, "Zombie types") are the
  one exception: they path and move through water.
- **Hash:** the map snapshot's canonical chunk line appends the water
  rings and bridge lines (integer centimetres, chunk order) only when
  either is present, so maps without water keep their snapshot hashes. A
  whole level's record hashes its buildings, water and bridges
  (`mapsnap::level_snapshot_hash`, in `from_match` and the verifier), so a
  level with its river removed or moved fails on `MapHash`. The
  new `bridge_half_width_m` changed the config hash: `SIM_RULES_VERSION` 5
  (on top of zombie types' 4; `GOLDEN_HASHES` entry: config
  `5c368919d86f09ae`). The golden record's final and map hashes did not
  move, nor did the match, bot-prep and native fixtures: the committed
  levels have no water, so the scripted match still repairs a fence and
  the browser scenario's seed 1 still does (5 repairs, 19,185 ticks under
  `node e2e/bot-check.mts 1`). Runners stay out of water like walkers
  (one movement rule for every zombie; tested in `water.rs`).
- **Drawing:** the worker sends the water cells with the building geometry
  (again when either count changes); the map draws them as a one pixel per
  cell bitmap layer (`water`) under the buildings, so what is drawn is
  exactly what the sim blocks, bridge decks included.

## Soldiers

- **A soldier is an agent and a tower.** A unit played at a point (the
  paratrooper: `Effect::Unit` without `follows_path`) takes a new agent
  slot (`Sim::add_soldier`, `n += 1`) whose index is its `Tower::agent`.
  The agent moves, is pushed and gets bitten like any person; the tower
  keeps the weapon, cooldown and kills and shoots from the agent's
  position while it is a `SOLDIER`. Vehicles (a unit on a route, the
  convoy) have no agent (`NONE`) and are still never bitten. A slot is
  taken at the play, `ABSENT` until the landing tick; none free refuses
  the play ("no room for another soldier").
- **`SOLDIER` is sim state 5, render state 7** (`sim_wasm::SOLDIER_RENDER`):
  5 is the next free sim state; render states 5 (fresh kill) and 6
  (runner) were taken, so `render_state` maps it to the next free render
  state and the map draws it in the units' green. The test hook's and
  `bot-check.mts`'s zombie checks (render states 2 and 6) leave soldiers
  out. `WasmMatch::towers` gives a soldier's tower building -2 (a
  vehicle -1), and the units layer draws vehicles only, so a soldier is
  one dot that follows the agent, gone when bitten.
- **Bites:** zombies bite the nearest prey, civilian or soldier; the
  spatial hash puts soldiers in the prey run (formerly the civilian run).
  A bitten soldier is `INFECTED` and turns after `infection_delay_ticks`
  through `make_zombie`, like a civilian, so it rolls walker or runner
  from the wave's runner chance (tested in `t3_cards`). Only a civilian's
  bite takes one off `stats.civilians`, so soldiers never count in
  population, saved (supply) or the defeat line. An infected soldier still counts in
  `stats.infected`, so the wave isn't won until it has turned and died.
  The chase field still seeds on civilians only: zombies find soldiers
  within `zombie_seek_radius_m`, as they do civilians.
- **Hunt:** a landed soldier walks down the threat field (the path
  distance to the nearest zombie, which civilians flee along) at its
  card's `speed_m_s` (paratrooper 4 m/s, `cards.json`; every unit card now
  needs a speed) and stops while a zombie is within its weapon's range.
  It reads the field only where it is exact (`threat <= threat_limit()`,
  200 m of path): farther out it holds its ground, so the result never
  depends on the field job's budget. Soldiers step in the civilians
  phase, after the civilians.
- **Wave end:** a soldier still standing becomes `ABSENT` when the next
  prep opens and its tower goes with the other units; its slot is not
  reused (a few slots per match).
- **Hash:** `Match::state_hash` eats a tower's agent only for soldiers, so
  runs without one keep their hashes (the bot prep fixture held). The
  match fixture, which plays a paratrooper, moved to
  `2687a17b534f0efa`.
- **`SIM_RULES_VERSION` 6** (on top of water's 5). The paratrooper replays
  differently and `cards.json` changed (its speed and text), so the golden
  record was regenerated (`GOLDEN_HASHES` entry: final `f513fbec30081b95`,
  cards `89f2b79197ae42ca`). Its script already plays no tactical card in
  wave 4 (zombie types), which with hunting paratroopers still leaves a
  fence to repair (7 repairs in the record). The browser match scenario
  keeps seed 1: 5 repairs, 19,185 ticks under `node e2e/bot-check.mts 1`,
  as before.

## Quarantine zone

- **Data:** a `quarantine` effect (`length_m` 150, `width_m` 6) in
  `cards.json`, a fortification played on a polyline like a fence. The
  slowdown is one number for every zone, `quarantine_speed_factor` (0.4) in
  `config.default.json`, so the grid only needs a flag per cell.
- **Placement:** the line is measured and validated like a fence's
  (`fence_preview`: on the map, at most `length_m` placed). Its junk covers
  the open (`WALK`) cells whose centre is within `width_m / 2` of the line
  (`Grid::cells_near_polyline`): a band, since a one-cell line would slow
  nobody for long. Fence, building and wall cells get none. The structure
  keeps its cells (`StructureKind::Quarantine`); `Grid::junk` holds the
  flags. Cells stay `WALK`, so nothing else that tests the cell kind
  (spawns, pushes, steering) changes.
- **Water:** a line crossing water is refused like a fence's (the same
  `fence_preview` check and message). A band reaching past the bank skips
  the `WATER` cells (only `WALK` cells take junk), so junk never lies on
  water; bridge decks are `WALK` and can take it.
- **Movement:** a civilian or zombie whose cell has junk gets its maximum
  speed times the factor (wandering, fleeing, chasing). A zombie's maximum
  is its type's speed, so a runner on junk moves at `runner_speed` times
  the factor. Elsewhere the factor is 1, the same floats as before. Units
  (soldiers, convoys) are not slowed; a paratrooper descends the threat
  field, so it routes around junk the way it routes around fences.
- **Detours:** entering a junk cell costs zombies `fence_path_cost` in the
  chase and threat fields, the same as a fence cell. A zombie goes around
  when the detour is shorter than that per cell crossed (40 m per cell,
  about 120 m across a 6 m band) and crosses slowly otherwise. Reusing the
  fence cost keeps the field code and its bucket ring as they were.
  Civilians' flee field ignores junk.
- **Lifetime:** no hp, never wears out; only a pull-down removes it. A
  pull-down clears its cells, then puts back the junk of every remaining
  zone, so overlapping zones keep their shared cells. Its refund is that of
  an intact structure. Junk only changes in prep, so field jobs' frozen
  grid copies read the live flags.
- **Hash:** `Match::state_hash` eats each zone's cells and length, which
  determine the flags; `Sim::state_hash` (the browsers' fixture hash) is
  unchanged. The config and cards hashes changed: `SIM_RULES_VERSION` 7
  (on top of the soldiers' 6), with its `GOLDEN_HASHES` entry and the
  regenerated golden record (final hash `f513fbec30081b95`, as at
  rules 6: the starter deck has no quarantine zone, so play is unchanged;
  it still repairs, 7 times). The match, bot-prep, fence-break and native
  fixture hashes did not move. The browser scenario keeps seed 1 (5
  repairs, 19,185 ticks under `node e2e/bot-check.mts 1`).
- **UI:** placed corner by corner like a fence (same length readout, the
  hint says "of junk"), drawn as translucent rust-brown cells (the
  `quarantine` layer, present only while a zone exists), inspected and
  pulled down like a fence (no repair). The card face shows its length and
  a one-line `line`; the length tooltip gives the width and the config's
  factor.

## Traps (Spike strip, Landmines)

- **A new card kind, `trap`** (`CardKind::Trap`), played in prep like
  fortifications and armaments. Not a fortification: the fortification
  glossary ("draw it on the map corner by corner") does not fit a trap,
  and the bots' prep stops at the first fortification that is not a fence.
  The hand colours traps ochre (`#c9a04a`) and the glossary explains the
  kind. The bots don't play traps.
- **Spike strip** (`Effect::Spikes`, cards.json: 30 m, 20 damage, 2 s
  slow): a dragged line like a convoy route, measured and rasterized like a
  fence (`fence_preview`), refused over 30 m placed. The open (`WALK`)
  cells under it become a `SpikeStrip` in `Sim::spikes`; the grid does not
  change, so fields and pathing are untouched. It stays all match (no
  structure, no pull-down: nothing on the map to repair or refund).
- **Spikes and water, junk and gates:** the strip's line is checked by
  `fence_preview`, so a line crossing water is refused like a fence's
  ("fences cannot cross water"); only `WALK` cells take spikes, so a gate
  or fence cell under the line gets none, and bridge decks (`WALK`) do.
  Spikes may lie on quarantine junk: the grid is unchanged and junk is a
  flag on `WALK` cells, so both apply, and their slows multiply (a zombie
  slowed by spikes on junk moves at its type's speed times `slow_factor`
  times `quarantine_speed_factor`). Refusing the overlap would add a rule
  for no gain; a slow pit of spikes is a fair combination.
- **Runners are slowed from their own speed:** the slow multiplies the
  zombie's type speed (`runner_speed` for a runner), like junk does.
- **Crossing is "standing on a strip cell while not slowed"**: a zombie on
  a strip cell takes the damage and is slowed for `slow_ticks`
  (`Sim::slow`, per agent); it is not hit again until the slow wears off.
  At walker speed a slowed zombie crosses a cell in about half a second,
  so a zombie crossing is hit once; one held on the strip (a fence ahead,
  a crowd) is hit again every 2 s. One strip at a time: a zombie on two
  overlapping strips is hit by the strongest (see "Zones don't stack").
- **Slow is a config number, `slow_factor` (0.5)**: a slowed zombie moves at
  half its speed, whatever slowed it. A per-card factor would need a
  factor per zombie; one card slows today.
- **Landmines** (`Effect::Mines`: 3 mines, 10 m scatter, 1.5 m trigger,
  8 m blast, 150 damage): one point click; each mine lands uniformly in
  the scatter disc and on open ground, the paratrooper's landing rule
  (`Match::scatter`, the card effects stream), so the player places a
  small minefield, not each mine. A mine landing on water (any cell not
  `WALK`) moves to the nearest open cell, as a paratrooper does. The targeting ring shows the scatter.
- **A mine bursts when a zombie is within `trigger_m`** (hash-time
  positions, like the strikes), then is removed from `Sim::mines`: burst
  mines disappear from the map. The blast hits every zombie within 8 m for
  150 and kills every civilian and infected there (people have no HP: any
  hit kills, docs/CARDS.md "hurts humans too").
- **A blast kills soldiers too.** A soldier on foot (#24) is a person
  with no HP, like a civilian, so a blast that reaches it kills it
  (`DEAD`, counted in `stats.dead`, never in `stats.civilians`); its tower
  stops shooting, as when it is bitten. Vehicles (convoys) have no agent
  and are not hit. Only zombies set a mine off. Sparing soldiers would
  make the paratrooper the one person a mine cannot hurt, and its hunt
  walks it toward the zombies that trigger the mines: the player has to
  mind where the minefield is.
- **Traps run after the shooters** in the tick (`trigger_traps`, timed
  with them as "towers"): strips in zombie index order, then mines in
  placement order.
- **Hashes**: the traps (and `Sim::slow` while a strip is on the map)
  enter `Match::state_hash` only when some are on the map, so runs without
  traps keep their hashes; the golden record's final hash did not move
  (`f513fbec30081b95`: the starter deck has no trap, so it still repairs,
  7 times). The config (`slow_factor`) and cards hashes changed:
  `SIM_RULES_VERSION` 9, on top of the checkpoint's 8 (`GOLDEN_HASHES`:
  config `37e94553f3821e78`, cards `42a9c7197fced42c`). The match,
  bot-prep, fence-break and native fixture hashes did not move. The
  browser scenario keeps seed 1 (`node e2e/bot-check.mts 1`, below).
- **On the map**: spike cells are drawn as narrow brown squares
  (`spikes` layer), mines as ochre dots (`mines` layer), both from the
  worker's placements message (`Match.spikes()`, `Match.mines()`).
- **The browser tests run a patched Playwright Firefox**: Playwright's
  Firefox driver (Juggler) makes every page and worker a `Debugger`
  debuggee without `allowUnobservedWasm`, so SpiderMonkey runs our WASM in
  debug baseline mode, ~6-10x slower than Chromium (Firefox was most of
  the suite's time). `web/e2e/firefox.ts` copies Playwright's Firefox into
  `web/node_modules/.cache` once and sets that flag in Juggler; the shared
  Playwright cache stays untouched. A Juggler change after an upgrade fails
  loudly rather than silently testing slow again.

## Lures (Bait, Car alarm)

- **Cards** (`docs/CARDS.md`, "Lure zombies"): Bait (common, 1, prep,
  80 m, 300 HP) and Car alarm (common, 1, wave, 100 m, 10 s). One effect,
  `lure {radius_m, hp, duration_s}` (0 = no HP / no time limit; one of
  them must be set, or the lure would never stop). Neither is in the
  starter deck.
- **A new card kind, `lure`**, played in prep, for Bait: it is neither a
  fortification (drawn as a line) nor an armament (on a building). A lure
  with a duration is tactical (Car alarm: "a short pull during the wave",
  `docs/CARDS.md`), so `Effect::kind` gives `tactical` for a timed lure
  and `lure` otherwise.
- **The sim owns the lures** (`Sim::lures`, `sim::Lure`), not the card
  structures: a lure is not a structure, so it can't be pulled down or
  repaired. A point off open ground moves to the nearest open cell's
  centre (like a paratrooper's landing), where zombies can reach it.
- **Steering**: a zombie with no prey to steer to (the existing
  seek-radius rule, so a lured zombie still bites civilians and soldiers
  within its seek radius) walks straight at the nearest active lure whose radius
  covers it and has open ground all the way to it, instead of following
  the chase field. Straight, not a flow field of its own (KISS), so a lure
  pulls only zombies in its line of sight: `Grid::clear_line` (the
  4-connected Bresenham line of cells, the fences' rasterization, integer
  steps) must be all `WALK`. A building, water, a fence or a gate in
  between blocks the pull, and that zombie keeps to the chase route. A
  straight pull with no such check stalled zombies against walls with the
  bait never reached (review fix 1: Le Marais seed 1, 9 of 25 baits still
  at 300 HP after 300 s, up to 39 zombies frozen within 80 m; with the
  check all 25 are clawed down within 125 s). A bait across the Seine or
  inside a fence ring pulls nobody outside. A per-lure field (pulling
  round corners) is the upgrade if play wants it.
- **Bait HP**: a zombie within `lure_reach_m` (2 m, `config.default.json`)
  stops and claws at the bait at `zombie_fence_dps` (10 HP/s, like a
  fence): a lone zombie needs 30 s. At 0 HP it stops luring at once (later
  zombies of the same tick skip it) and leaves `Sim::lures` at the end of
  the tick. An untouched bait stays for the next waves.
- **Car alarm**: lures for `duration_s` worth of ticks from the play
  (`until_tick`, 200 ticks at 20 Hz), then leaves the map; a new prep
  clears the alarms like strikes.
- **Hash**: lures enter `Match::state_hash` after a marker byte, only when
  there are some, so runs without one keep their hashes. The new cards
  and `lure_reach_m` change the cards and config hashes, so
  `SIM_RULES_VERSION` is 10, on top of the traps' 9 (`GOLDEN_HASHES` entry:
  config `004cb08b1a278b88`, cards `f9d9fb0e6d964f7d`); the golden
  record's final hash did not move (`f513fbec30081b95`, it plays no lure).
  The marker byte is 7, after the traps' 5 and 6.
- **On the map**: `WasmMatch::lures` ([x, y, radius] triples) goes out
  with the placements; the browser draws the pull area as an amber ring
  (`lures` layer) and the lure as an amber dot (`lure-points`). The test
  hook's `lures` lists them. The `lure` kind is amber (`#e0b23c`) on the
  card and the targeting ring; the card face shows Pull, plus Toughness
  (bait HP) or Duration.
- **Soldiers**: prey comes first, so a soldier within a lured zombie's
  seek radius is chased and bitten like a civilian (the Pull tooltip says
  "a civilian or soldier"). Soldiers are not lured and do not hunt lures:
  they keep hunting zombies down the threat field, so a bait gathers
  zombies where a paratrooper dropped next to it can shoot them.
- **Water**: a lure point on water (or a building, fence or gate) moves to
  the nearest open cell, which can be a bridge deck or the near bank.
  Water blocks the line of sight like a wall, so a zombie across a river
  from the lure is not pulled: it keeps to the chase route (it does not
  look for a bridge to the lure). Same per-lure-field caveat as above.
- **Gates and fences**: a gate blocks the pull like a fence. A zombie
  with a fence or gate between it and the lure is not pulled, so it keeps
  to the chase route and claws at fences and gates there as usual; a lure
  never holds zombies pressed against a fence. A bait outside the fences
  draws zombies away from them only while nothing stands in between.
- **Quarantine zones**: the pull ignores the junk detour cost (it does not
  use the chase field), so a lured zombie walks straight through junk, at
  `quarantine_speed_factor` like everyone else on junk. A bait can sit on
  junk cells (they stay `WALK`); zombies clawing at it there are slowed
  only on the way in.
- **Traps**: lured zombies cross spike strips and set off mines like any
  other zombie; neither hurts the bait (a mine burst damages agents only).
  Bait behind a minefield or a spike strip is the intended combo.

## Logistics cards

- **A new kind, `logistics`** (`CardKind::Logistics`), played in prep like
  fortifications and armaments. Its cards take no target: `Target::None`,
  serialised `"target": "none"` in the input log, `TargetKind::None`
  ("must target nothing" when another target is sent).
- **Radio HQ** (common, 1): `{"type": "draw", "cards": 2}`, the match's
  normal draw, so the discard is reshuffled into the deck when it runs
  out (`deck_rng`, the wave's `DECK` stream).
- **Quartermaster** (common, 1): `{"type": "draw_first", "kind":
  "fortification"}` takes the topmost card of that kind out of the deck;
  the others keep their order and the discard is never reshuffled. With
  none in the deck it draws nothing and is still paid and discarded.
- **Safe-area cards are the `fortification` kind.** The ticket lists
  fence, checkpoint, quarantine zone, safe house and shelter; fences,
  Checkpoint (#26) and Quarantine zone (#25) are `fortification` cards, so
  Safe house and Fortified shelter (#33) must be too for Quartermaster to
  find them (or `draw_first` takes a list of kinds then).
- **Traps and lures are not safe-area cards.** Spike strip and Landmines
  (`trap`), Bait (`lure`) and Car alarm (`tactical`) have their own kinds,
  so Quartermaster skips them: they slow or pull zombies, they don't wall
  off an area. Gates and quarantine junk are `fortification` and are drawn.
- **The played card resolves before it is discarded**: a Radio HQ whose
  draw reshuffles the discard does not shuffle itself back in. Drawn cards
  join the end of the hand.
- **Browser**: a `none` card selected shows the targeting panel with a
  **Play** button (no map click), so a misclick on a card never spends it.
  The card face shows a `draw` stat (2 for Radio HQ, 1 for Quartermaster
  with its line naming the fortification).
- **Rules version 11.** New cards change the cards hash, so
  `SIM_RULES_VERSION` is 11 (on top of the lures' 10) and the golden record
  is regenerated (cards hash only, `1765bd2d8a890d3a`; its final hash does not
  move, the starter deck is unchanged).
- **The logistics e2e sets its deck up like the trap, gate and lure
  specs**: inline, after `profile.ready`, before clicking the level.
  `openLevel` takes no `beforeStart` hook: it only waits for `__zt`, not
  for the profile, so a hook there could import before the profile loads.

## Building HP and overrun

- **HP by size band** (`match.building_hp`, 1500 / 3000 / 6000 / 12000,
  `docs/CARDS.md` reference values). It lives on the garrison's tower
  (`Tower::hp`, `max_hp`), one per building, set when the card is played;
  `max_hp` 0 means "can't be attacked", so units and the single-wave
  game's towers are untouched (`Sim::state_hash`, the single-wave
  fixture, is unchanged).
- **People inside: the crew** (`match.garrison_crew`, 4). They are not
  agents while inside; they appear only when the building is overrun.
- **Zombies go for held buildings**: the open cells next to a building
  with HP left (`Tower::doors`, every 8-neighbour cell not its own, taken
  when the card is played; only the `WALK` ones count each time) seed the
  chase field like civilians do. A zombie at the bottom of the chase
  field (no lower neighbour) next to such a building takes
  `zombie_fence_dps` × dt off its HP each tick, the fence rate (runners
  too: the same 10/s in `docs/CARDS.md`).
- **Overrun at 0 HP**, at once, inside the zombie update: the tower stops
  firing and is no longer a chase target; `crew / 2` (rounded down) come
  out as civilians on open doors at least `match.overrun_breach_m` (6 m)
  from the breach (the attacking zombie's cell), the rest come out as
  Infected whose timer is `match.overrun_turn_s` (3 s), so they turn like
  bitten civilians and a wave is not won while they wait. Both are spread
  evenly over the doors ordered around the building (a trig-free
  pseudo-angle from the centroid). "Every wall except the breached one"
  became a distance from the breach: polygons have many short edges, so a
  nearest-edge rule would exclude almost nothing. No open door, or no free
  agent slot: those people are lost.
- **Repair in prep like a fence**: `Repair` takes a garrison's structure id
  too (the field stays `fence_id`, the record format's name), costs
  `ceil(cost × repair_cost_factor × missing HP share)` and restores every
  building's HP and crew. A pull-down's condition is the HP share too, so
  an overrun garrison refunds nothing. `nothing_to_repair` now says "that
  structure is not damaged".
- **On the map**: `WasmMatch::towers` grows to 7 numbers a shooter (hp,
  max hp; `TOWER_STRIDE` in `protocol.ts`). A garrison is green when
  intact, redder as its HP drops, grey once overrun (and loses its range
  circle); the hover tooltip and the inspect panel say "HP 2400 / 3000"
  or "overrun", and the panel's Repair button shows for garrisons.
- **Gates and fences at the doors**: a door cell counts only while it is
  open ground (`WALK`). A fence or gate across a building's doors is not a
  chase target and no one comes out there: zombies reach the building by
  breaking the gate like any fence cell, and survivors and the turned
  half use the other open doors. Gates let civilians through, but a door
  on one is still closed for the overrun, to keep one rule for both.
- **Quarantine zones and traps don't touch the building**: junk is open
  ground, so a door in a zone stays open (zombies there move at x0.4 like
  anywhere in the band); spike strips and mines act on the zombies at the
  doors and on the crew's turned half like on any agent. A quarantine
  structure has no HP: `Repair` on it is `nothing_to_repair` (the Repair
  button hides for it), its pull-down refund keeps full condition.
- **Soldiers are not a held building**: a paratrooper is a unit tower
  (`max_hp` 0), never attacked as a building nor overrun; it is bitten as
  an agent (#24). A garrison's crew is not soldiers: the alive half come
  out as civilians.
- **Lures outrank held buildings, which are not lures**: a garrisoned
  building pulls zombies through the chase field like civilians do, and a
  lure already outranks the chase field, so a zombie inside a bait's or an
  alarm's radius with a clear line to it walks to (and claws) the lure, not
  the building's doors (`a_lure_pulls_zombies_off_a_held_building`). The
  building itself blocks that line: zombies at the doors on its far side
  from the lure stay on the chase field and keep breaking the doors
  (`a_lure_behind_the_held_building_leaves_its_siege`). A bait pulls a siege
  off a garrison only from the side it sits on, so it goes where the doors
  are being broken.
- **Rules version 12** (on top of the logistics' 11; written as 5 before
  the batch with water, soldiers, quarantine, gates, traps, lures and
  logistics landed first). Fixtures moved: `match_hash.json`,
  `bot_prep_hash.json`, the golden record (`GOLDEN_HASHES` entry: final
  `58f13618cb3491db`, config `e5bb07b9eacc58a3`); the starter-deck script
  plays [5, 5, 5, 3, 4, 3, 3, 3] cards per wave. Garrisons drawing the
  zombies in make the bot's waves shorter: seed 8 no longer loses a wave,
  so the bot determinism test uses seed 7 (loses wave 1 once). The golden
  `sim-headless match` test (`match_cli.rs`) moves from seed 1 (now one
  retry at wave 8) to seed 2, which clears the Marais without one; the
  golden record's wave 1 ends with 597 civilians (was 616). The golden
  record's script repairs fences only (`repair_fences`): repairing
  garrisons too spent the supply its wave 7 needed, and a retried wave
  replays the same plays, so it lost for good. Its waves 1–2 now end
  before any tactical play, so the late-tactical tamper test reads the
  whole record. The browser match scenario keeps seed 1 (30,969 ticks,
  pull-down and 3 repairs, under `node e2e/bot-check.mts 1`).

## Garrison buffs

- **A buff kind and effect** (`docs/CARDS.md`, "Buffs"): `CardKind::Buff`
  ("buff", played in prep like fortifications and armaments) and
  `Effect::GarrisonBuff {radius_m, range_bonus, fire_rate_bonus}`, the
  bonuses as fractions (0.15 = +15%, an absent one is 0). Observation
  post (common, 2: 60 m, range +15%) and Ammo depot (uncommon, 2: 60 m,
  fire rate +25%) are appended to `cards.json`, so the other cards keep
  their indices (and the hashes that hold them). Neither is in the
  starter deck yet. Later buffs that touch something other than
  garrisons (Engineer corps, Looting depot) get their own effect type.
- **A building card on one building:** targeted like a garrison
  (`Target::Buildings`, exactly one; `check_buildings` holds the shared
  rules: revealed, distinct, one card per building), it leaves a
  `StructureKind::Buff {building}`. `structure_of_building` finds
  garrisons and buffs, so a buff and a garrison never share a building,
  and a click on a buff's building selects it for pull-down.
- **Reach from the walls** (#69, after the garrisons' own reach, #66): a
  garrison gets a buff when any part of its building is within `radius_m ×
  the buff building's band scale` of the buff building's walls, or the two
  polygons overlap. The distance is exact, polygon to polygon
  (`level::dist2_between_polygons`: 0 when one holds a vertex of the other
  or two edges cross, else the smallest vertex-to-edge distance), and is
  taken in `update_garrison_weapons`, so only when a building card comes or
  goes, never per tick. The garrison's centroid no longer counts: a big
  garrison next to a buff gets it even when its centre is far.
- **Rules version 30** (on top of 29, broadcast reach). No buff is in the
  starter deck, so the golden record's hashes are those of 29
  (`GOLDEN_HASHES`: final `0c030abec6678c16`); records of 29 holding a
  buff would replay differently, hence the bump.
- **UI from the walls:** the targeting preview of a buff over a building is
  its offset outline (`offsetOutline`, as for garrisons, "Garrison
  reach"), and a placed garrison buff draws its reach the same way
  (`buff-ranges` layer, teal; the test hook's `drawn.buffRanges`), where
  before it drew none. Every placed buff card, Engineer corps and Looting
  depot too, is still drawn as a teal building (`drawn.buffs`); only
  garrison buffs get a reach (and Engineer corps since #70, "Engineers
  repair by segment"). The hover tooltip reads "medium building · radius 60 m around the
  building" and the card face's area "Reaches the garrisons with any part
  within 60 m around the building" (catalogue key `tip.area.buff`, in
  `en.ts` and `fr.ts`).
- **Weapons are recomputed, not patched:** `update_garrison_weapons`
  sets every garrison's weapon from its card after any building card is
  played or a buff pulled down: range `card range × band scale × (1 +
  range bonuses)`, fire rate `card rate × (1 + fire-rate bonuses)`.
  Bonuses of one type don't add up since #71 ("Buffs don't stack": two
  Observation posts give +15%), and the order of placing buffs and
  garrisons doesn't matter. With no buff the factors are
  exactly 1, so every existing garrison keeps its weapon bit for bit.
- **Hashes:** the buff structure enters `Match::state_hash` (tag 4, its
  building, after fences' 1, garrisons' 2 and quarantine zones' 3). The
  cards hash changed, so `SIM_RULES_VERSION` is 14, on top of heavies'
  13 (written as 5 before the batch from water to heavies landed first);
  the golden record was regenerated (`GOLDEN_HASHES` entry: final
  `2adbcffeb17f5f43` and config unchanged, cards `118573f253bd6f5c`).
  The buff cards are appended after the logistics cards, so no other
  card's index moves; no fixture hash moved and the seeds hold (golden
  script 8, `match_cli` 3, browser match 14).
- **UI:** the targeting ring of a buff is its radius scaled by the
  hovered building's band (the card face's `reach`, like a strike's
  area), drawn from the walls since #69 (above). The
  card face shows `area` (the radius) and `range` "+15%" or `fire_rate`
  "+25%", with their tooltips worded for a buff. Placed buffs are drawn
  as teal buildings (`buffs` layer); the kind colour is teal
  (`#3fb8b0`) with a chevron icon: the first-pass amber was too close to
  the trap and lure ambers that landed with it. Highlighted targets for
  any building card exclude every building holding a card (garrison or
  buff): `garrisonable()` reads the structures, not the towers.
- **A buff building is not held** (on top of building HP, #30): a buff
  leaves no tower, so its building has no HP, crew or doors, zombies are
  not drawn to it and it can't be overrun; the inspect panel hides
  Repair for it and its pull-down refunds by its cost as if intact (like
  a quarantine zone). An overrun garrison keeps its buffed weapon, but
  doesn't fire until repaired; a repair restores HP and crew only, the
  weapon (and its buffs) are untouched.
- **Buffs are not fortifications**, so Quartermaster (`draw_first`
  fortification, #29) never draws them: they strengthen garrisons, they
  don't wall off an area. Both join the crate pools by their rarity
  (Observation post the commons, Ammo depot the uncommons), appended
  last in `cards.json` order like every new card.
- **A taken building is one holding a card:** the shared fixture script
  (`fixture_prep_plays`) skips buildings with any building card
  (`structure_of_building`), not just a garrison tower, so a buff in a
  future starter deck can't make a later garrison play fail. The
  defence bot plays only armaments and fortifications, so its "taken"
  (towers) is unchanged.

## Troops

- **A troop kind and effect** (`docs/CARDS.md`, "Troop"): `CardKind::Troop`
  ("troop", played in prep) and `Effect::Troop {units, behaviour,
  radius_m, scatter_m, speed_m_s, hp, weapon}`. `behaviour` is `hunt`,
  `guard`, `protect` or `patrol` (`cards::Behaviour`): the card decides it,
  the player only picks where. Police patrol (common, 2: 2 officers,
  guard 30 m, pistols), Infantry squad (uncommon, 4: 4 soldiers, hunt,
  rifles), Escort team (uncommon, 3: 3 soldiers, protect 60 m, rifles) are
  appended to `cards.json`; soldiers walk at 4 m/s (the paratrooper's
  speed) and land within 5 m of the point. Armored patrol (legendary, 6:
  patrol, 5 m/s, 1,000 HP, heavy machine gun) takes Armored convoy's place
  in `cards.json`, so no other card's index moves. The convoy is gone, and
  with it `Effect::Unit`'s `follows_path`: a unit is now the paratrooper
  only (a point, always an agent). Starter deck unchanged; the test decks
  and `deck_cases.json` that held the convoy hold the patrol. A profile
  deck saved with the convoy now reads "unknown card".
- **Deployed at the wave start:** a troop is played in prep with
  `active_from` 0 (prep ticks count up; `start_wave` resets the tick), so
  soldiers land and the car starts on the wave's first tick, whenever in
  prep it was played. Soldiers take agent slots at the play like a
  paratrooper (`add_soldier`, all or none: "no room for more soldiers"),
  `ABSENT` through prep, and their spawn spot is set too, since
  `start_wave` puts every agent back at its spawn spot. Spots come from
  `scatter` (the card effects stream), as mines do in prep. They leave
  with the other units when the next prep opens. Soldiers are bitten and
  turn as in "Soldiers".
- **Behaviours** (`Sim::update_soldiers`; a soldier's tower holds
  `behaviour`, `home` and `radius_m`, `Hunt` for garrisons and
  paratroopers):
  - Hunt: the paratrooper's walk down the threat field (unchanged).
  - Guard: the same walk, but it holds rather than step toward a cell
    whose centre is farther than its radius from the point played. So it
    goes after zombies near its point and never chases one away; a guard
    pushed outside holds where it stands. Simpler than walking it home.
  - Protect: it heads in a straight line for the mean position of the
    awake civilians (`threat <= wake`, as for dormancy) within its radius,
    and holds when there are none. The mean leans to the largest group,
    which is the ticket's "largest group of fleeing civilians nearby"
    without clustering. Straight steering slides along walls like any
    agent; good enough for a crowd that is usually in the same street.
- **The armored car loops** its route: the drawn polyline closed back to
  its first point, each waypoint reached moved to the back of `path`
  (straight lines, ignoring buildings, like the convoy). It has no agent,
  so it is never bitten or pushed.
- **Wrecking the car:** zombies treat it like prey they see: one with no
  prey to steer to that sees a car within `zombie_seek_radius_m` with open
  ground between walks to it, and within `lure_reach_m` stops and claws at
  its type's structure damage (walker 10/s, heavy 30/s), ahead of lures.
  At 0 HP the car is wrecked: `Tower::overrun` (max_hp > 0, hp 0), so it
  neither moves nor fires and stays where it stopped until the wave ends.
  It reuses the garrison's `hp`/`max_hp`; units had 0 there. The lure's
  reach is reused for the claw distance rather than a new tunable.
- **Swimmers and troops** (on top of swimmers, #32): a swimmer in the
  water never goes for the armored car: the car's pull needs open ground
  from the zombie's own cell (`clear_line`, as for lures), so it follows
  the swim field until it climbs out, then sees the car like any walker
  and claws at the walker's rate. Soldiers meet swimmers as people do
  ("Threat and swimmers"): they never enter water, shoot a swimmer within
  range of the bank, and can be bitten by one at the water's edge.
- **UI:** troop cards are green (`#28c86e`, the soldiers' map colour) with
  a soldier icon; the card face shows `units` (new stat keyword, with an
  icon), the guard or escort radius as `area`, and for the patrol `route`
  and `toughness` (the car's HP). `WasmMatch::towers` reports a soldier
  whose agent is not on the map yet (a troop in prep, a paratrooper before
  landing) as a unit marker (-1), so a troop played in prep shows where
  it will deploy; on the map it is its agent (-2) as before.
- **Hashes:** `Match::state_hash` eats a tower's behaviour, home and
  radius only when it isn't `Hunt`, so runs without troops keep their
  hashes. The cards hash changed, so `SIM_RULES_VERSION` is 16, on top of
  swimmers' 15; the golden record was regenerated (`GOLDEN_HASHES` entry:
  final `2adbcffeb17f5f43` and config unchanged, cards
  `2c47474bb27dc16f`). No troop is in the starter deck, so no
  other fixture hash moved.

## Traps: Gas trap, Fuel ditch

- **Two more trap cards** (`CardKind::Trap`, played in prep), appended
  last in `cards.json`: Gas trap (uncommon, 3, `Effect::Gas`: 15 m
  radius, 15 damage every 1 s) and Fuel ditch (rare, 4, `Effect::Ditch`:
  60 m, 25 damage every 1 s, 10 s burn). "15 m area" is a radius, as for
  the strikes ("20 m area" is napalm's `radius_m`).
- **"Damage per second" is a pulse every `interval_s` (1 s, in the
  card)**, like napalm, not a fraction each tick: zombie HP is a `u16`,
  and 15/s at 20 Hz is 0.75 a tick. Both cards keep the interval in
  `cards.json` so it stays a tunable.
- **People in the gas or on the burning ditch die**, like in a mine blast
  (people have no HP: any hit kills), soldiers on foot included and never
  counted as civilians. A gas trap next to a street of fleeing civilians
  kills them: the player has to mind where it goes, as with mines. One
  helper, `Sim::hit_agent` (zombie: damage; person: dead), now serves the
  mines, the gas and the ditch.
- **The gas pulses on sim ticks that are a multiple of its interval**,
  while a wave runs (`trigger_traps`), so it needs no timer state: the
  first pulse is on the wave's first tick. It is a disc around the
  clicked point (agents' current positions), on any revealed point, not
  moved to open ground: a cloud may cover a building's corner or water.
  It stays all match, with no structure and no pull-down, like a spike
  strip.
- **The fuel ditch is laid like a spike strip** (`Match::trap_cells`, now
  shared: a dragged line measured and refused like a fence's, its open
  cells only, refused over 60 m placed). The grid does not change. It
  lights when a zombie stands on one of its cells (not a civilian or a
  soldier); the first pulse is on that tick, then one every interval
  while it burns, so 10 pulses (250 damage) in 10 s; then it is removed.
  "On the line" is standing on one of its cells. `FuelDitch::lit` counts
  the ticks burnt (None: waiting).
- **A ditch still burning when the wave ends is used up** (removed with
  the strikes at the end of the wave), rather than carried into the next
  wave half burnt; an unlit ditch waits for the next wave.
- **Hashes**: gas traps (marker 8) and ditches (9, with their burn) enter
  `Match::state_hash` only when some are on the map, so runs without them
  keep their hashes. The cards hash changed: `SIM_RULES_VERSION` 17, on
  top of troops' 16 (`GOLDEN_HASHES`: cards `e6243f951fbb1447`; final
  hash `2adbcffeb17f5f43` and config unchanged, the starter deck has
  neither card). The bots don't play traps.
- **Troops, the armored car and swimmers** (on top of #32 and #34): gas
  and a burning ditch hit agents only, so a troop's soldiers on the map
  die in them like any person (not in prep, when they are `ABSENT`), but
  the armored car, which has no agent, drives through unharmed, as over a
  mine. A swimmer is a zombie: the gas cloud covers water and hurts one
  swimming there; a swimmer on land lights a ditch like any zombie. A
  ditch can't be dragged across water (the fence check it shares with
  the spike strip refuses it), so no fuel floats.
- **On the map**: a gas trap is a translucent green disc of its radius
  (`gas` layer); a ditch's cells are dark squares (`ditches` layer) that
  turn bright orange while it burns, from the worker's placements message
  (`Match.gas()`, `Match.ditches()`, sent every 250 ms during a wave and
  whenever the game pauses or resumes, so a paused frame shows what the
  sim holds). The
  card faces show area and damage (gas, with the targeting ring) and
  length, damage and burn (ditch, dragged like a spike strip).

## Garrison targeting (Anti-tank team, Sniper nest)

- **A weapon's aim is card data** (`docs/CARDS.md`, "Kill: garrisons"):
  `"aim"` in a card's weapon, `nearest` (the default, so every other card
  is unchanged), `farthest` or `toughest` (`cards::Aim`, carried on
  `Weapon`). Sniper nest aims at the farthest zombie in range; Anti-tank
  team (uncommon, 3: 1 building, 50 m, 200 damage, 0.5/s) at the
  toughest. Troop and unit weapons read the same field; none sets it.
  The anti-tank team is appended to `cards.json`, so the other cards keep
  their indices; it is not in the starter deck.
- **Toughest is the most HP left**, not the zombie type: a heavy (400 HP)
  comes before a walker, but a heavy shot down to 50 HP comes after a
  fresh walker. Equal HP goes to the nearest, then the lowest agent index;
  equal distance (nearest, farthest) to the lowest agent index, as before.
- **One search, three orders:** `Sim::aimed_slot_beyond` is the old
  nearest-zombie scan of the spatial hash with the comparison chosen by
  the aim; `nearest_slot_beyond` (everything else that looks for the
  nearest agent) calls it with `Aim::Nearest`. A mortar's dead zone still
  applies before the aim, and its splash is centred on the aimed target.
- **Hashes**: the cards hash changed (`SIM_RULES_VERSION` 18,
  `GOLDEN_HASHES`: cards `ce7380fa0320b31b`; final hash `2adbcffeb17f5f43`
  and config unchanged, the starter deck has neither card).

## Logistics officer and Scavenge

- **The choice is the play's target**, so it is in the input log and
  replays like any target: Logistics officer (common, 1, Surplus) is
  `{"type": "reorder", "cards": 3}` played on `{"order": [2, 0, 1]}`, the
  looked-at cards' positions (0 = the next card) in their new order, next
  card first; Scavenge (uncommon, 1) is `{"type": "recover"}` played on
  `{"discard": i}`, an index into the discard, oldest first. One action,
  no pending "choose now" state in the match.
- **What the player sees comes with the hand**: `HandCardView.choices`
  holds the top cards (next first) for a `reorder` card and the discard
  for a `recover` card, so the browser lists them in the targeting panel
  before the play. Known trade-off: a player holding a Logistics officer
  can look at the top 3 by selecting it and cancel without paying. The
  whole match runs in the browser anyway, so the deck order was never
  secret from a determined player; the one-action design was kept.
- **A short deck**: the officer looks at what is left (fewer than 3, or
  none, then the order is `[]`) and the discard is not reshuffled to make
  up 3. Any order that is not those cards each once is refused
  (`BadOrder`, "must put back the top N cards of the deck, each once"),
  nothing paid.
- **Scavenge resolves before it is discarded**, like the other logistics
  cards: it can't take itself back, and with an empty discard every pick
  is refused (`NotInDiscard`), so it can't be played. The card taken back
  joins the end of the hand. It may be any card, a Consumable never is
  (exiled cards are not in the discard).
- **Browser**: `order` and `discard` cards show the list in the targeting
  panel; ▲ swaps a card with the one above (any order of 3 in at most 3
  clicks), a discard card is picked by clicking it, then **Play**. A
  change of the choices while selected (a retry) starts the choice over.
  The cards' faces show no stat keyword, only their line.
- **Rules version 19.** New cards change the cards hash: `SIM_RULES_VERSION`
  19 (`GOLDEN_HASHES`: cards `6b0ddd16591c8e66`; final hash and config
  unchanged, the starter deck has neither card). The bots don't play them;
  the match fixture's prep plays order the top cards as they are and skip
  a `discard` card.

## Safe zones (Safe house, Fortified shelter)

- **Two building fortifications** (`CardKind::Fortification`, played in
  prep on one building, `Effect::Shelter`): Safe house (common, 2) and
  Fortified shelter (uncommon, 4), both `capacity` 40 in `cards.json`,
  with `hp_factor` 1 and 3. Fortification, not a new kind: the safe area
  family, so the Quartermaster draws them. One card per building, like
  every building card (`StructureKind::Shelter`).
- **A safe zone is a tower with a capacity** (`Tower::capacity` > 0, no
  weapon, never fires), so building HP, doors, overrun, repair and
  pull-down are the garrison's. Capacity is `round(40 × band scale)` (30
  / 40 / 50 / 60), HP the band's `building_hp` × `hp_factor`.
- **Sheltered civilians keep their agent slot** in a new state
  `SHELTERED` (6), with the safe zone's tower index in `timer`: not prey,
  not hashed (no bites, no pushes, no separation), not moved, hit by no
  trap, drawn hidden (render state 4). They stay in
  `Stats::civilians`, so they count toward the defeat line and as saved
  at the wave's end (`WaveResult::end_civilians`). A garrison's crew
  stays a count; safe-zone people are agents because they come back out.
- **Awake civilians walk down a shelter field** (`Sim::shelter`, a
  `Mode::Flee` Dijkstra seeded at 0 on the open doors of every safe zone
  with room) instead of the flee field, wherever it reaches; nearest is
  by path. Dormant civilians keep wandering: only fleeing ones look for
  shelter. There is no distance limit and the field ignores zombies, so
  a civilian may run past zombies to a safe house (first pass, to tune
  in play). A civilian on a door cell of a safe zone with room goes in,
  in index order; one already at the door of a full one stands until
  the field moves on.
- **The shelter field is recomputed only when the set of safe zones with
  room changes** (one fills, one is overrun) and on each wave's first
  tick, at once (a full Dijkstra, a handful of times a wave), not as a
  field job. So it keeps the grid of that moment: a fence broken later
  is not a way in until the next recompute. Fences only open during a
  wave, so the stale field never leads through a wall.
- **An empty safe zone draws no zombies**: `Tower::attackable` needs
  people inside (a garrison always has its crew), so its doors seed the
  chase field and get broken only once someone is in.
- **Overrun follows the building rule** with the sheltered agents
  themselves: the first half (index order) come out as civilians at
  doors away from the breach, the rest infected at doors around the
  building; `door_ring` (the doors ordered around the building) is now
  shared with the wave's end.
- **They come out when the wave ends**, at the next prep
  (`Match::enter_prep`, `Sim::release_sheltered`), spread over the open
  doors; a win's results count them as civilians first. After the last
  wave they stay inside, counted. Repair restores HP only (it is empty
  in prep). `sim-headless match` reports civilians alive from the stats.
- **On the map**: a safe zone's building is blue (grey once overrun),
  with its occupancy drawn on it ("12/40", a `TextLayer`); the hover
  tooltip and the inspect panel add "12/40 inside". `WasmMatch::towers`
  grows to 9 numbers a shooter (people inside, capacity;
  `TOWER_STRIDE`). The card face shows a new Shelter stat (40) and, for
  the Fortified shelter, toughness ×3.
- **Hashes**: the capacity, the shelter field and the structure marker 5
  enter the match hash only when a safe zone exists. The cards hash
  changed: `SIM_RULES_VERSION` 20 (`GOLDEN_HASHES`: cards
  `5af30bf67a9169b8`; final hash and config unchanged). Neither card is
  in the starter deck yet (`docs/CARDS.md`'s draft deck has two Safe
  houses), and the bots don't play them.

## Moving civilians (Evacuation corridor, Broadcast station, Megaphone)

- **Three cards that send civilians to a safe zone**: Evacuation corridor
  (common, 2, `Effect::Corridor`, 300 m) and Broadcast station (uncommon,
  2, `Effect::Broadcast`, 150 m) are fortifications played in prep, the
  Megaphone (common, 1, `Effect::Alert`, 60 m) a tactical card of the
  wave. Fortification, not a new "move civilians" kind: no new colour,
  icon or glossary entry, and the Quartermaster draws them with the safe
  zones they lead to. All three are appended to `cards.json`.
- **Alerted civilians** (`Sim::alerted`, one bool per agent): a civilian
  the broadcast station reaches, the megaphone calls or who steps on a
  corridor is sent to a safe zone for the rest of the wave. Alerted, it
  is awake (walks down the shelter field at flee speed, every tick) even
  with no zombie near, but only while a safe zone with room can be
  reached; otherwise it goes back to wandering. With no safe zone the
  three cards do nothing. The flags are cleared when the next prep opens,
  with the safe zones emptying (a retry restores them with the state).
- **Broadcast station**: a manned building like a garrison
  (`Tower::broadcast`: no weapon, its reach in `Tower::radius_m`, scaled
  by the building's band; band HP, `garrison_crew` inside), so it draws
  zombies, is repaired, overrun and pulled down like one
  (`StructureKind::Broadcast`). "While it stands": each running tick it
  alerts the civilians within its reach, none once overrun. A tower with
  no weapon (`period_ticks` 0: safe zones too) never fires.
- **Megaphone**: on the play's tick, every civilian within 60 m of the
  point (straight line, through walls) is alerted. Sheltered people are
  not civilians and are left alone.
- **Evacuation corridor**: a polyline like a spike strip's, dragged, all
  its points revealed, ending on a building holding a safe zone. Its
  route is the rasterized line up to the first cell of that building, so
  its last cell is a door; every cell before must be open ground (no
  building, fence, gate or water), or it is refused. Its length is the
  drawn length's share of those cells, like a fence's, at most 300 m. A
  structure (`StructureKind::Corridor`, marker 7), pulled down for its
  refund like a quarantine zone, never damaged; the route is also kept
  in `Sim::corridors`.
- **Following it**: the corridor field (`Sim::corridor`) holds the steps
  left to the route's end on its cells, and one more on the cells around
  them (an agent cutting a corner of the 4-connected staircase stays on
  it; so it is three cells wide). A civilian on it is alerted and walks
  down it at `civilian_flee_speed × corridor_speed_factor` (1.5, in the
  config, junk still slows), with no fatigue; at its end, the door, it
  goes in. Only routes whose last cell is an open door of a safe zone
  with room count (`shelter` 0 there), so a corridor to a full or
  overrun safe zone is not followed: no one walks to a closed door. The
  field is rebuilt with the shelter field, when the safe zones with room
  change. Several routes: the fewest steps left wins.
- **On the map**: corridor cells in translucent safe-zone blue; a
  broadcast station's building in purple (grey once overrun) with its
  reach drawn around it while it stands (radius from the card and the
  building's band, worked out in the browser like the hover tooltip's);
  the targeting ring shows the station's scaled reach and the
  megaphone's 60 m. The inspect panel names a corridor's length and a
  station's HP.
- **Hashes**: the corridor field, the alerted flags (only when any is
  set), a broadcast station's reach and the structure markers 6
  (broadcast) and 7 (corridor) enter the match hash only when present.
  Config (`corridor_speed_factor`) and cards hashes changed:
  `SIM_RULES_VERSION` 21 (`GOLDEN_HASHES`: config `163572520099a56e`,
  cards `9cd11c78d02c8981`; final hash unchanged). None of the cards is
  in the starter deck, and the bots don't play them.

## Support cards (Engineer corps, Looting depot, Training center, Evac bus, River patrol)

- **Five cards appended to `cards.json`**, after the Logistics officer and
  Scavenge, so every existing card keeps its index: Engineer corps
  (uncommon, 3), Looting depot (uncommon, 3, Consumable), Training center
  (rare, 4), Evac bus (rare, 4), River patrol (rare, 4). The first three
  are `CardKind::Buff` (`docs/CARDS.md` lists them under Buffs), so the
  Quartermaster never draws a training center although it is a safe
  zone; the bus and the boat are `CardKind::Troop` (played in prep, on the
  map from the wave start to its end), the bus being the first troop with
  no weapon. None is in the starter deck and the bots don't play them.
- **Engineer corps** (`Effect::Repair {radius_m: 80, hp_per_s: 5}`, a
  `StructureKind::Buff` like the garrison buffs: no HP, never attacked).
  On each running tick, before the sim steps (`Match::repair_structures`),
  every standing cell (`FENCE`, `GATE`) of a fence structure and every
  held building (garrison, safe zone, training center) not overrun whose
  centre is within `radius_m × the engineers' band scale` gets
  `hp_per_s × dt` back, capped at its card's `cell_hp` / `max_hp` (by
  segment and from the walls since #70, "Engineers repair by segment"). It
  repairs what the Repair action repairs: level fences (no structure, no
  known full HP) are not repaired, a broken cell (open ground) is not
  rebuilt mid-wave (the grid only changes by `break_fence_cell` during a
  wave) and an overrun building stays overrun (its crew is gone). Two
  engineers don't add up since #71 ("Buffs don't stack"). Nothing happens in prep. Computed from the structures
  each tick, so it adds no state to hash (cached since #70, still unhashed).
- **Looting depot** (`Effect::Income {supply: 2}`, `StructureKind::Buff`):
  when a prep opens (`enter_prep`), each depot on the map pays
  `floor(supply × its building's band scale)` (1 / 2 / 2 / 3), on top of
  the supply income; a depot played this prep is not on the map yet, so it
  pays from the next wave. Like the Surplus bonus it is not a
  `SupplyIncome` field: the HUD shows the supply. **"While it stands"** is
  while it is on the map: a buff building has no HP and is never
  overrun ("Garrison buffs"), so only a pull-down stops it (which refunds
  by its cost; the card stays exiled unless pulled down in the prep it
  was played). Consumable through the existing keyword. A lost wave pays
  nothing more (the retry restores the prep, depots' pay included).
- **Training center** (`Effect::Training {capacity: 10, interval_s: 10,
  speed_m_s: 4, weapon}`): a safe zone (`StructureKind::Shelter`, its
  tower built by the safe houses' `Match::safe_zone`, HP factor 1) whose
  tower also holds the militia's weapon and speed and `Tower::train_ticks`
  (200). Every `train_ticks` into the wave (not on tick 0), a center still
  standing with people inside sends the lowest-index one out at its first
  open door (`door_ring`; none open: no one comes out) as a `SOLDIER`
  with a new unit tower hunting like a paratrooper (`Behaviour::Hunt`,
  the Militia card's shotgun: 25 m, 34, 1/s). The agent slot is the
  civilian's own, so `stats.civilians` drops by one: militia are soldiers,
  not civilians, so they are not saved and count toward the defeat line
  like any bitten civilian would (a center trades up to 6 civilians a
  minute for guns). Like any soldier they can be bitten and leave the map
  (`ABSENT`) when the next prep opens. Making room inside lets the next
  fleeing civilian in.
- **Evac bus** (`Effect::Bus {seats: 30, speed_m_s: 10, hp: 500,
  reach_m: 3}`; HP and reach are first-pass numbers, `docs/CARDS.md` has
  none): played in prep at a point (moved to open ground like a bait), a
  unit tower with `capacity` = seats and no weapon (`Tower::is_bus`).
  Passengers are civilian agents in the `SHELTERED` state with the bus's
  tower index, as in a safe zone: never bitten, still civilians (saved,
  counted for the defeat line), hidden. Each running tick (`drive_bus`,
  after the soldiers): the civilians within `reach_m` get on, index order,
  while seats are left; with seats left it drives its `Tower::path` to the
  nearest cell holding a civilian, planned by a breadth-first search over
  the steps people take (`path_to_civilians`, again whenever the path
  ends; none found: it looks again a second later, `Tower::cooldown`).
  Full, or with people on board and no civilian to drive to, it drives
  down the shelter field, and on an open door of a safe zone with room
  lets in as many as fit (a bus is not itself a safe zone:
  `Tower::has_room` excludes units). With no safe zone with room it waits,
  full. It moves cell centre to cell centre on cells people walk, so it
  never crosses a fence, water or a wall (since "Slow ground", on cells
  vehicles drive, one search to civilians or a safe zone: `bus_route`). The chase field was the first
  try: it is seeded on held buildings' doors too, so an empty bus parked
  at a garrison's door forever.
- **Wrecking the bus**: zombies claw it like the armored car, which now
  reads "a unit with HP left" (`hp > 0`) instead of `attackable` (a safe
  zone's rule, which needs people inside: an empty bus is a target too).
  At 0 HP its passengers get out where it stopped, as civilians
  (`Sim::let_out`, the safe zones' release, shared), and the wreck neither
  moves nor takes anyone. When the next prep opens the passengers get out
  where the bus is, like a safe zone's, and the bus leaves with the units.
- **River patrol** (`Effect::Troop` with `behaviour: river`, 1 unit,
  radius 60 m, 5 m/s, machine gun 35 m / 25 / 8 per s): played in prep on
  a revealed `WATER` cell, refused elsewhere ("River patrol goes on
  water"), so it can only be played on a map with water. A unit tower with
  no agent and no HP (`max_hp` 0): nothing bites or wrecks the boat. While
  the wave runs, with no zombie in range, it heads straight for the
  nearest zombie within 60 m of its point (land or water), moving only
  onto water within that radius, sliding along one axis like an agent at
  a wall (`update_vehicles`). "Guarding a stretch of water" is that disc.
- **Hashes**: a training center's `train_ticks` and a bus's reach enter
  `Match::state_hash` only for towers with a capacity that train or are
  units, so safe houses and older runs keep their hashes; the bus's path
  is the tower path already hashed, its plan delay the tower cooldown.
  The cards hash changed: `SIM_RULES_VERSION` 22 (`GOLDEN_HASHES`: cards
  `7db4b51c45c8d60e`; final hash and config unchanged).
- **UI**: four new stat keywords with icons: `repair` (engineers, with
  their `area` and its targeting ring), `income` (depot), `train`
  (training center, with `shelter` and the militia's range and fire rate)
  and `seats` (bus, with `toughness` for its HP); the river patrol shows
  `area` (its radius) and its weapon. The Buff kind's tooltip is worded per
  card. Engineers and depots are drawn as buff buildings, the training
  center as a safe zone with its occupancy, the bus and the boat as unit
  markers. The hover tooltip of a building gives the engineers' radius,
  the training center's capacity and the depot's supply for its band.

## Engineers repair by segment

- **Fence segments** (#70): a segment is a maximal 8-connected run of
  standing fence and gate cells (`FENCE | GATE`) placed by cards,
  whichever cards (`Match::fence_segments`). A breach splits a segment and
  touching fences, and the gates in them, join into one. OSM walls and
  level fences belong to no card, so they neither join a segment nor are
  repaired (as before, "OSM walls").
- **Reach from the walls:** an Engineer corps covers a segment when the
  centre of any of its cells is within `radius_m × the engineers' band
  scale` of their building's polygon (`level::dist2_to_polygon_edge`), and
  then every standing cell of the segment gets `hp_per_s × dt` back,
  capped at its own card's `cell_hp`: a long fence with only its end in
  reach heals whole. A held building (garrison, safe zone, broadcast
  station, training center) not overrun heals when the polygon-to-polygon
  distance to the engineers' building (`level::dist2_between_polygons`,
  "Garrison buffs") is within the same radius, or the two overlap: a
  corner in reach is enough. Broken cells stay broken and overrun
  buildings overrun during a wave; the paid Repair action is unchanged
  (and two engineers no longer add up since #71, "Buffs don't stack").
- **Cached, not hashed:** the covered cells and buildings
  (`RepairReach`, with their gain a tick: per engineer in structure
  order until #71, the strongest per cell or building since) sit beside the structures in `CardState`, so a retry restores
  them with the structures they came from. Placing or pulling down any
  structure clears them, and `repair_structures` rebuilds them when they
  are cleared or the grid's `version` moved, which during a wave only a
  fence cell breaking does: no flood fill per tick. Derived from hashed
  state, so they stay out of `Match::state_hash`.
- **Rules version 31** (on top of 30, buff reach). No engineer is in the
  starter deck, so the golden record's hashes are those of 30
  (`GOLDEN_HASHES`: final `0c030abec6678c16`); records of 30 holding an
  engineer would replay differently, hence the bump.
- **UI:** the engineers' targeting preview over a building is its offset
  outline (as for garrison buffs) instead of a circle, and a placed
  Engineer corps draws its reach the same way (`buff-ranges`). The fence
  and gate cells it covers are outlined in teal (`repair-cover` layer):
  while targeting, those the core's `Match::repair_cover` gives for the
  hovered building (a `repair_cover` worker query after the hover pick),
  and those placed engineers repair (`Match::repaired_cells`, flag 4 on
  the worker's fence cells); the test hook's `drawn.repairCover` counts
  both. The hover tooltip reads "small building · radius 60 m around the
  building" and the card face's area "Reaches the fence segments with any
  cell, and the held buildings with any part, within 80 m around the
  building" (`tip.area.repair`, `en.ts` and `fr.ts`); `tip.repair` says a
  whole segment heals however long, and that broken cells stay so.

## Safe zones: fenced areas

- **A fenced safe zone is a region of open ground zombies can't reach
  without breaking a fence or gate**: the `WALK` cells joined by the
  zombies' own steps (8-connected `step_chase`, so a diagonal between two
  fence cells is a way through), other than the largest region, which is
  the town outside. Buildings, walls and water close a loop as fences do:
  a fence drawn across a block leaves its building cells in the line, and
  a loop of fences and gates only would rarely close on a city map. So a
  fence that cuts a pocket off between buildings makes one too (the
  golden bot match makes several). No size limit and no capacity.
- **Found again whenever the grid changes** (`Sim::safe_area`, a region
  index per cell, empty until one exists; recomputed when `grid.version`
  moves, one flood fill): a fence placed, pulled down or repaired in
  prep, and each wave's start. `Match::apply` updates it after every
  action, and when a prep opens, since the page doesn't step the sim in
  prep and the map shows it at once.
- **Map fences are walls too**: the level's own fences are `FENCE` cells
  like played ones (the reveal keeps the pockets they close, unlike those
  closed by buildings alone, which it walls), so a pocket the map's fences
  close is a safe zone from the first prep, before any card is played.
- **No zombie inside**: an area with a zombie or an infected person in it
  ends, checked every tick (the outbreak at the wave's start, someone
  turning inside, a swimmer coming over the water). Infected count, since
  they turn.
- **A breach ends it for the wave**: a fence or gate cell breaking next to
  an area ends that area at once, without a new flood (a break only joins
  regions, so no other area changes). An ended area stays ended until the
  grid changes again: the next prep, where it is found again if it is
  closed and empty.
- **Civilians head to it like to a safe house's doors**: the shelter field
  is seeded at 0 on every cell of the fenced safe zones too, and is
  forgotten whenever they change. A civilian inside stands still (0, no
  way down) and stays a normal civilian: once the area ends, it flees as
  usual. They get in through gates only (fences block civilians).
- **An evac bus unloads in it**: a loaded bus drives down the same shelter
  field, so it may reach a fenced safe zone rather than a safe house's
  door; there everyone on board gets out where it stands, as civilians
  standing in the area (`Sim::let_out`), and it carries on. It never picks
  up, nor drives to, a civilian standing in a live fenced safe zone, which
  would ferry them out again. Before this a bus stopped there with its
  passengers until the wave ended (issue #41).
- **On the map**: a translucent green wash over the areas' cells (a
  `BitmapLayer`, "safe-areas", one pixel per cell like the water),
  `WasmMatch::safe_area_cells` sent with the placements.
- **Hashes**: `safe_area` enters `wave_state_hash` only once an area has
  existed. The golden bot match encloses pockets, so its final hash moved:
  `SIM_RULES_VERSION` 23 (`GOLDEN_HASHES`: final `ba0b10722caf18fb`;
  config and cards as in 22).

## OSM walls

- **Barriers in the data:** the block query also asks for barrier ways
  and tree rows touching each block box and gate nodes inside it. Tags:
  wall `barrier=wall|retaining_wall|city_wall` or `man_made=wall`; fence
  `barrier=fence|railing|wire_fence|chain|handrail`; hedge
  `barrier=hedge`; tree row `natural=tree_row`; gate nodes
  `barrier=gate|lift_gate|swing_gate|sliding_gate|kissing_gate`. A block
  keeps every barrier line touching its box whole, tagged with its kind,
  as it does bridges, and the gates of the block containing them
  (`blockAt`, so one block each); both in OSM id order, so neither
  depends on the batching. `RawBlock` and the cache gain `barriers` and
  `gates` (block cache schema 4; the content hash appends
  `[[kind, line], ...], gates` after `water, bridges` only when either is
  present). Tested on a recorded Overpass answer (the Marais,
  `web/test/unit/overpass-marais-barriers.json`).
- **In chunks:** `BuildingChunk` (TS and sim-core) gains `barriers`
  (`[{ kind, line }]`, kind `wall|fence|hedge|tree_row`) and `gates`
  (`[[x, y]]`), projected and rounded to the centimetre like water and
  omitted when empty. The canonical chunk line appends
  `water, bridges, [["kind",[x,y,...]],...], [x,y,...]` only when a
  barrier or a gate is present, so maps without them keep their snapshot
  hashes (the chunk fixture's hashes did not move). Level packs carry
  them too (issue #44, "Slow ground").
- **Walls are fence cells:** at the reveal, a wall's cells (one cell
  thick, `Grid::rasterize_polyline`, which fills diagonal corners) whose
  centre is inside the chunk's `bounds` are marked, and laid when their
  ring opens, on open ground only (building > water > wall), as `FENCE`
  at `osm_wall_cell_hp` (1200, `config.default.json`; a player's fence
  cell is 300). A marked cell holding a gate becomes a `GATE` cell (a
  checkpoint gate: civilians pass, zombies treat it as fence). A gate
  marks its own cell whatever block holds that cell's centre, so a gate
  by a block edge still opens the neighbour's wall. An OSM wall wins over
  a level fence on the same cell. Everything else is the fence-cell
  rules: civilians can't cross, zombies path through at `fence_path_cost`
  and break it, a broken cell is open ground, and an area walls enclose
  is a fenced safe zone. Walls belong to no structure, so the Engineer
  corps (which repairs fence structures) never repairs them and they
  can't be repaired or pulled down. Fences, hedges and tree rows are
  carried with no effect yet.
- **Drawing:** `WasmMatch::fences` flags a cell on an OSM wall (+2 on the
  gate flag); the worker gives its HP share over `osm_wall_cell_hp` and
  drops the flag on a player's fence rebuilt over a broken wall cell. The
  map (and the replay) draws wall cells stone brown-grey instead of the
  player's near-black, red when nearly broken; gates on walls draw as
  gates.
- **Hashes:** the new tunable moved the config hash: `SIM_RULES_VERSION`
  24 (`GOLDEN_HASHES`: config `cb6425e4cff8d40f`; final, cards and map
  hashes as in 23). The committed levels have no barriers, so no golden
  game moved.

## Slow ground

- **A layer, not a cell kind:** `Grid::slow_ground` holds each cell's
  slow type (`SLOW_NONE`, `SLOW_FENCE`, `SLOW_HEDGE`, `SLOW_TREE_ROW`)
  beside `kind`. OSM fences (`barrier=fence|railing|wire_fence|chain|
  handrail`), hedges and tree rows are laid at the reveal like walls: a
  line's cells (`rasterize_polyline`) whose centre is inside its chunk's
  `bounds` are marked (`Match::osm_slow`, the slowest type where lines
  overlap, by `slow_ground_factor`) and laid when their ring opens, on open
  ground only (building > water > wall > slow ground). It is not the
  Quarantine zone's `junk` (set and cleared in prep): pulling a zone down
  never clears a hedge. A fence built on slow ground keeps it underneath,
  so it slows again once the fence breaks. It only changes in prep, so
  field jobs read the live layer like junk (no frozen copy).
- **Speed:** civilians, zombies, soldiers and militia (units on foot) on a
  slow cell move at its factor, `slow_ground_factor` in
  `config.default.json`: fence 0.5, hedge 0.35, tree row 0.75. On junk the
  two factors multiply (soldiers ignore junk, as before).
- **Paths:** every field charges an extra cost to enter a slow cell,
  `STRAIGHT × (1/factor − 1)` rounded (`Config::slow_costs`: fence 10,
  hedge 19, tree row 3), for every mode: the zombies' chase, threat and
  swim fields, the civilians' flee field (their first extra cost) and the
  shelter field they walk to a safe zone. A detour shorter than that cost
  goes round (a gap a few cells away), a longer one crosses. The lazy flee
  field seeds a zone cell next to a capped one at its step plus its slow
  cost, as the eager reference's step does (`t1_scale` checks it in
  lockstep on the Marais with slow lines). The Dijkstra bucket rings grow
  by the largest slow cost (`Dial::new`). Threat values grow on slow
  ground, so the wake radius and the flee cap (field units) reach less far
  across hedges: people behind a hedge wake later.
- **Vehicles never enter it:** the Evac bus drives `Grid::step_drive`, the
  civilians' steps minus those into slow ground or cutting a diagonal
  corner past it (walls are fence cells, which people's steps already
  refuse; a gate in a wall and a broken wall cell are open). Its route
  to civilians and now also to a safe zone is one breadth-first search
  (`Sim::bus_route`, was `path_to_civilians` plus a walk down the shelter
  field, whose cost follows people's rules): civilians first while seats
  are left, else the nearest cell where the shelter field is 0, kept as
  its `path`; with seats left it still looks for civilians every second.
  Nothing reachable: its usual one-second `cooldown`. It can't be played
  on slow ground ("can't stand on a fence, hedge or tree row"). The
  Armored patrol drives straight lines and never reads the grid: a route
  (closed back to its first point) whose rasterized cells hold slow ground
  or a standing OSM wall cell is refused when played ("can't drive across
  a wall, fence, hedge or tree row"); buildings stay as they were. The
  River patrol stays on water.
- **Level packs:** `LevelPack` gains `barriers` and `gates` (#44; both
  omitted when empty). `Grid::from_level` lays a wall's open cells as
  fence cells at `osm_wall_cell_hp` (gate cells under a gate), then the
  slow ground on the open ground left, then the level's fences, so the
  order is the reveal's (building > water > wall > slow ground, a wall over
  a level fence); a whole-level match lays them at its reveal, since
  `Match::new` hands both to its one chunk. They enter the level's
  snapshot hash through that chunk, and a whole-level record's hash now
  takes them too (#43 had left barriers out of it, so such a record
  failed the verifier). `tools/levelgen/levelgen.py` writes them, with the
  block loader's tags; `sim-headless bench --level` takes a name or a
  level file.
- **Drawing:** `WasmMatch::slow_lines` sends the fence, hedge and tree-row
  lines of the applied chunks with the geometry; the match and replay
  views draw them under the fog (the parts beyond the revealed rings
  dimmed): fences light taupe (the player's are near-black), hedges
  dark green and wider, tree rows green dashes (3 m on, 2 m off).
- **Cost (bench):** `sim-headless bench --level` on a level pack of
  Cesson-Sévigné by Rennes (48.1185, -1.634; `levelgen.py`, 650 m, 710
  buildings, 202 hedges, 126 fences, 36 tree rows, 83 walls, not
  committed), 100,000 people, 3,000 ticks, native, two runs each, before
  (61af3fb, which ignores the lines) and after: the fields phase went from
  3.8 to 4.5 ms a tick (+18%: a slow-cost lookup per relaxation, and
  costlier paths reach fewer cells per bucket), the tick mean from 15.4 to
  14.6 ms and p50 from 16.9 to 14.3 ms (more civilians dormant, 58% to
  68%, as threat grows across hedges), p95 from 22.6 to 23.8 ms.
- **Hashes:** `wave_state_hash` eats the layer only when a cell is slow,
  so maps without it keep their hashes. The new tunable moved the config
  hash: `SIM_RULES_VERSION` 25 (`GOLDEN_HASHES`: config
  `e4a860ff7588a0b2`; final, cards and map hashes as in 24). No committed
  level has barriers, so no golden game moved.
- **Committed levels with obstacles (#44):** the Marais's new walls,
  gates and slow ground (Level data) moved its map snapshot hash and every
  game on it: `SIM_RULES_VERSION` 26 (`GOLDEN_HASHES`: final
  `c708883a8cf12683`, map `2d3562129d905a76`; config and cards as in 25).
  The golden game `wave1-lost-then-retried` still plays as written, so
  none was retired. Re-recorded: `native_hash.json`, `match_hash.json`
  (its seed 2026 → 2028: wave 2 was won 40 ticks in, before the 200 ticks
  it runs), `bot_prep_hash.json` and the golden record, whose script moved
  from seed 8 to 12 (8 no longer damaged a fence, so it had no repair).
  Seeds moved where a test needs a whole match to go a given way: the
  bot's clean sweep from seed 1 to 17 (`defence_bot.rs`), `sim-headless
  match` from seed 3 to 33 (`match_cli.rs`), the starter-deck script from
  seed 1 to 2 (it lost wave 7; plays [5, 4, 5, 3, 4, 4, 5, 3] cards per
  wave), the field-budget hash test's weak fences from 19 to 23, and the
  browser match scenario (`match.spec.ts`) from seed 14 (no fence
  damaged, so no repair) to 12 (27,623 ticks, 2 retries, a pull-down and
  5 repairs under `node e2e/bot-check.mts 12`; with up to 5 tries a wave,
  seeds 2–15 clear 4 times, 7 on the Marais without obstacles). The
  safe-house and fenced-safe-zone tests (`t3_cards.rs`) run on the Marais
  without its walls, whose courtyards are fenced safe zones their fields
  leave out; the bitten paratrooper's civilians stand still, the mine
  test's blast is 1 m (civilians had come within 8 m), and the
  late-tactical tamper test takes the latest play whose wave the late play
  doesn't stretch. The Marais plays somewhat harder: with no retry the
  bot clears 2 of seeds 13–36 (4 on the Marais without obstacles). A
  whole-level record's map hash now takes the level's barriers and gates (it
  left them out, so a record on a level with barriers failed the verifier),
  and agents on a gate cell count as on open ground in `m1_level.rs`.

## Translation

The web UI in English and French: `web/src/i18n/` (`en.ts` the reference
catalogue, `fr.ts` keyed the same way, `index.ts` the registry and helpers).
Only the UI translates: the simulation, `cards.json`, run records and hashes
never see a language.

- **Adding a language** is one catalogue file next to `fr.ts` (typed
  `Catalogue`, so only `en.ts`'s keys) and one entry in `LANGUAGES` under its
  language code, with its own name for the switcher. A key a catalogue lacks
  shows the English text; no test checks a catalogue is complete.
- **Catalogue entries** are texts with `{name}` placeholders, or plural forms
  (`{ one, other, … }`, Intl plural categories) chosen by the `n` placeholder
  with `Intl.PluralRules` of the language, so French counts 0 and 1 as
  singular; a form the entry lacks (French "many" for millions) takes
  `other`. Numbers in placeholders, and `formatNumber`, use the language's
  `Intl` format (French `1 234,5`, `12,3 %`) instead of a forced `en-US`.
- **The language** is picked once, at page load: the choice saved in this
  browser (`localStorage` `ztd.language`), else the browser's
  `navigator.language` when its primary subtag is registered (`fr-CA` is
  French), else English. `<html lang>` follows it. Outside a browser (unit
  tests, the server) it is English.
- **The switcher** (a select by the title on the map screen, each language
  under its own name) saves the choice (in the profile, then in this
  browser) and reloads the page: nothing re-renders live. A profile that
  refuses it (the server can't be reached) leaves the page as it is, with a
  toast. It is on the map screen only, where no match runs (Back
  to the map ends it), so switching never loses a match without a warning:
  it can't be done during one.
- **The profile keeps the language** (`ProfileState.language`, profile
  schema 2; `setLanguage`, and `info().language`, null before any choice),
  so it follows a server account to another browser. Schema 1 migrates
  with no language: the page keeps the browser's. Once the profile has
  opened its language wins: when it differs from the page's it is saved in
  this browser and the page reloads. The browser's copy is a cache that
  spares the flash of the wrong language on every load; only a browser
  that has never seen the choice (another device) opens once in its own
  language, then reloads. When the copy can't be saved there is no reload,
  so it can't loop. An import keeps the language and drops a code the game
  doesn't have. It is presentation only: run records, claims, payouts and
  the verifier never read it.
- **Translated so far**: the Progress screen (its tabs, tiers, cities,
  achievements and the server account section, with the recovery-code
  messages of `profile/remote.ts`), as the pattern for the other screens.
  The tier names there come from `tier.*` keys; `tierName` stays the
  English one the lore and the rest of the UI use until they are
  translated. Then the cards: the Poster card face (name, stats, line,
  card keywords, the unplayable badge), every glossary tooltip, and card
  and starter deck names on the profile screens. Then the match screen: the
  HUD and its tooltips, the hand's keep controls, targeting hints, the
  inspect panel, the building hover text, the menu, toasts, the loading
  and district banners and the result panel (`match.*` keys). The
  debug panel (D), a developer's tool, stays English. Then the refusals
  and errors (below). Then the map screen (search, its messages, the pick
  hint and note, the map's own control tooltips through MapLibre's
  `locale`), the match setup block, and the replay viewer (picker, panel,
  check rows and verdicts). Place names from OpenStreetMap and Nominatim
  stay as they come; a built-in level's place name too, its "(suburb)"
  aside translated. Then the other profile screens: collection (stamps),
  deck builder, crates, match history and the payout panel, through
  `ui/profiletext.ts` (the words, unit-tested outside a browser).
- **The page's static texts** (`index.html`) name their keys: `data-t`
  for an element's text, `data-t-tip`, `data-t-title`, `data-t-label` and
  `data-t-placeholder` for its tooltip, title, aria-label and
  placeholder; `translatePage` fills them once at load. The inline text
  stays the English, which a unit test keeps equal to `en.ts`.
- **Replay verdicts** are worded from the verifier's JSON, not its
  message: a divergence from its attempt, tick and `what` (a
  `replay.what.<what>` key, the article included, so French can say
  "l'empreinte de fin"); any other rejection from a `verify.<tag>` key
  filled with its fields, an `illegal_action`'s refusal through the
  refusals' own `actionErrorText`. A `phase` field goes through the
  refusals' `refusal.phase.*` words, a `limit`'s `what` through
  `verify.limitWhat.*`, and an `outcome`'s `what` (sim-core's English:
  a tag, or "wave <n> result" and the like, matched by pattern) through
  `verify.outcomeWhat.*`, a result's won / lost too; a word with no key
  stays the verifier's English. A tag with no key (those carrying a
  free-text reason: `bad_record`, `setup`, `bad_shell`, …) shows the
  verifier's English message after the translated "Rejected:".
  The check rows' `result` stays the record's word (the test hook reads
  it); only the drawn row is translated.
- **Match numbers** go through `formatNumber` and `formatPercent` (a
  percentage out of 100, French `21,7 %`); lengths, HP and radii stay
  ungrouped integers like the card face's stat values.
- **Crate lore** is stored in English (the crate record, in the profile
  and on the server). It is shown in the page's language by reading the
  line back as its `rewards.json` template (`readLore`, the parser
  `rebuildLore` already used) and filling the language's template of the
  same source and index (a catalogue's `lore` section, beside its card
  words) with the place as read, the wave's ordinal word and the tier's
  name. A line no template reads, or a language without that template,
  shows as stored. Storing a template id instead would change the crate
  record and every stored profile, for a display concern.
- **Card order** in the deck builder is rarity, then the card's name in
  the page's language with `localeCompare(…, language)` (French puts
  "Équipe" with the E's).
- **A refused run** says so in the language ("Run not verified"), with
  the server's reason through `errorText` like any other error.
- **Card words** stay English in `cards.json`, which a translation never
  edits: its names and texts are in the cards hash, so a change would bump
  `SIM_RULES_VERSION` and orphan every stored run record. A catalogue file
  carries a second section, its card words by card id (name, text, line)
  and starter deck names by deck id; a card without one shows the English.
  The glossary's names, short and long texts are catalogue keys (`kw.<id>`,
  `kw.<id>.short`, `tip.<id>[.<variant>]`), each long text a whole sentence
  per variant rather than pieces glued in code, so French word order is
  free. Stat values on a face use the language's decimals without
  grouping (`0,5/s`, `2400`).
- **Refusals and errors** are built in the player's language from the
  stable tags that travel with them (`web/src/ui/errors.ts`), never from
  their English text, so sim-core and its hashes stay untouched: a
  simulation refusal from its `ActionError` tag and fields
  (`refusal.<tag>`, its phase, kind, target and action words as keys of
  their own, a card id as the card's name), a profile or server error from
  its `code` (`error.<code>`, the server's `retryAfter` and run verdict kept
  on `ProfileError.details` to fill them), deck problems from their tag,
  the worker's "could not build the match" / "can't replay this run"
  from a `fatal` reason, and the match's own "The simulation stopped" and
  "Map error: the match refused N blocks" toasts. The English entries
  repeat sim-core's and the server's wording, so English reads as before. A placement refusal
  carries only a free-text reason, so its known reasons are matched from
  sim-core's English text (`placement.*`); a tag, code, word or reason the
  catalogue doesn't know shows the English message as sent, and an
  `{error}` placeholder keeps a detail no catalogue can hold (a storage
  failure, a bad import, the core's build error). The block lookup and
  upload codes are not translated: they only reach the player inside a map
  loading error.
- **French game terms** are fixed in `CONTEXT.md` ("French game terms"):
  every translation uses those words.
- **Tests pin English**: Playwright's `locale: "en-US"` in
  `playwright.config.ts` (the server and production configs spread it), and
  unit tests run outside a browser. `e2e/i18n.spec.ts` overrides the locale
  for the French cases and checks the Progress screen, a French match
  (prep, targeting, the menu, a wave's result), the map screen (with a
  place search), the replay viewer (a whole replay to its verdict), and
  after a fast-forwarded clear the payout panel, collection, deck builder,
  crates and history hold none of the English catalogue's texts that
  French does not share.

## Garrison reach

- **A garrison reaches from its building's walls**, not its centroid
  (#66): its soldiers fight from the roof, and a range taken from the
  centroid of a big building barely cleared its own walls. Each match
  garrison carries a reach mask (`Tower::reach`, `Grid::reach`): over the
  building's bounding box grown by the range, one f32 per 2 m cell, the
  distance from the cell centre to the building's polygon (0 inside). A
  zombie is a target when `min range ≤ mask[its cell at hash time] ≤
  range`; the edge is accurate to a cell, accepted.
- **The band scale and buffs stay**: the range is still card range × band
  scale × (1 + range bonuses). Larger buildings are taken as taller, with
  more angles of fire, so they get both the footprint and the band bonus.
- **A mortar's dead zone is measured from the walls too**: a dead ring
  hugging the building, 20 m wide.
- **Aim ranks by mask distance** (`Sim::reach_slot`): nearest the
  smallest, farthest the largest, toughest the most HP then the nearest.
  Equal mask distances go to the exact distance to the centroid (nearest:
  the nearer, farthest: the farther), then to the lower agent id. The
  circle scan (`aimed_slot_beyond`, units and everything else) and the
  mask scan share one bucket loop (`aimed_slot_in`), keyed by
  (distance², distance²) for a circle, so units shoot as before bit for
  bit.
- **Masks are rebuilt only when the range changes**:
  `update_garrison_weapons` builds a new garrison's mask and rebuilds one
  whose buffed range moved; a garrison whose range stays keeps its mask.
  The mask is derived from the building and the range, so it is not in
  the state hash. A landmark under a buffed mortar holds about 15,000
  cells, each checked against every polygon edge once.
- **Unchanged:** the tower's x, y (the centroid: icon, stats),
  unit weapons, a training center's militia, newcomer rings, which wave a
  building belongs to, the bot's building picks, and the sandbox
  `Sim::place_tower` (headless S2, the old single-wave mode), which has no
  mask and still reaches in a circle.
- **Browser:** `offsetOutline` (`web/src/ui/outline.ts`) grows a building
  by r with rounded corners, around its convex hull: that matches the
  core's mask except beside a notch wider than twice the range, where the
  drawn line is at most a few centimetres out for the ranges in play. It
  replaces the range circle of placed garrisons (`ranges` layer, the dead
  zone as a hole) and the targeting ring of a garrison card over a
  building (`reach`, the dead zone darkened); off a building, and for
  other cards, the ring stays a circle. The hover tooltip reads "large
  building · range 50 m around the building", and garrison card faces
  say "Fires at zombies up to 40 m around the building." and "Can't fire
  at zombies closer than 20 m to the building." (`cards.json` text is
  unchanged). The test hook's buildings carry their polygon, and `drawn`
  the outlines.
- **Balance (no re-tune):** `sim-headless match --retries 2`, seeds 1–8,
  before (3eacc9a) and after. Marais: 2/8 cleared all 8 waves before, 4/8
  after (seeds 1, 4, 5, 7; before 3 and 7); wave 1 held on the first try
  6/8 → 7/8; retries 23 → 16; civilians alive at the match's end, summed
  over the 8 seeds, 10,021 → 21,046; zombies killed 59,576 → 51,138 and
  bites 98,042 → 76,713 (outbreaks stopped sooner, fewer turned). Suburb:
  8/8 cleared with no retry before and after; civilians alive 7,863 →
  7,998, kills 825 → 682, bites 342 → 214. Garrisons on big buildings
  cover more ground; the Marais, made of medium and large buildings, gains
  most.
- **Rules version 27** (`GOLDEN_HASHES`: final `c55eaffeb77507e7`; config,
  cards and map hashes as in 26). Records of version 26 no longer verify,
  accepted pre-launch. Moved: the golden record's abandoned wave-1 attempt
  is cut 100 ticks in (200 won the wave by then), the streamed-record
  test's wave 2 runs 80 ticks (300 won it), the starter-deck script runs
  on seed 1 (seed 2 lost wave 7; plays [5, 4, 4, 3, 4, 2, 2, 3] cards per
  wave), `sim-headless match` clears without a retry on seed 4 (33 needed
  some), wave 1 of the golden record ends with 754 civilians (744), and
  the not-enough-supply tamper test inserts a mulligan and the fixture
  plays first (the script now empties every hand it can afford). The
  browser match scenario still clears on seed 12, in 18,822 ticks (27,623)
  with a pull-down and a repair. The fixture hashes (`native_hash.json`,
  `match_hash.json`, `bot_prep_hash.json`) did not move.

## Zones don't stack

- **Overlapping copies of one zone type don't add up** (#67): an agent
  inside several zones of one type is hit only by the strongest one's
  pulses, on that zone's own schedule; zones of different types still
  combine (gas plus napalm both hurt). Two of the same card doing double
  damage on one spot was hard to read; "only the strongest applies"
  keeps the board legible.
- **The zone types** are the gas trap, the fuel ditch, the spike strip
  and napalm, a strike of more than one pulse (`AreaEffect::pulses`, new,
  so a napalm on its last pulse is still told from a grenade). One-shot
  strikes (grenades, airstrike), mines, lures, troops' guard radii and the
  cell flags (corridor, quarantine junk, broadcast) are not zones and act
  as before.
- **Strongest is the most damage per tick**, `damage / interval`
  compared by cross-multiplying in integers (`outranks` in `sim.rs`), the
  older (placed first) on a tie. A spike strip's interval is its slow,
  since it hits a zombie again only once the slow wears off. Per agent,
  not per zone: where two zones only partly overlap, each still hits the
  agents that only it covers.
- **Only zones that are on count**: a napalm still waiting for its first
  pulse or burnt out leaves the zombie to the others, and an unlit ditch
  doesn't outrank a burning one. So a second napalm on the first takes
  over once the first burns out. Which napalms burn is taken at the start
  of the tick, so one ending this tick can't let a weaker one hit the
  same zombie on the same tick. Napalm overlap uses hash-time positions
  like the strikes; gas and ditches use current positions as before.
- **Ditches light before any burns**: all ditches with a zombie on them
  light first, then the lit ones pulse, so which one is strongest does
  not depend on the order they burn in.
- **Card faces**: the line of a zone card (napalm, spike strip, gas trap,
  fuel ditch) ends with "Doesn't stack: only the strongest applies."
  (`cardFace`, from the effect: no cards.json change).
- **Hashes**: `AreaEffect::pulses` enters `Match::state_hash`, so the
  golden record's wave end hashes moved where a strike was still on the
  map, the last wave's too, so its final hash moved (`0c030abec6678c16`);
  its ticks and outcomes did not, nor did config, cards or map:
  `SIM_RULES_VERSION` 28 (`GOLDEN_HASHES` otherwise as in 27).

## Broadcast reach

- **A broadcast station reaches from its building's walls** (#68), like a
  garrison ("Garrison reach"): `Effect::Broadcast` builds the station's
  reach mask (`Tower::reach`, `Grid::reach`) at radius `radius_m × band
  scale`, and each running tick a civilian not yet alerted is alerted when
  the mask at its cell is ≤ that radius (`Reach::at`; outside the mask's
  box it is not reached). This replaces the check of each civilian against
  every station's centroid circle ("Moving civilians"). The edge is
  accurate to a cell, as for garrisons. The radius never changes once
  played (no buff touches it), so the mask is built once, on the play;
  being derived from the building and the radius, it is not in the state
  hash (the radius still is).
- **Browser:** a standing station's reach (`broadcast-reach`) and the
  broadcast card's targeting preview over a building are drawn as
  `offsetOutline`s of the building at the scaled radius, replacing their
  circles. The hover tooltip reads "landmark building · radius 225 m around
  the building", and the card face's area entry "civilians up to 150 m
  around the building wake" (`cards.json` text unchanged). The test
  hook's `drawn.broadcastRanges` holds the drawn outlines.
- **Rules version 29** (`GOLDEN_HASHES`: final `0c030abec6678c16`; config,
  cards and map hashes as in 28): the golden record plays no broadcast
  station, so its hash did not move. Records of version 28 no longer
  verify, accepted pre-launch. No balance run: the station is not in the
  starter deck and the bots don't play it, so `sim-headless match` plays
  the same matches.

## Buffs don't stack

- **Of each buff type, only the strongest applies** (#71), as for zones
  ("Zones don't stack"): two Observation posts reaching a garrison give
  +15% range, not +30%, and a fence segment or a held building two
  Engineer corps cover heals at one's rate. Different types combine: an
  Observation post and an Ammo depot both apply. Stacking copies of one
  card on one garrison was hard to read, like stacked zones.
- **The buff types** are garrison range and garrison fire rate (an
  `Effect::GarrisonBuff` offers both, each judged on its own) and repair
  (`Effect::Repair`). Corridor speed is a cell flag and can't stack;
  income and draw cards (Looting depot, logistics) are not buffs.
- **Strongest is the largest bonus** (range or fire-rate fraction, repair
  HP a second), the older structure (placed first) on a tie: structures
  are kept oldest first, so a later buff replaces the applied one only
  when strictly larger. Bands scale a buff's radius, never its bonus.
- **One function decides**: `Match::applied_buffs` lists, per building,
  the buff of each type that applies (`AppliedBuff {building, structure,
  type, bonus}`). `update_garrison_weapons` reads range and fire rate from
  it, `repair_reach` the held buildings' repair; fence cells covered by
  several engineers keep the largest gain a tick (a cell's own card's
  cell HP still caps it). `RepairReach` cells are sorted and unique, so
  `repaired_cells` no longer sorts.
- **Rules version 32** (on top of 31, engineers by segment). No buff or
  engineer is in the starter deck, so the golden record's hashes are those
  of 31 (`GOLDEN_HASHES`: final `0c030abec6678c16`); records of 31 with
  two buffs of a type on one target would replay differently, hence the
  bump. No fixture hash moved.
- **UI:** the card faces of garrison buffs and Engineer corps end with
  "Doesn't stack: only the strongest applies." (`face.noStack`, from the
  effect, as for zones). The worker sends `applied_buffs_json` with the
  structures (`state.buffs`), and a building's hover tooltip names each
  buff that applies to it after its band and HP, "Observation post +15%
  range", "Ammo depot +25% fire rate", "Engineer corps +5 HP/s", in the
  player's language like the rest of that tooltip (`match.buff.*`, the
  card's name through `cardText`: "Poste d'observation +15 % de
  portée"). French `face.noStack` reads "Ne se cumule pas : seul l'effet
  le plus fort s'applique.", which fits zones, strikes, buffs and
  engineers alike (it said "seule la plus forte", a zone's feminine).
