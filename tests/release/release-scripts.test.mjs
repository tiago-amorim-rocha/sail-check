import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { finalizePwa } from "../../scripts/finalize-pwa.mjs";
import { removePublicSourceMaps } from "../../scripts/remove-public-sourcemaps.mjs";
import { scrubBuildSecrets } from "../../scripts/scrub-build-secrets.mjs";
import { validateDeployConfig } from "../../scripts/validate-deploy.mjs";
import { remoteSchemaVersion, schemaQueryArguments } from "../../scripts/verify-remote-schema.mjs";

const serviceWorkerSource = await readFile(new URL("../../public/sw.js", import.meta.url), "utf8");

function deployConfig() {
  const vars = {
    APP_ENV: "production",
    APP_ORIGIN: "https://sailcheck.example.fi",
    EMERGENCY_CONTACT_CHANNELS: "sms",
    MARITIME_RESCUE_PHONE: "+3582941000",
    GENERAL_EMERGENCY_PHONE: "112",
    ALERTS_LIVE: "false",
    CONTACT_PUSH_LIVE: "false",
    TEST_ONLY_ENVIRONMENT: "false",
    ALLOW_SCHEDULED_TIME_OVERRIDE: "false",
    SMS_PROVIDER: "console",
    PUSH_PROVIDER: "mock",
    CONTACT_PUSH_TEST_MAX_AGE_DAYS: "30",
    COMPLETED_LOCATION_RETENTION_DAYS: "30",
    ALERT_AUDIT_RETENTION_DAYS: "90",
    PUBLIC_LINK_RETENTION_HOURS: "24",
  };
  return {
    vars,
    d1_databases: [{ binding: "DB", database_id: "11111111-1111-4111-8111-111111111111" }],
    env: {
      test: {
        vars: {
          ...vars,
          APP_ORIGIN: "https://sailcheck-test.example.fi",
          TEST_ONLY_ENVIRONMENT: "true",
        },
        d1_databases: [{ binding: "DB", database_id: "22222222-2222-4222-8222-222222222222" }],
      },
    },
  };
}

async function temporaryProject() {
  const projectRoot = await mkdtemp(path.join(tmpdir(), "sailcheck-release-test-"));
  const buildRoot = path.join(projectRoot, "dist");
  await mkdir(path.join(buildRoot, "client", "assets"), { recursive: true });
  await mkdir(path.join(buildRoot, "client", "icons"), { recursive: true });
  await mkdir(path.join(buildRoot, "sailcheck"), { recursive: true });
  await Promise.all([
    writeFile(path.join(buildRoot, "client", "assets", "app-abc.js"), "console.info('ok');"),
    writeFile(path.join(buildRoot, "client", "assets", "app-def.css"), "body{color:black}"),
    writeFile(
      path.join(buildRoot, "client", "index.html"),
      "<!doctype html><main>SailCheck</main>",
    ),
    writeFile(path.join(buildRoot, "client", "manifest.webmanifest"), '{"name":"SailCheck"}'),
    writeFile(path.join(buildRoot, "client", "icons", "icon.png"), "png-one"),
    writeFile(path.join(buildRoot, "client", "sw.js"), serviceWorkerSource),
  ]);
  return { buildRoot, projectRoot };
}

test("deployment validator accepts a coherent guarded target", () => {
  const result = validateDeployConfig(deployConfig(), undefined, {
    SAILCHECK_DEPLOY_APPROVED: "yes",
  });
  assert.deepEqual(result.errors, []);
});

test("deployment validator rejects malformed emergency call numbers", () => {
  const config = deployConfig();
  config.vars.MARITIME_RESCUE_PHONE = "0294 1000";
  config.vars.GENERAL_EMERGENCY_PHONE = "+0";
  const result = validateDeployConfig(config, undefined, { SAILCHECK_DEPLOY_APPROVED: "yes" });
  assert(result.errors.some((message) => message.includes("MARITIME_RESCUE_PHONE")));
  assert(result.errors.some((message) => message.includes("GENERAL_EMERGENCY_PHONE")));
});

test("deployment validator requires the named test target to remain test-only", () => {
  const config = deployConfig();
  config.env.test.vars.TEST_ONLY_ENVIRONMENT = "false";
  const result = validateDeployConfig(config, "test", { SAILCHECK_DEPLOY_APPROVED: "yes" });
  assert(result.errors.some((message) => message.includes("TEST_ONLY_ENVIRONMENT=true")));
});

test("remote schema parser fails closed on absent, duplicate, or wrong schema rows", () => {
  assert.equal(remoteSchemaVersion('[{"success":true,"results":[{"value":"8"}]}]'), "8");
  assert.throws(() => remoteSchemaVersion("not-json"), /parseable JSON/u);
  assert.throws(
    () => remoteSchemaVersion('[{"success":true,"results":[]}]'),
    /exactly one schema version/u,
  );
  assert.throws(
    () => remoteSchemaVersion('[{"success":true,"results":[{"value":"8"},{"value":"7"}]}]'),
    /exactly one schema version/u,
  );
  assert.deepEqual(schemaQueryArguments("test").slice(-2), ["--env", "test"]);
  assert(!schemaQueryArguments(undefined).includes("--env"));
});

test("PWA cache version changes when manifest or icon content changes", async () => {
  const { buildRoot, projectRoot } = await temporaryProject();
  try {
    const first = await finalizePwa(buildRoot);
    const firstWorker = await readFile(path.join(buildRoot, "client", "sw.js"), "utf8");
    assert(firstWorker.includes(`/assets/app-abc.js`));
    await writeFile(path.join(buildRoot, "client", "manifest.webmanifest"), '{"name":"Changed"}');
    await writeFile(path.join(buildRoot, "client", "icons", "icon.png"), "png-two");
    await writeFile(path.join(buildRoot, "client", "sw.js"), serviceWorkerSource);
    const second = await finalizePwa(buildRoot);
    assert.notEqual(second.cacheId, first.cacheId);
  } finally {
    await rm(projectRoot, { recursive: true, force: true });
  }
});

test("public source-map removal retains the Worker upload map", async () => {
  const { buildRoot, projectRoot } = await temporaryProject();
  try {
    const clientMap = path.join(buildRoot, "client", "assets", "app.js.map");
    const workerMap = path.join(buildRoot, "sailcheck", "index.js.map");
    await writeFile(clientMap, "client map");
    await writeFile(workerMap, "worker map");
    await removePublicSourceMaps(buildRoot);
    await assert.rejects(() => readFile(clientMap), /ENOENT/u);
    assert.equal(await readFile(workerMap, "utf8"), "worker map");
  } finally {
    await rm(projectRoot, { recursive: true, force: true });
  }
});

test("secret scrub reads environment-specific files and removes copied bindings", async () => {
  const { buildRoot, projectRoot } = await temporaryProject();
  try {
    await writeFile(
      path.join(projectRoot, ".dev.vars.test"),
      'TOKEN_HASH_SECRET="release-test-secret-value"\n',
    );
    const copied = path.join(buildRoot, "sailcheck", ".dev.vars.test");
    await writeFile(copied, 'EMERGENCY_CONTACT_PHONE_E164="+358401112233"\n');
    await scrubBuildSecrets({ buildRoot, projectRoot });
    await assert.rejects(() => readFile(copied), /ENOENT/u);
  } finally {
    await rm(projectRoot, { recursive: true, force: true });
  }
});

test("secret scrub fails on leakage but still removes copied binding files", async () => {
  const { buildRoot, projectRoot } = await temporaryProject();
  try {
    const copied = path.join(buildRoot, "sailcheck", ".dev.vars");
    await writeFile(copied, 'TOKEN_HASH_SECRET="do-not-ship-this-test-secret"\n');
    await writeFile(
      path.join(buildRoot, "client", "assets", "leak.js"),
      'const leaked = "do-not-ship-this-test-secret";',
    );
    await assert.rejects(() => scrubBuildSecrets({ buildRoot, projectRoot }), /TOKEN_HASH_SECRET/u);
    await assert.rejects(() => readFile(copied), /ENOENT/u);
  } finally {
    await rm(projectRoot, { recursive: true, force: true });
  }
});
