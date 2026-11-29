import { defineConfig } from "@playwright/test";

/**
 * Browser end-to-end tests: citizen, dispatcher, shelter/relief/volunteer
 * dashboards, the family device-signature flow, and the public portal.
 * Runs against the BUILT client (vite preview, port 4173) with the API on
 * 8787, both pointed at the disposable test database.
 */
export default defineConfig({
  testDir: "./e2e/specs",
  globalSetup: "./e2e/global-setup.ts",
  timeout: 60_000,
  retries: 0,
  workers: 1, // shared database — deterministic, serial execution
  reporter: [["list"]],
  use: {
    baseURL: "http://localhost:4173",
    trace: "retain-on-failure",
    geolocation: { latitude: 31.2537, longitude: 75.7033 },
    permissions: ["geolocation"],
  },
  webServer: [
    {
      command: "npm run dev -w server",
      url: "http://localhost:8787/api/health",
      reuseExistingServer: true,
      timeout: 60_000,
      // the E2E suite logs in many accounts from one IP; the production
      // brute-force throttle (10/min) would starve the suite
      env: { BEACON_LOGIN_MAX: "200" },
    },
    {
      command: "npm run preview -w client",
      url: "http://localhost:4173",
      reuseExistingServer: true,
      timeout: 60_000,
    },
  ],
  projects: [{ name: "chromium", use: { browserName: "chromium" } }],
});
