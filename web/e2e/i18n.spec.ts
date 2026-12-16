// The page's language (web/src/i18n): the browser's language on a first
// visit, the switcher on the map screen (saved in the profile and in this
// browser, then a reload), the profile's choice over this browser's,
// <html lang>, the Progress screen, the match screen, the map screen with
// its place search and match setup, the replay viewer and the other profile
// screens (collection, deck builder, crates, history, the payout panel) with
// no English left in French, and a simulation refusal in French. Every other
// spec runs in English (playwright.config.ts pins the locale).
import { readFileSync } from "node:fs";
import type { Page } from "@playwright/test";
import { en } from "../src/i18n/en";
import { fr } from "../src/i18n/fr";
import { REPO } from "../test/unit/fixtures";
import { expect, hook, test } from "./offline";
import { LOAD_WAIT_MS, OPEN_LEVEL_MS, clickCard, clickSim, openLevel, openMenu, uiAction, waitMapIdle } from "./ui";

async function openApp(page: Page) {
  await page.goto("/?test=1");
  await page.waitForFunction(() => !!window.__zt?.profile?.ready, null, { timeout: LOAD_WAIT_MS });
}

async function openProgress(page: Page) {
  await page.locator("#p-open-progress").click();
  await expect(page.locator("#progress")).toBeVisible();
}

const texts = (t: string | object) => (typeof t === "string" ? [t] : (Object.values(t) as string[]));
const FRENCH = Object.values(fr).flatMap(texts);
/** The English texts of the catalogue keys matching `keys` that French
 *  does not share, cut at their placeholders. */
const englishOnly = (keys: RegExp) =>
  (Object.keys(en) as (keyof typeof en)[])
    .filter((k) => keys.test(k))
    .flatMap((k) => texts(en[k]))
    .flatMap((t) => t.split(/\{\w+\}/).map((s) => s.replace(/^[\s·:(),.+/"…]+|[\s·:(),.+/"…]+$/g, "")))
    .filter((s) => s.length >= 4 && !FRENCH.some((v) => v.includes(s)));
/** The Progress screen's (its tabs, tiers, headings). */
const ENGLISH_ONLY = englishOnly(/^(screen|progress|tier)\./);
/** The match screen's. */
const MATCH_ENGLISH_ONLY = englishOnly(/^match\./);
/** The other profile screens' and the payout panel's. */
const PROFILE_ENGLISH = englishOnly(/^(screen|tier|wave|stamp|card|deck|collection|crates|history|payout)\./);

test.describe("a French browser", () => {
  test.use({ locale: "fr-FR" });

  test("starts in French: <html lang>, the switcher and a Progress screen with no English", async ({ page }) => {
    await openApp(page);
    await expect(page.locator("html")).toHaveAttribute("lang", "fr");
    await expect(page.locator("#lang")).toHaveValue("fr");
    await openProgress(page);
    await expect(page.locator("#progress h3").first()).toHaveText("Niveaux de difficulté");
    await expect(page.locator('#pr-tiers li[data-tier="recruit"]')).toContainText("Recrue : débloqué · population ×");
    await expect(page.locator('#pr-tiers li[data-tier="nightmare"]')).toContainText("Cauchemar : verrouillé");
    await expect(page.locator('[data-screen="progress"][role="tab"]')).toHaveText("Progression");
    const text = await page.locator("#profile-screen").innerText();
    expect(ENGLISH_ONLY.length).toBeGreaterThan(10);
    expect(ENGLISH_ONLY.filter((s) => text.includes(s))).toEqual([]);
  });

  test("a match in French: HUD, hand, hints, menu and the result panel, numbers in French, no English left", async ({ page }) => {
    await openApp(page);
    await page.getByRole("button", { name: "Paris — Le Marais" }).click();
    await expect.poll(() => hook(page, (h) => h.phase), { timeout: LOAD_WAIT_MS }).toBe("prep");
    await waitMapIdle(page);
    const st = (await hook(page, (h) => h.status))!;
    await expect(page.locator("#phase")).toHaveText("Préparation");
    await expect(page.locator("#start")).toHaveText("Lancer la vague");
    await expect(page.locator("#mulligan")).toHaveText("Mulligan (1 de ravitaillement)");
    await expect(page.locator("#h-wave-row")).toHaveText("Vague 1/8");
    await expect(page.locator("#h-wave-row")).toHaveAttribute("data-tip", /^Vague 1 sur 8\./);
    await expect(page.locator("#h-fatigue-row")).toHaveText("Endurance vitesse 100\u202f%");
    await expect(page.locator("#h-civ")).toHaveText(st.stats.civilians.toLocaleString("fr-FR"));
    await expect(page.locator("#h-deck-row")).toHaveAttribute("data-tip", "Deck : 15 cartes à piocher.");
    await expect(page.locator("#h-saved")).toHaveText("100\u202f%");
    await expect(page.locator("#hand .c-keep").first()).toHaveText("Garder");
    // A garrison card: the targeting panel and its hint.
    await clickCard(page, 0);
    await expect(page.locator("#sel-name")).toHaveText(/^Fusils de chasse · \d+ de ravitaillement$/);
    await expect(page.locator("#hint")).toHaveText("Cliquez jusqu'à 2 bâtiments en surbrillance (0/2)");
    await expect(page.locator("#sel-cancel")).toHaveText("Annuler Esc");
    expect(MATCH_ENGLISH_ONLY.length).toBeGreaterThan(50);
    const noEnglish = async () => {
      const text = await page.locator("body").innerText();
      expect(MATCH_ENGLISH_ONLY.filter((s) => text.includes(s))).toEqual([]);
    };
    await noEnglish();
    await page.keyboard.press("Escape");
    await openMenu(page);
    await expect(page.locator("#retry")).toHaveText("Rejouer la vague");
    await expect(page.locator("#back")).toHaveText("Retour à la carte");
    await noEnglish();
    await page.locator("#menu").click();

    // The wave, undefended, at full speed to its end: the result panel.
    await page.locator("#start").click();
    await expect(page.locator("#start")).toHaveText("Vague en cours");
    await hook(page, (h) => {
      h.pauseAt(null);
      h.speed(0);
      h.pause(false);
    });
    await expect.poll(() => hook(page, (h) => h.phase), { timeout: 120_000 }).toMatch(/^wave_(won|lost)$/);
    await expect(page.locator("#result")).toBeVisible();
    await expect(page.locator("#r-title")).toHaveText(/^Vague 1 (tenue|perdue)$/);
    await expect(page.locator("#r-stats dt")).toHaveText(["Issue", "Sauvés", "Zombies tués", "Ravitaillement gagné", "Temps"]);
    const r = (await hook(page, (h) => h.results)).at(-1)!;
    const pct = ((100 * r.end_civilians) / r.start_civilians).toLocaleString("fr-FR", { minimumFractionDigits: 1, maximumFractionDigits: 1 });
    await expect(page.locator("#r-stats dd").nth(1)).toHaveText(`${r.end_civilians.toLocaleString("fr-FR")} / ${r.start_civilians.toLocaleString("fr-FR")} (${pct}\u202f%)`);
    await noEnglish();
  });

  test("a refusal of the simulation is told in French, naming the card in French", async ({ page }) => {
    // Seed 3's first hand holds Grenades, a tactical card: refused in prep.
    await openLevel(page, "Paris — Le Marais", 3);
    const gi = (await hook(page, (h) => h.hand)).findIndex((c) => c.card === "grenades");
    const [cx, cy] = (await hook(page, (h) => h.level!.center))!;
    const err = await uiAction(page, async () => {
      await clickCard(page, gi);
      await clickSim(page, cx, cy);
    });
    expect(err).toBe("Grenades est une carte tactique : elle ne se joue que pendant une vague, pas pendant la préparation");
    await expect(page.locator("#toast")).toHaveText(err!);
  });

  test("the map screen, place search and match setup show no English", async ({ page, routeExternal }) => {
    await routeExternal(/^https:\/\/nominatim\.openstreetmap\.org\//, (route) =>
      route.fulfill({ status: 200, contentType: "application/json", headers: { "Access-Control-Allow-Origin": "*" }, body: "[]" }),
    );
    await openApp(page);
    await expect(page.locator("#go")).toHaveText("Commencer ici");
    await expect(page.locator("#pick-name")).toHaveText("Cherchez une adresse ou cliquez sur la carte pour poser une épingle.");
    await expect(page.locator("#search-q")).toHaveAttribute("placeholder", "Chercher une adresse ou un lieu");
    await expect(page.locator("#open-replay")).toHaveAttribute("title", /^Rejouer un enregistrement de partie/);
    await expect(page.locator("#presets")).toContainText("Le Vésinet (banlieue)");
    await expect(page.locator("#profile-bar")).toContainText("Préparer la partie");
    await expect(page.locator("#p-open-crates")).toHaveText("Caisses · 0 ticket"); // French: 0 is singular
    await expect(page.locator(".maplibregl-ctrl-zoom-in")).toHaveAttribute("title", "Zoomer");
    await page.locator("#search-q").fill("nulle part");
    await page.locator("#search-q").press("Enter");
    await expect(page.locator("#results")).toHaveText("Aucun résultat");
    const english = englishOnly(/^(map|setup|screen|tier)\./);
    expect(english.length).toBeGreaterThan(10);
    const text = await page.locator("#explore").innerText();
    expect(english.filter((s) => text.includes(s))).toEqual([]);
  });

  test("the replay viewer shows no English, and its verdict reads in French", async ({ page }) => {
    test.setTimeout(5 * 60_000 + 2 * LOAD_WAIT_MS);
    await openApp(page);
    await page.locator("#open-replay").click();
    await expect(page.locator("#replay-picker h2")).toHaveText("Revoir une partie");
    const english = englishOnly(/^replay\./);
    expect(english.length).toBeGreaterThan(10);
    const picker = await page.locator("#replay-picker").innerText();
    expect(english.filter((s) => picker.includes(s))).toEqual([]);
    const golden = readFileSync(`${REPO}crates/sim-core/tests/fixtures/run_record_golden.json`, "utf8");
    await page.locator("#rp-files").setInputFiles({ name: "run.json", mimeType: "application/json", buffer: Buffer.from(golden) });
    await expect.poll(() => hook(page, (h) => h.replay.active), { timeout: LOAD_WAIT_MS }).toBe(true);
    await page.locator("#rv-speed-0").click();
    if (await hook(page, (h) => h.replay.paused)) await page.locator("#rv-pause").click();
    await expect.poll(() => hook(page, (h) => h.replay.done), { timeout: 5 * 60_000, intervals: [100, 250, 500] }).toBe(true);
    await expect(page.locator("#rv-verdict")).toHaveText(/^Vérifiée : chaque empreinte correspond à l'enregistrement \(\d+ tentatives, empreinte finale /);
    await expect(page.locator('#rv-checks li[data-attempt="0"]')).toContainText("Tentative 1 · vague 1 · abandonnée");
    await expect(page.locator("#rv-title")).toContainText("carte : niveau intégré");
    const panel = await page.locator("#replay-panel").innerText();
    expect(english.filter((s) => panel.includes(s))).toEqual([]);
  });

  test("the profile screens and the payout panel hold no English", async ({ page }) => {
    test.setTimeout(OPEN_LEVEL_MS + 60_000);
    expect(PROFILE_ENGLISH.length).toBeGreaterThan(50);
    const english = (text: string) => PROFILE_ENGLISH.filter((s) => text.includes(s));
    await openApp(page);
    await page.locator("#p-home").check();
    await page.getByRole("button", { name: "Paris — Le Marais" }).click();
    await expect.poll(() => hook(page, (h) => (h.phase === "prep" && h.profile.match ? h.hand.length : 0)), { timeout: OPEN_LEVEL_MS }).toBe(5);
    expect(await hook(page, (h) => h.startWave())).toBeNull();
    expect(await hook(page, (h) => h.profile.fastForwardClear())).toMatchObject({ paid: true });
    await expect(page.locator("#payout h3")).toHaveText("Partie réussie : ravitaillement");
    await expect(page.locator("#payout .po-total")).toHaveText(/^\+\d+ bons de ravitaillement$/);
    await expect(page.locator("#payout .po-unlock")).toHaveText("Débloqué : Vétéran");
    await page.locator("#hometown-open").click();
    await expect(page.locator("#payout .crate-open .lore")).toContainText("secteur Le Marais, Paris");
    expect(english(await page.locator("#payout").innerText())).toEqual([]);
    await page.locator("#payout-close").click();
    await openMenu(page);
    await page.locator("#back").click();

    await page.locator("#p-open-collection").click();
    await expect(page.locator("#collection .coll-card .bound").first()).toHaveText("liée au compte");
    expect(english(await page.locator("#profile-screen").innerText())).toEqual([]);

    await page.locator('#profile-screen [data-screen="deck"]').click();
    await expect(page.locator("#db-errors")).toHaveText("Deck valide.");
    await page.locator("#db-new").click();
    await page.locator("#deck-builder .db-entry .db-remove").first().click();
    await expect(page.locator("#db-count")).toHaveText("19 / 20 cartes");
    await expect(page.locator("#db-errors")).toHaveText("un deck a exactement 20 cartes, celui-ci en a 19");
    expect(english(await page.locator("#profile-screen").innerText())).toEqual([]);

    await page.locator('#profile-screen [data-screen="crates"]').click();
    await expect(page.locator("#cr-tickets")).toContainText("bons de ravitaillement");
    await expect(page.locator("#crates .crate-item .lore")).toContainText("secteur Le Marais, Paris");
    expect(english(await page.locator("#profile-screen").innerText())).toEqual([]);

    await page.locator('#profile-screen [data-screen="history"]').click();
    await expect(page.locator("#history .hist-outcome")).toHaveText("Réussie");
    expect(english(await page.locator("#profile-screen").innerText())).toEqual([]);
  });

  test("the switcher saves English over the browser's French", async ({ page }) => {
    await openApp(page);
    await page.locator("#lang").selectOption("en");
    await expect(page.locator("html")).toHaveAttribute("lang", "en");
    await page.waitForFunction(() => !!window.__zt?.profile?.ready, null, { timeout: LOAD_WAIT_MS });
    await page.reload();
    await expect(page.locator("html")).toHaveAttribute("lang", "en");
    await expect(page.locator("#lang")).toHaveValue("en");
  });
});

test("an English browser starts in English; the switcher reloads the page in French and keeps it", async ({ page }) => {
  await openApp(page);
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
  await openProgress(page);
  await expect(page.locator("#progress h3").first()).toHaveText("Difficulty tiers");
  await page.locator("#ps-close").click();

  await page.locator("#lang").selectOption("fr");
  await expect(page.locator("html")).toHaveAttribute("lang", "fr");
  await page.waitForFunction(() => !!window.__zt?.profile?.ready, null, { timeout: LOAD_WAIT_MS });
  await openProgress(page);
  await expect(page.locator("#progress h3").first()).toHaveText("Niveaux de difficulté");

  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("lang", "fr");
  await expect(page.locator("#lang")).toHaveValue("fr");
});

test("the profile's language wins over the one this browser remembers", async ({ page }) => {
  await openApp(page);
  await page.locator("#lang").selectOption("fr");
  await expect(page.locator("html")).toHaveAttribute("lang", "fr");
  await page.waitForFunction(() => !!window.__zt?.profile?.ready, null, { timeout: LOAD_WAIT_MS });
  // This browser's copy says English (stale): the page opens in it, then
  // the profile (IndexedDB) says French and the page reloads in French.
  await page.evaluate(() => localStorage.setItem("ztd.language", "en"));
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("lang", "fr", { timeout: LOAD_WAIT_MS });
  await page.waitForFunction(() => !!window.__zt?.profile?.ready, null, { timeout: LOAD_WAIT_MS });
  await expect(page.locator("#lang")).toHaveValue("fr");
  expect(await page.evaluate(() => localStorage.getItem("ztd.language"))).toBe("fr");
});

test("no switcher during a match: switching would reload the page and lose it", async ({ page }) => {
  await openApp(page);
  await expect(page.locator("#lang")).toBeVisible();
  await page.getByRole("button", { name: "Paris — Le Marais" }).click();
  await expect.poll(() => hook(page, (h) => h.phase), { timeout: LOAD_WAIT_MS }).toBe("prep");
  await expect(page.locator("#lang")).toBeHidden();
});
