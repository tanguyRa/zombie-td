// The profile on the Node server (web/server, run by
// playwright.server.config.ts from the built site and server): a first
// visit creates an anonymous account with the starter deck, and a deck
// saved through the deck builder survives a page reload and a restart of
// the server on the same database; the recovery code carries an account to
// another browser; a match is played with what the server issued (seed,
// deck, multiplier) and its claim pays once.
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import type { Page } from "@playwright/test";
import { expect, hook, hookWith, isLocal, test } from "./offline";
import { LOAD_WAIT_MS, OPEN_LEVEL_MS } from "./ui";

const WEB = fileURLToPath(new URL("..", import.meta.url));

let serverLog = "";

/** Start the server on the test's port with this database; resolves once it answers. */
async function startServer(baseURL: string, db: string): Promise<ChildProcess> {
  const server = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", "server-dist/main.js"], {
    cwd: WEB,
    env: { ...process.env, PORT: new URL(baseURL).port, DB_PATH: db },
    stdio: ["ignore", "pipe", "pipe"],
  });
  // Everything the server prints, to check no recovery code is ever logged.
  server.stdout!.on("data", (d: Buffer) => (serverLog += d));
  server.stderr!.on("data", (d: Buffer) => (process.stderr.write(d), (serverLog += d)));
  await expect
    .poll(() => fetch(`${baseURL}/api/health`).then((r) => r.ok, () => false), { timeout: 10_000 })
    .toBe(true);
  return server;
}

async function stopServer(server: ChildProcess) {
  if (server.exitCode !== null) return;
  const exited = new Promise((ok) => server.once("exit", ok));
  server.kill("SIGTERM");
  await exited;
}

async function openApp(page: Page) {
  await page.goto("/?test=1");
  await page.waitForFunction(() => !!window.__zt?.profile?.ready, null, { timeout: LOAD_WAIT_MS });
}

/** Save a copy of the starter deck as `name` through the deck builder. */
async function saveDeck(page: Page, name: string) {
  await page.locator("#p-open-deck").click();
  await page.locator("#db-new").click();
  // The builder redraws after the server answers: fill the new draft's name, not the old one's.
  await expect(page.locator("#db-name")).toHaveValue("Civil Defence Issue (copy)");
  await page.locator("#db-name").fill(name);
  await page.locator("#db-saveas").click();
  await expect(page.locator("#db-status")).toHaveText(`Saved "${name}".`);
}

const decks = (page: Page) => hook(page, async (h) => (await h.profile.settle(), (await h.profile.state()).decks.map((d) => d.name)));

test("the profile lives on the server: the starter deck, then a saved deck across a reload and a server restart", async ({ page, baseURL }) => {
  const db = join(mkdtempSync(join(tmpdir(), "zt-server-e2e-")), "zt.sqlite");
  let server = await startServer(baseURL!, db);
  try {
    await openApp(page);
    expect(await decks(page)).toEqual(["Civil Defence Issue"]);
    expect(await hook(page, async (h) => (await h.profile.state()).cards.length)).toBe(20);
    expect(await hook(page, (h) => h.profile.persistent)).toBe(true);
    const token = await page.evaluate(() => localStorage.getItem("ztd.token"));
    expect(token).toBeTruthy();
    // Nothing of the profile in the browser's IndexedDB.
    expect(await page.evaluate(async () => (await indexedDB.databases()).map((d) => d.name))).not.toContain("zt-profile");

    await saveDeck(page, "Night Shift");

    await openApp(page);
    expect(await decks(page)).toEqual(["Civil Defence Issue", "Night Shift"]);

    await stopServer(server);
    server = await startServer(baseURL!, db);
    await openApp(page);
    expect(await decks(page)).toEqual(["Civil Defence Issue", "Night Shift"]);
    expect(await page.evaluate(() => localStorage.getItem("ztd.token"))).toBe(token);
  } finally {
    await stopServer(server);
  }
});

test("the recovery code moves the account to another browser; a wrong code or a cancelled switch keeps the current one", async ({ page, browser, baseURL, local, requests, handled }) => {
  const db = join(mkdtempSync(join(tmpdir(), "zt-server-e2e-")), "zt.sqlite");
  const server = await startServer(baseURL!, db);
  const other = await browser.newContext();
  try {
    // The first browser: a saved deck, and its recovery code.
    await openApp(page);
    await saveDeck(page, "Night Shift");
    await hook(page, (h) => h.profile.openScreen("progress"));
    const code = await page.locator("#pa-code").inputValue();
    expect(code).toBe(await page.evaluate(() => localStorage.getItem("ztd.token")));
    const cards = await hook(page, async (h) => (await h.profile.state()).cards.map((c) => c.instanceId));

    // The second browser (offline too) starts on its own account.
    await other.route((u) => !isLocal(u.href, local), (r) => (handled.add(r.request()), r.abort("internetdisconnected")));
    other.on("request", (r) => requests.push(r));
    const p2 = await other.newPage();
    await openApp(p2);
    const own = await p2.evaluate(() => localStorage.getItem("ztd.token"));
    expect(await decks(p2)).toEqual(["Civil Defence Issue"]);
    const dialogs: string[] = [];
    let accept = false;
    p2.on("dialog", (d) => (dialogs.push(d.message()), void (accept ? d.accept() : d.dismiss())));
    await hook(p2, (h) => h.profile.openScreen("progress"));
    const use = async (text: string) => {
      await p2.locator("#pa-other").fill(text);
      await p2.locator("#pa-use").click();
      await hook(p2, (h) => h.profile.settle());
    };

    // A malformed code and a wrong one are refused without asking; nothing changes.
    await use("not a code");
    await expect(p2.locator("#pa-status")).toContainText("That is not a recovery code");
    await use("A".repeat(43));
    await expect(p2.locator("#pa-status")).toHaveText("No account has this recovery code.");
    expect(dialogs).toEqual([]);
    expect(await p2.evaluate(() => localStorage.getItem("ztd.token"))).toBe(own);

    // The right code asks first: cancelled, the account stays.
    await use(` ${code} `);
    expect(dialogs).toHaveLength(1);
    expect(dialogs[0]).toContain("The current account is lost unless you have kept its recovery code");
    expect(await p2.evaluate(() => localStorage.getItem("ztd.token"))).toBe(own);
    expect(await decks(p2)).toEqual(["Civil Defence Issue"]);

    // Confirmed: the second browser shows the first one's collection and decks.
    accept = true;
    await use(code);
    expect(dialogs).toHaveLength(2);
    expect(await p2.evaluate(() => localStorage.getItem("ztd.token"))).toBe(code);
    expect(await decks(p2)).toEqual(["Civil Defence Issue", "Night Shift"]);
    expect(await hook(p2, async (h) => (await h.profile.state()).cards.map((c) => c.instanceId))).toEqual(cards);
    await expect(p2.locator("#pa-code")).toHaveValue(code);
    await openApp(p2);
    expect(await decks(p2)).toEqual(["Civil Defence Issue", "Night Shift"]);

    // The code is never in a URL (of a page or of any request) nor in the server's output.
    expect([page.url(), p2.url(), ...requests.map((r) => r.url())].filter((u) => u.includes(code))).toEqual([]);
    expect(serverLog).not.toContain(code);
  } finally {
    await other.close();
    await stopServer(server);
  }
});

test("a match is played with the seed, deck and multiplier the server issued, and its claim pays once", async ({ page, baseURL }) => {
  test.setTimeout(OPEN_LEVEL_MS + 60_000);
  const db = join(mkdtempSync(join(tmpdir(), "zt-server-e2e-")), "zt.sqlite");
  const server = await startServer(baseURL!, db);
  try {
    await openApp(page);
    await page.getByRole("button", { name: "Paris — Le Marais" }).click();
    await expect.poll(() => hook(page, (h) => (h.phase === "prep" && h.profile.match ? h.hand.length : 0)), { timeout: LOAD_WAIT_MS }).toBe(5);
    const matchId = (await hook(page, (h) => h.profile.match))!.matchId;
    const issued = new DatabaseSync(db, { readOnly: true }).prepare("SELECT seed, deck, multiplier, claimed_at FROM issued_matches WHERE id = ?").get(matchId) as
      | { seed: string; deck: string; multiplier: number; claimed_at: number | null }
      | undefined;
    expect(issued).toBeDefined();
    expect(issued!.claimed_at).toBeNull();
    await expect(page.locator("#seed")).toHaveValue(issued!.seed);

    expect(await hook(page, (h) => h.startWave())).toBeNull();
    expect(await hook(page, (h) => h.profile.fastForwardClear())).toMatchObject({ paid: true });
    const record = (await hookWith(page, (h, id) => h.profile.getMatch(id), matchId))!.runRecord as { setup: { seed: string; deck: string[]; population_multiplier: number } };
    // The record writes the f32 multiplier at its shortest ("0.3"); the server keeps it widened to a double.
    expect({ ...record.setup, population_multiplier: Math.fround(record.setup.population_multiplier) }).toEqual({ seed: issued!.seed, deck: JSON.parse(issued!.deck), population_multiplier: issued!.multiplier });
    expect(await hookWith(page, (h, id) => h.profile.claimAgain(id), matchId)).toMatchObject({ paid: false });
    const claimed = new DatabaseSync(db, { readOnly: true }).prepare("SELECT claimed_at FROM issued_matches WHERE id = ?").get(matchId) as { claimed_at: number | null };
    expect(claimed.claimed_at).not.toBeNull();
  } finally {
    await stopServer(server);
  }
});
