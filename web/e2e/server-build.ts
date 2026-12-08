// Global setup of playwright.server.config.ts: the WASM, the site (web/dist)
// and the bundled server (web/server-dist), as the production image builds them.
import { execSync } from "node:child_process";
import { fileURLToPath } from "node:url";

export default function build() {
  execSync("npm run wasm && npx vite build && npm run build:server", { cwd: fileURLToPath(new URL("..", import.meta.url)), stdio: "ignore" });
}
