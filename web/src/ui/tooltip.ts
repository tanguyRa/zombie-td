// The one shared tooltip: shown on hover and keyboard focus of any element
// with a `data-tip` text, plus an optional heading from `data-tip-icon`,
// `data-tip-name` and `data-tip-value` (a card keyword's icon, name and
// value). Placed above its target, flipped below near the top edge, and
// clamped inside the viewport at the sides. Placed again whenever a
// transition ends, as its target may be moving (the fanned hand opening, a
// card growing under the pointer).

import { icon } from "./icons";

const MARGIN = 8;
const GAP = 10;

/** Where the tooltip goes (its top-left corner, viewport px) for a target
 *  rectangle, the tooltip's size and the viewport width. */
export function placeTip(target: { left: number; top: number; bottom: number; width: number }, tip: { width: number; height: number }, viewportWidth: number) {
  const x = target.left + target.width / 2 - tip.width / 2;
  const above = target.top - tip.height - GAP;
  return {
    left: Math.max(MARGIN, Math.min(x, viewportWidth - tip.width - MARGIN)),
    top: above >= MARGIN ? above : target.bottom + GAP,
  };
}

/** Adds the tooltip element to the page and shows it for `[data-tip]`. */
export function installTooltip() {
  const tip = document.createElement("div");
  tip.id = "tip";
  tip.setAttribute("role", "tooltip");
  tip.hidden = true;
  document.body.appendChild(tip);

  let shown: HTMLElement | null = null;
  const place = () => {
    if (!shown) return;
    const p = placeTip(shown.getBoundingClientRect(), { width: tip.offsetWidth, height: tip.offsetHeight }, innerWidth);
    tip.style.left = `${p.left}px`;
    tip.style.top = `${p.top}px`;
  };
  const hide = () => {
    tip.hidden = true;
    shown = null;
  };
  const show = (t: HTMLElement) => {
    const d = t.dataset;
    tip.replaceChildren();
    if (d.tipName) {
      const h = document.createElement("h4");
      h.innerHTML = d.tipIcon ? icon(d.tipIcon) : "";
      h.append(d.tipName);
      if (d.tipValue) h.appendChild(Object.assign(document.createElement("b"), { textContent: d.tipValue }));
      tip.appendChild(h);
    }
    tip.appendChild(Object.assign(document.createElement("p"), { textContent: d.tip }));
    tip.hidden = false;
    shown = t;
    place();
  };
  const target = (e: Event) => (e.target as Element | null)?.closest?.<HTMLElement>("[data-tip]") ?? null;
  const update = (e: Event) => {
    const t = target(e);
    if (t?.dataset.tip) show(t);
    else hide();
  };
  document.addEventListener("pointerover", update);
  document.addEventListener("focusin", update);
  document.addEventListener("pointerout", (e) => {
    if (!(e.relatedTarget as Element | null)?.closest?.("[data-tip]")) hide();
  });
  document.addEventListener("focusout", hide);
  document.addEventListener("transitionend", place);
}
