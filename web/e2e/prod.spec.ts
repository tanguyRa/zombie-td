// The production image (Dockerfile.prod, served by web/server/main.ts), run
// by playwright.prod.config.ts: the page is cross-origin isolated, and a
// whole match on a committed level plays to the end (offline, as every
// other test) and is paid once the server's verifier has replayed it. The second test checks the real outside services under the
// isolation headers, so it hits the network: it only runs with
// ZT_NETWORK=1 (DECISIONS.md, "Production server").
import { test as online, type Page } from "@playwright/test";
import cards from "../../cards.json" with { type: "json" };
import { expect, hook, test } from "./offline";
import { runScenario } from "./scenario";
import { LOAD_WAIT_MS, OPEN_LEVEL_MS, openLevel, pageApi } from "./ui";

const isolated = (page: Page) => page.evaluate(() => crossOriginIsolated);

test("the production server plays a match, cross-origin isolated", async ({ page }, info) => {
  const PLAY_MS = 10 * 60_000; // as match.spec.ts
  const VERIFY_MS = 5 * 60_000; // the server's replay of the whole match
  test.setTimeout(OPEN_LEVEL_MS + PLAY_MS + VERIFY_MS);
  const t0 = Date.now();
  await openLevel(page, "Paris — Le Marais", 12);
  expect(await isolated(page)).toBe(true);
  await runScenario(pageApi(page, { deadline: t0 + OPEN_LEVEL_MS + PLAY_MS }), cards as never, (s) => console.log(`${info.project.name}: ${s}`));
  await expect(page.locator("#r-title")).toHaveText("Match won: 8 waves cleared");
  expect(await hook(page, (h) => h.status!.phase)).toBe("match_won");
  await expect(page.locator("#r-payout .po-total")).toHaveText(/^\+\d+ resupply tickets?$/, { timeout: VERIFY_MS });
  expect(await hook(page, (h) => h.profile.claims().map((c) => [c.paid, c.cleared]))).toEqual([[true, true]]);
});

online("map tiles, fonts, Nominatim and Overpass load under the isolation headers", async ({ page }) => {
  online.skip(process.env.ZT_NETWORK !== "1", "hits the network: ZT_NETWORK=1");
  online.setTimeout(10 * 60_000);
  const failed: string[] = [];
  page.on("requestfailed", (r) => failed.push(`${r.url()}: ${r.failure()?.errorText}`));
  const ok = (host: string, path: RegExp) => page.waitForResponse((r) => new URL(r.url()).host === host && path.test(new URL(r.url()).pathname) && r.ok(), { timeout: 60_000 });

  // The street map: its style, vector tiles and fonts (glyphs).
  const tile = ok("tiles.openfreemap.org", /\/planet\/.*\.pbf$/);
  const font = ok("tiles.openfreemap.org", /^\/fonts\/.*\.pbf$/);
  await page.goto("/?test=1");
  await page.waitForFunction(() => !!window.__zt);
  expect(await isolated(page)).toBe(true);
  await Promise.all([tile, font]);
  await expect.poll(() => page.evaluate(() => window.__zt.debug.map.loaded()), { timeout: 60_000 }).toBe(true);

  // A Nominatim search, then its first result's place: its blocks from Overpass.
  const search = ok("nominatim.openstreetmap.org", /^\/search$/);
  await page.locator("#search-q").fill("Place des Vosges, Paris");
  await page.locator("#search-q").press("Enter");
  await search;
  await page.locator("#results button").first().click();
  await page.locator("#go").click();
  await expect.poll(() => hook(page, (h) => h.phase), { timeout: 5 * LOAD_WAIT_MS }).toBe("prep");
  const map = await hook(page, (h) => h.map!);
  expect(map.stats.fetched).toBeGreaterThan(0);
  expect(map.refused).toEqual([]);
  // Nothing from those services was blocked (a COEP block is a failed
  // request); tiles the map cancels itself as it moves don't count.
  const blocked = failed.filter((f) => /openfreemap|nominatim|overpass/.test(f) && !/ABORTED|cancelled/i.test(f));
  expect(blocked).toEqual([]);
});
