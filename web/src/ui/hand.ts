// The hand during a match: one element per hand card (cost, name, kind,
// rarity, the card's text), its keep control, and the read-only replay
// variant. It only draws the state it is given and reports clicks through
// callbacks: what a selection or a keep mark does is main.ts's.

import type { HandCard } from "../protocol";

/** What the hand shows. */
export interface HandState {
  cards: HandCard[];
  /** The card's text (cards.json) by card id. */
  text: (card: string) => string;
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

/** One hand card as drawn. `keep`: the keep control's label and state, or
 *  in a replay the "Kept" mark (null: none). */
export interface HandCardView {
  handIndex: number;
  card: string;
  className: string;
  ariaLabel: string;
  cost: string;
  name: string;
  kind: string;
  rarity: string;
  text: string;
  keep: { on: boolean; label: string; button: boolean } | null;
}

const KEEP_TITLE = "Keep this card for the next wave (up to 2); the others are discarded";

/** The hand cards as drawn, in hand order (pure). */
export function handCardViews(s: HandState): HandCardView[] {
  const out: HandCardView[] = [];
  for (const c of s.cards) {
    if (s.hidden === c.hand_index) continue;
    const isKept = s.kept.includes(c.hand_index);
    out.push({
      handIndex: c.hand_index,
      card: c.card,
      className: `hcard rarity-${c.rarity}${c.playable ? "" : " unplayable"}${s.selected === c.hand_index ? " selected" : ""}${s.readonly ? " readonly" : ""}`,
      ariaLabel: `${c.name}, ${c.kind}, cost ${c.cost}`,
      cost: String(c.cost),
      name: c.name,
      kind: c.kind === "tactical" ? "tactical · wave" : `${c.kind} · prep`,
      rarity: c.rarity,
      text: s.text(c.card),
      keep: s.readonly
        ? isKept
          ? { on: true, label: "Kept", button: false }
          : null
        : { on: isKept, label: isKept ? "Kept for next wave" : "Keep", button: true },
    });
  }
  return out;
}

export class HandUi {
  constructor(
    private readonly el: HTMLElement,
    private readonly cb: HandCallbacks,
  ) {}

  /** Redraw the hand. The keyboard focus stays on the same card (or its
   *  Keep button) across the rebuild. */
  render(s: HandState) {
    const el = this.el;
    const focused = el.contains(document.activeElement) ? (document.activeElement as HTMLElement) : null;
    const focusIndex = focused?.closest<HTMLElement>(".hcard")?.dataset.index;
    const focusKeep = !!focused?.classList.contains("c-keep");
    el.replaceChildren();
    for (const v of handCardViews(s)) {
      const b = document.createElement("div");
      b.className = v.className;
      b.dataset.card = v.card;
      b.dataset.index = String(v.handIndex);
      b.setAttribute("role", "button");
      b.setAttribute("aria-label", v.ariaLabel);
      b.tabIndex = 0;
      b.innerHTML = `<span class="c-cost"></span><span class="c-name"></span><span class="c-kind"></span><span class="c-rarity"></span><span class="c-text"></span>`;
      (b.querySelector(".c-cost") as HTMLElement).textContent = v.cost;
      (b.querySelector(".c-name") as HTMLElement).textContent = v.name;
      (b.querySelector(".c-kind") as HTMLElement).textContent = v.kind;
      (b.querySelector(".c-rarity") as HTMLElement).textContent = v.rarity;
      (b.querySelector(".c-text") as HTMLElement).textContent = v.text;
      b.addEventListener("click", () => this.cb.select(v.handIndex));
      // Enter or Space on the focused card selects it (and Space does not
      // also reach the window's pause shortcut).
      b.addEventListener("keydown", (ev) => {
        if (ev.target !== b || (ev.key !== "Enter" && ev.key !== " ")) return;
        ev.preventDefault();
        ev.stopPropagation();
        this.cb.select(v.handIndex);
      });
      if (!v.keep?.button) {
        // Read-only: the record's keep marks, no controls.
        if (v.keep) b.appendChild(Object.assign(document.createElement("span"), { className: "c-keep on", textContent: v.keep.label }));
        el.appendChild(b);
        continue;
      }
      const keep = document.createElement("button");
      keep.className = `c-keep${v.keep.on ? " on" : ""}`;
      keep.textContent = v.keep.label;
      keep.title = KEEP_TITLE;
      keep.addEventListener("click", (ev) => {
        ev.stopPropagation();
        this.cb.toggleKeep(v.handIndex);
      });
      b.appendChild(keep);
      el.appendChild(b);
      if (focusIndex === String(v.handIndex)) (focusKeep ? keep : b).focus();
    }
  }
}
