// The profile screens' words (src/ui/profiletext.ts) in English and French:
// card stamps, crate lore read back in the page's language, and card order
// by name in the active language.
import { describe, expect, it } from "vitest";
import { compareCards, crateLoreText, stampText } from "../../src/ui/profiletext";
import { crateLore } from "../../src/profile/crates";
import { DEFAULT_TABLES } from "../../src/profile";
import { Pcg32 } from "../../src/profile/pcg32";
import type { CardInstance } from "../../src/profile/types";

describe("card stamps", () => {
  const card = (stamp: unknown) => ({ stamp }) as CardInstance;
  const stamp = { district: "Le Marais", city: "Paris", wave: 8, tier: "veteran", populationSaved: 1234, mvpCard: "airstrike", date: "2026-12-16" };

  it("name the place, wave, tier, people saved and the MVP card", () => {
    expect(stampText(card(stamp), "en")).toBe("Le Marais, Paris · eighth wave · Veteran · 1,234 saved · MVP Airstrike · 2026-12-16");
    expect(stampText(card(stamp), "fr")).toBe("Le Marais, Paris · huitième vague · Vétéran · 1 234 sauvés · meilleure carte : Frappe aérienne · 2026-12-16");
    expect(stampText(card({ ...stamp, populationSaved: 1, mvpCard: null }), "fr")).toBe("Le Marais, Paris · huitième vague · Vétéran · 1 sauvé · 2026-12-16");
  });

  it("say a starter card has none", () => {
    expect(stampText(card(null), "en")).toBe("Account-bound · starter deck (no stamp, not tradeable)");
    expect(stampText(card(null), "fr")).toBe("Liée au compte · deck de départ (sans tampon, non échangeable)");
  });
});

describe("crate lore", () => {
  const rewards = DEFAULT_TABLES.rewards;

  it("shows a stored English line in French, from the template it reads as", () => {
    for (const source of Object.keys(rewards.crates.lore)) {
      for (let seed = 0n; seed < 6n; seed++) {
        const line = crateLore(new Pcg32(seed, 9n), rewards, source as never, "Le Marais", "Paris", 3, "elite");
        expect(crateLoreText({ source: source as never, lore: line }, "en")).toBe(line);
        const fr = crateLoreText({ source: source as never, lore: line }, "fr");
        expect(fr).toContain("Le Marais, Paris");
        expect(fr).toContain("(Élite)");
        expect(fr).not.toBe(line);
        if (line.includes("third wave")) expect(fr).toContain("troisième vague");
      }
    }
  });

  it("leaves a line no template reads as unchanged", () => {
    expect(crateLoreText({ source: "payout", lore: "Some other line." }, "fr")).toBe("Some other line.");
  });
});

describe("card order", () => {
  it("sorts by rarity, then by name in the active language", () => {
    const ids = ["airstrike", "mortar", "escort_team", "rifles", "heavy_stockade", "infantry_squad", "bait"];
    expect([...ids].sort((a, b) => compareCards(a, b, "en"))).toEqual(["bait", "rifles", "escort_team", "heavy_stockade", "infantry_squad", "mortar", "airstrike"]);
    // French names: Appât, Fusils; Équipe d'escorte (with the E's, not
    // after the Z's), Escouade d'infanterie, Mortier, Palissade lourde.
    expect([...ids].sort((a, b) => compareCards(a, b, "fr"))).toEqual(["bait", "rifles", "escort_team", "infantry_squad", "mortar", "heavy_stockade", "airstrike"]);
  });
});
