// Simulation worker: owns the WASM match (sim-core `Match`), runs it on a
// fixed 20 Hz accumulator while a wave runs, applies the player's actions at
// tick boundaries and publishes positions/states to the main thread.
//
// Determinism: the only inputs that reach the sim are `Action`s (applied
// with `WasmMatch.apply`) and `step`s. Pause, speed and frame timing only
// decide *when* the worker steps, never what a step does. The sim is only
// stepped while a wave runs: prep and the result screens are static (no
// cosmetic wander), so the run record holds no idle prep ticks and a replay
// never pays for them (DECISIONS.md, "Browser match (T5)").
//
// Streamed maps (picked places): the match is built on a shell and the
// chunks loaded so far; later chunks arrive as `chunk` messages and go to
// `add_buildings` only while no wave runs (a chunk arriving mid-wave waits
// for its end). The core stores them and applies them at the reveal that
// first needs them, in block id order, so when a chunk arrives never
// changes the game (DECISIONS.md, "Streaming map (T6b)").
import init, { WasmMatch } from "./wasm/pkg/sim_wasm.js";
import configJson from "../../config.default.json?raw";
import {
  Action,
  ActionError,
  FromWorker,
  FromWorkerTagged,
  H_COUNT,
  H_INTERVAL,
  H_LATEST,
  H_SEQ,
  H_TICK,
  H_TIME,
  MatchPhase,
  MatchStatus,
  Pick,
  Query,
  QueryResult,
  ReplayCheck,
  ReplayProgressMsg,
  SLOTS,
  SPEEDS,
  Structure,
  TEST_SPEEDS,
  ToWorker,
  headerViews,
  nowAbs,
  sharedBytes,
  slotViews,
  structureBuildings,
} from "./protocol";
import { ChunkQueue, errorText } from "./stream";

const config = JSON.parse(configJson);
const TICK_MS = 1000 / config.tick_hz;
const CAPACITY: number = config.max_population;
const LEVEL_FENCE_HP: number = config.fence_cell_hp;
const OSM_WALL_HP: number = config.osm_wall_cell_hp;
/** Fast mode: step for at most this long per loop turn, then yield so
 *  messages (actions, pause) get through. */
const FAST_SLICE_MS = 40;

let wasmReady: Promise<unknown> | null = null;
let m: WasmMatch | null = null;
let memory: WebAssembly.Memory | null = null;
let shared: SharedArrayBuffer | null = null;
let testMode = false;
let latest = 0;
let lastWrite = 0;
let paused = false;
let speed = 1;
/** The speed of played matches and of replays, each kept across matches of
 *  its kind: a replay's Max never carries into a played match (`speed` is
 *  the current match's, one of these). */
let playSpeed = 1;
let replaySpeed = 1;
let pauseAt: number | null = null;
let acc = 0;
let lastTime = 0;
let loopTimer: ReturnType<typeof setTimeout> | null = null;
let tickMs: number[] = [];
let lastPlacementsSend = 0;
let generation = 0;
let lastPhase: MatchPhase | null = null;
let lastPausedSent = false;
/** Applied buildings and water cells last sent (`sendGeometryIfChanged`). */
let geometryKey = "";
let gridW = 0;
let cell = 2;
const queue: { id: number; action: Action }[] = [];
const chunks = new ChunkQueue();

// ---- replay viewer (init.replay): the record's actions drive the match
// through sim-core's `Replayer` (`WasmMatch.replay_*` / `replay_run`); pause
// and speed decide only when it steps, like a played match. Never claims,
// never reads or writes the profile: the page sends only the record and map.
/** The init a replay was built from (to rebuild it for a jump back). */
let replaySrc: Extract<ToWorker, { type: "init" }> | null = null;
/** A jump in progress: run as fast as possible until this wave's prep opens. */
let jumpTo: number | null = null;
/** Steps asked for while paused (`replay_ctl step`). */
let stepsAsked = 0;
/** Wall time before which the next replay slice waits (a short hold after
 *  each action at 1×–4×, so a prep's plays can be followed). */
let holdUntil = 0;
let replayReset = true;
let replayDone = false;
/** Hold after a replayed action at 1× (divided by the speed). */
const REPLAY_ACTION_HOLD_MS = 400;
interface ReplayRun {
  ticks: number;
  actions: number;
  done: boolean;
  stopped_at_wave: boolean;
  tick: number;
  end_tick: number;
  next_action: number;
  checks: ReplayCheck[];
  summary?: Record<string, unknown>;
  error?: ReplayProgressMsg["error"];
}
let replayActions = 0;

/** The page's id of the match being built or played (the last `init`'s
 *  `match`; 0 after a `stop`): every message is tagged with it. */
let matchTag = 0;
const post = (msg: FromWorker, transfer: Transferable[] = []) =>
  (self as unknown as Worker).postMessage({ ...msg, match: matchTag } satisfies FromWorkerTagged, transfer);

const ABORTED: ActionError = { error: "aborted", message: "the match was stopped" };
/** Settle every queued action with `aborted` (stop, re-init): nothing waits forever. */
function abortQueue() {
  for (const { id, action } of queue.splice(0)) post({ type: "action", id, action, error: ABORTED });
}

function status(): MatchStatus {
  return JSON.parse(m!.status_json());
}

function publish() {
  if (!m || !memory) return;
  m.pack();
  const n = m.count();
  const pos = new Float32Array(memory.buffer, m.positions_ptr(), n * 2);
  const render = new Uint8Array(memory.buffer, m.render_ptr(), n);
  const t = nowAbs();
  const tick = Number(m.tick());
  if (shared) {
    const next = (latest + 1) % SLOTS;
    const v = slotViews(shared, CAPACITY, next);
    v.pos.set(pos);
    v.render.set(render);
    const h = headerViews(shared);
    h.f64[H_INTERVAL] = lastWrite ? Math.min(250, t - lastWrite) : TICK_MS;
    h.f64[H_TIME] = t;
    Atomics.store(h.i32, H_TICK, tick);
    Atomics.store(h.i32, H_COUNT, n);
    Atomics.store(h.i32, H_LATEST, next);
    Atomics.add(h.i32, H_SEQ, 1);
    latest = next;
  } else {
    const p = pos.slice();
    const r = render.slice();
    post({ type: "frame", tick, time: t, count: n, pos: p, render: r }, [p.buffer, r.buffer]);
  }
  lastWrite = t;
}

function sendStatus(st: MatchStatus = status()) {
  const sorted = [...tickMs].sort((a, b) => a - b);
  post({
    type: "status",
    status: st,
    perf: {
      simMsLast: tickMs.length ? tickMs[tickMs.length - 1] : 0,
      simMsP95: sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] : 0,
      paused,
      speed,
      pauseAt,
    },
  });
}

let structures: Structure[] = [];
function sendState() {
  if (!m) return;
  structures = JSON.parse(m.structures_json());
  post({
    type: "state",
    hand: JSON.parse(m.hand_json()),
    structures,
    results: JSON.parse(m.results_json()),
    attempts: JSON.parse(m.attempts_json()),
  });
  sendPlacements();
}

/** Fence and gate cells as [x, y, hp share, flags]: hp over the owning
 *  card's cell hp (OSM walls and the level's own fences use the config's);
 *  flags 1 for a gate, + 2 on an OSM wall (a player's fence rebuilt on a
 *  broken wall cell is the player's), + 4 in a segment placed engineer
 *  corps repair. */
function fenceShares(): Float32Array {
  const raw = m!.fences();
  const full = new Map<number, number>();
  for (const s of structures) if (s.kind.type === "fence") for (const c of s.kind.cells) full.set(c, s.kind.cell_hp);
  const repaired = new Set(m!.repaired_cells());
  const out = new Float32Array(raw.length);
  for (let i = 0; i < raw.length; i += 4) {
    const c = Math.floor(raw[i + 1] / cell) * gridW + Math.floor(raw[i] / cell);
    const own = full.get(c);
    const wall = own === undefined && raw[i + 3] >= 2;
    out[i] = raw[i];
    out[i + 1] = raw[i + 1];
    out[i + 2] = raw[i + 2] / (own ?? (wall ? OSM_WALL_HP : LEVEL_FENCE_HP));
    out[i + 3] = (raw[i + 3] % 2) + (wall ? 2 : 0) + (repaired.has(c) ? 4 : 0);
  }
  return out;
}

function sendPlacements() {
  if (!m) return;
  const towers = new Float32Array(m.towers());
  const fences = fenceShares();
  const spikes = new Float32Array(m.spikes());
  const mines = new Float32Array(m.mines());
  const lures = new Float32Array(m.lures());
  const gas = new Float32Array(m.gas());
  const ditches = new Float32Array(m.ditches());
  const safeAreas = new Uint32Array(m.safe_area_cells());
  post({ type: "placements", towers, fences, spikes, mines, lures, gas, ditches, safeAreas }, [towers.buffer, fences.buffer, spikes.buffer, mines.buffer, lures.buffer, gas.buffer, ditches.buffer, safeAreas.buffer]);
  lastPlacementsSend = performance.now();
}

function sendGeometryIfChanged() {
  if (!m) return;
  const offsets = new Uint32Array(m.building_offsets());
  const water = new Uint32Array(m.water_cells());
  const slow = new Float32Array(m.slow_lines());
  const key = `${offsets.length - 1}:${water.length}:${slow.length}`;
  if (key === geometryKey) return;
  geometryKey = key;
  const coords = new Float32Array(m.building_coords());
  const info = new Float32Array(m.building_info());
  post(
    { type: "geometry", geometry: { buildingCoords: coords, buildingOffsets: offsets, buildingInfo: info, waterCells: water, slowLines: slow } },
    [coords.buffer, offsets.buffer, info.buffer, water.buffer, slow.buffer],
  );
}

/** Everything the main thread shows after the phase may have changed. */
function afterChange() {
  const st = status();
  if (st.phase !== lastPhase) {
    if (st.phase === "prep" || lastPhase === null) sendGeometryIfChanged();
    if (st.phase === "prep" && !replaySrc) {
      tickMs = [];
      // Every prep starts unpaused: a pause belongs to the wave it was
      // pressed in, not to the next one or a retry. (Tests that need a wave
      // to start paused set `pause_at` to the prep's tick.)
      paused = false;
      pauseAt = null;
    }
    lastPhase = st.phase;
    // Both interpolation slots hold the new positions (a reveal or a
    // retry moves everyone at once).
    publish();
    publish();
  }
  // State first: the main thread shows a result panel when the status
  // changes the phase, and reads the results from the state.
  sendState();
  sendStatus(st);
}

/** Hand the queued chunks to the match unless a wave runs, then report. */
function flushChunks(report = false) {
  if (!m) return;
  const w = m;
  const before = chunks.stored;
  const refused = chunks.size ? chunks.flush(w.phase(), (c) => w.add_buildings(JSON.stringify(c))) : [];
  if (report || refused.length || chunks.stored !== before) post({ type: "map", stored: chunks.stored, queued: chunks.size, refused });
}

function applyQueued(): boolean {
  if (!m || queue.length === 0) return false;
  const replies: FromWorker[] = [];
  while (queue.length) {
    const { id, action } = queue.shift()!;
    let error: ActionError | null = null;
    try {
      m.apply(JSON.stringify(action));
    } catch (e) {
      try {
        error = JSON.parse(String(e));
      } catch {
        error = { error: "unknown", message: String(e) };
      }
    }
    replies.push({ type: "action", id, action, error });
  }
  publish();
  afterChange();
  // Replies last, so whoever awaits an action sees its state already.
  for (const r of replies) post(r);
  return true;
}

function stepOnce() {
  const t0 = performance.now();
  m!.step(1);
  tickMs.push(performance.now() - t0);
  if (tickMs.length > 100) tickMs.shift();
}

function loop(gen: number) {
  if (gen !== generation || !m) return;
  // Chunks that waited for the wave's end, then actions (they apply at this
  // tick boundary): a Next wave sent after a chunk always finds it added.
  flushChunks();
  applyQueued();
  const now = performance.now();
  acc += now - lastTime;
  lastTime = now;
  if (acc > 250) acc = 250; // don't spiral after a stall
  let stepped = false;
  const runnable = () => !paused && m!.phase() === "running";
  // `pause_at` is only consumed while a wave runs, so a test can set it to
  // the prep's tick to have the wave start paused.
  const hitPauseAt = () => {
    if (pauseAt !== null && m!.phase() === "running" && Number(m!.tick()) >= pauseAt) {
      paused = true;
      pauseAt = null;
      return true;
    }
    return false;
  };
  if (!hitPauseAt() && runnable()) {
    if (speed === 0) {
      // Test-only "as fast as possible": step for a time slice, then yield.
      const until = performance.now() + FAST_SLICE_MS;
      while (performance.now() < until && runnable() && !hitPauseAt()) {
        stepOnce();
        stepped = true;
      }
      acc = 0;
    } else {
      // `speed` ticks per 50 ms of wall time (1, 2, 4; 16 in test mode).
      while (acc >= TICK_MS) {
        acc -= TICK_MS;
        for (let i = 0; i < speed && runnable() && !hitPauseAt(); i++) {
          stepOnce();
          stepped = true;
        }
      }
    }
  } else acc = 0;
  const pauseChanged = paused !== lastPausedSent;
  if (stepped || pauseChanged) {
    lastPausedSent = paused;
    publish();
    const st = status();
    if (st.phase !== lastPhase) afterChange();
    else {
      sendStatus(st);
      // A pause always sends placements, so the paused frame is current.
      // `paused` too, not just `pauseChanged`: a resume and the pause_at it
      // runs into can fall in one turn, leaving `paused` as last sent.
      if (paused || pauseChanged || now - lastPlacementsSend > 250) sendPlacements();
    }
  }
  const fast = !paused && speed === 0 && m.phase() === "running";
  loopTimer = setTimeout(() => loop(gen), fast ? 0 : Math.max(0, TICK_MS - acc - 1));
}
/** One replay slice: `replay_run` with these budgets, then everything the
 *  page shows, and the `replay` progress message. */
function replaySlice(maxTicks: number, maxActions: number, maxMs: number, stopWave: number): ReplayRun {
  const t0 = performance.now();
  const r = JSON.parse(m!.replay_run(maxTicks, maxActions, maxMs, stopWave)) as ReplayRun;
  if (r.ticks > 0) {
    // Per-tick cost of this slice (the HUD's "Sim ms/tick").
    tickMs.push((performance.now() - t0) / r.ticks);
    if (tickMs.length > 100) tickMs.shift();
  }
  if (r.ticks > 0 || r.actions > 0 || r.checks.length > 0 || r.done !== replayDone || replayReset) {
    publish();
    if (r.actions > 0 || status().phase !== lastPhase) afterChange();
    else {
      sendStatus();
      if (performance.now() - lastPlacementsSend > 250) sendPlacements();
    }
    postReplay(r);
  }
  replayDone = r.done;
  return r;
}

function postReplay(r: ReplayRun) {
  post({
    type: "replay",
    reset: replayReset,
    tick: r.tick,
    endTick: r.end_tick,
    nextAction: r.next_action,
    actions: replayActions,
    checks: r.checks,
    done: r.done,
    error: r.error ?? null,
    summary: r.summary ?? null,
    paused,
    speed,
    jumping: jumpTo,
  });
  replayReset = false;
}

function replayLoop(gen: number) {
  if (gen !== generation || !m) return;
  const now = performance.now();
  let next = TICK_MS;
  if (jumpTo !== null) {
    const r = replaySlice(1e9, 1e9, FAST_SLICE_MS, jumpTo);
    if (r.stopped_at_wave || r.done) {
      jumpTo = null;
      paused = true;
      sendStatus();
      postReplay({ ...r, checks: [] });
    }
    next = 0;
  } else if (stepsAsked > 0) {
    stepsAsked--;
    replaySlice(1, 1e9, 0, 0);
    next = 0;
  } else if (!paused && !replayDone && now >= holdUntil) {
    if (speed === 0) {
      replaySlice(1e9, 1e9, FAST_SLICE_MS, 0);
      next = 0;
    } else {
      acc += now - lastTime;
      if (acc > 250) acc = 250;
      const ticks = Math.floor(acc / TICK_MS) * speed;
      if (ticks > 0) {
        // One action per slice, then a short hold: a prep's plays (applied
        // on one tick, since the browser never steps prep) can be followed.
        const r = replaySlice(ticks, 1, 0, 0);
        acc -= (ticks / speed) * TICK_MS;
        // A hold drops the leftover time: no catch-up turn right after it.
        if (r.actions > 0) {
          holdUntil = performance.now() + REPLAY_ACTION_HOLD_MS / speed;
          acc = 0;
        }
      }
    }
  } else acc = 0;
  lastTime = now;
  loopTimer = setTimeout(() => replayLoop(gen), next === 0 ? 0 : Math.max(0, TICK_MS - acc - 1));
}

function query(q: Query): QueryResult {
  const w = m!;
  switch (q.q) {
    case "pick": {
      const building = w.building_at(q.x, q.y);
      // A click inside a building holding a card means that card's structure
      // (a garrison, a buff), even with
      // a fence just outside its wall. Otherwise a fence cell at the point or
      // within ~3 m (cells are 2 m: a click needn't hit the exact cell),
      // nearest first.
      let structure = -1;
      const garrison = building >= 0 ? structures.find((s) => structureBuildings(s).includes(building)) : undefined;
      if (garrison) structure = garrison.id;
      const r = 3;
      let best = Infinity;
      if (!garrison)
        for (let dy = -r; dy <= r; dy += 1)
          for (let dx = -r; dx <= r; dx += 1) {
            const d = dx * dx + dy * dy;
            if (d > r * r || d >= best) continue;
            const s = w.structure_at(q.x + dx, q.y + dy);
            if (s >= 0) {
              structure = s;
              best = d;
            }
          }
      const pick: Pick = {
        building,
        structure,
        repairCost: structure >= 0 ? w.repair_cost(structure) : -1,
        refund: structure >= 0 ? w.pull_down_refund(structure) : -1,
        revealed: w.point_revealed(q.x, q.y),
        wave: w.wave_of_point(q.x, q.y),
      };
      return { q: "pick", pick };
    }
    case "fence_length": {
      try {
        return { q: "fence_length", length: w.fence_length_m(new Float32Array(q.pts)), error: null };
      } catch (e) {
        let msg = String(e);
        try {
          msg = JSON.parse(msg).message;
        } catch {
          /* plain string */
        }
        return { q: "fence_length", length: null, error: msg };
      }
    }
    case "costs": {
      const exists = structures.some((s) => s.id === q.id);
      return { q: "costs", exists, repairCost: exists ? w.repair_cost(q.id) : -1, refund: exists ? w.pull_down_refund(q.id) : -1 };
    }
    case "repair_cover":
      return { q: "repair_cover", cells: Array.from(w.repair_cover(q.building, q.radius)) };
    case "agents": {
      w.pack();
      const n = w.count();
      const pts = Array.from(new Float32Array(memory!.buffer, w.positions_ptr(), n * 2));
      const states = Array.from(new Uint8Array(memory!.buffer, w.render_ptr(), n));
      return { q: "agents", pts, states };
    }
  }
}

/** Build a match (or a replay). `jump`: a replay rebuilt for a jump to
 *  this wave, set before its loop first runs (1: paused at the start). */
async function initMatch(msg: Extract<ToWorker, { type: "init" }>, jump: number | null = null) {
  const myGen = ++generation;
  matchTag = msg.match;
  if (loopTimer) clearTimeout(loopTimer);
  // Drop the old match now: `chunk` messages that arrive while the WASM
  // loads belong to the new match and must wait for it.
  if (m) m.free();
  m = null;
  abortQueue();
  const map = msg.map;
  chunks.reset("chunks" in map ? map.chunks.map((c) => c.block_id) : []);
  if (!wasmReady) wasmReady = init();
  const wasm = (await wasmReady) as { memory: WebAssembly.Memory };
  if (myGen !== generation) return; // a newer init or a stop arrived meanwhile
  memory = wasm.memory;
  testMode = !!msg.test;
  replaySrc = msg.replay ? msg : null;
  jumpTo = null;
  stepsAsked = 0;
  holdUntil = 0;
  replayReset = true;
  replayDone = false;
  try {
    if (msg.replay) {
      const rec = msg.replay.record;
      replayActions = (JSON.parse(rec) as { actions: unknown[] }).actions.length;
      m = "level" in map ? WasmMatch.replay_level(rec, map.level) : WasmMatch.replay_chunks(rec, map.shell, JSON.stringify(map.chunks));
    } else {
      const setup = JSON.stringify(msg.setup);
      m = "level" in map ? new WasmMatch(map.level, setup) : WasmMatch.new_streaming(map.shell, setup, JSON.stringify(map.chunks));
    }
  } catch (e) {
    post({ type: "error", message: `${msg.replay ? "Can't replay this run" : "Could not build the match"}: ${errorText(e)}`, fatal: true });
    return;
  }
  gridW = m.grid_w();
  cell = m.cell_size();
  shared = self.crossOriginIsolated ? new SharedArrayBuffer(sharedBytes(CAPACITY)) : null;
  latest = 0;
  lastWrite = 0;
  tickMs = [];
  paused = jump !== null && jump <= 1;
  speed = msg.replay ? replaySpeed : playSpeed;
  pauseAt = null;
  lastPhase = null;
  geometryKey = "";
  structures = [];
  const st = status();
  const rings: number[] = [];
  for (let w = 1; w <= st.waves; w++) rings.push(m.ring_radius_m(w));
  post({
    type: "ready",
    shared,
    level: {
      capacity: CAPACITY,
      gridW,
      gridH: m.grid_h(),
      cell,
      center: Array.from(m.center()) as [number, number],
      rings,
      hashDims: Array.from(m.hash_dims()) as [number, number, number],
    },
  });
  afterChange();
  lastTime = performance.now();
  acc = 0;
  if (replaySrc) {
    if (jump !== null && jump > 1) jumpTo = jump;
    // The opening check (attempt 0's prep) and the first report.
    replaySlice(0, 0, 0, 0);
    replayLoop(generation);
    return;
  }
  if ("chunks" in map) flushChunks(true);
  loop(generation);
}

/** Jump to wave `w`'s first prep: forward from here, or (at or past it)
 *  rebuilt from the record first. Paused when it gets there. */
async function replayJump(w: number) {
  if (!m || !replaySrc) return;
  const st = status();
  const ahead = st.wave < w;
  if (!ahead) {
    // Rebuilt paused or already jumping: its loop must never run a slice
    // with no stop wave (at Max that would run on past the target).
    const src = replaySrc;
    await initMatch(src, w);
    if (!m || replaySrc !== src) return;
    if (w > 1) return;
  }
  if (w <= 1) {
    paused = true;
    sendStatus();
    postReplay(JSON.parse(m.replay_run(0, 0, 0, 0)) as ReplayRun);
    return;
  }
  jumpTo = w;
}

self.onmessage = async (ev: MessageEvent<ToWorker>) => {
  const msg = ev.data;
  if (msg.type === "init") return initMatch(msg);
  if (msg.type === "stop") {
    generation++;
    matchTag = 0;
    replaySrc = null;
    jumpTo = null;
    if (loopTimer) clearTimeout(loopTimer);
    m?.free();
    m = null;
    abortQueue();
    chunks.reset();
    return;
  }
  if (msg.type === "chunk") {
    // A replay has its whole map up front.
    if (replaySrc) return;
    // Kept for the match being built when there is none yet (dropped by
    // the next init or stop).
    chunks.push(msg.chunk);
    flushChunks(true);
    return;
  }
  if (!m) {
    // No match (stopped, or the first init is still loading): answer every
    // request so its promise settles.
    if (msg.type === "action") post({ type: "action", id: msg.id, action: msg.action, error: ABORTED });
    else if (msg.type === "query" || msg.type === "record" || msg.type === "hash") post({ type: msg.type, id: msg.id, aborted: true } as FromWorker);
    return;
  }
  if (replaySrc) {
    // The replay viewer: read-only. Its own controls, pause and speed (any
    // phase), the read-only queries; actions are refused.
    switch (msg.type) {
      case "action":
        post({ type: "action", id: msg.id, action: msg.action, error: { error: "read_only", message: "a replay plays the record's actions only" } });
        return;
      case "replay_ctl":
        if (msg.op === "step") {
          paused = true;
          stepsAsked++;
        } else void replayJump(msg.wave);
        sendStatus();
        return;
      case "pause":
        paused = msg.paused;
        break;
      case "pause_toggle":
        paused = !paused;
        break;
      case "speed":
        if (SPEEDS.includes(msg.speed) || msg.speed === 0) speed = replaySpeed = msg.speed;
        else post({ type: "error", message: `speed ${msg.speed} is not allowed` });
        break;
      case "pause_at":
        break;
      default:
        handleRead(msg);
        return;
    }
    holdUntil = 0;
    sendStatus();
    postReplay(JSON.parse(m.replay_run(0, 0, 0, 0)) as ReplayRun);
    return;
  }
  switch (msg.type) {
    case "action":
      // Applied at the next tick boundary (the start of the next loop turn).
      queue.push({ id: msg.id, action: msg.action });
      break;
    case "replay_ctl":
      break;
    case "pause":
      // Only a running wave can be paused (prep and the result screens
      // never step anyway); entering prep clears it.
      if (m.phase() === "running") paused = msg.paused;
      sendStatus();
      break;
    case "pause_toggle":
      if (m.phase() === "running") paused = !paused;
      sendStatus();
      break;
    case "speed":
      if (SPEEDS.includes(msg.speed) || (testMode && TEST_SPEEDS.includes(msg.speed))) speed = playSpeed = msg.speed;
      else post({ type: "error", message: `speed ${msg.speed} is not allowed` });
      sendStatus();
      break;
    case "pause_at":
      if (testMode) pauseAt = msg.tick;
      sendStatus();
      break;
    default:
      handleRead(msg);
  }
};

/** Read-only requests, for a played match and a replay alike. */
function handleRead(msg: ToWorker) {
  const w = m!;
  switch (msg.type) {
    case "query":
      if (msg.query.q === "agents" && !testMode) {
        post({ type: "query", id: msg.id, aborted: true });
        break;
      }
      post({ type: "query", id: msg.id, result: query(msg.query) });
      break;
    case "record":
      // A replay answers with the record it plays.
      post({ type: "record", id: msg.id, json: replaySrc ? w.replay_record() : w.record() });
      break;
    case "hash":
      post({ type: "hash", id: msg.id, tick: Number(w.tick()), hash: w.state_hash() });
      break;
    case "field": {
      const data = new Int32Array(msg.kind === "chase" ? w.chase_field() : w.flee_field());
      post({ type: "field", kind: msg.kind, data, w: w.grid_w(), h: w.grid_h() }, [data.buffer]);
      break;
    }
  }
}
