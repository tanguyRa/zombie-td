// The profile on the Node server (web/server, run by
// playwright.server.config.ts from the built site and server): a first
// visit creates an anonymous account with the starter deck, and a deck
// saved through the deck builder survives a page reload and a restart of
// the server on the same database; the recovery code carries an account to
// another browser, and so does the language chosen; signing out (here or
// everywhere) ends the session and starts a fresh guest; a guest registers
// with a passkey and another browser signs in with it (Chromium's virtual
// authenticator), and so with an email and a password, which an
// authenticator app's code then protects; a guest with
// progress signing in merges into the account or keeps apart on its
// recovery code; a registered player deletes its account, signing in again
// (with its passkey or its password) when its session is old; "Continue
// with Google" registers a guest, and signs another browser in to that user
// (Google and its token endpoint faked); a match is played
// with what the server issued (seed, deck, multiplier) and its claim pays
// once; the server replays a played match before it pays from the replay,
// and refuses a tampered record; the blocks one player downloaded from
// Overpass serve the next player's map; a streamed run replays on the
// server's blocks, the ones it lacks uploaded at the claim.
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import golden from "../../crates/sim-core/tests/fixtures/run_record_golden.json" with { type: "json" };
import rewards from "../../rewards.json" with { type: "json" };
import type { Browser, BrowserContext, Page, Request } from "@playwright/test";
import type { CardInstance } from "../src/profile/types";
import { expect, hook, hookWith, isLocal, test } from "./offline";
import { renderSVG } from "uqr";
import { totp } from "../server/totp";
import { fixtureOverpass, OVERPASS } from "./streamfixture";
import { LOAD_WAIT_MS, OPEN_LEVEL_MS, openMenu } from "./ui";

const WEB = fileURLToPath(new URL("..", import.meta.url));

let serverLog = "";

/** Start the server on the test's port with this database; resolves once it answers. */
async function startServer(baseURL: string, db: string, env: Record<string, string> = {}): Promise<ChildProcess> {
  const server = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", "server-dist/main.js"], {
    cwd: WEB,
    env: { ...process.env, PORT: new URL(baseURL).port, DB_PATH: db, ...env },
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

/** A platform authenticator with user verification, as Touch ID or Windows Hello (Chromium only: CDP WebAuthn). */
async function authenticator(p: Page) {
  const cdp = await p.context().newCDPSession(p);
  await cdp.send("WebAuthn.enable");
  const options = { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } as const;
  const { authenticatorId } = await cdp.send("WebAuthn.addVirtualAuthenticator", { options });
  return { cdp, authenticatorId };
}

const token = (p: Page) => p.evaluate(() => localStorage.getItem("ztd.token")!);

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

test("the language chosen in one browser opens the account in it in another", async ({ page, browser, baseURL, local, requests, handled }) => {
  const db = join(mkdtempSync(join(tmpdir(), "zt-server-e2e-")), "zt.sqlite");
  const server = await startServer(baseURL!, db);
  const other = await browser.newContext();
  try {
    await openApp(page);
    await page.locator("#lang").selectOption("fr");
    await expect(page.locator("html")).toHaveAttribute("lang", "fr");
    await page.waitForFunction(() => !!window.__zt?.profile?.ready, null, { timeout: LOAD_WAIT_MS });
    const code = await page.evaluate(() => localStorage.getItem("ztd.token"));

    // Another (English) browser holding the account's code, and no language of its own.
    await other.route((u) => !isLocal(u.href, local), (r) => (handled.add(r.request()), r.abort("internetdisconnected")));
    other.on("request", (r) => requests.push(r));
    await other.addInitScript((c) => localStorage.setItem("ztd.token", c), code!);
    const p2 = await other.newPage();
    await p2.goto("/?test=1");
    await expect(p2.locator("html")).toHaveAttribute("lang", "fr", { timeout: LOAD_WAIT_MS });
    await p2.waitForFunction(() => !!window.__zt?.profile?.ready, null, { timeout: LOAD_WAIT_MS });
    await expect(p2.locator("#lang")).toHaveValue("fr");
    expect(await p2.evaluate(() => localStorage.getItem("ztd.token"))).toBe(code);
  } finally {
    await other.close();
    await stopServer(server);
  }
});

test("sign out and sign out everywhere end the session after a warning, and the browser starts a fresh guest", async ({ page, baseURL }) => {
  const db = join(mkdtempSync(join(tmpdir(), "zt-server-e2e-")), "zt.sqlite");
  const server = await startServer(baseURL!, db);
  try {
    await openApp(page);
    await saveDeck(page, "Night Shift");
    const dialogs: string[] = [];
    let accept = false;
    page.on("dialog", (d) => (dialogs.push(d.message()), void (accept ? d.accept() : d.dismiss())));
    const status = (token: string) => fetch(`${baseURL}/api/me`, { headers: { Authorization: `Bearer ${token}` } }).then((r) => r.status);
    const token = () => page.evaluate(() => localStorage.getItem("ztd.token")!);

    for (const [id, everywhere] of [
      ["#pa-sign-out", false],
      ["#pa-sign-out-all", true],
    ] as const) {
      dialogs.length = 0;
      const before = await token();
      await hook(page, (h) => h.profile.openScreen("progress"));
      // Cancelled: nothing changes.
      accept = false;
      await page.locator(id).click();
      await hook(page, (h) => h.profile.settle());
      expect(dialogs).toHaveLength(1);
      expect(dialogs[0]).toContain("its progress is lost");
      if (everywhere) expect(dialogs[0]).toContain("every browser");
      expect(await token()).toBe(before);
      expect(await status(before)).toBe(200);
      // Confirmed: the old token is refused, and a new guest has only the starter deck.
      accept = true;
      await page.locator(id).click();
      await hook(page, (h) => h.profile.settle());
      await expect.poll(token).not.toBe(before);
      expect(await status(before)).toBe(401);
      expect(await status(await token())).toBe(200);
      await expect(page.locator("#pa-code")).toHaveValue(await token());
      expect(await decks(page)).toEqual(["Civil Defence Issue"]);
      // The new guest's progress, for the next round.
      await openApp(page);
      await saveDeck(page, "Night Shift");
    }

    // The session already ended elsewhere ("Sign out everywhere" on another
    // browser): signing out here still forgets the token and starts a fresh guest.
    const ended = await token();
    await hook(page, (h) => h.profile.openScreen("progress"));
    expect((await fetch(`${baseURL}/api/me/sign-out-everywhere`, { method: "POST", headers: { Authorization: `Bearer ${ended}` } })).status).toBe(200);
    await page.locator("#pa-sign-out").click();
    await hook(page, (h) => h.profile.settle());
    await expect.poll(token).not.toBe(ended);
    expect(await status(await token())).toBe(200);
    await expect(page.locator("#pa-code")).toHaveValue(await token());
    await expect(page.locator("#account")).not.toContainText("Could not sign out");
    expect(await decks(page)).toEqual(["Civil Defence Issue"]);
  } finally {
    await stopServer(server);
  }
});

test("a guest registers with a passkey and keeps its progress; another browser signs in with it", async ({ page, browser, browserName, baseURL, local, requests, handled }) => {
  test.skip(browserName !== "chromium", "Playwright's virtual authenticator is Chromium's (CDP WebAuthn)");
  const db = join(mkdtempSync(join(tmpdir(), "zt-server-e2e-")), "zt.sqlite");
  const server = await startServer(baseURL!, db);
  const other = await browser.newContext();
  const me = async (p: Page) => (await fetch(`${baseURL}/api/me`, { headers: { Authorization: `Bearer ${await token(p)}` } })).json();
  try {
    // The first browser: a guest with a saved deck creates its account.
    const first = await authenticator(page);
    await openApp(page);
    await saveDeck(page, "Night Shift");
    const cards = await hook(page, async (h) => (await h.profile.state()).cards.map((c) => c.instanceId));
    const guest = await token(page);
    await hook(page, (h) => h.profile.openScreen("progress"));
    await expect(page.locator("#pa-name")).toHaveValue(/^Survivor-\d{4}$/);
    await page.locator("#pa-name").fill("Night_Owl");
    await page.locator("#pa-create").click();
    await hook(page, (h) => h.profile.settle());
    await expect(page.locator("#pa-display")).toHaveValue("Night_Owl");
    await expect(page.locator("#pa-passkeys li")).toHaveCount(1);
    await expect(page.locator("#pa-second")).toContainText("Add a second passkey");
    await expect(page.locator("#pa-code")).toHaveCount(0);
    expect(await token(page)).toBe(guest);
    expect(await me(page)).toMatchObject({ registered: true, displayName: "Night_Owl" });
    expect(await decks(page)).toEqual(["Civil Defence Issue", "Night Shift"]);

    // Removing the only passkey is refused.
    page.on("dialog", (d) => void d.accept());
    await page.locator(".pa-passkey-remove").click();
    await hook(page, (h) => h.profile.settle());
    await expect(page.locator("#pa-status")).toContainText("last way to sign in");
    await expect(page.locator("#pa-passkeys li")).toHaveCount(1);

    // The second browser: a guest with a saved deck, first with no passkey.
    await other.route((u) => !isLocal(u.href, local), (r) => (handled.add(r.request()), r.abort("internetdisconnected")));
    other.on("request", (r) => requests.push(r));
    const p2 = await other.newPage();
    await openApp(p2);
    await saveDeck(p2, "Second Guest");
    const own = await token(p2);
    await hook(p2, (h) => h.profile.openScreen("progress"));
    // The name is taken, whatever its case.
    await p2.locator("#pa-name").fill("NIGHT_OWL");
    await p2.locator("#pa-create").click();
    await hook(p2, (h) => h.profile.settle());
    await expect(p2.locator("#pa-status")).toHaveText("That name is taken: pick another.");
    // Now it holds the same passkey (synced, as a password manager would).
    // Chromium's virtual authenticator answers the sign-in field's autofill
    // at once, so the account section signs in by itself. A saved deck is no
    // progress (no match, no card beyond the starter deck): it switches
    // without asking.
    const second = await authenticator(p2);
    const { credentials } = await first.cdp.send("WebAuthn.getCredentials", { authenticatorId: first.authenticatorId });
    expect(credentials).toHaveLength(1);
    await second.cdp.send("WebAuthn.addCredential", { authenticatorId: second.authenticatorId, credential: credentials[0] });
    await openApp(p2);
    await hook(p2, (h) => h.profile.openScreen("progress"));
    await expect.poll(() => token(p2)).not.toBe(own);
    await hook(p2, (h) => h.profile.settle());
    await expect(p2.locator("#pa-merge")).toHaveCount(0);
    expect(await decks(p2)).toEqual(["Civil Defence Issue", "Night Shift"]);
    expect(await hook(p2, async (h) => (await h.profile.state()).cards.map((c) => c.instanceId))).toEqual(cards);
    await expect(p2.locator("#pa-display")).toHaveValue("Night_Owl");
    await expect(p2.locator("#pa-sessions li")).toHaveCount(2);
    await expect(p2.locator("#pa-sessions li.current")).toHaveCount(1);
    // The guest left behind is untouched.
    expect((await fetch(`${baseURL}/api/me`, { headers: { Authorization: `Bearer ${own}` } })).status).toBe(200);
  } finally {
    await other.close();
    await stopServer(server);
  }
});

test("a guest registers with an email and a password and keeps its progress; in another browser a guest with progress signs in with them and merges", async ({ page, browser, baseURL, local, requests, handled }) => {
  const db = join(mkdtempSync(join(tmpdir(), "zt-server-e2e-")), "zt.sqlite");
  const server = await startServer(baseURL!, db);
  const other = await browser.newContext();
  try {
    // The first browser: a guest with a saved deck creates its account.
    await openApp(page);
    await saveDeck(page, "Night Shift");
    const cards = await hook(page, async (h) => (await h.profile.state()).cards.map((c) => c.instanceId));
    const guest = await token(page);
    await hook(page, (h) => h.profile.openScreen("progress"));
    await page.locator("#pa-name").fill("Night_Owl");
    await page.locator("#pa-email").fill("owl@example.com");
    await page.locator("#pa-password").fill("too short");
    await page.locator("#pa-create-password").click();
    await hook(page, (h) => h.profile.settle());
    await expect(page.locator("#pa-status")).toHaveText("A password is at least 10 characters.");
    await page.locator("#pa-password").fill("ten chars!");
    await page.locator("#pa-create-password").click();
    await hook(page, (h) => h.profile.settle());
    await expect(page.locator("#pa-display")).toHaveValue("Night_Owl");
    await expect(page.locator("#pa-pw-email")).toHaveValue("owl@example.com");
    await expect(page.locator("#pa-pw-remove")).toBeVisible();
    expect(await token(page)).toBe(guest);
    expect(await decks(page)).toEqual(["Civil Defence Issue", "Night Shift"]);
    // Removing the only way to sign in is refused.
    page.on("dialog", (d) => void d.accept());
    await page.locator("#pa-pw-remove").click();
    await hook(page, (h) => h.profile.settle());
    await expect(page.locator("#pa-status")).toContainText("last way to sign in");

    // The second browser: a guest with progress (a card beyond the starter
    // deck) signs in, after a wrong password.
    await other.route((u) => !isLocal(u.href, local), (r) => (handled.add(r.request()), r.abort("internetdisconnected")));
    other.on("request", (r) => requests.push(r));
    const p2 = await other.newPage();
    await openApp(p2);
    const own = await token(p2);
    const opened = await openACrate(baseURL!, own, "e2e-first-blood");
    await hook(p2, (h) => h.profile.openScreen("progress"));
    await p2.locator("#pa-login-email").fill("OWL@example.com");
    await p2.locator("#pa-login-password").fill("wrong password");
    await p2.locator("#pa-login").click();
    await hook(p2, (h) => h.profile.settle());
    await expect(p2.locator("#pa-status")).toHaveText("Wrong email or password.");
    await p2.locator("#pa-login-password").fill("ten chars!");
    await p2.locator("#pa-login").click();
    // Asked first, as after a passkey: it merges.
    await expect(p2.locator("#pa-merge")).toContainText("Merge this guest's progress into Night_Owl?");
    expect(await token(p2)).toBe(own);
    await p2.locator("#pa-merge-yes").click();
    await expect.poll(() => token(p2)).not.toBe(own);
    // The guest's decks are copied over: its starter deck too.
    expect(await decks(p2)).toEqual(["Civil Defence Issue", "Night Shift", "Civil Defence Issue"]);
    const mine = await hook(p2, async (h) => (await h.profile.state()).cards);
    expect(mine.filter((c) => c.source === "starter").map((c) => c.instanceId)).toEqual(cards);
    expect(mine.filter((c) => c.source === "crate").map((c) => c.cardId)).toEqual(opened.map((c) => c.cardId));
    await expect(p2.locator("#pa-display")).toHaveValue("Night_Owl");
    await expect(p2.locator("#pa-sessions li")).toHaveCount(2);
  } finally {
    await other.close();
    await stopServer(server);
  }
});

/** A merge test's setup: an account registered as Night_Owl in `page`, and
 *  a guest in a second browser of `browser` holding the same passkey. */
async function accountAndGuest(page: Page, browser: Browser, local: string, requests: Request[], handled: Set<Request>) {
  const first = await authenticator(page);
  await openApp(page);
  await hook(page, (h) => h.profile.openScreen("progress"));
  await page.locator("#pa-name").fill("Night_Owl");
  await page.locator("#pa-create").click();
  await expect(page.locator("#pa-display")).toHaveValue("Night_Owl");
  const other = await browser.newContext();
  await other.route((u) => !isLocal(u.href, local), (r) => (handled.add(r.request()), r.abort("internetdisconnected")));
  other.on("request", (r) => requests.push(r));
  const p2 = await other.newPage();
  const second = await authenticator(p2);
  const { credentials } = await first.cdp.send("WebAuthn.getCredentials", { authenticatorId: first.authenticatorId });
  await second.cdp.send("WebAuthn.addCredential", { authenticatorId: second.authenticatorId, credential: credentials[0] });
  await openApp(p2);
  return { other, p2 };
}

/** Call profile method `method` under `token` on the server at `baseURL`. */
async function rpc(baseURL: string, token: string, method: string, ...args: unknown[]) {
  const r = await fetch(`${baseURL}/api/rpc/${method}`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: JSON.stringify(args) });
  return { status: r.status, body: await r.json() };
}

/** A first blood in match `matchId` (a ticket, unless that match already
 *  had one), then a crate opened: cards beyond the starter deck. */
async function openACrate(baseURL: string, token: string, matchId: string): Promise<CardInstance[]> {
  await rpc(baseURL, token, "recordDailyEvent", { kind: "first_blood", matchId, wave: 1, city: "Paris", district: "Le Marais", tier: "recruit", populationSaved: 0 });
  const opened = await rpc(baseURL, token, "openCrate");
  expect(opened.status).toBe(200);
  return opened.body.cards;
}

test("a guest with a played match signs in to an account and merges: the match and its cards are the account's, not tradeable", async ({ page, browser, browserName, baseURL, local, requests, handled }) => {
  test.skip(browserName !== "chromium", "Playwright's virtual authenticator is Chromium's (CDP WebAuthn)");
  test.setTimeout(OPEN_LEVEL_MS + 60_000);
  const db = join(mkdtempSync(join(tmpdir(), "zt-server-e2e-")), "zt.sqlite");
  const server = await startServer(baseURL!, db);
  let other: BrowserContext | undefined;
  try {
    const setup = await accountAndGuest(page, browser, local, requests, handled);
    other = setup.other;
    const p2 = setup.p2;
    // The guest plays a match on the Marais, claimed and paid, then opens a crate.
    await p2.getByRole("button", { name: "Paris — Le Marais" }).click();
    await expect.poll(() => hook(p2, (h) => (h.phase === "prep" && h.profile.match?.live ? h.hand.length : 0)), { timeout: LOAD_WAIT_MS }).toBe(5);
    const matchId = (await hook(p2, (h) => h.profile.match))!.matchId;
    expect(await hook(p2, (h) => h.startWave())).toBeNull();
    expect(await hook(p2, (h) => h.profile.fastForwardClear())).toMatchObject({ paid: true });
    const guest = await token(p2);
    const cards = await openACrate(baseURL!, guest, matchId);
    expect(cards.every((c) => c.tradeable)).toBe(true);

    // Back on the map screen, the guest signs in: asked first, it merges.
    await openApp(p2);
    await hook(p2, (h) => h.profile.openScreen("progress"));
    await p2.locator("#pa-sign-in").click();
    await expect(p2.locator("#pa-merge")).toContainText("Merge this guest's progress into Night_Owl? Its cards, decks, crates, matches and map coverage move to Night_Owl, and the guest is closed.");
    expect(await token(p2)).toBe(guest);
    await p2.locator("#pa-merge-yes").click();
    await expect.poll(() => token(p2)).not.toBe(guest);
    await hook(p2, (h) => h.profile.settle());
    await expect(p2.locator("#pa-display")).toHaveValue("Night_Owl");
    expect(await hookWith(p2, (h, id) => h.profile.getMatch(id), matchId)).not.toBeNull();
    const merged = (await hook(p2, async (h) => (await h.profile.state()).cards)).filter((c) => c.source === "crate");
    expect(merged.map((c) => c.cardId)).toEqual(cards.map((c) => c.cardId));
    expect(merged.every((c) => !c.tradeable)).toBe(true);
    // The guest is closed: its recovery code no longer opens anything.
    expect((await rpc(baseURL!, guest, "info")).status).toBe(401);
  } finally {
    await other?.close();
    await stopServer(server);
  }
});

test("a registered player deletes its account after a warning and its typed display name, signing in again when its session is old; the browser starts a fresh guest", async ({ page, browserName, baseURL }) => {
  test.skip(browserName !== "chromium", "Playwright's virtual authenticator is Chromium's (CDP WebAuthn)");
  const db = join(mkdtempSync(join(tmpdir(), "zt-server-e2e-")), "zt.sqlite");
  const server = await startServer(baseURL!, db);
  const status = (t: string) => fetch(`${baseURL}/api/me`, { headers: { Authorization: `Bearer ${t}` } }).then((r) => r.status);
  try {
    await authenticator(page);
    await openApp(page);
    await saveDeck(page, "Night Shift");
    await hook(page, (h) => h.profile.openScreen("progress"));
    await page.locator("#pa-name").fill("Night_Owl");
    await page.locator("#pa-create").click();
    await hook(page, (h) => h.profile.settle());
    await expect(page.locator("#pa-display")).toHaveValue("Night_Owl");
    const registered = await token(page);
    // This browser's session is an hour old: deleting needs a new sign-in.
    const rw = new DatabaseSync(db);
    rw.prepare(`UPDATE "session" SET createdAt = ?`).run(new Date(Date.now() - 3_600_000).toISOString());
    rw.close();
    // The dialogs' answers, in order: a string accepts (a prompt's text), false dismisses.
    const dialogs: string[] = [];
    let answers: (string | false)[] = [];
    page.on("dialog", (d) => {
      dialogs.push(d.message());
      const a = answers.shift() ?? false;
      void (a === false ? d.dismiss() : d.accept(a));
    });
    const users = () => (new DatabaseSync(db, { readOnly: true }).prepare(`SELECT username FROM "user"`).all() as { username: string | null }[]).map((u) => u.username);

    // The warning turned down, then a wrong name: nothing is deleted.
    answers = [false];
    await page.locator("#pa-delete").click();
    await hook(page, (h) => h.profile.settle());
    expect(dialogs).toEqual([expect.stringContaining("can't be undone")]);
    answers = ["", "night_owl"];
    await page.locator("#pa-delete").click();
    await hook(page, (h) => h.profile.settle());
    expect(dialogs[2]).toContain("type your display name: Night_Owl");
    await expect(page.locator("#pa-status")).toHaveText("That is not your display name: the account was not deleted.");
    expect(await status(registered)).toBe(200);

    // Confirmed: refused as too old, signed in again with the passkey, deleted.
    answers = ["", "Night_Owl"];
    await page.locator("#pa-delete").click();
    await hook(page, (h) => h.profile.settle());
    await expect.poll(() => token(page)).not.toBe(registered);
    expect(await status(registered)).toBe(401);
    expect(await status(await token(page))).toBe(200);
    await expect(page.locator("#pa-code")).toHaveValue(await token(page));
    expect(await decks(page)).toEqual(["Civil Defence Issue"]);
    expect(users()).toEqual([null]); // only the fresh guest
  } finally {
    await stopServer(server);
  }
});

test("a registered player with a password signs in again with it to delete its account when its session is old", async ({ page, baseURL }) => {
  const db = join(mkdtempSync(join(tmpdir(), "zt-server-e2e-")), "zt.sqlite");
  const server = await startServer(baseURL!, db);
  const status = (t: string) => fetch(`${baseURL}/api/me`, { headers: { Authorization: `Bearer ${t}` } }).then((r) => r.status);
  try {
    await openApp(page);
    await hook(page, (h) => h.profile.openScreen("progress"));
    await page.locator("#pa-name").fill("Night_Owl");
    await page.locator("#pa-email").fill("owl@example.com");
    await page.locator("#pa-password").fill("ten chars!");
    await page.locator("#pa-create-password").click();
    await hook(page, (h) => h.profile.settle());
    await expect(page.locator("#pa-display")).toHaveValue("Night_Owl");
    const registered = await token(page);
    const rw = new DatabaseSync(db);
    rw.prepare(`UPDATE "session" SET createdAt = ?`).run(new Date(Date.now() - 3_600_000).toISOString());
    rw.close();
    // The warning accepted, then the display name typed.
    page.on("dialog", (d) => void d.accept("Night_Owl"));

    // A wrong password: refused, nothing deleted.
    await page.locator("#pa-delete-password").fill("wrong password");
    await page.locator("#pa-delete").click();
    await hook(page, (h) => h.profile.settle());
    await expect(page.locator("#pa-status")).toHaveText("Wrong email or password.");
    expect(await status(registered)).toBe(200);

    // The right one: a new session, under which the account is deleted.
    await page.locator("#pa-delete-password").fill("ten chars!");
    await page.locator("#pa-delete").click();
    await hook(page, (h) => h.profile.settle());
    await expect.poll(() => token(page)).not.toBe(registered);
    expect(await status(registered)).toBe(401);
    await expect(page.locator("#pa-code")).toHaveValue(await token(page));
    const left = new DatabaseSync(db, { readOnly: true });
    expect(left.prepare(`SELECT username FROM "user"`).all()).toEqual([{ username: null }]); // only the fresh guest
    expect(left.prepare(`SELECT count(*) AS n FROM "account"`).get()).toEqual({ n: 0 });
    left.close();
  } finally {
    await stopServer(server);
  }
});

test("a player with a password turns on an authenticator app with a code of its setup secret, signs out, and signs in with its password and a code", async ({ page, baseURL }) => {
  const db = join(mkdtempSync(join(tmpdir(), "zt-server-e2e-")), "zt.sqlite");
  const server = await startServer(baseURL!, db, { AUTH_SECRET: "zt-e2e-auth-secret" });
  try {
    await openApp(page);
    await hook(page, (h) => h.profile.openScreen("progress"));
    await page.locator("#pa-name").fill("Night_Owl");
    await page.locator("#pa-email").fill("owl@example.com");
    await page.locator("#pa-password").fill("ten chars!");
    await page.locator("#pa-create-password").click();
    await expect(page.locator("#pa-display")).toHaveValue("Night_Owl");

    // Set up: the otpauth URI as a QR code and a link, the secret as text; a first code turns it on.
    await page.locator("#pa-totp-setup").click();
    await expect(page.locator("#pa-totp-secret")).toHaveValue(/^[A-Z2-7]{32}$/);
    const secret = await page.locator("#pa-totp-secret").inputValue();
    const uri = `otpauth://totp/Zombie%20TD:Night_Owl?secret=${secret}&issuer=Zombie%20TD`;
    await expect(page.locator("#pa-totp-uri")).toHaveAttribute("href", uri);
    await expect(page.locator("#pa-totp-qr")).toBeVisible();
    await expect(page.locator("#pa-totp-qr")).toHaveAttribute("src", `data:image/svg+xml,${encodeURIComponent(renderSVG(uri))}`);
    expect(await page.locator("#pa-totp-qr").evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0)).toBe(true);
    await page.locator("#pa-totp-code").fill(totp(secret, Date.now()));
    await page.locator("#pa-totp-enable").click();
    await expect(page.locator("#pa-totp-backup")).toBeVisible();
    expect((await page.locator("#pa-totp-backup").inputValue()).split("\n")).toHaveLength(10);
    await page.locator("#pa-totp-done").click();
    await expect(page.locator("#pa-totp-disable")).toBeVisible();

    // Signed out, the password alone is not enough: the code is asked for.
    page.on("dialog", (d) => void d.accept());
    const registered = await token(page);
    await page.locator("#pa-sign-out").click();
    await expect.poll(() => token(page)).not.toBe(registered);
    await page.locator("#pa-login-email").fill("owl@example.com");
    await page.locator("#pa-login-password").fill("ten chars!");
    await expect(page.locator("#pa-login-otp")).toBeHidden();
    await page.locator("#pa-login").click();
    await expect(page.locator("#pa-login-otp")).toBeVisible();
    await expect(page.locator("#pa-status")).toHaveText("Type the 6-digit code of your authenticator app, or a backup code, then sign in again.");
    await page.locator("#pa-login-otp").fill(totp(secret, Date.now()));
    await page.locator("#pa-login").click();
    await expect(page.locator("#pa-display")).toHaveValue("Night_Owl");
    await expect(page.locator("#pa-totp-disable")).toBeVisible();
  } finally {
    await stopServer(server);
  }
});

test("a guest with progress signs in to an account and keeps apart: its recovery code is shown, then the browser switches and the guest is intact", async ({ page, browser, browserName, baseURL, local, requests, handled }) => {
  test.skip(browserName !== "chromium", "Playwright's virtual authenticator is Chromium's (CDP WebAuthn)");
  const db = join(mkdtempSync(join(tmpdir(), "zt-server-e2e-")), "zt.sqlite");
  const server = await startServer(baseURL!, db);
  let other: BrowserContext | undefined;
  try {
    const setup = await accountAndGuest(page, browser, local, requests, handled);
    other = setup.other;
    const p2 = setup.p2;
    // Progress without a match: a card beyond the starter deck.
    const guest = await token(p2);
    const cards = await openACrate(baseURL!, guest, "e2e-first-blood");
    await hook(p2, (h) => h.profile.openScreen("progress"));
    await p2.locator("#pa-sign-in").click();
    await expect(p2.locator("#pa-merge")).toContainText("into Night_Owl?");
    await p2.locator("#pa-keep-apart").click();
    await expect(p2.locator("#pa-keep-code")).toHaveValue(guest);
    expect(await token(p2)).toBe(guest);
    await p2.locator("#pa-keep-go").click();
    await expect.poll(() => token(p2)).not.toBe(guest);
    await hook(p2, (h) => h.profile.settle());
    await expect(p2.locator("#pa-display")).toHaveValue("Night_Owl");
    expect((await hook(p2, async (h) => (await h.profile.state()).cards)).filter((c) => c.source === "crate")).toEqual([]);
    // The guest is as it was, on its recovery code.
    const kept = await rpc(baseURL!, guest, "listCards");
    expect(kept.status).toBe(200);
    expect(kept.body.filter((c: CardInstance) => c.source === "crate")).toEqual(cards);
  } finally {
    await other?.close();
    await stopServer(server);
  }
});

test("Continue with Google registers a guest with its progress; in another browser a guest with progress signs in to that user and merges", async ({ page, browser, baseURL, local, requests, handled }) => {
  // Google's token endpoint, faked: each code answers once, with an ID token
  // for the client, if the PKCE verifier matches its sign-in's challenge.
  const codes = new Map<string, string>();
  const claims = { iss: "https://accounts.google.com", aud: "zt-e2e", sub: "e2e-1", email: "jane@example.com", email_verified: true, name: "Jane Doe" };
  const tokens = http.createServer(async (req, res) => {
    let body = "";
    for await (const c of req) body += c;
    const p = new URLSearchParams(body);
    const ok = codes.get(p.get("code") ?? "") === createHash("sha256").update(p.get("code_verifier") ?? "").digest("base64url") && p.get("client_secret") === "zt-secret";
    codes.delete(p.get("code") ?? "");
    const enc = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
    res.writeHead(ok ? 200 : 400, { "Content-Type": "application/json" });
    res.end(JSON.stringify(ok ? { id_token: `${enc({ alg: "RS256" })}.${enc(claims)}.c2ln` } : { error: "invalid_grant" }));
  });
  await new Promise<void>((ok) => tokens.listen(0, "127.0.0.1", ok));
  const tokenUrl = `http://127.0.0.1:${(tokens.address() as AddressInfo).port}/token`;
  const db = join(mkdtempSync(join(tmpdir(), "zt-server-e2e-")), "zt.sqlite");
  const server = await startServer(baseURL!, db, { GOOGLE_CLIENT_ID: "zt-e2e", GOOGLE_CLIENT_SECRET: "zt-secret", GOOGLE_TOKEN_URL: tokenUrl });
  const other = await browser.newContext();
  /** Google's sign-in page, faked: the player picks the account, and Google sends the browser back with a code. */
  const google = (ctx: BrowserContext) =>
    ctx.route(/^https:\/\/accounts\.google\.com\//, (r) => {
      handled.add(r.request());
      const u = new URL(r.request().url());
      const code = `4/${Math.random().toString(36).slice(2)}`;
      codes.set(code, u.searchParams.get("code_challenge")!);
      const back = `${u.searchParams.get("redirect_uri")}?${new URLSearchParams({ state: u.searchParams.get("state")!, code, scope: "openid email profile" })}`;
      return r.fulfill({ status: 200, contentType: "text/html", body: `<script>location.replace(${JSON.stringify(back)})</script>` });
    });
  /** Click "Continue with Google" and wait for the game to read the outcome.
   *  Google's page and the callback each replaced themselves: the history
   *  gains one entry, the game's page, so no code or state stays in it. */
  const continueWithGoogle = async (p: Page) => {
    const entries = await p.evaluate(() => history.length);
    await p.locator("#pa-google").click();
    await p.waitForURL(`${baseURL}/`);
    expect(await p.evaluate(() => history.length)).toBe(entries + 1);
    await expect.poll(() => p.evaluate(() => localStorage.getItem("ztd.google"))).toBeNull();
  };
  try {
    // The first browser: a guest with a saved deck continues with Google.
    await google(page.context());
    await openApp(page);
    await saveDeck(page, "Night Shift");
    const guest = await token(page);
    await hook(page, (h) => h.profile.openScreen("progress"));
    await continueWithGoogle(page);
    expect(await token(page)).toBe(guest);
    await openApp(page);
    expect(await decks(page)).toEqual(["Civil Defence Issue", "Night Shift"]);
    await hook(page, (h) => h.profile.openScreen("progress"));
    await expect(page.locator("#pa-display")).toHaveValue("Jane_Doe");
    await expect(page.locator("#pa-google-status")).toHaveText("Google signs you in to this account.");
    await expect(page.locator("#pa-code")).toHaveCount(0);
    // Google is its only way in: unlinking it is refused.
    page.on("dialog", (d) => void d.accept());
    await page.locator("#pa-unlink-google").click();
    await hook(page, (h) => h.profile.settle());
    await expect(page.locator("#pa-status")).toContainText("last way to sign in");

    // The second browser: a guest with progress (a card beyond the starter
    // deck) continues with the same Google account: back on the game, the
    // Account section asks Merge or Keep apart, as for a passkey.
    await other.route((u) => !isLocal(u.href, local), (r) => (handled.add(r.request()), r.abort("internetdisconnected")));
    await google(other);
    other.on("request", (r) => requests.push(r));
    const p2 = await other.newPage();
    await openApp(p2);
    const own = await token(p2);
    const cards = await openACrate(baseURL!, own, "e2e-first-blood");
    await hook(p2, (h) => h.profile.openScreen("progress"));
    await continueWithGoogle(p2);
    await expect(p2.locator("#pa-merge")).toContainText("into Jane_Doe?");
    expect(await token(p2)).toBe(own);
    await p2.locator("#pa-merge-yes").click();
    await expect.poll(() => token(p2)).not.toBe(own);
    const signedIn = await token(p2);
    await expect(p2.locator("#pa-display")).toHaveValue("Jane_Doe");
    await openApp(p2);
    await hook(p2, (h) => h.profile.openScreen("progress"));
    await expect(p2.locator("#pa-display")).toHaveValue("Jane_Doe");
    await expect(p2.locator("#pa-sessions li")).toHaveCount(2);
    expect(await decks(p2)).toEqual(["Civil Defence Issue", "Night Shift", "Civil Defence Issue"]);
    const merged = (await hook(p2, async (h) => (await h.profile.state()).cards)).filter((c) => c.source === "crate");
    expect(merged.map((c) => c.cardId)).toEqual(cards.map((c) => c.cardId));
    // The guest is gone, its recovery code with it.
    expect((await fetch(`${baseURL}/api/me`, { headers: { Authorization: `Bearer ${own}` } })).status).toBe(401);

    // No session token in a request's URL; no token, code or state in the server's output.
    const callbacks = requests.filter((r: Request) => r.url().includes("/api/auth/google/callback")).map((r) => new URL(r.url()).searchParams);
    expect(callbacks).toHaveLength(2);
    const secrets = [guest, own, signedIn, ...callbacks.flatMap((q) => [q.get("code")!, q.get("state")!])];
    expect(requests.map((r) => r.url()).filter((u) => [guest, own, signedIn].some((t) => u.includes(t)))).toEqual([]);
    expect(secrets.filter((x) => serverLog.includes(x))).toEqual([]);
  } finally {
    await other.close();
    await stopServer(server);
    tokens.close();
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
    const issued = new DatabaseSync(db, { readOnly: true }).prepare("SELECT seed, deck, multiplier FROM issued_matches WHERE id = ?").get(matchId) as
      | { seed: string; deck: string; multiplier: number }
      | undefined;
    expect(issued).toBeDefined();
    await expect(page.locator("#seed")).toHaveValue(issued!.seed);

    expect(await hook(page, (h) => h.startWave())).toBeNull();
    expect(await hook(page, (h) => h.profile.fastForwardClear())).toMatchObject({ paid: true });
    const record = (await hookWith(page, (h, id) => h.profile.getMatch(id), matchId))!.runRecord as { setup: { seed: string; deck: string[]; population_multiplier: number } };
    // The record writes the f32 multiplier at its shortest ("0.3"); the server keeps it widened to a double.
    expect({ ...record.setup, population_multiplier: Math.fround(record.setup.population_multiplier) }).toEqual({ seed: issued!.seed, deck: JSON.parse(issued!.deck), population_multiplier: issued!.multiplier });
    expect(await hookWith(page, (h, id) => h.profile.claimAgain(id), matchId)).toMatchObject({ paid: false });
  } finally {
    await stopServer(server);
  }
});

test("a played match is verified by the server and paid from its replay; a tampered record is refused", async ({ page, baseURL }) => {
  test.setTimeout(2 * OPEN_LEVEL_MS + 120_000);
  const db = join(mkdtempSync(join(tmpdir(), "zt-server-e2e-")), "zt.sqlite");
  // Seed 12 and the starter deck: the golden record's first plays win wave 1.
  const server = await startServer(baseURL!, db, { ZT_MATCH_SEED: "12" });
  // Claims wait here until released, so the "verifying" panel can be seen;
  // `tamper` rewrites the record sent.
  let release: () => void = () => {};
  let gate = Promise.resolve();
  const hold = () => (gate = new Promise<void>((ok) => (release = ok)));
  let tamper: ((r: { setup: { seed: string } }) => void) | null = null;
  await page.route("**/api/matches/*/claim", async (route) => {
    await gate;
    const body = route.request().postDataJSON();
    tamper?.(body.runRecord);
    await route.continue({ postData: JSON.stringify(body) });
  });
  const play = async () => {
    await page.getByRole("button", { name: "Paris — Le Marais" }).click();
    await expect.poll(() => hook(page, (h) => (h.phase === "prep" && h.profile.match?.live ? h.hand.length : 0)), { timeout: LOAD_WAIT_MS }).toBe(5);
    return (await hook(page, (h) => h.profile.match))!.matchId;
  };
  try {
    await openApp(page);
    hold();
    const matchId = await play();
    for (const a of golden.actions.slice(0, 6)) expect(await hookWith(page, (h, act) => h.act(act as never), a.action)).toBeNull();
    expect(await hook(page, (h) => h.act({ type: "start_wave" }))).toBeNull();
    await hook(page, (h) => h.speed(0));
    await expect.poll(() => hook(page, (h) => h.phase), { timeout: 120_000 }).toBe("wave_won");
    // On to wave 2's prep (the result panel closes), then leave: abandoned after wave 1 won.
    expect(await hook(page, (h) => h.act({ type: "next_wave" }))).toBeNull();
    await expect(page.locator("#result")).toBeHidden();
    await openMenu(page);
    await page.locator("#back").click();
    await expect(page.locator("#payout")).toContainText("Verifying the run on the server");
    release();
    await expect(page.locator("#payout .po-total")).toHaveText("+1 resupply ticket");
    const [claim] = await hook(page, async (h) => (await h.profile.settle(), h.profile.claims()));
    expect(claim).toMatchObject({ matchId, paid: true, total: 1 });
    // Paid from the replay: wave 1 won, its civilians, by the payout rules.
    const stored = (await hookWith(page, (h, id) => h.profile.getMatch(id), matchId))!;
    expect(stored.summary).toMatchObject({ wavesWon: 1, furthestWave: 2, savedPerWave: [754], retries: 0 });
    const t = rewards.payout;
    const civilians = Math.min(t.max_civilian_tickets, Math.floor(754 / t.civilians_per_ticket));
    expect(stored.payout).toEqual({ waveTickets: t.furthest_wave_tickets[1], clearedTickets: 0, civilianTickets: civilians, noRetryBonus: 0, total: t.furthest_wave_tickets[1] + civilians });
    const run = new DatabaseSync(db, { readOnly: true }).prepare("SELECT verdict, summary FROM runs WHERE match_id = ?").get(matchId) as { verdict: string; summary: string };
    expect(run.verdict).toBe("ok");
    expect(JSON.parse(run.summary)).toMatchObject({ waves_won: 1, waves: [{ wave: 1, won: true, end_civilians: 754 }] });

    // A record whose seed is not the issued one: refused, nothing paid.
    await page.locator("#payout-close").click();
    const tickets = await hook(page, async (h) => (await h.profile.state()).tickets);
    tamper = (r) => (r.setup.seed = "13");
    hold();
    const second = await play();
    expect(await hook(page, (h) => h.act({ type: "start_wave" }))).toBeNull();
    await expect.poll(() => hook(page, (h) => h.status?.phase)).toBe("running");
    await openMenu(page);
    await page.locator("#back").click();
    await expect(page.locator("#payout")).toContainText("Verifying the run on the server");
    release();
    await expect(page.locator("#payout")).toContainText("Run not verified");
    await expect(page.locator("#payout .po-refused")).toContainText("could not verify this run, so it pays nothing");
    expect(await hook(page, async (h) => (await h.profile.settle(), (await h.profile.state()).tickets))).toBe(tickets);
    expect(await hookWith(page, (h, id) => h.profile.getMatch(id), second)).toBeNull();
    const refused = new DatabaseSync(db, { readOnly: true }).prepare("SELECT verdict FROM runs WHERE match_id = ?").get(second) as { verdict: string };
    expect(JSON.parse(refused.verdict)).toMatchObject({ error: "unexpected", what: "seed" });
  } finally {
    await stopServer(server);
  }
});

test("a place one player downloaded is played by another account, with an empty local cache, without any Overpass request", async ({ page, browser, baseURL, local, requests, handled, routeExternal }) => {
  test.setTimeout(2 * OPEN_LEVEL_MS + 60_000);
  const db = join(mkdtempSync(join(tmpdir(), "zt-server-e2e-")), "zt.sqlite");
  const server = await startServer(baseURL!, db);
  const other = await browser.newContext();
  const place = { lat: 48.858, lon: 2.358, name: "Marais (fixture)" };
  /** Open the place picked on the map ("Start here"): wave 1's prep of an issued match. */
  const playPlace = async (p: Page) => {
    await openApp(p);
    await p.evaluate((pl) => localStorage.setItem("ztd.lastPlace", JSON.stringify(pl)), place);
    await openApp(p);
    await expect(p.locator("#pick-name")).toHaveText(place.name);
    await p.locator("#go").click();
    await expect.poll(() => hook(p, (h) => (h.phase === "prep" && h.profile.match ? h.hand.length : 0)), { timeout: LOAD_WAIT_MS }).toBe(5);
    // The whole map, waves 3–8 included.
    await expect.poll(() => hook(p, (h) => h.map!.ready.every((r) => r)), { timeout: LOAD_WAIT_MS }).toBe(true);
    return hook(p, (h) => h.map!);
  };
  const stored = () => (new DatabaseSync(db, { readOnly: true }).prepare("SELECT COUNT(*) AS n FROM current_blocks").get() as { n: number }).n;
  try {
    // The first player downloads every block from Overpass and uploads it.
    const ov = fixtureOverpass();
    await ov.install(routeExternal);
    const first = await playPlace(page);
    const blocks = first.waveBlocks.flat().length;
    expect(first.stats).toMatchObject({ serverHits: 0, fetched: blocks });
    await expect.poll(stored, { timeout: 30_000 }).toBe(blocks);

    // Another account in another browser: no local cache, and every Overpass request counted.
    let overpass = 0;
    await other.route((u) => !isLocal(u.href, local), (r) => (handled.add(r.request()), OVERPASS.test(r.request().url()) && overpass++, r.abort("internetdisconnected")));
    other.on("request", (r) => requests.push(r));
    const p2 = await other.newPage();
    const second = await playPlace(p2);
    expect(await p2.evaluate(() => localStorage.getItem("ztd.token"))).not.toBe(await page.evaluate(() => localStorage.getItem("ztd.token")));
    expect(second.stats).toMatchObject({ queries: 0, cacheHits: 0, serverHits: blocks, fetched: 0 });
    expect(overpass).toBe(0);
    expect(second.waveBlocks).toEqual(first.waveBlocks);
  } finally {
    await other.close();
    await stopServer(server);
  }
});

test("a streamed run is replayed on the server's blocks: the ones it lacks at the claim are uploaded from the local cache, and the claim pays", async ({ page, baseURL, routeExternal }) => {
  test.setTimeout(OPEN_LEVEL_MS + 60_000);
  const db = join(mkdtempSync(join(tmpdir(), "zt-server-e2e-")), "zt.sqlite");
  const server = await startServer(baseURL!, db);
  const place = { lat: 48.858, lon: 2.358, name: "Marais (fixture)" };
  // Every claim's answer, and the uploads: refused until a claim was answered.
  const claims: { status: number; code?: string }[] = [];
  let refusedUploads = 0;
  await page.route("**/api/matches/*/claim", async (route) => {
    const res = await route.fetch();
    claims.push({ status: res.status(), code: ((await res.json()) as { code?: string }).code });
    await route.fulfill({ response: res });
  });
  await page.route("**/api/blocks", (route) => (claims.length ? route.continue() : (refusedUploads++, route.fulfill({ status: 500, json: { error: "down" } }))));
  try {
    await fixtureOverpass().install(routeExternal);
    await openApp(page);
    await page.evaluate((pl) => localStorage.setItem("ztd.lastPlace", JSON.stringify(pl)), place);
    await openApp(page);
    await page.locator("#go").click();
    await expect.poll(() => hook(page, (h) => (h.phase === "prep" && h.profile.match?.live ? h.hand.length : 0)), { timeout: LOAD_WAIT_MS }).toBe(5);
    await expect.poll(() => refusedUploads, { timeout: 30_000 }).toBeGreaterThan(0);
    const matchId = (await hook(page, (h) => h.profile.match))!.matchId;
    expect(await hook(page, (h) => h.act({ type: "start_wave" }))).toBeNull();
    // Leave mid-wave: the run is claimed with the server lacking its blocks.
    await openMenu(page);
    await page.locator("#back").click();
    await expect.poll(() => claims.length, { timeout: 60_000 }).toBe(2);
    expect(claims).toEqual([{ status: 400, code: "unknown_block" }, { status: 200 }]);
    const [claim] = await hook(page, async (h) => (await h.profile.settle(), h.profile.claims()));
    expect(claim).toMatchObject({ matchId, paid: true });
    const run = new DatabaseSync(db, { readOnly: true }).prepare("SELECT verdict, blocks, record FROM runs WHERE match_id = ?").get(matchId) as { verdict: string; blocks: string; record: string };
    expect(run.verdict).toBe("ok");
    expect((JSON.parse(run.blocks) as { id: number }[]).map((b) => b.id)).toEqual(JSON.parse(run.record).map.blocks);
  } finally {
    await stopServer(server);
  }
});
