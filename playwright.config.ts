import { defineConfig, devices } from "@playwright/test";

export default defineConfig({
  testDir: "./tests/e2e",
  fullyParallel: false,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? "github" : "list",
  use: {
    baseURL: "http://localhost:4173",
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    ...devices["iPhone 13"],
    geolocation: { latitude: 60.162, longitude: 24.878, accuracy: 18 },
    permissions: ["geolocation"],
    serviceWorkers: "block",
  },
  webServer: {
    command: "npm run dev:e2e",
    url: "http://localhost:4173/healthz",
    reuseExistingServer: false,
    timeout: 120_000,
  },
});
