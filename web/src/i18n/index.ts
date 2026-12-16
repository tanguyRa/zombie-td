// Translation of the web UI (English and French). Only the UI layer
// translates: the simulation, cards.json, run records and hashes never see
// a language.
//
// The page's language is picked once, at load: the choice saved in this
// browser, else the browser's language when a catalogue has it, else
// English. Changing it saves the choice and reloads the page. The choice
// also lives in the profile (so it follows the account), which wins once it
// has opened: the copy in this browser is its cache, so the page doesn't
// open in the wrong language first.
//
// Adding a language: write one catalogue file next to fr.ts (keyed like
// en.ts; missing keys show the English text, and its card words keyed by
// card id) and register it in LANGUAGES under its language code, with its
// own name for the switcher.
import { en } from "./en";
import { fr, frCards } from "./fr";

/** A catalogue entry: a text, or its plural forms (Intl plural categories). */
export type Template = string | { one: string; other: string; zero?: string; two?: string; few?: string; many?: string };
export type Key = keyof typeof en;
export type Catalogue = Partial<Record<Key, Template>>;
/** A language's card words, by card id (and starter deck names, by deck
 *  id): cards.json holds the English, which a missing entry shows. Crate
 *  lore templates too, by crate source in rewards.json's order. */
export interface CardCatalogue {
  cards: Record<string, { name?: string; text?: string; line?: string }>;
  starterDecks: Record<string, string>;
  lore?: Record<string, string[]>;
}

export const LANGUAGES = {
  en: { name: "English", strings: en as Catalogue, cards: { cards: {}, starterDecks: {} } as CardCatalogue },
  fr: { name: "Français", strings: fr, cards: frCards },
};
export type Language = keyof typeof LANGUAGES;

const LANGUAGE_KEY = "ztd.language";

export const isLanguage = (l: unknown): l is Language => typeof l === "string" && Object.hasOwn(LANGUAGES, l);

/** The saved choice if it is a language, else the browser language's
 *  primary subtag ("fr-CA" -> fr) if registered, else English. */
export function pickLanguage(saved: string | null, browser: string): Language {
  if (saved && isLanguage(saved)) return saved;
  const base = browser.toLowerCase().split("-")[0];
  return isLanguage(base) ? base : "en";
}

function savedLanguage(): string | null {
  try {
    return localStorage.getItem(LANGUAGE_KEY);
  } catch {
    return null;
  }
}

/** The page's language. Outside a browser (unit tests, the server): English. */
export const language: Language = typeof window === "undefined" ? "en" : pickLanguage(savedLanguage(), navigator.language);

/** Save the choice in this browser; false when it can't be. */
function saveLanguage(l: Language): boolean {
  try {
    localStorage.setItem(LANGUAGE_KEY, l);
    return true;
  } catch {
    return false;
  }
}

/** Save the choice in this browser and reload the page in it. */
export function setLanguage(l: Language) {
  saveLanguage(l);
  location.reload();
}

/** The profile's language (null: none chosen yet) wins over the page's:
 *  saved in this browser, then the page reloads in it. Not when it can't
 *  be saved, or the reload would pick the same language again, forever. */
export function followLanguage(l: Language | null) {
  if (l !== null && l !== language && saveLanguage(l)) location.reload();
}

export function formatNumber(n: number, options?: Intl.NumberFormatOptions, lang: Language = language): string {
  return n.toLocaleString(lang, options);
}

/** A template with its placeholders filled (numbers in `lang`'s format); a
 *  plural template takes the form of `vars.n` in `lang`. */
export function format(template: Template, vars: Record<string, string | number>, lang: Language): string {
  const text = typeof template === "string" ? template : (template[new Intl.PluralRules(lang).select(Number(vars.n)) as keyof typeof template] ?? template.other);
  return text.replace(/\{(\w+)\}/g, (m, name: string) => {
    const v = vars[name];
    return v === undefined ? m : typeof v === "number" ? formatNumber(v, undefined, lang) : v;
  });
}

/** The text of `key` in `lang` (the page's language by default), English when its catalogue lacks it. */
export function translate(key: Key, vars: Record<string, string | number> = {}, lang: Language = language): string {
  return format(LANGUAGES[lang].strings[key] ?? en[key], vars, lang);
}

/** A percentage (`pct` out of 100, not a share) with `digits` decimals in
 *  `lang`'s format: "12.3%", "12,3 %". */
export function formatPercent(pct: number, digits = 0, lang: Language = language): string {
  return translate("percent", { n: formatNumber(pct, { minimumFractionDigits: digits, maximumFractionDigits: digits }, lang) }, lang);
}

/** Fill the page's static texts (index.html) from the catalogue: `data-t`
 *  names the key of an element's text, `data-t-tip` of its tooltip
 *  (`data-tip`), `data-t-title` of its title, `data-t-label` of its
 *  aria-label, `data-t-placeholder` of its placeholder. */
export function translatePage(root: ParentNode = document) {
  const each = (attr: string, set: (e: HTMLElement, text: string) => void) => {
    for (const e of root.querySelectorAll<HTMLElement>(`[${attr}]`)) set(e, translate(e.getAttribute(attr) as Key));
  };
  each("data-t", (e, t) => (e.textContent = t));
  each("data-t-tip", (e, t) => (e.dataset.tip = t));
  each("data-t-title", (e, t) => (e.title = t));
  each("data-t-label", (e, t) => e.setAttribute("aria-label", t));
  each("data-t-placeholder", (e, t) => e.setAttribute("placeholder", t));
}
