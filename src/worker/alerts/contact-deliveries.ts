import type { EmergencyContactChannels } from "../../shared/types/api";
import type { Env } from "../env";
import { randomId, sha256 } from "../security/crypto";
import { sessionContactAlertChannels } from "./contact-channels";

export type ContactDeliveryAlertType = "missed" | "followup" | "resolution" | "sos" | "start_link";

export const UNAVAILABLE_CONTACT_PUSH_RECIPIENT_KEY = "unavailable_contact_push";
export const CONTACT_PUSH_SUBSCRIPTION_MISSING_ERROR = "CONTACT_PUSH_SUBSCRIPTION_MISSING";

async function snapshottedContactPushPath(
  env: Env,
  sessionMode: "real" | "test",
): Promise<{ predicate: string; bindings: Array<string | null> }> {
  const provider = env.PUSH_PROVIDER ?? "mock";
  const vapidReady = Boolean(env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_KEY && env.VAPID_SUBJECT);
  const pathReady =
    sessionMode === "real"
      ? env.APP_ENV === "production" &&
        env.TEST_ONLY_ENVIRONMENT !== "true" &&
        env.CONTACT_PUSH_LIVE === "true" &&
        provider === "webpush" &&
        vapidReady
      : provider === "mock" ||
        (provider === "webpush" && env.CONTACT_PUSH_LIVE === "true" && vapidReady);
  if (!pathReady || (provider !== "mock" && provider !== "webpush")) {
    return { predicate: "0 = 1", bindings: [] };
  }
  const vapidHash =
    provider === "webpush" && env.VAPID_PUBLIC_KEY ? await sha256(env.VAPID_PUBLIC_KEY) : null;
  return {
    predicate:
      "r.provider_kind = ? AND ((r.provider_kind = 'mock' AND r.vapid_public_key_hash IS NULL) OR r.vapid_public_key_hash = ?)",
    bindings: [provider, vapidHash],
  };
}

export async function contactDeliveryStatements(
  env: Env,
  input: {
    sessionId: string;
    checkinCycle: number;
    alertType: ContactDeliveryAlertType;
    contactChannels: EmergencyContactChannels;
    sessionMode: "real" | "test";
    nowIso: string;
  },
): Promise<D1PreparedStatement[]> {
  const channels = sessionContactAlertChannels(input.contactChannels);
  const statements: D1PreparedStatement[] = [];
  if (channels.includes("sms")) {
    statements.push(
      env.DB.prepare(
        `INSERT OR IGNORE INTO alert_deliveries(
          id, sailing_session_id, checkin_cycle, alert_type, channel, recipient_kind,
          recipient_key, status, next_attempt_at, created_at
        ) VALUES (?, ?, ?, ?, 'sms', 'emergency_contact',
                  'emergency_contact', 'pending', ?, ?)`,
      ).bind(
        randomId(),
        input.sessionId,
        input.checkinCycle,
        input.alertType,
        input.nowIso,
        input.nowIso,
      ),
    );
  }
  if (channels.includes("push")) {
    const path = await snapshottedContactPushPath(env, input.sessionMode);
    const eligibleSnapshotSql = `SELECT r.contact_push_subscription_id
          FROM sailing_session_contact_push_recipients r
          JOIN contact_push_subscriptions p ON p.id = r.contact_push_subscription_id
          JOIN contact_device_sessions d ON d.id = p.contact_device_session_id
         WHERE r.sailing_session_id = ?
           AND p.revoked_at IS NULL AND d.revoked_at IS NULL
           AND ${path.predicate}`;
    const unavailableSnapshotSql = `SELECT r.contact_push_subscription_id
          FROM sailing_session_contact_push_recipients r
         WHERE r.sailing_session_id = ?
           AND NOT EXISTS (
             SELECT 1
               FROM contact_push_subscriptions p
               JOIN contact_device_sessions d ON d.id = p.contact_device_session_id
              WHERE p.id = r.contact_push_subscription_id
                AND p.revoked_at IS NULL AND d.revoked_at IS NULL
                AND ${path.predicate}
           )`;
    statements.push(
      env.DB.prepare(
        `INSERT OR IGNORE INTO alert_deliveries(
          id, sailing_session_id, checkin_cycle, alert_type, channel, recipient_kind,
          recipient_key, status, next_attempt_at, created_at
        )
        SELECT lower(hex(randomblob(16))), ?, ?, ?, 'push', 'emergency_contact',
               eligible.contact_push_subscription_id, 'pending', ?, ?
          FROM (${eligibleSnapshotSql}) eligible`,
      ).bind(
        input.sessionId,
        input.checkinCycle,
        input.alertType,
        input.nowIso,
        input.nowIso,
        input.sessionId,
        ...path.bindings,
      ),
      // Preserve one auditable result for every concrete recipient captured at
      // session start. A single generic channel sentinel would hide partial
      // fan-out failures and could make a multi-recipient SOS look successful.
      env.DB.prepare(
        `INSERT OR IGNORE INTO alert_deliveries(
          id, sailing_session_id, checkin_cycle, alert_type, channel, recipient_kind,
          recipient_key, status, next_attempt_at, last_error_code, created_at
        )
        SELECT lower(hex(randomblob(16))), ?, ?, ?, 'push', 'emergency_contact',
               unavailable.contact_push_subscription_id,
               'permanent_failure', ?, ?, ?
          FROM (${unavailableSnapshotSql}) unavailable`,
      ).bind(
        input.sessionId,
        input.checkinCycle,
        input.alertType,
        input.nowIso,
        CONTACT_PUSH_SUBSCRIPTION_MISSING_ERROR,
        input.nowIso,
        input.sessionId,
        ...path.bindings,
      ),
      // A generic sentinel is retained only for a legacy/corrupt session that
      // selected contact push without any recipient snapshot at all.
      env.DB.prepare(
        `INSERT OR IGNORE INTO alert_deliveries(
          id, sailing_session_id, checkin_cycle, alert_type, channel, recipient_kind,
          recipient_key, status, next_attempt_at, last_error_code, created_at
        )
        SELECT ?, ?, ?, ?, 'push', 'emergency_contact', ?,
               'permanent_failure', ?, ?, ?
         WHERE EXISTS (SELECT 1 FROM sailing_sessions s WHERE s.id = ?)
           AND NOT EXISTS (
             SELECT 1 FROM sailing_session_contact_push_recipients r
              WHERE r.sailing_session_id = ?
           )`,
      ).bind(
        randomId(),
        input.sessionId,
        input.checkinCycle,
        input.alertType,
        UNAVAILABLE_CONTACT_PUSH_RECIPIENT_KEY,
        input.nowIso,
        CONTACT_PUSH_SUBSCRIPTION_MISSING_ERROR,
        input.nowIso,
        input.sessionId,
        input.sessionId,
      ),
    );
  }
  return statements;
}

export async function enqueueContactDeliveries(
  env: Env,
  input: Parameters<typeof contactDeliveryStatements>[1],
): Promise<number> {
  const statements = await contactDeliveryStatements(env, input);
  if (statements.length === 0) return 0;
  const results = await env.DB.batch(statements);
  return results.reduce((total, result) => total + (result.meta.changes ?? 0), 0);
}
