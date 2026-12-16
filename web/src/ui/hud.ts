// The match overlay's corner panels (wave, phase and time, the saved ring
// gauge, stamina, counts, supply, deck and discard, the debug readouts) and
// the match controls (Start wave, Pause, speed, Mulligan, and Retry wave and
// Restart match in the menu), with their tooltips (`data-tip`, tooltip.ts).
// It only draws the match status it is given and
// reports the player's clicks through callbacks: main.ts sends the actions.

import type { MatchPhase, MatchStatus, Perf } from "../protocol";
import { setText } from "./dom";
import { supplyRule, type GameNumbers } from "./cardface";
import { formatNumber, formatPercent, translate, type Key } from "../i18n";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

/** Game time from ticks (20 a second), as m:ss. */
export function fmtTime(ticks: number) {
  const s = Math.floor(ticks / 20);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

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
    setText(startBtn, translate(p === "wave_won" ? "match.nextWave" : p === "running" ? "match.running" : "match.start"));
    startBtn.classList.toggle("running", p === "running");
    $<HTMLButtonElement>("pause").disabled = p !== "running";
    setText($("pause"), translate(s.perf?.paused ? "match.resume" : "match.pause"));
    for (const sp of [1, 2, 4]) $(`speed-${sp}`).classList.toggle("on", s.perf?.speed === sp);
    // Retry in prep would only count a retry: the prep is already the start.
    $<HTMLButtonElement>("retry").disabled = s.busy || !p || p === "prep" || p === "match_won";
    $<HTMLButtonElement>("restart").disabled = s.busy || !p;
    const cost = s.mulliganCost ?? 1;
    setText($("mulligan-label"), translate("match.mulligan", { n: cost }));
    $<HTMLButtonElement>("mulligan").disabled = s.busy || !s.mulliganAvailable;
    $("mulligan").dataset.tip = translate(s.mulliganAvailable ? "match.mulliganTip" : "match.mulliganTipOff", { n: cost });
    setText($("phase"), translate(!p ? "match.phase.loading" : s.perf?.paused && p === "running" ? "match.phase.paused" : (`match.phase.${p}` as Key)));
    $("phase").dataset.phase = p ?? "";
    // The wave's clock: not in prep (the wave has not started).
    $("h-time").hidden = !p || p === "prep";
  }

  renderHud({ status: s, perf, held }: HudState) {
    const set = (id: string, v: string) => setText($(id), v);
    set("h-wave", `${s.wave}/${s.waves}`);
    $("h-wave-row").dataset.tip = translate("match.waveTip", { wave: s.wave, waves: s.waves });
    set("h-time", fmtTime(s.phase === "prep" ? 0 : s.wave_tick));
    set("h-civ", formatNumber(s.stats.civilians));
    set("h-inf", formatNumber(s.stats.infected));
    set("h-zom", formatNumber(s.stats.zombies));
    set("h-dead", formatNumber(s.stats.zombies_killed));
    set("h-supply", held !== null ? translate("match.held", { left: Math.max(0, s.supply - held), held }) : formatNumber(s.supply));
    set("h-deck", String(s.deck_count));
    set("h-discard", String(s.discard_count));
    set("h-exile", String(s.exile_count));
    $("h-supply-row").dataset.tip = translate("match.supplyTip", { n: s.supply, rule: supplyRule(this.numbers) });
    $("h-deck-row").dataset.tip = translate("match.deckTip", { n: s.deck_count });
    $("h-discard-row").dataset.tip = translate("match.discardTip", { n: s.discard_count });
    $("h-exile-row").dataset.tip = translate("match.exileTip", { n: s.exile_count });
    set("h-retries", String(s.retries));
    // Saved: civilians now over the wave's starting civilians (in prep: who
    // will start it), against the defeat line.
    const start = s.phase === "prep" ? s.stats.civilians : s.wave_start_civilians;
    const share = start > 0 ? s.stats.civilians / start : 0;
    // In prep the core's threshold is not set yet: the line sits at 15%.
    const line = s.phase !== "prep" && start > 0 ? s.defeat_threshold / start : 0.15;
    // The ring: the saved share as an arc (pathLength 100), under a red tick
    // at the defeat line.
    set("h-saved", start > 0 ? formatPercent(Math.floor(100 * share)) : "–");
    const arc = $("h-saved-arc");
    arc.setAttribute("stroke-dasharray", `${Math.min(100, 100 * share)} 100`);
    arc.classList.toggle("low", share < line * 1.5);
    $("h-line").setAttribute("stroke-dashoffset", String(0.5 - 100 * line));
    const gauge = $("h-gauge");
    const gaugeTip =
      start > 0
        ? translate(s.phase === "prep" ? "match.gaugePrep" : "match.gauge", { pct: formatPercent(100 * share, 1), alive: s.stats.civilians, start, line: s.defeat_threshold })
        : "";
    gauge.dataset.tip = gaugeTip;
    gauge.setAttribute("aria-label", gaugeTip);
    set("h-fatigue", translate("match.speedShare", { pct: formatPercent(Math.round(100 * s.fatigue)) }));
    if (perf) set("h-sim", `${perf.simMsLast.toFixed(1)} / ${perf.simMsP95.toFixed(1)} ms`);
  }

  /** The render fps readout (once a second). */
  renderFps(fps: number) {
    $("h-fps").textContent = fps.toFixed(0);
  }
}
