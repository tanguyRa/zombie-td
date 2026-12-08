// The production server: serves the built game (web/dist) with the
// cross-origin isolation headers the simulation worker needs, and the JSON
// API under /api/ (for now only /api/health). Node built-ins only; Node runs
// this file as it is (type stripping): `node server/main.ts` from web/.
// PORT (default 8080) and DIST_DIR (default ../dist) configure it.
import { createReadStream, statSync } from "node:fs";
import http from "node:http";
import { extname, join, normalize } from "node:path";
import { pipeline } from "node:stream";
import { fileURLToPath } from "node:url";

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

function json(res: http.ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify(body));
}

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

export function createServer(dist: string): http.Server {
  const index = join(dist, "index.html");
  return http.createServer((req, res) => {
    // Every response: the page must be cross-origin isolated (SharedArrayBuffer).
    res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
    res.setHeader("Cross-Origin-Embedder-Policy", "require-corp");
    // Not `new URL`: it throws on a path like "//[x", which would take the
    // whole process down from one request.
    const path = (req.url ?? "/").split("?")[0];
    if (path === "/api/health" && req.method === "GET") return json(res, 200, { ok: true });
    if (path.startsWith("/api/")) return json(res, 404, { error: "not found" });
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, { Allow: "GET, HEAD" });
      return res.end();
    }
    let rel: string;
    try {
      rel = normalize(decodeURIComponent(path));
    } catch {
      rel = "/";
    }
    // The path is absolute, so normalize() resolves every ".." at the root at
    // worst: it never climbs out of the site.
    const file = rel.includes("\0") ? index : join(dist, rel);
    const size = fileSize(file);
    if (size !== null && file !== index) return sendFile(req, res, file, size, rel.startsWith("/assets/") ? LONG_CACHE : "no-cache");
    // A missing hashed asset (a page from an older deploy) is a 404, never
    // the HTML in its place; any other unknown path is the game's page.
    if (rel.startsWith("/assets/")) return json(res, 404, { error: "not found" });
    sendFile(req, res, index, fileSize(index) ?? 0, "no-cache");
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const dist = process.env.DIST_DIR ?? fileURLToPath(new URL("../dist", import.meta.url));
  const port = Number(process.env.PORT ?? 8080);
  createServer(dist).listen(port, () => console.log(`zombie-td: serving ${dist} on port ${port}`));
  // PID 1 in a container: exit on `docker stop` instead of waiting for SIGKILL.
  for (const sig of ["SIGTERM", "SIGINT"]) process.on(sig, () => process.exit(0));
}
