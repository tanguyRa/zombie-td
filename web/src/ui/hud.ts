// The match overlay's corner panels (wave, phase and time, the saved ring
// gauge, stamina, counts, supply, deck and discard, the debug readouts) and
// the match controls (Start wave, Pause, speed, Mulligan, and Retry wave and
// Restart match in the menu), with their tooltips (`data-tip`, tooltip.ts).
// It only draws the match status it is given and
// reports the player's clicks through callbacks: main.ts sends the actions.

import type { MatchPhase, MatchStatus, Perf } from "../protocol";
import { setText } from "./dom";
import { supplyRule, type GameNumbers } from "./cardface";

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
  constructor(
    cb: ControlsCallbacks,
    /** The game numbers the supply tooltip explains. */
    private readonly numbers: GameNumbers,
  ) {
    $("start").addEventListener("click", cb.start);
    $("pause").addEventListener("click", cb.pause);
    for (const s of [1, 2, 4]) $(`speed-${s}`).addEventListener("click", () => cb.speed(s));
    $("retry").addEventListener("click", cb.retry);
    $("restart").addEventListener("click", cb.restart);
    $("mulligan").addEventListener("click", cb.mulligan);
    $("menu").addEventListener("click", () => this.showMenu($("menu-panel").hidden));
  }

  /** Opens or closes the menu (seed, Retry wave, Restart match, Back to the map). */
  showMenu(open: boolean) {
    $("menu-panel").hidden = !open;
    $("menu").setAttribute("aria-expanded", String(open));
  }

  renderControls(s: ControlsState) {
    const p = s.phase;
    const startBtn = $<HTMLButtonElement>("start");
    startBtn.disabled = s.busy || s.districtWaiting || (p !== "prep" && p !== "wave_won");
    setText(startBtn, p === "wave_won" ? "Next wave" : p === "running" ? "Wave running" : "Start wave");
    startBtn.classList.toggle("running", p === "running");
    $<HTMLButtonElement>("pause").disabled = p !== "running";
    setText($("pause"), s.perf?.paused ? "Resume" : "Pause");
    for (const sp of [1, 2, 4]) $(`speed-${sp}`).classList.toggle("on", s.perf?.speed === sp);
    // Retry in prep would only count a retry: the prep is already the start.
    $<HTMLButtonElement>("retry").disabled = s.busy || !p || p === "prep" || p === "match_won";
    $<HTMLButtonElement>("restart").disabled = s.busy || !p;
    setText($("mulligan-label"), `Mulligan (${s.mulliganCost ?? 1} supply)`);
    $<HTMLButtonElement>("mulligan").disabled = s.busy || !s.mulliganAvailable;
    $("mulligan").dataset.tip =
      `Mulligan: shuffle your hand back into the deck and draw a new one. Once per wave, before you play a card; costs ${s.mulliganCost ?? 1} supply.` +
      (s.mulliganAvailable ? "" : " Not available now.");
    setText($("phase"), !p ? "Loading" : s.perf?.paused && p === "running" ? "Paused" : PHASE_LABEL[p]);
    $("phase").dataset.phase = p ?? "";
    // The wave's clock: not in prep (the wave has not started).
    $("h-time").hidden = !p || p === "prep";
  }

  renderHud({ status: s, perf, held }: HudState) {
    const set = (id: string, v: string) => setText($(id), v);
    set("h-wave", `${s.wave}/${s.waves}`);
    $("h-wave-row").dataset.tip = `Wave ${s.wave} of ${s.waves}. Each wave the play area grows and the outbreak is bigger.`;
    set("h-time", fmtTime(s.phase === "prep" ? 0 : s.wave_tick));
    set("h-civ", s.stats.civilians.toLocaleString());
    set("h-inf", s.stats.infected.toLocaleString());
    set("h-zom", s.stats.zombies.toLocaleString());
    set("h-dead", s.stats.zombies_killed.toLocaleString());
    set("h-supply", held !== null ? `${Math.max(0, s.supply - held)} (${held} held)` : String(s.supply));
    set("h-deck", String(s.deck_count));
    set("h-discard", String(s.discard_count));
    set("h-exile", String(s.exile_count));
    $("h-supply-row").dataset.tip = `Supply: ${s.supply}, what cards cost to play. ${supplyRule(this.numbers)}`;
    $("h-deck-row").dataset.tip = `Deck: ${s.deck_count} cards left to draw.`;
    $("h-discard-row").dataset.tip = `Discard: ${s.discard_count} cards. Shuffled back into the deck when it runs out.`;
    $("h-exile-row").dataset.tip = `Exiled: ${s.exile_count} cards. Consumable cards played this match, gone from the deck.`;
    set("h-retries", String(s.retries));
    // Saved: civilians now over the wave's starting civilians (in prep: who
    // will start it), against the defeat line.
    const start = s.phase === "prep" ? s.stats.civilians : s.wave_start_civilians;
    const share = start > 0 ? s.stats.civilians / start : 0;
    // In prep the core's threshold is not set yet: the line sits at 15%.
    const line = s.phase !== "prep" && start > 0 ? s.defeat_threshold / start : 0.15;
    // The ring: the saved share as an arc (pathLength 100), under a red tick
    // at the defeat line.
    set("h-saved", start > 0 ? `${Math.floor(100 * share)}%` : "–");
    const arc = $("h-saved-arc");
    arc.setAttribute("stroke-dasharray", `${Math.min(100, 100 * share)} 100`);
    arc.classList.toggle("low", share < line * 1.5);
    $("h-line").setAttribute("stroke-dashoffset", String(0.5 - 100 * line));
    const gauge = $("h-gauge");
    const gaugeTip =
      start > 0
        ? `Civilians alive: ${(100 * share).toFixed(1)}% · ${s.stats.civilians.toLocaleString()}/${start.toLocaleString()}. ` +
          (s.phase === "prep" ? "The wave is lost below 15% of them (the red mark)." : `The wave is lost below ${s.defeat_threshold.toLocaleString()} civilians (15%, the red mark).`)
        : "";
    gauge.dataset.tip = gaugeTip;
    gauge.setAttribute("aria-label", gaugeTip);
    set("h-fatigue", `${Math.round(100 * s.fatigue)}% speed`);
    if (perf) set("h-sim", `${perf.simMsLast.toFixed(1)} / ${perf.simMsP95.toFixed(1)} ms`);
  }

  /** The render fps readout (once a second). */
  renderFps(fps: number) {
    $("h-fps").textContent = fps.toFixed(0);
  }
}
