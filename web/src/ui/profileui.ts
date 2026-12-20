// Profile UI (T7b): the local profile on the map screen. A "Match setup"
// block (deck, difficulty, hometown), buttons for the screens (deck
// builder, collection, crates, match history, progress), the coverage
// toggle, and the payout panel shown when a match is claimed. The match
// wiring itself is profilematch.ts; main.ts only calls `matchSetup()`,
// `tracker` and `hook()`.
//
// Plain DOM, in the style of the rest of the page. Every number and rule
// comes from the profile (`ProfileService`) or the core (the deck
// validator is sim-core's `validate_deck` through WASM).
import type { Map as MlMap, GeoJSONSource } from "maplibre-gl";
import config from "../../../config.default.json";
import {
  DEFAULT_TABLES,
  LocalProfileService,
  ProfileError,
  TIERS,
  memoryProfile,
  placeLabel,
  populationMultiplier,
  type CardInstance,
  type CrateOpening,
  type Deck,
  type MatchClaim,
  type MatchRecord,
  type ProfileExport,
  type ProfileService,
  type Tier,
} from "../profile";
import { browserSupportsWebAuthnAutofill } from "@simplewebauthn/browser";
import { renderSVG } from "uqr";
import { DISPLAY_NAME, mergeGuest, recoveryCodeProblem, remoteProfile, signInWithPasskey, signInWithPassword, takeGoogleResult, TOKEN_KEY, type IssuedPlace, type Me, type RemoteProfile } from "../profile/remote";
import type { DeckValidator } from "../profile/types";
import { loadWasmDeckValidator } from "./deckvalidator";
import { deckProblemText, errorText } from "./errors";
import { CARD, STARTER_DECK, cardName, compareCards, crateLoreText, deckName, lowerWord, stampText, tierLabel } from "./profiletext";
import { followLanguage, formatNumber, language, setLanguage, translate, type Key, type Language } from "../i18n";
import { MatchTracker, type ClaimNotice, type ClaimReason, type MatchContext, type MatchPlace, type MatchSnapshot, type TrackerDeps } from "./profilematch";
import "./profile.css";

const DECK_KEY = "ztd.activeDeck";
const TIER_KEY = "ztd.tier";

/** `match.population_multiplier` of the config: the tier's factor applies on top. */
const BASE_MULTIPLIER = (config as unknown as { match: { population_multiplier: number } }).match.population_multiplier;
/** The verifier's accepted range (sim-core `population_multiplier_range`): [0.25, 4] × the base. */
const MULTIPLIER_RANGE: [number, number] = [0.25 * BASE_MULTIPLIER, 4 * BASE_MULTIPLIER];

export type ScreenName = "deck" | "collection" | "crates" | "history" | "progress";
const SCREENS: ScreenName[] = ["deck", "collection", "crates", "history", "progress"];

const PERCENT: Intl.NumberFormatOptions = { style: "percent", minimumFractionDigits: 1, maximumFractionDigits: 1 };

const TIER_COLORS: Record<Tier, string> = { recruit: "#43a047", veteran: "#1e88e5", elite: "#8e24aa", nightmare: "#e53935" };

/** The match setup from the profile: the active deck's card ids, the tier
 *  and its multiplier; on the server, the issued match's id and seed too. */
export type MatchSetupResult =
  | { ok: true; setup: { deck: string[]; population_multiplier: number }; tier: Tier; deckId: string; hometown: boolean; issued?: { matchId: string; seed: string } }
  | { ok: false; message: string };

/** What the test hook (`window.__zt.profile`) exposes. */
export interface ProfileHook {
  readonly ready: boolean;
  readonly persistent: boolean | null;
  readonly error: string | null;
  /** The match on screen: its id, tier and deck (null when none). */
  readonly match: { matchId: string; tier: Tier; deckId: string; deck: string[]; populationMultiplier: number; hometown: boolean; city: string; district: string; claimed: boolean; live: boolean } | null;
  /** Coverage cells drawn on the map screen by the last refresh (0 when the toggle is off). */
  readonly coverageDrawn: number;
  /** The open screen, or null. */
  readonly screen: ScreenName | null;
  /** The payout panel (an abandoned or fast-forwarded match) or the result panel's payout: its text, or null when hidden. */
  readonly payoutText: string | null;
  state(): Promise<{
    cards: CardInstance[];
    tickets: number;
    decks: Deck[];
    activeDeckId: string;
    tier: Tier;
    unlocked: Tier[];
    highestCleared: Tier | null;
    history: number;
    hometownCrateClaimed: boolean;
    achievements: number;
  }>;
  /** Wait for every profile call made so far (claims, daily events, screens). */
  settle(): Promise<void>;
  /** Every claim of this page: match id, why, whether it paid and how much. */
  claims(): { matchId: string; reason: string; paid: boolean; total: number; noRetryBonus: number; unlocked: Tier[]; cleared: boolean }[];
  openScreen(name: ScreenName): Promise<void>;
  closeScreen(): void;
  setTier(t: Tier): void;
  setDeck(deckId: string): void;
  setHometown(on: boolean): void;
  /** Test-only fast-forward: claim the match on screen as if wave 8 were
   *  cleared (synthetic 8-wave summary, the real record), through the same
   *  claim path and payout panel as a real clear. */
  fastForwardClear(): Promise<{ paid: boolean; total: number; unlocked: Tier[] } | null>;
  /** `claimMatch` again with the stored summary of `matchId` (must pay nothing). */
  claimAgain(matchId: string): Promise<MatchClaim>;
  getMatch(matchId: string): Promise<MatchRecord | null>;
  exportProfile(): Promise<ProfileExport>;
  importProfile(data: ProfileExport): Promise<void>;
  /** Refresh the map-screen bar and the coverage (after an import). */
  refresh(): Promise<void>;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, props: Partial<Record<string, string>> = {}, ...kids: (Node | string | null | false)[]): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined) continue;
    if (k === "text") e.textContent = v;
    else if (k === "class") e.className = v;
    else e.setAttribute(k, v);
  }
  for (const k of kids) if (k !== null && k !== false) e.append(k);
  return e;
}

function button(label: string, props: Partial<Record<string, string>> = {}, onClick?: () => void): HTMLButtonElement {
  const b = el("button", { type: "button", ...props, text: label });
  if (onClick) b.addEventListener("click", onClick);
  return b;
}

/// Why a passkey or account action failed, for the player.
function accountError(e: unknown): string {
  // The browser's passkey dialog closed (cancelled, or timed out).
  if ((e as { name?: string })?.name === "NotAllowedError") return translate("account.passkeyCancelled");
  return errorText(e);
}

const isAbort = (e: unknown) => (e as { name?: string })?.name === "AbortError";
/** A new session of another user, from a passkey, password or Google sign-in. */
type SignedIn = { token: string; displayName: string };
/** Whether a guest has progress worth asking about before signing in
 *  elsewhere: a match, or a card beyond the starter deck (DECISIONS.md,
 *  "Merging a guest"). */
async function hasProgress(profile: RemoteProfile): Promise<boolean> {
  const [matches, cards] = await Promise.all([profile.listMatches(), profile.listCards()]);
  return matches.length > 0 || cards.some((c) => c.source !== "starter");
}
const day = (iso: string) => new Date(iso).toLocaleDateString(language);

function cardRow(c: CardInstance): HTMLElement {
  const def = CARD.get(c.cardId);
  return el(
    "div",
    { class: `coll-card rarity-${def?.rarity ?? "common"}${c.foil ? " is-foil" : ""}`, "data-instance": c.instanceId, "data-card": c.cardId },
    el("span", { class: "cc-name", text: cardName(c.cardId) }),
    el("span", { class: "cc-rarity", text: def ? lowerWord(def.rarity) : "" }),
    c.foil ? el("span", { class: "foil", text: translate("card.foil") }) : null,
    c.accountBound ? el("span", { class: "bound", text: translate("card.bound") }) : null,
    el("span", { class: c.stamp ? "stamp" : "stamp none", text: stampText(c) }),
  );
}

function saveFile(json: string, name: string) {
  const blob = new Blob([json], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

const slug = (s: string) => s.normalize("NFKD").replace(/[^\w]+/g, "-").replace(/^-|-$/g, "").toLowerCase() || "match";

export interface ProfileUiDeps {
  map: MlMap;
  toast: (msg: string) => void;
  snapshot: () => MatchSnapshot | null;
  record: () => Promise<string>;
  /** The block versions of the match on screen's record (`MatchTracker`'s `mapBlocks`). */
  mapBlocks: TrackerDeps["mapBlocks"];
  /** The result panel is showing the match won (the payout goes into it). */
  resultShowsMatchWon: () => boolean;
  /** Open the replay viewer on a stored run record (the history's Replay). */
  openReplay?: (recordJson: string, name: string) => void;
}

export class ProfileUi {
  profile: ((ProfileService & { readonly persistent: boolean; readonly recoveryCode?: undefined }) | RemoteProfile) | null = null;
  error: string | null = null;
  readonly tracker: MatchTracker;
  readonly ready: Promise<void>;
  private screen: ScreenName | null = null;
  private coverageCount = 0;
  private coverageOn = false;
  private coverageSeq = 0;
  private busy = new Set<Promise<unknown>>();
  // DOM
  private bar!: HTMLElement;
  private deckSel!: HTMLSelectElement;
  private tierSel!: HTMLSelectElement;
  private tierNote!: HTMLElement;
  private home!: HTMLInputElement;
  private warn!: HTMLElement;
  private cratesBtn!: HTMLButtonElement;
  private modal!: HTMLElement;
  private body!: HTMLElement;
  private tabs = new Map<ScreenName, HTMLButtonElement>();
  private payout!: HTMLElement;
  private rPayout!: HTMLElement;
  // Deck builder state.
  private draft: { deckId: string | null; name: string; ids: string[] } | null = null;
  /** A Google sign-in into another user, back from Google, waiting for the
   *  guest's Merge / Keep apart answer in the Account section. */
  private pendingSignIn: SignedIn | null = null;

  constructor(private readonly d: ProfileUiDeps) {
    this.tracker = new MatchTracker({
      profile: () => this.profile,
      snapshot: d.snapshot,
      record: d.record,
      mapBlocks: d.mapBlocks,
      maxRadiusM: DEFAULT_TABLES.maxDefendedRadiusM,
      onClaimStart: (ctx, reason) => this.onClaimStart(ctx, reason),
      onClaimFailed: (ctx, reason, e) => this.onClaimFailed(ctx, reason, e),
      onClaim: (n) => this.onClaim(n),
      onDaily: () => void this.refreshBar(),
      onError: (m) => d.toast(m),
    });
    this.buildDom();
    this.ready = this.open();
  }

  // ------------------------------------------------------------- opening

  private async open(validator?: DeckValidator, memory = false): Promise<void> {
    try {
      let validateDeck = validator;
      if (!validateDeck) {
        try {
          validateDeck = await loadWasmDeckValidator();
        } catch (e) {
          // The TS mirror (same rules, same messages) until the core loads.
          console.warn("profile: the WASM deck validator did not load, using the TS mirror", e);
        }
      }
      // The built game is served by the Node server (web/server): the
      // profile is the account's, on the server. The Vite dev server (and
      // the browser tests on it) keep the local profile.
      if (memory) this.profile = await memoryProfile({ validateDeck });
      else if (import.meta.env.PROD) this.profile = await this.afterGoogle(await remoteProfile());
      else this.profile = await LocalProfileService.open({ validateDeck });
      this.error = null;
      // The profile's language wins over this browser's (reloads when they differ).
      followLanguage((await this.profile.info()).language);
      if (!this.profile.persistent) console.warn("profile: IndexedDB is not available, the profile is kept in memory only");
    } catch (e) {
      this.profile = null;
      this.error = errorText(e);
      console.error("profile: could not open", e);
    }
    await this.refreshBar();
    if (this.pendingSignIn) await this.openScreen("progress");
  }

  /** Back from Google's sign-in page (DECISIONS.md, "Sign in with Google"):
   *  the game finishes it with its own session; a refusal is a toast. A
   *  session of the user that Google account is linked to is this browser's
   *  at once, unless this is a guest with progress: then the Account section
   *  asks Merge or Keep apart, as for a passkey or password sign-in. */
  private async afterGoogle(profile: RemoteProfile): Promise<RemoteProfile> {
    const back = takeGoogleResult();
    if (!back) return profile;
    const r = await profile.finishGoogle(back).catch(() => null);
    if (!r) this.d.toast(translate("account.googleRefused"));
    if (!r || !("token" in r)) return profile;
    if (!(await profile.me()).registered && (await hasProgress(profile))) {
      this.pendingSignIn = r;
      return profile;
    }
    localStorage.setItem(TOKEN_KEY, r.token);
    return remoteProfile();
  }

  /** The switcher's choice: saved in the profile (none open: in this
   *  browser only), then the page reloads in it. False when the profile
   *  refused it (a toast says why): the page stays as it is. */
  async chooseLanguage(l: Language): Promise<boolean> {
    await this.ready;
    try {
      await this.profile?.setLanguage(l);
    } catch (e) {
      this.d.toast(errorText(e));
      return false;
    }
    setLanguage(l);
    return true;
  }

  // ------------------------------------------------------------- DOM

  private buildDom() {
    const card = document.querySelector(".pick-card");
    this.deckSel = el("select", { id: "p-deck", "aria-label": "Deck" });
    this.tierSel = el("select", { id: "p-tier", "aria-label": "Difficulty" });
    this.tierNote = el("div", { id: "p-tier-note", class: "p-note" });
    this.home = el("input", { id: "p-home", type: "checkbox" });
    this.warn = el("div", { id: "p-warn", class: "p-warn", hidden: "" });
    this.cratesBtn = button(translate("screen.crates"), { id: "p-open-crates" }, () => void this.openScreen("crates"));
    const coverage = el("input", { id: "p-coverage", type: "checkbox" });
    coverage.addEventListener("change", () => {
      this.coverageOn = coverage.checked;
      void this.refreshCoverage();
    });
    this.deckSel.addEventListener("change", () => {
      try {
        localStorage.setItem(DECK_KEY, this.deckSel.value);
      } catch {
        /* nothing to remember */
      }
    });
    this.tierSel.addEventListener("change", () => {
      try {
        localStorage.setItem(TIER_KEY, this.tierSel.value);
      } catch {
        /* nothing to remember */
      }
      this.showTierNote();
    });
    this.bar = el(
      "div",
      { id: "profile-bar" },
      el("div", { class: "pick-label", text: translate("setup.title") }),
      el("div", { class: "p-row" }, el("label", {}, translate("setup.deck"), this.deckSel), el("label", {}, translate("setup.difficulty"), this.tierSel)),
      this.tierNote,
      el("label", { class: "check", title: translate("setup.hometownTip") }, this.home, translate("setup.hometown")),
      el(
        "div",
        { class: "p-buttons" },
        button(translate("screen.deck"), { id: "p-open-deck" }, () => void this.openScreen("deck")),
        button(translate("screen.collection"), { id: "p-open-collection" }, () => void this.openScreen("collection")),
        this.cratesBtn,
        button(translate("setup.history"), { id: "p-open-history" }, () => void this.openScreen("history")),
        button(translate("screen.progress"), { id: "p-open-progress" }, () => void this.openScreen("progress")),
      ),
      el("label", { class: "check", title: translate("setup.coverageTip") }, coverage, translate("setup.coverage")),
      this.warn,
    );
    card?.appendChild(this.bar);

    // The screens: one modal on the map screen.
    const tabs = el("div", { class: "ps-tabs", role: "tablist" });
    for (const s of SCREENS) {
      const b = button(translate(`screen.${s}`), { "data-screen": s, role: "tab" }, () => void this.openScreen(s));
      this.tabs.set(s, b);
      tabs.append(b);
    }
    tabs.append(button(translate("screen.close"), { id: "ps-close", class: "ps-close" }, () => this.closeScreen()));
    this.body = el("div", { id: "ps-body" });
    this.modal = el("div", { id: "profile-screen", class: "modal", hidden: "" }, el("div", { class: "card ps-card" }, tabs, this.body));
    (document.getElementById("explore") ?? document.body).appendChild(this.modal);

    // The payout of an abandoned (or fast-forwarded) match, on any screen.
    this.payout = el("div", { id: "payout", hidden: "" });
    (document.getElementById("floats") ?? document.body).appendChild(this.payout);
    // The payout of a cleared match, inside the match result panel.
    this.rPayout = el("div", { id: "r-payout", hidden: "" });
    const resultCard = document.querySelector("#result .card");
    resultCard?.insertBefore(this.rPayout, resultCard.querySelector(".row"));

    // Coverage on the map screen: hidden in a match, redrawn on moves.
    this.d.map.on("moveend", () => {
      if (this.coverageOn) void this.refreshCoverage();
    });
    new MutationObserver(() => {
      this.setCoverageVisible(document.body.dataset.screen !== "game");
      if (document.body.dataset.screen === "game") this.closeScreen();
      else void this.refreshBar();
    }).observe(document.body, { attributes: true, attributeFilter: ["data-screen"] });
  }

  private track<T>(p: Promise<T>): Promise<T> {
    this.busy.add(p);
    void p.finally(() => this.busy.delete(p)).catch(() => undefined);
    return p;
  }

  private async refreshBar() {
    const p = this.profile;
    if (!p) {
      this.warn.hidden = false;
      this.warn.replaceChildren(
        translate("setup.profileFailed", { error: this.error ?? translate("setup.unknownError") }),
        button(translate("setup.tempProfile"), { id: "p-temp", class: "small" }, () => void this.track(this.open(undefined, true))),
      );
      return;
    }
    const [decks, tiers, tickets] = await Promise.all([p.listDecks(), p.tiers(), p.listTickets()]);
    const stored = (() => {
      try {
        return { deck: localStorage.getItem(DECK_KEY), tier: localStorage.getItem(TIER_KEY) };
      } catch {
        return { deck: null, tier: null };
      }
    })();
    const wantDeck = this.deckSel.value || stored.deck || STARTER_DECK;
    this.deckSel.replaceChildren(...decks.map((d) => el("option", { value: d.id, text: deckName(d) })));
    this.deckSel.value = decks.some((d) => d.id === wantDeck) ? wantDeck : STARTER_DECK;
    // Only unlocked tiers are offered.
    const wantTier = this.tierSel.value || stored.tier || "recruit";
    this.tierSel.replaceChildren(...tiers.unlocked.map((t) => el("option", { value: t, text: tierLabel(t) })));
    this.tierSel.value = (tiers.unlocked as string[]).includes(wantTier) ? wantTier : "recruit";
    this.showTierNote();
    this.cratesBtn.textContent = translate("setup.crates", { n: tickets.length });
    this.warn.hidden = p.persistent;
    if (!p.persistent) this.warn.textContent = translate("setup.memoryOnly");
    if (this.coverageOn) void this.refreshCoverage();
  }

  private showTierNote() {
    const t = (this.tierSel.value || "recruit") as Tier;
    const k = DEFAULT_TABLES.difficulty[t]?.population_multiplier ?? 1;
    // outbreak_scale and fatigue_scale are not sim inputs yet (a rules bump).
    this.tierNote.textContent = translate("setup.tierNote", { tier: tierLabel(t), k });
  }

  // ------------------------------------------------------------- match setup

  /** The setup of the next match at `place`: the active deck (refused if
   *  illegal), the tier (only unlocked ones) and its population multiplier. */
  async matchSetup(place: IssuedPlace): Promise<MatchSetupResult> {
    await this.ready;
    const p = this.profile;
    if (!p) return { ok: false, message: translate("setup.noProfile", { error: this.error ?? translate("setup.noProfileReason") }) };
    const deckId = this.deckSel.value || STARTER_DECK;
    const tier = (this.tierSel.value || "recruit") as Tier;
    const tiers = await p.tiers();
    if (!tiers.unlocked.includes(tier)) return { ok: false, message: translate("setup.tierLocked", { tier: tierLabel(tier) }) };
    let deck: string[];
    try {
      deck = await p.deckCardIds(deckId);
    } catch (e) {
      const d = await p.getDeck(deckId);
      const name = d ? deckName(d) : deckId;
      const problems = (await p.getDeck(deckId)) ? await p.checkDeck((await p.getDeck(deckId))!.instanceIds) : [];
      const names = new Map((await p.listCards()).map((c) => [c.instanceId, cardName(c.cardId)]));
      const why = problems.length ? problems.map((x) => deckProblemText(x, names)).join("; ") : errorText(e);
      return { ok: false, message: translate("setup.illegalDeck", { name, why }) };
    }
    const k = populationMultiplier(await p.difficulty(tier));
    if (!(k >= MULTIPLIER_RANGE[0] && k <= MULTIPLIER_RANGE[1])) return { ok: false, message: translate("setup.multiplier", { tier: tierLabel(tier), k: String(k) }) };
    const hometown = this.home.checked;
    if (!("issueMatch" in p)) return { ok: true, setup: { deck, population_multiplier: k }, tier, deckId, hometown };
    // On the server: the match is played with what the server issued.
    try {
      const m = await p.issueMatch((await p.getDeck(deckId))!.instanceIds, tier, place);
      return { ok: true, setup: { deck: m.deck, population_multiplier: m.populationMultiplier }, tier, deckId, hometown, issued: { matchId: m.matchId, seed: m.seed } };
    } catch (e) {
      return { ok: false, message: translate("setup.serverRefused", { error: errorText(e) }) };
    }
  }

  /** A match was sent to the worker with `setup`. */
  startMatch(s: Extract<MatchSetupResult, { ok: true }>, place: MatchPlace, seed: string, streamed: boolean): MatchContext {
    this.hidePayout();
    return this.tracker.start({ matchId: s.issued?.matchId, place, tier: s.tier, deckId: s.deckId, deck: s.setup.deck, populationMultiplier: s.setup.population_multiplier, hometown: s.hometown, seed, streamed });
  }

  /** The match result panel changed: the payout belongs to the match-won panel only. */
  onResult(kind: string | null) {
    if (kind !== "match_won") this.rPayout.hidden = true;
  }

  // ------------------------------------------------------------- payout

  private hidePayout() {
    this.payout.hidden = true;
    this.rPayout.hidden = true;
  }

  /** Where a claim's payout goes: the match-won panel, or the payout panel. */
  private payoutBox(ctx: MatchContext, reason: ClaimReason): { box: HTMLElement; intoResult: boolean } {
    const intoResult = reason === "cleared" && this.d.resultShowsMatchWon() && this.tracker.current === ctx;
    return { box: intoResult ? this.rPayout : this.payout, intoResult };
  }

  /** The server replays the run before it pays: say so until it answers. */
  private onClaimStart(ctx: MatchContext, reason: ClaimReason) {
    if (!this.profile || !("issueMatch" in this.profile)) return;
    const { box } = this.payoutBox(ctx, reason);
    box.replaceChildren(el("h3", { text: translate(reason === "cleared" ? "payout.cleared" : "payout.abandoned") }), el("p", { class: "po-verifying", text: translate("payout.verifying") }));
    box.hidden = false;
  }

  /** A refused run says so where its payout would have been; any other
   *  failure clears the panel (the error is a toast). */
  private onClaimFailed(ctx: MatchContext, reason: ClaimReason, e: unknown) {
    const { box, intoResult } = this.payoutBox(ctx, reason);
    if (!(e instanceof ProfileError && e.code === "run_refused")) {
      box.hidden = true;
      return;
    }
    box.replaceChildren(el("h3", { text: translate("payout.refusedTitle") }), el("p", { class: "po-refused", text: errorText(e) }));
    if (!intoResult) box.append(el("div", { class: "row" }, button(translate("screen.close"), { id: "payout-close" }, () => (box.hidden = true))));
    box.hidden = false;
  }

  private onClaim(n: ClaimNotice) {
    const { box, intoResult } = this.payoutBox(n.ctx, n.reason);
    this.renderPayout(box, n, !intoResult);
    box.hidden = false;
    // In a match the panel goes away by itself (on the map screen it stays until closed).
    if (!intoResult && document.body.dataset.screen === "game") {
      const shown = box.firstChild;
      setTimeout(() => {
        if (box.firstChild === shown && document.body.dataset.screen === "game") box.hidden = true;
      }, 10_000);
    }
    void this.refreshBar();
  }

  private renderPayout(box: HTMLElement, n: ClaimNotice, closable: boolean) {
    const c = n.claim;
    const p = c.payout;
    const extra = c.daily?.granted.length ?? 0;
    const lines: (HTMLElement | null)[] = [
      el("h3", { text: translate(n.reason === "cleared" ? "payout.cleared" : "payout.abandoned") }),
      el("p", { class: "po-total", text: c.paid ? translate("payout.total", { n: p.total }) : translate("payout.alreadyClaimed") }),
      c.paid
        ? el(
            "p",
            { class: "po-breakdown" },
            translate("payout.breakdown", { wave: n.summary.furthestWave, waves: p.waveTickets, cleared: p.clearedTickets, civilians: p.civilianTickets }),
            el("span", { class: p.noRetryBonus ? "po-bonus" : "po-nobonus", text: p.noRetryBonus ? translate("payout.bonus", { n: p.noRetryBonus }) : translate("payout.noBonus") }),
          )
        : null,
      extra ? el("p", { text: translate("payout.daily", { n: extra }) }) : null,
      c.unlockedTiers.length ? el("p", { class: "po-unlock", text: translate("payout.unlocked", { tiers: c.unlockedTiers.map((t) => tierLabel(t)).join(", ") }) }) : null,
      c.newAchievements.length
        ? el("p", { text: translate("payout.achievement", { list: c.newAchievements.map((a) => translate("progress.achievement", { city: a.city, tier: tierLabel(a.tier) }) + (a.provisional ? `, ${translate("progress.provisional")}` : "")).join(", ") }) })
        : null,
    ];
    box.replaceChildren(...lines.filter((x): x is HTMLElement => !!x));
    const row = el("div", { class: "row" });
    if (n.reason === "cleared" && n.ctx.hometown) {
      const hb = button(translate("payout.hometown"), { id: "hometown-open", class: "primary" });
      hb.addEventListener("click", () => {
        hb.disabled = true;
        void this.track(
          this.profile!.claimHometownCrate(n.ctx.matchId).then(
            (o) => {
              box.append(this.crateView(o));
              void this.refreshBar();
            },
            (e) => {
              this.d.toast(errorText(e));
            },
          ),
        );
      });
      void this.profile?.info().then((i) => (hb.hidden = i.hometownCrateClaimed));
      row.append(hb);
    }
    row.append(button(translate("payout.openCrate"), { class: "po-crates" }, () => void this.openScreen("crates")));
    if (closable) row.append(button(translate("screen.close"), { id: "payout-close" }, () => (box.hidden = true)));
    box.append(row);
  }

  // ------------------------------------------------------------- screens

  async openScreen(name: ScreenName): Promise<void> {
    if (!this.profile) return;
    if (document.body.dataset.screen === "game") return;
    this.screen = name;
    for (const [id, b] of this.tabs) b.classList.toggle("on", id === name);
    this.modal.hidden = false;
    this.modal.dataset.screen = name;
    await this.track(this.render());
  }

  closeScreen() {
    this.screen = null;
    this.modal.hidden = true;
    void this.refreshBar();
  }

  private async render() {
    const p = this.profile!;
    const s = this.screen;
    let view: HTMLElement;
    if (s === "deck") view = await this.deckView(p);
    else if (s === "collection") view = await this.collectionView(p);
    else if (s === "crates") view = await this.cratesView(p);
    else if (s === "history") view = await this.historyView(p);
    else view = await this.progressView(p);
    if (this.screen === s) this.body.replaceChildren(view);
  }

  // Deck builder: the collection on the left, the deck on the right.
  private async deckView(p: ProfileService): Promise<HTMLElement> {
    const [cards, decks] = await Promise.all([p.listCards(), p.listDecks()]);
    if (!this.draft || (this.draft.deckId && !decks.some((d) => d.id === this.draft!.deckId))) {
      const start = decks.find((d) => d.id === this.deckSel.value) ?? decks[0];
      this.draft = { deckId: start.id, name: deckName(start), ids: [...start.instanceIds] };
    }
    const draft = this.draft;
    const names = new Map(cards.map((c) => [c.instanceId, cardName(c.cardId)]));
    const byCard = new Map<string, CardInstance[]>();
    for (const c of cards) byCard.set(c.cardId, [...(byCard.get(c.cardId) ?? []), c]);
    const inDeck = new Set(draft.ids);
    const owner = new Map(cards.map((c) => [c.instanceId, c.cardId]));
    const countIn = (cardId: string) => draft.ids.filter((i) => owner.get(i) === cardId).length;
    const order = [...byCard.keys()].sort((a, b) => compareCards(a, b));
    const rerender = () => void this.track(this.render());

    const coll = el("section", { class: "db-coll" }, el("h3", { text: translate("deck.collection", { n: cards.length }) }));
    for (const id of order) {
      const own = byCard.get(id)!;
      const free = own.filter((c) => !inDeck.has(c.instanceId));
      const def = CARD.get(id);
      const add = button(translate("deck.add"), { class: "small db-add" }, () => {
        if (!free.length) return;
        // A stamped copy before a starter one, the newest first.
        const pick = [...free].sort((a, b) => Number(a.accountBound) - Number(b.accountBound) || (a.acquiredAt < b.acquiredAt ? 1 : -1))[0];
        draft.ids.push(pick.instanceId);
        rerender();
      });
      add.disabled = free.length === 0;
      coll.append(
        el(
          "div",
          { class: `db-card rarity-${def?.rarity ?? "common"}`, "data-card": id },
          el("span", { class: "cc-name", text: cardName(id) }),
          el("span", { class: "cc-rarity", text: translate("deck.meta", { rarity: def ? lowerWord(def.rarity) : "", kind: def ? lowerWord(def.kind) : "", cost: def?.cost ?? "?" }) }),
          el("span", { class: "db-owned", text: translate("deck.owned", { inDeck: countIn(id), n: own.length }) }),
          add,
        ),
      );
    }

    const pickSel = el("select", { id: "db-pick", "aria-label": translate("deck.pick") });
    pickSel.replaceChildren(...decks.map((d) => el("option", { value: d.id, text: deckName(d) })), el("option", { value: "", text: translate("deck.newUnsaved") }));
    pickSel.value = draft.deckId ?? "";
    pickSel.addEventListener("change", () => {
      const d = decks.find((x) => x.id === pickSel.value);
      if (d) this.draft = { deckId: d.id, name: deckName(d), ids: [...d.instanceIds] };
      rerender();
    });
    const nameIn = el("input", { id: "db-name", type: "text", value: draft.name, "aria-label": translate("deck.nameLabel") });
    nameIn.addEventListener("input", () => (draft.name = nameIn.value));
    const deckList = el("div", { class: "db-list" });
    const seen: string[] = [];
    for (const i of draft.ids) {
      const c = owner.get(i) ?? "?";
      if (!seen.includes(c)) seen.push(c);
    }
    for (const c of seen) {
      const n = countIn(c);
      const unknown = c === "?";
      deckList.append(
        el(
          "div",
          { class: `db-entry rarity-${CARD.get(c)?.rarity ?? "common"}`, "data-card": c },
          el("span", { class: "cc-name", text: unknown ? translate("deck.unknown") : `${cardName(c)} ×${n}` }),
          button(translate("deck.remove"), { class: "small db-remove" }, () => {
            const at = draft.ids.map((x) => owner.get(x) ?? "?").lastIndexOf(c);
            if (at >= 0) draft.ids.splice(at, 1);
            rerender();
          }),
        ),
      );
    }
    const problems = await p.checkDeck(draft.ids);
    const errors = el("ul", { id: "db-errors", class: problems.length ? "bad" : "ok" });
    if (problems.length) for (const x of problems) errors.append(el("li", { text: deckProblemText(x, names) }));
    else errors.append(el("li", { text: translate("deck.legal") }));
    const status = el("p", { id: "db-status", class: "hint" });
    const saved = decks.find((d) => d.id === draft.deckId);
    const unchanged = !!saved && deckName(saved) === draft.name && saved.instanceIds.length === draft.ids.length && saved.instanceIds.every((x, k) => x === draft.ids[k]);
    const isStarter = draft.deckId === STARTER_DECK;
    const save = async (asNew: boolean) => {
      const r = await p.saveDeck({ id: asNew ? undefined : (draft.deckId ?? undefined), name: draft.name.trim() || translate("deck.defaultName"), instanceIds: draft.ids });
      if (!r.ok) {
        status.textContent = translate("deck.notSaved", { why: r.errors.map((x) => deckProblemText(x, names)).join("; ") });
        status.classList.add("over");
        return;
      }
      this.draft = { deckId: r.deck.id, name: r.deck.name, ids: [...r.deck.instanceIds] };
      await this.refreshBar();
      await this.render();
      const st = document.getElementById("db-status");
      if (st) st.textContent = translate("deck.saved", { name: r.deck.name });
    };
    const saveBtn = button(translate("deck.save"), { id: "db-save" }, () => void this.track(save(false)));
    saveBtn.disabled = isStarter || !draft.deckId;
    saveBtn.title = isStarter ? translate("deck.starterLocked") : "";
    const saveAs = button(translate("deck.saveAs"), { id: "db-saveas" }, () => void this.track(save(true)));
    const use = button(translate(this.deckSel.value === draft.deckId ? "deck.used" : "deck.use"), { id: "db-use", class: "primary" }, () => {
      if (!draft.deckId) return;
      this.deckSel.value = draft.deckId;
      this.deckSel.dispatchEvent(new Event("change"));
      rerender();
    });
    use.disabled = !unchanged || problems.length > 0 || this.deckSel.value === draft.deckId;
    const del = button(translate("deck.delete"), { id: "db-delete" }, () => {
      if (!draft.deckId || isStarter) return;
      const id = draft.deckId;
      void this.track(
        p.deleteDeck(id).then(async () => {
          if (this.deckSel.value === id) this.deckSel.value = STARTER_DECK;
          this.draft = null;
          await this.refreshBar();
          await this.render();
        }),
      );
    });
    del.disabled = !draft.deckId || isStarter;
    const fresh = button(translate("deck.copy"), { id: "db-new" }, () => {
      this.draft = { deckId: null, name: translate("deck.copyName", { name: draft.name }), ids: [...draft.ids] };
      rerender();
    });
    const deck = el(
      "section",
      { class: "db-deck" },
      el("h3", { text: translate("deck.title") }),
      el("div", { class: "p-row" }, pickSel, fresh),
      el("label", {}, translate("deck.name"), nameIn),
      el("p", { id: "db-count", class: draft.ids.length === DEFAULT_TABLES.cards.deck_rules.deck_size ? "" : "over", text: translate("deck.count", { n: draft.ids.length, size: DEFAULT_TABLES.cards.deck_rules.deck_size }) }),
      deckList,
      errors,
      el("div", { class: "row" }, saveBtn, saveAs, use, del),
      status,
    );
    return el("div", { class: "ps-cols", id: "deck-builder" }, coll, deck);
  }

  private async collectionView(p: ProfileService): Promise<HTMLElement> {
    const cards = await p.listCards();
    const sorted = [...cards].sort((a, b) => Number(a.accountBound) - Number(b.accountBound) || (a.acquiredAt < b.acquiredAt ? 1 : a.acquiredAt > b.acquiredAt ? -1 : a.instanceId < b.instanceId ? 1 : -1));
    const list = el("div", { class: "coll-list" });
    for (const c of sorted) list.append(cardRow(c));
    const stamped = cards.filter((c) => c.stamp).length;
    return el("div", { id: "collection" }, el("p", { class: "hint", text: translate("collection.summary", { n: cards.length, recovered: translate("collection.recovered", { n: stamped }), starter: translate("collection.starter", { n: cards.length - stamped }) }) }), list);
  }

  private crateView(o: CrateOpening): HTMLElement {
    return el(
      "div",
      { class: "crate-open", "data-crate": o.crate.id },
      el("p", { class: "lore", text: crateLoreText(o.crate) }),
      el("div", { class: "coll-list" }, ...o.cards.map(cardRow)),
    );
  }

  private async cratesView(p: ProfileService): Promise<HTMLElement> {
    const [tickets, crates, cards] = await Promise.all([p.listTickets(), p.listCrates(), p.listCards()]);
    const byId = new Map(cards.map((c) => [c.instanceId, c]));
    const result = el("div", { id: "cr-result" });
    const open = button(translate("crates.open"), { id: "cr-open", class: "primary" }, () => {
      open.disabled = true;
      void this.track(
        p.openCrate().then(
          async (o) => {
            await this.refreshBar();
            await this.render();
            document.getElementById("cr-result")?.replaceChildren(this.crateView(o));
          },
          (e) => {
            this.d.toast(errorText(e));
            open.disabled = false;
          },
        ),
      );
    });
    open.disabled = tickets.length === 0;
    const past = el("div", { class: "crate-list" });
    for (const c of [...crates].reverse()) {
      past.append(
        el(
          "div",
          { class: "crate-item", "data-crate": c.id },
          el("p", { class: "lore", text: crateLoreText(c) }),
          el("p", { class: "hint", text: c.instanceIds.map((i) => cardName(byId.get(i)?.cardId ?? null)).join(", ") }),
        ),
      );
    }
    return el(
      "div",
      { id: "crates" },
      el("p", { id: "cr-tickets", text: translate("crates.tickets", { n: tickets.length }) }),
      el("p", { class: "hint", text: translate("crates.hint") }),
      open,
      result,
      el("h3", { text: translate("crates.opened", { n: crates.length }) }),
      past,
    );
  }

  private async historyView(p: ProfileService): Promise<HTMLElement> {
    const items = await p.listMatches();
    const list = el("div", { class: "hist-list" });
    for (const m of items) {
      const s = m.summary;
      const where = placeLabel(s.district, s.city);
      const dl = button(translate("match.downloadRecord"), { class: "small hist-dl" }, () => {
        void this.track(
          p.getMatch(s.matchId).then((r) => {
            if (!r?.runRecord) {
              this.d.toast(translate("history.noRecord"));
              return;
            }
            saveFile(JSON.stringify(r.runRecord), `zombie-td-run-${slug(where)}-${m.claimedAt.slice(0, 10)}-${s.matchId.slice(0, 8)}.json`);
          }),
        );
      });
      // Replay: reads the stored record only (the viewer never writes the profile).
      const rp = button(translate("history.replay"), { class: "small hist-replay" }, () => {
        void this.track(
          p.getMatch(s.matchId).then((r) => {
            if (!r?.runRecord) {
              this.d.toast(translate("history.noRecord"));
              return;
            }
            this.closeScreen();
            this.d.openReplay?.(JSON.stringify(r.runRecord), `${where} · ${m.claimedAt.slice(0, 10)}`);
          }),
        );
      });
      const outcome = m.cleared ? translate("history.cleared") : translate("history.abandoned", { wave: s.furthestWave });
      list.append(
        el(
          "div",
          { class: "hist-item", "data-match": s.matchId },
          el("strong", { text: `${where} · ${tierLabel(s.tier)}` }),
          el("span", { class: m.cleared ? "hist-outcome won" : "hist-outcome", text: outcome }),
          el("span", {
            class: "hint",
            text: [
              m.claimedAt.slice(0, 10),
              translate("replay.wavesWon", { n: s.wavesWon }),
              translate("history.retries", { n: s.retries }),
              translate("stamp.saved", { n: s.savedPerWave.length ? Math.max(...s.savedPerWave) : 0 }),
              translate("history.tickets", { n: m.payout.total }),
              s.mvpCard ? translate("stamp.mvp", { card: cardName(s.mvpCard) }) : null,
            ]
              .filter(Boolean)
              .join(" · "),
          }),
          el("span", { class: "hist-buttons" }, rp, dl),
        ),
      );
    }
    return el(
      "div",
      { id: "history" },
      el("p", { class: "hint", text: items.length ? translate("history.count", { n: items.length }) : translate("history.none") }),
      list,
    );
  }

  private async progressView(p: ProfileService): Promise<HTMLElement> {
    const [tiers, achievements, matches] = await Promise.all([p.tiers(), p.achievements(), p.listMatches()]);
    const tierList = el("ul", { id: "pr-tiers" });
    for (const t of TIERS) {
      const unlocked = tiers.unlocked.includes(t);
      const k = DEFAULT_TABLES.difficulty[t];
      tierList.append(
        el(
          "li",
          { class: unlocked ? "unlocked" : "locked", "data-tier": t },
          translate(unlocked ? "progress.tierUnlocked" : "progress.tierLocked", { tier: tierLabel(t), k: k.population_multiplier }),
          el("span", { class: "hint", text: translate("progress.tierSoon", { outbreak: k.outbreak_scale, fatigue: k.fatigue_scale }) }),
        ),
      );
    }
    const cities = new Map<string, { city: string; cityId?: string }>();
    for (const m of matches) if (m.cleared && m.summary.city) cities.set(m.summary.cityId ?? m.summary.city, { city: m.summary.city, cityId: m.summary.cityId });
    const cityList = el("div", { id: "pr-cities" });
    for (const c of cities.values()) {
      const pr = await p.cityProgress(c.city, c.cityId);
      const best = TIERS.filter((t) => pr.fractionByTier[t] > 0);
      cityList.append(
        el(
          "div",
          { class: "city-item", "data-city": pr.cityKey },
          el("strong", { text: pr.city }),
          pr.provisional ? el("span", { class: "provisional", title: translate("progress.provisionalTip", { area: pr.areaKm2 }), text: translate("progress.provisional") }) : null,
          el("span", { class: "hint", text: best.length ? best.map((t) => `${tierLabel(t)} ${formatNumber(pr.fractionByTier[t], PERCENT)}`).join(" · ") : translate("progress.nothingDefended") }),
          el("span", { class: "hint", text: translate("progress.area", { area: pr.areaKm2 }) + (pr.clearedTiers.length ? translate("progress.cleared", { tiers: pr.clearedTiers.map((t) => tierLabel(t)).join(", ") }) : "") }),
        ),
      );
    }
    const achList = el("ul", { id: "pr-achievements" });
    for (const a of achievements) achList.append(el("li", { class: "ach-item" }, translate("progress.achievement", { city: a.city, tier: tierLabel(a.tier) }), a.provisional ? el("span", { class: "provisional", text: translate("progress.provisional") }) : null));
    if (!achievements.length) achList.append(el("li", { class: "hint", text: translate("progress.noAchievement") }));
    return el(
      "div",
      { id: "progress" },
      el("h3", { text: translate("progress.tiers") }),
      tierList,
      el("h3", { text: translate("progress.cities") }),
      cityList,
      el("h3", { text: translate("progress.achievements") }),
      achList,
      this.profile?.recoveryCode ? await this.accountView(this.profile) : null,
    );
  }

  // The account on the server (DECISIONS.md, "Passkeys", "Email and
  // password"). A guest: create an account with a passkey or an email and
  // a password, sign in with either, its recovery code to copy
  // and a field to switch to another guest's code. A registered user: its
  // display name, passkeys, password, authenticator app and sessions. Both: sign out (here or
  // everywhere).
  private async accountView(profile: RemoteProfile): Promise<HTMLElement> {
    const me = await profile.me();
    const status = el("p", { id: "pa-status", class: "hint" });
    const act = (fn: () => Promise<void>) => void this.track(fn().catch((e) => void (status.textContent = accountError(e))));
    const reopen = async () => {
      this.draft = null;
      await this.open();
      if (this.screen) await this.render();
    };
    // A guest's session is its only way in: its recovery code is this
    // session's token, so it stops working too (DECISIONS.md, "Sessions").
    const signOut = (everywhere: boolean) =>
      void this.track(
        (async () => {
          const key = me.registered ? (everywhere ? "account.confirmSignOutAllRegistered" : "account.confirmSignOutRegistered") : everywhere ? "account.confirmSignOutAll" : "account.confirmSignOut";
          if (!confirm(translate(key))) return;
          await profile.signOut(everywhere);
          await reopen();
        })().catch((e) => void (status.textContent = translate("account.signOutFailed", { error: errorText(e) }))),
      );
    const signOutRow = el(
      "div",
      { class: "p-row" },
      button(translate("account.signOut"), { id: "pa-sign-out", class: "small" }, () => signOut(false)),
      button(translate("account.signOutAll"), { id: "pa-sign-out-all", class: "small" }, () => signOut(true)),
    );
    if (me.registered) return this.registeredView(profile, me, act, signOutRow, status, reopen);

    const name = el("input", { id: "pa-name", type: "text", autocomplete: "off", maxlength: "20", value: `Survivor-${1000 + Math.floor(Math.random() * 9000)}`, "aria-label": translate("account.displayName") });
    const create = button(translate("account.create"), { id: "pa-create", class: "small" }, () =>
      act(async () => {
        if (!DISPLAY_NAME.test(name.value)) return void (status.textContent = translate("account.badName"));
        await profile.createAccount(name.value);
        await this.render();
      }),
    );
    const email = el("input", { id: "pa-email", type: "email", autocomplete: "username", placeholder: translate("account.email"), "aria-label": translate("account.email") });
    const password = el("input", { id: "pa-password", type: "password", autocomplete: "new-password", placeholder: translate("account.password"), "aria-label": translate("account.password") });
    const createWithPassword = button(translate("account.createWithPassword"), { id: "pa-create-password", class: "small" }, () =>
      act(async () => {
        if (!DISPLAY_NAME.test(name.value)) return void (status.textContent = translate("account.badName"));
        await profile.setPassword({ displayName: name.value, email: email.value, password: password.value });
        await this.render();
      }),
    );
    const code = profile.recoveryCode;
    /// The recovery code, read-only, with a button that copies it.
    const codeRow = (id: string, copyId: string) => {
      const shown = el("input", { id, type: "text", readonly: "", value: code, "aria-label": translate("account.code") });
      const copy = button(translate("account.copy"), { id: copyId, class: "small" }, () => {
        shown.select();
        // No clipboard API outside a secure context: the code stays selected.
        Promise.resolve(code).then((c) => navigator.clipboard.writeText(c)).then(
          () => (status.textContent = translate("account.copied")),
          () => (status.textContent = translate("account.copyByHand")),
        );
      });
      return el("div", { class: "p-row" }, shown, copy);
    };
    // Signing in with progress (a match, or a card beyond the starter deck)
    // asks first: merge this guest into the account, or keep it apart on its
    // recovery code, shown to copy before switching (DECISIONS.md, "Merging
    // a guest"). Without progress it just switches.
    const switchTo = async (token: string) => {
      localStorage.setItem(TOKEN_KEY, token);
      await reopen();
    };
    const signIn = async ({ token, displayName: name }: SignedIn) => {
      if (!(await hasProgress(profile))) return switchTo(token);
      section.querySelector("#pa-merge")?.remove();
      const ask = el(
        "div",
        { id: "pa-merge" },
        el("p", { text: translate("account.mergeAsk", { name }) }),
        el(
          "div",
          { class: "p-row" },
          button(translate("account.merge"), { id: "pa-merge-yes", class: "small" }, () => act(async () => (await mergeGuest(token, code), await switchTo(token)))),
          button(translate("account.keepApart"), { id: "pa-keep-apart", class: "small" }, () =>
            ask.replaceChildren(
              el("p", { text: translate("account.keptApart") }),
              codeRow("pa-keep-code", "pa-keep-copy"),
              button(translate("account.continueAs", { name }), { id: "pa-keep-go", class: "small" }, () => act(() => switchTo(token))),
            ),
          ),
        ),
      );
      status.before(ask);
    };
    // The field's autofill offers the site's passkeys (conditional
    // mediation), once the field is on the page. Not tracked: it waits for
    // the player for as long as the page lives, and a new ceremony aborts it.
    const field = el("input", { id: "pa-sign-in-name", type: "text", autocomplete: "username webauthn", placeholder: translate("account.displayName"), "aria-label": translate("account.displayName") });
    void browserSupportsWebAuthnAutofill()
      .then(async (ok) => {
        await new Promise((r) => setTimeout(r));
        if (ok && field.isConnected) await signIn(await signInWithPasskey(true));
      })
      .catch((e) => void (isAbort(e) || (status.textContent = accountError(e))));
    const loginEmail = el("input", { id: "pa-login-email", type: "email", autocomplete: "username", placeholder: translate("account.email"), "aria-label": translate("account.email") });
    const loginPassword = el("input", { id: "pa-login-password", type: "password", autocomplete: "current-password", placeholder: translate("account.password"), "aria-label": translate("account.password") });
    // Shown once the password is right but the account's authenticator app
    // asks for its code (DECISIONS.md, "Authenticator codes").
    const loginOtp = el("input", { id: "pa-login-otp", type: "text", inputmode: "numeric", autocomplete: "one-time-code", hidden: "", placeholder: translate("account.totpCode"), "aria-label": translate("account.totpCode") });
    const passwordSignIn = async () => {
      const r = await signInWithPassword(loginEmail.value, loginPassword.value, loginOtp.value || undefined);
      if ("token" in r) return signIn(r);
      loginOtp.hidden = false;
      loginOtp.focus();
      status.textContent = translate("account.codeNeeded");
    };
    const other = el("input", { id: "pa-other", type: "text", autocomplete: "off", "aria-label": translate("account.other") });
    const use = button(translate("account.use"), { id: "pa-use", class: "small" }, () => {
      void this.track(
        (async () => {
          const next = other.value.trim();
          if (next === code) return void (status.textContent = translate("account.same"));
          const problem = await recoveryCodeProblem(next).catch((e) => translate("account.checkFailed", { error: errorText(e) }));
          if (problem) return void (status.textContent = problem);
          if (!confirm(translate("account.confirmSwitch"))) return;
          localStorage.setItem(TOKEN_KEY, next);
          await reopen();
        })(),
      );
    });
    const section = el(
      "section",
      { id: "account" },
      el("h3", { text: translate("account.title") }),
      el("p", { class: "hint", text: translate("account.createHint") }),
      el("div", { class: "p-row" }, name, create),
      el("p", { class: "hint", text: translate("account.passwordHint") }),
      el("div", { class: "p-row" }, email, password, createWithPassword),
      el("p", { class: "hint", text: translate("account.signInHint") }),
      el(
        "div",
        { class: "p-row" },
        field,
        button(translate("account.signIn"), { id: "pa-sign-in", class: "small" }, () => act(async () => signIn(await signInWithPasskey()))),
      ),
      el("div", { class: "p-row" }, loginEmail, loginPassword, loginOtp, button(translate("account.signInWithPassword"), { id: "pa-login", class: "small" }, () => act(passwordSignIn))),
      me.googleSignIn ? el("p", { class: "hint", text: translate("account.googleHint") }) : null,
      me.googleSignIn ? el("div", { class: "p-row" }, button(translate("account.google"), { id: "pa-google", class: "small" }, () => act(() => profile.startGoogle()))) : null,
      el("p", { class: "hint", text: translate("account.intro") }),
      codeRow("pa-code", "pa-copy"),
      el("p", { class: "hint", text: translate("account.useHint") }),
      el("div", { class: "p-row" }, other, use),
      signOutRow,
      status,
    );
    const pending = this.pendingSignIn;
    this.pendingSignIn = null;
    if (pending) act(() => signIn(pending));
    return section;
  }

  // A registered user: its display name (renamable), its passkeys (rename,
  // remove, add another: right after registering the one passkey is the
  // only way in, so a second is suggested), its sessions, and deleting it.
  private registeredView(profile: RemoteProfile, me: Me, act: (fn: () => Promise<void>) => void, signOutRow: HTMLElement, status: HTMLElement, reopen: () => Promise<void>): HTMLElement {
    const done = async () => void (await this.render());
    // Registered through Google with a name that was taken: it picks one,
    // from Google's when that can be one.
    const suggested = DISPLAY_NAME.test(me.name) ? me.name : `Survivor-${1000 + Math.floor(Math.random() * 9000)}`;
    const display = el("input", { id: "pa-display", type: "text", autocomplete: "off", maxlength: "20", value: me.displayName ?? suggested, "aria-label": translate("account.displayName") });
    const rename = button(translate("account.rename"), { id: "pa-rename", class: "small" }, () =>
      act(async () => {
        await profile.rename(display.value);
        if (me.displayName === null) return done();
        status.textContent = translate("account.renamed");
      }),
    );
    const google = me.googleSignIn
      ? [
          el("h4", { text: "Google" }),
          el("p", { id: "pa-google-status", class: "hint", text: translate(me.methods.google ? "account.googleLinked" : "account.googleNotLinked") }),
          el(
            "div",
            { class: "p-row" },
            me.methods.google
              ? button(translate("account.unlinkGoogle"), { id: "pa-unlink-google", class: "small" }, () =>
                  act(async () => {
                    if (!confirm(translate("account.confirmUnlinkGoogle"))) return;
                    await profile.unlinkGoogle();
                    await done();
                  }),
                )
              : button(translate("account.linkGoogle"), { id: "pa-google", class: "small" }, () => act(() => profile.startGoogle())),
          ),
        ]
      : [];
    const passkeys = el("ul", { id: "pa-passkeys" });
    for (const pk of me.methods.passkeys) {
      const label = pk.name ?? translate("account.passkey");
      passkeys.append(
        el(
          "li",
          { class: "pa-passkey", "data-id": pk.id },
          el("strong", { text: label }),
          el("span", { class: "hint", text: ` ${translate("account.passkeyCreated", { date: day(pk.createdAt) })} · ${translate(pk.synced ? "account.synced" : "account.notSynced")} ` }),
          button(translate("account.rename"), { class: "small pa-passkey-rename" }, () =>
            act(async () => {
              const n = prompt(translate("account.passkeyName"), label);
              if (n === null) return;
              await profile.renamePasskey(pk.id, n);
              await done();
            }),
          ),
          button(translate("account.remove"), { class: "small pa-passkey-remove" }, () =>
            act(async () => {
              if (!confirm(translate("account.confirmRemove", { name: label }))) return;
              await profile.removePasskey(pk.id);
              await done();
            }),
          ),
        ),
      );
    }
    const newEmail = el("input", { id: "pa-pw-email", type: "email", autocomplete: "username", value: me.email ?? "", placeholder: translate("account.email"), "aria-label": translate("account.email") });
    const current = el("input", { id: "pa-pw-current", type: "password", autocomplete: "current-password", placeholder: translate("account.currentPassword"), "aria-label": translate("account.currentPassword") });
    const newPassword = el("input", { id: "pa-pw-new", type: "password", autocomplete: "new-password", placeholder: translate("account.newPassword"), "aria-label": translate("account.newPassword") });
    // Deleting the account (DECISIONS.md, "Deleting an account"): a warning,
    // then the display name typed; an old session signs in again first, with
    // the password typed beside the button if there is one, else a passkey.
    // Google is not offered there: its sign-in leaves the page.
    const deletePassword = me.email
      ? el("input", { id: "pa-delete-password", type: "password", autocomplete: "current-password", placeholder: translate("account.deletePassword"), "aria-label": translate("account.deletePassword") })
      : null;
    // A password sign-in again: the authenticator app's code asked for when needed.
    const passwordToken = async (password: string) => {
      let r = await signInWithPassword(me.email!, password);
      if (!("token" in r)) r = await signInWithPassword(me.email!, password, prompt(translate("account.codePrompt")) ?? undefined);
      if (!("token" in r)) throw new Error(translate("account.codeNeeded"));
      return r.token;
    };
    const remove = button(translate("account.delete"), { id: "pa-delete", class: "small" }, () =>
      act(async () => {
        if (!confirm(translate("account.confirmDelete"))) return;
        const typed = prompt(translate("account.typeName", { name: me.displayName ?? "" }));
        if (typed === null) return;
        if (typed !== me.displayName) return void (status.textContent = translate("account.wrongName"));
        await profile.deleteAccount(typed, () => {
          status.textContent = translate("account.reauth");
          if (me.methods.google && !me.methods.passkeys.length && !deletePassword) throw new Error(translate("account.reauthGoogle"));
          return deletePassword?.value ? passwordToken(deletePassword.value) : signInWithPasskey().then((r) => r.token);
        });
        await reopen();
      }),
    );
    // An authenticator app on the password sign-in (DECISIONS.md,
    // "Authenticator codes"): set up (the otpauth URI as a QR code and a
    // link, the secret as text), turned on by a first code; the backup
    // codes shown once.
    const totpArea = el("div", { id: "pa-totp" });
    const totpCode = () => el("input", { id: "pa-totp-code", type: "text", inputmode: "numeric", autocomplete: "one-time-code", placeholder: translate("account.totpCode"), "aria-label": translate("account.totpCode") });
    const showBackupCodes = (codes: string[]) => {
      const list = el("textarea", { id: "pa-totp-backup", readonly: "", rows: "5", "aria-label": translate("account.backupCodes") });
      list.value = codes.join("\n");
      const copy = button(translate("account.copyCodes"), { id: "pa-totp-copy", class: "small" }, () => {
        list.select();
        navigator.clipboard.writeText(list.value).then(
          () => (status.textContent = translate("account.codesCopied")),
          () => (status.textContent = translate("account.codesByHand")),
        );
      });
      totpArea.replaceChildren(el("p", { class: "hint", text: translate("account.backupCodesHint") }), list, el("div", { class: "p-row" }, copy, button(translate("account.done"), { id: "pa-totp-done", class: "small" }, () => act(done))));
    };
    if (me.methods.twoFactor) {
      const code = totpCode();
      totpArea.append(
        el("p", { class: "hint", text: translate("account.totpOn") }),
        el(
          "div",
          { class: "p-row" },
          code,
          button(translate("account.totpRegenerate"), { id: "pa-totp-regen", class: "small" }, () => act(async () => showBackupCodes(await profile.newBackupCodes(code.value)))),
          button(translate("account.totpDisable"), { id: "pa-totp-disable", class: "small" }, () =>
            act(async () => {
              await profile.disableAuthenticator(code.value);
              await done();
            }),
          ),
        ),
      );
    } else {
      const setup = button(translate("account.totpSetup"), { id: "pa-totp-setup", class: "small" }, () =>
        act(async () => {
          const { secret, uri } = await profile.setupAuthenticator();
          const code = totpCode();
          totpArea.replaceChildren(
            el("p", { class: "hint", text: translate("account.totpScan") }),
            el("img", { id: "pa-totp-qr", class: "totp-qr", src: `data:image/svg+xml,${encodeURIComponent(renderSVG(uri))}`, alt: translate("account.totpQr") }),
            el("p", {}, el("a", { id: "pa-totp-uri", href: uri, text: translate("account.totpOpen") })),
            el("div", { class: "p-row" }, el("input", { id: "pa-totp-secret", type: "text", readonly: "", value: secret, "aria-label": translate("account.totpSecret") })),
            el("div", { class: "p-row" }, code, button(translate("account.totpEnable"), { id: "pa-totp-enable", class: "small" }, () => act(async () => showBackupCodes(await profile.enableAuthenticator(code.value))))),
          );
        }),
      );
      totpArea.append(el("p", { class: "hint", text: translate("account.totpHint") }), el("div", { class: "p-row" }, setup));
    }
    const sessions = el("ul", { id: "pa-sessions" });
    for (const s of me.sessions) sessions.append(el("li", { class: s.current ? "current" : undefined, text: translate(s.current ? "account.sessionCurrent" : "account.session", { browser: s.userAgent ?? "?", date: day(s.createdAt) }) }));
    return el(
      "section",
      { id: "account", class: "registered" },
      el("h3", { text: translate("account.title") }),
      me.displayName === null ? el("p", { id: "pa-pick-name", class: "hint", text: translate("account.pickName") }) : null,
      el("div", { class: "p-row" }, display, rename),
      el("h4", { text: translate("account.passkeys") }),
      passkeys,
      me.methods.passkeys.length === 1 ? el("p", { id: "pa-second", class: "hint", text: translate("account.addSecond") }) : null,
      el(
        "div",
        { class: "p-row" },
        button(translate("account.addPasskey"), { id: "pa-add-passkey", class: "small" }, () =>
          act(async () => {
            await profile.addPasskey();
            await done();
          }),
        ),
      ),
      el("h4", { text: translate("account.passwordTitle") }),
      el("p", { class: "hint", text: me.email ? translate("account.passwordSet", { email: me.email }) : translate("account.passwordHint") }),
      el("div", { class: "p-row" }, newEmail, me.email ? current : null, newPassword),
      el(
        "div",
        { class: "p-row" },
        button(translate(me.email ? "account.changePassword" : "account.setPassword"), { id: "pa-pw-set", class: "small" }, () =>
          act(async () => {
            await profile.setPassword({ email: newEmail.value, password: newPassword.value, currentPassword: me.email ? current.value : undefined });
            await done();
          }),
        ),
        me.email
          ? button(translate("account.removePassword"), { id: "pa-pw-remove", class: "small" }, () =>
              act(async () => {
                if (!confirm(translate("account.confirmRemovePassword"))) return;
                await profile.removePassword();
                await done();
              }),
            )
          : null,
      ),
      me.twoFactorOffered && me.email ? el("h4", { text: translate("account.totpTitle") }) : null,
      me.twoFactorOffered && me.email ? totpArea : null,
      ...google,
      el("h4", { text: translate("account.sessions") }),
      sessions,
      signOutRow,
      el("div", { class: "p-row" }, deletePassword, remove),
      status,
    );
  }

  // ------------------------------------------------------------- coverage

  private setCoverageVisible(on: boolean) {
    const m = this.d.map;
    if (m.getLayer("coverage-fill")) {
      m.setLayoutProperty("coverage-fill", "visibility", on && this.coverageOn ? "visible" : "none");
      m.setLayoutProperty("coverage-line", "visibility", on && this.coverageOn ? "visible" : "none");
    }
  }

  private ensureCoverageLayer(): GeoJSONSource | null {
    const m = this.d.map;
    if (!m.isStyleLoaded() && !m.getSource("coverage")) return null;
    if (!m.getSource("coverage")) {
      m.addSource("coverage", { type: "geojson", data: { type: "FeatureCollection", features: [] } });
      const color = ["match", ["get", "tier"], ...TIERS.flatMap((t) => [t, TIER_COLORS[t]]), "#888"] as unknown as string;
      m.addLayer({ id: "coverage-fill", type: "fill", source: "coverage", paint: { "fill-color": color, "fill-opacity": 0.28 } });
      m.addLayer({ id: "coverage-line", type: "line", source: "coverage", paint: { "line-color": color, "line-width": 1, "line-opacity": 0.6 } });
    }
    return m.getSource("coverage") as GeoJSONSource;
  }

  private async refreshCoverage() {
    const seq = ++this.coverageSeq;
    const p = this.profile;
    const m = this.d.map;
    if (!p) return;
    if (!this.coverageOn) {
      (m.getSource("coverage") as GeoJSONSource | undefined)?.setData({ type: "FeatureCollection", features: [] });
      this.coverageCount = 0;
      this.setCoverageVisible(false);
      return;
    }
    if (!m.isStyleLoaded() && !m.getSource("coverage")) {
      m.once("idle", () => void this.refreshCoverage());
      return;
    }
    const b = m.getBounds();
    const cells = await p.coverageInBox({ south: b.getSouth(), west: b.getWest(), north: b.getNorth(), east: b.getEast() });
    if (seq !== this.coverageSeq) return;
    const src = this.ensureCoverageLayer();
    if (!src) return;
    src.setData({
      type: "FeatureCollection",
      features: cells.map((c) => ({
        type: "Feature" as const,
        properties: { tier: c.tier },
        geometry: {
          type: "Polygon" as const,
          coordinates: [
            [
              [c.bounds.west, c.bounds.south],
              [c.bounds.east, c.bounds.south],
              [c.bounds.east, c.bounds.north],
              [c.bounds.west, c.bounds.north],
              [c.bounds.west, c.bounds.south],
            ],
          ],
        },
      })),
    });
    this.coverageCount = cells.length;
    this.setCoverageVisible(document.body.dataset.screen !== "game");
  }

  // ------------------------------------------------------------- test hook

  hook(): ProfileHook {
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const ui = this;
    const need = () => {
      if (!ui.profile) throw new Error(`no profile: ${ui.error}`);
      return ui.profile;
    };
    return {
      get ready() {
        return !!ui.profile;
      },
      get persistent() {
        return ui.profile ? ui.profile.persistent : null;
      },
      get error() {
        return ui.error;
      },
      get match() {
        const c = ui.tracker.current;
        return c ? { matchId: c.matchId, tier: c.tier, deckId: c.deckId, deck: [...c.deck], populationMultiplier: c.populationMultiplier, hometown: c.hometown, city: c.place.city, district: c.place.district, claimed: c.claimed, live: c.live } : null;
      },
      get coverageDrawn() {
        return ui.coverageOn ? ui.coverageCount : 0;
      },
      get screen() {
        return ui.screen;
      },
      get payoutText() {
        if (!ui.payout.hidden) return ui.payout.textContent;
        if (!ui.rPayout.hidden) return ui.rPayout.textContent;
        return null;
      },
      async state() {
        await ui.ready;
        const p = need();
        const [cards, tickets, decks, tiers, matches, info, ach] = await Promise.all([p.listCards(), p.listTickets(), p.listDecks(), p.tiers(), p.listMatches(), p.info(), p.achievements()]);
        return {
          cards,
          tickets: tickets.length,
          decks,
          activeDeckId: ui.deckSel.value,
          tier: ui.tierSel.value as Tier,
          unlocked: tiers.unlocked,
          highestCleared: tiers.highestCleared,
          history: matches.length,
          hometownCrateClaimed: info.hometownCrateClaimed,
          achievements: ach.length,
        };
      },
      async settle() {
        await ui.ready;
        for (let i = 0; i < 4; i++) {
          await ui.tracker.settle();
          while (ui.busy.size) await Promise.allSettled([...ui.busy]);
        }
      },
      claims: () =>
        ui.tracker.claims.map((n) => ({
          matchId: n.ctx.matchId,
          reason: n.reason,
          paid: n.claim.paid,
          total: n.claim.payout.total,
          noRetryBonus: n.claim.payout.noRetryBonus,
          unlocked: [...n.claim.unlockedTiers],
          cleared: n.summary.wavesWon >= 8,
        })),
      openScreen: (name) => ui.openScreen(name),
      closeScreen: () => ui.closeScreen(),
      setTier(t) {
        ui.tierSel.value = t;
        ui.tierSel.dispatchEvent(new Event("change"));
      },
      setDeck(id) {
        ui.deckSel.value = id;
        ui.deckSel.dispatchEvent(new Event("change"));
      },
      setHometown(on) {
        ui.home.checked = on;
      },
      async fastForwardClear() {
        const snap = ui.d.snapshot();
        const ctx = ui.tracker.current;
        if (!snap || !ctx) return null;
        const civ = snap.status.stats.civilians;
        const results = Array.from({ length: 8 }, (_, i) => ({ ...(snap.results[0] ?? ({} as never)), wave: i + 1, won: true, end_civilians: civ, start_civilians: civ }));
        const fake: MatchSnapshot = { ...snap, results, status: { ...snap.status, phase: "match_won", wave: 8 } };
        const r = await ui.tracker.claim("cleared", fake);
        return r ? { paid: r.claim.paid, total: r.claim.payout.total, unlocked: [...r.claim.unlockedTiers] } : null;
      },
      async claimAgain(matchId) {
        const p = need();
        const m = await p.getMatch(matchId);
        if (!m) throw new Error(`no match ${matchId}`);
        return p.claimMatch(m.summary, m.runRecord);
      },
      getMatch: (id) => need().getMatch(id),
      exportProfile: () => need().exportProfile(),
      importProfile: (data) => need().importProfile(data),
      refresh: () => ui.refreshBar(),
    };
  }
}
