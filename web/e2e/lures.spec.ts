// Lure cards on Paris Le Marais (DECISIONS.md, "Lures"): a profile deck
// holding Bait and Car alarm, a bait played in prep and a car alarm during
// the wave, both drawn on the map, and the alarm gone after its 10 s.
import { expect, hook, hookWith, test } from "./offline";
import { LOAD_WAIT_MS, waitMapIdle } from "./ui";

const MARAIS = "Paris — Le Marais";

// A legal 20-card deck. With seed 1 its first hand holds a bait and a car
// alarm (checked natively); the test finds them by id anyway.
const DECK: [string, number][] = [
  ["bait", 3],
  ["car_alarm", 3],
  ["rifles", 3],
  ["light_fence", 2],
  ["barbed_wire", 1],
  ["grenades", 1],
  ["machine_gun_nest", 2],
  ["mortar", 2],
  ["heavy_stockade", 2],
  ["paratrooper", 1],
];

test("a bait in prep and a car alarm in the wave are drawn on the map; the alarm stops after 10 s", async ({ page }) => {
  await page.goto("/?test=1");
  await page.waitForFunction(() => !!window.__zt?.profile?.ready, null, { timeout: LOAD_WAIT_MS });
  // The deck, as an imported profile: copies of a starter card with other ids.
  await hookWith(
    page,
    async (h, deck) => {
      const x = await h.profile.exportProfile();
      const template = x.state.instances[0];
      const ids: string[] = [];
      for (const [cardId, n] of deck)
        for (let k = 0; k < n; k++) {
          const instanceId = `lure-test-${ids.length}`;
          x.state.instances.push({ ...template, instanceId, cardId });
          ids.push(instanceId);
        }
      x.state.decks.push({ id: "deck-lures", name: "Lures", instanceIds: ids, updatedAt: template.acquiredAt });
      await h.profile.importProfile(x);
      await h.profile.refresh();
      h.profile.setDeck("deck-lures");
    },
    DECK,
  );
  await page.getByRole("button", { name: MARAIS }).click();
  await expect.poll(() => hook(page, (h) => (h.phase === "prep" && h.profile.match ? h.hand.length : 0)), { timeout: LOAD_WAIT_MS }).toBe(5);
  expect(await hook(page, (h) => h.profile.match!.deckId)).toBe("deck-lures");
  await waitMapIdle(page);
  const center = await hook(page, (h) => h.level!.center);
  const handIndex = (card: string) => hookWith(page, (h, c) => h.hand.findIndex((x) => x.card === c), card);

  // Bait: a prep card, on the map at once.
  const bait = await handIndex("bait");
  expect(bait).toBeGreaterThanOrEqual(0);
  expect(await hook(page, (h) => h.hand.find((c) => c.card === "bait")!.kind)).toBe("lure");
  expect(await hookWith(page, (h, a) => h.playCard(a.i, { point: a.p }), { i: bait, p: center })).toBeNull();
  await expect.poll(() => hook(page, (h) => h.lures.map((l) => l.radius))).toEqual([80]);
  await expect.poll(() => hook(page, (h) => h.drawn.layers)).toEqual(expect.arrayContaining(["lures", "lure-points"]));

  // Car alarm: a wave card, played on the wave's first tick.
  await hook(page, (h) => h.startPaused());
  expect(await hook(page, (h) => h.startWave())).toBeNull();
  await expect.poll(() => hook(page, (h) => h.phase === "running" && h.perf!.paused)).toBe(true);
  const alarm = await handIndex("car_alarm");
  expect(alarm).toBeGreaterThanOrEqual(0);
  const at: [number, number] = [center[0] + 20, center[1]];
  expect(await hookWith(page, (h, a) => h.playCard(a.i, { point: a.p }), { i: alarm, p: at })).toBeNull();
  await expect.poll(() => hook(page, (h) => h.lures.map((l) => l.radius).sort((a, b) => a - b))).toEqual([80, 100]);

  // 10 s at 20 Hz later the alarm is silent; the bait (300 HP) still pulls.
  await hook(page, (h) => {
    h.speed(1);
    h.pause(false);
  });
  await expect.poll(() => hook(page, (h) => h.lures.map((l) => l.radius)), { timeout: 30_000 }).toEqual([80]);
  expect(await hook(page, (h) => h.phase)).toBe("running");
  expect(await hook(page, (h) => h.drawn.layers)).toEqual(expect.arrayContaining(["lures", "lure-points"]));
});
