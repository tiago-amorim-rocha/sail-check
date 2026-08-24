import { lstat, readFile, readdir, unlink } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const explicitlySensitiveNames = new Set([
  "OWNER_BOOTSTRAP_SECRET",
  "TOKEN_HASH_SECRET",
  "EMERGENCY_CONTACT_NAME",
  "EMERGENCY_CONTACT_PHONE_E164",
  "OWNER_PHONE_E164",
  "TEST_SMS_ALLOWLIST",
  "TWILIO_ACCOUNT_SID",
  "TWILIO_AUTH_TOKEN",
  "TWILIO_API_KEY_SID",
  "TWILIO_API_KEY_SECRET",
  "TWILIO_FROM_NUMBER",
  "VAPID_PUBLIC_KEY",
  "VAPID_PRIVATE_KEY",
  "VAPID_SUBJECT",
]);
const publicPhoneNames = new Set(["MARITIME_RESCUE_PHONE", "GENERAL_EMERGENCY_PHONE"]);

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

function unquote(value) {
  const trimmed = value.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function isSensitiveName(name) {
  if (publicPhoneNames.has(name)) return false;
  return (
    explicitlySensitiveNames.has(name) ||
    /(?:^|_)(?:PASSWORD|SECRET|TOKEN|PRIVATE_KEY|AUTH)(?:_|$)/u.test(name) ||
    /(?:_PHONE|_PHONE_E164|_ALLOWLIST|_ACCOUNT_SID|_API_KEY_SID)$/u.test(name)
  );
}

function isLocalBindingFile(name) {
  return (
    name === ".dev.vars" ||
    name.startsWith(".dev.vars.") ||
    name === ".env" ||
    name.startsWith(".env.")
  );
}

function isExampleBindingFile(name) {
  return name.endsWith(".example") || name.endsWith(".sample") || name.endsWith(".template");
}

async function localBindingFiles(projectRoot) {
  const entries = await readdir(projectRoot, { withFileTypes: true });
  return entries
    .filter(
      (entry) =>
        entry.isFile() && isLocalBindingFile(entry.name) && !isExampleBindingFile(entry.name),
    )
    .map((entry) => path.join(projectRoot, entry.name));
}

async function sensitiveValues(files) {
  const values = new Map();
  for (const file of files) {
    const source = await readFile(file, "utf8");
    for (const line of source.split(/\r?\n/u)) {
      const match = line.match(/^\s*(?:export\s+)?([A-Z0-9_]+)\s*=\s*(.*?)\s*$/u);
      if (!match || !isSensitiveName(match[1])) continue;
      const value = unquote(match[2]);
      if (value.length < 3) continue;
      const names = values.get(value) ?? new Set();
      names.add(match[1]);
      values.set(value, names);
    }
  }
  return values;
}

export async function scrubBuildSecrets({
  projectRoot = process.cwd(),
  buildRoot = path.join(projectRoot, "dist"),
} = {}) {
  const rootStat = await lstat(buildRoot);
  if (!rootStat.isDirectory()) throw new Error("Expected dist to be a directory.");
  const files = await filesBelow(buildRoot);
  const copiedSecretFiles = files.filter((file) => isLocalBindingFile(path.basename(file)));
  const inspectableBuildFiles = files.filter((file) => !copiedSecretFiles.includes(file));
  const sourceBindingFiles = await localBindingFiles(projectRoot);
  const leaks = [];
  try {
    const values = await sensitiveValues([...sourceBindingFiles, ...copiedSecretFiles]);
    for (const file of inspectableBuildFiles) {
      const bytes = await readFile(file);
      for (const [value, names] of values) {
        if (bytes.includes(Buffer.from(value))) {
          leaks.push({ file, names: [...names].sort() });
        }
      }
    }
  } finally {
    for (const file of copiedSecretFiles) await unlink(file);
  }

  if (leaks.length > 0) {
    const details = leaks
      .map(({ file, names }) => `${path.relative(buildRoot, file)} (${names.join(", ")})`)
      .join("; ");
    throw new Error(
      `Build output contains sensitive local binding value(s); copied binding files were removed: ${details}`,
    );
  }
  console.info(
    `Build secret check passed against ${sourceBindingFiles.length + copiedSecretFiles.length} local binding file(s); removed ${copiedSecretFiles.length} copied binding file(s).`,
  );
  return {
    copiedSecretFiles,
    inspectedBindingFileCount: sourceBindingFiles.length + copiedSecretFiles.length,
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  await scrubBuildSecrets();
}
