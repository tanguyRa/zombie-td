// Smaller match tests on Paris Le Marais: the HUD, the hand, invalid plays
// and their messages, phase rules, keep marks, fog, and that pause and speed
// never change the simulation.
import { expect, hook, hookWith, test } from "./offline";
import type { Locator, Page } from "@playwright/test";
import cardsJson from "../../cards.json" with { type: "json" };
import { centreOn, clickCard, clickKeep, clickSim, CORNERS, dragSim, expectApart, LOAD_WAIT_MS, OPEN_LEVEL_MS, openHand, openLevel, openMenu, pointAtCard, runTo, uiAction, waitMapIdle } from "./ui";

const MARAIS = "Paris — Le Marais";

/** A garrison's reach is drawn around its building, not as a circle: every
 *  point of `outline` is `r` from the building's walls (drawn around its
 *  convex hull, so up to a metre more beside a notch). */
function expectAround(outline: number[][], polygon: number[][], r: number) {
  const dist = ([x, y]: number[]) => {
    let best = Infinity;
    for (let i = 0; i < polygon.length; i++) {
      const [[ax, ay], [bx, by]] = [polygon[i], polygon[(i + 1) % polygon.length]];
      const [dx, dy] = [bx - ax, by - ay];
      const t = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy || 1)));
      best = Math.min(best, Math.hypot(ax + t * dx - x, ay + t * dy - y));
    }
    return best;
  };
  expect(outline.length).toBeGreaterThan(8);
  for (const pt of outline) {
    expect(dist(pt)).toBeGreaterThan(r - 0.01);
    expect(dist(pt)).toBeLessThan(r + 1);
  }
}

/** The first value of an SVG arc's stroke-dasharray (its length, out of a pathLength of 100). */
const arcLength = (page: Page, id: string) => page.locator(`#${id}`).evaluate((e) => parseFloat(e.getAttribute("stroke-dasharray")!));

/**
 * What the ring gauge paints: the defeat line's tick, as its centre (out of a
 * pathLength of 100) and whether it shows over the saved fill (drawn after it
 * and wider than it, so neither a blue nor a red fill hides it).
 */
const defeatTick = (page: Page) =>
  page.locator("#h-line").evaluate((line) => {
    const fill = document.getElementById("h-saved-arc")!;
    const [length] = line.getAttribute("stroke-dasharray")!.split(" ").map(parseFloat);
    const offset = parseFloat(line.getAttribute("stroke-dashoffset") ?? "0");
    const width = (e: Element) => parseFloat(getComputedStyle(e).strokeWidth);
    return {
      centre: length / 2 - offset,
      short: length <= 1,
      overFill: !!(fill.compareDocumentPosition(line) & Node.DOCUMENT_POSITION_FOLLOWING) && width(line) > width(fill),
    };
  });

test("HUD and hand show the match state", async ({ page }) => {
  await openLevel(page, MARAIS, 1);
  const st = (await hook(page, (h) => h.status))!;
  // Wave 1's prep: 8 + 6 supply, 20 cards - 5 drawn, nobody lost yet.
  expect(st).toMatchObject({ wave: 1, waves: 8, phase: "prep", supply: 14, deck_count: 15, discard_count: 0, exile_count: 0, retries: 0, mulligan_available: true });
  await expect(page.locator("#phase")).toHaveText("Prep");
  await expect(page.locator("#h-wave")).toHaveText("1/8");
  await expect(page.locator("#h-supply")).toHaveText("14");
  await expect(page.locator("#h-deck")).toHaveText("15");
  await expect(page.locator("#h-discard")).toHaveText("0");
  await expect(page.locator("#h-exile")).toHaveText("0");
  await expect(page.locator("#h-retries")).toHaveText("0");
  await expect(page.locator("#h-civ")).toHaveText(st.stats.civilians.toLocaleString("en-US"));
  await expect(page.locator("#h-inf")).toHaveText("0");
  await expect(page.locator("#h-zom")).toHaveText("0");
  // The ring gauge: the saved share, its full detail in the tooltip.
  await expect(page.locator("#h-saved")).toHaveText("100%");
  await expect(page.locator("#h-gauge")).toHaveAttribute("data-tip", `Civilians alive: 100.0% · ${st.stats.civilians.toLocaleString("en-US")}/${st.stats.civilians.toLocaleString("en-US")}. The wave is lost below 15% of them (the red mark).`);
  expect(await arcLength(page, "h-saved-arc")).toBeCloseTo(100, 3);
  // The defeat line shows over the full fill, at 15%.
  const prepTick = await defeatTick(page);
  expect(prepTick).toMatchObject({ short: true, overFill: true });
  expect(prepTick.centre).toBeCloseTo(15, 3);
  await expect(page.locator("#h-fatigue")).toHaveText("100% speed");
  // No wave clock in prep.
  await expect(page.locator("#h-time")).toBeHidden();
  for (const id of ["c-wave", "c-pop", "c-supply", "c-piles"]) await expect(page.locator(`#${id}`)).toBeVisible();
  await expect(page.locator("#mulligan")).toHaveText("Mulligan (1 supply)");
  await expect(page.locator("#start")).toHaveText("Start wave");
  await expect(page.locator("#pause")).toBeDisabled();

  // The hand: Poster cards with the name, cost, kind, rarity and phase of
  // each card as the core says, all playable in prep (no badge).
  const hand = await hook(page, (h) => h.hand);
  expect(hand.map((c) => c.card)).toEqual(["hunting_rifles", "light_fence", "rifles", "rifles", "mortar"]);
  const cards = page.locator("#hand .hcard");
  await expect(cards).toHaveCount(5);
  for (const c of hand) {
    const el = page.locator(`#hand .hcard[data-index="${c.hand_index}"]`);
    await expect(el).toHaveAttribute("aria-label", `${c.name}, ${c.kind}, cost ${c.cost}`);
    await expect(el.locator(".c-name")).toHaveText(c.name);
    await expect(el.locator(".c-cost")).toHaveText(String(c.cost));
    await expect(el.locator(".c-kind")).toHaveText(c.kind, { ignoreCase: true });
    await expect(el.locator(".c-rarity")).toHaveText(c.rarity, { ignoreCase: true });
    await expect(el.locator(".c-phase")).toHaveText("Prep");
    await expect(el.locator(".c-badge")).toHaveCount(0);
    await expect(el.locator(".c-keywords")).toHaveCount(0);
    await expect(el).toHaveClass(new RegExp(`rarity-${c.rarity}`));
  }
  // Stats as keyword + value, in card order (cards.json numbers).
  await expect(cards.nth(0).locator(".c-stat")).toHaveText(["×2 Buildings", "55 m Range", "50 Damage", "1/s Fire rate"]);
  await expect(cards.nth(1).locator(".c-stat")).toHaveText(["400 m Length", "300 Toughness"]);
  await expect(cards.nth(4).locator(".c-stat")).toHaveText(["×2 Buildings", "90 m Range", "60 Damage", "0.5/s Fire rate", "20 m Dead zone", "8 m Splash"]);

  // Start (through the button) and run 200 ticks: the HUD follows.
  await hook(page, (h) => h.startPaused());
  expect(await uiAction(page, () => page.locator("#start").click())).toBeNull();
  const t0 = await hook(page, (h) => h.tick);
  await runTo(page, t0 + 200);
  const run = (await hook(page, (h) => h.status))!;
  expect(run.phase).toBe("running");
  expect(run.wave_tick).toBe(200);
  await expect(page.locator("#phase")).toHaveText("Paused");
  await expect(page.locator("#pause")).toHaveText("Resume");
  await expect(page.locator("#h-time")).toHaveText("0:10");
  await expect(page.locator("#start")).toHaveText("Wave running");
  await expect(page.locator("#start")).toBeDisabled();
  await expect(page.locator("#h-zom")).toHaveText(run.stats.zombies.toLocaleString("en-US"));
  await expect(page.locator("#h-inf")).toHaveText(run.stats.infected.toLocaleString("en-US"));
  await expect(page.locator("#h-civ")).toHaveText(run.stats.civilians.toLocaleString("en-US"));
  await expect(page.locator("#h-supply")).toHaveText(String(run.supply));
  await expect(page.locator("#h-deck")).toHaveText(String(run.deck_count));
  await expect(page.locator("#h-discard")).toHaveText(String(run.discard_count));
  const share = run.stats.civilians / run.wave_start_civilians;
  await expect(page.locator("#h-saved")).toHaveText(`${Math.floor(100 * share)}%`);
  await expect(page.locator("#h-gauge")).toHaveAttribute(
    "data-tip",
    `Civilians alive: ${(100 * share).toFixed(1)}% · ${run.stats.civilians.toLocaleString("en-US")}/${run.wave_start_civilians.toLocaleString("en-US")}. The wave is lost below ${run.defeat_threshold} civilians (15%, the red mark).`,
  );
  expect(await arcLength(page, "h-saved-arc")).toBeCloseTo(100 * share, 3);
  // The red tick sits at the defeat threshold, over the fill.
  const runTick = await defeatTick(page);
  expect(runTick).toMatchObject({ short: true, overFill: true });
  expect(runTick.centre).toBeCloseTo((100 * run.defeat_threshold) / run.wave_start_civilians, 3);

  // Speed buttons only change the clock.
  await page.locator("#speed-2").click();
  await expect.poll(() => hook(page, (h) => h.perf!.speed)).toBe(2);
  await expect(page.locator("#speed-2")).toHaveClass(/\bon\b/);
  expect(await hook(page, (h) => h.tick)).toBe(t0 + 200);
  await page.locator("#pause").click();
  await expect.poll(() => hook(page, (h) => h.tick)).toBeGreaterThan(t0 + 200);
});

/** Each hand card's on-screen box (transforms included), in hand order. */
const cardBoxes = (page: Page) =>
  page.locator("#hand .hcard").evaluateAll((els) =>
    els.map((e) => {
      const r = e.getBoundingClientRect();
      return { x: r.x, y: r.y, w: r.width, h: r.height };
    }),
  );
type Box = { x: number; y: number; w: number; h: number };
const inside = (b: Box, vp: { width: number; height: number }) => b.x >= 0 && b.y >= 0 && b.x + b.w <= vp.width && b.y + b.h <= vp.height;

/** The shared tooltip's text, once shown, and whether it sits fully inside the viewport. */
async function shownTip(page: Page) {
  const tip = page.locator("#tip");
  await expect(tip).toBeVisible();
  const box = (await tip.boundingBox())!;
  const vp = page.viewportSize()!;
  return { text: await tip.textContent(), inside: box.x >= 0 && box.y >= 0 && box.x + box.width <= vp.width && box.y + box.height <= vp.height };
}

/** Whether the shared tooltip sits right above (or below) a target, once the
 *  fanned hand has settled: it follows a card that moves. */
const tipBy = (page: Page, target: Locator) =>
  expect
    .poll(async () => {
      const [t, b] = [(await page.locator("#tip").boundingBox())!, (await target.boundingBox())!];
      return Math.abs(t.y + t.height - (b.y - 10)) < 1 || Math.abs(t.y - (b.y + b.height + 10)) < 1;
    })
    .toBe(true);

test("tooltips: card keywords with the card's numbers on hover and focus, corner gauges and counters", async ({ page }) => {
  await openLevel(page, MARAIS, 1);
  // Seed 1's hand: hunting rifles, light fence, rifles, rifles, mortar.
  const cards = page.locator("#hand .hcard");
  await expect(cards).toHaveCount(5);
  const mortar = cards.nth(4);

  // Hover: the mortar's damage, worked out from zombie HP (100), on the
  // card under the pointer in the open hand.
  await pointAtCard(page, 4);
  await mortar.locator('.c-stat[data-kw="damage"]').hover();
  expect(await shownTip(page)).toEqual({ text: "Damage6060 damage per hit. Zombies have 100 HP, so one needs 2 hits.", inside: true });
  // Leaving it hides the tooltip.
  await page.mouse.move(640, 300);
  await expect(page.locator("#tip")).toBeHidden();

  // Keyboard, the hand at rest: Tab from the mortar's range to its damage
  // opens the hand, brings the mortar to the front (its icons not under a
  // neighbour) and shows the same tooltip, next to the icon once settled.
  await mortar.locator('.c-stat[data-kw="range"]').focus();
  await page.keyboard.press("Tab");
  const damage = mortar.locator('.c-stat[data-kw="damage"]');
  await expect(damage).toBeFocused();
  expect((await shownTip(page)).text).toBe("Damage6060 damage per hit. Zombies have 100 HP, so one needs 2 hits.");
  await expect.poll(async () => (await cardBoxes(page)).map((b) => inside(b, page.viewportSize()!))).toEqual([true, true, true, true, true]);
  await tipBy(page, damage);
  expect(await damage.evaluate((e) => { const r = e.getBoundingClientRect(); return e.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)); })).toBe(true);
  expect((await shownTip(page)).inside).toBe(true);
  await page.keyboard.press("Tab");
  expect((await shownTip(page)).text).toBe("Fire rate0.5/s0.5 shots per second: 30 damage per second, about one zombie every 4.0 s.");
  // Every icon of the first card, which its neighbour overlaps, is on top
  // when focused, its tooltip next to it.
  const stops = cards.nth(0).locator("[data-tip]");
  for (let i = 0; i < (await stops.count()); i++) {
    await stops.nth(i).focus();
    await tipBy(page, stops.nth(i));
    expect(await stops.nth(i).evaluate((e) => { const r = e.getBoundingClientRect(); return e.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)); }), String(i)).toBe(true);
  }

  // The cards at either end of the hand: the light fence's toughness and
  // the first card's cost, their tooltips fully inside the viewport.
  await pointAtCard(page, 1);
  await cards.nth(1).locator('.c-stat[data-kw="toughness"]').hover();
  expect(await shownTip(page)).toEqual({
    text: "Toughness300Each segment has 300 HP (medium). A zombie claws at 10 HP per second, so a lone zombie needs ~30 s to break through.",
    inside: true,
  });
  await pointAtCard(page, 0);
  await cards.nth(0).locator(".c-cost").hover();
  expect(await shownTip(page)).toMatchObject({ text: expect.stringMatching(/^Cost2Costs 2 supply\. Winning a wave earns 6 supply/), inside: true });
  await pointAtCard(page, 4);
  for (const sel of [".c-rarity", ".c-phase", ".c-kind"]) {
    await mortar.locator(sel).hover();
    expect((await shownTip(page)).inside, sel).toBe(true);
  }

  // The corner gauges and counters.
  const st = (await hook(page, (h) => h.status))!;
  const civ = st.stats.civilians.toLocaleString("en-US");
  const corner: [string, string | RegExp][] = [
    ["#h-gauge", `Civilians alive: 100.0% · ${civ}/${civ}. The wave is lost below 15% of them (the red mark).`],
    ["#h-wave-row", /^Wave 1 of 8\./],
    ["#c-pop .cnt.civ", /^Civilians alive/],
    ["#c-pop .cnt.inf", /^Infected/],
    ["#c-pop .cnt.zom", /^Zombies/],
    ["#h-supply-row", /^Supply: 14, what cards cost to play\. Winning a wave earns 6 supply/],
    ["#mulligan", /costs 1 supply\.$/],
    ["#h-deck-row", "Deck: 15 cards left to draw."],
    ["#h-discard-row", "Discard: 0 cards. Shuffled back into the deck when it runs out."],
    ["#h-exile-row", "Exiled: 0 cards. Consumable cards played this match, gone from the deck."],
    ["#h-fatigue-row", /^Civilian stamina/],
  ];
  for (const [sel, text] of corner) {
    await page.locator(sel).hover();
    const t = await shownTip(page);
    if (typeof text === "string") expect(t.text, sel).toBe(text);
    else expect(t.text, sel).toMatch(text);
    expect(t.inside, sel).toBe(true);
  }
  // A counter shows its tip on keyboard focus too.
  await page.locator("#h-deck-row").focus();
  expect((await shownTip(page)).text).toBe("Deck: 15 cards left to draw.");
});

test("on a phone the panels of both screens stay apart, the map controls included", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto("/?test=1");
  await page.waitForFunction(() => !!window.__zt);
  // The map screen: the search box, the pick card and the map controls.
  await expectApart(page, [".explore-panel", ".pick-card", "#map-ctrls"]);
  await openLevel(page, MARAIS, 1);
  await page.mouse.move(187, 300);
  await expectApart(page, [...CORNERS, "#map-ctrls", "#hand"]);
  // The menu opens beside the map controls, clear of the corner panels.
  await openMenu(page);
  await expectApart(page, [...CORNERS, "#map-ctrls", "#menu-panel"]);
});

test("the fanned hand: costs show at rest, whole cards when open, a hovered card leaves its neighbours", async ({ page }) => {
  await openLevel(page, MARAIS, 1);
  const vp = page.viewportSize()!;
  const cards = page.locator("#hand .hcard");
  await expect(cards).toHaveCount(5);
  // The pointer away from the hand.
  await page.mouse.move(vp.width / 2, vp.height / 2);

  // At rest: every card's cost is on screen, first and last included; the
  // cards themselves mostly are not.
  await expect
    .poll(() => page.locator("#hand .hcard .c-cost").evaluateAll((els) => els.map((e) => e.getBoundingClientRect()).map((r) => r.x >= 0 && r.y >= 0 && r.right <= innerWidth && r.bottom <= innerHeight)))
    .toEqual([true, true, true, true, true]);
  expect((await cardBoxes(page)).some((b) => inside(b, vp))).toBe(false);
  // The fan is centred in the hand's layout cell, between the bottom corner panels.
  const rest = await cardBoxes(page);
  const hand = (await page.locator("#hand").boundingBox())!;
  expect((rest[0].x + rest[4].x + rest[4].w) / 2).toBeCloseTo(hand.x + hand.width / 2, -1);

  // The pointer at the bottom edge opens it: every card whole on screen.
  await openHand(page);
  await expect.poll(async () => (await cardBoxes(page)).map((b) => inside(b, vp))).toEqual([true, true, true, true, true]);
  // The open hand stays off the corner panels.
  for (let i = 0; i < 5; i++) await expectApart(page, [...CORNERS, `#hand .hcard[data-index="${i}"]`]);

  // The card under the pointer grows; its neighbours stay where they are
  // (measured with the pointer on the last card, then on the second).
  const settledOn = async (i: number) => {
    await cards.nth(i).hover();
    // Straight and 1.2× its width.
    await expect.poll(() => cards.nth(i).evaluate((e) => e.getBoundingClientRect().width / (e as HTMLElement).offsetWidth)).toBeCloseTo(1.2, 2);
    await page.waitForTimeout(300);
    return cardBoxes(page);
  };
  const onLast = await settledOn(4);
  const onSecond = await settledOn(1);
  for (const i of [0, 2, 3]) expect(onSecond[i]).toEqual(onLast[i]);
  expect(inside(onSecond[1], vp)).toBe(true);

  // Leaving the hand and the zone drops it back to rest.
  await page.mouse.move(vp.width / 2, vp.height / 2);
  await expect.poll(async () => (await cardBoxes(page)).some((b) => inside(b, vp))).toBe(false);
});

test("the fanned hand: 1 to 7 cards, open, stay whole, centred and off the corner panels", async ({ page }) => {
  await openLevel(page, MARAIS, 1);
  const vp = page.viewportSize()!;
  for (const n of [1, 3, 6, 7]) {
    // Wave 1's prep draws 5: copies of the first card make n (as HandUi
    // lays them out: each card's offset from the middle one, and the outer one's).
    await page.mouse.move(vp.width / 2, vp.height / 2);
    await page.locator("#hand").evaluate((hand, n) => {
      const card = hand.querySelector(".hcard")!;
      const omax = (n - 1) / 2;
      hand.style.setProperty("--omax", String(omax));
      hand.replaceChildren(
        ...Array.from({ length: n }, (_, i) => {
          const c = card.cloneNode(true) as HTMLElement;
          c.dataset.index = String(i);
          c.style.setProperty("--o", String(i - omax));
          return c;
        }),
      );
    }, n);
    await openHand(page);
    await expect.poll(async () => (await cardBoxes(page)).every((b) => inside(b, vp)), `${n} cards whole`).toBe(true);
    await page.waitForTimeout(300);
    const open = await cardBoxes(page);
    const left = Math.min(...open.map((b) => b.x));
    const right = Math.max(...open.map((b) => b.x + b.w));
    const hand = (await page.locator("#hand").boundingBox())!;
    expect((left + right) / 2, `${n} cards centred in the hand's cell`).toBeCloseTo(hand.x + hand.width / 2, -1);
    for (let i = 0; i < n; i++) await expectApart(page, [...CORNERS, `#hand .hcard[data-index="${i}"]`]);
  }
});

test("the fanned hand: keyboard focus opens it, Enter selects, Esc cancels", async ({ page }) => {
  await openLevel(page, MARAIS, 1);
  const vp = page.viewportSize()!;
  await page.mouse.move(vp.width / 2, vp.height / 2);
  // Tab from card 0's cost back to card 0: keyboard focus.
  await page.locator('#hand .hcard[data-index="0"] .c-cost').focus();
  await page.keyboard.press("Shift+Tab");
  await expect(page.locator('#hand .hcard[data-index="0"]')).toBeFocused();
  await expect.poll(async () => (await cardBoxes(page)).map((b) => inside(b, vp))).toEqual([true, true, true, true, true]);
  // The page did not scroll to the focused card.
  expect(await page.evaluate(() => [scrollX, scrollY, document.body.scrollTop, document.documentElement.scrollTop])).toEqual([0, 0, 0, 0]);
  await page.keyboard.press("Enter");
  expect(await hook(page, (h) => h.selection?.card)).toBe("hunting_rifles");
  await expect(page.locator('#hand .hcard[data-index="0"]')).toHaveClass(/\bselected\b/);
  await page.keyboard.press("Escape");
  expect(await hook(page, (h) => h.selection)).toBeNull();
});

test("the fanned hand: no transitions under reduced motion", async ({ page }) => {
  await openLevel(page, MARAIS, 1);
  const duration = () => page.locator('#hand .hcard[data-index="0"]').evaluate((e) => getComputedStyle(e).transitionDuration);
  expect(await duration()).toBe("0.2s");
  await page.emulateMedia({ reducedMotion: "reduce" });
  expect(await duration()).toBe("0s");
});

test("overlay: corner panels apart at 1280×800, the menu, the debug panel, targeting off the corners", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await openLevel(page, MARAIS, 1);
  await expectApart(page, CORNERS);

  // The menu: closed by default, it holds Retry wave, Restart match and Back to the map.
  await expect(page.locator("#menu-panel")).toBeHidden();
  await openMenu(page);
  for (const id of ["retry", "restart", "back", "seed", "new-match"]) await expect(page.locator(`#${id}`)).toBeVisible();
  await page.locator("#menu").click();
  await expect(page.locator("#menu-panel")).toBeHidden();

  // The debug panel: hidden by default, D opens and closes it.
  const debug = ["h-sim", "h-fps", "field-none", "field-chase", "field-flee", "hash-toggle", "fit"];
  for (const id of debug) await expect(page.locator(`#${id}`)).toBeHidden();
  await page.keyboard.press("d");
  for (const id of debug) await expect(page.locator(`#${id}`)).toBeVisible();
  await expect(page.locator("#h-fps")).toHaveText(/^\d+$/);
  await expectApart(page, [...CORNERS, "#debug"]);
  await page.keyboard.press("d");
  await expect(page.locator("#debug")).toBeHidden();

  // A garrison card's targeting panel floats off the corners; Esc cancels it.
  await clickCard(page, 0);
  await expect(page.locator("#targeting")).toBeVisible();
  await expect(page.locator("#hint")).toHaveText("Click up to 2 highlighted buildings (0/2)");
  await expectApart(page, [...CORNERS, "#targeting"]);
  await page.keyboard.press("Escape");
  await expect(page.locator("#targeting")).toBeHidden();
});

test("the debug flag in the URL opens the debug panel", async ({ page }) => {
  await page.goto("/?test=1&debug=1");
  await page.getByRole("button", { name: MARAIS }).click();
  await expect.poll(() => hook(page, (h) => h.phase), { timeout: 60_000 }).toBe("prep");
  await expect(page.locator("#debug")).toBeVisible();
});

test("a fence card fences off an area: corners by click, closed outline, Confirm", async ({ page }) => {
  // Seed 1's hand has the Light fence (400 m, cost 2) second.
  await openLevel(page, MARAIS, 1);
  expect((await hook(page, (h) => h.hand))[1].card).toBe("light_fence");
  const [cx, cy] = (await hook(page, (h) => h.level!.center))!;
  const tri: [number, number][] = [
    [cx - 40, cy - 30],
    [cx + 40, cy - 30],
    [cx, cy + 40],
  ];
  // The clicked corners land within a pixel of these, so the expected length
  // is taken from the corners as clicked (see below).
  const planned = (await hookWith(page, (h, p) => h.fenceLength(p), [...tri, tri[0]]))!;
  expect(planned).toBeGreaterThan(20);
  expect(planned).toBeLessThanOrEqual(400);
  let want = 0;
  const err = await uiAction(page, async () => {
    await clickCard(page, 1);
    await expect(page.locator("#h-supply")).toHaveText("12 (2 held)");
    for (const [i, [x, y]] of tri.entries()) {
      await clickSim(page, x, y);
      await expect.poll(() => hook(page, (h) => h.fence?.corners.length)).toBe(i + 1);
    }
    await expect.poll(() => hook(page, (h) => h.fence?.canConfirm)).toBe(true);
    const corners = (await hook(page, (h) => h.fence!.corners)) as [number, number][];
    want = (await hookWith(page, (h, p) => h.fenceLength(p), [...corners, corners[0]]))!;
    expect(want).toBeCloseTo(planned, -1);
    // A click back on the first corner closes the area and confirms it.
    await clickSim(page, tri[0][0], tri[0][1]);
  });
  expect(err).toBeNull();
  // The played fence is the closed outline (back to the first corner).
  const f = (await hook(page, (h) => h.structures)).find((x) => x.kind.type === "fence")!;
  expect(f.kind.type === "fence" && f.kind.length_m).toBeCloseTo(want, 1);
  await expect(page.locator("#h-supply")).toHaveText("12");
  expect(await hook(page, (h) => h.selection)).toBeNull();
  await expect(page.locator("#targeting")).toBeHidden();
});

test("a quarantine zone is placed corner by corner and drawn on the map", async ({ page }) => {
  // The starter deck with two of its rifles swapped for Quarantine zones:
  // seed 1's first hand holds one.
  await page.goto("/?test=1");
  await page.waitForFunction(() => !!window.__zt?.profile?.ready, null, { timeout: LOAD_WAIT_MS });
  await hook(page, async (h) => {
    const x = await h.profile.exportProfile();
    const deck = new Set(x.state.decks[0].instanceIds);
    for (const c of x.state.instances.filter((i) => deck.has(i.instanceId) && i.cardId === "rifles").slice(0, 2)) c.cardId = "quarantine_zone";
    await h.profile.importProfile(x);
    await h.profile.refresh();
  });
  await page.getByRole("button", { name: MARAIS }).click();
  await expect.poll(() => hook(page, (h) => (h.phase === "prep" ? h.hand.length : 0)), { timeout: LOAD_WAIT_MS }).toBe(5);
  await waitMapIdle(page);
  const q = await hook(page, (h) => h.hand.findIndex((c) => c.card === "quarantine_zone"));
  expect(q).toBeGreaterThanOrEqual(0);
  expect(await hook(page, (h) => h.drawn.layers)).not.toContain("quarantine");

  // Two corners across the street 50 m south of the centre, then Confirm.
  const [cx, cy] = (await hook(page, (h) => h.level!.center))!;
  const err = await uiAction(page, async () => {
    await clickCard(page, q);
    await expect(page.locator("#hint")).toHaveText("Click the first corner of the fenced-off area (up to 150 m of junk)");
    for (const [i, x] of [cx - 20, cx + 20].entries()) {
      await clickSim(page, x, cy - 50);
      await expect.poll(() => hook(page, (h) => h.fence?.corners.length)).toBe(i + 1);
    }
    await page.locator("#sel-place").click();
  });
  expect(err).toBeNull();
  const z = (await hook(page, (h) => h.structures)).find((x) => x.kind.type === "quarantine")!;
  expect(z.kind.type === "quarantine" && z.kind.cells.length).toBeGreaterThan(20);
  await expect.poll(() => hook(page, (h) => h.drawn.layers)).toContain("quarantine");
});

test("a checkpoint puts gates in a fence: one click per gate, refused off a fence, drawn apart from the fence", async ({ page }) => {
  // A profile deck with checkpoints and fences (its instances made up: the
  // import only checks their shape); seed 1 deals a Light fence and a Checkpoint.
  await page.goto("/?test=1");
  await page.waitForFunction(() => !!window.__zt?.profile?.ready, null, { timeout: LOAD_WAIT_MS });
  const list: [string, number][] = [["checkpoint", 3], ["light_fence", 3], ["rifles", 3], ["hunting_rifles", 3], ["militia", 3], ["barbed_wire", 3], ["grenades", 2]];
  await hookWith(page, async (h, list) => {
    const x = await h.profile.exportProfile();
    const like = x.state.instances[0];
    const ids: string[] = [];
    for (const [cardId, n] of list)
      for (let k = 0; k < n; k++) {
        const instanceId = `gate-test-${cardId}-${k}`;
        x.state.instances.push({ ...like, instanceId, cardId });
        ids.push(instanceId);
      }
    x.state.decks.push({ id: "deck-gates", name: "Gates", instanceIds: ids, updatedAt: x.state.decks[0].updatedAt });
    await h.profile.importProfile(x);
    await h.profile.refresh();
    h.profile.setDeck("deck-gates");
  }, list);
  await page.getByRole("button", { name: MARAIS }).click();
  await expect.poll(() => hook(page, (h) => (h.phase === "prep" ? h.hand.length : 0)), { timeout: LOAD_WAIT_MS }).toBe(5);
  await waitMapIdle(page);
  const hand = await hook(page, (h) => h.hand.map((c) => c.card));
  const [cx, cy] = (await hook(page, (h) => h.level!.center))!;
  expect(await hookWith(page, (h, [i, p]) => h.playCard(i, { polyline: p }), [hand.indexOf("light_fence"), [[cx - 20, cy - 50], [cx + 20, cy - 50]]] as [number, [number, number][]])).toBeNull();
  const fence = (await hook(page, (h) => h.structures)).find((x) => x.kind.type === "fence")!;
  const { gridW, cell } = (await hook(page, (h) => h.level))!;
  const cells = fence.kind.type === "fence" ? fence.kind.cells : [];
  const at = (k: number) => [((cells[k] % gridW) + 0.5) * cell, (Math.floor(cells[k] / gridW) + 0.5) * cell] as const;
  const [a, b] = [at(Math.floor(cells.length / 4)), at(Math.floor((3 * cells.length) / 4))];
  await expect.poll(() => hook(page, (h) => h.drawn.layers)).toContain("fences");
  // The Marais has OSM gates on its walls: every gate cell drawn so far is one.
  const osmGates = await hook(page, (h) => h.drawn.gateCells);
  expect(osmGates).toBeGreaterThan(0);
  expect(osmGates).toBe(await hook(page, (h) => h.drawn.wallGateCells));
  expect((await hook(page, (h) => h.structures)).some((x) => x.kind.type === "fence" && x.kind.gate)).toBe(false);

  const cp = (await hook(page, (h) => h.hand.map((c) => c.card))).indexOf("checkpoint");
  await clickCard(page, cp);
  await expect.poll(() => hook(page, (h) => h.hint)).toBe("Click a fence where each gate goes, up to 2 (0/2)");
  // Off the fence: not taken, the card stays selected.
  await clickSim(page, cx, cy - 30);
  await expect.poll(() => hook(page, (h) => h.hint)).toBe("A gate goes on a fence: click one (0/2)");
  expect(await hook(page, (h) => h.selection?.card)).toBe("checkpoint");
  await clickSim(page, a[0], a[1]);
  await expect.poll(() => hook(page, (h) => h.hint)).toBe("Click a fence where each gate goes, up to 2 (1/2)");
  await expect.poll(() => hook(page, (h) => h.drawn.layers)).toContain("gate-picks");
  // The second gate plays the card.
  expect(await uiAction(page, () => clickSim(page, b[0], b[1]))).toBeNull();
  expect(await hook(page, (h) => h.selection)).toBeNull();
  const gate = (await hook(page, (h) => h.structures)).find((x) => x.kind.type === "fence" && x.kind.gate)!;
  expect(gate.card).toBe("checkpoint");
  // Gates have their own layer, beside the fence's: the player's two gate
  // cells (at least) join the OSM ones there, none of them a wall's.
  await expect.poll(() => hook(page, (h) => h.drawn.gateCells)).toBeGreaterThanOrEqual(osmGates + 2);
  expect(await hook(page, (h) => h.drawn.wallGateCells)).toBe(osmGates);
  expect(await hook(page, (h) => h.drawn.layers)).toEqual(expect.arrayContaining(["fences", "gates"]));
});

test("targeting ring: the selected card's reach follows the pointer, gone on cancel and on play", async ({ page }) => {
  await openLevel(page, MARAIS, 1);
  // Hand: hunting rifles, light fence, rifles, rifles, mortar.
  const vp = page.viewportSize()!;
  // The ring layer is drawn, and its radius and dead zone (meters).
  const reach = () => hook(page, (h) => ({ on: h.drawn.layers.includes("reach"), reach: h.drawn.reach && { radius: h.drawn.reach.radius, deadZone: h.drawn.reach.deadZone } }));

  // Mortar: a 90 m ring with its 20 m dead zone, centred on the pointer.
  await clickCard(page, 4);
  await page.mouse.move(vp.width / 2, vp.height / 2, { steps: 4 });
  await expect.poll(reach).toEqual({ on: true, reach: { radius: 90, deadZone: 20 } });
  const pointer = (await hookWith(page, (h, p) => h.toSimPoint(p[0], p[1]), [vp.width / 2, vp.height / 2]))!;
  const at = (await hook(page, (h) => h.drawn.reach?.at))!;
  expect(at[0]).toBeCloseTo(pointer[0], 0);
  expect(at[1]).toBeCloseTo(pointer[1], 0);
  // It follows the pointer.
  await page.mouse.move(vp.width / 2 + 80, vp.height / 2, { steps: 4 });
  await expect.poll(() => hook(page, (h) => h.drawn.reach?.at[0] ?? 0)).toBeGreaterThan(at[0] + 1);
  // Esc cancels: no ring.
  await page.keyboard.press("Escape");
  await expect.poll(reach).toEqual({ on: false, reach: null });

  // A fence card shows no ring (its corners are drawn as before).
  await clickCard(page, 1);
  await page.mouse.move(vp.width / 2, vp.height / 2 + 20, { steps: 4 });
  await expect.poll(() => hook(page, (h) => h.selection?.card)).toBe("light_fence");
  expect(await reach()).toEqual({ on: false, reach: null });
  await page.keyboard.press("Escape");

  // Hunting rifles over a building: its 55 m × that building's band scale
  // (the range the garrison will have), gone once the card is placed.
  const b = (await hook(page, (h) => h.buildings.find((x) => x.cells > 0 && x.wave === 1 && x.area > 50 && x.scale !== 1)?.index))!;
  const { scale, polygon } = (await hookWith(page, (h, i) => h.buildings[i], b))!;
  const p = (await hookWith(page, (h, i) => h.buildingPoint(i), b))!;
  const outlines = () => hook(page, (h) => h.drawn.reach?.outlines ?? []);
  // A mortar over it: its reach and its dead zone drawn around the walls.
  await clickCard(page, 4);
  await clickSim(page, p[0], p[1]);
  await expect.poll(reach).toEqual({ on: true, reach: { radius: 90 * scale, deadZone: 20 } });
  const [outer, inner] = await outlines();
  expectAround(outer, polygon, 90 * scale);
  expectAround(inner, polygon, 20);
  await page.keyboard.press("Escape");
  await clickCard(page, 0);
  await clickSim(page, p[0], p[1]);
  await expect.poll(reach).toEqual({ on: true, reach: { radius: 55 * scale, deadZone: 0 } });
  const rifles = await outlines();
  expect(rifles.length).toBe(1);
  expectAround(rifles[0], polygon, 55 * scale);
  expect(await uiAction(page, () => page.locator("#sel-place").click())).toBeNull();
  await expect.poll(reach).toEqual({ on: false, reach: null });
});

test("garrison buffs: placing one shows its radius around the building scaled by its band, a placed one marks its building and its reach; a Looting depot is drawn too, with no reach; a garrison next to the buff names it in its tooltip", async ({ page }) => {
  test.setTimeout(OPEN_LEVEL_MS + 2 * LOAD_WAIT_MS);
  await page.goto("/?test=1");
  await page.waitForFunction(() => !!window.__zt?.profile?.ready, null, { timeout: LOAD_WAIT_MS });
  // The starter deck with Observation posts in place of its light fences and
  // Looting depots in place of its stockades, imported like a profile export
  // and used for matches.
  await hook(page, async (h) => {
    const x = await h.profile.exportProfile();
    const st = x.state;
    const starter = st.decks[0];
    const swap: Record<string, string> = { light_fence: "observation_post", barbed_wire: "observation_post", heavy_stockade: "looting_depot" };
    const instanceIds = starter.instanceIds.map((id, k) => {
      const inst = st.instances.find((c) => c.instanceId === id)!;
      const to = swap[inst.cardId];
      if (!to) return id;
      st.instances.push({ ...inst, instanceId: `buff-${k}`, cardId: to });
      return `buff-${k}`;
    });
    st.decks.push({ ...starter, id: "deck-buffs", name: "Buffs", instanceIds });
    await h.profile.importProfile(x);
    await h.profile.refresh();
    h.profile.setDeck("deck-buffs");
  });
  await page.getByRole("button", { name: MARAIS }).click();
  const hand = () => hook(page, (h) => (h.phase === "prep" && h.profile.match ? h.hand.map((c) => c.card) : []));
  await expect.poll(async () => (await hand()).length, { timeout: LOAD_WAIT_MS }).toBe(5);
  expect(await hook(page, (h) => h.profile.match!.deckId)).toBe("deck-buffs");
  // The first seed whose opening hand holds an Observation post, a
  // Looting depot and a garrison.
  const GARRISONS = ["rifles", "hunting_rifles", "machine_gun_nest", "mortar"];
  const both = (h: string[]) => h.includes("observation_post") && h.includes("looting_depot") && h.some((c) => GARRISONS.includes(c));
  for (let seed = 2; !both(await hand()); seed++) {
    expect(seed, "no Observation post, Looting depot and garrison in 30 opening hands").toBeLessThan(30);
    await openMenu(page);
    await page.locator("#seed").fill(String(seed));
    await page.locator("#seed").press("Enter");
    await expect.poll(async () => (await hand()).length, { timeout: LOAD_WAIT_MS }).toBe(5);
  }
  await waitMapIdle(page);
  const reach = () => hook(page, (h) => h.drawn.reach && { radius: h.drawn.reach.radius, deadZone: h.drawn.reach.deadZone });

  // Over a building: Observation post's 60 m × that building's band scale,
  // drawn around its walls.
  const b = (await hook(page, (h) => h.buildings.find((x) => x.cells > 0 && x.wave === 1 && x.area > 50 && x.scale !== 1)?.index))!;
  const bld = (await hookWith(page, (h, i) => h.buildings[i], b))!;
  await clickCard(page, (await hand()).indexOf("observation_post"));
  await expect(page.locator("#hint")).toHaveText("Click up to 1 highlighted building (0/1)");
  const p = (await hookWith(page, (h, i) => h.buildingPoint(i), b))!;
  const s = await centreOn(page, p[0], p[1]);
  await page.mouse.move(s.x + 1, s.y);
  await page.mouse.move(s.x, s.y);
  await expect.poll(reach).toEqual({ radius: 60 * bld.scale, deadZone: 0 });
  const outlines = (await hook(page, (h) => h.drawn.reach?.outlines))!;
  expect(outlines.length).toBe(1);
  expectAround(outlines[0], bld.polygon, 60 * bld.scale);
  // The hover tooltip names that radius too.
  const bands = ["small", "medium", "large", "landmark"];
  await expect(page.locator(".deck-tooltip")).toHaveText(`${bands[bld.band]} building · radius ${(60 * bld.scale).toFixed(0)} m around the building`);
  // Its one pick is its maximum, so the click plays it.
  expect(await uiAction(page, () => clickSim(page, p[0], p[1]))).toBeNull();
  await expect.poll(reach).toBeNull();
  // Placed: a buff structure on that building, drawn on the map with its
  // reach around the walls.
  expect(await hook(page, (h) => h.structures.map((x) => x.kind))).toEqual([{ type: "buff", building: b }]);
  await expect.poll(() => hook(page, (h) => h.drawn.layers)).toEqual(expect.arrayContaining(["buffs", "buff-ranges"]));
  const placed = await hook(page, (h) => h.drawn.buffRanges);
  expect(placed.map((r) => r.building)).toEqual([b]);
  expect(placed[0].rings.length).toBe(1);
  expectAround(placed[0].rings[0], bld.polygon, 60 * bld.scale);
  // A buff that isn't a garrison buff (Looting depot) is drawn as a buff
  // building too, with no reach.
  const b2 = (await hookWith(page, (h, i) => h.buildings.find((x) => x.cells > 0 && x.wave === 1 && x.index !== i)?.index, b))!;
  const loot = (await hand()).indexOf("looting_depot");
  expect(await hookWith(page, (h, a) => h.playCard(a.loot, { buildings: [a.b2] }), { loot, b2 })).toBeNull();
  await expect.poll(() => hook(page, (h) => h.drawn.buffs)).toEqual([b, b2]);
  expect((await hook(page, (h) => h.drawn.buffRanges)).map((r) => r.building)).toEqual([b]);
  // A garrison on the building nearest the Observation post: hovering it
  // names the buff that applies (DECISIONS.md, "Buffs don't stack").
  const g = (await hookWith(
    page,
    (h, a) => {
      const o = h.buildings[a.b];
      const free = h.buildings.filter((x) => x.cells > 0 && x.wave === 1 && x.index !== a.b && x.index !== a.b2);
      return free.sort((p, q) => (p.x - o.x) ** 2 + (p.y - o.y) ** 2 - (q.x - o.x) ** 2 - (q.y - o.y) ** 2)[0].index;
    },
    { b, b2 },
  ))!;
  const gi = (await hand()).findIndex((c) => GARRISONS.includes(c));
  expect(await hookWith(page, (h, a) => h.playCard(a.gi, { buildings: [a.g] }), { gi, g })).toBeNull();
  const gp = (await hookWith(page, (h, i) => h.buildingPoint(i), g))!;
  const gs = await centreOn(page, gp[0], gp[1]);
  await page.mouse.move(gs.x + 1, gs.y);
  await page.mouse.move(gs.x, gs.y);
  await expect(page.locator(".deck-tooltip")).toContainText(" · Observation post +15% range");
});

test("engineer corps: targeting shows its reach around the building and the fence segments it would repair, both still drawn once placed", async ({ page }) => {
  test.setTimeout(OPEN_LEVEL_MS + 2 * LOAD_WAIT_MS);
  await page.goto("/?test=1");
  await page.waitForFunction(() => !!window.__zt?.profile?.ready, null, { timeout: LOAD_WAIT_MS });
  // The starter deck with Engineer corps in place of its stockades,
  // imported like a profile export and used for matches.
  await hook(page, async (h) => {
    const x = await h.profile.exportProfile();
    const st = x.state;
    const starter = st.decks[0];
    const swap: Record<string, string> = { heavy_stockade: "engineer_corps" };
    const instanceIds = starter.instanceIds.map((id, k) => {
      const inst = st.instances.find((c) => c.instanceId === id)!;
      const to = swap[inst.cardId];
      if (!to) return id;
      st.instances.push({ ...inst, instanceId: `eng-${k}`, cardId: to });
      return `eng-${k}`;
    });
    st.decks.push({ ...starter, id: "deck-engineers", name: "Engineers", instanceIds });
    await h.profile.importProfile(x);
    await h.profile.refresh();
    h.profile.setDeck("deck-engineers");
  });
  await page.getByRole("button", { name: MARAIS }).click();
  const hand = () => hook(page, (h) => (h.phase === "prep" && h.profile.match ? h.hand.map((c) => c.card) : []));
  await expect.poll(async () => (await hand()).length, { timeout: LOAD_WAIT_MS }).toBe(5);
  // The first seed whose opening hand holds a Light fence and an Engineer corps.
  const both = (h: string[]) => h.includes("light_fence") && h.includes("engineer_corps");
  for (let seed = 2; !both(await hand()); seed++) {
    expect(seed, "no Light fence and Engineer corps in 30 opening hands").toBeLessThan(30);
    await openMenu(page);
    await page.locator("#seed").fill(String(seed));
    await page.locator("#seed").press("Enter");
    await expect.poll(async () => (await hand()).length, { timeout: LOAD_WAIT_MS }).toBe(5);
  }
  await waitMapIdle(page);
  // A fence, then the building nearest its middle for the engineers.
  const [cx, cy] = (await hook(page, (h) => h.level!.center))!;
  expect(await hookWith(page, (h, [i, p]) => h.playCard(i, { polyline: p }), [(await hand()).indexOf("light_fence"), [[cx - 20, cy - 50], [cx + 20, cy - 50]]] as [number, [number, number][]])).toBeNull();
  const b = (await hookWith(page, (h, [x, y]) => {
    const near = (k: { x: number; y: number }) => Math.hypot(k.x - x, k.y - y);
    return h.buildings.filter((k) => k.cells > 0 && k.wave === 1).sort((p, q) => near(p) - near(q))[0].index;
  }, [cx, cy - 50]))!;
  const bld = (await hookWith(page, (h, i) => h.buildings[i], b))!;
  const cover = () => hook(page, (h) => h.drawn.repairCover);
  expect(await cover()).toEqual({ placed: 0, preview: 0 });

  // Over the building: 80 m × its band scale around its walls, and the
  // fence it would repair outlined.
  await clickCard(page, (await hand()).indexOf("engineer_corps"));
  const p = (await hookWith(page, (h, i) => h.buildingPoint(i), b))!;
  const s = await centreOn(page, p[0], p[1]);
  await page.mouse.move(s.x + 1, s.y);
  await page.mouse.move(s.x, s.y);
  await expect.poll(() => hook(page, (h) => h.drawn.reach?.radius)).toBe(80 * bld.scale);
  const outlines = (await hook(page, (h) => h.drawn.reach?.outlines))!;
  expect(outlines.length).toBe(1);
  expectAround(outlines[0], bld.polygon, 80 * bld.scale);
  await expect.poll(async () => (await cover()).preview).toBeGreaterThan(0);
  const preview = (await cover()).preview;
  expect(await hook(page, (h) => h.drawn.layers)).toContain("repair-cover");
  const bands = ["small", "medium", "large", "landmark"];
  await expect(page.locator(".deck-tooltip")).toHaveText(`${bands[bld.band]} building · radius ${(80 * bld.scale).toFixed(0)} m around the building`);
  // Placed: its reach and the same cells stay drawn.
  expect(await uiAction(page, () => clickSim(page, p[0], p[1]))).toBeNull();
  await expect.poll(cover).toEqual({ placed: preview, preview: 0 });
  const placed = await hook(page, (h) => h.drawn.buffRanges);
  expect(placed.map((r) => r.building)).toEqual([b]);
  expectAround(placed[0].rings[0], bld.polygon, 80 * bld.scale);
});

test("a safe house shows its occupancy on its building, filling as civilians take refuge", async ({ page }) => {
  // A profile deck with a Safe house as the starter's 2nd card; seed 1's
  // first hand holds it (sim-wasm's wasm_towers_carry_people_inside_and_capacity
  // plays the same).
  await page.goto("/?test=1");
  await page.waitForFunction(() => !!window.__zt?.profile?.ready, null, { timeout: LOAD_WAIT_MS });
  await hook(page, async (h) => {
    const x = await h.profile.exportProfile();
    const starter = x.state.decks[0];
    const model = x.state.instances.find((c) => c.instanceId === starter.instanceIds[0])!;
    const house = { ...model, cardId: "safe_house", instanceId: `${model.instanceId}-house` };
    x.state.instances.push(house);
    const ids = [starter.instanceIds[0], house.instanceId, ...starter.instanceIds.slice(2)];
    x.state.decks.push({ id: "deck-house", name: "House", instanceIds: ids, updatedAt: starter.updatedAt });
    await h.profile.importProfile(x);
    await h.profile.refresh();
    h.profile.setDeck("deck-house");
  });
  await page.getByRole("button", { name: MARAIS }).click();
  await expect.poll(() => hook(page, (h) => (h.phase === "prep" ? h.hand.length : 0)), { timeout: LOAD_WAIT_MS }).toBe(5);
  await waitMapIdle(page);
  expect(await hook(page, (h) => h.hand.map((c) => c.card))).toContain("safe_house");
  // Where the outbreak starts (a retry replays the same one): the safe house
  // goes on the revealed building nearest to it, so civilians run in.
  await hook(page, (h) => h.startPaused());
  expect(await uiAction(page, () => page.locator("#start").click())).toBeNull();
  await runTo(page, (await hook(page, (h) => h.tick)) + 1);
  const [zx, zy] = (await hook(page, (h) => h.zombies()))[0];
  expect(await hook(page, (h) => h.retryWave())).toBeNull();
  await expect.poll(() => hook(page, (h) => h.phase)).toBe("prep");
  const bld = (await hookWith(
    page,
    (h, [x, y]) => h.buildings.filter((b) => b.cells > 0 && b.wave === 1).sort((a, b) => (a.x - x) ** 2 + (a.y - y) ** 2 - ((b.x - x) ** 2 + (b.y - y) ** 2))[0],
    [zx, zy],
  ))!;
  const cap = Math.round(40 * bld.scale);
  const hi = await hook(page, (h) => h.hand.findIndex((c) => c.card === "safe_house"));
  const p = (await hookWith(page, (h, i) => h.buildingPoint(i), bld.index))!;
  // Its one pick is its maximum, so the click plays it.
  expect(
    await uiAction(page, async () => {
      await clickCard(page, hi);
      await centreOn(page, p[0], p[1]);
      await clickSim(page, p[0], p[1]);
    }),
  ).toBeNull();
  expect(await hook(page, (h) => h.structures.map((x) => x.kind))).toEqual([{ type: "shelter", building: bld.index }]);
  // Drawn as a safe zone, empty, with no range circle.
  await expect.poll(() => hook(page, (h) => h.drawn.layers)).toEqual(expect.arrayContaining(["shelters", "occupancy"]));
  expect(await hookWith(page, (h, k) => h.drawn.occupancy[k], bld.index)).toBe(`0/${cap}`);
  expect(await hookWith(page, (h, k) => h.towers.find((t) => t.building === k), bld.index)).toMatchObject({ range: 0, crew: 0, capacity: cap });
  // The wave: fleeing civilians take refuge, and the label follows the core's count.
  await hook(page, (h) => h.startPaused());
  expect(await uiAction(page, () => page.locator("#start").click())).toBeNull();
  await runTo(page, (await hook(page, (h) => h.tick)) + 200);
  const crew = await hookWith(page, (h, k) => h.towers.find((t) => t.building === k)!.crew, bld.index);
  expect(crew).toBeGreaterThan(0);
  await expect.poll(() => hookWith(page, (h, k) => h.drawn.occupancy[k], bld.index)).toBe(`${crew}/${cap}`);
});

test("moving civilians: a corridor, a broadcast station's reach and a megaphone's area show on the map", async ({ page }) => {
  test.setTimeout(OPEN_LEVEL_MS + 2 * LOAD_WAIT_MS);
  // The starter deck with a Safe house, an Evacuation corridor, a Broadcast
  // station and a Megaphone at the places seed 1's first hand draws (1, 2,
  // 5, 9: as for the safe house test, deck order decides the hand).
  await page.goto("/?test=1");
  await page.waitForFunction(() => !!window.__zt?.profile?.ready, null, { timeout: LOAD_WAIT_MS });
  await hook(page, async (h) => {
    const x = await h.profile.exportProfile();
    const starter = x.state.decks[0];
    const swap: Record<number, string> = { 1: "safe_house", 2: "evacuation_corridor", 5: "broadcast_station", 9: "megaphone" };
    const ids = starter.instanceIds.map((id, k) => {
      if (!swap[k]) return id;
      const model = x.state.instances.find((c) => c.instanceId === id)!;
      x.state.instances.push({ ...model, cardId: swap[k], instanceId: `${id}-move-${k}` });
      return `${id}-move-${k}`;
    });
    x.state.decks.push({ id: "deck-move", name: "Move", instanceIds: ids, updatedAt: starter.updatedAt });
    await h.profile.importProfile(x);
    await h.profile.refresh();
    h.profile.setDeck("deck-move");
  });
  await page.getByRole("button", { name: MARAIS }).click();
  const hand = () => hook(page, (h) => (h.phase === "prep" && h.profile.match ? h.hand.map((c) => c.card) : []));
  await expect.poll(async () => (await hand()).length, { timeout: LOAD_WAIT_MS }).toBe(5);
  expect(await hand()).toEqual(expect.arrayContaining(["safe_house", "evacuation_corridor", "broadcast_station", "megaphone"]));
  await waitMapIdle(page);
  const handIndex = (card: string) => hookWith(page, (h, c) => h.hand.findIndex((x) => x.card === c), card);
  const reach = () => hook(page, (h) => h.drawn.reach && h.drawn.reach.radius);

  // A safe house on the revealed building nearest the centre, then a
  // corridor into it: the first straight line from around it the core takes.
  const center = await hook(page, (h) => h.level!.center);
  const [home, other] = await hookWith(
    page,
    (h, [x, y]) => h.buildings.filter((b) => b.cells > 0 && b.wave === 1 && b.area > 50).sort((a, b) => (a.x - x) ** 2 + (a.y - y) ** 2 - ((b.x - x) ** 2 + (b.y - y) ** 2)).slice(0, 2),
    center,
  );
  expect(await hookWith(page, async (h, b) => h.playCard(h.hand.findIndex((c) => c.card === "safe_house"), { buildings: [b] }), home.index)).toBeNull();
  const into = (await hookWith(page, (h, i) => h.buildingPoint(i), home.index))!;
  let placed = false;
  for (let k = 0; k < 32 && !placed; k++) {
    const [r, a] = [30 + (k % 4) * 15, (Math.floor(k / 4) / 8) * 2 * Math.PI];
    const from: [number, number] = [into[0] + r * Math.cos(a), into[1] + r * Math.sin(a)];
    const err = await hookWith(page, (h, l) => h.playCard(h.hand.findIndex((c) => c.card === "evacuation_corridor"), { polyline: l }), [from, into as [number, number]]);
    placed = err === null;
  }
  expect(placed, "a straight corridor into the safe house").toBe(true);
  expect(await hook(page, (h) => h.structures.map((x) => x.kind.type))).toEqual(["shelter", "corridor"]);
  await expect.poll(() => hook(page, (h) => h.drawn.layers)).toContain("corridors");

  // The broadcast station: its reach over the building while targeting
  // (150 m × its band, around the building's walls), then drawn around it
  // once placed.
  await clickCard(page, await handIndex("broadcast_station"));
  const p = (await hookWith(page, (h, i) => h.buildingPoint(i), other.index))!;
  const s = await centreOn(page, p[0], p[1]);
  await page.mouse.move(s.x + 1, s.y);
  await page.mouse.move(s.x, s.y);
  await expect.poll(reach).toBe(150 * other.scale);
  const preview = await hook(page, (h) => h.drawn.reach!.outlines);
  expect(preview.length).toBe(1);
  expectAround(preview[0], other.polygon, 150 * other.scale);
  await expect(page.locator(".deck-tooltip")).toHaveText(`${["small", "medium", "large", "landmark"][other.band]} building · radius ${(150 * other.scale).toFixed(0)} m around the building`);
  expect(await uiAction(page, () => clickSim(page, p[0], p[1]))).toBeNull();
  expect(await hook(page, (h) => h.structures.map((x) => x.kind))).toContainEqual({ type: "broadcast", building: other.index });
  await expect.poll(() => hook(page, (h) => h.drawn.layers)).toEqual(expect.arrayContaining(["broadcasts", "broadcast-reach"]));
  const drawnReach = await hook(page, (h) => h.drawn.broadcastRanges);
  expect(drawnReach.map((r) => r.building)).toEqual([other.index]);
  expectAround(drawnReach[0].ring, other.polygon, 150 * other.scale);

  // The megaphone, in the wave: its 60 m area follows the pointer.
  await hook(page, (h) => h.startPaused());
  expect(await uiAction(page, () => page.locator("#start").click())).toBeNull();
  await expect.poll(() => hook(page, (h) => h.phase)).toBe("running");
  await clickCard(page, await handIndex("megaphone"));
  const q = await centreOn(page, center[0], center[1]);
  await page.mouse.move(q.x + 1, q.y);
  await page.mouse.move(q.x, q.y);
  await expect.poll(reach).toBe(60);
  expect(await uiAction(page, () => clickSim(page, center[0], center[1]))).toBeNull();
  expect(await hook(page, (h) => h.hand.map((c) => c.card))).not.toContain("megaphone");
});

test("a closed fence loop is drawn as a safe zone", async ({ page }) => {
  // Seed 2's first hand: Heavy stockade (100 m), Barbed wire, Rifles x3.
  await openLevel(page, MARAIS, 2);
  const [cx, cy] = (await hook(page, (h) => h.level!.center))!;
  const before = await hook(page, (h) => h.drawn.safeAreaCells);
  const square: [number, number][] = [[cx - 10, cy - 10], [cx + 10, cy - 10], [cx + 10, cy + 10], [cx - 10, cy + 10], [cx - 10, cy - 10]];
  expect(await hookWith(page, (h, p) => h.playCard(1, { polyline: p }), square)).toBeNull();
  await expect.poll(() => hook(page, (h) => h.drawn.safeAreaCells)).toBeGreaterThan(before);
  expect(await hook(page, (h) => h.drawn.layers)).toContain("safe-areas");
});

test("invalid plays are refused with the core's reason", async ({ page }) => {
  // Seed 2's first hand: Heavy stockade (100 m), Barbed wire, Rifles x3.
  await openLevel(page, MARAIS, 2);
  const hand = await hook(page, (h) => h.hand);
  expect(hand.map((c) => c.card)).toEqual(["heavy_stockade", "barbed_wire", "rifles", "rifles", "rifles"]);
  // Barbed wire shows its keyword.
  expect(hand[1].keywords).toEqual(["surplus"]);
  await expect(page.locator('#hand .hcard[data-index="1"] .c-keywords')).toHaveText("Surplus");
  // Its tooltip, with the supply from the config.
  await pointAtCard(page, 1);
  await page.locator('#hand .hcard[data-index="1"] .c-keywords span').hover();
  expect(await shownTip(page)).toEqual({ text: "SurplusDiscarded unplayed when the next prep opens (not played, not kept), it gives 1 supply.", inside: true });
  const [cx, cy] = (await hook(page, (h) => h.level!.center))!;

  // The 100 m Heavy stockade: the card leaves the hand and its cost is held
  // back while the area is placed. A corner that makes the fence too long is
  // not added: the outline turns red and Confirm stays disabled. Cancel
  // puts the card back and gives the supply back.
  await clickCard(page, 0);
  await expect(page.locator("#hint")).toHaveText("Click the first corner of the fenced-off area (up to 100 m of fence)");
  await expect(page.locator('#hand .hcard[data-index="0"]')).toHaveCount(0);
  await expect(page.locator("#h-supply")).toHaveText("11 (3 held)");
  await expect(page.locator("#sel-place")).toHaveText("Confirm");
  await expect(page.locator("#sel-place")).toBeDisabled();
  await expect(page.locator("#sel-cancel")).toBeVisible();
  // A straight line across the core whose placed part (clipped at
  // buildings) is well over 100 m.
  const y = await hookWith(
    page,
    async (h, c) => {
      for (let dy = 0; dy <= 120; dy += 6)
        for (const yy of [c[1] - dy, c[1] + dy]) {
          const l = await h.fenceLength([[c[0] - 110, yy], [c[0] + 110, yy]]);
          if (l !== null && l > 130) return yy;
        }
      return null;
    },
    [cx, cy],
  );
  expect(y).not.toBeNull();
  const a: [number, number] = [cx - 110, y!];
  const b: [number, number] = [cx + 110, y!];
  {
    await centreOn(page, cx, y!);
    const [sa, sb] = await hookWith(page, (h, p) => [h.toScreen(p[0][0], p[0][1])!, h.toScreen(p[1][0], p[1][1])!], [a, b]);
    await page.mouse.click(sa.x, sa.y);
    await expect.poll(() => hook(page, (h) => h.fence?.corners.length)).toBe(1);
    await page.mouse.move(sb.x, sb.y, { steps: 10 });
    // The mouse point is too far: "Too long: <n> m / 100 m", marked over.
    await expect(page.locator("#hint")).toHaveText(/^Too long: \d+ m \/ 100 m\. /);
    await expect(page.locator("#hint")).toHaveClass(/\bover\b/);
    await expect(page.locator("#targeting")).toHaveClass(/\bover\b/);
    expect(await hook(page, (h) => h.fence?.over)).toBe(true);
    await expect.poll(() => hook(page, (h) => h.drawn.layers)).toContain("draft-corners");
    // Clicking there does not add the corner.
    const refused = (await hook(page, (h) => h.fence!.refusedCorners))!;
    await page.mouse.click(sb.x, sb.y);
    await expect.poll(() => hook(page, (h) => h.fence?.refusedCorners)).toBe(refused + 1);
    expect(await hook(page, (h) => h.fence?.corners.length)).toBe(1);
    await expect(page.locator("#sel-place")).toBeDisabled();
  }
  // Cancel: the card is back in the hand, the supply is whole again.
  await page.locator("#sel-cancel").click();
  expect(await hook(page, (h) => h.selection)).toBeNull();
  await expect(page.locator('#hand .hcard[data-index="0"]')).toHaveCount(1);
  await expect(page.locator("#h-supply")).toHaveText("14");
  // The core still refuses a fence over the card's limit, sent like the UI would.
  const ef = await hookWith(page, (h, p) => h.playCard(0, { polyline: p }), [a, b]);
  expect(ef).toMatchObject({ message: expect.stringMatching(/^fence is \d+ m, Heavy stockade allows 100 m$/) });
  expect(await hook(page, (h) => h.structures.length)).toBe(0);

  // A garrison on a building of the next ring (not revealed yet), sent like
  // the UI would: the core refuses it.
  const outer = (await hook(page, (h) => h.buildings.find((x) => x.cells > 0 && x.wave === 2)?.index))!;
  expect(outer).toBeGreaterThanOrEqual(0);
  const e1 = await hookWith(page, (h, k) => h.playCard(2, { buildings: [k] }), outer);
  expect(e1).toMatchObject({ error: "not_revealed", message: "that building is not in the revealed area" });

  // Rifles on 4 buildings: at most 3.
  const inner = await hook(page, (h) => h.buildings.filter((x) => x.cells > 0 && x.wave === 1 && x.area > 50).slice(0, 4).map((x) => x.index));
  const e2 = await hookWith(page, (h, k) => h.playCard(2, { buildings: k }), inner);
  expect(e2).toMatchObject({ error: "too_many_buildings", message: "rifles equips at most 3 buildings" }); // the hook gets the raw core message (card ids)

  // Click-play one Rifles on 3 valid buildings, then the same building again.
  const err = await uiAction(page, async () => {
    await clickCard(page, 2);
    await expect(page.locator("#hint")).toHaveText("Click up to 3 highlighted buildings (0/3)");
    // `drawn` is rebuilt each animation frame: poll, a one-shot read can see the previous frame.
    await expect.poll(() => hook(page, (h) => h.drawn.layers)).toContain("valid");
    const bands = ["small", "medium", "large", "landmark"];
    const picked: string[] = [];
    for (const [n, k] of inner.slice(0, 3).entries()) {
      const p = (await hookWith(page, (h, i) => h.buildingPoint(i), k))!;
      const b = (await hookWith(page, (h, i) => h.buildings[i], k))!;
      // Hovering the building shows its size band and the range Rifles would have there.
      const s = await centreOn(page, p[0], p[1]);
      await page.mouse.move(s.x + 1, s.y);
      await page.mouse.move(s.x, s.y);
      await expect(page.locator(".deck-tooltip")).toHaveText(`${bands[b.band]} building · range ${(40 * b.scale).toFixed(0)} m around the building`);
      // The targeting ring around the pointer: that same range.
      await expect.poll(() => hook(page, (h) => h.drawn.reach?.radius)).toBeCloseTo(40 * b.scale, 4);
      await clickSim(page, p[0], p[1]);
      picked.push(bands[b.band]);
      // Selected buildings: their bands in the hint.
      if (n < 2) await expect(page.locator("#hint")).toHaveText(`Click up to 3 highlighted buildings (${n + 1}/3: ${picked.join(", ")})`);
    }
  });
  expect(err).toBeNull();
  expect(await hook(page, (h) => h.towers.map((t) => t.building).sort((x, y) => x - y))).toEqual([...inner.slice(0, 3)].sort((x, y) => x - y));
  // Each garrison's range (what the range circles draw) is Rifles' 40 m × its building's band scale.
  const scales = await hookWith(page, (h, k) => k.map((i) => h.buildings[i].scale), inner.slice(0, 3));
  expect(new Set(scales).size).toBeGreaterThan(1);
  for (const [i, k] of inner.slice(0, 3).entries()) expect(await hookWith(page, (h, b) => h.towers.find((t) => t.building === b)!.range, k)).toBeCloseTo(40 * scales[i], 4);
  // Each one's reach is drawn around its building's walls, not as a circle.
  await expect.poll(() => hook(page, (h) => h.drawn.ranges.map((r) => r.building).sort((x, y) => x - y))).toEqual([...inner.slice(0, 3)].sort((x, y) => x - y));
  const ranges = await hook(page, (h) => h.drawn.ranges);
  for (const [i, k] of inner.slice(0, 3).entries()) {
    const rings = ranges.find((r) => r.building === k)!.rings;
    expect(rings.length).toBe(1);
    expectAround(rings[0], (await hookWith(page, (h, b) => h.buildings[b].polygon, k))!, 40 * scales[i]);
  }
  await expect(page.locator("#h-supply")).toHaveText("11");
  const e3 = await hookWith(page, (h, k) => h.playCard(2, { buildings: [k] }), inner[0]);
  expect(e3).toMatchObject({ error: "building_has_card", message: "that building already holds a card" });

  // Mulligan after a play: the button is disabled and the core says why.
  await expect(page.locator("#mulligan")).toBeDisabled();
  expect(await hook(page, (h) => h.mulligan())).toMatchObject({ error: "mulligan_after_play", message: "mulligan only before playing a card" });

});

test("tactical cards: refused in prep with a message, played mid-wave with a click", async ({ page }) => {
  // Seed 3's first hand holds Paratrooper and Grenades.
  await openLevel(page, MARAIS, 3);
  const hand = await hook(page, (h) => h.hand);
  const gi = hand.findIndex((c) => c.card === "grenades");
  expect(gi).toBeGreaterThanOrEqual(0);
  const [cx, cy] = (await hook(page, (h) => h.level!.center))!;

  // In prep: Grenades is dimmed with a "Wave only" badge; select it, click
  // the map: refused, the reason shown.
  await expect(page.locator(`#hand .hcard[data-index="${gi}"]`)).toHaveClass(/\bunplayable\b/);
  await expect(page.locator(`#hand .hcard[data-index="${gi}"] .c-badge`)).toHaveText("Wave only");
  const err = await uiAction(page, async () => {
    await clickCard(page, gi);
    await expect(page.locator("#hint")).toHaveText("Click a point in the revealed area (during the wave)");
    await clickSim(page, cx, cy);
  });
  expect(err).toBe("Grenades is a tactical card: it can only be played during a wave, not during prep");
  await expect(page.locator("#toast")).toHaveText(err!);
  expect(await hook(page, (h) => h.supply)).toBe(14);

  // Keep both tactical cards with the Keep buttons; a third is refused.
  const tac = hand.filter((c) => c.kind === "tactical").map((c) => c.hand_index);
  for (const i of tac) expect(await uiAction(page, () => clickKeep(page, i))).toBeNull();
  for (const i of tac) await expect(page.locator(`#hand .hcard[data-index="${i}"] .c-keep`)).toHaveText("Kept for next wave");
  const other = hand.find((c) => c.kind !== "tactical")!.hand_index;
  expect(await uiAction(page, () => clickKeep(page, other))).toBe("keep at most 2 cards");
  expect(await hook(page, (h) => h.hand.filter((c) => c.keep).map((c) => c.hand_index))).toEqual(tac);

  // Mid-wave: Grenades on the zombies, through the UI.
  await hook(page, (h) => h.startPaused());
  expect(await uiAction(page, () => page.locator("#start").click())).toBeNull();
  const t0 = await hook(page, (h) => h.tick);
  await runTo(page, t0 + 60);
  expect(await hook(page, (h) => h.phase)).toBe("running");
  const z = await hook(page, (h) => h.zombies());
  expect(z.length).toBeGreaterThan(0);
  const supply = await hook(page, (h) => h.supply);
  const err2 = await uiAction(page, async () => {
    await clickCard(page, gi);
    await clickSim(page, z[0][0], z[0][1]);
  });
  expect(err2).toBeNull();
  expect(await hook(page, (h) => h.supply)).toBe(supply - 1);
  expect(await hook(page, (h) => h.hand.some((c) => c.card === "grenades"))).toBe(false);
  // Fortifications are refused while the wave runs, and badged so.
  const fi = await hook(page, (h) => h.hand.findIndex((c) => c.kind === "fortification"));
  await expect(page.locator(`#hand .hcard[data-index="${fi}"] .c-badge`)).toHaveText("Prep only");
  const e = await hookWith(page, (h, i) => h.playCard(i, { polyline: [[0, 0], [10, 0]] }), fi);
  expect(e).toMatchObject({ error: "card_wrong_phase" });
  expect(e!.message).toMatch(/^[a-z_]+ is a fortification card: it can only be played during prep, not during a wave in progress$/);
  // Repair and pull-down are prep only.
  expect(await hook(page, (h) => h.pullDown(0))).toMatchObject({ error: "wrong_phase", message: "pull down is not allowed during a wave in progress" });
});

test("trap cards: a spike strip dragged and landmines clicked in prep are drawn on the map", async ({ page }) => {
  // A profile deck with 3 Spike strips and 3 Landmines in place of the
  // starter's Rifles and Hunting rifles; seed 1's first hand holds both.
  await page.goto("/?test=1");
  await page.waitForFunction(() => !!window.__zt?.profile?.ready, null, { timeout: LOAD_WAIT_MS });
  await hook(page, async (h) => {
    const x = await h.profile.exportProfile();
    const starter = x.state.decks[0];
    const model = x.state.instances.find((c) => c.instanceId === starter.instanceIds[0])!;
    const traps = ["spike_strip", "spike_strip", "spike_strip", "landmines", "landmines", "landmines"].map((cardId, i) => ({ ...model, cardId, instanceId: `${model.instanceId}-trap${i}` }));
    x.state.instances.push(...traps);
    x.state.decks.push({ id: "deck-traps", name: "Traps", instanceIds: [...traps.map((c) => c.instanceId), ...starter.instanceIds.slice(6)], updatedAt: starter.updatedAt });
    await h.profile.importProfile(x);
    await h.profile.refresh();
    h.profile.setDeck("deck-traps");
  });
  await page.getByRole("button", { name: MARAIS }).click();
  await expect.poll(() => hook(page, (h) => (h.phase === "prep" ? h.hand.length : 0)), { timeout: LOAD_WAIT_MS }).toBe(5);
  await waitMapIdle(page);
  const hand = await hook(page, (h) => h.hand);
  const si = hand.findIndex((c) => c.card === "spike_strip");
  const mi = hand.findIndex((c) => c.card === "landmines");
  expect(si >= 0 && mi >= 0, JSON.stringify(hand.map((c) => c.card))).toBe(true);
  expect(hand[si].kind).toBe("trap");
  const [cx, cy] = (await hook(page, (h) => h.level!.center))!;
  const layers = () => hook(page, (h) => h.drawn.layers.filter((l) => l === "spikes" || l === "mines"));
  expect(await layers()).toEqual([]);

  // The spike strip is dragged like a route, up to its 30 m.
  const err = await uiAction(page, async () => {
    await clickCard(page, si);
    await expect(page.locator("#hint")).toHaveText("Drag a line on open ground (up to 30 m)");
    await dragSim(page, [cx - 10, cy - 50], [cx + 10, cy - 50]);
  });
  expect(err).toBeNull();
  await expect.poll(layers).toEqual(["spikes"]);

  // Landmines: one click on a point.
  const left = await hook(page, (h) => h.hand.findIndex((c) => c.card === "landmines"));
  const err2 = await uiAction(page, async () => {
    await clickCard(page, left);
    await clickSim(page, cx, cy - 50);
  });
  expect(err2).toBeNull();
  await expect.poll(layers).toEqual(["spikes", "mines"]);
});

test("trap cards: a gas trap clicked and a fuel ditch dragged in prep are drawn on the map, the ditch burning once a zombie lights it", async ({ page }) => {
  // A profile deck with a Gas trap and a Fuel ditch as the starter's 2nd and
  // 3rd cards; seed 1's first hand holds both (sim-wasm's
  // wasm_gas_and_ditches_are_triples_with_the_burning_flag plays the same).
  await page.goto("/?test=1");
  await page.waitForFunction(() => !!window.__zt?.profile?.ready, null, { timeout: LOAD_WAIT_MS });
  await hook(page, async (h) => {
    const x = await h.profile.exportProfile();
    const starter = x.state.decks[0];
    const model = x.state.instances.find((c) => c.instanceId === starter.instanceIds[0])!;
    const traps = ["gas_trap", "fuel_ditch"].map((cardId, i) => ({ ...model, cardId, instanceId: `${model.instanceId}-trap${i}` }));
    x.state.instances.push(...traps);
    const ids = [starter.instanceIds[0], ...traps.map((c) => c.instanceId), ...starter.instanceIds.slice(3)];
    x.state.decks.push({ id: "deck-traps", name: "Traps", instanceIds: ids, updatedAt: starter.updatedAt });
    await h.profile.importProfile(x);
    await h.profile.refresh();
    h.profile.setDeck("deck-traps");
  });
  await page.getByRole("button", { name: MARAIS }).click();
  await expect.poll(() => hook(page, (h) => (h.phase === "prep" ? h.hand.length : 0)), { timeout: LOAD_WAIT_MS }).toBe(5);
  await waitMapIdle(page);
  const cards = await hook(page, (h) => h.hand.map((c) => c.card));
  expect(cards.includes("gas_trap") && cards.includes("fuel_ditch"), JSON.stringify(cards)).toBe(true);
  const [cx, cy] = (await hook(page, (h) => h.level!.center))!;
  const layers = () => hook(page, (h) => h.drawn.layers.filter((l) => l === "gas" || l === "ditches"));
  expect(await layers()).toEqual([]);

  // Where a zombie stands on the wave's first tick; then back to prep (same
  // outbreak) to dig the ditch under it.
  await hook(page, (h) => h.startPaused());
  expect(await hook(page, (h) => h.startWave())).toBeNull();
  await expect.poll(() => hook(page, (h) => h.phase === "running" && h.perf!.paused)).toBe(true);
  const [zx, zy] = (await hook(page, (h) => h.zombies()))[0];
  expect(await hook(page, (h) => h.retryWave())).toBeNull();
  await expect.poll(() => hook(page, (h) => (h.phase === "prep" ? h.hand.length : 0))).toBe(5);

  // Gas trap: one click on a point.
  const gi = await hook(page, (h) => h.hand.findIndex((c) => c.card === "gas_trap"));
  const err = await uiAction(page, async () => {
    await clickCard(page, gi);
    await clickSim(page, cx, cy);
  });
  expect(err).toBeNull();
  await expect.poll(layers).toEqual(["gas"]);

  // Fuel ditch: dragged like a spike strip, up to its 60 m.
  const di = await hook(page, (h) => h.hand.findIndex((c) => c.card === "fuel_ditch"));
  const err2 = await uiAction(page, async () => {
    await clickCard(page, di);
    await expect(page.locator("#hint")).toHaveText("Drag a line on open ground (up to 60 m)");
    await dragSim(page, [zx - 10, zy], [zx + 10, zy]);
  });
  expect(err2).toBeNull();
  await expect.poll(layers).toEqual(["gas", "ditches"]);
  expect(await hook(page, (h) => h.drawn.ditchesBurning)).toBe(0);

  // The zombie on it lights it: drawn burning.
  await hook(page, (h) => h.startPaused());
  expect(await uiAction(page, () => page.locator("#start").click())).toBeNull();
  const t0 = await hook(page, (h) => h.tick);
  await runTo(page, t0 + 40);
  await expect.poll(() => hook(page, (h) => h.drawn.ditchesBurning)).toBeGreaterThan(0);
  expect(await layers()).toEqual(["gas", "ditches"]);
});

test("logistics cards: Radio HQ and Quartermaster are played from the targeting panel and draw into the hand", async ({ page }) => {
  // A profile deck with 3 Radio HQs and 3 Quartermasters in place of the
  // starter's Rifles and Hunting rifles; seed 1's first hand holds both.
  await page.goto("/?test=1");
  await page.waitForFunction(() => !!window.__zt?.profile?.ready, null, { timeout: LOAD_WAIT_MS });
  await hook(page, async (h) => {
    const x = await h.profile.exportProfile();
    const starter = x.state.decks[0];
    const model = x.state.instances.find((c) => c.instanceId === starter.instanceIds[0])!;
    const cards = ["radio_hq", "radio_hq", "radio_hq", "quartermaster", "quartermaster", "quartermaster"].map((cardId, i) => ({ ...model, cardId, instanceId: `${model.instanceId}-log${i}` }));
    x.state.instances.push(...cards);
    x.state.decks.push({ id: "deck-logistics", name: "Logistics", instanceIds: [...cards.map((c) => c.instanceId), ...starter.instanceIds.slice(6)], updatedAt: starter.updatedAt });
    await h.profile.importProfile(x);
    await h.profile.refresh();
    h.profile.setDeck("deck-logistics");
  });
  await page.getByRole("button", { name: MARAIS }).click();
  await expect.poll(() => hook(page, (h) => (h.phase === "prep" ? h.hand.length : 0)), { timeout: LOAD_WAIT_MS }).toBe(5);
  await waitMapIdle(page);
  const hand = await hook(page, (h) => h.hand);
  const ri = hand.findIndex((c) => c.card === "radio_hq");
  expect(ri >= 0 && hand.some((c) => c.card === "quartermaster"), JSON.stringify(hand.map((c) => c.card))).toBe(true);
  expect(hand[ri]).toMatchObject({ kind: "logistics", target: "none", playable: true });
  const st = (await hook(page, (h) => h.status))!;

  // Radio HQ: select it, then Play in the targeting panel: one card played, two drawn.
  const err = await uiAction(page, async () => {
    await clickCard(page, ri);
    await expect(page.locator("#hint")).toHaveText("Draws into your hand: no target on the map");
    await page.locator("#sel-place").click();
  });
  expect(err).toBeNull();
  await expect(page.locator("#targeting")).toBeHidden();
  await expect.poll(() => hook(page, (h) => [h.hand.length, h.supply, h.status!.deck_count, h.status!.discard_count])).toEqual([hand.length + 1, st.supply - 1, st.deck_count - 2, 1]);

  // Quartermaster: the hand's new last card is a fortification (the deck has fences).
  const qi = await hook(page, (h) => h.hand.findIndex((c) => c.card === "quartermaster"));
  const before = await hook(page, (h) => h.hand.length);
  const err2 = await uiAction(page, async () => {
    await clickCard(page, qi);
    await page.locator("#sel-place").click();
  });
  expect(err2).toBeNull();
  await expect.poll(() => hook(page, (h) => h.status!.discard_count)).toBe(2);
  const after = await hook(page, (h) => h.hand);
  expect(after.length).toBe(before);
  expect(after[after.length - 1].kind).toBe("fortification");
});

test("logistics cards: Logistics officer orders the top of the deck and Scavenge takes a discarded card back, both in the run record", async ({ page }) => {
  // A profile deck with 2 Scavenges and 3 Logistics officers in place of the
  // starter's first 5 cards; seed 1's first hand holds both.
  await page.goto("/?test=1");
  await page.waitForFunction(() => !!window.__zt?.profile?.ready, null, { timeout: LOAD_WAIT_MS });
  await hook(page, async (h) => {
    const x = await h.profile.exportProfile();
    const starter = x.state.decks[0];
    const model = x.state.instances.find((c) => c.instanceId === starter.instanceIds[0])!;
    const cards = ["scavenge", "scavenge", "logistics_officer", "logistics_officer", "logistics_officer"].map((cardId, i) => ({ ...model, cardId, instanceId: `${model.instanceId}-pick${i}` }));
    x.state.instances.push(...cards);
    x.state.decks.push({ id: "deck-picks", name: "Picks", instanceIds: [...cards.map((c) => c.instanceId), ...starter.instanceIds.slice(5)], updatedAt: starter.updatedAt });
    await h.profile.importProfile(x);
    await h.profile.refresh();
    h.profile.setDeck("deck-picks");
  });
  await page.getByRole("button", { name: MARAIS }).click();
  await expect.poll(() => hook(page, (h) => (h.phase === "prep" ? h.hand.length : 0)), { timeout: LOAD_WAIT_MS }).toBe(5);
  await waitMapIdle(page);
  const hand = await hook(page, (h) => h.hand);
  const li = hand.findIndex((c) => c.card === "logistics_officer");
  expect(li >= 0 && hand.some((c) => c.card === "scavenge"), JSON.stringify(hand.map((c) => c.card))).toBe(true);
  expect(hand[li]).toMatchObject({ kind: "logistics", target: "order", playable: true });
  const top = hand[li].choices;
  expect(top).toHaveLength(3);
  const names: Record<string, string> = Object.fromEntries(cardsJson.cards.map((c) => [c.id, c.name]));
  const rows = page.locator("#sel-choices li");

  // Logistics officer: the top 3 listed next card first; ▲ on the third moves it up; Play.
  const err = await uiAction(page, async () => {
    await clickCard(page, li);
    await expect(rows).toHaveText(top.map((c) => new RegExp(`^${names[c]}`)));
    await rows.nth(2).getByRole("button", { name: "▲" }).click();
    await expect(rows).toHaveText([0, 2, 1].map((i) => new RegExp(`^${names[top[i]]}`)));
    await page.locator("#sel-place").click();
  });
  expect(err).toBeNull();
  await expect(page.locator("#targeting")).toBeHidden();
  await expect.poll(() => hook(page, (h) => h.status!.discard_count)).toBe(1);

  // Scavenge: the discard (the officer) listed; Play stays off until one is picked.
  const si = await hook(page, (h) => h.hand.findIndex((c) => c.card === "scavenge"));
  const before = await hook(page, (h) => h.hand.length);
  const err2 = await uiAction(page, async () => {
    await clickCard(page, si);
    await expect(rows).toHaveText([names.logistics_officer]);
    await expect(page.locator("#sel-place")).toBeDisabled();
    await rows.nth(0).getByRole("button").click();
    await page.locator("#sel-place").click();
  });
  expect(err2).toBeNull();
  await expect.poll(() => hook(page, (h) => [h.hand.length, h.status!.discard_count])).toEqual([before, 1]);
  expect((await hook(page, (h) => h.hand)).at(-1)!.card).toBe("logistics_officer");

  // Both choices are in the input log the run record replays.
  const record = JSON.parse(await hook(page, (h) => h.record()));
  const plays = record.actions.map((a: { action: { type: string; target?: unknown } }) => a.action).filter((a: { type: string }) => a.type === "play_card");
  expect(plays.map((a: { target: unknown }) => a.target)).toEqual([{ order: [0, 2, 1] }, { discard: 0 }]);
});

test("fog: the next ring is darkened and holds no agents", async ({ page }) => {
  await openLevel(page, MARAIS, 1);
  const st = (await hook(page, (h) => h.status))!;
  await expect.poll(() => hook(page, (h) => h.drawn.layers)).toContain("fog");
  await expect.poll(() => hook(page, (h) => h.drawn.layers)).toEqual(expect.arrayContaining(["outside", "fog", "buildings", "agents"]));
  await expect.poll(() => hook(page, (h) => h.drawn.fogRadius.revealed)).toBeCloseTo(st.radius_m, 3);
  await expect.poll(() => hook(page, (h) => h.drawn.fogRadius.next)).toBeCloseTo(st.next_radius_m, 3);
  expect(st.next_radius_m).toBeGreaterThan(st.radius_m);
  // Buildings of the next ring are drawn (they are visible through the fog).
  const ring2 = await hook(page, (h) => h.buildings.filter((b) => b.wave === 2).length);
  expect(ring2).toBeGreaterThan(0);
  // No agent beyond the revealed disc, in prep and while the wave runs.
  const outside = (r: number) =>
    hookWith(
      page,
      async (h, rr) => {
        const [cx, cy] = h.level!.center;
        return (await h.agents()).filter((a) => a.state !== 4 && Math.hypot(a.x - cx, a.y - cy) > rr).length;
      },
      r,
    );
  expect(await outside(st.radius_m + 2)).toBe(0);
  await hook(page, (h) => h.startPaused());
  await hook(page, (h) => h.startWave());
  await runTo(page, st.tick + 400);
  expect(await outside(st.radius_m + 2)).toBe(0);
  const total = await hook(page, (h) => h.status!.stats.civilians + h.status!.stats.infected + h.status!.stats.zombies + h.status!.stats.dead);
  await expect.poll(() => hook(page, (h) => h.drawn.agents)).toBe(total);
});

test("pause and speed never change the simulation", async ({ page }) => {
  await openLevel(page, MARAIS, 1);
  const plays = async () => {
    const b = await hook(page, (h) => h.buildings.filter((x) => x.cells > 0 && x.wave === 1 && x.area > 80).slice(0, 5).map((x) => x.index));
    expect(await hookWith(page, (h, k) => h.playCard(0, { buildings: k.slice(0, 2) }), b)).toBeNull();
    expect(await hookWith(page, (h, k) => h.playCard(1, { buildings: k.slice(2, 5) }), b)).toBeNull();
    await hook(page, (h) => h.startPaused());
    expect(await hook(page, (h) => h.startWave())).toBeNull();
    return hook(page, (h) => h.tick);
  };
  const t0 = await plays();
  // Run A: 1x, 4x and pauses, through the buttons, to wave tick 300.
  await hook(page, (h) => h.pauseAt(h.tick + 300));
  // Each click waits for the worker's status to show it, and the clock runs
  // for a number of sim ticks, never a wall-clock time.
  const clock = () => hook(page, (h) => ({ paused: h.perf!.paused, speed: h.perf!.speed }));
  await page.locator("#speed-1").click();
  await expect.poll(clock).toEqual({ paused: true, speed: 1 });
  await page.locator("#pause").click(); // resume
  await expect.poll(clock).toEqual({ paused: false, speed: 1 });
  await expect.poll(() => hook(page, (h) => h.status!.tick), { timeout: 60_000 }).toBeGreaterThanOrEqual(t0 + 20);
  await page.locator("#pause").click(); // pause
  await expect.poll(clock).toEqual({ paused: true, speed: 1 });
  const held = await hook(page, (h) => h.status!.tick);
  expect(held).toBeLessThan(t0 + 300);
  await page.locator("#speed-4").click();
  await expect.poll(clock).toEqual({ paused: true, speed: 4 });
  expect(await hook(page, (h) => h.status!.tick)).toBe(held);
  await page.locator("#pause").click(); // resume
  await expect.poll(() => hook(page, (h) => h.status!.tick), { timeout: 60_000 }).toBeGreaterThan(held);
  // Stopped by pauseAt(t0 + 300).
  await expect.poll(() => hookWith(page, (h, end) => h.perf!.paused && h.tick === h.status!.tick && h.status!.tick >= end, t0 + 300), { timeout: 120_000 }).toBe(true);
  await expect.poll(() => hook(page, (h) => h.tick), { timeout: 120_000 }).toBe(t0 + 300);
  const a = await hook(page, (h) => h.stateHash());
  // Run B: a new match with the same seed and actions, as fast as possible.
  await hook(page, (h) => h.newMatch(1));
  await expect.poll(() => hook(page, (h) => (h.phase === "prep" ? h.hand.length : 0)), { timeout: 60_000 }).toBe(5);
  const t1 = await plays();
  expect(t1).toBe(t0);
  await runTo(page, t0 + 300);
  const b = await hook(page, (h) => h.stateHash());
  expect(b).toEqual(a);
});
