// Real run records for the server's verified claims (api.test.ts), played
// with the web WASM build (`npm run wasm`) on what the server issued: on
// the Marais level, streamed from the committed chunk fixture, or streamed
// on raw blocks as the browser's block cache keeps them.
import { readFileSync } from "node:fs";
import { initSync, WasmMatch } from "../../src/wasm/pkg/sim_wasm.js";
import { MemoryBlockCache, type CachedBlock } from "../../src/map/cache";
import { projectBlock } from "../../src/map/chunks";
import { MapLoader } from "../../src/map/loader";
import type { IssuedMatch } from "../../src/profile/remote";
import { buildShell, shellRingRadii } from "../../src/stream";
import { fakeOverpass, loadLevel, REPO, waysFromLevel } from "./fixtures";

initSync({ module: readFileSync(new URL("../../src/wasm/pkg/sim_wasm_bg.wasm", import.meta.url)) });

export const GOLDEN = readFileSync(`${REPO}crates/sim-core/tests/fixtures/run_record_golden.json`, "utf8");
export const MARAIS = `${REPO}levels/paris-marais.json`;
const LEVEL = readFileSync(MARAIS, "utf8");
/// The chunks of the Marais (crates/sim-core/tests/fixtures/map_chunks.json).
export const CHUNKS: unknown[] = JSON.parse(readFileSync(`${REPO}crates/sim-core/tests/fixtures/map_chunks.json`, "utf8"));

const setupOf = (m: IssuedMatch) => JSON.stringify({ seed: m.seed, deck: m.deck, population_multiplier: m.populationMultiplier });

/// The record of match `m` on the Marais, left in wave 1's prep; with
/// `wave1`, left after winning wave 1 with the golden record's first plays
/// (seed 12 and the starter deck only: 744 civilians saved, 1 ticket).
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function maraisRun(m: IssuedMatch, wave1 = false): any {
  const w = new WasmMatch(LEVEL, setupOf(m));
  if (wave1) {
    for (const a of JSON.parse(GOLDEN).actions.slice(0, 6)) w.apply(JSON.stringify(a.action));
    w.apply(JSON.stringify({ type: "start_wave" }));
    while (w.phase() === "running") w.step(50);
    if (w.phase() !== "wave_won") throw new Error(`wave 1 ${w.phase()}: not seed 12 and the starter deck?`);
  }
  const r = JSON.parse(w.record());
  w.free();
  return r;
}

/// The record of match `m` streamed on the Marais chunks (the shell the
/// browser builds for that centre), left in wave 1's prep.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function streamedRun(m: IssuedMatch): any {
  const w = WasmMatch.new_streaming(JSON.stringify(buildShell(48.858, 2.358)), setupOf(m), JSON.stringify(CHUNKS));
  const r = JSON.parse(w.record());
  w.free();
  return r;
}

/// The centre of a streamed match on the Marais (streamedRun's).
const SHELL = buildShell(48.858, 2.358);
const CENTRE = { lat: SHELL.center_lat, lon: SHELL.center_lon };

/// The raw blocks of waves 1–2 of a match streamed at the Marais's centre,
/// as the browser's block cache keeps them (the map loader on a fake
/// Overpass answering the level's buildings), in block id order.
export async function maraisBlocks(): Promise<CachedBlock[]> {
  const cache = new MemoryBlockCache();
  const fake = fakeOverpass(waysFromLevel(loadLevel("paris-marais")));
  const loader = new MapLoader({ center: CENTRE, ringRadii: shellRingRadii(SHELL), cache, fetch: fake.fetch, urls: ["https://overpass.test/api"], sleep: async () => {} });
  const ids = (await loader.start()).map((c) => c.block_id);
  loader.abort();
  const got = await cache.getMany(ids);
  return ids.map((id) => got.get(id)!);
}

/// The record of match `m` streamed at the Marais's centre on `blocks`
/// (projected as the browser does), left in wave 1's prep.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function blocksRun(m: IssuedMatch, blocks: CachedBlock[]): any {
  const w = WasmMatch.new_streaming(JSON.stringify(SHELL), setupOf(m), JSON.stringify(blocks.map((b) => projectBlock(b, CENTRE))));
  const r = JSON.parse(w.record());
  w.free();
  return r;
}
