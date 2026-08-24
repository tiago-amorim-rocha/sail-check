import { createHash } from "node:crypto";
import { readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DEVELOPMENT_CACHE_VERSION = 'const CACHE_VERSION = "sailcheck-shell-development";';
const BUILD_ASSET_PLACEHOLDER = "const BUILD_ASSET_URLS = []; // SAILCHECK_BUILD_ASSETS";
const CACHE_VERSION_PATTERN =
  /const CACHE_VERSION = "sailcheck-shell-(?:development|[a-f0-9]{16})";/u;
const BUILD_ASSET_PATTERN = /const BUILD_ASSET_URLS = \[[^;]*\]; \/\/ SAILCHECK_BUILD_ASSETS/u;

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

function normalizedServiceWorker(worker) {
  const versionMatches = worker.match(new RegExp(CACHE_VERSION_PATTERN.source, "gu")) ?? [];
  const assetMatches = worker.match(new RegExp(BUILD_ASSET_PATTERN.source, "gu")) ?? [];
  if (versionMatches.length !== 1 || assetMatches.length !== 1) {
    throw new Error("The service-worker build placeholders are missing or ambiguous.");
  }
  return worker
    .replace(CACHE_VERSION_PATTERN, DEVELOPMENT_CACHE_VERSION)
    .replace(BUILD_ASSET_PATTERN, BUILD_ASSET_PLACEHOLDER);
}

export async function pwaBuildDetails(buildRoot = path.resolve("dist")) {
  const clientRoot = path.join(buildRoot, "client");
  const assetsRoot = path.join(clientRoot, "assets");
  const iconsRoot = path.join(clientRoot, "icons");
  const workerPath = path.join(clientRoot, "sw.js");
  const assetFiles = (await filesBelow(assetsRoot))
    .filter((file) => /\.(?:css|js)$/u.test(file))
    .sort();
  if (assetFiles.length === 0) {
    throw new Error("The production PWA build contains no JavaScript or CSS assets to precache.");
  }
  const assetUrls = assetFiles.map(
    (file) => `/${path.relative(clientRoot, file).split(path.sep).join("/")}`,
  );
  const worker = await readFile(workerPath, "utf8");
  const contentFiles = [
    ...assetFiles,
    path.join(clientRoot, "index.html"),
    path.join(clientRoot, "manifest.webmanifest"),
    ...(await filesBelow(iconsRoot)),
  ].sort();
  const hash = createHash("sha256");
  for (const file of contentFiles) {
    hash.update(path.relative(clientRoot, file).split(path.sep).join("/"));
    hash.update("\0");
    hash.update(await readFile(file));
    hash.update("\0");
  }
  hash.update("sw.js\0");
  hash.update(normalizedServiceWorker(worker));
  hash.update("\0");
  return {
    assetUrls,
    cacheId: hash.digest("hex").slice(0, 16),
    worker,
    workerPath,
  };
}

export async function finalizePwa(buildRoot = path.resolve("dist")) {
  const details = await pwaBuildDetails(buildRoot);
  if (
    !details.worker.includes(DEVELOPMENT_CACHE_VERSION) ||
    !details.worker.includes(BUILD_ASSET_PLACEHOLDER)
  ) {
    throw new Error("The service-worker build placeholders were already finalized.");
  }
  const finalizedWorker = details.worker
    .replace(
      DEVELOPMENT_CACHE_VERSION,
      `const CACHE_VERSION = "sailcheck-shell-${details.cacheId}";`,
    )
    .replace(
      BUILD_ASSET_PLACEHOLDER,
      `const BUILD_ASSET_URLS = ${JSON.stringify(details.assetUrls)}; // SAILCHECK_BUILD_ASSETS`,
    );
  await writeFile(details.workerPath, finalizedWorker, "utf8");
  console.info(
    `PWA shell finalized with ${details.assetUrls.length} hashed build asset(s) and content cache ${details.cacheId}.`,
  );
  return details;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  await finalizePwa();
}
