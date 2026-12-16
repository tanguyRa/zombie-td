// Main thread: renders the match with deck.gl on top of the street map,
// handles input and UI. All game logic runs in the worker (WASM sim-core
// `Match`); the page only sends `Action`s and draws what comes back.
import { COORDINATE_SYSTEM } from "@deck.gl/core";
import { MapboxOverlay } from "@deck.gl/mapbox";
import { BitmapLayer, LineLayer, PathLayer, PolygonLayer, ScatterplotLayer, SolidPolygonLayer, TextLayer } from "@deck.gl/layers";
import parisUrl from "../../levels/paris-marais.json?url";
import suburbUrl from "../../levels/suburb.json?url";
import cardsJson from "../../cards.json?raw";
import config from "../../config.default.json";
import { Place, createExplore } from "./explore";
import { MapSession, blockCache } from "./mapsession";
import type { ReplaySource } from "./replay";
import { ReplayUi } from "./ui/replayui";
import { setText } from "./ui/dom";
import { HandUi } from "./ui/hand";
import { cardFace, cardText, gameNumbers, type CardDef } from "./ui/cardface";
import { SPRITE } from "./ui/icons";
import { installTooltip } from "./ui/tooltip";
import { actionErrorText, placementText } from "./ui/errors";
import { offsetOutline } from "./ui/outline";
import { MatchHud, fmtTime } from "./ui/hud";
import { parseSeed } from "./seed";
import type { Drawn } from "./testhook";
import { placeLabel } from "./profile/sanitize";
import { ProfileUi } from "./ui/profileui";
import { LANGUAGES, formatNumber, formatPercent, language, translate, translatePage, type Key, type Language } from "./i18n";
import type { MatchPlace } from "./ui/profilematch";
import {
  Action,
  ActionError,
  AppliedBuff,
  CardKind,
  FromWorker,
  FromWorkerTagged,
  Geometry,
  H_COUNT,
  H_INTERVAL,
  H_LATEST,
  H_SEQ,
  H_TIME,
  HandCard,
  MatchMap,
  MatchStatus,
  Perf,
  Pick,
  Query,
  QueryResult,
  SLOTS,
  StaticLevel,
  Structure,
  TOWER_STRIDE,
  Target,
  ToWorker,
  WaveAttempt,
  WaveResult,
  headerViews,
  nowAbs,
  slotViews,
  structureBuildings,
} from "./protocol";
import "./style.css";

// The page's language (i18n/index.ts): <html lang>, and the switcher on the
// map screen, where no match runs (Back to the map ends it), so the reload
// that switching costs never loses a match.
document.documentElement.lang = language;
translatePage();
const langSel = document.getElementById("lang") as HTMLSelectElement;
langSel.setAttribute("aria-label", translate("language"));
for (const [id, l] of Object.entries(LANGUAGES)) langSel.add(new Option(l.name, id));
langSel.value = language;
// The choice goes to the profile first (ProfileUi.chooseLanguage).
langSel.addEventListener("change", () => void profileUi.chooseLanguage(langSel.value as Language).then((ok) => ok || (langSel.value = language)));

// Built-in levels (committed level packs, no download needed). `admin`: the
// fixed district and city the profile stores for them (no geocoder).
const PRESETS: Place[] = [
  { name: "Paris — Le Marais", lat: 48.858, lon: 2.358, presetUrl: parisUrl, admin: { district: "Le Marais", city: "Paris" } },
  { name: translate("map.suburb", { city: "Le Vésinet" }), lat: 48.8935, lon: 2.133, presetUrl: suburbUrl, admin: { district: "", city: "Le Vésinet" } },
];

// Card definitions for the hand's faces and the targeting hints (the rules
// themselves are checked by the core).
const CARDS_FILE = JSON.parse(cardsJson);
const CARDS = new Map<string, CardDef>((CARDS_FILE.cards as CardDef[]).map((c) => [c.id, c]));
/** A card's name in the page's language (the core sends the English one). */
const cardName = (id: string) => {
  const c = CARDS.get(id);
  return c ? cardText(c, "name")! : id;
};
/** The game numbers the tooltips work their texts out from. */
const NUMBERS = gameNumbers(config, CARDS_FILE.deck_rules);
/** A garrison card's building count (1 otherwise). */
function buildingsOf(card: string): number {
  const e = CARDS.get(card)?.effect;
  return e?.type === "garrison" ? e.buildings : 1;
}
/** A checkpoint card's gate count (1 otherwise). */
function gatesOf(card: string): number {
  const e = CARDS.get(card)?.effect;
  return e?.type === "gate" ? e.gates : 1;
}
/** Whether a gate of `card` at (x, y) would sit on a fence: a fence cell's
 *  centre within half the gate's width (the core's rule, checked again on play). */
function gateOnFence(card: string, x: number, y: number): boolean {
  const e = CARDS.get(card)?.effect;
  const r = e?.type === "gate" ? e.width_m / 2 : 0;
  return placementData().fenceData.some((f) => (f.x - x) ** 2 + (f.y - y) ** 2 <= r * r);
}
/** A fence, quarantine zone, spike strip, fuel ditch or corridor card's length
 *  limit in meters (undefined otherwise). */
function fenceLengthOf(card: string): number | undefined {
  const e = CARDS.get(card)?.effect;
  return e?.type === "fence" || e?.type === "quarantine" || e?.type === "spikes" || e?.type === "ditch" || e?.type === "corridor" ? e.length_m : undefined;
}

// Agent colours (RGBA) indexed by render state: civilian, infected, zombie
// (walker), corpse, hidden, fresh kill (flashes for kill_flash_seconds, then
// corpse), runner zombie, soldier (the units' green), heavy zombie, swimmer
// zombie (cyan, to stand out on the water's blue).
const COLORS: [number, number, number, number][] = [
  [0x4a, 0xa3, 0xff, 255],
  [0xff, 0xd2, 0x3f, 255],
  [0xff, 0x3b, 0x3b, 255],
  [0x9b, 0x6b, 0xe0, 255],
  [0, 0, 0, 0],
  [0xf3, 0xe8, 0xff, 255],
  [0xff, 0x4f, 0xc8, 255],
  [40, 200, 110, 255],
  [0xd2, 0x69, 0x1e, 255],
  [0x00, 0xe5, 0xe5, 255],
];

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

// ---------------------------------------------------------------- state
const worker = new Worker(new URL("./worker.ts", import.meta.url), { type: "module" });
const send = (m: ToWorker) => worker.postMessage(m);
// A crash in the worker stops the match: say so instead of freezing.
worker.addEventListener("error", (e) => {
  console.error("sim worker error:", e.message);
  prepError(translate("error.simStopped", { error: e.message }));
});

const TEST_MODE = new URLSearchParams(location.search).get("test") === "1";
/** Test mode retries a failed Overpass query after 50 ms instead of 1 s
 *  (doubling each time): a clock control, the blocks are the same. */
const TEST_BACKOFF_MS = 50;
/** Test mode gives an Overpass request and a batch an hour instead of 90 s
 *  and 150 s: the stream E2E holds a "slow" request through whole waves
 *  (minutes in Firefox). The limits themselves are unit-tested. */
const TEST_TIME_LIMIT_MS = 60 * 60_000;

let level: StaticLevel | null = null;
let currentPlace: Place | null = null;
// The map of the place on screen: a built-in level pack, or a picked
// place's streamed map (null until it is ready, and after "← Map").
let currentLevelJson = "";
/** The built-in level's name (the server issues its matches by it). */
let currentLevelName = "";
let session: MapSession | null = null;
const levelCache = new Map<string, string>();
let prepAbort: AbortController | null = null;
let shared: SharedArrayBuffer | null = null;
let status: MatchStatus | null = null;
let perf: Perf | null = null;
let hand: HandCard[] = [];
let structures: Structure[] = [];
let buffs: AppliedBuff[] = [];
let results: WaveResult[] = [];
let attempts: WaveAttempt[] = [];
type F32 = Float32Array<ArrayBufferLike>;
type U8 = Uint8Array<ArrayBufferLike>;
let towers: F32 = new Float32Array(0);
/** Active lures (bait, car alarms) as [x, y, radius] triples. */
let lures: F32 = new Float32Array(0);
let fences: F32 = new Float32Array(0);
// Traps on the map: spike strip cells, mines not burst yet, gas traps and
// fuel ditch cells.
let spikeData: Pt[] = [];
let mineData: Pt[] = [];
let gasData: (Pt & { r: number })[] = [];
let ditchData: (Pt & { lit: boolean })[] = [];
/** [x, y, x, y, …] as points. */
const points = (a: F32): Pt[] => Array.from({ length: a.length / 2 }, (_, i) => ({ x: a[2 * i], y: a[2 * i + 1] }));
interface Bld {
  polygon: number[][];
  index: number;
  x: number;
  y: number;
  area: number;
  floors: number;
  cells: number;
  wave: number;
  /** Size band (0 small to 3 landmark, bandName) and what a building card here scales by. */
  band: number;
  scale: number;
}
let buildings: Bld[] = [];
/** A drawn piece of an OSM fence, hedge or tree row (slow ground, from the
 *  applied chunks): `type` 1 fence, 2 hedge, 3 tree row (dashed). */
type SlowLine = { type: number; path: [number, number][] };
let slowLines: SlowLine[] = [];
/** Fences light taupe (the player's are near-black), hedges dark green, tree rows green. */
const SLOW_RGBA: Record<number, [number, number, number, number]> = { 1: [156, 146, 124, 230], 2: [34, 92, 44, 235], 3: [76, 150, 64, 220] };
/** A size band's name (index in the level's bands: small to landmark). */
const bandName = (band: number) => translate(`match.band.${band}` as Key);
/** A building's size band, and the range a garrison of `card` (or the
 *  radius a buff, broadcast station or engineers, the capacity a safe zone
 *  or training center, the supply a looting depot of `card`) would have
 *  there. */
function bandText(b: Bld, card?: string): string {
  const e = card ? CARDS.get(card)?.effect : undefined;
  const reach = e?.type === "garrison" ? translate("match.reach.range", { m: (e.weapon.range_m * b.scale).toFixed(0) })
    : e?.type === "broadcast" || e?.type === "garrison_buff" || e?.type === "repair" ? translate("match.reach.radius", { m: (e.radius_m * b.scale).toFixed(0) })
    : e?.type === "shelter" || e?.type === "training" ? translate("match.reach.shelter", { n: Math.round(e.capacity * b.scale) })
    : e?.type === "income" ? translate("match.reach.income", { n: Math.floor(e.supply * b.scale) })
    : translate("match.reach.scale", { scale: b.scale });
  return `${translate(`match.building.${b.band}` as Key)} · ${reach}`;
}
/** The buffs applying to building `b`, as "Observation post +15% range"
 *  (DECISIONS.md, "Buffs don't stack"), each after " · ". */
function buffsText(b: number): string {
  return buffs
    .filter((a) => a.building === b)
    .map((a) => {
      const card = cardName(structures.find((s) => s.id === a.structure)?.card ?? "");
      const text = a.type === "repair" ? translate("match.buff.repair", { card, hp: a.bonus })
        : translate(a.type === "range" ? "match.buff.range" : "match.buff.fireRate", { card, pct: formatPercent(a.bonus * 100) });
      return ` · ${text}`;
    })
    .join("");
}
/** A held building's HP as the map shows it. */
function hpText([hp, max]: [number, number]): string {
  return hp > 0 ? translate("match.hp", { hp: String(Math.ceil(hp)), max: String(max) }) : translate("match.overrun");
}
/** A safe zone's people inside over its capacity, as drawn on it ("12/40"). */
function occupancyText([crew, capacity]: [number, number]): string {
  return `${crew}/${capacity}`;
}
let fieldKind: "none" | "chase" | "flee" = "none";
let fieldImage: HTMLCanvasElement | null = null;
/** The revealed water cells, one pixel per cell (null: no water). */
let waterImage: HTMLCanvasElement | null = null;
/** The fenced safe zones' cells, one pixel per cell (null: none), and those cells. */
let safeAreaImage: HTMLCanvasElement | null = null;
let safeAreaCells: Uint32Array = new Uint32Array(0);
let showHash = false;
let fitted = false;
let lastToast = "";

// Targeting: the selected hand card and what has been picked for it so far.
interface Selection {
  handIndex: number;
  card: HandCard;
  picked: number[]; // buildings
  /** Checkpoint: the gate points clicked so far. */
  gates: number[][];
  /** Patrol route: the polyline being dragged. Fence: the corners clicked
   *  so far (the outline closes back to the first corner from 3 corners). */
  draft: number[][] | null;
  /** Placed length of what is drawn now (for a fence: the corners plus the
   *  mouse point), or why it can't be placed; null until measured. */
  draftInfo: { length: number | null; error: string | null } | null;
  /** The mouse point on the map: a fence's next corner if clicked, any
   *  other card's targeting ring centre. */
  hover: number[] | null;
  /** A building card: the building at `hover` (the core's `pick`, as a
   *  click would), or -1; its band scales the targeting ring. */
  hoverBuilding: number;
  /** An engineer corps over `hoverBuilding`: the cells of the fence
   *  segments it would repair (the core's `repair_cover`). */
  hoverCover: Pt[];
  /** Fence: placed length of the clicked corners alone (what Confirm plays). */
  placedInfo: { length: number | null; error: string | null } | null;
  /** Fence: corner clicks run one after another (each is checked first). */
  cornerQueue: Promise<void>;
  /** Fence: why the core refused the last Confirm (cleared when a corner
   *  changes): shown in red, Confirm stays off until then. */
  refusal: string | null;
  /** A play of this selection is waiting for the core's answer: clicks and
   *  drags are ignored meanwhile. */
  busy: boolean;
  /** Logistics officer: the top cards (indices into `card.choices`) in the
   *  order they go back, next card first. */
  order: number[];
  /** Scavenge: the discard index picked, or null. */
  pick: number | null;
}
let sel: Selection | null = null;
// A structure being inspected (repair / pull down) and its current costs
// (asked again after every state, placements and phase change).
let inspected: { id: number; repairCost: number; refund: number } | null = null;
// A phase-changing action (start, next, retry, restart, mulligan) is in
// flight: those buttons are disabled until it is answered.
let phaseBusy = false;
// Keep marks clicked but not answered yet (the whole list each click sends),
// so quick clicks build on each other instead of on the last state.
let keepPending: { list: number[]; inFlight: number } | null = null;
// The seed of the match on screen (a decimal string: u64, exact).
let matchSeed = "1";
// The replay on screen (the replay viewer), or null for a played match. A
// replay is read-only: no action is sent, nothing reaches the profile.
let replay: ReplaySource | null = null;

// Interpolation buffers (alternated so deck.gl sees a new array each frame).
let posBufs: F32[] = [new Float32Array(0), new Float32Array(0)];
let colBufs: U8[] = [new Uint8Array(0), new Uint8Array(0)];
let posFlip = 0;
let colFlip = 0;
let lastSeq = -1;
let n = 0;
// Fallback (no SharedArrayBuffer): the last two frames from the worker.
let fbPrev: { pos: F32; render: U8; time: number; count: number } | null = null;
let fbCur: { pos: F32; render: U8; time: number; count: number } | null = null;
let fbSeq = 0;

// ---------------------------------------------------------------- worker requests
let nextId = 1;
const pendingActions = new Map<number, (e: ActionError | null) => void>();
// Queries and records reject with ABORTED when the worker has no match to
// ask (stopped or re-initialised); actions resolve with an `aborted` error.
const ABORTED = "aborted";
const pendingQueries = new Map<number, { ok: (r: QueryResult) => void; fail: (e: Error) => void }>();
const pendingRecords = new Map<number, { ok: (json: string) => void; fail: (e: Error) => void }>();

/** Send an action; resolves with the core's refusal or null once applied.
 *  Every UI control and every test-hook helper goes through here. */
function act(action: Action): Promise<ActionError | null> {
  const id = nextId++;
  return new Promise((resolve) => {
    pendingActions.set(id, resolve);
    send({ type: "action", id, action });
  });
}

function query(q: Query): Promise<QueryResult> {
  const id = nextId++;
  return new Promise((ok, fail) => {
    pendingQueries.set(id, { ok, fail });
    send({ type: "query", id, query: q });
  });
}
/** What is at a map point (building, structure, costs): read-only. */
const pickAt = async (x: number, y: number) => ((await query({ q: "pick", x, y })) as Extract<QueryResult, { q: "pick" }>).pick;
/** Repair cost and refund of a structure now (-1: none). */
const costsOf = async (id: number) => (await query({ q: "costs", id })) as Extract<QueryResult, { q: "costs" }>;
/** Placed length of a polyline, or why it can't be placed. */
const fenceLength = async (pts: number[]) => {
  const r = (await query({ q: "fence_length", pts })) as Extract<QueryResult, { q: "fence_length" }>;
  return r.error === null ? r : { ...r, error: placementText(r.error) };
};

function fetchRecord(): Promise<string> {
  const id = nextId++;
  return new Promise((ok, fail) => {
    pendingRecords.set(id, { ok, fail });
    send({ type: "record", id });
  });
}

/** Play an action from the UI: a refusal is shown in the player's language. */
// The last action a UI control sent and how it ended (read by the test hook
// to wait for a click's outcome).
const uiActions = { count: 0, type: "", error: null as ActionError | null };
async function uiAct(action: Action): Promise<ActionError | null> {
  let e = await act(action);
  if (e) {
    e = { ...e, message: actionErrorText(e) };
    // A stopped match answers `aborted`: nothing to tell the player.
    if (e.error !== ABORTED) toast(e.message);
  }
  uiActions.count++;
  uiActions.type = action.type;
  uiActions.error = e;
  return e;
}

/** A phase-changing action from a button: one at a time (a double click
 *  sends one action, never a second retry or a refused second start). */
async function phaseAct(action: Action): Promise<void> {
  await phaseActResult(action);
}
async function phaseActResult(action: Action): Promise<ActionError | null> {
  if (phaseBusy) return null;
  phaseBusy = true;
  updateControls();
  try {
    return await uiAct(action);
  } finally {
    phaseBusy = false;
    updateControls();
  }
}

/** Start or Next wave from a button. On a streamed map the ring it opens
 *  must be loaded first: until then the banner says "Loading the next
 *  district…" (or shows the error and Retry loading), and the action is sent
 *  as soon as the ring is in. The worker adds every chunk it was sent before
 *  the action (they are posted first), so the core finds the ring ready. */
async function waveAct(action: Action): Promise<void> {
  if (phaseBusy || !status) return;
  const s = session;
  const wave = action.type === "next_wave" ? status.wave + 1 : status.wave;
  if (s && !s.loader.ringReady(wave)) {
    if (s.gate.waiting !== null) return; // already waiting for it
    const wait = s.gate.wait(wave);
    updateControls(); // Start / Next wave disabled while it waits
    const ok = await wait;
    updateControls();
    if (!ok || session !== s) return;
  }
  const e = await phaseActResult(action);
  if (e?.error === "ring_not_loaded") console.error("streamed map: the core says the ring is not loaded although the loader has it", e, s?.info());
}

// ---------------------------------------------------------------- map + deck overlay
// The street map from the map screen stays on screen; deck.gl draws the game
// on top of it. The sim works in local meters (grid origin at a corner), the
// level pack in meters around (lat0, lon0) with an equirectangular projection.
// Layers keep their data in sim meters and a model matrix turns them into
// lng/lat offsets from (lon0, lat0), the exact inverse of that projection, so
// footprints land on the map's buildings.
const explore = createExplore({ presets: PRESETS, onStart: enterGame });
const map = explore.map;
// Hovering a building shows its size band (the `buildings` layer is pickable).
const overlay = new MapboxOverlay({
  interleaved: false,
  layers: [],
  getTooltip: ({ object, layer }) => {
    if (layer?.id !== "buildings" || !object) return null;
    const b = object as Bld;
    const { hp, occupancy } = placementData();
    const [h, o] = [hp.get(b.index), occupancy.get(b.index)];
    return bandText(b, sel?.card.target === "buildings" ? sel.card.card : undefined) + (h ? ` · ${hpText(h)}` : "") + (o ? ` · ${translate("match.inside", { occupancy: occupancyText(o) })}` : "") + buffsText(b.index);
  },
});
map.addControl(overlay);

// The local profile (T7b, ui/profileui.ts): match setup (deck, tier,
// hometown), the profile screens, and the claims (ui/profilematch.ts).
const profileUi = new ProfileUi({
  map,
  toast: (msg) => toast(msg),
  snapshot: () => (status && level ? { status, results, towers, structures, rings: level.rings } : null),
  record: fetchRecord,
  // The session of the match being claimed, taken now: leaving the match drops it.
  mapBlocks: (record) => {
    const s = session;
    return s ? record.then((r) => ({ versions: s.recordBlocks(r), upload: (ids) => s.uploadLoaded(ids) })) : Promise.resolve(null);
  },
  resultShowsMatchWon: () => !$("result").hidden && $("result").dataset.kind === "match_won",
  openReplay: (json, name) => void replayUi.openRecord(json, name),
});

// The replay viewer (T8, ui/replayui.ts): the picker on the map screen and
// the panel over the game view. The built-in levels replay offline; a
// streamed run takes its map bundle, or the block cache when it has every
// block of the record.
const replayUi = new ReplayUi({
  levels: PRESETS.map((p) => ({ name: p.name, load: () => levelJson(p) })),
  cache: blockCache,
  start: (src) => enterReplay(src),
  send: (m) => send(m),
  toast: (msg) => toast(msg),
});
$("open-replay").addEventListener("click", () => replayUi.openPicker());
/** Bumped by every new match and by "← Map": a match setup still waiting
 *  for the profile is dropped. */
let matchGen = 0;
/** The `match` id of the init on screen (0: none, after a `stop` or "←
 *  Map"). Worker messages tagged with another id are the old match's,
 *  still queued: dropped (`FromWorkerTagged`). */
let liveMatch = 0;

/** Where the match on screen is, for the profile: the level's centre and
 *  the place's admin names (never its display label). */
function matchPlace(): MatchPlace {
  const a = currentPlace?.admin;
  const p: MatchPlace = { center: { lat: geo?.lat0 ?? currentPlace?.lat ?? 0, lon: geo?.lon0 ?? currentPlace?.lon ?? 0 }, city: a?.city ?? "", district: a?.district ?? "" };
  if (a?.cityId) p.cityId = a.cityId;
  return p;
}

let geo: { lat0: number; lon0: number; kx: number; ky: number } | null = null;
let geoProps: Record<string, unknown> = {};

function setGeo(lat0: number, lon0: number) {
  geo = { lat0, lon0, kx: Math.cos((lat0 * Math.PI) / 180) * 111320, ky: 110540 };
}

function updateGeoProps() {
  if (!geo || !level) return;
  const sx = 1 / geo.kx;
  const sy = 1 / geo.ky;
  const [cx, cy] = level.center;
  geoProps = {
    coordinateSystem: COORDINATE_SYSTEM.LNGLAT_OFFSETS,
    coordinateOrigin: [geo.lon0, geo.lat0, 0],
    // column-major: translate by -center (sim → pack meters), then meters → degrees
    modelMatrix: [sx, 0, 0, 0, 0, sy, 0, 0, 0, 0, 1, 0, -cx * sx, -cy * sy, 0, 1],
  };
}

function toSim(ll: { lng: number; lat: number }): number[] | null {
  if (!geo || !level) return null;
  return [(ll.lng - geo.lon0) * geo.kx + level.center[0], (ll.lat - geo.lat0) * geo.ky + level.center[1]];
}

function toLngLat(x: number, y: number): { lng: number; lat: number } | null {
  if (!geo || !level) return null;
  return { lng: geo.lon0 + (x - level.center[0]) / geo.kx, lat: geo.lat0 + (y - level.center[1]) / geo.ky };
}

/** Frame the revealed disc and the next ring. */
function fitView(animate = true) {
  if (!geo) return;
  const r = status ? Math.min(status.next_radius_m, status.radius_m * 1.25) : (level?.rings[0] ?? 400);
  const dlon = r / geo.kx;
  const dlat = r / geo.ky;
  map.fitBounds(
    [
      [geo.lon0 - dlon, geo.lat0 - dlat],
      [geo.lon0 + dlon, geo.lat0 + dlat],
    ],
    { padding: { top: 68, bottom: 150, left: 228, right: 264 }, duration: animate ? 1200 : 0 },
  );
}

// Test hook (`?test=1`): loaded on demand so the normal page never runs it.
// See testhook.ts for the `window.__zt` API.
let testTap: ((m: FromWorker) => boolean) | null = null;
if (TEST_MODE) {
  void import("./testhook").then(({ installTestHook }) => {
    testTap = installTestHook({
      send,
      act,
      query,
      record: fetchRecord,
      map,
      overlay,
      presets: PRESETS.map((p) => p.name),
      screen: () => document.body.dataset.screen ?? "",
      status: () => status,
      perf: () => perf,
      hand: () => hand,
      structures: () => structures,
      results: () => results,
      attempts: () => attempts,
      towers: () => towers,
      lures: () => lures,
      level: () => level,
      placeName: () => currentPlace?.name ?? null,
      buildings: () => buildings,
      result: () => ($("result").hidden ? null : ($("result").dataset.kind ?? null)),
      toast: () => lastToast,
      uiActions: () => ({ ...uiActions }),
      drawn: () => structuredClone(drawn),
      hint: () => $("hint").textContent ?? "",
      selection: () => (sel ? { handIndex: sel.handIndex, card: sel.card.card, picked: [...sel.picked] } : null),
      fence: () =>
        sel && isFence(sel)
          ? {
              corners: (sel.draft ?? []).map((p) => [p[0], p[1]]),
              length: sel.draftInfo?.length ?? null,
              over: overLimit(sel, sel.draftInfo),
              canConfirm: !($("sel-place") as HTMLButtonElement).disabled,
              refusedCorners: fenceCornersRefused,
            }
          : null,
      inspected: () => (inspected ? { ...inspected } : null),
      toSim,
      toLngLat,
      enterPreset: (i) => enterGame(PRESETS[i]),
      enterPlace: (lat, lon, name) => enterGame({ lat, lon, name }),
      streamMap: () => session?.info() ?? null,
      mapBundle: mapBundleJson,
      district: () => ({ visible: !$("district").hidden, state: $("district").dataset.state ?? "", text: $("d-msg").textContent ?? "" }),
      newMatch: (seed) => {
        // The seed input plus Enter, without the confirmation.
        ($("seed") as HTMLInputElement).value = String(seed);
        void newMatch();
      },
      profile: () => profileUi.hook(),
      replay: () => replayUi.hook(),
      clearMapCache: async () => (await blockCache()).clear(),
      picked: () => explore.picked(),
      backToMap,
    });
  });
} else if (import.meta.env.DEV) {
  (window as unknown as { __zt: unknown }).__zt = { map, overlay, toSim, get level() { return level; }, get buildings() { return buildings; } };
}

const inGame = () => document.body.dataset.screen === "game";
const phase = () => status?.phase ?? null;

// ---------------------------------------------------------------- input
map.on("click", (e) => {
  if (!inGame() || !status || replay) return;
  const p = toSim(e.lngLat);
  if (!p) return;
  void onMapClick(p[0], p[1]);
});

async function onMapClick(x: number, y: number) {
  if (sel) {
    const s = sel;
    if (s.busy) return;
    const c = s.card;
    if (isFence(s)) {
      fenceClick(s, x, y);
    } else if (c.target === "point") {
      await playSelection(s, { point: [x, y] });
    } else if (c.target === "points") {
      const max = gatesOf(c.card);
      if (!gateOnFence(c.card, x, y)) {
        setHint(translate("match.hint.gateOnFence", { picked: s.gates.length, max }), true);
        return;
      }
      s.gates.push([x, y]);
      if (s.gates.length >= max) await playSelection(s);
      else updateTargeting();
    } else if (c.target === "buildings") {
      let pick: Pick;
      try {
        pick = await pickAt(x, y);
      } catch {
        return; // the match stopped
      }
      if (sel !== s || s.busy) return;
      const max = buildingsOf(c.card);
      const i = s.picked.indexOf(pick.building);
      if (pick.building < 0) {
        setHint(translate("match.hint.clickBuilding"), true);
        return;
      }
      if (i >= 0) {
        s.picked.splice(i, 1);
        updateTargeting();
        return;
      }
      // Only highlighted buildings: anything else leaves the picks as they are.
      const why = unavailable(pick.building);
      if (why) {
        setHint(translate("match.hint.unavailable", { why, picked: s.picked.length, max }), true);
        return;
      }
      if (s.picked.length >= max) {
        setHint(translate("match.hint.full", { max }), true);
        return;
      }
      s.picked.push(pick.building);
      if (s.picked.length >= max) await playSelection(s);
      else updateTargeting();
    }
    return;
  }
  // No card selected: inspect a structure (repair / pull down).
  let pick: Pick;
  try {
    pick = await pickAt(x, y);
  } catch {
    return;
  }
  if (sel) return; // a card was selected meanwhile
  inspected = pick.structure >= 0 ? { id: pick.structure, repairCost: pick.repairCost, refund: pick.refund } : null;
  updateInspect();
}

/** Why building `b` can't take an armament now, or null if it can (the
 *  highlighted `validBuildings`). */
function unavailable(b: number): string | null {
  if (validBuildings().some((v) => v.index === b)) return null;
  if (structures.some((s) => structureBuildings(s).includes(b))) return translate("match.why.held");
  const bld = buildings[b];
  if (bld && bld.cells === 0) return translate("match.why.small");
  return translate("match.why.outside");
}

/** Play the selected card on `target` (default: the picked buildings or the
 *  drawn line). A refused play keeps the card selected (and the picks), so
 *  the player can fix the target and try again. */
async function playSelection(s: Selection | null = sel, given?: Target) {
  if (!s || s !== sel || s.busy) return;
  let target: Target;
  if (given) target = given;
  else if (s.card.target === "buildings") target = { buildings: [...s.picked] };
  else if (s.card.target === "points") {
    if (s.gates.length === 0) return;
    target = { points: s.gates.map((p) => [p[0], p[1]] as [number, number]) };
  }
  else if (s.card.target === "none") target = "none";
  else if (s.card.target === "order") target = { order: [...s.order] };
  else if (s.card.target === "discard") {
    if (s.pick === null) return;
    target = { discard: s.pick };
  }
  else if (isFence(s)) {
    if (!s.draft || s.draft.length < 2) return;
    target = { polyline: fencePath(s.draft).map((p) => [p[0], p[1]] as [number, number]) };
  } else if (s.card.target === "polyline" && s.draft) target = { polyline: s.draft.map((p) => [p[0], p[1]] as [number, number]) };
  else return;
  s.busy = true;
  updateTargeting();
  const e = await uiAct({ type: "play_card", hand_index: s.handIndex, target });
  s.busy = false;
  if (sel !== s) return; // cleared meanwhile (the card left the hand, the phase changed)
  if (e) {
    if (isFence(s)) {
      // A refused fence keeps its corners: the player moves on from there
      // (Backspace drops the last one) or cancels.
      s.refusal = e.message;
      updateTargeting();
      return;
    }
    clearTimeout(trailingMeasure);
    s.draft = null;
    s.draftInfo = null;
    // A refused checkpoint drops the gate just clicked: the others stay.
    s.gates.pop();
    updateTargeting();
    if (s.card.target !== "polyline") setHint(e.message, true);
  } else clearSelection();
}

// ---------------------------------------------------------------- fence outline
// Corners not added because the fence would be too long (the test hook reads it).
let fenceCornersRefused = 0;
/** A fence or quarantine zone card: placed corner by corner (clicks), not
 *  dragged like a spike strip, a corridor or a route. */
function isFence(s: Selection | null): boolean {
  const t = s && CARDS.get(s.card.card)?.effect.type;
  return !!s && fenceLengthOf(s.card.card) !== undefined && t !== "spikes" && t !== "ditch" && t !== "corridor";
}
/** The fence line through `corners`: from 3 corners it closes back to the
 *  first one (a fenced-off area); 2 corners are a single stretch. */
function fencePath(corners: number[][]): number[][] {
  return corners.length >= 3 ? [...corners, corners[0]] : corners;
}
/** The fence as it would be with the mouse point as the next corner. */
function fencePreview(s: Selection): number[][] {
  const pts = s.draft ? [...s.draft] : [];
  if (s.hover) pts.push(s.hover);
  return fencePath(pts);
}
function fenceLimit(s: Selection): number {
  return fenceLengthOf(s.card.card) ?? Infinity;
}
const overLimit = (s: Selection, info: { length: number | null; error: string | null } | null) =>
  !!info && (!!info.error || (info.length !== null && info.length > fenceLimit(s) + 1e-3));

// Measurements are answered in order; each carries the generation it was
// asked at, so an answer for an outline that changed since is dropped.
let fenceGen = 0;
async function measureFence(s: Selection) {
  const gen = ++fenceGen;
  const preview = fencePreview(s);
  const corners = s.draft ? fencePath(s.draft) : [];
  const measure = async (pts: number[][]) => {
    if (pts.length < 2) return null;
    try {
      return await fenceLength(pts.flat());
    } catch {
      return undefined; // the match stopped
    }
  };
  const [a, b] = await Promise.all([measure(preview), measure(corners)]);
  if (a === undefined || b === undefined || sel !== s || gen !== fenceGen) return;
  s.draftInfo = a && { length: a.length, error: a.error };
  s.placedInfo = b && { length: b.length, error: b.error };
  updateTargeting();
}

/** A click while placing a fence: on the first corner (from 3 corners) it
 *  closes the area and confirms, anywhere else it adds a corner. Clicks are
 *  handled one after another, each on the corners as they are by then. */
function fenceClick(s: Selection, x: number, y: number) {
  fenceQueue(s, () => {
    if (!nearFirstCorner(s, x, y)) return addFenceCorner(s, x, y);
    if (s.draft!.length >= 3) return confirmFence(s);
    // Two corners and back to the first: that would double the line.
    setHint(translate("match.hint.thirdCorner"), true);
  });
}

/** Run a fence step after the ones before it (corner clicks, Backspace,
 *  Confirm), so each acts on the corners as the player left them. */
function fenceQueue(s: Selection, step: () => void | Promise<void>) {
  s.cornerQueue = s.cornerQueue.then(step);
}

/** Within 10 px of the first corner on screen, with 2 corners or more. */
function nearFirstCorner(s: Selection, x: number, y: number): boolean {
  if (!s.draft || s.draft.length < 2) return false;
  const a = toLngLat(s.draft[0][0], s.draft[0][1]);
  const b = toLngLat(x, y);
  if (!a || !b) return false;
  const pa = map.project([a.lng, a.lat]);
  const pb = map.project([b.lng, b.lat]);
  return Math.hypot(pa.x - pb.x, pa.y - pb.y) <= 10;
}

async function confirmFence(s: Selection) {
  if (sel !== s) return;
  // Right after a corner, its length may still be on the way.
  if (!s.placedInfo && s.draft && s.draft.length >= 2) {
    const corners = s.draft;
    try {
      const r = await fenceLength(fencePath(corners).flat());
      if (sel === s && s.draft === corners) s.placedInfo = { length: r.length, error: r.error };
    } catch {
      return;
    }
    updateTargeting();
  }
  if (sel === s && !($("sel-place") as HTMLButtonElement).disabled) await playSelection(s);
}

/** Add a corner at the clicked point, unless it makes the fence too long. */
async function addFenceCorner(s: Selection, x: number, y: number) {
  for (;;) {
    if (sel !== s || s.busy) return;
    const base = s.draft;
    const last = base?.[base.length - 1];
    if (last && Math.hypot(x - last[0], y - last[1]) < 1) return; // a double click
    const corners = [...(base ?? []), [x, y]];
    if (corners.length >= 2) {
      let r: Awaited<ReturnType<typeof fenceLength>>;
      try {
        r = await fenceLength(fencePath(corners).flat());
      } catch {
        return;
      }
      if (sel !== s || s.busy) return;
      if (s.draft !== base) continue; // a corner was dropped meanwhile: check again
      if (overLimit(s, r)) {
        fenceCornersRefused++;
        setHint(r.error ?? translate("match.hint.cornerTooLong", { length: r.length!.toFixed(0), limit: fenceLimit(s).toFixed(0) }), true);
        return;
      }
    }
    s.draft = corners;
    s.hover = [x, y];
    s.refusal = null;
    s.draftInfo = s.placedInfo = null;
    updateTargeting();
    void measureFence(s);
    return;
  }
}

function removeFenceCorner(s: Selection) {
  if (sel !== s || !s.draft?.length || s.busy) return;
  // A new list (not pop): a corner check in flight sees the change.
  s.draft = s.draft.length > 1 ? s.draft.slice(0, -1) : null;
  s.draftInfo = s.placedInfo = null;
  s.refusal = null;
  updateTargeting();
  void measureFence(s);
}

// Line drag for polyline cards (fortifications, patrol routes): map panning
// is disabled while such a card is selected.
let lastLengthQuery = 0;
let trailingMeasure = 0;
map.on("mousedown", (e) => {
  if (!inGame() || !sel || sel.busy || sel.card.target !== "polyline" || isFence(sel) || e.originalEvent.button !== 0) return;
  const p = toSim(e.lngLat);
  if (!p) return;
  sel.draft = [p];
  sel.draftInfo = null;
  updateTargeting();
});
map.on("mousemove", (e) => {
  if (sel && isFence(sel)) {
    const s = sel;
    const p = inGame() && !replay ? toSim(e.lngLat) : null;
    if (!p || s.busy) return;
    s.hover = p;
    if (!s.draft) return; // nothing to measure before the first corner
    const now = performance.now();
    clearTimeout(trailingMeasure);
    if (now - lastLengthQuery > 80) {
      lastLengthQuery = now;
      void measureFence(s);
    } else trailingMeasure = window.setTimeout(() => void measureFence(s), 100);
    updateTargeting();
    return;
  }
  if (!sel) return;
  const p = inGame() && !replay ? toSim(e.lngLat) : null;
  sel.hover = p; // the targeting ring follows the pointer (none in a replay: read-only)
  if (p && sel.card.target === "buildings") void pickHoverBuilding(sel, p);
  if (!sel.draft || sel.busy || !p) return;
  const last = sel.draft[sel.draft.length - 1];
  if (Math.hypot(p[0] - last[0], p[1] - last[1]) >= 2) sel.draft.push(p);
  // Ask the core for the placed length at most every 80 ms, plus once
  // after the last move, so the hint always ends on the whole line.
  const now = performance.now();
  clearTimeout(trailingMeasure);
  if (now - lastLengthQuery > 80 && sel.draft.length >= 2) {
    lastLengthQuery = now;
    void measureDraft();
  } else trailingMeasure = window.setTimeout(() => void measureDraft(), 100);
  updateTargeting();
});
/** The building under the pointer for a building card's ring, from the core
 *  (not deck.gl's hover, picked a frame later on a map that may not be
 *  redrawn yet). An answer for an older pointer point is dropped. */
async function pickHoverBuilding(s: Selection, p: number[]) {
  let building: number;
  try {
    building = (await pickAt(p[0], p[1])).building;
  } catch {
    return; // the match stopped
  }
  if (sel !== s || s.hover !== p) return;
  s.hoverBuilding = building; // drawn next frame
  const e = CARDS.get(s.card.card)?.effect;
  if (e?.type !== "repair" || building < 0) {
    s.hoverCover = [];
    return;
  }
  let cells: number[];
  try {
    cells = ((await query({ q: "repair_cover", building, radius: e.radius_m })) as Extract<QueryResult, { q: "repair_cover" }>).cells;
  } catch {
    return;
  }
  const [w, c] = [level!.gridW, level!.cell];
  if (sel === s && s.hover === p) s.hoverCover = cells.map((i) => ({ x: ((i % w) + 0.5) * c, y: (Math.floor(i / w) + 0.5) * c }));
}
map.on("mouseout", () => {
  if (!sel?.hover) return;
  sel.hover = null;
  if (!isFence(sel)) return;
  void measureFence(sel);
  updateTargeting();
});
window.addEventListener("mouseup", () => {
  if (!sel?.draft || sel.busy || isFence(sel)) return;
  if (sel.draft.length >= 2) void playSelection();
  else {
    sel.draft = null;
    updateTargeting();
  }
});

async function measureDraft() {
  const s = sel;
  if (!s?.draft) return;
  const points = s.draft.length;
  let r: Awaited<ReturnType<typeof fenceLength>>;
  try {
    r = await fenceLength(s.draft.flat());
  } catch {
    return;
  }
  if (sel === s && s.draft && s.draft.length === points) {
    s.draftInfo = { length: r.length, error: r.error };
    updateTargeting();
  }
}

function drawnLength(d: number[][] | null): number {
  if (!d) return 0;
  let l = 0;
  for (let i = 1; i < d.length; i++) l += Math.hypot(d[i][0] - d[i - 1][0], d[i][1] - d[i - 1][1]);
  return l;
}

function selectCard(i: number) {
  const c = hand[i];
  if (!c || replay || sel?.busy) return; // a play on its way: wait for its answer
  if (sel?.handIndex === i) {
    clearSelection();
    return;
  }
  if (fenceLengthOf(c.card) !== undefined && !c.playable) {
    // A fence leaves the hand while it is placed: not one that can't be played.
    const card = cardName(c.card);
    toast(status && c.cost > status.supply ? translate("match.cantPay", { card, cost: c.cost, supply: status.supply }) : translate("match.cantPlay", { card }));
    return;
  }
  inspected = null;
  updateInspect();
  sel = { handIndex: i, card: c, picked: [], gates: [], draft: null, draftInfo: null, hover: null, hoverBuilding: -1, hoverCover: [], placedInfo: null, cornerQueue: Promise.resolve(), refusal: null, busy: false, order: c.choices.map((_, j) => j), pick: null };
  // Patrol routes are dragged (no panning meanwhile); fence corners are
  // clicks, so a drag still pans the map.
  if (c.target === "polyline" && !isFence(sel)) map.dragPan.disable();
  else map.dragPan.enable();
  if (isFence(sel)) map.doubleClickZoom.disable();
  else map.doubleClickZoom.enable();
  map.getCanvas().style.cursor = c.target === "polyline" ? "crosshair" : "pointer";
  updateTargeting();
  renderHand();
  updateHud();
}

/** Drop the selection and everything that goes with it: targeting panel,
 *  hint, cursor, map panning, line draft. */
function clearSelection() {
  sel = null;
  clearTimeout(trailingMeasure);
  map.dragPan.enable();
  map.doubleClickZoom.enable();
  map.getCanvas().style.cursor = "";
  updateTargeting();
  renderHand();
  updateHud();
}

function setHint(t: string, over = false) {
  const h = $("hint");
  h.textContent = t;
  h.classList.toggle("over", over);
}

function updateTargeting() {
  $("targeting").hidden = !sel;
  if (!sel) return;
  const c = sel.card;
  setText($("sel-name"), translate("match.selected", { card: cardName(c.card), cost: c.cost }));
  ($("sel-cancel") as HTMLButtonElement).disabled = sel.busy;
  const place = $("sel-place") as HTMLButtonElement;
  const fence = isFence(sel);
  place.hidden = !["buildings", "points", "none", "order", "discard"].includes(c.target) && !fence;
  renderChoices(sel);
  $("targeting").classList.toggle("over", fence && overLimit(sel, sel.draftInfo));
  if (fence) {
    const limit = fenceLimit(sel);
    const corners = sel.draft?.length ?? 0;
    setText(place, translate("match.confirm"));
    place.disabled = sel.busy || corners < 2 || !sel.placedInfo || overLimit(sel, sel.placedInfo) || !!sel.refusal;
    const info = sel.draftInfo;
    if (sel.refusal) setHint(translate("match.hint.refused", { refusal: sel.refusal }), true);
    else if (corners === 0) setHint(translate(CARDS.get(c.card)?.effect.type === "quarantine" ? "match.hint.firstCornerJunk" : "match.hint.firstCorner", { limit: limit.toFixed(0) }));
    else if (info?.error) setHint(info.error, true);
    else {
      const len = info?.length ?? sel.placedInfo?.length ?? null;
      const shown = len !== null ? translate("match.hint.length", { length: len.toFixed(0), limit: limit.toFixed(0) }) : translate("match.hint.lengthPending", { limit: limit.toFixed(0) });
      if (overLimit(sel, info)) setHint(translate("match.hint.tooLong", { shown }), true);
      else setHint(translate(corners >= 3 ? "match.hint.cornersMore" : corners === 2 ? "match.hint.corners2" : "match.hint.corner1", { shown, n: corners }));
    }
  } else if (c.target === "buildings") {
    const max = buildingsOf(c.card);
    const bands = sel.picked.map((b) => (buildings[b] ? bandName(buildings[b].band) : "")).join(", ");
    setHint(translate("match.hint.buildings", { n: max, picked: sel.picked.length, bands: bands ? translate("match.hint.bands", { bands }) : "" }));
    setText(place, translate("match.place", { picked: sel.picked.length, max }));
    place.disabled = sel.picked.length === 0 || sel.busy;
  } else if (c.target === "points") {
    const max = gatesOf(c.card);
    setHint(translate("match.hint.gates", { picked: sel.gates.length, max }));
    setText(place, translate("match.place", { picked: sel.gates.length, max }));
    place.disabled = sel.gates.length === 0 || sel.busy;
  } else if (c.target === "none") {
    setHint(translate("match.hint.draw"));
    setText(place, translate("match.play"));
    place.disabled = sel.busy;
  } else if (c.target === "order") {
    setHint(translate(c.choices.length ? "match.hint.order" : "match.hint.orderEmpty"));
    setText(place, translate("match.play"));
    place.disabled = sel.busy;
  } else if (c.target === "discard") {
    setHint(translate(c.choices.length ? "match.hint.discard" : "match.hint.discardEmpty"));
    setText(place, translate("match.play"));
    place.disabled = sel.pick === null || sel.busy;
  } else if (c.target === "polyline") {
    const limit = fenceLengthOf(c.card);
    if (!sel.draft) setHint(limit ? translate("match.hint.dragLine", { limit }) : translate("match.hint.dragRoute"));
    else {
      const info = sel.draftInfo;
      if (info?.error) setHint(info.error, true);
      else {
        const placed = info?.length ?? null;
        const shown = placed !== null ? translate("match.hint.placed", { length: placed.toFixed(0) }) : translate("match.hint.drawn", { length: drawnLength(sel.draft).toFixed(0) });
        setHint(limit ? translate("match.hint.lineLimit", { shown, limit, cost: c.cost }) : translate("match.hint.line", { shown, cost: c.cost }), !!limit && placed !== null && placed > limit);
      }
    }
  } else {
    setHint(translate(c.kind === "tactical" ? "match.hint.pointWave" : "match.hint.point"));
  }
}

/** The cards an `order` or `discard` card chooses among, in the targeting
 *  panel: the top of the deck with ▲ buttons, or the discard to pick from. */
function renderChoices(s: Selection) {
  const list = $("sel-choices");
  const t = s.card.target;
  list.hidden = (t !== "order" && t !== "discard") || s.card.choices.length === 0;
  const key = list.hidden ? "" : `${t}|${s.card.choices.join(",")}|${s.order.join(",")}|${s.pick}|${s.busy}`;
  if (list.dataset.key === key) return;
  list.dataset.key = key;
  list.replaceChildren();
  if (list.hidden) return;
  const rows = t === "order" ? s.order.map((j, pos) => [cardName(s.card.choices[j]), pos] as const) : s.card.choices.map((id, j) => [cardName(id), j] as const);
  for (const [text, i] of rows) {
    const li = document.createElement("li");
    const b = document.createElement("button");
    b.disabled = s.busy;
    if (t === "order") {
      li.append(text);
      b.textContent = "▲";
      b.title = translate("match.moveUp");
      b.dataset.up = String(i);
      b.disabled ||= i === 0;
    } else {
      b.textContent = text;
      b.dataset.pick = String(i);
      b.classList.toggle("on", s.pick === i);
    }
    li.append(b);
    list.append(li);
  }
}

function updateInspect() {
  $("inspect").hidden = !inspected;
  if (!inspected) return;
  const s = structures.find((x) => x.id === inspected!.id);
  if (!s) {
    inspected = null;
    $("inspect").hidden = true;
    return;
  }
  const name = cardName(s.card);
  const prep = phase() === "prep";
  const { repairCost, refund } = inspected;
  $("inspect").dataset.structure = String(s.id);
  setText($("i-name"), translate("match.inspect.name", { card: name, wave: s.wave }));
  const { hp, occupancy } = placementData();
  const garrisonHp = (bs: number[]) => bs.map((b) => (hp.has(b) ? hpText(hp.get(b)!) : "?")).join(", ");
  const what =
    s.kind.type === "garrison" ? translate("match.inspect.buildings", { n: s.kind.buildings.length, hp: garrisonHp(s.kind.buildings) })
    : s.kind.type === "shelter" ? translate("match.inspect.shelter", { hp: garrisonHp([s.kind.building]), occupancy: occupancyText(occupancy.get(s.kind.building) ?? [0, 0]) })
    : s.kind.type === "broadcast" ? translate("match.inspect.buildings", { n: 1, hp: garrisonHp([s.kind.building]) })
    : s.kind.type === "buff" ? translate("match.inspect.building")
    : s.kind.type === "quarantine" ? translate("match.inspect.junk", { length: s.kind.length_m.toFixed(0) })
    : s.kind.type === "corridor" ? translate("match.inspect.corridor", { length: s.kind.length_m.toFixed(0) })
    : s.kind.gate ? translate("match.inspect.gates", { length: s.kind.length_m.toFixed(0) })
    : translate("match.inspect.fence", { length: s.kind.length_m.toFixed(0) });
  setText($("i-info"), prep ? what : translate("match.inspect.prepOnly", { what }));
  const rep = $("i-repair") as HTMLButtonElement;
  rep.hidden = s.kind.type === "quarantine" || s.kind.type === "buff" || s.kind.type === "corridor";
  setText(rep, repairCost >= 0 ? translate("match.repair", { n: repairCost }) : translate("match.repairIntact"));
  rep.disabled = !prep || repairCost < 0;
  const pull = $("i-pull") as HTMLButtonElement;
  setText(pull, translate("match.pullDown", { n: Math.max(0, refund) }));
  pull.disabled = !prep || refund < 0;
}

function closeInspect() {
  inspected = null;
  updateInspect();
}

// Costs change with damage and phase: ask the worker again for the
// inspected structure's numbers (one query at a time; a change meanwhile
// asks once more).
let inspectAsking = false;
let inspectAgain = false;
async function refreshInspect() {
  if (!inspected) return;
  if (inspectAsking) {
    inspectAgain = true;
    return;
  }
  inspectAsking = true;
  try {
    do {
      inspectAgain = false;
      const ins: typeof inspected = inspected;
      if (!ins) break;
      if (!structures.some((x) => x.id === ins.id)) {
        closeInspect();
        break;
      }
      let c: Awaited<ReturnType<typeof costsOf>>;
      try {
        c = await costsOf(ins.id);
      } catch {
        break; // the match stopped
      }
      if (inspected !== ins) continue;
      if (!c.exists) {
        closeInspect();
        break;
      }
      ins.repairCost = c.repairCost;
      ins.refund = c.refund;
      updateInspect();
    } while (inspectAgain);
  } finally {
    inspectAsking = false;
  }
}

// ---------------------------------------------------------------- hand
/** The keep marks as they will be once the pending clicks are answered. */
function keptNow(): number[] {
  return keepPending ? [...keepPending.list] : hand.filter((h) => h.keep).map((h) => h.hand_index);
}

async function toggleKeep(i: number) {
  if (replay) return;
  const list = keptNow();
  const at = list.indexOf(i);
  if (at >= 0) list.splice(at, 1);
  else list.push(i);
  keepPending = { list, inFlight: (keepPending?.inFlight ?? 0) + 1 };
  renderHand();
  const e = await uiAct({ type: "keep_cards", hand_indices: [...list] });
  const p = keepPending;
  if (!p) return;
  p.inFlight--;
  if (e) {
    // Refused: take this toggle back from what later clicks build on.
    const k = p.list.indexOf(i);
    if (at >= 0 && k < 0) p.list.push(i);
    else if (at < 0 && k >= 0) p.list.splice(k, 1);
  }
  if (p.inFlight === 0) keepPending = null;
  renderHand();
}

// The hand's DOM (ui/hand.ts): fed the hand and the selection, reports
// card and keep clicks.
document.body.insertAdjacentHTML("afterbegin", SPRITE);
installTooltip();
const handUi = new HandUi($("hand"), { select: selectCard, toggleKeep: (i) => void toggleKeep(i) }, NUMBERS);

function renderHand() {
  handUi.render({
    cards: hand,
    def: (card) => CARDS.get(card)!,
    phase: status?.phase ?? "prep",
    selected: sel?.handIndex ?? null,
    // The fence being placed is out of the hand until Confirm or Cancel.
    hidden: sel && isFence(sel) ? sel.handIndex : null,
    kept: keptNow(),
    readonly: !!replay,
  });
}

// ---------------------------------------------------------------- frame
function fenceColor(hp: number): [number, number, number, number] {
  // Intact fences are near-black (readable on the light map), red when nearly broken.
  const t = Math.max(0, Math.min(1, hp));
  return [Math.round(230 - 190 * t), 40, Math.round(40 + 12 * t), 255];
}
function wallColor(hp: number): [number, number, number, number] {
  // OSM walls are stone brown-grey (apart from the player's near-black
  // fences), red when nearly broken.
  const t = Math.max(0, Math.min(1, hp));
  return [Math.round(230 - 120 * t), Math.round(40 + 55 * t), Math.round(40 + 45 * t), 255];
}
function gateColor(hp: number): [number, number, number, number] {
  // Intact gates are amber (civilians pass), red when nearly broken.
  const t = Math.max(0, Math.min(1, hp));
  return [Math.round(230 + 10 * t), Math.round(40 + 140 * t), 30, 255];
}

function garrisonColor([hp, max]: [number, number], alpha: number): [number, number, number, number] {
  if (!(hp > 0)) return [110, 110, 110, alpha];
  const t = Math.min(1, hp / max);
  return [Math.round(220 - 190 * t), Math.round(60 + 110 * t), Math.round(50 + 40 * t), alpha];
}

function buildFieldImage(data: Int32Array, w: number, h: number): HTMLCanvasElement {
  const INF = Math.floor((2 ** 31 - 1) / 4); // sim-core field::INF = i32::MAX / 4
  const vals: number[] = [];
  for (let i = 0; i < data.length; i += 7) if (data[i] < INF) vals.push(data[i]);
  vals.sort((a, b) => a - b);
  const lo = vals[0] ?? 0;
  const hi = vals[Math.floor(vals.length * 0.98)] ?? 1;
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  const ctx = c.getContext("2d")!;
  const img = ctx.createImageData(w, h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const v = data[y * w + x];
      const o = ((h - 1 - y) * w + x) * 4; // canvas row 0 = top = highest y
      if (v >= INF) continue;
      const t = Math.max(0, Math.min(1, (v - lo) / Math.max(1, hi - lo)));
      img.data[o] = 40 + 200 * t;
      img.data[o + 1] = 20 + 180 * t;
      img.data[o + 2] = 120 + 120 * t;
      img.data[o + 3] = 150;
    }
  }
  ctx.putImageData(img, 0, 0);
  return c;
}

let frames = 0;
let fps = 0;
let fpsT = performance.now();

function frame() {
  requestAnimationFrame(frame);
  frames++;
  const now = performance.now();
  if (now - fpsT >= 1000) {
    fps = (frames * 1000) / (now - fpsT);
    frames = 0;
    fpsT = now;
    hud.renderFps(fps);
    if (fieldKind !== "none" && phase() === "running") send({ type: "field", kind: fieldKind });
  }
  if (!level) return;

  // Pick the two latest snapshots and the interpolation factor.
  let prev: F32, cur: F32, render: U8, seq: number, alpha: number;
  if (shared) {
    const h = headerViews(shared);
    const latest = Atomics.load(h.i32, H_LATEST);
    seq = Atomics.load(h.i32, H_SEQ);
    n = Atomics.load(h.i32, H_COUNT);
    const a = slotViews(shared, level.capacity, (latest + SLOTS - 1) % SLOTS);
    const b = slotViews(shared, level.capacity, latest);
    prev = a.pos;
    cur = b.pos;
    render = b.render;
    alpha = (nowAbs() - h.f64[H_TIME]) / Math.max(1, h.f64[H_INTERVAL]);
  } else {
    if (!fbCur) return;
    n = fbCur.count;
    prev = fbPrev && fbPrev.count >= n ? fbPrev.pos : fbCur.pos;
    cur = fbCur.pos;
    render = fbCur.render;
    seq = fbSeq;
    const interval = fbPrev ? Math.max(1, fbCur.time - fbPrev.time) : 50;
    alpha = (nowAbs() - fbCur.time) / interval;
  }
  if (perf?.paused || phase() !== "running") alpha = 1;
  alpha = Math.max(0, Math.min(1, alpha));

  posFlip ^= 1;
  const pos = posBufs[posFlip];
  for (let i = 0; i < n * 2; i++) pos[i] = prev[i] + (cur[i] - prev[i]) * alpha;

  if (seq !== lastSeq) {
    lastSeq = seq;
    colFlip ^= 1;
    const col = colBufs[colFlip];
    for (let i = 0; i < n; i++) {
      const c = COLORS[render[i]] ?? COLORS[4];
      const o = i * 4;
      col[o] = c[0];
      col[o + 1] = c[1];
      col[o + 2] = c[2];
      col[o + 3] = c[3];
    }
  }
  renderLayers(pos, colBufs[colFlip]);
}

// Layer data derived from placements, rebuilt only when the arrays change so
// deck.gl doesn't re-process unchanged layers every frame.
type Pt = { x: number; y: number };
/** A fence or gate cell; `wall`: on an OSM wall (drawn apart from the player's fences);
 *  `repaired`: in a segment placed engineer corps repair. */
type FenceCell = Pt & { hp: number; wall: boolean; repaired: boolean };
let pdCache: {
  t: F32 | null;
  f: F32 | null;
  s: Structure[] | null;
  garrisonData: Bld[];
  /** Buff buildings and, for garrison buffs and engineer corps, their
   *  reach: the building grown by the radius (DECISIONS.md, "Garrison
   *  buffs", "Engineers repair by segment"). */
  buffData: (Bld & { rings: number[][][] })[];
  shelterData: Bld[];
  /** Broadcast stations' buildings and their reach: the building grown
   *  by the radius. */
  broadcastData: (Bld & { ring: number[][] })[];
  /** Held buildings' (garrisons, safe zones) [hp, max hp]. */
  hp: Map<number, [number, number]>;
  /** Safe zones' [people inside, capacity]. */
  occupancy: Map<number, [number, number]>;
  /** Firing garrisons' reach: their building grown by the range, and by
   *  the dead zone (a hole) when the weapon has one. */
  towerData: { building: number; rings: number[][][] }[];
  unitData: Pt[];
  fenceData: FenceCell[];
  gateData: FenceCell[];
  /** Fence and gate cells placed engineer corps repair. */
  repairedData: FenceCell[];
  junkData: Pt[];
  corridorData: Pt[];
} = {
  t: null,
  f: null,
  s: null,
  garrisonData: [],
  hp: new Map(),
  occupancy: new Map(),
  buffData: [],
  shelterData: [],
  broadcastData: [],
  towerData: [],
  unitData: [],
  fenceData: [],
  gateData: [],
  repairedData: [],
  junkData: [],
  corridorData: [],
};
function placementData() {
  if (pdCache.t !== towers || pdCache.s !== structures) {
    const hp = new Map<number, [number, number]>();
    const occupancy = new Map<number, [number, number]>();
    const towerData: { building: number; rings: number[][][] }[] = [];
    const unitData: Pt[] = [];
    // A garrison's dead zone is its card's (the band scales the range only).
    const deadZone = new Map<number, number>();
    for (const s of structures) {
      const e = CARDS.get(s.card)?.effect;
      if (s.kind.type === "garrison" && e?.type === "garrison") for (const b of s.kind.buildings) deadZone.set(b, e.weapon.min_range_m ?? 0);
    }
    for (let i = 0; i < towers.length; i += TOWER_STRIDE) {
      if (towers[i] >= 0) {
        hp.set(towers[i], [towers[i + 5], towers[i + 6]]);
        if (towers[i + 8] > 0) occupancy.set(towers[i], [towers[i + 7], towers[i + 8]]);
        // An overrun garrison no longer fires: no reach drawn. Safe zones and broadcast stations never fire.
        else if (towers[i + 5] > 0 && towers[i + 3] > 0) towerData.push({ building: towers[i], rings: reachRings(buildings[towers[i]].polygon, towers[i + 3], deadZone.get(towers[i]) ?? 0) });
      } else if (towers[i] === -1) unitData.push({ x: towers[i + 1], y: towers[i + 2] }); // soldiers on the map (-2) are agents
    }
    pdCache.t = towers;
    pdCache.s = structures;
    pdCache.hp = hp;
    pdCache.occupancy = occupancy;
    pdCache.towerData = towerData;
    pdCache.unitData = unitData;
    pdCache.broadcastData = structures.flatMap((s) => {
      const e = CARDS.get(s.card)?.effect;
      const b = s.kind.type === "broadcast" ? buildings[s.kind.building] : undefined;
      return b && e?.type === "broadcast" ? [{ ...b, ring: offsetOutline(b.polygon, e.radius_m * b.scale) }] : [];
    });
    const broadcasting = new Set(pdCache.broadcastData.map((b) => b.index));
    pdCache.garrisonData = buildings.filter((b) => hp.has(b.index) && !occupancy.has(b.index) && !broadcasting.has(b.index));
    pdCache.shelterData = buildings.filter((b) => occupancy.has(b.index));
    // Quarantine zones and corridors: their cells (cell centres).
    const [w, c] = [level!.gridW, level!.cell];
    const cellsOf = (type: "quarantine" | "corridor") =>
      structures.flatMap((s) => (s.kind.type === type ? s.kind.cells.map((i) => ({ x: ((i % w) + 0.5) * c, y: (Math.floor(i / w) + 0.5) * c })) : []));
    pdCache.junkData = cellsOf("quarantine");
    pdCache.corridorData = cellsOf("corridor");
    pdCache.buffData = structures.flatMap((s) => {
      const e = CARDS.get(s.card)?.effect;
      if (s.kind.type !== "buff") return [];
      // Every buff building is drawn; garrison buffs and engineers have a reach.
      const b = buildings[s.kind.building];
      return [{ ...b, rings: e?.type === "garrison_buff" || e?.type === "repair" ? reachRings(b.polygon, e.radius_m * b.scale, 0) : [] }];
    });
  }
  if (pdCache.f !== fences) {
    const fenceData: FenceCell[] = [];
    const gateData: FenceCell[] = [];
    for (let i = 0; i < fences.length; i += 4) {
      const f = fences[i + 3];
      (f & 1 ? gateData : fenceData).push({ x: fences[i], y: fences[i + 1], hp: fences[i + 2], wall: (f & 2) > 0, repaired: (f & 4) > 0 });
    }
    pdCache.f = fences;
    pdCache.fenceData = fenceData;
    pdCache.gateData = gateData;
    pdCache.repairedData = fenceData.concat(gateData).filter((d) => d.repaired);
  }
  return pdCache;
}

/** Buildings a building card can go on now: revealed (the core's rule:
 *  centroid inside the current ring, at least one cell) and holding no card. */
function garrisonable(): Bld[] {
  if (!status) return [];
  const taken = new Set(structures.flatMap(structureBuildings));
  return buildings.filter((b) => b.cells > 0 && b.wave <= status!.wave && !taken.has(b.index));
}
let validCache: { key: unknown[]; data: Bld[] } = { key: [], data: [] };
function validBuildings(): Bld[] {
  const key = [structures, buildings, status?.wave];
  if (key.some((k, i) => k !== validCache.key[i])) validCache = { key, data: garrisonable() };
  return validCache.data;
}

/** The lures as points with their pull radius, rebuilt when the worker sends new ones. */
let lureCache: { l: F32 | null; data: (Pt & { r: number })[] } = { l: null, data: [] };
function lureData() {
  if (lureCache.l !== lures) {
    const data: (Pt & { r: number })[] = [];
    for (let i = 0; i < lures.length; i += 3) data.push({ x: lures[i], y: lures[i + 1], r: lures[i + 2] });
    lureCache = { l: lures, data };
  }
  return lureCache.data;
}

// One stable data object for the agent layer: replacing `data` every frame
// would make deck.gl rebuild every attribute (including 100k picking colours).
let agentDataObj: { length: number; attributes: Record<string, unknown> } | null = null;
let frameId = 0;
function agentData(pos: F32, col: U8) {
  if (!agentDataObj || agentDataObj.length !== n) agentDataObj = { length: n, attributes: {} };
  agentDataObj.attributes.getPosition = { value: pos, size: 2 };
  agentDataObj.attributes.getFillColor = { value: col, size: 4, normalized: true };
  frameId++;
  return agentDataObj;
}

function circle(cx: number, cy: number, r: number, reverse: boolean): number[][] {
  const pts: number[][] = [];
  for (let i = 0; i < 128; i++) {
    const t = ((reverse ? -i : i) / 128) * 2 * Math.PI;
    pts.push([cx + r * Math.cos(t), cy + r * Math.sin(t)]);
  }
  return pts;
}

// Fog: the next ring (between the revealed radius and the next ring's) is
// darkened but stays readable; everything past it is darker still. No
// agents are ever there (cells outside the revealed disc are walls).
let fogCache: { key: string; outside: number[][][]; ring: number[][][] | null } | null = null;
function fogRadii() {
  const r = status?.radius_m ?? level!.rings[0];
  return { revealed: r, next: status && status.wave < status.waves ? status.next_radius_m : r };
}
function fogPolygons() {
  const [cx, cy] = level!.center;
  const { revealed: r, next } = fogRadii();
  const key = `${cx},${cy},${r},${next}`;
  if (fogCache?.key !== key) {
    const R = 20000;
    const outer = [[cx - R, cy - R], [cx + R, cy - R], [cx + R, cy + R], [cx - R, cy + R]];
    fogCache = {
      key,
      outside: [outer, circle(cx, cy, next, true)],
      ring: next > r ? [circle(cx, cy, next, false), circle(cx, cy, r, true)] : null,
    };
  }
  return fogCache;
}

function renderLayers(pos: F32, col: U8) {
  if (!level || !geo) return;
  const { garrisonData, buffData, shelterData, broadcastData, hp, occupancy, towerData, unitData, fenceData, gateData, repairedData, junkData, corridorData } = placementData();
  // Broadcast stations still standing: their reach is drawn.
  const broadcastReach = broadcastData.filter((d) => hp.get(d.index)![0] > 0);
  const buffRangeData = buffData.filter((b) => b.rings.length > 0);
  const half = level.cell / 2;
  const g = geoProps;
  const fog = fogPolygons();
  const picking = sel?.card.target === "buildings";
  const pickedSet = new Set(sel?.picked ?? []);
  const inspectedCells = inspectedFenceCells();
  const reach = targetingRing();
  // Fence segments engineers repair: the placed ones', then the targeted one's.
  const repairPreview = reach && sel ? sel.hoverCover : [];
  const repairCover: Pt[] = repairPreview.length ? [...repairedData, ...repairPreview] : repairedData;
  const layers: unknown[] = [
    // Under the fog: the parts of a line beyond the revealed rings are dimmed.
    slowLines.length > 0 &&
      new PathLayer({
        ...g,
        id: "slow-lines",
        data: slowLines,
        getPath: (d: SlowLine) => d.path,
        getColor: (d: SlowLine) => SLOW_RGBA[d.type],
        getWidth: (d: SlowLine) => (d.type === 2 ? 1.6 : 1),
        widthUnits: "meters",
        widthMinPixels: 1.5,
      }),
    new SolidPolygonLayer({ ...g, id: "outside", data: [fog.outside], getPolygon: (d: number[][][]) => d as never, getFillColor: [16, 18, 22, 160] }),
    fog.ring && new SolidPolygonLayer({ ...g, id: "fog", data: [fog.ring], getPolygon: (d: number[][][]) => d as never, getFillColor: [16, 18, 22, 95] }),
    waterImage &&
      new BitmapLayer({
        ...g,
        id: "water",
        image: waterImage,
        bounds: [0, 0, level.gridW * level.cell, level.gridH * level.cell],
        textureParameters: { minFilter: "linear", magFilter: "linear" },
      }),
    safeAreaImage &&
      new BitmapLayer({
        ...g,
        id: "safe-areas",
        image: safeAreaImage,
        bounds: [0, 0, level.gridW * level.cell, level.gridH * level.cell],
        textureParameters: { minFilter: "nearest", magFilter: "nearest" },
      }),
    fieldImage &&
      new BitmapLayer({
        ...g,
        id: "field",
        image: fieldImage,
        bounds: [0, 0, level.gridW * level.cell, level.gridH * level.cell],
        opacity: 0.75,
        textureParameters: { minFilter: "nearest", magFilter: "nearest" },
      }),
    new PolygonLayer({
      ...g,
      id: "buildings",
      data: buildings,
      pickable: true,
      getPolygon: (d: Bld) => d.polygon,
      getFillColor: [70, 62, 56, 40],
      getLineColor: [70, 62, 56, 90],
      lineWidthMinPixels: 0.5,
      stroked: true,
    }),
    picking &&
      new PolygonLayer({
        ...g,
        id: "valid",
        data: validBuildings(),
        getPolygon: (d: Bld) => d.polygon,
        getFillColor: (d: Bld) => (pickedSet.has(d.index) ? [60, 140, 255, 170] : [60, 140, 255, 45]),
        getLineColor: [40, 110, 230, 220],
        lineWidthMinPixels: 1.2,
        stroked: true,
        updateTriggers: { getFillColor: [...pickedSet].join(",") },
      }),
    new PolygonLayer({
      ...g,
      id: "garrisons",
      data: garrisonData,
      getPolygon: (d: Bld) => d.polygon,
      filled: true,
      stroked: true,
      // Green when intact, red as its HP drops, grey once overrun.
      getFillColor: (d: Bld) => garrisonColor(hp.get(d.index)!, 110),
      getLineColor: (d: Bld) => garrisonColor(hp.get(d.index)!, 255),
      lineWidthMinPixels: 2,
      updateTriggers: { getFillColor: towers, getLineColor: towers },
    }),
    new PolygonLayer({
      ...g,
      id: "buffs",
      data: buffData,
      getPolygon: (d: Bld) => d.polygon,
      filled: true,
      stroked: true,
      getFillColor: [63, 184, 176, 110],
      getLineColor: [40, 150, 143, 255],
      lineWidthMinPixels: 2,
    }),
    shelterData.length > 0 &&
      new PolygonLayer({
        ...g,
        id: "shelters",
        data: shelterData,
        getPolygon: (d: Bld) => d.polygon,
        filled: true,
        stroked: true,
        // Blue while it stands, grey once overrun.
        getFillColor: (d: Bld) => (hp.get(d.index)![0] > 0 ? [70, 120, 220, 110] : [110, 110, 110, 110]),
        getLineColor: (d: Bld) => (hp.get(d.index)![0] > 0 ? [50, 90, 200, 255] : [110, 110, 110, 255]),
        lineWidthMinPixels: 2,
        updateTriggers: { getFillColor: towers, getLineColor: towers },
      }),
    broadcastData.length > 0 &&
      new PolygonLayer({
        ...g,
        id: "broadcasts",
        data: broadcastData,
        getPolygon: (d: Bld) => d.polygon,
        filled: true,
        stroked: true,
        // Purple while it stands, grey once overrun.
        getFillColor: (d: Bld) => (hp.get(d.index)![0] > 0 ? [150, 90, 200, 110] : [110, 110, 110, 110]),
        getLineColor: (d: Bld) => (hp.get(d.index)![0] > 0 ? [120, 60, 180, 255] : [110, 110, 110, 255]),
        lineWidthMinPixels: 2,
        updateTriggers: { getFillColor: towers, getLineColor: towers },
      }),
    // Its reach from the walls, while it stands.
    broadcastData.length > 0 &&
      new PolygonLayer({
        ...g,
        id: "broadcast-reach",
        data: broadcastReach,
        getPolygon: (d: { ring: number[][] }) => d.ring,
        stroked: true,
        getFillColor: [150, 90, 200, 18],
        getLineColor: [120, 60, 180, 170],
        lineWidthMinPixels: 1.2,
      }),
    new PolygonLayer({
      ...g,
      id: "ranges",
      data: towerData,
      getPolygon: (d: { rings: number[][][] }) => d.rings,
      stroked: true,
      getFillColor: [30, 170, 90, 22],
      getLineColor: [20, 140, 70, 150],
      lineWidthMinPixels: 1.2,
    }),
    new PolygonLayer({
      ...g,
      id: "buff-ranges",
      data: buffRangeData,
      getPolygon: (d: { rings: number[][][] }) => d.rings,
      stroked: true,
      getFillColor: [63, 184, 176, 18],
      getLineColor: [40, 150, 143, 150],
      lineWidthMinPixels: 1.2,
    }),
    showHash && hashLayer(),
    junkData.length > 0 &&
      new SolidPolygonLayer({
        ...g,
        id: "quarantine",
        data: junkData,
        getPolygon: (d: Pt) => [
          [d.x - half, d.y - half],
          [d.x + half, d.y - half],
          [d.x + half, d.y + half],
          [d.x - half, d.y + half],
        ],
        // Rust-brown junk, translucent so agents inside stay visible.
        getFillColor: [150, 95, 40, 120],
      }),
    corridorData.length > 0 &&
      new SolidPolygonLayer({
        ...g,
        id: "corridors",
        data: corridorData,
        getPolygon: (d: Pt) => [
          [d.x - half, d.y - half],
          [d.x + half, d.y - half],
          [d.x + half, d.y + half],
          [d.x - half, d.y + half],
        ],
        // Safe-zone blue, translucent: people walk on it.
        getFillColor: [70, 120, 220, 90],
      }),
    new SolidPolygonLayer({
      ...g,
      id: "fences",
      data: fenceData,
      getPolygon: (d: Pt) => [
        [d.x - half, d.y - half],
        [d.x + half, d.y - half],
        [d.x + half, d.y + half],
        [d.x - half, d.y + half],
      ],
      getFillColor: (d: FenceCell) => (d.wall ? wallColor(d.hp) : fenceColor(d.hp)),
    }),
    gateData.length > 0 &&
      new SolidPolygonLayer({
        ...g,
        id: "gates",
        data: gateData,
        getPolygon: (d: Pt) => [
          [d.x - half, d.y - half],
          [d.x + half, d.y - half],
          [d.x + half, d.y + half],
          [d.x - half, d.y + half],
        ],
        getFillColor: (d: { hp: number }) => gateColor(d.hp),
      }),
    repairCover.length > 0 &&
      new PolygonLayer({
        ...g,
        id: "repair-cover",
        data: repairCover,
        getPolygon: (d: Pt) => [
          [d.x - half, d.y - half],
          [d.x + half, d.y - half],
          [d.x + half, d.y + half],
          [d.x - half, d.y + half],
        ],
        filled: false,
        stroked: true,
        // Buff teal, like the engineers' building and reach.
        getLineColor: [63, 184, 176, 230],
        lineWidthMinPixels: 1.5,
      }),
    spikeData.length > 0 &&
      new SolidPolygonLayer({
        ...g,
        id: "spikes",
        data: spikeData,
        // A lighter, narrower square than a fence cell: zombies walk over it.
        getPolygon: (d: Pt) => [
          [d.x - half * 0.6, d.y - half * 0.6],
          [d.x + half * 0.6, d.y - half * 0.6],
          [d.x + half * 0.6, d.y + half * 0.6],
          [d.x - half * 0.6, d.y + half * 0.6],
        ],
        getFillColor: [150, 100, 30, 230],
      }),
    gasData.length > 0 &&
      new ScatterplotLayer({
        ...g,
        id: "gas",
        data: gasData,
        getPosition: (d: Pt) => [d.x, d.y],
        getRadius: (d: { r: number }) => d.r,
        radiusUnits: "meters",
        stroked: true,
        getFillColor: [120, 190, 60, 70],
        getLineColor: [90, 150, 40, 200],
        lineWidthMinPixels: 1.2,
      }),
    ditchData.length > 0 &&
      new SolidPolygonLayer({
        ...g,
        id: "ditches",
        data: ditchData,
        getPolygon: (d: Pt) => [
          [d.x - half * 0.8, d.y - half * 0.8],
          [d.x + half * 0.8, d.y - half * 0.8],
          [d.x + half * 0.8, d.y + half * 0.8],
          [d.x - half * 0.8, d.y + half * 0.8],
        ],
        // Dark fuel; bright flame once a zombie has lit it.
        getFillColor: (d: { lit: boolean }) => (d.lit ? [255, 110, 20, 240] : [60, 45, 35, 220]),
      }),
    mineData.length > 0 &&
      new ScatterplotLayer({
        ...g,
        id: "mines",
        data: mineData,
        getPosition: (d: Pt) => [d.x, d.y],
        radiusUnits: "meters",
        getRadius: 1.2,
        radiusMinPixels: 3,
        stroked: true,
        getFillColor: [200, 160, 40, 255],
        getLineColor: [40, 30, 10, 255],
        lineWidthMinPixels: 1,
      }),
    inspectedCells.length > 0 &&
      new ScatterplotLayer({
        ...g,
        id: "inspected",
        data: inspectedCells,
        getPosition: (d: Pt) => [d.x, d.y],
        getRadius: level.cell,
        radiusUnits: "meters",
        getFillColor: [255, 200, 40, 150],
      }),
    new ScatterplotLayer({
      ...g,
      id: "agents",
      data: agentData(pos, col) as never,
      updateTriggers: { getPosition: frameId, getFillColor: lastSeq },
      radiusUnits: "meters",
      getRadius: 0.8,
      radiusMinPixels: 1.8,
      // A dark rim keeps the dots readable on the light street map.
      stroked: true,
      getLineColor: [20, 20, 24, 170],
      lineWidthUnits: "pixels",
      getLineWidth: 0.6,
      parameters: { depthCompare: "always" },
    }),
    lures.length > 0 &&
      new ScatterplotLayer({
        ...g,
        id: "lures",
        data: lureData(),
        getPosition: (d: Pt) => [d.x, d.y],
        getRadius: (d: { r: number }) => d.r,
        radiusUnits: "meters",
        stroked: true,
        getFillColor: [224, 178, 60, 18],
        getLineColor: [224, 178, 60, 170],
        lineWidthMinPixels: 1.2,
      }),
    lures.length > 0 &&
      new ScatterplotLayer({
        ...g,
        id: "lure-points",
        data: lureData(),
        getPosition: (d: Pt) => [d.x, d.y],
        radiusUnits: "meters",
        getRadius: 2.5,
        radiusMinPixels: 4,
        stroked: true,
        getFillColor: [240, 190, 60, 255],
        getLineColor: [90, 60, 10, 255],
        lineWidthMinPixels: 1.5,
      }),
    unitData.length > 0 &&
      new ScatterplotLayer({
        ...g,
        id: "units",
        data: unitData,
        getPosition: (d: Pt) => [d.x, d.y],
        radiusUnits: "meters",
        getRadius: 2.5,
        radiusMinPixels: 4,
        stroked: true,
        getFillColor: [40, 200, 110, 255],
        getLineColor: [10, 60, 30, 255],
        lineWidthMinPixels: 1.5,
      }),
    shelterData.length > 0 &&
      new TextLayer({
        ...g,
        id: "occupancy",
        data: shelterData,
        getPosition: (d: Bld) => [d.x, d.y],
        getText: (d: Bld) => occupancyText(occupancy.get(d.index)!),
        getSize: 13,
        getColor: [20, 40, 90, 255],
        background: true,
        getBackgroundColor: [255, 255, 255, 210],
        backgroundPadding: [3, 1],
        fontWeight: "bold",
        updateTriggers: { getText: towers },
      }),
    sel?.draft &&
      new PathLayer({
        ...g,
        id: "draft",
        data: [isFence(sel) ? fencePreview(sel) : sel.draft],
        getPath: (d: number[][]) => d as [number, number][],
        getColor: sel.draftInfo?.error || draftOver() ? [230, 40, 40, 255] : [40, 40, 48, 230],
        getWidth: level.cell,
        widthUnits: "meters",
        widthMinPixels: isFence(sel) ? 3 : 2,
      }),
    sel &&
      sel.gates.length > 0 &&
      new ScatterplotLayer({
        ...g,
        id: "gate-picks",
        data: sel.gates,
        getPosition: (d: number[]) => [d[0], d[1]],
        radiusUnits: "pixels",
        getRadius: 5,
        stroked: true,
        getFillColor: gateColor(1),
        getLineColor: [40, 40, 48, 255],
        lineWidthMinPixels: 2,
      }),
    sel &&
      isFence(sel) &&
      sel.draft &&
      new ScatterplotLayer({
        ...g,
        id: "draft-corners",
        data: sel.draft,
        getPosition: (d: number[]) => [d[0], d[1]],
        radiusUnits: "pixels",
        getRadius: 5,
        stroked: true,
        getFillColor: [255, 255, 255, 255],
        getLineColor: draftOver() || sel.draftInfo?.error ? [230, 40, 40, 255] : [40, 40, 48, 255],
        lineWidthMinPixels: 2,
      }),
    reach?.outlines.length &&
      new PolygonLayer({
        ...g,
        id: "reach",
        // A garrison, broadcast, buff or engineer card over a building: its reach from the walls, then the dead zone (darkened).
        data: reach.outlines,
        getPolygon: (d: number[][]) => d,
        stroked: true,
        getFillColor: (d: number[][]) => (d === reach.outlines[0] ? [...reach.rgb, 40] : [16, 18, 22, 110]),
        getLineColor: [...reach.rgb, 230],
        lineWidthMinPixels: 1.5,
      }),
    reach &&
      !reach.outlines.length &&
      new ScatterplotLayer({
        ...g,
        id: "reach",
        // The reach, then the dead zone inside it (darkened: no shot lands there).
        data: reach.deadZone > 0 ? [reach.radius, reach.deadZone] : [reach.radius],
        getPosition: () => [reach.at[0], reach.at[1]],
        getRadius: (r: number) => r,
        radiusUnits: "meters",
        stroked: true,
        getFillColor: (r: number) => (r === reach.radius ? [...reach.rgb, 40] : [16, 18, 22, 110]),
        getLineColor: [...reach.rgb, 230],
        lineWidthMinPixels: 1.5,
        updateTriggers: { getPosition: reach.at.join(","), getFillColor: reach.radius },
      }),
  ].filter(Boolean);
  drawn = {
    layers: (layers as { id: string }[]).map((l) => l.id),
    fogRadius: fogRadii(),
    agents: n,
    reach: reach && { at: reach.at, radius: reach.radius, deadZone: reach.deadZone, outlines: reach.outlines },
    ranges: towerData,
    broadcastRanges: broadcastReach.map((d) => ({ building: d.index, ring: d.ring })),
    buffs: buffData.map((b) => b.index),
    buffRanges: buffRangeData.map((b) => ({ building: b.index, rings: b.rings })),
    repairCover: { placed: repairedData.length, preview: repairPreview.length },
    ditchesBurning: ditchData.filter((d) => d.lit).length,
    occupancy: Object.fromEntries(shelterData.map((b) => [b.index, occupancyText(occupancy.get(b.index)!)])),
    safeAreaCells: safeAreaImage ? safeAreaCells.length : 0,
    wallCells: fenceData.filter((f) => f.wall).length,
    wallGateCells: gateData.filter((f) => f.wall).length,
    gateCells: gateData.length,
    slowLines: [1, 2, 3].map((t) => slowLines.filter((l) => l.type === t).length) as [number, number, number],
  };
  overlay.setProps({ layers: layers as never });
}
// What the last frame drew (the test hook reads it).
let drawn: Drawn = { layers: [], fogRadius: { revealed: 0, next: 0 }, agents: 0, reach: null, ranges: [], broadcastRanges: [], buffs: [], buffRanges: [], repairCover: { placed: 0, preview: 0 }, ditchesBurning: 0, occupancy: {}, safeAreaCells: 0, wallCells: 0, wallGateCells: 0, gateCells: 0, slowLines: [0, 0, 0] };

// Kind colours of the targeting ring (style.css's `--kc` for .hcard).
const KIND_RGB: Record<CardKind, [number, number, number]> = {
  fortification: [0x86, 0xa3, 0xbb],
  armament: [0xa9, 0xbb, 0x5c],
  buff: [0x3f, 0xb8, 0xb0],
  tactical: [0xea, 0x6a, 0x43],
  troop: [0x28, 0xc8, 0x6e],
  trap: [0xc9, 0xa0, 0x4a],
  lure: [0xe0, 0xb2, 0x3c],
  logistics: [0xb0, 0x8c, 0xd8],
};
/** The selected card's reach around the pointer (a preview: nothing is sent),
 *  or null: no card, a fence (drawn corner by corner), no pointer on the map,
 *  or a replay (read-only: nothing is targeted). A building card over a
 *  building: the range that building's band gives it (the core's rule),
 *  and for a garrison, broadcast station, garrison buff or engineer corps its
 *  reach from the walls (`outlines`, else a circle). */
function targetingRing(): { at: number[]; radius: number; deadZone: number; outlines: number[][][]; rgb: [number, number, number] } | null {
  if (!sel?.hover || isFence(sel) || !inGame() || replay) return null;
  const def = CARDS.get(sel.card.card);
  const r = def && cardFace(def).reach;
  if (!r) return null;
  const b = sel.card.target === "buildings" ? buildings[sel.hoverBuilding] : undefined;
  const radius = r.radius * (b?.scale ?? 1);
  const outlines = b && ["garrison", "broadcast", "garrison_buff", "repair"].includes(def.effect.type) ? reachRings(b.polygon, radius, r.deadZone) : [];
  return { at: sel.hover, radius, deadZone: r.deadZone, outlines, rgb: KIND_RGB[def.kind] };
}

/** A garrison's, broadcast station's, buff's or engineers' reach on the map: its building
 *  grown by the range, then by the dead zone if it has one. */
function reachRings(polygon: number[][], range: number, deadZone: number): number[][][] {
  return deadZone > 0 ? [offsetOutline(polygon, range), offsetOutline(polygon, deadZone)] : [offsetOutline(polygon, range)];
}

function draftOver(): boolean {
  if (!sel?.draftInfo || sel.draftInfo.length === null) return false;
  const limit = fenceLengthOf(sel.card.card);
  return !!limit && sel.draftInfo.length > limit;
}

function inspectedFenceCells(): Pt[] {
  if (!inspected || !level) return [];
  const s = structures.find((x) => x.id === inspected!.id);
  if (!s) return [];
  const w = level.gridW;
  const c = level.cell;
  if (s.kind.type === "fence" || s.kind.type === "quarantine" || s.kind.type === "corridor") return s.kind.cells.map((i) => ({ x: ((i % w) + 0.5) * c, y: (Math.floor(i / w) + 0.5) * c }));
  return structureBuildings(s).map((b) => buildings[b]).filter(Boolean).map((b) => ({ x: b.x, y: b.y }));
}

let hashLines: { s: number[]; t: number[] }[] = [];
function hashLayer() {
  if (!level) return null;
  if (hashLines.length === 0) {
    const [hw, hh, b] = level.hashDims;
    for (let x = 0; x <= hw; x++) hashLines.push({ s: [x * b, 0], t: [x * b, hh * b] });
    for (let y = 0; y <= hh; y++) hashLines.push({ s: [0, y * b], t: [hw * b, y * b] });
  }
  return new LineLayer({
    ...geoProps,
    id: "hash",
    data: hashLines,
    getSourcePosition: (d: { s: number[] }) => d.s as [number, number],
    getTargetPosition: (d: { t: number[] }) => d.t as [number, number],
    getColor: [0, 0, 0, 40],
    getWidth: 1,
  });
}

// ---------------------------------------------------------------- worker messages
worker.onmessage = (ev: MessageEvent<FromWorkerTagged>) => {
  const m = ev.data;
  if (testTap?.(m)) return;
  // Replies resolve whatever is waiting, even after "← Map".
  if (m.type === "action") {
    pendingActions.get(m.id)?.(m.error);
    pendingActions.delete(m.id);
    return;
  }
  if (m.type === "query") {
    const p = pendingQueries.get(m.id);
    pendingQueries.delete(m.id);
    if ("aborted" in m) p?.fail(new Error(ABORTED));
    else p?.ok(m.result);
    return;
  }
  if (m.type === "record") {
    const p = pendingRecords.get(m.id);
    pendingRecords.delete(m.id);
    if ("aborted" in m) p?.fail(new Error(ABORTED));
    else p?.ok(m.json);
    return;
  }
  if (document.body.dataset.screen !== "game") return; // late messages after "← Map"
  // The old match's messages still queued after a `stop` (a new match, a
  // new seed, another level): never the match on screen's.
  if (liveMatch === 0 || m.match !== liveMatch) return;
  switch (m.type) {
    case "ready": {
      if (!replay) profileUi.tracker.onReady();
      level = m.level;
      shared = m.shared;
      posBufs = [new Float32Array(level.capacity * 2), new Float32Array(level.capacity * 2)];
      colBufs = [new Uint8Array(level.capacity * 4), new Uint8Array(level.capacity * 4)];
      lastSeq = -1;
      n = 0;
      fbPrev = fbCur = null;
      hashLines = [];
      fieldImage = null;
      waterImage = safeAreaImage = null;
      slowLines = [];
      safeAreaCells = new Uint32Array(0);
      fogCache = null;
      pdCache = { t: null, f: null, s: null, garrisonData: [], buffData: [], shelterData: [], broadcastData: [], hp: new Map(), occupancy: new Map(), towerData: [], unitData: [], fenceData: [], gateData: [], repairedData: [], junkData: [], corridorData: [] };
      $("fallback").hidden = !!shared;
      $("result").hidden = true;
      shownResult = null;
      updateGeoProps();
      $("loading").hidden = true;
      break;
    }
    case "geometry":
      setGeometry(m.geometry);
      break;
    case "frame":
      fbPrev = fbCur;
      fbCur = { pos: m.pos, render: m.render, time: m.time, count: m.count };
      fbSeq++;
      break;
    case "status": {
      const prev = status;
      status = m.status;
      perf = m.perf;
      if (!fitted || (prev && prev.wave !== status.wave)) {
        fitView(fitted);
        fitted = true;
      }
      // A retry or a restart (even one that stays in prep) is a new prep:
      // structure ids may be reused, the hand is new.
      const reset = !!prev && (prev.retries !== status.retries || prev.restarts !== status.restarts);
      if (prev?.phase !== status.phase || reset) {
        onPhaseChange(reset);
        renderHand(); // the badges on unplayable cards follow the phase
      }
      if (!replay) profileUi.tracker.onStatus(status); // first blood
      updateControls();
      updateHud();
      break;
    }
    case "state":
      hand = m.hand;
      structures = m.structures;
      buffs = m.buffs;
      results = m.results;
      attempts = m.attempts;
      if (sel) {
        // The card at the selected position changed (played, retried,
        // redrawn): the selection was for another card, drop it.
        const c = hand[sel.handIndex];
        if (!c || c.card !== sel.card.card) clearSelection();
        else {
          // What it chooses among changed: start the choice over.
          if (c.choices.join() !== sel.card.choices.join()) [sel.order, sel.pick] = [c.choices.map((_, j) => j), null];
          sel.card = c;
          updateTargeting();
        }
      }
      renderHand();
      void refreshInspect();
      updateControls();
      break;
    case "placements":
      towers = m.towers;
      fences = m.fences;
      spikeData = points(m.spikes);
      mineData = points(m.mines);
      gasData = Array.from({ length: m.gas.length / 3 }, (_, i) => ({ x: m.gas[3 * i], y: m.gas[3 * i + 1], r: m.gas[3 * i + 2] }));
      ditchData = Array.from({ length: m.ditches.length / 3 }, (_, i) => ({ x: m.ditches[3 * i], y: m.ditches[3 * i + 1], lit: m.ditches[3 * i + 2] > 0 }));
      lures = m.lures;
      if (level && !sameCells(m.safeAreas, safeAreaCells)) {
        safeAreaCells = m.safeAreas;
        safeAreaImage = buildCellImage(safeAreaCells, level.gridW, level.gridH, SAFE_AREA_RGBA);
      }
      // Fence damage changes the inspected fence's repair cost and refund.
      void refreshInspect();
      break;
    case "error":
      if (m.fatal) prepError(translate(m.fatal === "replay" ? "error.replayStart" : "error.buildMatch", { error: m.message }));
      else toast(m.message);
      break;
    case "map":
      session?.onWorker(m);
      if (m.refused.length) toast(translate("error.mapRefused", { n: m.refused.length }));
      break;
    case "field":
      fieldImage = buildFieldImage(m.data, m.w, m.h);
      break;
    case "replay":
      if (replay) replayUi.onProgress(m);
      break;
  }
};

function sameCells(a: Uint32Array, b: Uint32Array): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

/** Fenced safe zones: a translucent green wash. */
const SAFE_AREA_RGBA = [70, 170, 100, 90];

/** One pixel per grid cell, `cells` in `rgba` (water: blue), the rest transparent. */
function buildCellImage(cells: Uint32Array, w: number, h: number, rgba: number[]): HTMLCanvasElement | null {
  if (!cells.length) return null;
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  const ctx = c.getContext("2d")!;
  const img = ctx.createImageData(w, h);
  for (const i of cells) {
    const o = ((h - 1 - Math.floor(i / w)) * w + (i % w)) * 4; // canvas row 0 = top = highest y
    img.data.set(rgba, o);
  }
  ctx.putImageData(img, 0, 0);
  return c;
}

/** Tree rows are dashed: 3 m on, 2 m off along the line. */
function dashes(path: [number, number][]): [number, number][][] {
  const out: [number, number][][] = [];
  const [on, period] = [3, 5];
  let t = 0; // distance along the line at the segment start
  for (let k = 0; k + 1 < path.length; k++) {
    const [[ax, ay], [bx, by]] = [path[k], path[k + 1]];
    const len = Math.hypot(bx - ax, by - ay);
    const at = (d: number): [number, number] => [ax + ((bx - ax) * d) / len, ay + ((by - ay) * d) / len];
    for (let d = -(t % period); d < len; d += period) {
      const [d0, d1] = [Math.max(0, d), Math.min(len, d + on)];
      if (d1 > d0) out.push([at(d0), at(d1)]);
    }
    t += len;
  }
  return out;
}

/** WasmMatch.slow_lines' flat form as drawn pieces. */
function parseSlowLines(raw: Float32Array): SlowLine[] {
  const out: SlowLine[] = [];
  for (let i = 0; i < raw.length; ) {
    const [type, n] = [raw[i], raw[i + 1]];
    const path: [number, number][] = [];
    for (let k = 0; k < n; k++) path.push([raw[i + 2 + 2 * k], raw[i + 3 + 2 * k]]);
    i += 2 + 2 * n;
    for (const p of type === 3 ? dashes(path) : [path]) out.push({ type, path: p });
  }
  return out;
}

function setGeometry(g: Geometry) {
  waterImage = level ? buildCellImage(g.waterCells, level.gridW, level.gridH, [58, 110, 165, 200]) : null;
  slowLines = parseSlowLines(g.slowLines);
  buildings = [];
  const o = g.buildingOffsets;
  const c = g.buildingCoords;
  const info = g.buildingInfo;
  for (let b = 0; b + 1 < o.length; b++) {
    const poly: number[][] = [];
    for (let k = o[b]; k < o[b + 1]; k++) poly.push([c[2 * k], c[2 * k + 1]]);
    const j = 8 * b;
    buildings.push({ polygon: poly, index: b, x: info[j], y: info[j + 1], area: info[j + 2], floors: info[j + 3], cells: info[j + 4], wave: info[j + 5], band: info[j + 6], scale: info[j + 7] });
  }
  pdCache.t = null;
}

// ---------------------------------------------------------------- UI
function toast(msg: string) {
  const t = $("toast");
  lastToast = msg;
  t.textContent = msg;
  t.hidden = false;
  clearTimeout((t as unknown as { _h: number })._h);
  (t as unknown as { _h: number })._h = window.setTimeout(() => (t.hidden = true), 3200);
}

/** The seed input's "New match" (Enter or the button): asks first when it
 *  would throw away any progress (only a pristine wave-1 prep is replaced
 *  without asking). */
function requestNewMatch() {
  // Nothing to play on yet (a streamed map before its first blocks are in).
  if (!currentLevelJson && !session?.ready) return;
  const seed = parseSeed(($("seed") as HTMLInputElement).value);
  if (seed === null) {
    toast(translate("match.badSeed"));
    return;
  }
  const s = status;
  const progress = !!s && (s.wave > 1 || s.retries > 0 || s.restarts > 0 || structures.length > 0 || s.phase !== "prep");
  // On the server the match's seed is the one it issues, not the typed one.
  const issued = !!profileUi.profile && "issueMatch" in profileUi.profile;
  if ((progress || shownResult !== null) && !confirm(issued ? translate("match.confirmNew") : translate("match.confirmNewSeed", { seed }))) return;
  void newMatch();
}

/** A new match on the current level (the seed input's seed, or the
 *  server's when it issues the match; the profile's active deck and
 *  difficulty tier). */
async function newMatch() {
  // Nothing to play on yet (a streamed map before its first blocks are in).
  if (!currentLevelJson && !session?.ready) return;
  let seed = parseSeed(($("seed") as HTMLInputElement).value);
  if (seed === null) {
    toast(translate("match.badSeed"));
    return;
  }
  // The match on screen is left: claimed now if it made progress (its
  // record is asked for before the worker gets the new init).
  profileUi.tracker.abandon();
  // Stop the old match now: the setup waits for the profile, and the old
  // match must not keep posting its state meanwhile.
  send({ type: "stop" });
  liveMatch = 0; // the old match's queued status, state… are dropped from now on
  const gen = ++matchGen;
  matchSeed = seed;
  ($("seed") as HTMLInputElement).value = seed;
  prepStatus(translate("match.preparing"));
  status = null;
  hand = [];
  structures = [];
  results = [];
  attempts = [];
  towers = new Float32Array(0);
  fences = new Float32Array(0);
  spikeData = mineData = [];
  gasData = [];
  ditchData = [];
  lures = new Float32Array(0);
  buildings = [];
  waterImage = safeAreaImage = null;
  slowLines = [];
  safeAreaCells = new Uint32Array(0);
  inspected = null;
  keepPending = null;
  clearSelection();
  updateControls();
  session?.gate.cancel();
  const s = session;
  // The active deck (refused if illegal) and the tier's population multiplier.
  const setup = await profileUi.matchSetup(s ? { center: { lat: s.shell.center_lat, lon: s.shell.center_lon } } : { level: currentLevelName });
  if (gen !== matchGen || s !== session || !inGame()) return; // left or replaced meanwhile
  if (!setup.ok) {
    prepError(setup.message);
    return;
  }
  if (setup.issued) {
    s?.matchIssued();
    seed = matchSeed = setup.issued.seed;
    ($("seed") as HTMLInputElement).value = seed;
  }
  // A streamed map: the chunks loaded so far, then each later one as it arrives.
  const map: MatchMap = s ? s.matchMap((chunk) => session === s && send({ type: "chunk", chunk })) : { level: currentLevelJson };
  liveMatch = gen;
  send({ type: "init", match: gen, map, setup: { seed, ...setup.setup }, test: TEST_MODE });
  profileUi.startMatch(setup, matchPlace(), seed, !!s);
}

// ---------------------------------------------------------------- screens
function prepStatus(msg: string) {
  $("loading").hidden = false;
  $("prep-spin").hidden = false;
  $("prep-actions").hidden = true;
  $("prep-msg").textContent = msg;
}

function prepError(msg: string) {
  $("loading").hidden = false;
  $("prep-spin").hidden = true;
  $("prep-actions").hidden = false;
  $("prep-msg").textContent = msg;
}

const placeKey = (p: Place) => p.presetUrl ?? `${p.lat.toFixed(5)},${p.lon.toFixed(5)}`;

async function enterGame(place: Place) {
  profileUi.tracker.abandon(); // a match still on screen is left
  matchGen++;
  liveMatch = 0;
  leaveReplay();
  document.body.dataset.screen = "game";
  explore.setActive(false);
  overlay.setProps({ layers: [] });
  setGeo(place.lat, place.lon);
  currentPlace = place;
  $("place").textContent = place.name;
  $("place").title = place.name;
  $("result").hidden = true;
  hud.showMenu(false);
  level = null;
  status = null;
  fitted = false;
  fitView();
  updateControls();
  prepAbort?.abort();
  session?.abort();
  session = null;
  currentLevelJson = "";
  const abort = new AbortController();
  prepAbort = abort;
  if (!place.presetUrl) return enterStreamed(place, abort);
  try {
    let json = levelCache.get(placeKey(place));
    if (!json) {
      prepStatus(translate("match.loadingLevel"));
      json = await (await fetch(place.presetUrl!, { signal: abort.signal })).text();
      levelCache.set(placeKey(place), json);
    }
    if (abort.signal.aborted) return;
    const meta = JSON.parse(json) as { name: string; radius_m: number; center_lat: number; center_lon: number; buildings: unknown[] };
    setGeo(meta.center_lat, meta.center_lon);
    $("place").title = translate("match.placeLevel", { place: place.name, buildings: meta.buildings.length, radius: String(meta.radius_m) });
    currentLevelJson = json;
    currentLevelName = meta.name;
    void newMatch();
  } catch (e) {
    if (abort.signal.aborted) return;
    prepError(e instanceof Error ? e.message : String(e));
  }
}

/** A built-in level's pack (fetched once). */
async function levelJson(place: Place): Promise<string> {
  let json = levelCache.get(placeKey(place));
  if (!json) {
    json = await (await fetch(place.presetUrl!)).text();
    levelCache.set(placeKey(place), json);
  }
  return json;
}

/** The replay viewer: the game view on the record's map, the worker
 *  replaying the record (read-only). No profile call: the match tracker
 *  never sees a replay. */
function enterReplay(src: ReplaySource) {
  matchGen++;
  const gen = matchGen;
  prepAbort?.abort();
  session?.abort();
  session = null;
  currentLevelJson = "";
  replay = src;
  document.body.dataset.screen = "game";
  document.body.dataset.replay = "1";
  explore.setActive(false);
  overlay.setProps({ layers: [] });
  const sh = src.record.map.shell;
  setGeo(sh.center_lat, sh.center_lon);
  currentPlace = { name: translate("replay.place", { title: src.title }), lat: sh.center_lat, lon: sh.center_lon };
  $("place").textContent = currentPlace.name;
  $("place").title = translate("replay.placeTip", { title: src.title, seed: src.record.setup.seed });
  matchSeed = src.record.setup.seed;
  $("result").hidden = true;
  hud.showMenu(false);
  shownResult = null;
  level = null;
  status = null;
  hand = [];
  structures = [];
  results = [];
  attempts = [];
  towers = new Float32Array(0);
  fences = new Float32Array(0);
  spikeData = mineData = [];
  gasData = [];
  ditchData = [];
  lures = new Float32Array(0);
  buildings = [];
  waterImage = safeAreaImage = null;
  slowLines = [];
  safeAreaCells = new Uint32Array(0);
  inspected = null;
  clearSelection();
  fitted = false;
  fitView();
  updateControls();
  prepStatus(translate("setup.preparingReplay"));
  liveMatch = gen;
  send({ type: "init", match: gen, map: src.map, setup: { seed: src.record.setup.seed }, test: TEST_MODE, replay: { record: src.recordJson } });
  replayUi.begin(src);
}

/** Back from a replay to the normal game UI. */
function leaveReplay() {
  if (!replay) return;
  replay = null;
  delete document.body.dataset.replay;
  replayUi.end();
}

/** A picked place: its map streams in blocks (waves 1–2 first, then the
 *  rest in the background, closest ring first), cached in IndexedDB. */
async function enterStreamed(place: Place, abort: AbortController) {
  let s: MapSession | null = null;
  try {
    // The server's profile brings its shared map cache.
    await profileUi.ready;
    const p = profileUi.profile;
    const profile = p && "lookupBlocks" in p ? p : undefined;
    s = await MapSession.open(place.lat, place.lon, { profile, ...(TEST_MODE ? { backoffMs: TEST_BACKOFF_MS, requestTimeoutMs: TEST_TIME_LIMIT_MS, batchBudgetMs: TEST_TIME_LIMIT_MS } : {}) });
    if (abort.signal.aborted) return s.abort();
    session = s;
    setGeo(s.shell.center_lat, s.shell.center_lon);
    await s.start((loaded, needed) => {
      if (session === s) prepStatus(translate("match.downloading", { loaded, needed }));
    });
    if (session !== s) return;
    $("place").title = translate("match.placeStreamed", { place: place.name, radius: String(s.shell.radius_m), secs: formatNumber(s.firstLoadMs / 1000, { minimumFractionDigits: 1, maximumFractionDigits: 1 }) });
    void newMatch();
  } catch (e) {
    if (abort.signal.aborted || (s && session !== s)) return;
    s?.abort();
    session = null;
    prepError(e instanceof Error ? e.message : String(e));
  }
}

function backToMap() {
  // Leaving claims the match if it made progress: its record is asked
  // for before the worker's stop.
  profileUi.tracker.abandon();
  matchGen++;
  prepAbort?.abort();
  session?.abort();
  session = null;
  send({ type: "stop" });
  liveMatch = 0;
  level = null;
  status = null;
  hand = [];
  currentLevelJson = "";
  $("result").hidden = true;
  clearSelection();
  inspected = null;
  updateInspect();
  renderHand();
  leaveReplay();
  document.body.dataset.screen = "explore";
  overlay.setProps({ layers: [] });
  explore.setActive(true);
}

// The HUD and match controls' DOM (ui/hud.ts): fed the match status,
// reports the control clicks.
const hud = new MatchHud({
  start: () => void waveAct({ type: phase() === "wave_won" ? "next_wave" : "start_wave" }),
  // The worker flips its own pause: `perf` only updates on the next status, so
  // two presses before it arrives would both send the same stale value.
  pause: () => send({ type: "pause_toggle" }),
  speed: (speed) => send({ type: "speed", speed }),
  retry: () => resetAct({ type: "retry_wave" }),
  restart: () => resetAct({ type: "restart_match" }),
  mulligan: () => {
    clearSelection();
    void phaseAct({ type: "mulligan" });
  },
}, NUMBERS);

function updateControls() {
  const district = session?.gate.waiting != null;
  hud.renderControls({
    phase: phase(),
    perf,
    busy: phaseBusy,
    districtWaiting: district,
    mulliganCost: status?.mulligan_cost ?? null,
    mulliganAvailable: !!status?.mulligan_available,
  });
  // The result panel's buttons.
  for (const id of ["r-next", "r-retry", "r-restart"]) ($(id) as HTMLButtonElement).disabled = phaseBusy;
  ($("r-next") as HTMLButtonElement).disabled = phaseBusy || district;
  updateInspect();
}

function updateHud() {
  if (!status) return;
  // A fence being placed holds its cost back (given back on Cancel).
  hud.renderHud({ status, perf, held: sel && isFence(sel) ? sel.card.cost : null });
}

// ---------------------------------------------------------------- results
let shownResult: string | null = null;

/** The phase changed, or a retry or restart opened a new prep (`reset`). */
function onPhaseChange(reset = false) {
  const p = phase();
  // A district wait belongs to the screen it was asked from (a retry or a
  // restart from the result panel ends it).
  session?.gate.cancel();
  // A selection belongs to one phase: the card's rules, the hint and the
  // hand all change with it.
  if (sel) clearSelection();
  // Structure ids are reused after a restart, and a retry puts the
  // structures back: an open inspect panel would show another structure.
  if (reset) closeInspect();
  else void refreshInspect();
  // A replay shows no result panel (its buttons would act) and never
  // reaches the profile: the replay panel shows the checks.
  if (replay) return;
  // The worker sends the state (hand, results) before the status that
  // changed the phase, so the results are already here.
  if (p === "wave_won" || p === "wave_lost" || p === "match_won") showResult(p);
  else {
    $("result").hidden = true;
    shownResult = null;
  }
  // The profile: a won wave is a wave victory, wave 8 won claims the match
  // (its payout goes into the match panel).
  profileUi.onResult(shownResult);
  if (status) profileUi.tracker.onPhase(status, results);
}

function showResult(kind: string) {
  if (!status) return;
  const s = status;
  const r = results[results.length - 1];
  const stats = $("r-stats");
  stats.replaceChildren();
  const row = (k: Key, v: string) => {
    const dt = document.createElement("dt");
    dt.textContent = translate(k);
    const dd = document.createElement("dd");
    dd.textContent = v;
    stats.append(dt, dd);
  };
  const pct = (a: number, b: number) => (b > 0 ? formatPercent((100 * a) / b, 1) : "–");
  const table = $("r-waves") as HTMLTableElement;
  table.hidden = true;
  if (kind === "match_won") {
    $("r-title").textContent = translate("match.result.matchWon", { n: s.waves });
    $("r-sub").textContent = s.retries === 0 ? translate("match.result.noRetry") : translate("match.result.retries", { n: s.retries });
    const last = results[results.length - 1];
    row("match.result.saved", last ? translate("match.result.savedOf", { n: last.end_civilians, pct: pct(last.end_civilians, last.start_civilians), wave: last.wave }) : "–");
    row("match.result.killed", formatNumber(results.reduce((a, w) => a + w.zombies_killed, 0)));
    row("match.result.retriesRow", formatNumber(s.retries));
    row("match.result.attempts", formatNumber(attempts.length));
    row("match.result.gameTime", fmtTime(results.reduce((a, w) => a + w.ticks, 0)));
    table.replaceChildren();
    const head = table.insertRow();
    for (const h of [translate("match.result.colWave"), translate("match.result.colStart"), translate("match.result.colSaved"), "%", translate("match.result.colKilled")]) {
      const th = document.createElement("th");
      th.textContent = h;
      head.appendChild(th);
    }
    for (const w of results) {
      const tr = table.insertRow();
      for (const v of [String(w.wave), formatNumber(w.start_civilians), formatNumber(w.end_civilians), pct(w.end_civilians, w.start_civilians), formatNumber(w.zombies_killed)]) tr.insertCell().textContent = v;
    }
    table.hidden = false;
  } else {
    const won = kind === "wave_won";
    $("r-title").textContent = translate(won ? "match.result.waveHeld" : "match.result.waveLost", { wave: s.wave });
    $("r-sub").textContent = translate(won ? "match.result.heldSub" : "match.result.lostSub");
    if (r) {
      row("match.result.outcome", translate(won ? "match.result.won" : "match.result.lost"));
      row("match.result.savedRow", translate("match.result.savedOfStart", { end: r.end_civilians, start: r.start_civilians, pct: pct(r.end_civilians, r.start_civilians) }));
      row("match.result.killed", formatNumber(r.zombies_killed));
      row("match.result.supply", won ? `+${formatNumber(r.supply_earned)}` : formatNumber(0));
      row("match.result.time", fmtTime(r.ticks));
    }
  }
  $("result").dataset.kind = kind;
  ($("r-next") as HTMLButtonElement).hidden = kind !== "wave_won";
  ($("r-retry") as HTMLButtonElement).hidden = kind === "match_won";
  ($("r-download") as HTMLButtonElement).hidden = kind !== "match_won";
  ($("r-download-map") as HTMLButtonElement).hidden = kind !== "match_won" || !session;
  ($("r-map") as HTMLButtonElement).hidden = kind !== "match_won";
  $("r-retry").classList.toggle("primary", kind === "wave_lost");
  $("result").hidden = false;
  shownResult = kind;
}

function saveJson(json: string, kind: string) {
  const blob = new Blob([json], { type: "application/json" });
  const a = document.createElement("a");
  // The file name says the district and city (admin names), never the
  // display label (a searched address names a street and a number).
  const adm = currentPlace?.admin;
  const label = adm && (adm.district || adm.city) ? placeLabel(adm.district, adm.city) : "match";
  const place = label.normalize("NFKD").replace(/[^\w]+/g, "-").replace(/^-|-$/g, "").toLowerCase();
  a.href = URL.createObjectURL(blob);
  a.download = `zombie-td-${kind}-${place}-seed${matchSeed}.json`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

async function downloadRecord() {
  saveJson(await fetchRecord(), "run");
}

/** The streamed map of this run (shell + the record's blocks): verify with
 *  `sim-headless verify run.json --chunks map.json --shell map.json`. */
async function mapBundleJson(): Promise<string> {
  const s = session;
  if (!s) throw new Error("not a streamed match");
  return s.bundle(await fetchRecord());
}
async function downloadMap() {
  saveJson(await mapBundleJson(), "map");
}

// ---------------------------------------------------------------- wiring
$("back").addEventListener("click", backToMap);
$("prep-back").addEventListener("click", backToMap);
$("r-map").addEventListener("click", backToMap);
$("prep-retry").addEventListener("click", () => (replay ? enterReplay(replay) : currentPlace && enterGame(currentPlace)));
// The seed only commits on Enter or New match (a blur alone does nothing).
$("seed").addEventListener("keydown", (e) => {
  if ((e as KeyboardEvent).key === "Enter") requestNewMatch();
});
$("new-match").addEventListener("click", requestNewMatch);
/** Retry and restart drop the selection and the inspect panel at once. */
function resetAct(action: Action) {
  clearSelection();
  closeInspect();
  void phaseAct(action);
}
$("sel-place").addEventListener("click", () => {
  const s = sel;
  if (s && isFence(s)) fenceQueue(s, () => confirmFence(s));
  else void playSelection();
});
$("sel-choices").addEventListener("click", (e) => {
  const b = (e.target as HTMLElement).closest("button");
  if (!sel || !b || sel.busy) return;
  if (b.dataset.up) {
    const i = Number(b.dataset.up);
    [sel.order[i - 1], sel.order[i]] = [sel.order[i], sel.order[i - 1]];
  } else if (b.dataset.pick) sel.pick = Number(b.dataset.pick);
  updateTargeting();
});
$("sel-cancel").addEventListener("click", () => {
  // A play on its way can't be called back: Cancel waits for its answer.
  if (!sel?.busy) clearSelection();
});
$("i-repair").addEventListener("click", () => inspected && void uiAct({ type: "repair", fence_id: inspected.id }).then(closeInspect));
$("i-pull").addEventListener("click", () => inspected && void uiAct({ type: "pull_down", placement_id: inspected.id }).then(closeInspect));
$("i-close").addEventListener("click", closeInspect);
$("r-next").addEventListener("click", () => void waveAct({ type: "next_wave" }));
$("d-retry").addEventListener("click", () => session?.gate.retry());
$("r-retry").addEventListener("click", () => resetAct({ type: "retry_wave" }));
$("r-restart").addEventListener("click", () => resetAct({ type: "restart_match" }));
$("r-download").addEventListener("click", () => void downloadRecord());
$("r-download-map").addEventListener("click", () => void downloadMap());
$("r-close").addEventListener("click", () => ($("result").hidden = true));
$("fit").addEventListener("click", () => fitView());
for (const k of ["none", "chase", "flee"] as const) {
  $(`field-${k}`).addEventListener("click", () => {
    fieldKind = k;
    for (const j of ["none", "chase", "flee"]) $(`field-${j}`).classList.toggle("on", j === k);
    fieldImage = null;
    if (k !== "none") send({ type: "field", kind: k });
  });
}
$("hash-toggle").addEventListener("change", (e) => (showHash = (e.target as HTMLInputElement).checked));
// The debug panel: hidden by default, opened by ?debug=1 or toggled with D.
$("debug").hidden = new URLSearchParams(location.search).get("debug") !== "1";
window.addEventListener("keydown", (e) => {
  const t = e.target as HTMLElement;
  if (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT") return;
  if (e.key === "Backspace" && sel && isFence(sel)) {
    e.preventDefault();
    const s = sel;
    fenceQueue(s, () => removeFenceCorner(s));
    return;
  }
  if (e.key === "Enter" && sel && isFence(sel) && !t.closest("button, #hand")) {
    e.preventDefault();
    const s = sel;
    fenceQueue(s, () => confirmFence(s));
    return;
  }
  if (e.key.toLowerCase() === "d" && inGame() && !e.ctrlKey && !e.metaKey && !e.altKey) {
    $("debug").hidden = !$("debug").hidden;
    return;
  }
  if (e.key === "Escape") {
    hud.showMenu(false);
    if (sel?.busy) return; // a play on its way: wait for its answer
    clearSelection();
    inspected = null;
    updateInspect();
  }
  // Space on a hand card or its Keep button activates that control only.
  // Anywhere else (a toolbar button keeps focus after a click) it pauses;
  // preventDefault here, in keydown, stops the focused button's own Space
  // activation, so the click is not repeated.
  if (e.key === " " && inGame() && replay && !t.closest("#hand")) {
    e.preventDefault();
    send({ type: "pause_toggle" });
    return;
  }
  if (e.key === " " && phase() === "running" && !t.closest("#hand")) {
    e.preventDefault();
    send({ type: "pause_toggle" });
  }
});

requestAnimationFrame(frame);
