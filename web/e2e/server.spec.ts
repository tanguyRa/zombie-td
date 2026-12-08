// The profile on the Node server (web/server, run by
// playwright.server.config.ts from the built site and server): a first
// visit creates an anonymous account with the starter deck, and a deck
// saved through the deck builder survives a page reload and a restart of
// the server on the same database.
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Page } from "@playwright/test";
import { expect, hook, test } from "./offline";
import { LOAD_WAIT_MS } from "./ui";

const WEB = fileURLToPath(new URL("..", import.meta.url));

/** Start the server on the test's port with this database; resolves once it answers. */
async function startServer(baseURL: string, db: string): Promise<ChildProcess> {
  const server = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", "server-dist/main.js"], {
    cwd: WEB,
    env: { ...process.env, PORT: new URL(baseURL).port, DB_PATH: db },
    stdio: ["ignore", "ignore", "inherit"],
  });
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

    await page.locator("#p-open-deck").click();
    await page.locator("#db-new").click();
    await page.locator("#db-name").fill("Night Shift");
    await page.locator("#db-saveas").click();
    await expect(page.locator("#db-status")).toHaveText('Saved "Night Shift".');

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
