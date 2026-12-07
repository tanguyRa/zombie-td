// One inline SVG sprite of 24×24 line icons, stroked with currentColor:
// one per card stat keyword (cardface.ts), kind, phase, supply, rarity and
// exile (the Consumable keyword and the exile counter).
// `SPRITE` goes into the page once; `icon(id)` draws one by reference. Symbol
// ids take the `ico-` prefix so none can shadow an element id in index.html.

export const ICONS: Record<string, string> = {
  // Supply, exile, phases, kinds, rarity.
  supply: '<path d="M4 8.5 12 4l8 4.5v8L12 21l-8-4.5z"/><path d="M4 8.5 12 13l8-4.5M12 13v8"/><path d="m8 6.3 8 4.5" opacity=".6"/>',
  exile: '<rect x="6" y="3" width="12" height="18" rx="2"/><path d="M9.5 9.5l5 5M14.5 9.5l-5 5"/>',
  prep: '<path d="M14.5 4.5a4 4 0 0 0-5 5L4 15l3 3 5.5-5.5a4 4 0 0 0 5-5l-2.5 2.5-2-.5-.5-2z"/>',
  wave: '<path d="M7 18v-5a5 5 0 0 1 10 0v5"/><path d="M5 18h14v2H5zM12 3v2M4.2 6.2l1.4 1.4M19.8 6.2l-1.4 1.4"/>',
  fortification: '<path d="M3 7h18v13H3z"/><path d="M3 11.5h18M3 16h18M8 7v4.5M15 7v4.5M11.5 11.5V16M5 16v4M18 16v4"/>',
  armament: '<circle cx="12" cy="12" r="7"/><path d="M12 2v5M12 17v5M2 12h5M17 12h5"/><circle cx="12" cy="12" r="1.2" fill="currentColor"/>',
  buff: '<path d="M12 21V9M7 13l5-5 5 5"/><path d="M7 7l5-5 5 5"/><path d="M5 21h14"/>',
  tactical: '<path d="M12 21s-6-5.7-6-10.5a6 6 0 0 1 12 0C18 15.3 12 21 12 21z"/><path d="M12 7.5v6M9 10.5h6"/>',
  troop: '<circle cx="12" cy="5" r="2.5"/><path d="M12 8v7M8 11h8M9.5 21l2.5-6 2.5 6"/><path d="M16 11l4-3" opacity=".6"/>',
  trap: '<path d="M3 20h18"/><path d="M5 20 8 13l3 7M10 20l3-7 3 7M15 20l3-7 3 7" opacity=".6"/><circle cx="12" cy="7" r="3"/><path d="M12 2v2M8 4l1.2 1.2M16 4l-1.2 1.2"/>',
  lure: '<path d="M6 16V11a6 6 0 0 1 12 0v5l2 2H4z"/><path d="M10 21h4M12 2v2"/>',
  logistics: '<rect x="4" y="9" width="16" height="11" rx="1.5"/><path d="M8 9V6a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v3M4 13.5h16M12 2v3"/>',
  rarity: '<path d="M6 4h12l3 5-9 11L3 9z"/><path d="M3 9h18M9 4l3 16 3-16" opacity=".6"/>',
  // Stat keywords.
  length: '<path d="m3 15 12-12 6 6L9 21z"/><path d="m7 11 2 2M10 8l2 2M13 5l2 2M5.5 14.5l1 1"/>',
  toughness: '<path d="M12 3 5 6v5.5c0 4.3 3 7.7 7 9.5 4-1.8 7-5.2 7-9.5V6z"/>',
  gates: '<path d="M4 21V4M20 21V4"/><path d="M4 7h7v11H4M13 7h7v11h-7M4 12.5h7M13 12.5h7"/>',
  buildings: '<path d="M4 20V10l8-6 8 6v10z"/><path d="M10 20v-5h4v5"/>',
  shelter: '<path d="M3 11 12 4l9 7"/><path d="M5 10v10h14V10"/><circle cx="10" cy="15" r="1.5"/><circle cx="14" cy="15" r="1.5"/>',
  units: '<circle cx="8" cy="7" r="2.5"/><circle cx="16" cy="7" r="2.5"/><path d="M4 20v-4a4 4 0 0 1 8 0v4M12 20v-4a4 4 0 0 1 8 0v4"/>',
  range: '<circle cx="5" cy="19" r="1.5" fill="currentColor"/><path d="M5 13a6 6 0 0 1 6 6M5 8a11 11 0 0 1 11 11M5 3a16 16 0 0 1 16 16"/>',
  damage: '<path d="m12 2 2 6.5 6.5-2-4 5.5 5.5 3.5-7 .5L16 22l-4-4.5L8 22l1-6-7-.5L7.5 12l-4-5.5 6.5 2z"/>',
  fire_rate: '<path d="M5 20V9l1.5-4L8 9v11zM11 20V9l1.5-4L14 9v11zM17 20V9l1.5-4L20 9v11z"/>',
  dead_zone: '<circle cx="12" cy="12" r="9" stroke-dasharray="2.5 2.5"/><circle cx="12" cy="12" r="4"/><path d="m9.2 9.2 5.6 5.6"/>',
  splash: '<circle cx="12" cy="12" r="3"/><path d="M12 2v4M12 18v4M2 12h4M18 12h4M5 5l2.8 2.8M16.2 16.2 19 19M19 5l-2.8 2.8M7.8 16.2 5 19"/>',
  delay: '<path d="M6 3h12M6 21h12M7 3c0 5 5 6 5 9s-5 4-5 9M17 3c0 5-5 6-5 9s5 4 5 9"/>',
  area: '<circle cx="12" cy="12" r="9" stroke-dasharray="3 2.4"/><circle cx="12" cy="12" r="1.5" fill="currentColor"/><path d="M12 12h9"/>',
  burn: '<path d="M12 22c4 0 7-2.8 7-6.8 0-4.2-3.3-6-4-10.2-2.2 1.5-3.4 3.6-3.3 6-1.4-1-2-2.4-2.2-3.8C7.2 9 5 11.7 5 15.2 5 19.2 8 22 12 22z"/><path d="M12 22c-1.7 0-3-1.2-3-3 0-2 2-3 2.5-5 1.5 1.3 3.5 2.6 3.5 5 0 1.8-1.3 3-3 3z"/>',
  scatter: '<circle cx="12" cy="12" r="2"/><circle cx="5" cy="6" r="1" fill="currentColor"/><circle cx="19" cy="7" r="1" fill="currentColor"/><circle cx="6" cy="18" r="1" fill="currentColor"/><circle cx="18" cy="18" r="1" fill="currentColor"/><path d="M12 3v3M12 18v3" stroke-dasharray="1.5 1.5"/>',
  pull: '<circle cx="12" cy="12" r="2" fill="currentColor"/><path d="M3 3l5 5M21 3l-5 5M3 21l5-5M21 21l-5-5"/><path d="M8 4.5V8H4.5M16 4.5V8h3.5M8 19.5V16H4.5M16 19.5V16h3.5"/>',
  duration: '<circle cx="12" cy="13" r="8"/><path d="M12 9v4l3 2M10 2h4"/>',
  draw: '<rect x="4" y="7" width="10" height="14" rx="1.5"/><path d="M8 3h10.5A1.5 1.5 0 0 1 20 4.5V17"/><path d="M9 11v6M6 14h6"/>',
  route: '<circle cx="5" cy="19" r="2"/><path d="M7 19h6a3.5 3.5 0 0 0 0-7h-2a3.5 3.5 0 0 1 0-7h7"/><path d="m16 2 3 3-3 3"/>',
  repair: '<path d="M14.5 4.5a4 4 0 0 0-5 5L4 15l3 3 5.5-5.5a4 4 0 0 0 5-5l-2.5 2.5-2-.5-.5-2z"/><path d="M17 15v6M14 18h6"/>',
  income: '<circle cx="12" cy="12" r="8"/><path d="M12 7v10M9 10h6M9 14h6"/>',
  train: '<circle cx="9" cy="5" r="2.5"/><path d="M9 8v7M5 11h8M6.5 21 9 15l2.5 6"/><path d="M15 9h6M18 6v6"/>',
  seats: '<rect x="3" y="5" width="18" height="12" rx="2"/><path d="M3 11h18M7 5v6M12 5v6M17 5v6"/><circle cx="7" cy="19" r="1.5"/><circle cx="17" cy="19" r="1.5"/>',
};

export const SPRITE =
  '<svg id="icon-sprite" width="0" height="0" style="position:absolute" aria-hidden="true">' +
  Object.entries(ICONS)
    .map(([id, d]) => `<symbol id="ico-${id}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">${d}</symbol>`)
    .join("") +
  "</svg>";

export const icon = (id: string) => `<svg class="i" aria-hidden="true"><use href="#ico-${id}"/></svg>`;
