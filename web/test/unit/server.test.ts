// The production server (web/server/main.ts) on a temporary built site:
// the cross-origin isolation headers on every response, cache lifetimes,
// the WASM content type, the health route, JSON 404s under /api/ and the
// game's HTML for any other unknown path; and that an aborted download or a
// failed read neither leaks a file descriptor nor brings the server down.
import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import http from "node:http";
import net, { type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { openDb } from "../../server/db";
import { createServer } from "../../server/main";

let base = "";
let close = () => {};

beforeAll(async () => {
  // A file next to the site, which no request may read.
  const site = mkdtempSync(join(tmpdir(), "zt-site-"));
  writeFileSync(join(site, "secret.txt"), "SECRET");
  const dist = join(site, "dist");
  mkdirSync(join(dist, "assets"), { recursive: true });
  writeFileSync(join(dist, "index.html"), "<!doctype html><title>game</title>");
  writeFileSync(join(dist, "assets", "main-abc123.js"), "console.log(1);");
  writeFileSync(join(dist, "assets", "sim_wasm_bg-abc123.wasm"), new Uint8Array([0, 97, 115, 109]));
  writeFileSync(join(dist, "assets", "big-abc123.wasm"), new Uint8Array(16 * 1024 * 1024));
  const server = createServer(dist, { db: openDb(":memory:"), log: () => {} });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  close = () => server.close();
});
afterAll(() => close());

// Sends a raw request line, for targets fetch() would normalise away.
function raw(target: string): Promise<string> {
  const { port } = new URL(base);
  return new Promise<string>((done, fail) => {
    const sock = net.connect(Number(port), "127.0.0.1", () => sock.write(`GET ${target} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`));
    let data = "";
    sock.on("data", (d) => (data += d));
    sock.on("end", () => done(data));
    sock.on("error", fail);
  });
}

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

  it("answers HEAD /api/health like GET, without a body", async () => {
    const r = await fetch(`${base}/api/health`, { method: "HEAD" });
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toBe("application/json");
    expect(await r.text()).toBe("");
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

  it("never serves a file outside the site, whatever the request target", async () => {
    // Raw request lines: fetch() would resolve the ".." before sending.
    const targets = [
      "http://x/../secret.txt",
      `http://x/${"../".repeat(20)}etc/passwd`,
      "/../secret.txt",
      "/%2e%2e/secret.txt",
      "/assets/..%2f..%2fsecret.txt",
      "..%2fsecret.txt",
      "*",
    ];
    for (const target of targets) {
      const reply = await raw(target);
      expect(reply, target).not.toContain("SECRET");
      expect(reply, target).not.toContain("root:");
    }
  });

  it("closes the file when a client aborts a download", async () => {
    const openFds = () => readdirSync("/dev/fd").length;
    const before = openFds();
    for (let i = 0; i < 10; i++) {
      await new Promise<void>((done) => {
        const req = http.get(`${base}/assets/big-abc123.wasm`, { agent: false }, (res) => {
          res.once("data", () => {
            req.destroy();
            done();
          });
        });
        req.on("error", () => {});
      });
    }
    await new Promise((r) => setTimeout(r, 300));
    expect(openFds() - before).toBeLessThan(5);
  });

  it("survives a request path that is not a valid URL", async () => {
    // `new URL` throws on "//[x"; the server must answer, not exit.
    const reply = await raw("//[x");
    expect(reply).toMatch(/^HTTP\/1\.1 200/);
    const r = await fetch(`${base}/api/health`);
    expect(r.status).toBe(200);
  });

  it("survives a file that cannot be read", async () => {
    // A site without index.html (the server started before a build): the
    // page request fails, the server keeps answering.
    const server = createServer(mkdtempSync(join(tmpdir(), "zt-empty-")), { db: openDb(":memory:"), log: () => {} });
    await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
    const empty = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      await fetch(`${empty}/`).then((r) => r.text()).catch(() => {});
      const r = await fetch(`${empty}/api/health`);
      expect(r.status).toBe(200);
    } finally {
      server.close();
    }
  });
});
