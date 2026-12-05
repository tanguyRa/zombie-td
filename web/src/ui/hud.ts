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
export const SPEEDS = [1, 2, 4] as const;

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

export interface ControlsView {
  start: { label: string; disabled: boolean };
  pause: { label: string; disabled: boolean };
  speed: number | null;
  retryDisabled: boolean;
  restartDisabled: boolean;
  mulligan: { label: string; disabled: boolean };
  phaseLabel: string;
  phase: string;
  toolsTitle: string;
  toolsHelp: string;
}

/** The match controls as drawn (pure). */
export function controlsView(s: ControlsState): ControlsView {
  const p = s.phase;
  return {
    start: { label: p === "wave_won" ? "Next wave" : "Start wave", disabled: s.busy || s.districtWaiting || (p !== "prep" && p !== "wave_won") },
    pause: { label: s.perf?.paused ? "Resume" : "Pause", disabled: p !== "running" },
    speed: s.perf?.speed ?? null,
    // Retry in prep would only count a retry: the prep is already the start.
    retryDisabled: s.busy || !p || p === "prep" || p === "match_won",
    restartDisabled: s.busy || !p,
    mulligan: { label: `Mulligan (${s.mulliganCost ?? 1} supply)`, disabled: s.busy || !s.mulliganAvailable },
    phaseLabel: !p ? "Loading" : s.perf?.paused && p === "running" ? "Paused" : PHASE_LABEL[p],
    phase: p ?? "",
    toolsTitle: p === "running" ? "Wave" : p === "prep" ? "Prep" : "Between waves",
    toolsHelp:
      p === "prep"
        ? "Play fortifications and armaments from your hand, click a structure to repair or pull it down, then Start wave."
        : p === "running"
          ? "Only tactical cards can be played now."
          : "",
  };
}

/** What the HUD shows. */
export interface HudState {
  status: MatchStatus;
  perf: Perf | null;
  /** Supply held back by a fence being placed (given back on Cancel), or null. */
  held: number | null;
}

export interface HudView {
  wave: string;
  time: string;
  civilians: string;
  infected: string;
  zombies: string;
  killed: string;
  supply: string;
  deck: string;
  retries: string;
  saved: string;
  /** Saved bar width, percent. */
  savedPct: number;
  savedLow: boolean;
  /** Defeat line position, percent. */
  linePct: number;
  lineLabel: string;
  fatigue: string;
  fatiguePct: number;
  sim: string | null;
}

/** The HUD as drawn (pure). */
export function hudView({ status: s, perf, held }: HudState): HudView {
  // Saved: civilians now over the wave's starting civilians (in prep: who
  // will start it), against the defeat line.
  const start = s.phase === "prep" ? s.stats.civilians : s.wave_start_civilians;
  const share = start > 0 ? s.stats.civilians / start : 0;
  const line = start > 0 ? s.defeat_threshold / start : 0.15;
  return {
    wave: `${s.wave}/${s.waves}`,
    time: fmtTime(s.phase === "prep" ? 0 : s.wave_tick),
    civilians: s.stats.civilians.toLocaleString(),
    infected: s.stats.infected.toLocaleString(),
    zombies: s.stats.zombies.toLocaleString(),
    killed: s.stats.zombies_killed.toLocaleString(),
    supply: held !== null ? `${Math.max(0, s.supply - held)} (${held} held)` : String(s.supply),
    deck: `${s.deck_count} / ${s.discard_count}`,
    retries: String(s.retries),
    saved: start > 0 ? `${(100 * share).toFixed(1)}% · ${s.stats.civilians.toLocaleString()}/${start.toLocaleString()}` : "–",
    savedPct: Math.min(100, 100 * share),
    savedLow: share < line * 1.5,
    linePct: 100 * line,
    lineLabel: s.phase === "prep" ? "lost below 15%" : `lost below ${s.defeat_threshold.toLocaleString()} civilians (15%)`,
    fatigue: `${Math.round(100 * s.fatigue)}% speed`,
    fatiguePct: Math.round(100 * s.fatigue),
    sim: perf ? `${perf.simMsLast.toFixed(1)} / ${perf.simMsP95.toFixed(1)} ms` : null,
  };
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
    for (const s of SPEEDS) $(`speed-${s}`).addEventListener("click", () => cb.speed(s));
    $("retry").addEventListener("click", cb.retry);
    $("restart").addEventListener("click", cb.restart);
    $("mulligan").addEventListener("click", cb.mulligan);
  }

  renderControls(state: ControlsState) {
    const v = controlsView(state);
    const start = $<HTMLButtonElement>("start");
    start.disabled = v.start.disabled;
    setText(start, v.start.label);
    $<HTMLButtonElement>("pause").disabled = v.pause.disabled;
    setText($("pause"), v.pause.label);
    for (const s of SPEEDS) $(`speed-${s}`).classList.toggle("on", v.speed === s);
    $<HTMLButtonElement>("retry").disabled = v.retryDisabled;
    $<HTMLButtonElement>("restart").disabled = v.restartDisabled;
    const mull = $<HTMLButtonElement>("mulligan");
    setText(mull, v.mulligan.label);
    mull.disabled = v.mulligan.disabled;
    setText($("phase"), v.phaseLabel);
    $("phase").dataset.phase = v.phase;
    setText($("t-title"), v.toolsTitle);
    setText($("t-help"), v.toolsHelp);
  }

  renderHud(state: HudState) {
    const v = hudView(state);
    const set = (id: string, t: string) => setText($(id), t);
    set("h-wave", v.wave);
    set("h-time", v.time);
    set("h-civ", v.civilians);
    set("h-inf", v.infected);
    set("h-zom", v.zombies);
    set("h-dead", v.killed);
    set("h-supply", v.supply);
    set("h-deck", v.deck);
    set("h-retries", v.retries);
    set("h-saved", v.saved);
    const bar = $("h-saved-bar");
    bar.style.width = `${v.savedPct}%`;
    bar.classList.toggle("low", v.savedLow);
    $("h-line").style.left = `${v.linePct}%`;
    set("h-line-label", v.lineLabel);
    set("h-fatigue", v.fatigue);
    $("h-fatigue-bar").style.width = `${v.fatiguePct}%`;
    if (v.sim !== null) set("h-sim", v.sim);
  }

  /** The render fps readout (once a second). */
  renderFps(fps: number) {
    $("h-fps").textContent = fps.toFixed(0);
  }
}
