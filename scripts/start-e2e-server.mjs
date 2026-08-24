import { spawn } from "node:child_process";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const stateDirectory = await mkdtemp(join(tmpdir(), "sailcheck-e2e-"));
const configPath = resolve(projectRoot, "tests/e2e/wrangler.e2e.jsonc");
const configDirectory = dirname(configPath);
const unsafeLocalBindingFiles = (await readdir(configDirectory)).filter(
  (name) => name === ".env" || name.startsWith(".env.") || name.startsWith(".dev.vars"),
);
if (unsafeLocalBindingFiles.length > 0) {
  await rm(stateDirectory, { recursive: true, force: true });
  throw new Error(
    `Refusing E2E startup because test-local binding files exist: ${unsafeLocalBindingFiles.join(", ")}`,
  );
}
const executableSuffix = process.platform === "win32" ? ".cmd" : "";
const wrangler = resolve(projectRoot, `node_modules/.bin/wrangler${executableSuffix}`);
const vite = resolve(projectRoot, `node_modules/.bin/vite${executableSuffix}`);
const childEnvironment = {
  ...process.env,
  SAILCHECK_E2E: "true",
  SAILCHECK_E2E_STATE_DIR: stateDirectory,
  SAILCHECK_DISABLE_INSPECTOR: "true",
  CLOUDFLARE_INCLUDE_PROCESS_ENV: "false",
  CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: "false",
  WRANGLER_LOG_PATH: join(stateDirectory, "wrangler.log"),
  APP_ENV: "test",
  APP_ORIGIN: "http://localhost:4173",
  OWNER_BOOTSTRAP_SECRET: "local-only-bootstrap-code-6cf1744f3b42",
  TOKEN_HASH_SECRET: "local-only-hash-secret-808d5e9ee4754d29",
  EMERGENCY_CONTACT_CHANNELS: "sms",
  EMERGENCY_CONTACT_PHONE_E164: "+358000000000",
  OWNER_PHONE_E164: "+358000000000",
  TEST_SMS_ALLOWLIST: "+358000000000",
  SMS_PROVIDER: "console",
  ALERTS_LIVE: "false",
  PUSH_PROVIDER: "mock",
  CONTACT_PUSH_LIVE: "false",
  TEST_ONLY_ENVIRONMENT: "true",
  ALLOW_SCHEDULED_TIME_OVERRIDE: "true",
};
delete childEnvironment.CLOUDFLARE_ENV;
for (const key of [
  "TWILIO_ACCOUNT_SID",
  "TWILIO_AUTH_TOKEN",
  "TWILIO_API_KEY_SID",
  "TWILIO_API_KEY_SECRET",
  "TWILIO_FROM_NUMBER",
  "VAPID_PUBLIC_KEY",
  "VAPID_PRIVATE_KEY",
  "VAPID_SUBJECT",
]) {
  delete childEnvironment[key];
}

function run(command, args) {
  return new Promise((resolveExit, reject) => {
    const child = spawn(command, args, {
      cwd: projectRoot,
      env: childEnvironment,
      stdio: "inherit",
    });
    child.once("error", reject);
    child.once("exit", (code, signal) => resolveExit({ code, signal }));
  });
}

try {
  const migration = await run(wrangler, [
    "d1",
    "migrations",
    "apply",
    "sailcheck-e2e-local",
    "--local",
    "--config",
    configPath,
    "--persist-to",
    stateDirectory,
  ]);
  if (migration.code !== 0) {
    throw new Error(
      `E2E D1 migration failed (${migration.signal ?? migration.code ?? "unknown"}).`,
    );
  }

  const server = spawn(vite, ["dev", "--host", "127.0.0.1", "--port", "4173", "--strictPort"], {
    cwd: projectRoot,
    env: childEnvironment,
    stdio: "inherit",
  });
  const stop = (signal) => {
    if (!server.killed) server.kill(signal);
  };
  process.once("SIGINT", () => stop("SIGINT"));
  process.once("SIGTERM", () => stop("SIGTERM"));
  const exit = await new Promise((resolveExit, reject) => {
    server.once("error", reject);
    server.once("exit", (code, signal) => resolveExit({ code, signal }));
  });
  if (exit.code !== 0 && exit.signal === null) process.exitCode = exit.code ?? 1;
} finally {
  await rm(stateDirectory, { recursive: true, force: true });
}
