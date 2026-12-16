// The replay viewer's UI (T8): the picker on the map screen (run record and
// map files, dropped or picked, or a run from the match history) and the
// panel over the game view while a replay plays (pause, step, speed, jump to
// a wave, the live per-attempt checks, the verdict).
//
// Read-only by construction: the worker's replay refuses actions, the page
// sends none, and nothing here calls the profile (main.ts only reads the
// history to get a record). The checks are sim-core's `Replayer`'s: the page
// only shows what the worker reports.

import { language, translate, type Key, type Language } from "../i18n";
import { en } from "../i18n/en";
import type { ActionError, ReplayCheck, ReplayProgressMsg, VerifyErrorJson } from "../protocol";
import { NeedsMap, classifyFile, resolveReplay, type RecordView, type ReplayFile, type ReplaySource, type ResolveDeps } from "../replay";
import { setText } from "./dom";
import { actionErrorText, errorText } from "./errors";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, props: Record<string, string> = {}, ...kids: (Node | string | null)[]): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === "text") e.textContent = v;
    else if (k === "class") e.className = v;
    else e.setAttribute(k, v);
  }
  for (const k of kids) if (k !== null) e.append(k);
  return e;
}

const fmtTime = (ticks: number) => {
  const s = Math.floor(ticks / 20);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};

/** Which check row a `diverged` error belongs to (`what` of VerifyError). */
function divergedAt(e: VerifyErrorJson): "prep" | "end" | "final" {
  const w = e.what ?? "";
  if (w === "prep_hash" || w === "start_tick" || w === "wave") return "prep";
  if (w === "phase" || w === "final_hash") return "final";
  return "end";
}

/** A catalogue key built from data (a tag, a phase), or null when the
 *  catalogue has none. */
const keyOf = (k: string): Key | null => (Object.hasOwn(en, k) ? (k as Key) : null);

/** A rejection in words, naming the attempt (1-based for people) and what
 *  diverged, with both values; any other rejection worded from its tag and
 *  fields (phase, limit and outcome words through their own keys), or the
 *  verifier's English message for a tag the catalogue lacks. */
export function rejectionText(e: VerifyErrorJson, rec: RecordView | null, lang: Language = language): string {
  const t = (key: Key, vars: Record<string, string | number> = {}) => translate(key, vars, lang);
  if (e.error === "diverged" && typeof e.attempt === "number") {
    const n = rec?.attempts.length ?? 0;
    const wave = String(e.wave);
    const which = e.attempt < n ? t("replay.divergedAttempt", { n: e.attempt + 1, wave }) : t("replay.divergedEnd", { wave });
    const whatKey = keyOf(`replay.what.${e.what}`);
    const what = whatKey ? t(whatKey) : (e.what ?? "").replace(/_/g, " ");
    return t("replay.diverged", { which, tick: String(e.tick), what, replay: String(e.replay), record: String(e.record) });
  }
  if (e.error === "illegal_action" && e.reason && typeof e.reason === "object") {
    // The refusal as the match words it; its English, for a tag the
    // catalogue lacks, is the end of the verifier's message.
    const sep = "is illegal: ";
    const english = e.message.includes(sep) ? e.message.slice(e.message.indexOf(sep) + sep.length) : e.message;
    const reason = actionErrorText({ ...(e.reason as ActionError), message: english }, lang);
    const actionKey = keyOf(`refusal.action.${e.action}`);
    const word = actionKey ? t(actionKey) : String(e.action);
    const action = word.charAt(0).toLocaleLowerCase(lang) + word.slice(1);
    return t("replay.rejected", { reason: t("verify.illegal_action", { index: String(e.index), tick: String(e.tick), action, reason }) });
  }
  const reasonKey = keyOf(`verify.${e.error}`);
  const fields = Object.fromEntries(Object.entries(e).map(([k, v]) => [k, String(v)]));
  // A word the catalogue lacks stays the verifier's English.
  const word = (key: string, english: string, vars: Record<string, string> = {}) => {
    const k = keyOf(key);
    return k ? t(k, vars) : english;
  };
  // Attempts are numbered from 1 for people, as in a divergence.
  if (e.error === "too_long" && typeof e.attempt === "number") fields.attempt = String(e.attempt + 1);
  if (typeof e.phase === "string") fields.phase = word(`refusal.phase.${e.phase}`, e.phase.replace(/_/g, " "));
  if (e.error === "limit") fields.what = word(`verify.limitWhat.${fields.what.replace(/ /g, "_")}`, fields.what);
  if (e.error === "outcome") {
    // sim-core names a wave's difference "wave <n> <field>" or "wave number
    // at position <n>"; the others are one tag each.
    const english = fields.what;
    const wave = /^wave (\d+) (result|start civilians|end civilians|share saved)$/.exec(english);
    const pos = /^wave number at position (\d+)$/.exec(english);
    fields.what = wave
      ? word(`verify.outcomeWhat.${wave[2].replace(/ /g, "_")}`, english, { wave: wave[1] })
      : pos
        ? word("verify.outcomeWhat.position", english, { n: pos[1] })
        : word(`verify.outcomeWhat.${english.replace(/ /g, "_")}`, english);
    if (wave?.[2] === "result") for (const k of ["record", "replay"]) fields[k] = word(`verify.outcomeValue.${fields[k]}`, fields[k]);
  }
  return t("replay.rejected", { reason: reasonKey ? t(reasonKey, fields) : e.message });
}

export interface ReplayHook {
  active: boolean;
  title: string;
  mapFrom: string;
  tick: number;
  endTick: number;
  nextAction: number;
  actions: number;
  done: boolean;
  paused: boolean;
  speed: number;
  jumping: number | null;
  error: VerifyErrorJson | null;
  errorText: string | null;
  summary: Record<string, unknown> | null;
  checks: ReplayCheck[];
  /** The panel's rows: per attempt, the state of its prep and end checks. */
  rows: { attempt: number; wave: number; prep: string; end: string; result: string }[];
  final: string;
  /** The picker on the map screen: open, and its message. */
  picker: { open: boolean; message: string };
}

export interface ReplayUiDeps extends ResolveDeps {
  /** Start the replay (main.ts: the game view, the worker's replay init). */
  start(src: ReplaySource): void;
  send(ctl: { type: "replay_ctl"; op: "step" } | { type: "replay_ctl"; op: "jump"; wave: number } | { type: "pause_toggle" } | { type: "speed"; speed: number }): void;
  toast(msg: string): void;
}

type CheckState = "pending" | "ok" | "bad";

/** The panel's check rows for `rec`, from the checks passed so far and the
 *  replay's error: per attempt (plus the attempt open at the end of the
 *  record, if any) its prep and end states, and the final row's. A
 *  divergence with no row of its own (past the last attempt of a record
 *  that ends on a result screen) marks the final row. */
/** An attempt row's result in words; a result the catalogue lacks (a
 *  future record format, or none: records are untrusted files) stays as
 *  the record has it. */
export function attemptResultText(result: unknown, lang: Language = language): string {
  const key = result === "open at the end" ? "replay.result.open" : keyOf(`replay.result.${String(result)}`);
  return key ? translate(key, {}, lang) : result == null ? "" : String(result);
}

export function checkRows(rec: RecordView, checks: ReplayCheck[], err: VerifyErrorJson | null) {
  const at = err?.error === "diverged" ? divergedAt(err) : null;
  const n = rec.attempts.length;
  // The attempt open at the end of the record (a record ending in a
  // prep or a wave) has a prep check too.
  const open = rec.end.phase === "prep" || rec.end.phase === "running" ? 1 : 0;
  const rows: { attempt: number; wave: number; prep: CheckState; end: CheckState; result: string }[] = [];
  for (let i = 0; i < n + open; i++) {
    const a = rec.attempts[i];
    const state = (what: "prep" | "end"): CheckState => {
      if (checks.some((c) => c.attempt === i && c.what === what)) return "ok";
      if (err && at === what && err.attempt === i) return "bad";
      return "pending";
    };
    rows.push({ attempt: i, wave: a?.wave ?? rec.end.wave, prep: state("prep"), end: a ? state("end") : "pending", result: a ? a.result : "open at the end" });
  }
  let final: CheckState = checks.some((c) => c.what === "final") ? "ok" : "pending";
  if (err && (at === "final" || (at === null && err.error !== "diverged"))) final = "bad";
  // A prep or end divergence at or past the attempt count: only the open
  // attempt's prep has a row there; anything else is the record's end.
  if (err && at !== null && at !== "final" && (err.attempt ?? 0) >= n && !(at === "prep" && open === 1 && err.attempt === n)) final = "bad";
  return { rows, final };
}

export class ReplayUi {
  // ---- picker state
  private pickRecord: { json: string; record: RecordView; name: string } | null = null;
  private pickMaps: (ReplayFile & { name: string })[] = [];
  private pickerMsg = "";
  // ---- the replay on screen
  private src: ReplaySource | null = null;
  private progress: ReplayProgressMsg | null = null;
  private checks: ReplayCheck[] = [];

  constructor(private readonly d: ReplayUiDeps) {
    this.buildPicker();
    this.buildPanel();
  }

  get active(): boolean {
    return this.src !== null;
  }

  // =========================================================== picker

  private buildPicker() {
    const input = el("input", { id: "rp-files", type: "file", accept: ".json,application/json", multiple: "" });
    input.addEventListener("change", () => {
      void this.addFiles([...(input.files ?? [])]);
      input.value = "";
    });
    const drop = el(
      "label",
      { id: "rp-drop", class: "rp-drop", for: "rp-files" },
      el("strong", { text: translate("replay.drop") }),
      el("span", { text: translate("replay.dropMore") }),
    );
    for (const ev of ["dragenter", "dragover"]) drop.addEventListener(ev, (e) => (e.preventDefault(), drop.classList.add("over")));
    drop.addEventListener("dragleave", () => drop.classList.remove("over"));
    drop.addEventListener("drop", (e) => {
      e.preventDefault();
      drop.classList.remove("over");
      void this.addFiles([...((e as DragEvent).dataTransfer?.files ?? [])]);
    });
    const modal = el(
      "div",
      { id: "replay-picker", class: "modal", hidden: "" },
      el(
        "div",
        { class: "card rp-card" },
        el("h2", { text: translate("replay.open") }),
        el("p", { class: "hint", text: translate("replay.pickerHint") }),
        drop,
        input,
        el("ul", { id: "rp-loaded" }),
        el("p", { id: "rp-msg", class: "hint" }),
        el(
          "div",
          { class: "row" },
          el("button", { id: "rp-start", class: "primary", type: "button", text: translate("replay.start") }),
          el("button", { id: "rp-cancel", type: "button", text: translate("replay.cancel") }),
        ),
      ),
    );
    (document.getElementById("explore") ?? document.body).appendChild(modal);
    $("rp-start").addEventListener("click", () => void this.tryStart());
    $("rp-cancel").addEventListener("click", () => this.closePicker());
    this.renderPicker();
  }

  /** The picker, empty (the map screen's "Open a replay…"). */
  openPicker() {
    this.pickRecord = null;
    this.pickMaps = [];
    this.pickerMsg = "";
    $("replay-picker").hidden = false;
    this.renderPicker();
  }

  closePicker() {
    $("replay-picker").hidden = true;
  }

  /** A run from the match history: replayed at once when its map is at
   *  hand, else the picker opens asking for the bundle. */
  async openRecord(json: string, name: string) {
    this.pickRecord = null;
    this.pickMaps = [];
    this.pickerMsg = "";
    const f = classifyFile(json);
    if (f.kind !== "record") {
      this.d.toast(translate("replay.storedUnreadable"));
      return;
    }
    this.pickRecord = { json, record: f.record, name };
    await this.tryStart(true);
  }

  private async addFiles(files: File[]) {
    for (const file of files) {
      let text: string;
      try {
        text = await file.text();
      } catch (e) {
        this.pickerMsg = `${file.name}: ${String(e)}`;
        continue;
      }
      const f = classifyFile(text);
      if (f.kind === "record") this.pickRecord = { json: f.json, record: f.record, name: file.name };
      else if (f.kind === "unknown") this.pickerMsg = `${file.name}: ${f.why}.`;
      else this.pickMaps = [...this.pickMaps.filter((m) => m.kind !== f.kind), { ...f, name: file.name }];
    }
    this.renderPicker();
    if (this.pickRecord) await this.tryStart(true);
  }

  /** Resolve the map and start, or say what is missing. `quiet`: only open
   *  the picker when something is missing. */
  private async tryStart(quiet = false) {
    const r = this.pickRecord;
    if (!r) {
      this.pickerMsg = translate("replay.addRecord");
      this.renderPicker();
      return;
    }
    try {
      const src = await resolveReplay(r.json, r.record, this.pickMaps, this.d);
      this.closePicker();
      this.d.start(src);
    } catch (e) {
      this.pickerMsg = e instanceof NeedsMap ? e.message : translate("error.replayStart", { error: errorText(e) });
      $("replay-picker").hidden = false;
      $("replay-picker").dataset.need = e instanceof NeedsMap ? e.need : "";
      this.renderPicker();
      if (!quiet) this.d.toast(this.pickerMsg);
    }
  }

  private renderPicker() {
    const list = $("rp-loaded");
    list.replaceChildren();
    if (this.pickRecord) {
      const rec = this.pickRecord.record;
      const map = rec.map.source === "chunks" ? translate("replay.fileStreamed", { n: rec.map.blocks.length }) : translate("replay.fileLevel");
      const text = translate("replay.fileRecord", { name: this.pickRecord.name, map, seed: rec.setup.seed, won: translate("replay.wavesWon", { n: rec.end.waves_won }) });
      list.append(el("li", { class: "rp-file", "data-kind": "record", text }));
    }
    for (const m of this.pickMaps) list.append(el("li", { class: "rp-file", "data-kind": m.kind, text: translate(m.kind === "bundle" ? "replay.fileBundle" : "replay.fileLevelName", { name: m.name }) }));
    $("rp-msg").textContent = this.pickerMsg;
    ($("rp-start") as HTMLButtonElement).disabled = !this.pickRecord;
  }

  // =========================================================== panel

  private buildPanel() {
    const speeds = el("div", { class: "seg", "aria-label": translate("replay.speed") });
    for (const [s, label] of [
      [1, "1×"],
      [4, "4×"],
      [0, translate("replay.max")],
    ] as const) {
      const b = el("button", { id: `rv-speed-${s}`, type: "button", text: label });
      b.addEventListener("click", () => this.d.send({ type: "speed", speed: s }));
      speeds.append(b);
    }
    const jump = el("select", { id: "rv-wave", "aria-label": translate("replay.wave") });
    const panel = el(
      "aside",
      { id: "replay-panel", hidden: "" },
      el("h2", { text: translate("replay.panel") }),
      el("p", { id: "rv-title", class: "help" }),
      el(
        "div",
        { class: "row" },
        el("button", { id: "rv-pause", type: "button", class: "primary", text: translate("replay.pause") }),
        el("button", { id: "rv-step", type: "button", text: translate("replay.step"), title: translate("replay.stepTip") }),
      ),
      speeds,
      el("div", { class: "row" }, el("label", {}, translate("replay.jump"), jump), el("button", { id: "rv-jump", type: "button", text: translate("replay.go") })),
      el("div", { class: "rv-progress" }, el("div", { id: "rv-bar", class: "fill" })),
      el("p", { id: "rv-pos", class: "hint" }),
      el("h3", { text: translate("replay.checks") }),
      el("ol", { id: "rv-checks" }),
      el("p", { id: "rv-verdict", class: "rv-verdict" }),
    );
    document.body.appendChild(panel);
    $("rv-pause").addEventListener("click", () => this.d.send({ type: "pause_toggle" }));
    $("rv-step").addEventListener("click", () => this.d.send({ type: "replay_ctl", op: "step" }));
    $("rv-jump").addEventListener("click", () => this.d.send({ type: "replay_ctl", op: "jump", wave: Number(jump.value) }));
  }

  /** A replay starts (main.ts sends the worker's init). */
  begin(src: ReplaySource) {
    this.src = src;
    this.progress = null;
    this.checks = [];
    const rec = src.record;
    $("rv-title").textContent = translate("replay.titleLine", {
      title: src.title,
      seed: rec.setup.seed,
      attempts: translate("replay.attempts", { n: rec.attempts.length }),
      actions: translate("replay.actions", { n: rec.actions.length }),
      from: src.mapFrom,
    });
    const sel = $("rv-wave") as HTMLSelectElement;
    sel.replaceChildren();
    const waves = Math.max(1, rec.end.wave, ...rec.attempts.map((a) => a.wave));
    for (let w = 1; w <= waves; w++) sel.append(el("option", { value: String(w), text: String(w) }));
    $("replay-panel").hidden = false;
    this.render();
  }

  /** The replay left the screen (← Map, another match). */
  end() {
    this.src = null;
    this.progress = null;
    this.checks = [];
    $("replay-panel").hidden = true;
  }

  onProgress(p: ReplayProgressMsg) {
    if (!this.src) return;
    if (p.reset) this.checks = [];
    this.checks.push(...p.checks);
    this.progress = p;
    this.render();
  }

  /** Per attempt: its prep and end check states, plus the final row. */
  private rows() {
    const rec = this.src?.record;
    if (!rec) return { rows: [], final: "pending" as CheckState };
    return checkRows(rec, this.checks, this.progress?.error ?? null);
  }

  private render() {
    if (!this.src) return;
    const p = this.progress;
    const rec = this.src.record;
    setText($("rv-pause"), translate(p?.paused ? "replay.play" : "replay.pause"));
    for (const s of [1, 4, 0]) $(`rv-speed-${s}`).classList.toggle("on", p?.speed === s);
    const end = Math.max(1, rec.end.tick);
    ($("rv-bar") as HTMLElement).style.width = `${Math.min(100, (100 * (p?.tick ?? 0)) / end)}%`;
    const pos = p
      ? translate("replay.position", { time: fmtTime(p.tick), end: fmtTime(rec.end.tick), tick: p.tick, endTick: rec.end.tick, action: p.nextAction, actions: p.actions }) +
        (p.jumping ? translate("replay.jumping", { wave: p.jumping }) : "")
      : translate("replay.starting");
    setText($("rv-pos"), pos);
    const { rows, final } = this.rows();
    const list = $("rv-checks");
    list.replaceChildren();
    const dot = (s: CheckState, what: "prep" | "end" | "final") => {
      const name = translate(`replay.check.${what}`);
      const title = translate(s === "ok" ? "replay.checkOk" : s === "bad" ? "replay.checkBad" : "replay.checkPending", { what: name });
      return el("span", { class: `rv-dot ${s}`, "data-check": what, title, text: name });
    };
    for (const r of rows) {
      const open = r.result === "open at the end";
      const result = attemptResultText(r.result);
      list.append(el("li", { "data-attempt": String(r.attempt), class: r.prep === "bad" || r.end === "bad" ? "bad" : "" }, el("span", { class: "rv-att", text: translate("replay.attempt", { n: r.attempt + 1, wave: r.wave, result }) }), dot(r.prep, "prep"), open ? null : dot(r.end, "end")));
    }
    const phaseKey = keyOf(`replay.phase.${rec.end.phase}`);
    const phase = phaseKey ? translate(phaseKey) : rec.end.phase.replace(/_/g, " ");
    list.append(el("li", { "data-attempt": "final", class: final === "bad" ? "bad" : "" }, el("span", { class: "rv-att", text: translate("replay.endRow", { phase }) }), dot(final, "final")));
    const v = $("rv-verdict");
    if (p?.error) {
      v.textContent = rejectionText(p.error, rec);
      v.dataset.state = "bad";
    } else if (p?.done) {
      v.textContent = translate("replay.verified", { attempts: translate("replay.attempts", { n: rec.attempts.length }), hash: String(p.summary?.final_hash ?? "") });
      v.dataset.state = "ok";
    } else {
      v.textContent = "";
      v.dataset.state = "";
    }
    const blocked = !!p?.done || !!p?.error;
    ($("rv-pause") as HTMLButtonElement).disabled = blocked;
    ($("rv-step") as HTMLButtonElement).disabled = blocked;
  }

  hook(): ReplayHook {
    const p = this.progress;
    const { rows, final } = this.rows();
    return {
      active: !!this.src,
      title: this.src?.title ?? "",
      mapFrom: this.src?.mapFrom ?? "",
      tick: p?.tick ?? 0,
      endTick: this.src?.record.end.tick ?? 0,
      nextAction: p?.nextAction ?? 0,
      actions: p?.actions ?? 0,
      done: !!p?.done,
      paused: !!p?.paused,
      speed: p?.speed ?? 1,
      jumping: p?.jumping ?? null,
      error: p?.error ? { ...p.error } : null,
      errorText: p?.error ? rejectionText(p.error, this.src?.record ?? null) : null,
      summary: p?.summary ? { ...p.summary } : null,
      checks: this.checks.map((c) => ({ ...c })),
      rows: rows.map((r) => ({ ...r })),
      final,
      picker: { open: !$("replay-picker").hidden, message: this.pickerMsg },
    };
  }
}
