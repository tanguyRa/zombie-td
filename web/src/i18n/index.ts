// Translation of the web UI (English and French). Only the UI layer
// translates: the simulation, cards.json, run records and hashes never see
// a language.
//
// The page's language is picked once, at load: the choice saved in this
// browser, else the browser's language when a catalogue has it, else
// English. Changing it saves the choice and reloads the page.
//
// Adding a language: write one catalogue file next to fr.ts (keyed like
// en.ts; missing keys show the English text) and register it in LANGUAGES
// under its language code, with its own name for the switcher.
import { en } from "./en";
import { fr } from "./fr";

/** A catalogue entry: a text, or its plural forms (Intl plural categories). */
export type Template = string | { one: string; other: string; zero?: string; two?: string; few?: string; many?: string };
export type Key = keyof typeof en;
export type Catalogue = Partial<Record<Key, Template>>;

export const LANGUAGES = {
  en: { name: "English", strings: en as Catalogue },
  fr: { name: "Français", strings: fr },
};
export type Language = keyof typeof LANGUAGES;

const LANGUAGE_KEY = "ztd.language";

const isLanguage = (l: string): l is Language => Object.hasOwn(LANGUAGES, l);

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

/** Save the choice in this browser and reload the page in it. */
export function setLanguage(l: Language) {
  try {
    localStorage.setItem(LANGUAGE_KEY, l);
  } catch {
    /* nothing to remember: the reload keeps the language */
  }
  location.reload();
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
