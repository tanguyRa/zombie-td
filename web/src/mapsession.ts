// A picked place's streamed map on the page: the shell, the block loader
// (IndexedDB cache and the server's shared map cache, then Overpass), the
// chunks handed to the worker, the "Loading the next district…" banner and
// the map bundle download. main.ts owns one per visit and aborts it when the
// player leaves.

import type { BuildingChunk } from "./map/chunks";
import { openBlockCache, type BlockStore, type BlockVersion, type CachedBlock } from "./map/cache";
import { MapLoader, type BlockServer, type MapLoaderStats } from "./map/loader";
import type { RemoteProfile } from "./profile/remote";
import type { MatchMap } from "./protocol";
import { translate } from "./i18n";
import { DistrictGate, buildShell, mapBundle, shellRingRadii, tooEmpty, type ShellJson } from "./stream";

let cachePromise: Promise<BlockStore> | null = null;
/** The page's block cache, opened once (IndexedDB, else memory). */
export function blockCache(): Promise<BlockStore> {
  cachePromise ??= openBlockCache();
  return cachePromise;
}

/** Bytes per block upload: under the server's cap (`LIMITS.blockBodyBytes`,
 *  4 MiB), with room for the request's own JSON. */
const UPLOAD_BYTES = 4 * 1024 * 1024 - 64 * 1024;
/** A lookup the server doesn't answer in this time counts as a failed one:
 *  the loader goes on with the local cache and Overpass. */
const LOOKUP_TIMEOUT_MS = 30_000;

/** The shared map cache through the server's profile. Uploads wait for this
 *  map's first issued match (the server takes only blocks of a match issued
 *  to the uploader), then go in requests under `UPLOAD_BYTES`; a refused
 *  one is only logged. `send` uploads at once and says when it is done (a
 *  claim's missing blocks). */
function blockServer(p: RemoteProfile): BlockServer & { matchIssued(): void; send(blocks: CachedBlock[]): Promise<void> } {
  let held: CachedBlock[] | null = [];
  const send = async (blocks: CachedBlock[]) => {
    const sent: Promise<void>[] = [];
    let batch: CachedBlock[] = [];
    let bytes = 0;
    const flush = () => {
      if (batch.length) sent.push(p.uploadBlocks(batch));
      batch = [];
      bytes = 0;
    };
    for (const b of blocks) {
      const n = JSON.stringify(b).length;
      if (bytes + n > UPLOAD_BYTES) flush();
      batch.push(b);
      bytes += n;
    }
    flush();
    await Promise.all(sent);
  };
  const sendLogged = (blocks: CachedBlock[]) => void send(blocks).catch((e) => console.warn("map cache: an upload failed", e));
  return {
    lookup: (blocks, signal) => p.lookupBlocks(blocks, AbortSignal.any([signal, AbortSignal.timeout(LOOKUP_TIMEOUT_MS)])),
    upload: (blocks) => (held ? held.push(...blocks) : sendLogged(blocks)),
    matchIssued() {
      if (held) sendLogged(held);
      held = null;
    },
    send,
  };
}

const $ = (id: string) => document.getElementById(id) as HTMLElement;

/** The banner over the game while a ring loads. */
const banner = {
  progress(_wave: number, loaded: number, needed: number) {
    $("district").hidden = false;
    $("district").dataset.state = "loading";
    $("d-msg").textContent = translate("match.district", { loaded, needed });
    const bar = $("d-bar") as HTMLProgressElement;
    bar.hidden = false;
    bar.max = Math.max(1, needed);
    bar.value = loaded;
    $("d-retry").hidden = true;
  },
  failed(_wave: number, message: string) {
    $("district").hidden = false;
    $("district").dataset.state = "failed";
    $("d-msg").textContent = translate("match.districtFailed", { error: message });
    ($("d-bar") as HTMLProgressElement).hidden = true;
    $("d-retry").hidden = false;
  },
  hide() {
    $("district").hidden = true;
    $("district").dataset.state = "";
  },
};

export interface MapSessionOptions {
  /** Backoff before the first retry of a failed query (test mode shortens it). */
  backoffMs?: number;
  /** Per-endpoint request limit and per-batch budget (test mode lengthens
   *  them: the E2E holds a "slow" request through whole waves). */
  requestTimeoutMs?: number;
  batchBudgetMs?: number;
  /** The server's profile: its shared map cache is asked before Overpass. */
  profile?: RemoteProfile;
}

export class MapSession {
  readonly shell: ShellJson;
  readonly shellJson: string;
  readonly loader: MapLoader;
  readonly gate: DistrictGate;
  /** Chunks the core refused (never expected: see `ChunkQueue`). */
  readonly refused: { block: number; error: string }[] = [];
  /** The worker's last `map` report. */
  worker = { stored: 0, queued: 0 };
  /** Wall time of the first load (ms), for the HUD title and the report. */
  firstLoadMs = 0;
  /** Waves 1–2 are in: a match can be built on this map. */
  ready = false;
  private toWorker: ((c: BuildingChunk) => void) | null = null;
  private server: ReturnType<typeof blockServer> | undefined;
  private aborted = false;

  private constructor(
    shell: ShellJson,
    private readonly cache: BlockStore,
    opts: MapSessionOptions,
  ) {
    this.shell = shell;
    this.shellJson = JSON.stringify(shell);
    this.server = opts.profile && blockServer(opts.profile);
    this.loader = new MapLoader({
      center: { lat: shell.center_lat, lon: shell.center_lon },
      ringRadii: shellRingRadii(shell),
      cache,
      server: this.server,
      ...(opts.backoffMs !== undefined ? { backoffMs: opts.backoffMs } : {}),
      ...(opts.requestTimeoutMs !== undefined ? { requestTimeoutMs: opts.requestTimeoutMs } : {}),
      ...(opts.batchBudgetMs !== undefined ? { batchBudgetMs: opts.batchBudgetMs } : {}),
    });
    this.gate = new DistrictGate(this.loader, banner);
    // Background blocks go to the worker once a match was built on this map
    // (before that, `matchMap()` picks them up from `loader.chunks()`).
    this.loader.on("chunk", (c) => this.toWorker?.(c));
    this.loader.on("listenerError", ({ event, error }) => console.error(`map loader: a ${event} listener failed`, error));
    this.loader.on("error", ({ blocks, error }) => console.warn(`map loader: ${blocks.length} blocks failed`, error));
  }

  /** No name: the shell's is a constant (`STREAMED_SHELL_NAME`), never the
   *  place's display label (the record, and so the profile, carries it). */
  static async open(lat: number, lon: number, opts: MapSessionOptions = {}): Promise<MapSession> {
    return new MapSession(buildShell(lat, lon), await blockCache(), opts);
  }

  /** Load waves 1–2 (cache, then Overpass), reporting progress. Throws when
   *  it fails or the place is too empty to play. */
  async start(progress: (loaded: number, needed: number) => void): Promise<void> {
    const t0 = performance.now();
    const tick = () => {
      const p = this.loader.ringProgress(2);
      progress(p.loaded, p.needed);
    };
    tick();
    const timer = setInterval(tick, 200);
    try {
      const first = await this.loader.start();
      this.firstLoadMs = performance.now() - t0;
      const empty = tooEmpty(first);
      if (empty) {
        this.abort();
        throw new Error(empty);
      }
      this.ready = true;
    } finally {
      clearInterval(timer);
    }
  }

  /** The server issued a match on this map: the downloaded blocks can be uploaded. */
  matchIssued() {
    this.server?.matchIssued();
  }

  /** The map for a new match (`init`): every chunk loaded so far. Later
   *  chunks go to `send` as they arrive. */
  matchMap(send: (c: BuildingChunk) => void): MatchMap {
    this.toWorker = send;
    return { shell: this.shellJson, chunks: this.loader.chunks() };
  }

  /** The worker's `map` report. A refused chunk is a bug in the loader's
   *  superset rule: loud in the console. */
  onWorker(m: { stored: number; queued: number; refused: { block: number; error: string }[] }) {
    this.worker = { stored: m.stored, queued: m.queued };
    for (const r of m.refused) {
      console.error(`streamed map: the match refused block ${r.block}: ${r.error}`);
      this.refused.push(r);
    }
  }

  /** The map bundle JSON for this run record (its blocks, the shell). */
  bundle(recordJson: string): string {
    return JSON.stringify({ ...this.shell, chunks: this.recordChunks(recordJson) });
  }

  /** This run record's chunks (its blocks, in block id order), as the map bundle and the server's replay take them. */
  recordChunks(recordJson: string): BuildingChunk[] {
    const rec = JSON.parse(recordJson) as { map: { source: string; blocks: number[] } };
    if (rec.map.source !== "chunks") throw new Error("not a streamed match");
    return mapBundle(this.shell, this.loader.chunks(), rec.map.blocks).chunks;
  }

  /** The version of each block of this run record, as it was loaded: what
   *  the claim names for the server's replay. */
  recordBlocks(recordJson: string): BlockVersion[] {
    const rec = JSON.parse(recordJson) as { map: { source: string; blocks: number[] } };
    if (rec.map.source !== "chunks") throw new Error("not a streamed match");
    const hashes = this.loader.blockHashes();
    return rec.map.blocks.map((id) => {
      const hash = hashes.get(id);
      if (!hash) throw new Error(`block ${id} of the record is not loaded`);
      return { id, hash };
    });
  }

  /** Upload blocks `ids` from the block cache to the server, as this map
   *  loaded them (a claim the server answered `unknown_block`). */
  async uploadLoaded(ids: number[]): Promise<void> {
    if (!this.server) return;
    const hashes = this.loader.blockHashes();
    const got = await this.cache.getMany(ids);
    await this.server.send([...got.values()].filter((b) => b.hash === hashes.get(b.id)));
  }

  /** For the test hook and the HUD. */
  info(): { center: [number, number]; radius: number; waveBlocks: number[][]; ready: boolean[]; stats: MapLoaderStats; worker: { stored: number; queued: number }; refused: { block: number; error: string }[]; firstLoadMs: number; district: number | null; aborted: boolean } {
    return {
      center: [this.shell.center_lat, this.shell.center_lon],
      radius: this.shell.radius_m,
      waveBlocks: this.loader.waveBlocks.map((w) => [...w]),
      ready: this.loader.waveBlocks.map((_, w) => this.loader.ringReady(w + 1)),
      stats: { ...this.loader.stats },
      worker: { ...this.worker },
      refused: this.refused.map((r) => ({ ...r })),
      firstLoadMs: this.firstLoadMs,
      district: this.gate.waiting,
      aborted: this.aborted,
    };
  }

  /** Leaving: stop loading (pending waits end), nothing more reaches the worker. */
  abort() {
    this.aborted = true;
    this.toWorker = null;
    this.gate.cancel();
    this.loader.abort();
  }
}
