// The match overlay's pure views: the hand cards (src/ui/hand.ts
// `handCardViews`) and the HUD and match controls (src/ui/hud.ts
// `hudView`, `controlsView`), from the state main.ts feeds them.
import { describe, expect, it } from "vitest";
import type { HandCard, MatchStatus, Perf } from "../../src/protocol";
import { handCardViews, type HandState } from "../../src/ui/hand";
import { controlsView, fmtTime, hudView, type ControlsState } from "../../src/ui/hud";

const card = (i: number, over: Partial<HandCard> = {}): HandCard => ({
  hand_index: i,
  card: `c${i}`,
  name: `Card ${i}`,
  kind: "fortification",
  rarity: "common",
  cost: i + 1,
  target: "polyline",
  keep: false,
  playable: true,
  ...over,
});
const handState = (over: Partial<HandState> = {}): HandState => ({
  cards: [card(0), card(1, { kind: "tactical", rarity: "rare", playable: false }), card(2, { kind: "armament" })],
  text: (id) => `text of ${id}`,
  selected: null,
  hidden: null,
  kept: [],
  readonly: false,
  ...over,
});

describe("hand cards", () => {
  it("one card per hand card, in order, with cost, name, kind, rarity, text and accessible name", () => {
    const v = handCardViews(handState());
    expect(v.map((c) => c.handIndex)).toEqual([0, 1, 2]);
    expect(v[1]).toMatchObject({
      card: "c1",
      cost: "2",
      name: "Card 1",
      kind: "tactical · wave",
      rarity: "rare",
      text: "text of c1",
      ariaLabel: "Card 1, tactical, cost 2",
      className: "hcard rarity-rare unplayable",
    });
    expect(v[0].kind).toBe("fortification · prep");
    expect(v[2].kind).toBe("armament · prep");
  });

  it("marks the selected card and leaves out the hidden one (a fence being placed)", () => {
    const v = handCardViews(handState({ selected: 2, hidden: 0 }));
    expect(v.map((c) => c.handIndex)).toEqual([1, 2]);
    expect(v[1].className).toBe("hcard rarity-common selected");
  });

  it("keep controls: a button per card, labelled by its mark", () => {
    const v = handCardViews(handState({ kept: [1] }));
    expect(v.map((c) => c.keep)).toEqual([
      { on: false, label: "Keep", button: true },
      { on: true, label: "Kept for next wave", button: true },
      { on: false, label: "Keep", button: true },
    ]);
  });

  it("read-only replay: no keep buttons, only the Kept marks", () => {
    const v = handCardViews(handState({ kept: [2], readonly: true }));
    expect(v.map((c) => c.keep)).toEqual([null, null, { on: true, label: "Kept", button: false }]);
    expect(v.every((c) => c.className.endsWith(" readonly"))).toBe(true);
  });
});

const perf = (over: Partial<Perf> = {}): Perf => ({ simMsLast: 1.234, simMsP95: 2.5, paused: false, speed: 1, pauseAt: null, ...over });
const controls = (over: Partial<ControlsState> = {}): ControlsState => ({
  phase: "prep",
  perf: perf(),
  busy: false,
  districtWaiting: false,
  mulliganCost: 1,
  mulliganAvailable: true,
  ...over,
});

describe("match controls", () => {
  it("prep: Start wave on, Pause and Retry off, mulligan with its cost", () => {
    const v = controlsView(controls({ mulliganCost: 2 }));
    expect(v.start).toEqual({ label: "Start wave", disabled: false });
    expect(v.pause).toEqual({ label: "Pause", disabled: true });
    expect(v.retryDisabled).toBe(true);
    expect(v.restartDisabled).toBe(false);
    expect(v.mulligan).toEqual({ label: "Mulligan (2 supply)", disabled: false });
    expect(v.phaseLabel).toBe("Prep");
    expect(v.toolsTitle).toBe("Prep");
    expect(v.toolsHelp).toMatch(/then Start wave\.$/);
  });

  it("running and paused: Resume, Paused badge, Start off, Retry on", () => {
    const v = controlsView(controls({ phase: "running", perf: perf({ paused: true, speed: 4 }), mulliganAvailable: false }));
    expect(v.start.disabled).toBe(true);
    expect(v.pause).toEqual({ label: "Resume", disabled: false });
    expect(v.speed).toBe(4);
    expect(v.retryDisabled).toBe(false);
    expect(v.mulligan.disabled).toBe(true);
    expect(v.phaseLabel).toBe("Paused");
    expect(v.toolsTitle).toBe("Wave");
    expect(v.toolsHelp).toBe("Only tactical cards can be played now.");
  });

  it("wave won: Next wave, off while busy or waiting for the district", () => {
    expect(controlsView(controls({ phase: "wave_won" })).start).toEqual({ label: "Next wave", disabled: false });
    expect(controlsView(controls({ phase: "wave_won", busy: true })).start.disabled).toBe(true);
    expect(controlsView(controls({ phase: "wave_won", districtWaiting: true })).start.disabled).toBe(true);
    expect(controlsView(controls({ phase: "wave_won" })).toolsTitle).toBe("Between waves");
  });

  it("no match: Loading, everything off", () => {
    const v = controlsView(controls({ phase: null, perf: null, mulliganCost: null, mulliganAvailable: false }));
    expect(v.phaseLabel).toBe("Loading");
    expect(v.phase).toBe("");
    expect(v.restartDisabled).toBe(true);
    expect(v.retryDisabled).toBe(true);
    expect(v.mulligan.label).toBe("Mulligan (1 supply)");
    expect(v.speed).toBeNull();
  });
});

const status = (over: Partial<MatchStatus> = {}): MatchStatus => ({
  tick: 0,
  wave: 3,
  waves: 8,
  phase: "running",
  wave_tick: 1250,
  radius_m: 300,
  next_radius_m: 400,
  next_ring_ready: true,
  supply: 7,
  income: { base: 5, civilians: 2 },
  deck_count: 12,
  discard_count: 4,
  reshuffles: 0,
  retries: 1,
  restarts: 0,
  fatigue: 0.876,
  defeat_threshold: 150,
  wave_start_civilians: 1000,
  newcomers: 0,
  mulligan_available: true,
  mulligan_cost: 1,
  stats: { civilians: 600, infected: 20, zombies: 30, dead: 0, zombies_killed: 1234, bites: 0, fence_cells_broken: 0 },
  ...over,
});

describe("HUD", () => {
  it("shows the match status during a wave", () => {
    const v = hudView({ status: status(), perf: perf(), held: null });
    expect(v).toMatchObject({
      wave: "3/8",
      time: "1:02",
      civilians: "600",
      infected: "20",
      zombies: "30",
      killed: (1234).toLocaleString(),
      supply: "7",
      deck: "12 / 4",
      retries: "1",
      saved: `60.0% · 600/${(1000).toLocaleString()}`,
      savedPct: 60,
      savedLow: false,
      linePct: 15,
      lineLabel: "lost below 150 civilians (15%)",
      fatigue: "88% speed",
      fatiguePct: 88,
      sim: "1.2 / 2.5 ms",
    });
  });

  it("prep: time 0:00, saved against the civilians now, the 15% line", () => {
    const v = hudView({ status: status({ phase: "prep" }), perf: null, held: null });
    expect(v.time).toBe("0:00");
    expect(v.savedPct).toBe(100);
    expect(v.lineLabel).toBe("lost below 15%");
    expect(v.sim).toBeNull();
  });

  it("a fence being placed holds its cost back from the supply", () => {
    expect(hudView({ status: status(), perf: null, held: 3 }).supply).toBe("4 (3 held)");
    expect(hudView({ status: status(), perf: null, held: 9 }).supply).toBe("0 (9 held)");
  });

  it("low saved share near the defeat line; no civilians shows a dash", () => {
    expect(hudView({ status: status({ stats: { ...status().stats, civilians: 200 } }), perf: null, held: null }).savedLow).toBe(true);
    const none = hudView({ status: status({ phase: "prep", stats: { ...status().stats, civilians: 0 } }), perf: null, held: null });
    expect(none.saved).toBe("–");
    expect(none.linePct).toBe(15);
  });

  it("game time as m:ss at 20 ticks a second", () => {
    expect(fmtTime(0)).toBe("0:00");
    expect(fmtTime(20 * 61)).toBe("1:01");
  });
});
