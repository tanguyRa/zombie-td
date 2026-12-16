// The hand during a match: one Poster card per hand card (picture, cost,
// phase, kind, name, rarity, card keywords, stat keywords, the optional
// sentence, and a badge when it can't be played now) with a glossary
// tooltip on every icon and card keyword, its keep control, and the read-only replay variant. It only draws
// the state it is given and reports clicks through callbacks: what a
// selection or a keep mark does is main.ts's.

import type { HandCard, MatchPhase } from "../protocol";
import { cardFace, cardText, glossary, unplayableBadge, type CardDef, type GameNumbers, type GlossaryId } from "./cardface";
import { cardArt } from "./cardart";
import { icon } from "./icons";
import { translate } from "../i18n";

/** What the hand shows. */
export interface HandState {
  cards: HandCard[];
  /** The card's definition (cards.json) by card id. */
  def: (card: string) => CardDef;
  /** The match phase, for the badge on a card that can't be played. */
  phase: MatchPhase;
  /** Hand index of the selected card, or null. */
  selected: number | null;
  /** Hand index of a card out of the hand meanwhile (the fence being
   *  placed, until Confirm or Cancel), or null. */
  hidden: number | null;
  /** Hand indices marked to keep for the next wave (pending clicks included). */
  kept: number[];
  /** A replay: the record's keep marks, no controls. */
  readonly: boolean;
}

/** The player's clicks on the hand. */
export interface HandCallbacks {
  select: (handIndex: number) => void;
  toggleKeep: (handIndex: number) => void;
}

const esc = (t: string) => t.replace(/[&<>"]/g, (ch) => `&#${ch.charCodeAt(0)};`);

/** A card part's tooltip (tooltip.ts) from the glossary, with the card's
 *  own numbers, and a tab stop so keyboard focus shows it too. */
function tipAttrs(id: GlossaryId, def: CardDef, n: GameNumbers, value = ""): string {
  const g = glossary(id);
  return ` tabindex="0" data-tip-icon="${g.icon}" data-tip-name="${esc(g.name)}" data-tip-value="${esc(value)}" data-tip="${esc(g.long(def, n))}"`;
}

/** The Poster face of a hand card, as HTML. Visually hidden texts keep the
 *  kind, rarity and keyword names readable from the DOM; every icon carries
 *  its glossary tooltip. */
function poster(c: HandCard, def: CardDef, phase: MatchPhase, n: GameNumbers): string {
  const art = cardArt(c.card, `a${c.hand_index}-`);
  const face = cardFace(def);
  const stats = face.stats
    .map(([k, v]) => `<span class="c-stat" data-kw="${k}"${tipAttrs(k, def, n, v)}>${icon(k)}<b>${esc(v)}</b><span class="sr"> ${esc(glossary(k).name)}</span></span>`)
    .join("");
  const badge = c.playable ? "" : `<span class="c-badge">${esc(unplayableBadge(face.phase, phase))}</span>`;
  return (
    (art ?? `<div class="c-art-fallback">${icon(c.kind)}</div>`) +
    `<span class="c-cost"${tipAttrs("cost", def, n, String(c.cost))}>${c.cost}</span>` +
    `<span class="c-phase" data-phase="${face.phase}"${tipAttrs(face.phase, def, n)}>${icon(face.phase)}<span class="sr">${esc(glossary(face.phase).name)}</span></span>` +
    `<div class="c-foot"><div class="c-title"><span class="c-kind"${tipAttrs(c.kind, def, n)}>${icon(c.kind)}<span class="sr">${esc(glossary(c.kind).name)}</span></span>` +
    `<span class="c-name">${esc(cardText(def, "name")!)}</span><span class="c-rarity"${tipAttrs(c.rarity, def, n)}>${icon("rarity")}<span class="sr">${esc(glossary(c.rarity).name)}</span></span></div>` +
    (def.keywords?.length ? `<div class="c-keywords">${def.keywords.map((k) => `<span${tipAttrs(k, def, n)}>${esc(glossary(k).name)}</span>`).join(" · ")}</div>` : "") +
    `<div class="c-stats">${stats}</div>${face.line ? `<div class="c-line">${esc(face.line)}</div>` : ""}</div>` +
    badge
  );
}

export class HandUi {
  constructor(
    private readonly el: HTMLElement,
    private readonly cb: HandCallbacks,
    /** The game numbers the keyword tooltips work out from. */
    private readonly numbers: GameNumbers,
  ) {}

  render(s: HandState) {
    const el = this.el;
    // Keep the keyboard focus on the same card across the rebuild.
    const focused = el.contains(document.activeElement) ? (document.activeElement as HTMLElement) : null;
    const focusIndex = focused?.closest<HTMLElement>(".hcard")?.dataset.index;
    const focusKeep = !!focused?.classList.contains("c-keep");
    el.replaceChildren();
    // The fan's geometry (style.css): each card's offset from the middle card.
    const shown = s.cards.filter((c) => s.hidden !== c.hand_index);
    const omax = (shown.length - 1) / 2;
    el.style.setProperty("--omax", String(omax));
    shown.forEach((c, i) => {
      const b = document.createElement("div");
      b.style.setProperty("--o", String(i - omax));
      b.className = `hcard ${c.kind} rarity-${c.rarity}${c.playable ? "" : " unplayable"}${s.selected === c.hand_index ? " selected" : ""}${s.readonly ? " readonly" : ""}`;
      b.dataset.card = c.card;
      b.dataset.index = String(c.hand_index);
      b.setAttribute("role", "button");
      const def = s.def(c.card);
      b.setAttribute("aria-label", `${cardText(def, "name")}, ${glossary(c.kind).name.toLowerCase()}, ${glossary("cost").name.toLowerCase()} ${c.cost}`);
      b.tabIndex = 0;
      b.innerHTML = poster(c, def, s.phase, this.numbers);
      b.addEventListener("click", () => this.cb.select(c.hand_index));
      // Enter or Space on the focused card selects it (and Space does not
      // also reach the window's pause shortcut).
      b.addEventListener("keydown", (ev) => {
        if (ev.target !== b || (ev.key !== "Enter" && ev.key !== " ")) return;
        ev.preventDefault();
        ev.stopPropagation();
        this.cb.select(c.hand_index);
      });
      const isKept = s.kept.includes(c.hand_index);
      const foot = b.querySelector(".c-foot") as HTMLElement;
      if (s.readonly) {
        // Read-only: the record's keep marks, no controls.
        if (isKept) foot.appendChild(Object.assign(document.createElement("span"), { className: "c-keep on", textContent: translate("match.keptReplay") }));
        el.appendChild(b);
        return;
      }
      const keep = document.createElement("button");
      keep.className = `c-keep${isKept ? " on" : ""}`;
      keep.textContent = translate(isKept ? "match.kept" : "match.keep");
      keep.title = translate("match.keepTip");
      keep.addEventListener("click", (ev) => {
        ev.stopPropagation();
        this.cb.toggleKeep(c.hand_index);
      });
      foot.appendChild(keep);
      el.appendChild(b);
      if (focusIndex === String(c.hand_index)) (focusKeep ? keep : b).focus();
    });
  }
}
