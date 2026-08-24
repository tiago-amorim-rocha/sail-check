import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const validContactChannels = new Set(["sms", "push", "sms,push"]);
const validSmsProviders = new Set(["console", "mock", "twilio"]);
const validPushProviders = new Set(["mock", "webpush"]);
const e164Pattern = /^\+[1-9]\d{7,14}$/u;
const emergencyDialPattern = /^(?:\+[1-9]\d{7,14}|[1-9]\d{2,5})$/u;

function isPlaceholderHost(hostname) {
  const host = hostname.toLowerCase();
  const reservedExampleHost =
    host === "example" ||
    host.endsWith(".example") ||
    host === "example.com" ||
    host.endsWith(".example.com") ||
    host === "example.net" ||
    host.endsWith(".example.net") ||
    host === "example.org" ||
    host.endsWith(".example.org");
  const placeholderLabel = host
    .split(".")
    .some((label) => label.includes("replace-me") || label.startsWith("your-"));
  return (
    host === "localhost" ||
    host === "127.0.0.1" ||
    host === "[::1]" ||
    host.endsWith(".invalid") ||
    reservedExampleHost ||
    placeholderLabel
  );
}

export function validateDeployConfig(config, targetEnvironment, environment = process.env) {
  const errors = [];
  const selected = targetEnvironment ? config.env?.[targetEnvironment] : config;
  const vars = selected?.vars ?? {};
  const databaseId = selected?.d1_databases?.[0]?.database_id;
  const productionDatabaseId = config.d1_databases?.[0]?.database_id;
  const testDatabaseId = config.env?.test?.d1_databases?.[0]?.database_id;
  const contactChannels = String(vars.EMERGENCY_CONTACT_CHANNELS ?? "sms");

  if (targetEnvironment && !selected) {
    errors.push(`unknown Wrangler environment: ${targetEnvironment}`);
  }
  if (environment.SAILCHECK_DEPLOY_APPROVED !== "yes") {
    errors.push("set SAILCHECK_DEPLOY_APPROVED=yes for this deliberate deployment");
  }
  if (vars.APP_ENV !== "production") errors.push("set vars.APP_ENV to production");
  try {
    const origin = new URL(String(vars.APP_ORIGIN ?? ""));
    if (
      origin.protocol !== "https:" ||
      origin.username ||
      origin.password ||
      origin.pathname !== "/" ||
      origin.search ||
      origin.hash ||
      origin.origin !== vars.APP_ORIGIN ||
      isPlaceholderHost(origin.hostname)
    ) {
      errors.push(
        "set vars.APP_ORIGIN to an exact HTTPS origin with no path, query, fragment, credentials, or placeholder host",
      );
    }
  } catch {
    errors.push("set vars.APP_ORIGIN to a valid exact HTTPS origin");
  }
  if (!databaseId || databaseId === "00000000-0000-0000-0000-000000000000") {
    errors.push("replace the placeholder D1 database_id");
  }
  if (
    productionDatabaseId &&
    testDatabaseId &&
    productionDatabaseId !== "00000000-0000-0000-0000-000000000000" &&
    productionDatabaseId === testDatabaseId
  ) {
    errors.push("the test and production environments must use different D1 database IDs");
  }
  if (targetEnvironment === "test" && vars.TEST_ONLY_ENVIRONMENT !== "true") {
    errors.push("the named test environment must set TEST_ONLY_ENVIRONMENT=true");
  }
  if (vars.ALLOW_SCHEDULED_TIME_OVERRIDE === "true") {
    errors.push("deployed environments must disable ALLOW_SCHEDULED_TIME_OVERRIDE");
  }
  if (vars.ALERTS_LIVE !== "true" && vars.ALERTS_LIVE !== "false") {
    errors.push("ALERTS_LIVE must be exactly true or false");
  }
  if (vars.CONTACT_PUSH_LIVE !== "true" && vars.CONTACT_PUSH_LIVE !== "false") {
    errors.push("CONTACT_PUSH_LIVE must be exactly true or false");
  }
  if (vars.ALERTS_LIVE === "true" && vars.SMS_PROVIDER !== "twilio") {
    errors.push("ALERTS_LIVE=true requires SMS_PROVIDER=twilio");
  }
  if (!validContactChannels.has(contactChannels)) {
    errors.push("EMERGENCY_CONTACT_CHANNELS must be exactly sms, push, or sms,push");
  }
  if (!validSmsProviders.has(vars.SMS_PROVIDER)) {
    errors.push("SMS_PROVIDER must be exactly console, mock, or twilio");
  }
  if (!validPushProviders.has(vars.PUSH_PROVIDER)) {
    errors.push("PUSH_PROVIDER must be exactly mock or webpush");
  }
  if (!e164Pattern.test(String(vars.MARITIME_RESCUE_PHONE ?? ""))) {
    errors.push("MARITIME_RESCUE_PHONE must be a valid E.164 number");
  }
  if (!emergencyDialPattern.test(String(vars.GENERAL_EMERGENCY_PHONE ?? ""))) {
    errors.push("GENERAL_EMERGENCY_PHONE must be a valid E.164 number or 3-6 digit short code");
  }
  const selectedContactChannels = new Set(contactChannels.split(","));
  if (vars.ALERTS_LIVE === "true" && !selectedContactChannels.has("sms")) {
    errors.push("ALERTS_LIVE=true requires sms in EMERGENCY_CONTACT_CHANNELS");
  }
  if (vars.CONTACT_PUSH_LIVE === "true") {
    if (!selectedContactChannels.has("push")) {
      errors.push("CONTACT_PUSH_LIVE=true requires push in EMERGENCY_CONTACT_CHANNELS");
    }
    if (vars.PUSH_PROVIDER !== "webpush") {
      errors.push("CONTACT_PUSH_LIVE=true requires PUSH_PROVIDER=webpush");
    }
  }
  const contactPushTestMaxAgeDays = Number(vars.CONTACT_PUSH_TEST_MAX_AGE_DAYS ?? 30);
  if (
    !Number.isInteger(contactPushTestMaxAgeDays) ||
    contactPushTestMaxAgeDays < 1 ||
    contactPushTestMaxAgeDays > 365
  ) {
    errors.push("CONTACT_PUSH_TEST_MAX_AGE_DAYS must be an integer from 1 to 365");
  }
  const completedLocationRetentionDays = Number(vars.COMPLETED_LOCATION_RETENTION_DAYS ?? 30);
  const alertAuditRetentionDays = Number(vars.ALERT_AUDIT_RETENTION_DAYS ?? 90);
  const publicLinkRetentionHours = Number(vars.PUBLIC_LINK_RETENTION_HOURS ?? 24);
  if (
    !Number.isInteger(completedLocationRetentionDays) ||
    completedLocationRetentionDays < 1 ||
    completedLocationRetentionDays > 365
  ) {
    errors.push("COMPLETED_LOCATION_RETENTION_DAYS must be an integer from 1 to 365");
  }
  if (
    !Number.isInteger(alertAuditRetentionDays) ||
    alertAuditRetentionDays < 1 ||
    alertAuditRetentionDays > 3650 ||
    alertAuditRetentionDays < completedLocationRetentionDays
  ) {
    errors.push(
      "ALERT_AUDIT_RETENTION_DAYS must be 1 to 3650 and no shorter than location retention",
    );
  }
  if (
    !Number.isInteger(publicLinkRetentionHours) ||
    publicLinkRetentionHours < 1 ||
    publicLinkRetentionHours > 720
  ) {
    errors.push("PUBLIC_LINK_RETENTION_HOURS must be an integer from 1 to 720");
  }
  return { contactChannels, errors, vars };
}

export async function main(targetEnvironment = process.argv[2]) {
  const config = JSON.parse(await readFile(new URL("../wrangler.jsonc", import.meta.url), "utf8"));
  const { contactChannels, errors, vars } = validateDeployConfig(
    config,
    targetEnvironment,
    process.env,
  );
  if (errors.length > 0) {
    console.error("SailCheck deployment safety check refused to continue:");
    for (const error of errors) console.error(`- ${error}`);
    process.exitCode = 1;
  } else {
    console.info(
      `Deployment checks passed for ${targetEnvironment ?? "default"} at ${vars.APP_ORIGIN}; contact channels=${contactChannels}; ALERTS_LIVE=${vars.ALERTS_LIVE ?? "unset"}; CONTACT_PUSH_LIVE=${vars.CONTACT_PUSH_LIVE ?? "unset"}.`,
    );
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]))
  await main();
