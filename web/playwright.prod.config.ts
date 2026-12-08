import { defineConfig } from "@playwright/test";
import base from "./playwright.config";

// Browser tests against the production image (`Dockerfile.prod`), not the
// Vite dev server: `PW_PORT=<port> npx playwright test -c playwright.prod.config.ts`.
// The web server builds the image (cached after the first build) and runs it
// with its port 8080 on PW_PORT; Playwright stops it (SIGTERM, then the
// container is removed). ZT_MATCH_SEED=12 makes the server issue every
// match on seed 12, the seed prod.spec.ts's scenario is scripted for (the
// server ignores the typed seed). The browsers and their settings are the main config's.
const PORT = Number(process.env.PW_PORT ?? 5199);
const NAME = `zombie-td-e2e-${PORT}`;

export default defineConfig({
  ...base,
  testIgnore: [],
  testMatch: "prod.spec.ts",
  use: { ...base.use, baseURL: `http://localhost:${PORT}` },
  webServer: {
    command: `docker build -q -f ../Dockerfile.prod -t ${NAME} .. && docker rm -f ${NAME} >/dev/null 2>&1; docker run --rm -e ZT_MATCH_SEED=12 --name ${NAME} -p ${PORT}:8080 ${NAME}`,
    url: `http://localhost:${PORT}/api/health`,
    reuseExistingServer: false,
    // A build from a clean Docker cache compiles the Rust WASM tooling.
    timeout: 30 * 60_000,
    gracefulShutdown: { signal: "SIGTERM", timeout: 10_000 },
    stdout: "ignore",
    stderr: "pipe",
  },
});
