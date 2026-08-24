import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { pwaBuildDetails } from "./finalize-pwa.mjs";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const buildRoot = path.join(projectRoot, "dist");

async function filesBelow(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const candidate = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...(await filesBelow(candidate)));
    else if (entry.isFile()) files.push(candidate);
  }
  return files;
}

function sortedJson(value) {
  if (Array.isArray(value)) return value.map(sortedJson);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, child]) => [key, sortedJson(child)]),
  );
}

export async function verifyBuildArtifact(targetEnvironment) {
  if (targetEnvironment !== undefined && targetEnvironment !== "test") {
    throw new Error(`Unsupported build environment: ${targetEnvironment}`);
  }
  const sourceConfigPath = path.join(projectRoot, "wrangler.jsonc");
  const sourceConfig = JSON.parse(await readFile(sourceConfigPath, "utf8"));
  const selected = targetEnvironment ? sourceConfig.env?.[targetEnvironment] : sourceConfig;
  assert(selected, `Missing source Wrangler environment ${targetEnvironment}`);
  const generatedPath = path.join(buildRoot, "sailcheck", "wrangler.json");
  const generated = JSON.parse(await readFile(generatedPath, "utf8"));
  assert.equal(path.resolve(generated.configPath), sourceConfigPath);
  assert.equal(generated.targetEnvironment, targetEnvironment);
  assert.deepEqual(sortedJson(generated.vars), sortedJson(selected.vars));
  assert.equal(generated.d1_databases?.length, 1);
  for (const field of ["binding", "database_name", "database_id"]) {
    assert.equal(generated.d1_databases[0]?.[field], selected.d1_databases?.[0]?.[field]);
  }
  assert.equal(generated.assets?.binding, sourceConfig.assets?.binding);
  assert.equal(generated.assets?.directory, "../client");
  assert.equal(generated.upload_source_maps, true);

  const files = await filesBelow(buildRoot);
  const publicSourceMaps = files.filter(
    (file) => file.startsWith(path.join(buildRoot, "client") + path.sep) && file.endsWith(".map"),
  );
  assert.deepEqual(publicSourceMaps, [], "Client source maps must not remain in public assets.");
  assert(
    files.includes(path.join(buildRoot, "sailcheck", "index.js.map")),
    "The Worker source map must remain available for Wrangler upload.",
  );
  const copiedBindingFiles = files.filter((file) => {
    const name = path.basename(file);
    return (
      name === ".env" ||
      name.startsWith(".env.") ||
      name === ".dev.vars" ||
      name.startsWith(".dev.vars.")
    );
  });
  assert.deepEqual(copiedBindingFiles, [], "No local binding file may remain in dist.");

  const details = await pwaBuildDetails(buildRoot);
  const cacheVersion = details.worker.match(
    /const CACHE_VERSION = "sailcheck-shell-([a-f0-9]{16})";/u,
  );
  assert.equal(cacheVersion?.[1], details.cacheId);
  const injectedAssets = details.worker.match(
    /const BUILD_ASSET_URLS = (\[[^;]*\]); \/\/ SAILCHECK_BUILD_ASSETS/u,
  );
  assert(injectedAssets, "The service worker build asset list was not finalized.");
  assert.deepEqual(JSON.parse(injectedAssets[1]), details.assetUrls);

  if (targetEnvironment === "test") {
    assert.equal(generated.vars.TEST_ONLY_ENVIRONMENT, "true");
    assert.equal(generated.vars.ALERTS_LIVE, "false");
    assert.equal(generated.vars.CONTACT_PUSH_LIVE, "false");
    assert.equal(generated.vars.SMS_PROVIDER, "console");
    assert.equal(generated.vars.PUSH_PROVIDER, "mock");
  }
  console.info(
    `Verified ${targetEnvironment ?? "default"} build artifact: private bindings absent, client maps absent, Worker map retained, and PWA cache content-derived.`,
  );
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  await verifyBuildArtifact(process.argv[2]);
}
