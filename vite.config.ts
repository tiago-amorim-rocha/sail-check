import { cloudflare } from "@cloudflare/vite-plugin";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const e2eMode = process.env.SAILCHECK_E2E === "true";
const e2eStateDirectory = process.env.SAILCHECK_E2E_STATE_DIR;
if (e2eMode && !e2eStateDirectory) {
  throw new Error("SAILCHECK_E2E_STATE_DIR is required for an isolated E2E Worker.");
}

export default defineConfig({
  plugins: [
    react(),
    cloudflare({
      ...(e2eMode
        ? {
            configPath: "./tests/e2e/wrangler.e2e.jsonc",
            persistState: { path: e2eStateDirectory as string },
          }
        : {}),
      ...(process.env.SAILCHECK_DISABLE_INSPECTOR === "true" ? { inspectorPort: false } : {}),
    }),
  ],
  build: {
    sourcemap: "hidden",
  },
});
