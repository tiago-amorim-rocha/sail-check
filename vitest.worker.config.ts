/// <reference types="node" />

import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { readdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { defineConfig } from "vitest/config";

const migrations = await readD1Migrations("./migrations");
const integrationConfigPath = resolve("tests/integration/wrangler.integration.jsonc");
const unsafeLocalBindingFiles = readdirSync(dirname(integrationConfigPath)).filter(
  (name) => name === ".env" || name.startsWith(".env.") || name.startsWith(".dev.vars"),
);
if (unsafeLocalBindingFiles.length > 0) {
  throw new Error(
    `Refusing integration tests because test-local binding files exist: ${unsafeLocalBindingFiles.join(", ")}`,
  );
}

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: integrationConfigPath },
      miniflare: {
        bindings: {
          TEST_MIGRATIONS: migrations,
          APP_ENV: "test",
          APP_ORIGIN: "https://sailcheck.test",
          APP_VERSION: "test",
          OWNER_BOOTSTRAP_SECRET: "test-bootstrap-secret-at-least-32-bytes-long",
          TOKEN_HASH_SECRET: "test-token-hash-secret-at-least-32-bytes",
          EMERGENCY_CONTACT_NAME: "Test Contact",
          EMERGENCY_CONTACT_PHONE_E164: "+358401234567",
          OWNER_PHONE_E164: "+358409876543",
          SMS_PROVIDER: "console",
          ALERTS_LIVE: "false",
          PUSH_PROVIDER: "mock",
          TEST_ONLY_ENVIRONMENT: "true",
          ALLOW_SCHEDULED_TIME_OVERRIDE: "true",
          TEST_SMS_ALLOWLIST: "+358401234567",
          TWILIO_ACCOUNT_SID: "ACbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
          TWILIO_AUTH_TOKEN: "twilio-test-auth-token",
        },
      },
    }),
  ],
  test: {
    include: ["tests/integration/**/*.test.ts"],
    setupFiles: ["./tests/integration/setup.ts"],
  },
});
