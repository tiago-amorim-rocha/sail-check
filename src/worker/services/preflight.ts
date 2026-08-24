import { DEFAULTS } from "../../shared/constants";
import { configuredContactAlertChannels } from "../alerts/contact-channels";
import { getSchedulerHeartbeat } from "../db/sessions";
import type { Env } from "../env";
import { contactPushTestAgePolicy } from "../push/contact-readiness";
import { sha256 } from "../security/crypto";
import { isFresh } from "./clock";
import { retentionPolicy } from "./retention-policy";

export type PreflightIssue = {
  code: string;
  message: string;
};

export type Preflight = {
  canStartRealSession: boolean;
  canStartTestSession: boolean;
  hardBlocks: PreflightIssue[];
  warnings: PreflightIssue[];
  checks: {
    serverReachable: true;
    d1Reachable: boolean;
    securitySecretsConfigured: boolean;
    schedulerHealthy: boolean;
    emergencyContactConfigured: boolean;
    ownerPhoneConfigured: boolean;
    contactChannelsValid: boolean;
    contactPushConfigured: boolean;
    contactPushSubscriptionCount: number;
    contactPushCoveredSubscriptionCount: number;
    contactPushConfirmedSubscriptionCount: number;
    contactPushCredentialCoverageReady: boolean;
    contactPushTestConfirmed: boolean;
    realContactAlertPathReady: boolean;
    testContactAlertPathReady: boolean;
    smsProviderConfigured: boolean;
    testSmsPathReady: boolean;
    pushConfigured: boolean;
    pushSubscriptionCount: number;
  };
  schedulerHeartbeatAt: string | null;
  emergencyContactMasked: string | null;
  lastSuccessfulSmsTestAt: string | null;
  lastConfirmedContactPushTestAt: string | null;
};

// Real sessions may plan up to seven days ahead. Keep a full extra day for
// grace/follow-up processing and delayed Cron execution when deciding whether
// contact credentials and their explicit test evidence cover a new sail.
export const CONTACT_PUSH_PREFLIGHT_COVERAGE_MS = 8 * 24 * 60 * 60_000;

export function isE164(value: string | undefined): value is string {
  return Boolean(value && /^\+[1-9]\d{7,14}$/u.test(value));
}

export function isEmergencyDialNumber(value: string | undefined): value is string {
  return Boolean(value && (isE164(value) || /^[1-9]\d{2,5}$/u.test(value)));
}

export function maskPhone(value: string | undefined): string | null {
  if (!value) return null;
  const visible = value.slice(-3);
  return `${value.startsWith("+") ? "+" : ""}${"•".repeat(Math.max(4, value.length - visible.length - 1))}${visible}`;
}

export function securitySecretsConfigured(env: Env): boolean {
  return (
    typeof env.OWNER_BOOTSTRAP_SECRET === "string" &&
    env.OWNER_BOOTSTRAP_SECRET.length >= 32 &&
    typeof env.TOKEN_HASH_SECRET === "string" &&
    env.TOKEN_HASH_SECRET.length >= 32
  );
}

export async function buildPreflight(env: Env, now = new Date()): Promise<Preflight> {
  const hardBlocks: PreflightIssue[] = [];
  const warnings: PreflightIssue[] = [];
  let heartbeat: string | null = null;
  let pushSubscriptionCount = 0;
  let contactPushSubscriptionCount = 0;
  let contactPushCoveredSubscriptionCount = 0;
  let contactPushConfirmedSubscriptionCount = 0;
  let lastSuccessfulSmsTestAt: string | null = null;
  let lastConfirmedContactPushTestAt: string | null = null;
  let d1Reachable = true;
  const contactCoverageUntil = new Date(
    now.getTime() + CONTACT_PUSH_PREFLIGHT_COVERAGE_MS,
  ).toISOString();
  const contactPushTestPolicy = contactPushTestAgePolicy(env);
  const configuredRetention = retentionPolicy(env);
  const maxContactPushTestAgeDays = contactPushTestPolicy.days;
  const contactPushTestCutoff = new Date(
    Date.parse(contactCoverageUntil) - maxContactPushTestAgeDays * 24 * 60 * 60_000,
  ).toISOString();
  const vapidPublicKeyHash = env.VAPID_PUBLIC_KEY ? await sha256(env.VAPID_PUBLIC_KEY) : null;
  const channelSelection = configuredContactAlertChannels(env);
  const smsSelected = channelSelection.channels.includes("sms");
  const contactPushSelected = channelSelection.channels.includes("push");
  if (contactPushSelected && !contactPushTestPolicy.valid) {
    hardBlocks.push({
      code: "CONTACT_PUSH_TEST_POLICY_INVALID",
      message: "Contact push test age must be a whole number from 1 to 365 days.",
    });
  }
  if (!configuredRetention.valid) {
    hardBlocks.push({
      code: "RETENTION_POLICY_INVALID",
      message:
        "Retention values are outside the allowed ranges or alert retention is shorter than location retention.",
    });
  }
  const securitySecretsReady = securitySecretsConfigured(env);
  if (!securitySecretsReady) {
    hardBlocks.push({
      code: "SECURITY_SECRETS_MISSING",
      message: "Owner authentication and token-hashing secrets are missing or too short.",
    });
  }
  try {
    const [heartbeatValue, pushCount, smsTest, contactPushCount] = await Promise.all([
      getSchedulerHeartbeat(env.DB),
      env.DB.prepare(
        `SELECT COUNT(*) AS count
           FROM push_subscriptions p
           JOIN owner_device_sessions d ON d.id = p.owner_device_session_id
          WHERE p.revoked_at IS NULL AND d.revoked_at IS NULL AND d.expires_at > ?`,
      )
        .bind(now.toISOString())
        .first<{ count: number }>(),
      env.DB.prepare(
        "SELECT value FROM system_health WHERE key = 'last_successful_sms_test_at'",
      ).first<{ value: string }>(),
      env.DB.prepare(
        `WITH eligible AS (
             SELECT p.id, d.expires_at,
                    (
                      SELECT MAX(t.confirmed_at)
                        FROM contact_push_test_deliveries t
                       WHERE t.contact_push_subscription_id = p.id
                         AND t.status = 'confirmed' AND t.confirmed_at IS NOT NULL
                         AND t.provider_kind = 'webpush' AND t.vapid_public_key_hash = ?
                         AND t.confirmed_at >= ?
                    ) AS latest_confirmed_at
               FROM contact_push_subscriptions p
               JOIN contact_device_sessions d ON d.id = p.contact_device_session_id
              WHERE p.revoked_at IS NULL AND d.revoked_at IS NULL AND d.expires_at > ?
           )
           SELECT COUNT(*) AS count,
                  COALESCE(SUM(CASE WHEN expires_at > ? THEN 1 ELSE 0 END), 0)
                    AS covered_count,
                  COALESCE(SUM(CASE WHEN latest_confirmed_at IS NOT NULL THEN 1 ELSE 0 END), 0)
                    AS confirmed_count,
                  MIN(latest_confirmed_at) AS oldest_confirmed_at
             FROM eligible`,
      )
        .bind(vapidPublicKeyHash, contactPushTestCutoff, now.toISOString(), contactCoverageUntil)
        .first<{
          count: number;
          covered_count: number;
          confirmed_count: number;
          oldest_confirmed_at: string | null;
        }>(),
    ]);
    heartbeat = heartbeatValue;
    pushSubscriptionCount = pushCount?.count ?? 0;
    lastSuccessfulSmsTestAt = smsTest?.value ?? null;
    contactPushSubscriptionCount = contactPushCount?.count ?? 0;
    contactPushCoveredSubscriptionCount = contactPushCount?.covered_count ?? 0;
    contactPushConfirmedSubscriptionCount = contactPushCount?.confirmed_count ?? 0;
    lastConfirmedContactPushTestAt =
      contactPushSubscriptionCount > 0 &&
      contactPushConfirmedSubscriptionCount === contactPushSubscriptionCount
        ? (contactPushCount?.oldest_confirmed_at ?? null)
        : null;
  } catch {
    d1Reachable = false;
    hardBlocks.push({ code: "D1_UNAVAILABLE", message: "The session database is unavailable." });
  }
  const schedulerHealthy = d1Reachable && isFresh(heartbeat, now, DEFAULTS.schedulerHealthySeconds);
  if (!schedulerHealthy) {
    hardBlocks.push({
      code: "SCHEDULER_STALE",
      message: "The deadline scheduler has not completed successfully within three minutes.",
    });
  }
  if (!channelSelection.valid) {
    hardBlocks.push({
      code: "CONTACT_CHANNELS_INVALID",
      message: "Emergency-contact channels must be exactly sms, push, or sms,push.",
    });
  }
  const contactNameConfigured = Boolean(env.EMERGENCY_CONTACT_NAME?.trim());
  if (!contactNameConfigured) {
    hardBlocks.push({
      code: "EMERGENCY_CONTACT_NAME_MISSING",
      message: "The emergency-contact name is not configured on the server.",
    });
  }
  const ownerPhoneConfigured = isE164(env.OWNER_PHONE_E164);
  if (!ownerPhoneConfigured) {
    hardBlocks.push({
      code: "OWNER_PHONE_MISSING",
      message: "A valid owner phone number is required for the responder's Call sailor action.",
    });
  }
  const emergencyContactPhoneConfigured = isE164(env.EMERGENCY_CONTACT_PHONE_E164);
  if (smsSelected && !emergencyContactPhoneConfigured) {
    hardBlocks.push({
      code: "EMERGENCY_CONTACT_PHONE_MISSING",
      message: "The selected SMS channel requires a valid emergency-contact phone number.",
    });
  }
  const emergencyNumbersConfigured =
    isE164(env.MARITIME_RESCUE_PHONE ?? "+3582941000") &&
    isEmergencyDialNumber(env.GENERAL_EMERGENCY_PHONE ?? "112");
  if (!emergencyNumbersConfigured) {
    hardBlocks.push({
      code: "EMERGENCY_NUMBERS_INVALID",
      message:
        "The configured maritime rescue or general emergency call number has an invalid dial format.",
    });
  }
  if (contactPushSelected && contactPushSubscriptionCount < 1) {
    hardBlocks.push({
      code: "CONTACT_PUSH_SUBSCRIPTION_MISSING",
      message: "The selected contact-push channel has no active paired contact subscription.",
    });
  }
  const contactPushCredentialCoverageReady =
    contactPushSubscriptionCount > 0 &&
    contactPushCoveredSubscriptionCount === contactPushSubscriptionCount;
  if (
    contactPushSelected &&
    contactPushSubscriptionCount > 0 &&
    !contactPushCredentialCoverageReady
  ) {
    hardBlocks.push({
      code: "CONTACT_PUSH_DEVICE_EXPIRES_TOO_SOON",
      message:
        "Every active emergency-contact push recipient must remain authenticated beyond the maximum sailing and alert window.",
    });
  }
  const provider = env.SMS_PROVIDER ?? "console";
  const providerKnown = provider === "console" || provider === "mock" || provider === "twilio";
  const credentialsConfigured = Boolean(
    env.TWILIO_ACCOUNT_SID &&
      env.TWILIO_AUTH_TOKEN &&
      ((env.TWILIO_API_KEY_SID && env.TWILIO_API_KEY_SECRET) || env.TWILIO_AUTH_TOKEN) &&
      isE164(env.TWILIO_FROM_NUMBER),
  );
  const smsProviderConfigured =
    !smsSelected || (providerKnown && (provider !== "twilio" || credentialsConfigured));
  if (smsSelected && !smsProviderConfigured) {
    hardBlocks.push({
      code: "SMS_PROVIDER_UNAVAILABLE",
      message: "The SMS provider is unknown or incomplete.",
    });
  }
  const testAllowlist = new Set(
    (env.TEST_SMS_ALLOWLIST ?? "")
      .split(",")
      .map((value) => value.trim())
      .filter(Boolean),
  );
  const testSmsPathReady =
    !smsSelected ||
    provider === "console" ||
    provider === "mock" ||
    (provider === "twilio" &&
      env.ALERTS_LIVE === "true" &&
      credentialsConfigured &&
      emergencyContactPhoneConfigured &&
      testAllowlist.has(env.EMERGENCY_CONTACT_PHONE_E164 ?? ""));
  const testOnlyEnvironment = env.TEST_ONLY_ENVIRONMENT === "true";
  if (testOnlyEnvironment) {
    hardBlocks.push({
      code: "TEST_ONLY_ENVIRONMENT",
      message: "This deployment is locked to clearly labelled Test Mode sessions.",
    });
  }
  const liveSmsReady =
    env.APP_ENV === "production" &&
    !testOnlyEnvironment &&
    provider === "twilio" &&
    env.ALERTS_LIVE === "true" &&
    credentialsConfigured &&
    emergencyContactPhoneConfigured;
  const pushProvider = env.PUSH_PROVIDER ?? "mock";
  const vapidConfigured = Boolean(
    env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_KEY && env.VAPID_SUBJECT,
  );
  const contactPushConfigured =
    !contactPushSelected ||
    (contactPushSubscriptionCount > 0 &&
      contactPushCredentialCoverageReady &&
      (pushProvider === "mock" || (pushProvider === "webpush" && vapidConfigured)));
  const contactPushTestConfirmed =
    contactPushTestPolicy.valid &&
    contactPushSubscriptionCount > 0 &&
    contactPushConfirmedSubscriptionCount === contactPushSubscriptionCount &&
    isFresh(
      lastConfirmedContactPushTestAt,
      new Date(contactCoverageUntil),
      maxContactPushTestAgeDays * 24 * 60 * 60,
    );
  const liveContactPushReady =
    env.APP_ENV === "production" &&
    !testOnlyEnvironment &&
    env.CONTACT_PUSH_LIVE === "true" &&
    pushProvider === "webpush" &&
    vapidConfigured &&
    contactPushSubscriptionCount > 0 &&
    contactPushCredentialCoverageReady &&
    contactPushTestPolicy.valid &&
    contactPushTestConfirmed;
  const testContactPushReady =
    !contactPushSelected ||
    (contactPushSubscriptionCount > 0 &&
      contactPushCredentialCoverageReady &&
      (pushProvider === "mock" ||
        (pushProvider === "webpush" && vapidConfigured && env.CONTACT_PUSH_LIVE === "true")));
  const realChannelReady = channelSelection.channels.every((channel) =>
    channel === "sms" ? liveSmsReady : liveContactPushReady,
  );
  const testChannelReady = channelSelection.channels.every((channel) =>
    channel === "sms" ? testSmsPathReady : testContactPushReady,
  );
  if (!realChannelReady) {
    hardBlocks.push({
      code: "LIVE_CONTACT_PATH_UNAVAILABLE",
      message:
        "Every selected real emergency-contact channel must be live, configured, and recently tested.",
    });
  }
  if (!testChannelReady) {
    hardBlocks.push({
      code: "TEST_CONTACT_PATH_UNAVAILABLE",
      message:
        "Every selected Test Mode contact channel requires a safe mock path or an explicitly enabled live test path.",
    });
  }
  if (!realChannelReady) {
    warnings.push({
      code: "MOCK_ALERTS",
      message:
        "Real contact alerting is not ready. External Test Mode notifications, when enabled, must say TEST ONLY — NO EMERGENCY.",
    });
  }
  if (contactPushSelected && !contactPushTestConfirmed) {
    hardBlocks.push({
      code: "CONTACT_PUSH_TEST_STALE",
      message: `Every active contact push subscription needs a current-key confirmation that remains within the ${maxContactPushTestAgeDays}-day test window through the maximum sailing and alert period.`,
    });
  }
  const pushConfigured = pushProvider === "webpush" && vapidConfigured && pushSubscriptionCount > 0;
  if (!pushConfigured) {
    warnings.push({
      code: "PUSH_UNAVAILABLE",
      message: "Owner Web Push reminders are not configured on an active device.",
    });
  }
  if (smsSelected && !lastSuccessfulSmsTestAt) {
    warnings.push({
      code: "SMS_TEST_NOT_CONFIRMED",
      message: "No provider-accepted real SMS test has been recorded.",
    });
  }
  return {
    canStartRealSession:
      d1Reachable &&
      securitySecretsReady &&
      schedulerHealthy &&
      channelSelection.valid &&
      contactNameConfigured &&
      ownerPhoneConfigured &&
      emergencyNumbersConfigured &&
      (!smsSelected || emergencyContactPhoneConfigured) &&
      (!contactPushSelected || contactPushSubscriptionCount > 0) &&
      (!contactPushSelected || contactPushCredentialCoverageReady) &&
      (!contactPushSelected || contactPushTestPolicy.valid) &&
      configuredRetention.valid &&
      realChannelReady,
    canStartTestSession:
      d1Reachable &&
      securitySecretsReady &&
      schedulerHealthy &&
      channelSelection.valid &&
      contactNameConfigured &&
      ownerPhoneConfigured &&
      emergencyNumbersConfigured &&
      (!smsSelected || emergencyContactPhoneConfigured) &&
      (!contactPushSelected || contactPushSubscriptionCount > 0) &&
      (!contactPushSelected || contactPushCredentialCoverageReady) &&
      configuredRetention.valid &&
      testChannelReady,
    hardBlocks,
    warnings,
    checks: {
      serverReachable: true,
      d1Reachable,
      securitySecretsConfigured: securitySecretsReady,
      schedulerHealthy,
      emergencyContactConfigured:
        contactNameConfigured &&
        (!smsSelected || emergencyContactPhoneConfigured) &&
        (!contactPushSelected ||
          (contactPushSubscriptionCount > 0 && contactPushCredentialCoverageReady)),
      ownerPhoneConfigured,
      contactChannelsValid: channelSelection.valid,
      contactPushConfigured,
      contactPushSubscriptionCount,
      contactPushCoveredSubscriptionCount,
      contactPushConfirmedSubscriptionCount,
      contactPushCredentialCoverageReady,
      contactPushTestConfirmed,
      realContactAlertPathReady: realChannelReady,
      testContactAlertPathReady: testChannelReady,
      smsProviderConfigured,
      testSmsPathReady,
      pushConfigured,
      pushSubscriptionCount,
    },
    schedulerHeartbeatAt: heartbeat,
    emergencyContactMasked: maskPhone(env.EMERGENCY_CONTACT_PHONE_E164),
    lastSuccessfulSmsTestAt,
    lastConfirmedContactPushTestAt,
  };
}
