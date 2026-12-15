// The page's language (web/src/i18n): the browser's language on a first
// visit, the switcher on the map screen (saved in the profile and in this
// browser, then a reload), the profile's choice over this browser's,
// <html lang>, and the Progress screen with no English left in French. Every other spec
// runs in English (playwright.config.ts pins the locale).
import type { Page } from "@playwright/test";
import { en } from "../src/i18n/en";
import { fr } from "../src/i18n/fr";
import { expect, hook, test } from "./offline";
import { LOAD_WAIT_MS } from "./ui";

async function openApp(page: Page) {
  await page.goto("/?test=1");
  await page.waitForFunction(() => !!window.__zt?.profile?.ready, null, { timeout: LOAD_WAIT_MS });
}

async function openProgress(page: Page) {
  await page.locator("#p-open-progress").click();
  await expect(page.locator("#progress")).toBeVisible();
}

/** The English texts of the Progress screen (its tabs, tiers, headings)
 *  that French does not share, cut at their placeholders. */
const ENGLISH_ONLY = (Object.keys(en) as (keyof typeof en)[])
  .filter((k) => /^(screen|progress|tier)\./.test(k))
  .flatMap((k) => (en[k] as string).split(/\{\w+\}/).map((s) => s.replace(/^[\s·:(),]+|[\s·:(),]+$/g, "")))
  .filter((s) => s.length >= 4 && !Object.values(fr).some((v) => typeof v === "string" && v.includes(s)));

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
