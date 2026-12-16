// The production server: serves the built game (web/dist) with the
// cross-origin isolation headers the simulation worker needs, and the JSON
// API under /api/ (/api/health, and the profile API of api.ts on the SQLite
// database of db.ts). Node built-ins only; it imports the profile code of
// src/profile, so it is bundled (`npm run build:server`, to
// server-dist/main.js) and run from web/: `node server-dist/main.js`.
// PORT (default 8080), DIST_DIR (default ../dist) and DB_PATH (default
// ../zombie-td.sqlite) configure it; with BACKUP_DIR it backs the database
// up there every night (backup.ts). GOOGLE_CLIENT_ID and
// GOOGLE_CLIENT_SECRET turn on sign-in with Google (GOOGLE_TOKEN_URL, for
// tests, replaces Google's token endpoint: https, or http on a loopback
// host). AUTH_SECRET turns on authenticator codes on password sign-in:
// their secrets are sealed under it, so it must never change once in use.
// ZT_MATCH_SEED fixes every issued
// match's seed, for the production e2e test only. Every request writes one
// JSON line to stdout (see createServer).
import { createReadStream, statSync } from "node:fs";
import http from "node:http";
import { extname, join, resolve, sep } from "node:path";
import { pipeline } from "node:stream";
import { fileURLToPath } from "node:url";
import { isMainThread } from "node:worker_threads";
import { accountOfRequest, handleApi, json, type ApiOptions } from "./api";
import { startBackups } from "./backup";
import { openDb } from "./db";

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".wasm": "application/wasm",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".map": "application/json",
};

// Vite puts every hashed file under /assets/: cached for a year. The rest
// (index.html) is revalidated on every load, so a deploy shows at once.
const LONG_CACHE = "public, max-age=31536000, immutable";

function sendFile(req: http.IncomingMessage, res: http.ServerResponse, file: string, size: number, cache: string) {
  res.writeHead(200, { "Content-Type": TYPES[extname(file)] ?? "application/octet-stream", "Content-Length": size, "Cache-Control": cache });
  if (req.method === "HEAD") res.end();
  // pipeline, not pipe: a client that aborts or a failed read destroys both
  // streams, so the file is closed and the error never goes unhandled.
  else pipeline(createReadStream(file), res, () => {});
}

function fileSize(file: string): number | null {
  const s = statSync(file, { throwIfNoEntry: false });
  return s?.isFile() ? s.size : null;
}

/// Sign in with Google's options from the environment, or undefined without
/// GOOGLE_CLIENT_ID. Throws on a GOOGLE_TOKEN_URL that is not https, unless
/// on a loopback host (a test's fake): the ID token is read unsigned because
/// it comes over TLS from the token endpoint (DECISIONS.md).
export function googleFromEnv(env: NodeJS.ProcessEnv): ApiOptions["google"] {
  const { GOOGLE_CLIENT_ID: clientId, GOOGLE_CLIENT_SECRET: clientSecret = "", GOOGLE_TOKEN_URL: tokenUrl } = env;
  if (!clientId) return undefined;
  if (tokenUrl !== undefined) {
    const u = URL.parse(tokenUrl);
    const loopback = u !== null && /^(localhost|127(\.\d{1,3}){3}|\[::1\])$/.test(u.hostname);
    if (u === null || !(u.protocol === "https:" || (u.protocol === "http:" && loopback))) throw new Error(`GOOGLE_TOKEN_URL must be https (or http on a loopback host): ${tokenUrl}`);
  }
  return { clientId, clientSecret, tokenUrl };
}

export function createServer(dist: string, api: ApiOptions): http.Server {
  const root = resolve(dist);
  const index = join(root, "index.html");
  const assets = join(root, "assets") + sep;
  const log = api.log ?? console.log;
  return http.createServer((req, res) => {
    // Every response: the page must be cross-origin isolated (SharedArrayBuffer).
    res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
    res.setHeader("Cross-Origin-Embedder-Policy", "require-corp");
    // Not `new URL`: it throws on a path like "//[x", which would take the
    // whole process down from one request.
    const path = (req.url ?? "/").split("?")[0];
    // One JSON line per request, when it is answered: never a header, a
    // query or a body (tokens, run records).
    const time = new Date().toISOString();
    const start = performance.now();
    res.on("close", () => log(JSON.stringify({ time, route: `${req.method} ${path}`, status: res.statusCode, durationMs: Math.round(performance.now() - start), account: accountOfRequest.get(req) })));
    const read = req.method === "GET" || req.method === "HEAD";
    if (path === "/api/health" && read) return json(res, 200, { ok: true });
    if (path.startsWith("/api/")) {
      handleApi(api, req, res, path).then(
        (handled) => handled || json(res, 404, { error: "not found" }),
        (e) => {
          console.error("api: request failed", e);
          if (!res.headersSent) json(res, 500, { error: "internal error" });
          else res.destroy();
        },
      );
      return;
    }
    if (!read) {
      res.writeHead(405, { Allow: "GET, HEAD" });
      return res.end();
    }
    // Whatever the request target (absolute-form "http://x/..", encoded
    // "..", a NUL, bad percent-encoding), the file is resolved and must lie
    // strictly inside the site; anything else is the game's page.
    let file = index;
    try {
      if (path.startsWith("/")) file = resolve(root, "." + decodeURIComponent(path));
    } catch {}
    if (!file.startsWith(root + sep) || file.includes("\0")) file = index;
    const size = fileSize(file);
    if (size !== null && file !== index) return sendFile(req, res, file, size, file.startsWith(assets) ? LONG_CACHE : "no-cache");
    // A missing hashed asset (a page from an older deploy) is a 404, never
    // the HTML in its place; any other unknown path is the game's page.
    if (file.startsWith(assets)) return json(res, 404, { error: "not found" });
    sendFile(req, res, index, fileSize(index) ?? 0, "no-cache");
  });
}

// Not in the run verifier's worker, which runs this same bundle (verifier.ts).
if (isMainThread && process.argv[1] === fileURLToPath(import.meta.url)) {
  const dist = process.env.DIST_DIR ?? fileURLToPath(new URL("../dist", import.meta.url));
  const port = Number(process.env.PORT ?? 8080);
  const db = openDb(process.env.DB_PATH ?? fileURLToPath(new URL("../zombie-td.sqlite", import.meta.url)));
  if (process.env.BACKUP_DIR) startBackups(db, process.env.BACKUP_DIR);
  const matchSeed = process.env.ZT_MATCH_SEED;
  createServer(dist, { db, matchSeed: matchSeed ? () => BigInt(matchSeed) : undefined, google: googleFromEnv(process.env), authSecret: process.env.AUTH_SECRET || undefined }).listen(port, () => console.log(`zombie-td: serving ${dist} on port ${port}`));
  // PID 1 in a container: exit on `docker stop` instead of waiting for SIGKILL.
  for (const sig of ["SIGTERM", "SIGINT"]) process.on(sig, () => process.exit(0));
}
