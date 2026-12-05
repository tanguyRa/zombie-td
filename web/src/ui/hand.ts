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

export class HandUi {
  constructor(
    private readonly el: HTMLElement,
    private readonly cb: HandCallbacks,
  ) {}

  render(s: HandState) {
    const el = this.el;
    // Keep the keyboard focus on the same card across the rebuild.
    const focused = el.contains(document.activeElement) ? (document.activeElement as HTMLElement) : null;
    const focusIndex = focused?.closest<HTMLElement>(".hcard")?.dataset.index;
    const focusKeep = !!focused?.classList.contains("c-keep");
    el.replaceChildren();
    for (const c of s.cards) {
      if (s.hidden === c.hand_index) continue;
      const b = document.createElement("div");
      b.className = `hcard rarity-${c.rarity}${c.playable ? "" : " unplayable"}${s.selected === c.hand_index ? " selected" : ""}${s.readonly ? " readonly" : ""}`;
      b.dataset.card = c.card;
      b.dataset.index = String(c.hand_index);
      b.setAttribute("role", "button");
      b.setAttribute("aria-label", `${c.name}, ${c.kind}, cost ${c.cost}`);
      b.tabIndex = 0;
      const kindLabel = c.kind === "tactical" ? "tactical · wave" : `${c.kind} · prep`;
      b.innerHTML = `<span class="c-cost"></span><span class="c-name"></span><span class="c-kind"></span><span class="c-rarity"></span><span class="c-text"></span>`;
      (b.querySelector(".c-cost") as HTMLElement).textContent = String(c.cost);
      (b.querySelector(".c-name") as HTMLElement).textContent = c.name;
      (b.querySelector(".c-kind") as HTMLElement).textContent = kindLabel;
      (b.querySelector(".c-rarity") as HTMLElement).textContent = c.rarity;
      (b.querySelector(".c-text") as HTMLElement).textContent = s.text(c.card);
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
      if (s.readonly) {
        // Read-only: the record's keep marks, no controls.
        if (isKept) b.appendChild(Object.assign(document.createElement("span"), { className: "c-keep on", textContent: "Kept" }));
        el.appendChild(b);
        continue;
      }
      const keep = document.createElement("button");
      keep.className = `c-keep${isKept ? " on" : ""}`;
      keep.textContent = isKept ? "Kept for next wave" : "Keep";
      keep.title = "Keep this card for the next wave (up to 2); the others are discarded";
      keep.addEventListener("click", (ev) => {
        ev.stopPropagation();
        this.cb.toggleKeep(c.hand_index);
      });
      b.appendChild(keep);
      el.appendChild(b);
      if (focusIndex === String(c.hand_index)) (focusKeep ? keep : b).focus();
    }
  }
}
