import type { Env } from "../env";
import { contactPushTestAgePolicy } from "./contact-readiness";
import { sha256 } from "../security/crypto";

type ProviderKind = "mock" | "webpush";

export type SessionPushSnapshotPlan = {
  mode: "real" | "test";
  providerKind: ProviderKind;
  vapidPublicKeyHash: string | null;
  nowIso: string;
  coverageUntilIso: string;
  confirmationCutoffIso: string | null;
  providerReady: boolean;
};

export async function buildSessionPushSnapshotPlan(
  env: Env,
  input: {
    mode: "real" | "test";
    now: Date;
    expectedReturnAt: Date;
    graceSeconds: number;
    followupSeconds: number;
  },
): Promise<SessionPushSnapshotPlan> {
  const provider = env.PUSH_PROVIDER ?? "mock";
  const providerKind: ProviderKind = provider === "webpush" ? "webpush" : "mock";
  const vapidConfigured = Boolean(
    env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_KEY && env.VAPID_SUBJECT,
  );
  const policy = contactPushTestAgePolicy(env);
  const coverageUntil = new Date(
    input.expectedReturnAt.getTime() + (input.graceSeconds + input.followupSeconds) * 1_000,
  );
  const realProviderReady =
    input.mode === "real" &&
    env.APP_ENV === "production" &&
    env.TEST_ONLY_ENVIRONMENT !== "true" &&
    env.CONTACT_PUSH_LIVE === "true" &&
    provider === "webpush" &&
    vapidConfigured &&
    policy.valid;
  const testProviderReady =
    input.mode === "test" &&
    (provider === "mock" ||
      (provider === "webpush" && env.CONTACT_PUSH_LIVE === "true" && vapidConfigured));
  const vapidPublicKeyHash =
    providerKind === "webpush" && env.VAPID_PUBLIC_KEY ? await sha256(env.VAPID_PUBLIC_KEY) : null;
  return {
    mode: input.mode,
    providerKind,
    vapidPublicKeyHash,
    nowIso: input.now.toISOString(),
    coverageUntilIso: coverageUntil.toISOString(),
    confirmationCutoffIso:
      input.mode === "real"
        ? new Date(coverageUntil.getTime() - policy.days * 24 * 60 * 60_000).toISOString()
        : null,
    providerReady: input.mode === "real" ? realProviderReady : testProviderReady,
  };
}

export function sessionPushEligibility(plan: SessionPushSnapshotPlan): {
  sql: string;
  bindings: Array<string | number | null>;
} {
  if (!plan.providerReady) return { sql: "0 = 1", bindings: [] };
  const activeSubscription = `p.revoked_at IS NULL AND d.revoked_at IS NULL AND d.expires_at > ?`;
  if (plan.mode === "real") {
    return {
      sql: `EXISTS (
              SELECT 1 FROM contact_push_subscriptions p
              JOIN contact_device_sessions d ON d.id = p.contact_device_session_id
              WHERE ${activeSubscription}
            )
            AND NOT EXISTS (
              SELECT 1 FROM contact_push_subscriptions p
              JOIN contact_device_sessions d ON d.id = p.contact_device_session_id
              WHERE ${activeSubscription}
                AND (
                  d.expires_at <= ? OR NOT EXISTS (
                    SELECT 1 FROM contact_push_test_deliveries t
                     WHERE t.contact_push_subscription_id = p.id
                       AND t.status = 'confirmed' AND t.provider_kind = 'webpush'
                       AND t.vapid_public_key_hash = ? AND t.confirmed_at >= ?
                  )
                )
            )`,
      bindings: [
        plan.nowIso,
        plan.nowIso,
        plan.coverageUntilIso,
        plan.vapidPublicKeyHash,
        plan.confirmationCutoffIso,
      ],
    };
  }
  return {
    sql: `EXISTS (
            SELECT 1 FROM contact_push_subscriptions p
            JOIN contact_device_sessions d ON d.id = p.contact_device_session_id
            WHERE ${activeSubscription}
          )
          AND NOT EXISTS (
            SELECT 1 FROM contact_push_subscriptions p
            JOIN contact_device_sessions d ON d.id = p.contact_device_session_id
            WHERE ${activeSubscription} AND d.expires_at <= ?
          )`,
    bindings: [plan.nowIso, plan.nowIso, plan.coverageUntilIso],
  };
}

export function sessionPushSnapshotStatement(
  env: Env,
  sessionId: string,
  plan: SessionPushSnapshotPlan,
): D1PreparedStatement {
  if (plan.mode === "real") {
    return env.DB.prepare(
      `INSERT INTO sailing_session_contact_push_recipients(
         sailing_session_id, contact_push_subscription_id, selected_at,
         provider_kind, vapid_public_key_hash
       )
       SELECT ?, p.id, ?, 'webpush', ?
         FROM contact_push_subscriptions p
         JOIN contact_device_sessions d ON d.id = p.contact_device_session_id
        WHERE EXISTS (SELECT 1 FROM sailing_sessions s WHERE s.id = ?)
          AND p.revoked_at IS NULL AND d.revoked_at IS NULL AND d.expires_at > ?
          AND d.expires_at > ?
          AND EXISTS (
            SELECT 1 FROM contact_push_test_deliveries t
             WHERE t.contact_push_subscription_id = p.id
               AND t.status = 'confirmed' AND t.provider_kind = 'webpush'
               AND t.vapid_public_key_hash = ? AND t.confirmed_at >= ?
          )`,
    ).bind(
      sessionId,
      plan.nowIso,
      plan.vapidPublicKeyHash,
      sessionId,
      plan.nowIso,
      plan.coverageUntilIso,
      plan.vapidPublicKeyHash,
      plan.confirmationCutoffIso,
    );
  }
  return env.DB.prepare(
    `INSERT INTO sailing_session_contact_push_recipients(
       sailing_session_id, contact_push_subscription_id, selected_at,
       provider_kind, vapid_public_key_hash
     )
     SELECT ?, p.id, ?, ?, ?
       FROM contact_push_subscriptions p
       JOIN contact_device_sessions d ON d.id = p.contact_device_session_id
      WHERE EXISTS (SELECT 1 FROM sailing_sessions s WHERE s.id = ?)
        AND p.revoked_at IS NULL AND d.revoked_at IS NULL AND d.expires_at > ?
        AND d.expires_at > ?`,
  ).bind(
    sessionId,
    plan.nowIso,
    plan.providerKind,
    plan.vapidPublicKeyHash,
    sessionId,
    plan.nowIso,
    plan.coverageUntilIso,
  );
}
