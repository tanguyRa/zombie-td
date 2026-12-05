// Placeholder card art: one flat SVG scene (200×260, shown full bleed at
// 5:7) per card id, from the UI prototype, until painted art exists.
// `key` makes the scene's gradient ids unique on the page.
const sky = (id: string, a: string, b: string, c?: string) => `<linearGradient id="${id}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${a}"/>${c ? `<stop offset=".62" stop-color="${b}"/><stop offset="1" stop-color="${c}"/>` : `<stop offset="1" stop-color="${b}"/>`}</linearGradient>`;
const glow = (id: string, col: string) => `<radialGradient id="${id}"><stop offset="0" stop-color="${col}" stop-opacity=".9"/><stop offset="1" stop-color="${col}" stop-opacity="0"/></radialGradient>`;
const roofs = (y: number, col: string) => `<path fill="${col}" d="M0 ${y}l14-10h18v-8h6v8l16 10v-18l14-12 14 12v6h10l10-14h20l10 14v-10h8v10l12 8h14l12-16 12 16v84H0z"/>`;
const rifle = (x: number, y: number, r: number, s = 1, col = "#121417") => `<g transform="translate(${x} ${y}) rotate(${r}) scale(${s})" fill="${col}"><path d="M0 0h70l4 2v4H52l-6 10H30l-4-6H0z"/><path d="M74 2h46v3H74z"/><rect x="40" y="6" width="5" height="10"/></g>`;
const person = (x: number, y: number, s: number, col: string) => `<g transform="translate(${x} ${y}) scale(${s})" fill="${col}"><circle cx="0" cy="-34" r="7"/><path d="M-9-25h18l4 26h-6l-2 24h-5l-1-18-1 18h-5l-2-24h-6z"/></g>`;
const ART: Record<string, (p: string) => string> = {
  light_fence: (p) => `<defs>${sky(p + "s", "#24324a", "#c97b58", "#f0c27a")}<pattern id="${p}m" width="10" height="10" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><path d="M0 0v10M0 0h10" stroke="#1c1f24" stroke-width="1.3"/></pattern></defs>
    <rect width="200" height="260" fill="url(#${p}s)"/>${roofs(150, "#3b3340")}<rect y="190" width="200" height="70" fill="#22252a"/>
    <path d="M-5 92 205 110v100L-5 222z" fill="url(#${p}m)"/><path d="M-5 92 205 110M-5 222l210-12" stroke="#2a2d33" stroke-width="4"/>
    ${[10, 75, 140, 196].map((x) => `<rect x="${x - 3}" y="${90 + x * 0.09}" width="6" height="${128 - x * 0.12}" fill="#2a2d33"/>`).join("")}
    <ellipse cx="100" cy="226" rx="120" ry="10" fill="#000" opacity=".25"/>`,
  barbed_wire: (p) => `<defs>${sky(p + "s", "#36404d", "#8f9aa4", "#c9cdcc")}</defs><rect width="200" height="260" fill="url(#${p}s)"/>
    ${roofs(160, "#4a5260")}<rect y="196" width="200" height="64" fill="#2c3036"/>
    ${Array.from({ length: 9 }, (_, i) => `<ellipse cx="${-6 + i * 26}" cy="170" rx="18" ry="26" fill="none" stroke="#1b1e22" stroke-width="2.2"/>`).join("")}
    ${Array.from({ length: 9 }, (_, i) => `<ellipse cx="${7 + i * 26}" cy="176" rx="18" ry="24" fill="none" stroke="#2b3036" stroke-width="1.6"/>`).join("")}
    ${Array.from({ length: 36 }, (_, i) => `<path d="M${i * 6} ${150 + (i % 3) * 22}l3-4M${i * 6} ${150 + (i % 3) * 22}l-3-3" stroke="#1b1e22" stroke-width="1.4"/>`).join("")}
    <path d="M30 140l40 66M70 140l-40 66M150 140l40 66M190 140l-40 66" stroke="#24282d" stroke-width="6" stroke-linecap="round"/>`,
  heavy_stockade: (p) => `<defs>${sky(p + "s", "#2c2230", "#b45f36", "#f2a55a")}<linearGradient id="${p}w" x1="0" x2="1"><stop offset="0" stop-color="#5a3a24"/><stop offset=".5" stop-color="#8a5b36"/><stop offset="1" stop-color="#4a2f1d"/></linearGradient></defs>
    <rect width="200" height="260" fill="url(#${p}s)"/><circle cx="150" cy="80" r="28" fill="#ffd18a" opacity=".55"/>
    ${Array.from({ length: 9 }, (_, i) => { const x = i * 23 - 4, t = 70 + (i % 3) * 10; return `<path d="M${x} 260V${t + 16}l11-16 11 16V260z" fill="url(#${p}w)"/><path d="M${x + 5} ${t + 40}h12M${x + 5} ${t + 90}h12" stroke="#3a2416" stroke-width="2"/>`; }).join("")}
    <rect y="150" width="200" height="12" fill="#3a2416"/><rect y="210" width="200" height="12" fill="#3a2416"/>`,
  concrete_barriers: (p) => `<defs>${sky(p + "s", "#5a646e", "#aab1b4", "#d4d6d3")}</defs><rect width="200" height="260" fill="url(#${p}s)"/>
    ${roofs(120, "#6c747c")}<path d="M0 260 80 150h40l80 110z" fill="#3a3e43"/><path d="M98 160h4l6 100h-16z" fill="#d7c46a" opacity=".6"/>
    ${[[18, 150, 1], [60, 170, 1.4], [118, 198, 2]].map(([x, y, s]) => `<g transform="translate(${x} ${y}) scale(${s})"><path d="M0 40 8 8h6l2-8h20l2 8h6l8 32z" fill="#c9c6bf"/><path d="M14 8h30l8 32H44z" fill="#9b9891"/><path d="M4 26h48" stroke="#c4473a" stroke-width="5"/><path d="M12 26h8M30 26h8" stroke="#eee" stroke-width="5"/></g>`).join("")}`,
  rifles: (p) => `<defs>${sky(p + "s", "#121722", "#1f2c44")}${glow(p + "g", "#f2c46b")}</defs><rect width="200" height="260" fill="#23201d"/>
    <rect x="30" y="26" width="140" height="120" fill="url(#${p}s)"/>${roofs(110, "#0d1016").replace(/d="M0/, 'transform="translate(30 0) scale(.7 1)" d="M0')}
    <path d="M30 86h140M100 26v120" stroke="#3a332c" stroke-width="5"/><rect x="26" y="22" width="148" height="128" fill="none" stroke="#4a4038" stroke-width="8"/>
    <circle cx="100" cy="200" r="120" fill="url(#${p}g)" opacity=".18"/><rect x="18" y="232" width="164" height="8" fill="#4a3a2a"/>
    ${rifle(48, 236, -78, 1.25)}${rifle(92, 236, -82, 1.25, "#191b1f")}${rifle(136, 236, -86, 1.25)}`,
  hunting_rifles: (p) => `<defs>${sky(p + "s", "#1b3530", "#7a8f6a", "#d9c58a")}</defs><rect width="200" height="260" fill="url(#${p}s)"/>
    ${Array.from({ length: 11 }, (_, i) => `<path d="M${i * 20 - 6} ${150 - (i % 3) * 14}l14-46 14 46z" fill="#1f332b" opacity="${0.6 + (i % 2) * 0.3}"/>`).join("")}
    <rect y="150" width="200" height="110" fill="#1a2420"/>${rifle(8, 180, -8, 1.55, "#0f1311")}
    <g transform="rotate(-8 100 170)"><rect x="70" y="160" width="46" height="9" rx="4" fill="#0f1311"/><circle cx="116" cy="164.5" r="5" fill="#9ec7c0" opacity=".8"/></g>`,
  militia: (p) => `<defs>${sky(p + "s", "#291e2a", "#7d4b3b")}${glow(p + "g", "#ffcf7a")}</defs><rect width="200" height="260" fill="url(#${p}s)"/>
    ${roofs(110, "#1a141b")}<rect x="60" y="120" width="80" height="140" fill="url(#${p}g)"/><rect y="230" width="200" height="30" fill="#140f14"/>
    ${person(56, 236, 1.6, "#120d12")}${person(100, 230, 1.8, "#0c090c")}${person(146, 236, 1.6, "#120d12")}
    ${rifle(60, 196, -60, 0.6, "#0c090c")}${rifle(150, 192, -120, 0.6, "#0c090c")}`,
  machine_gun_nest: (p) => `<defs>${sky(p + "s", "#160f14", "#5a1f1a", "#b2442a")}${glow(p + "g", "#ffd36b")}</defs><rect width="200" height="260" fill="url(#${p}s)"/>
    ${roofs(140, "#120c10")}<circle cx="160" cy="132" r="44" fill="url(#${p}g)"/><path d="m160 108 6 18 18-6-14 12 14 12-18-6-6 18-6-18-18 6 14-12-14-12 18 6z" fill="#fff2b0"/>
    <g transform="rotate(-8 100 160)"><rect x="40" y="128" width="104" height="12" rx="3" fill="#15171a"/>${Array.from({ length: 8 }, (_, i) => `<circle cx="${70 + i * 9}" cy="134" r="2" fill="#3a3e44"/>`).join("")}<rect x="18" y="124" width="40" height="24" rx="4" fill="#1d2024"/><path d="M40 148l-12 30M40 148l14 30" stroke="#15171a" stroke-width="4"/></g>
    ${Array.from({ length: 12 }, (_, i) => `<ellipse cx="${(i % 6) * 38 + (i > 5 ? 19 : 0) - 6}" cy="${i > 5 ? 216 : 236}" rx="22" ry="12" fill="${i % 2 ? "#8c7a58" : "#a08c66"}" stroke="#5e5038" stroke-width="2"/>`).join("")}`,
  mortar: (p) => `<defs>${sky(p + "s", "#1f2a33", "#6d7a70", "#c9b98a")}${glow(p + "g", "#ff9a3c")}</defs><rect width="200" height="260" fill="url(#${p}s)"/>
    <circle cx="170" cy="138" r="30" fill="url(#${p}g)"/>${roofs(150, "#2a2f2c")}
    <path d="M60 170Q110 10 172 136" fill="none" stroke="#f4e4b0" stroke-width="2" stroke-dasharray="4 6"/>
    <rect y="210" width="200" height="50" fill="#262a24"/><g transform="rotate(-38 70 212)"><rect x="40" y="200" width="90" height="16" rx="3" fill="#2f3a2a"/><rect x="124" y="198" width="8" height="20" fill="#1b2118"/></g>
    <path d="M78 196 96 238M70 198l-12 40" stroke="#1b2118" stroke-width="4"/><ellipse cx="54" cy="236" rx="24" ry="6" fill="#1b2118"/>`,
  sniper_nest: (p) => `<defs>${sky(p + "s", "#0f1726", "#2d4466", "#6f86a6")}<clipPath id="${p}c"><circle cx="100" cy="118" r="62"/></clipPath></defs>
    <rect width="200" height="260" fill="url(#${p}s)"/>${roofs(170, "#0b0f18")}<circle cx="40" cy="40" r="14" fill="#e8ecf2" opacity=".8"/>
    <g clip-path="url(#${p}c)"><rect width="200" height="260" fill="#3c5574"/>${roofs(140, "#16202f")}${person(118, 150, 0.9, "#6b1d1d")}</g>
    <circle cx="100" cy="118" r="62" fill="none" stroke="#0a0d12" stroke-width="10"/><path d="M100 56v124M38 118h124" stroke="#0a0d12" stroke-width="1.5"/><circle cx="100" cy="118" r="3" fill="none" stroke="#c43" stroke-width="1.5"/>
    <rect y="228" width="200" height="32" fill="#070a10"/>`,
  grenades: (p) => `<defs>${sky(p + "s", "#3a2a1c", "#a66a2c", "#e6b25e")}<radialGradient id="${p}b" cx=".38" cy=".35"><stop offset="0" stop-color="#8a9a5c"/><stop offset="1" stop-color="#2f3a1e"/></radialGradient></defs>
    <rect width="200" height="260" fill="url(#${p}s)"/><ellipse cx="100" cy="236" rx="80" ry="12" fill="#000" opacity=".3"/>
    <ellipse cx="100" cy="160" rx="54" ry="66" fill="url(#${p}b)"/>${[120, 140, 160, 180, 200].map((y) => `<path d="M${52 + Math.abs(y - 160) * 0.3} ${y}h${96 - Math.abs(y - 160) * 0.6}" stroke="#202814" stroke-width="2.5"/>`).join("")}
    ${[70, 85, 100, 115, 130].map((x) => `<path d="M${x} 98q${(x - 100) * 0.3} 62 0 124" fill="none" stroke="#202814" stroke-width="2.5"/>`).join("")}
    <rect x="84" y="82" width="32" height="20" rx="3" fill="#6a6d70"/><path d="M116 88q40-6 34 60" fill="none" stroke="#6a6d70" stroke-width="7"/><circle cx="76" cy="84" r="12" fill="none" stroke="#c9ccd0" stroke-width="3"/>`,
  paratrooper: (p) => `<defs>${sky(p + "s", "#2a3f63", "#8aa3c2", "#f1c88e")}</defs><rect width="200" height="260" fill="url(#${p}s)"/>
    <ellipse cx="40" cy="200" rx="60" ry="14" fill="#fff" opacity=".35"/><ellipse cx="170" cy="70" rx="50" ry="10" fill="#fff" opacity=".3"/>
    <path d="M30 96Q100 6 170 96Q152 84 135 92Q118 80 100 90Q82 80 65 92Q48 84 30 96z" fill="#d8d2c0"/><path d="M65 92Q80 40 100 36M135 92Q120 40 100 36M100 90V36" stroke="#a9a28e" stroke-width="1.5" fill="none"/>
    <path d="M32 96 98 162M65 92l35 70M135 92l-33 70M168 96l-66 66" stroke="#4a4638" stroke-width="1"/>${person(100, 196, 0.9, "#1e2416")}${roofs(230, "#2a2f3a")}`,
  napalm: (p) => `<defs>${sky(p + "s", "#1c0f0c", "#6a2412", "#d9531e")}<linearGradient id="${p}f" x1="0" y1="1" x2="0" y2="0"><stop offset="0" stop-color="#fff0a0"/><stop offset=".4" stop-color="#ff9a2a"/><stop offset="1" stop-color="#c2280e" stop-opacity="0"/></linearGradient></defs>
    <rect width="200" height="260" fill="url(#${p}s)"/><ellipse cx="70" cy="60" rx="80" ry="34" fill="#2a1a16" opacity=".8"/><ellipse cx="150" cy="80" rx="70" ry="26" fill="#3a2018" opacity=".7"/>
    ${roofs(150, "#120806")}<path d="M-10 260c10-50 20-80 36-110 6 30 14 40 20 46 6-40 20-70 34-90 4 40 16 60 26 70 8-30 18-50 34-62-2 40 12 70 26 86 8-24 18-40 34-50V260z" fill="url(#${p}f)"/>
    <path d="M0 260c20-30 40-40 60-50 20 14 50 16 80 0 20 12 40 30 60 50z" fill="#ffe27a" opacity=".85"/>`,
  airstrike: (p) => `<defs>${sky(p + "s", "#2a1418", "#a2402a", "#f0a050")}${glow(p + "g", "#fff1b8")}</defs><rect width="200" height="260" fill="url(#${p}s)"/>
    <g fill="#14080a"><path d="M70 50 150 36l8 4-30 10 22 22-10 2-30-20-36 6z"/><path d="M38 102l60-10 6 3-22 7 16 16-8 1-22-14-28 4z" opacity=".8"/></g>
    ${[[96, 74], [104, 92], [112, 112]].map(([x, y]) => `<ellipse cx="${x}" cy="${y}" rx="3" ry="7" fill="#14080a" transform="rotate(-20 ${x} ${y})"/>`).join("")}
    <circle cx="110" cy="210" r="90" fill="url(#${p}g)"/>${roofs(196, "#14080a")}<circle cx="110" cy="200" r="34" fill="#fff6d0" opacity=".85"/>`,
  armored_convoy: (p) => `<defs>${sky(p + "s", "#1d222b", "#56606a", "#a8a28a")}${glow(p + "g", "#ffe7a0")}</defs><rect width="200" height="260" fill="url(#${p}s)"/>
    ${roofs(140, "#262b33")}<path d="M0 260 0 200h200v60z" fill="#2c3036"/><path d="M0 232h200" stroke="#d8c870" stroke-width="2" stroke-dasharray="14 10"/>
    <g transform="translate(10 150)"><path d="M10 50 24 26h50l8-12h56l14 14h12l12 22v18H10z" fill="#3e4a36"/><path d="M84 14h50l10 12H78z" fill="#4c5a42"/><rect x="96" y="4" width="26" height="12" rx="3" fill="#35402e"/><rect x="120" y="7" width="54" height="5" fill="#1b2018"/>
    <path d="M24 26h50l-6 14H30z" fill="#9fb3c2" opacity=".5"/>${[40, 96, 150].map((x) => `<circle cx="${x}" cy="70" r="15" fill="#121418"/><circle cx="${x}" cy="70" r="6" fill="#4a4f55"/>`).join("")}</g>
    <circle cx="184" cy="190" r="22" fill="url(#${p}g)"/>`,
};

/** The card's scene as an SVG string, or null when it has none. */
export function cardArt(id: string, key: string): string | null {
  const scene = ART[id];
  return scene ? `<svg class="art" viewBox="0 0 200 260" preserveAspectRatio="xMidYMid slice" aria-hidden="true">${scene(key)}</svg>` : null;
}
