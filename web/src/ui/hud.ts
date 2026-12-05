// The match HUD (wave, time, saved and stamina gauges, counts, supply, deck,
// debug readouts) and the match controls (Start / Next wave, Pause, speed,
// Retry wave, Restart match, Mulligan, the phase badge and the tools panel's
// phase help). It only draws the match status it is given and reports the
// player's clicks through callbacks: main.ts sends the actions.

import type { MatchPhase, MatchStatus, Perf } from "../protocol";
import { setText } from "./dom";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

/** Game time from ticks (20 a second), as m:ss. */
export function fmtTime(ticks: number) {
  const s = Math.floor(ticks / 20);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

const PHASE_LABEL: Record<string, string> = { prep: "Prep", running: "Outbreak", wave_won: "Wave won", wave_lost: "Wave lost", match_won: "Match won" };

/** What the match controls show. */
export interface ControlsState {
  phase: MatchPhase | null;
  perf: Perf | null;
  /** A phase-changing action is waiting for its answer. */
  busy: boolean;
  /** Start / Next wave waits for the next district of a streamed map. */
  districtWaiting: boolean;
  mulliganCost: number | null;
  mulliganAvailable: boolean;
}

/** What the HUD shows. */
export interface HudState {
  status: MatchStatus;
  perf: Perf | null;
  /** Supply held back by a fence being placed (given back on Cancel), or null. */
  held: number | null;
}

/** The player's clicks on the match controls. */
export interface ControlsCallbacks {
  start: () => void;
  pause: () => void;
  speed: (speed: number) => void;
  retry: () => void;
  restart: () => void;
  mulligan: () => void;
}

export class MatchHud {
  constructor(cb: ControlsCallbacks) {
    $("start").addEventListener("click", cb.start);
    $("pause").addEventListener("click", cb.pause);
    for (const s of [1, 2, 4]) $(`speed-${s}`).addEventListener("click", () => cb.speed(s));
    $("retry").addEventListener("click", cb.retry);
    $("restart").addEventListener("click", cb.restart);
    $("mulligan").addEventListener("click", cb.mulligan);
  }

  renderControls(s: ControlsState) {
    const p = s.phase;
    const startBtn = $<HTMLButtonElement>("start");
    startBtn.disabled = s.busy || s.districtWaiting || (p !== "prep" && p !== "wave_won");
    setText(startBtn, p === "wave_won" ? "Next wave" : "Start wave");
    $<HTMLButtonElement>("pause").disabled = p !== "running";
    setText($("pause"), s.perf?.paused ? "Resume" : "Pause");
    for (const sp of [1, 2, 4]) $(`speed-${sp}`).classList.toggle("on", s.perf?.speed === sp);
    // Retry in prep would only count a retry: the prep is already the start.
    $<HTMLButtonElement>("retry").disabled = s.busy || !p || p === "prep" || p === "match_won";
    $<HTMLButtonElement>("restart").disabled = s.busy || !p;
    const mull = $<HTMLButtonElement>("mulligan");
    setText(mull, `Mulligan (${s.mulliganCost ?? 1} supply)`);
    mull.disabled = s.busy || !s.mulliganAvailable;
    setText($("phase"), !p ? "Loading" : s.perf?.paused && p === "running" ? "Paused" : PHASE_LABEL[p]);
    $("phase").dataset.phase = p ?? "";
    setText($("t-title"), p === "running" ? "Wave" : p === "prep" ? "Prep" : "Between waves");
    setText(
      $("t-help"),
      p === "prep"
        ? "Play fortifications and armaments from your hand, click a structure to repair or pull it down, then Start wave."
        : p === "running"
          ? "Only tactical cards can be played now."
          : "",
    );
  }

  renderHud({ status: s, perf, held }: HudState) {
    const set = (id: string, v: string) => setText($(id), v);
    set("h-wave", `${s.wave}/${s.waves}`);
    set("h-time", fmtTime(s.phase === "prep" ? 0 : s.wave_tick));
    set("h-civ", s.stats.civilians.toLocaleString());
    set("h-inf", s.stats.infected.toLocaleString());
    set("h-zom", s.stats.zombies.toLocaleString());
    set("h-dead", s.stats.zombies_killed.toLocaleString());
    set("h-supply", held !== null ? `${Math.max(0, s.supply - held)} (${held} held)` : String(s.supply));
    set("h-deck", `${s.deck_count} / ${s.discard_count}`);
    set("h-retries", String(s.retries));
    // Saved: civilians now over the wave's starting civilians (in prep: who
    // will start it), against the defeat line.
    const start = s.phase === "prep" ? s.stats.civilians : s.wave_start_civilians;
    const share = start > 0 ? s.stats.civilians / start : 0;
    const line = start > 0 ? s.defeat_threshold / start : 0.15;
    set("h-saved", start > 0 ? `${(100 * share).toFixed(1)}% · ${s.stats.civilians.toLocaleString()}/${start.toLocaleString()}` : "–");
    const bar = $("h-saved-bar");
    bar.style.width = `${Math.min(100, 100 * share)}%`;
    bar.classList.toggle("low", share < line * 1.5);
    $("h-line").style.left = `${100 * line}%`;
    set("h-line-label", s.phase === "prep" ? "lost below 15%" : `lost below ${s.defeat_threshold.toLocaleString()} civilians (15%)`);
    set("h-fatigue", `${Math.round(100 * s.fatigue)}% speed`);
    $("h-fatigue-bar").style.width = `${Math.round(100 * s.fatigue)}%`;
    if (perf) set("h-sim", `${perf.simMsLast.toFixed(1)} / ${perf.simMsP95.toFixed(1)} ms`);
  }

  /** The render fps readout (once a second). */
  renderFps(fps: number) {
    $("h-fps").textContent = fps.toFixed(0);
  }
}
