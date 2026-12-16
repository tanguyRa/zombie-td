// The translation core (web/src/i18n): the language picked on first visit,
// the English fallback of a key missing from a catalogue, plurals and
// numbers in each language.
import { afterEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { format, formatNumber, formatPercent, language, pickLanguage, translate, type Key } from "../../src/i18n";
import { en } from "../../src/i18n/en";
import { fr } from "../../src/i18n/fr";

describe("pickLanguage", () => {
  it("follows the browser language when nothing is saved", () => {
    expect(pickLanguage(null, "fr")).toBe("fr");
    expect(pickLanguage(null, "fr-CA")).toBe("fr");
    expect(pickLanguage(null, "FR-fr")).toBe("fr");
    expect(pickLanguage(null, "en-GB")).toBe("en");
    expect(pickLanguage(null, "de-DE")).toBe("en");
    expect(pickLanguage(null, "")).toBe("en");
  });
  it("keeps a saved choice over the browser language", () => {
    expect(pickLanguage("en", "fr-FR")).toBe("en");
    expect(pickLanguage("fr", "en-US")).toBe("fr");
  });
  it("ignores a saved value that is not a language", () => {
    expect(pickLanguage("xx", "fr-FR")).toBe("fr");
    expect(pickLanguage("constructor", "en-US")).toBe("en");
  });
});

describe("translate", () => {
  const key = "progress.tiers";
  const saved = fr[key];
  afterEach(() => {
    fr[key] = saved;
  });

  it("unit tests run in English", () => {
    expect(language).toBe("en");
    expect(translate(key)).toBe(en[key]);
  });
  it("takes the language's own text", () => {
    expect(translate(key, {}, "fr")).toBe("Niveaux de difficulté");
  });
  it("shows the English text for a key missing from French", () => {
    delete fr[key];
    expect(translate(key, {}, "fr")).toBe("Difficulty tiers");
  });
  it("fills the placeholders, numbers in the language's format", () => {
    expect(translate("progress.area", { area: 1234.5 }, "en")).toBe("of 1,234.5 km²");
    expect(translate("progress.area", { area: 1234.5 }, "fr")).toBe("sur 1\u202f234,5 km²");
  });
});

describe("plurals", () => {
  const copies = { one: "{n} copy", other: "{n} copies" };
  const copies_fr = { one: "{n} copie", other: "{n} copies" };
  it("English: only 1 is singular", () => {
    expect([0, 1, 2].map((n) => format(copies, { n }, "en"))).toEqual(["0 copies", "1 copy", "2 copies"]);
  });
  it("French: 0 and 1 are singular", () => {
    expect([0, 1, 2].map((n) => format(copies_fr, { n }, "fr"))).toEqual(["0 copie", "1 copie", "2 copies"]);
  });
  it("a form the template lacks falls back to other", () => {
    // French puts a million in "many".
    expect(format(copies_fr, { n: 1_000_000 }, "fr")).toBe("1\u202f000\u202f000 copies");
  });
});

describe("formatNumber", () => {
  it("separates thousands and decimals by language", () => {
    expect(formatNumber(12345.6, undefined, "en")).toBe("12,345.6");
    expect(formatNumber(12345.6, undefined, "fr")).toBe("12\u202f345,6");
  });
  it("takes Intl options (percentages)", () => {
    const pct = { style: "percent", minimumFractionDigits: 1, maximumFractionDigits: 1 } as const;
    expect(formatNumber(0.123, pct, "en")).toBe("12.3%");
    expect(formatNumber(0.123, pct, "fr")).toMatch(/^12,3\s%$/); // a no-break space, narrow or not by ICU version
  });
});

describe("formatPercent", () => {
  it("writes a percentage out of 100 in the language's format", () => {
    expect(formatPercent(12.345, 1, "en")).toBe("12.3%");
    expect(formatPercent(12.345, 1, "fr")).toBe("12,3\u202f%");
    expect(formatPercent(100, 0, "en")).toBe("100%");
    expect(formatPercent(1234.5, 1, "fr")).toBe("1\u202f234,5\u202f%");
  });
});

describe("the match screen", () => {
  it("names a building's buffs in the hover tooltip in each language", () => {
    const range = (lang: "en" | "fr", card: string) => translate("match.buff.range", { card, pct: formatPercent(15, 0, lang) }, lang);
    expect(range("en", "Observation post")).toBe("Observation post +15% range");
    expect(range("fr", "Poste d'observation")).toBe("Poste d'observation +15\u202f% de portée");
    expect(translate("match.buff.fireRate", { card: "Dépôt de munitions", pct: formatPercent(25, 0, "fr") }, "fr")).toBe("Dépôt de munitions +25\u202f% de cadence");
    expect(translate("match.buff.repair", { card: "Engineer corps", hp: 5 }, "en")).toBe("Engineer corps +5 HP/s");
  });
  // index.html names its texts' keys in data-t attributes (translatePage):
  // each is an English key, and an element's inline text is that key's.
  const html = readFileSync(new URL("../../index.html", import.meta.url), "utf8");
  it("index.html names only catalogue keys, its inline texts the English ones", () => {
    const keys = [...html.matchAll(/data-t(?:-tip|-title|-label|-placeholder)?="([^"]+)"/g)].map((m) => m[1]);
    expect(keys.length).toBeGreaterThan(20);
    expect(keys.filter((k) => !Object.hasOwn(en, k))).toEqual([]);
    const texts = [...html.matchAll(/data-t="([^"]+)"[^>]*>([^<]*)</g)].map((m) => [m[1], m[2]]);
    for (const [k, text] of texts) expect(text, k).toBe(en[k as Key]);
  });
  it("counts piles with the language's plurals", () => {
    expect([0, 1, 2].map((n) => translate("match.deckTip", { n }, "en"))).toEqual(["Deck: 0 cards left to draw.", "Deck: 1 card left to draw.", "Deck: 2 cards left to draw."]);
    expect([0, 1, 2].map((n) => translate("match.exileTip", { n }, "fr"))).toEqual([
      "Exil : 0 carte. Les cartes consommables jouées dans cette partie, retirées du deck.",
      "Exil : 1 carte. Les cartes consommables jouées dans cette partie, retirées du deck.",
      "Exil : 2 cartes. Les cartes consommables jouées dans cette partie, retirées du deck.",
    ]);
  });
  it("writes the result rows' numbers in the language's format", () => {
    const vars = { end: 1234, start: 5678, pct: formatPercent((100 * 1234) / 5678, 1, "fr") };
    expect(translate("match.result.savedOfStart", vars, "fr")).toBe("1\u202f234 / 5\u202f678 (21,7\u202f%)");
    expect(translate("match.result.savedOfStart", { ...vars, pct: formatPercent((100 * 1234) / 5678, 1, "en") }, "en")).toBe("1,234 / 5,678 (21.7%)");
  });
});
