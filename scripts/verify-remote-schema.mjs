import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

export const REQUIRED_SCHEMA_VERSION = "8";
const executeFile = promisify(execFile);
const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const configPath = path.join(projectRoot, "wrangler.jsonc");

export function schemaQueryArguments(targetEnvironment) {
  const args = [
    "d1",
    "execute",
    "DB",
    "--remote",
    "--config",
    configPath,
    "--command",
    "SELECT value FROM system_health WHERE key = 'schema_version'",
    "--json",
  ];
  if (targetEnvironment) args.push("--env", targetEnvironment);
  return args;
}

export function remoteSchemaVersion(stdout) {
  let payload;
  try {
    payload = JSON.parse(stdout);
  } catch {
    throw new Error("Wrangler did not return parseable JSON for the D1 schema query.");
  }
  if (!Array.isArray(payload) || payload.length !== 1 || payload[0]?.success !== true) {
    throw new Error("The remote D1 schema query did not complete successfully.");
  }
  const rows = payload[0]?.results;
  if (!Array.isArray(rows) || rows.length !== 1 || typeof rows[0]?.value !== "string") {
    throw new Error("The remote D1 schema query did not return exactly one schema version.");
  }
  return rows[0].value;
}

export async function verifyRemoteSchema(targetEnvironment = process.argv[2]) {
  if (process.env.SAILCHECK_DEPLOY_APPROVED !== "yes") {
    throw new Error("Set SAILCHECK_DEPLOY_APPROVED=yes before querying a deployment target.");
  }
  if (targetEnvironment !== undefined && targetEnvironment !== "test") {
    throw new Error(`Unsupported SailCheck deployment environment: ${targetEnvironment}`);
  }
  const config = JSON.parse(await readFile(configPath, "utf8"));
  const selected = targetEnvironment ? config.env?.[targetEnvironment] : config;
  const databases = selected?.d1_databases;
  if (!Array.isArray(databases) || databases.length !== 1 || databases[0]?.binding !== "DB") {
    throw new Error("The selected deployment must contain exactly one D1 binding named DB.");
  }
  if (
    !databases[0].database_id ||
    databases[0].database_id === "00000000-0000-0000-0000-000000000000"
  ) {
    throw new Error("Replace the selected D1 placeholder before querying its schema.");
  }
  const wrangler = path.join(
    projectRoot,
    "node_modules",
    ".bin",
    process.platform === "win32" ? "wrangler.cmd" : "wrangler",
  );
  let stdout;
  try {
    ({ stdout } = await executeFile(wrangler, schemaQueryArguments(targetEnvironment), {
      cwd: projectRoot,
      encoding: "utf8",
      maxBuffer: 1024 * 1024,
    }));
  } catch {
    throw new Error(
      `Unable to read schema version from the ${targetEnvironment ?? "default"} remote D1 target.`,
    );
  }
  const actual = remoteSchemaVersion(stdout);
  if (actual !== REQUIRED_SCHEMA_VERSION) {
    throw new Error(
      `Remote D1 schema is ${actual}; SailCheck requires exactly ${REQUIRED_SCHEMA_VERSION}.`,
    );
  }
  console.info(
    `Remote D1 schema ${actual} verified read-only for ${targetEnvironment ?? "default"}.`,
  );
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  try {
    await verifyRemoteSchema();
  } catch (error) {
    console.error(
      `SailCheck remote schema check refused to continue: ${error instanceof Error ? error.message : "unknown error"}`,
    );
    process.exitCode = 1;
  }
}
