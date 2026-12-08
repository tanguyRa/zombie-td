// The production server (web/server/main.ts) on a temporary built site:
// the cross-origin isolation headers on every response, cache lifetimes,
// the WASM content type, the health route, JSON 404s under /api/ and the
// game's HTML for any other unknown path.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer } from "../../server/main";

let base = "";
let close = () => {};

beforeAll(async () => {
  const dist = mkdtempSync(join(tmpdir(), "zt-dist-"));
  mkdirSync(join(dist, "assets"));
  writeFileSync(join(dist, "index.html"), "<!doctype html><title>game</title>");
  writeFileSync(join(dist, "assets", "main-abc123.js"), "console.log(1);");
  writeFileSync(join(dist, "assets", "sim_wasm_bg-abc123.wasm"), new Uint8Array([0, 97, 115, 109]));
  const server = createServer(dist);
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  close = () => server.close();
});
afterAll(() => close());

function expectIsolated(r: Response) {
  expect(r.headers.get("cross-origin-opener-policy")).toBe("same-origin");
  expect(r.headers.get("cross-origin-embedder-policy")).toBe("require-corp");
}

describe("production server", () => {
  it("serves the game's HTML at / with a short cache lifetime", async () => {
    const r = await fetch(`${base}/`);
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(r.headers.get("cache-control")).toBe("no-cache");
    expectIsolated(r);
    expect(await r.text()).toContain("<title>game</title>");
  });

  it("serves hashed assets with a long cache lifetime", async () => {
    const r = await fetch(`${base}/assets/main-abc123.js`);
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
    expect(r.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expectIsolated(r);
    expect(await r.text()).toBe("console.log(1);");
  });

  it("serves .wasm as application/wasm", async () => {
    const r = await fetch(`${base}/assets/sim_wasm_bg-abc123.wasm`);
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toBe("application/wasm");
    expect(new Uint8Array(await r.arrayBuffer())).toEqual(new Uint8Array([0, 97, 115, 109]));
  });

  it("answers /api/health with 200 and JSON", async () => {
    const r = await fetch(`${base}/api/health`);
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toBe("application/json");
    expectIsolated(r);
    expect(await r.json()).toEqual({ ok: true });
  });

  it("answers an unknown /api/ path with a JSON 404", async () => {
    const r = await fetch(`${base}/api/nope`);
    expect(r.status).toBe(404);
    expect(r.headers.get("content-type")).toBe("application/json");
    expect(await r.json()).toEqual({ error: "not found" });
  });

  it("falls back to the game's HTML for an unknown page path", async () => {
    const r = await fetch(`${base}/some/page`);
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(r.headers.get("cache-control")).toBe("no-cache");
    expect(await r.text()).toContain("<title>game</title>");
  });

  it("answers a missing asset with 404, not the HTML", async () => {
    const r = await fetch(`${base}/assets/gone-123.js`);
    expect(r.status).toBe(404);
  });

  it("never serves a file outside the site", async () => {
    const r = await fetch(`${base}/..%2f..%2fetc%2fpasswd`);
    expect(await r.text()).toContain("<title>game</title>");
  });
});
