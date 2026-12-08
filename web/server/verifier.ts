// The run verifier of the server: sim-wasm's `verify_level` /
// `verify_chunks` (the verifier of `sim-headless verify`, compiled to WASM)
// in one worker thread, so a replay never blocks the server's requests.
// Replays run one at a time from a small queue, each under a time limit: a
// replay past it ends the worker (the next replay gets a new one).
//
// This file is also the worker's code: the worker runs this same module
// (the bundled server, or this file under the unit tests), and the branch
// at the bottom answers each job. So it imports nothing but Node built-ins
// and the WASM package, and only types from the rest of the server.
import { readFileSync } from "node:fs";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import { initSync, verify_chunks, verify_level } from "../src/wasm/pkg/sim_wasm.js";

/// Most seconds one replay may take: a match at 1.3 km replays in minutes.
export const VERIFY_TIMEOUT_MS = 5 * 60_000;
/// Most claims waiting for the verifier (the one replaying included).
export const VERIFY_QUEUE = 16;

/// What to replay: the record, the map (a level, or a shell and its
/// chunks, all JSON) and what the server issued (`ExpectedRun` JSON).
export type VerifyJob = { record: string; expected: string } & ({ level: string } | { shell: string; chunks: string });

/// The `ReplaySummary` fields the server reads.
export interface ReplaySummary {
  setup_checked: boolean;
  retries: number;
  restarts: number;
  waves: { wave: number; won: boolean; end_civilians: number }[];
}

/// The replay's summary, or why the run was refused (the `VerifyError`
/// JSON, or `timeout` / `crashed` from here).
export type Verdict = { ok: true; summary: ReplaySummary } | { ok: false; error: { error: string; message: string } };

const WASM = new URL("../src/wasm/pkg/sim_wasm_bg.wasm", import.meta.url);

export class Verifier {
  private worker: Worker | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private waiting = 0;
  // Plain fields, not parameter properties: Node runs this file as the
  // worker under the unit tests, and only strips types.
  private readonly timeoutMs: number;
  private readonly maxQueue: number;

  constructor(timeoutMs = VERIFY_TIMEOUT_MS, maxQueue = VERIFY_QUEUE) {
    this.timeoutMs = timeoutMs;
    this.maxQueue = maxQueue;
  }

  /// The verdict on `job`, once the replays queued before it are done;
  /// null at once when the queue is full.
  verify(job: VerifyJob): Promise<Verdict> | null {
    if (this.waiting >= this.maxQueue) return null;
    this.waiting++;
    const out = this.queue.then(() => this.run(job)).finally(() => this.waiting--);
    this.queue = out.catch(() => {});
    return out;
  }

  private run(job: VerifyJob): Promise<Verdict> {
    const w = (this.worker ??= new Worker(new URL(import.meta.url), { workerData: { verifier: WASM.href } }));
    w.unref(); // an idle verifier never keeps the process alive
    return new Promise((resolve) => {
      const done = (v: Verdict) => {
        clearTimeout(timer);
        w.off("message", done).off("error", crashed);
        resolve(v);
      };
      const stop = (error: string, message: string) => {
        this.worker = null;
        void w.terminate();
        done({ ok: false, error: { error, message } });
      };
      const crashed = (e: Error) => stop("crashed", `the verifier failed: ${e.message}`);
      const timer = setTimeout(() => stop("timeout", `the replay took more than ${this.timeoutMs / 1000} s`), this.timeoutMs);
      w.on("message", done).on("error", crashed);
      w.postMessage(job);
    });
  }

  close() {
    void this.worker?.terminate();
    this.worker = null;
  }
}

// The worker: one job at a time, answered with its verdict.
if (!isMainThread && (workerData as { verifier?: string } | null)?.verifier) {
  initSync({ module: readFileSync(new URL((workerData as { verifier: string }).verifier)) });
  parentPort!.on("message", (job: VerifyJob) => {
    let v: Verdict;
    try {
      const out = "level" in job ? verify_level(job.record, job.level, job.expected) : verify_chunks(job.record, job.shell, job.chunks, job.expected);
      v = { ok: true, summary: JSON.parse(out) };
    } catch (e) {
      let error = { error: "crashed", message: String(e) };
      try {
        error = JSON.parse(String(e));
      } catch {}
      v = { ok: false, error };
    }
    parentPort!.postMessage(v);
  });
}
