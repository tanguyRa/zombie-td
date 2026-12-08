import { defineConfig } from "@playwright/test";
import base from "./playwright.config";

// Browser tests against the Node server (web/server, the profile on its
// SQLite) without Docker: `PW_PORT=<port> npx playwright test -c playwright.server.config.ts`.
// The global setup builds the site and the server once; each test starts
// the server itself on PW_PORT (and restarts it), so there is no web server
// here. The browsers and their settings are the main config's.
const PORT = Number(process.env.PW_PORT ?? 5199);

export default defineConfig({
  ...base,
  testIgnore: [],
  testMatch: "server.spec.ts",
  globalSetup: "./e2e/server-build.ts",
  use: { ...base.use, baseURL: `http://localhost:${PORT}` },
  webServer: undefined,
});
