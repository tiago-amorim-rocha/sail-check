import { lstat, readdir, unlink } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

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

export async function removePublicSourceMaps(buildRoot = path.resolve("dist")) {
  const clientRoot = path.join(buildRoot, "client");
  const rootStat = await lstat(clientRoot);
  if (!rootStat.isDirectory()) throw new Error("Expected dist/client to be a directory.");
  const sourceMaps = (await filesBelow(clientRoot)).filter((file) => file.endsWith(".map"));
  for (const sourceMap of sourceMaps) await unlink(sourceMap);
  console.info(
    `Removed ${sourceMaps.length} public client source map(s); Worker maps are retained.`,
  );
  return sourceMaps;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  await removePublicSourceMaps();
}
