// The translation core (web/src/i18n): the language picked on first visit,
// the English fallback of a key missing from a catalogue, plurals and
// numbers in each language.
import { afterEach, describe, expect, it } from "vitest";
import { format, formatNumber, language, pickLanguage, translate } from "../../src/i18n";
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
