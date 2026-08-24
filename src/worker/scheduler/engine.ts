import { DEFAULTS, TEST_SMS_PREFIX } from "../../shared/constants";
import { getLatestLocation, getSessionRow, type SessionRow } from "../db/sessions";
import type { Env } from "../env";
import {
  followupSms,
  missedSms,
  resolutionSms,
  sosSms,
  startLinkSms,
  testSms,
} from "../alerts/messages";
import {
  classifyProviderError,
  createSmsProvider,
  SmsProviderError,
  type SmsProvider,
} from "../alerts/sms-provider";
import {
  CONTACT_PUSH_SUBSCRIPTION_MISSING_ERROR,
  enqueueContactDeliveries,
  UNAVAILABLE_CONTACT_PUSH_RECIPIENT_KEY,
} from "../alerts/contact-deliveries";
import { buildPublicToken, randomId, sha256 } from "../security/crypto";
import type { Clock } from "../services/clock";
import { systemClock } from "../services/clock";
import { retentionPolicy } from "../services/retention-policy";
import { retentionCutoffs } from "./timeline";
import {
  classifyPushError,
  createPushProvider,
  PushProviderError,
  type PushProvider,
} from "../push/provider";
import { contactPushTestAgePolicy } from "../push/contact-readiness";

type AlertType =
  | "pre_reminder"
  | "due_reminder"
  | "missed"
  | "followup"
  | "resolution"
  | "sos"
  | "start_link"
  | "test";

type DeliveryRow = {
  id: string;
  sailing_session_id: string;
  checkin_cycle: number;
  alert_type: AlertType;
  channel: "sms" | "push";
  recipient_kind: "owner" | "emergency_contact";
  recipient_key: string;
  status: string;
  attempt_count: number;
  claim_token: string | null;
  provider_message_id?: string | null;
  sent_at?: string | null;
  side_effects_applied_at?: string | null;
};

const MAX_AMBIGUOUS_CONTACT_ATTEMPTS = 3;
const AMBIGUOUS_SMS_RETRY_DELAYS_SECONDS = [120, 300] as const;

export type SchedulerResult = {
  enqueued: number;
  accepted: number;
  retried: number;
  failed: number;
  cancelled: number;
};

async function heartbeat(env: Env, key: string, value: string): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO system_health(key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  )
    .bind(key, value, value)
    .run();
}

function dueAt(row: SessionRow): number | null {
  if (!row.next_checkin_due_at) return null;
  const value = Date.parse(row.next_checkin_due_at);
  return Number.isFinite(value) ? value : null;
}

async function enqueue(
  env: Env,
  row: SessionRow,
  type: AlertType,
  channel: "sms" | "push",
  recipientKey: string,
  recipientKind: "owner" | "emergency_contact",
  nowIso: string,
): Promise<number> {
  const result = await env.DB.prepare(
    `INSERT OR IGNORE INTO alert_deliveries(
      id, sailing_session_id, checkin_cycle, alert_type, channel, recipient_kind,
      recipient_key, status, next_attempt_at, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
  )
    .bind(
      randomId(),
      row.id,
      row.checkin_cycle,
      type,
      channel,
      recipientKind,
      recipientKey,
      nowIso,
      nowIso,
    )
    .run();
  return result.meta.changes ?? 0;
}

async function enqueueContactFollowup(
  env: Env,
  row: SessionRow,
  channel: "sms" | "push",
  recipientKey: string,
  recipientUnavailable: boolean,
  nowIso: string,
): Promise<number> {
  if (channel !== "push" || !recipientUnavailable) {
    return enqueue(env, row, "followup", channel, recipientKey, "emergency_contact", nowIso);
  }
  const result = await env.DB.prepare(
    `INSERT OR IGNORE INTO alert_deliveries(
      id, sailing_session_id, checkin_cycle, alert_type, channel, recipient_kind,
      recipient_key, status, next_attempt_at, last_error_code, created_at
    ) VALUES (?, ?, ?, 'followup', 'push', 'emergency_contact', ?,
              'permanent_failure', ?, ?, ?)`,
  )
    .bind(
      randomId(),
      row.id,
      row.checkin_cycle,
      recipientKey,
      nowIso,
      CONTACT_PUSH_SUBSCRIPTION_MISSING_ERROR,
      nowIso,
    )
    .run();
  return result.meta.changes ?? 0;
}

async function enqueueForSession(env: Env, row: SessionRow, now: Date): Promise<number> {
  const due = dueAt(row);
  if (row.status !== "active" || due === null) return 0;
  const nowMs = now.getTime();
  const graceAt = due + row.grace_seconds * 1_000;
  const nowIso = now.toISOString();
  let count = 0;
  if (row.alert_state === "sos") {
    // SOS state is durable. Re-enqueueing here heals a crash between recording
    // the SOS and creating its provider jobs; the unique delivery identity
    // keeps repeated Cron invocations idempotent.
    return enqueueContactDeliveries(env, {
      sessionId: row.id,
      checkinCycle: row.checkin_cycle,
      alertType: "sos",
      contactChannels: row.contact_channels,
      sessionMode: row.mode,
      nowIso,
    });
  }
  const pushSubscriptions = await env.DB.prepare(
    `SELECT p.id FROM push_subscriptions p
      JOIN owner_device_sessions d ON d.id = p.owner_device_session_id
     WHERE p.revoked_at IS NULL AND d.revoked_at IS NULL AND d.expires_at > ?`,
  )
    .bind(nowIso)
    .all<{ id: string }>();

  if (nowMs >= due - row.reminder_lead_seconds * 1_000 && nowMs < due) {
    for (const subscription of pushSubscriptions.results) {
      count += await enqueue(env, row, "pre_reminder", "push", subscription.id, "owner", nowIso);
    }
  }
  if (nowMs >= due) {
    for (const subscription of pushSubscriptions.results) {
      count += await enqueue(env, row, "due_reminder", "push", subscription.id, "owner", nowIso);
    }
  }
  if (nowMs >= graceAt) {
    await env.DB.prepare(
      `UPDATE sailing_sessions SET alert_state = 'missed', updated_at = ?
        WHERE id = ? AND status = 'active' AND checkin_cycle = ? AND alert_state != 'sos'`,
    )
      .bind(nowIso, row.id, row.checkin_cycle)
      .run();
    count += await enqueueContactDeliveries(env, {
      sessionId: row.id,
      checkinCycle: row.checkin_cycle,
      alertType: "missed",
      contactChannels: row.contact_channels,
      sessionMode: row.mode,
      nowIso,
    });
  }
  if (row.alert_state === "missed") {
    const firstDeliveries = await env.DB.prepare(
      `SELECT channel, recipient_key, status, attempt_count, provider_message_id, sent_at,
              claimed_at, provider_status_updated_at, last_error_code, created_at
         FROM alert_deliveries
        WHERE sailing_session_id = ? AND checkin_cycle = ? AND alert_type = 'missed'
          AND recipient_kind = 'emergency_contact'`,
    )
      .bind(row.id, row.checkin_cycle)
      .all<{
        channel: "sms" | "push";
        recipient_key: string;
        status: string;
        attempt_count: number;
        provider_message_id: string | null;
        sent_at: string | null;
        claimed_at: string | null;
        provider_status_updated_at: string | null;
        last_error_code: string | null;
        created_at: string;
      }>();
    for (const delivery of firstDeliveries.results) {
      const mayHaveReachedContact =
        delivery.status === "accepted" ||
        (delivery.status === "ambiguous" && delivery.provider_message_id !== null);
      const acceptedAtMs = delivery.sent_at ? Date.parse(delivery.sent_at) : Number.NaN;
      const acceptedFollowupDue =
        mayHaveReachedContact &&
        Number.isFinite(acceptedAtMs) &&
        nowMs >= acceptedAtMs + row.followup_seconds * 1_000;
      const firstAttemptExhausted =
        delivery.status === "permanent_failure" ||
        delivery.status === "cancelled" ||
        (delivery.status === "ambiguous" &&
          delivery.provider_message_id === null &&
          delivery.attempt_count >= MAX_AMBIGUOUS_CONTACT_ATTEMPTS);
      const exhaustedAt =
        delivery.provider_status_updated_at ?? delivery.claimed_at ?? delivery.created_at;
      const exhaustedAtMs = Date.parse(exhaustedAt);
      const failedFirstAlertFallbackDue =
        !mayHaveReachedContact &&
        firstAttemptExhausted &&
        Number.isFinite(exhaustedAtMs) &&
        nowMs >= exhaustedAtMs + row.followup_seconds * 1_000;
      if (acceptedFollowupDue || failedFirstAlertFallbackDue) {
        count += await enqueueContactFollowup(
          env,
          row,
          delivery.channel,
          delivery.recipient_key,
          delivery.recipient_key === UNAVAILABLE_CONTACT_PUSH_RECIPIENT_KEY ||
            delivery.last_error_code === CONTACT_PUSH_SUBSCRIPTION_MISSING_ERROR,
          nowIso,
        );
      }
    }
  }
  return count;
}

function pushTagForDelivery(delivery: DeliveryRow): string {
  const sessionFragment = delivery.sailing_session_id.replace(/[^A-Za-z0-9]/gu, "").slice(0, 16);
  const cycle = Math.max(0, delivery.checkin_cycle).toString(36);
  const recipient = delivery.recipient_kind === "owner" ? "o" : "c";
  // One session/cycle/recipient tag makes due replace pre-reminder and makes a
  // follow-up or resolution replace the older contact alarm. Sixty-four bits
  // of the random session ID keep the topic compact without using private data.
  return `sc-${sessionFragment}-${cycle}-${recipient}`.slice(0, 32);
}

async function isStillRelevant(env: Env, delivery: DeliveryRow): Promise<SessionRow | null> {
  const row = await getSessionRow(env.DB, delivery.sailing_session_id);
  if (!row) return null;
  if (delivery.alert_type === "test") return row;
  if (delivery.alert_type === "resolution") {
    return row.status === "ended" || row.alert_state === "resolved" ? row : null;
  }
  // An SOS is an explicit, session-scoped distress action. A later check-in or end may
  // require a resolution, but it must not erase an SOS that was already queued.
  if (delivery.alert_type === "sos") return row;
  if (delivery.alert_type === "start_link") return row.status === "active" ? row : null;
  if (row.status !== "active" || row.checkin_cycle !== delivery.checkin_cycle) return null;
  if (["missed", "followup"].includes(delivery.alert_type) && row.alert_state !== "missed")
    return null;
  return row;
}

async function messageForDelivery(
  env: Env,
  delivery: DeliveryRow,
  row: SessionRow,
  now: Date,
): Promise<string> {
  const ownerName = env.OWNER_DISPLAY_NAME ?? DEFAULTS.ownerDisplayName;
  if (delivery.alert_type === "test") return testSms(ownerName);
  if (delivery.alert_type === "resolution") {
    return resolutionSms(ownerName, row.resolved_at ?? row.ended_at ?? now.toISOString());
  }
  const selector = row.public_token_selector;
  if (!selector || !row.public_token_hash) {
    throw new SmsProviderError(
      "The private responder link is unavailable for this alert.",
      "PUBLIC_LINK_UNAVAILABLE",
      "permanent",
    );
  }
  const token = await buildPublicToken(
    env.TOKEN_HASH_SECRET,
    row.id,
    selector,
    row.public_token_version,
  );
  const publicUrl = `${env.APP_ORIGIN.replace(/\/$/u, "")}/s/${encodeURIComponent(token)}`;
  const location = await getLatestLocation(env.DB, row.id);
  switch (delivery.alert_type) {
    case "missed":
      return missedSms({
        ownerName,
        session: row,
        location,
        publicUrl,
        maritimePhone: env.MARITIME_RESCUE_PHONE ?? "+3582941000",
        emergencyPhone: env.GENERAL_EMERGENCY_PHONE ?? "112",
      });
    case "followup":
      return followupSms({ ownerName, session: row, location, publicUrl, now });
    case "sos":
      return sosSms({ ownerName, session: row, location, publicUrl });
    case "start_link":
      return startLinkSms(ownerName, row, publicUrl);
    default:
      return "SailCheck owner reminder";
  }
}

async function pushContentForDelivery(
  env: Env,
  delivery: DeliveryRow,
  row: SessionRow,
): Promise<{ title: string; body: string; navigate: string; badge: number }> {
  if (delivery.recipient_kind === "owner") {
    const urgent = delivery.alert_type === "due_reminder";
    return {
      title: urgent ? "SailCheck check-in due now" : "SailCheck reminder",
      body: urgent
        ? "Open SailCheck and wait for the server to confirm I’M OK."
        : "Your next solo-sailing check-in is due soon.",
      navigate: `${env.APP_ORIGIN.replace(/\/$/u, "")}/active`,
      badge: 1,
    };
  }
  const ownerName = env.OWNER_DISPLAY_NAME ?? DEFAULTS.ownerDisplayName;
  if (delivery.alert_type === "resolution") {
    // A resolution must remain deliverable even if the responder link was
    // manually revoked after the incident. It contains no location data.
    return {
      title: "Sailing alert resolved",
      body: `${ownerName} checked in or ended the session safely. No further alert is active for that incident.`,
      navigate: `${env.APP_ORIGIN.replace(/\/$/u, "")}/contact-setup`,
      badge: 0,
    };
  }
  const selector = row.public_token_selector;
  if (!selector || !row.public_token_hash) {
    throw new PushProviderError(
      "The private responder link is unavailable for this contact alert.",
      "PUBLIC_LINK_UNAVAILABLE",
      "permanent",
    );
  }
  const token = await buildPublicToken(
    env.TOKEN_HASH_SECRET,
    row.id,
    selector,
    row.public_token_version,
  );
  const navigate = `${env.APP_ORIGIN.replace(/\/$/u, "")}/s/${encodeURIComponent(token)}`;
  switch (delivery.alert_type) {
    case "missed":
      return {
        title: "Sailing check-in missed",
        body: `${ownerName} missed a check-in aboard ${row.boat_name}. Open the last server-received position and its age.`,
        navigate,
        badge: 1,
      };
    case "followup":
      return {
        title: "Sailing alert still unresolved",
        body: `${ownerName} still has not checked in. Open the read-only sailing status now.`,
        navigate,
        badge: 1,
      };
    case "sos":
      return {
        title: `Sailing SOS from ${ownerName}`,
        body: `${ownerName} deliberately triggered a SailCheck SOS. Try calling first and open the last transmitted position.`,
        navigate,
        badge: 1,
      };
    case "start_link":
      return {
        title: "Solo sailing session started",
        body: `${ownerName} started a sail aboard ${row.boat_name}. Open the read-only status link.`,
        navigate,
        badge: 1,
      };
    default:
      throw new PushProviderError(
        "Unsupported emergency-contact push type.",
        "CONTACT_PUSH_TYPE_INVALID",
        "permanent",
      );
  }
}

async function reconcileAcceptedIncidents(env: Env, nowIso: string): Promise<number> {
  const incidents = await env.DB.prepare(
    `SELECT DISTINCT a.sailing_session_id, a.checkin_cycle, a.channel, a.recipient_key
       FROM alert_deliveries a
       JOIN sailing_sessions s ON s.id = a.sailing_session_id
      WHERE a.alert_type IN ('missed', 'followup', 'sos')
        AND a.recipient_kind = 'emergency_contact'
        AND a.status IN ('accepted', 'ambiguous')
        AND (s.status = 'ended' OR s.alert_state = 'resolved')`,
  ).all<{
    sailing_session_id: string;
    checkin_cycle: number;
    channel: "sms" | "push";
    recipient_key: string;
  }>();
  let enqueued = 0;
  for (const incident of incidents.results) {
    const results = await env.DB.batch([
      env.DB.prepare(
        `INSERT OR IGNORE INTO alert_deliveries(
          id, sailing_session_id, checkin_cycle, alert_type, channel, recipient_kind,
          recipient_key, status, next_attempt_at, created_at
        ) VALUES (?, ?, ?, 'resolution', ?, 'emergency_contact',
                  ?, 'pending', ?, ?)`,
      ).bind(
        randomId(),
        incident.sailing_session_id,
        incident.checkin_cycle,
        incident.channel,
        incident.recipient_key,
        nowIso,
        nowIso,
      ),
      env.DB.prepare(
        `UPDATE alert_deliveries SET status = 'pending', attempt_count = 0,
          next_attempt_at = ?, last_error_code = NULL, claim_expires_at = NULL, claim_token = NULL
          WHERE sailing_session_id = ? AND checkin_cycle = ? AND alert_type = 'resolution'
            AND channel = ? AND recipient_key = ? AND status = 'cancelled'`,
      ).bind(
        nowIso,
        incident.sailing_session_id,
        incident.checkin_cycle,
        incident.channel,
        incident.recipient_key,
      ),
    ]);
    enqueued += (results[0]?.meta.changes ?? 0) + (results[1]?.meta.changes ?? 0);
  }
  return enqueued;
}

function retryDelaySeconds(attempt: number): number {
  return [60, 120, 300, 600, 900][Math.min(Math.max(0, attempt - 1), 4)] ?? 900;
}

function ambiguousSmsRetryDelaySeconds(attempt: number): number {
  return (
    AMBIGUOUS_SMS_RETRY_DELAYS_SECONDS[
      Math.min(Math.max(0, attempt - 1), AMBIGUOUS_SMS_RETRY_DELAYS_SECONDS.length - 1)
    ] ?? 300
  );
}

async function applyAcceptedContactSideEffects(
  env: Env,
  delivery: DeliveryRow,
  acceptedAt: string,
): Promise<void> {
  const statements: D1PreparedStatement[] = [];
  if (["missed", "followup", "sos", "start_link"].includes(delivery.alert_type)) {
    statements.push(
      env.DB.prepare(
        `UPDATE sailing_sessions SET contact_notified_at = COALESCE(contact_notified_at, ?), updated_at = ?
          WHERE id = ?`,
      ).bind(acceptedAt, acceptedAt, delivery.sailing_session_id),
    );
  }
  if (delivery.alert_type === "missed") {
    statements.push(
      env.DB.prepare(
        `UPDATE sailing_sessions SET first_alert_sent_at = COALESCE(first_alert_sent_at, ?), updated_at = ?
          WHERE id = ? AND status = 'active' AND checkin_cycle = ? AND alert_state = 'missed'`,
      ).bind(acceptedAt, acceptedAt, delivery.sailing_session_id, delivery.checkin_cycle),
    );
  }
  if (delivery.alert_type === "followup") {
    statements.push(
      env.DB.prepare(
        `UPDATE sailing_sessions SET followup_alert_sent_at = COALESCE(followup_alert_sent_at, ?), updated_at = ?
          WHERE id = ? AND status = 'active' AND checkin_cycle = ? AND alert_state = 'missed'`,
      ).bind(acceptedAt, acceptedAt, delivery.sailing_session_id, delivery.checkin_cycle),
    );
  }
  if (delivery.alert_type === "test" && delivery.channel === "sms") {
    statements.push(
      env.DB.prepare(
        `INSERT INTO system_health(key, value, updated_at) VALUES ('last_successful_sms_test_at', ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      ).bind(acceptedAt, acceptedAt),
    );
  }
  if (["missed", "followup", "sos", "start_link"].includes(delivery.alert_type)) {
    statements.push(
      env.DB.prepare(
        `INSERT OR IGNORE INTO alert_deliveries(
          id, sailing_session_id, checkin_cycle, alert_type, channel, recipient_kind,
          recipient_key, status, next_attempt_at, created_at
        ) SELECT ?, id, ?, 'resolution', ?, 'emergency_contact',
                 ?, 'pending', ?, ?
            FROM sailing_sessions
           WHERE id = ? AND (
             status = 'ended' OR
             (? IN ('missed', 'followup', 'sos') AND alert_state = 'resolved')
           )`,
      ).bind(
        randomId(),
        delivery.checkin_cycle,
        delivery.channel,
        delivery.recipient_key,
        acceptedAt,
        acceptedAt,
        delivery.sailing_session_id,
        delivery.alert_type,
      ),
    );
  }
  statements.push(
    env.DB.prepare(
      `UPDATE alert_deliveries SET side_effects_applied_at = ?
        WHERE id = ? AND (status = 'accepted' OR
          (status = 'ambiguous' AND provider_message_id IS NOT NULL))`,
    ).bind(acceptedAt, delivery.id),
  );
  await env.DB.batch(statements);
}

async function reconcileAcceptedContactSideEffects(env: Env, nowIso: string): Promise<void> {
  const deliveries = await env.DB.prepare(
    `SELECT * FROM alert_deliveries
      WHERE recipient_kind = 'emergency_contact' AND side_effects_applied_at IS NULL
        AND (status = 'accepted' OR (status = 'ambiguous' AND provider_message_id IS NOT NULL))
      ORDER BY created_at LIMIT 100`,
  ).all<DeliveryRow>();
  for (const delivery of deliveries.results) {
    await applyAcceptedContactSideEffects(env, delivery, delivery.sent_at ?? nowIso);
  }
}

async function processSms(
  env: Env,
  delivery: DeliveryRow,
  row: SessionRow,
  now: Date,
  provider: SmsProvider,
): Promise<"accepted" | "retried" | "failed"> {
  const destination = row.contact_sms_recipient;
  if (!destination) {
    await env.DB.prepare(
      `UPDATE alert_deliveries SET status = 'permanent_failure', last_error_code = 'DESTINATION_MISSING',
        claim_expires_at = NULL, claim_token = NULL
        WHERE id = ? AND status = 'claimed' AND claim_token = ?`,
    )
      .bind(delivery.id, delivery.claim_token)
      .run();
    return "failed";
  }
  let acceptance: Awaited<ReturnType<SmsProvider["send"]>>;
  try {
    const body = await messageForDelivery(env, delivery, row, now);
    if (!(await isStillRelevant(env, delivery))) {
      await env.DB.prepare(
        `UPDATE alert_deliveries SET status = 'cancelled', last_error_code = 'state_changed_before_send',
          claim_expires_at = NULL, claim_token = NULL
          WHERE id = ? AND status = 'claimed' AND claim_token = ?`,
      )
        .bind(delivery.id, delivery.claim_token)
        .run();
      return "failed";
    }
    acceptance = await provider.send({
      to: destination,
      body,
      idempotencyKey: `${row.id}:${delivery.checkin_cycle}:${delivery.alert_type}:sms:emergency_contact`,
      statusCallbackUrl: `${env.APP_ORIGIN.replace(/\/$/u, "")}/api/providers/twilio/status/${encodeURIComponent(delivery.id)}`,
    });
  } catch (error) {
    const providerError = classifyProviderError(error);
    const attempts = delivery.attempt_count;
    if (providerError.kind === "ambiguous") {
      const willRetry = attempts < MAX_AMBIGUOUS_CONTACT_ATTEMPTS;
      await env.DB.prepare(
        `UPDATE alert_deliveries SET status = 'ambiguous', last_error_code = ?,
          next_attempt_at = ?,
          claim_expires_at = NULL, claim_token = NULL
          WHERE id = ? AND status = 'claimed' AND claim_token = ?`,
      )
        .bind(
          providerError.code,
          new Date(now.getTime() + ambiguousSmsRetryDelaySeconds(attempts) * 1_000).toISOString(),
          delivery.id,
          delivery.claim_token,
        )
        .run();
      return willRetry ? "retried" : "failed";
    }
    const willRetry = providerError.kind === "transient" && attempts < 5;
    await env.DB.prepare(
      `UPDATE alert_deliveries SET status = ?, last_error_code = ?, next_attempt_at = ?,
        claim_expires_at = NULL, claim_token = NULL
        WHERE id = ? AND status = 'claimed' AND claim_token = ?`,
    )
      .bind(
        willRetry ? "retry" : "permanent_failure",
        providerError.code,
        new Date(now.getTime() + retryDelaySeconds(attempts) * 1_000).toISOString(),
        delivery.id,
        delivery.claim_token,
      )
      .run();
    return willRetry ? "retried" : "failed";
  }

  const acceptedAt = acceptance.acceptedAt;
  try {
    const persisted = await env.DB.prepare(
      `UPDATE alert_deliveries SET status = 'accepted', provider_message_id = ?, sent_at = ?,
        claim_expires_at = NULL, claim_token = NULL, last_error_code = NULL
        WHERE id = ? AND status = 'claimed' AND claim_token = ?`,
    )
      .bind(acceptance.providerMessageId, acceptedAt, delivery.id, delivery.claim_token)
      .run();
    if ((persisted.meta.changes ?? 0) !== 1) return "failed";
  } catch {
    // The provider accepted the message but D1 did not confirm that state. Retrying here
    // could duplicate a real emergency SMS because Twilio create-message has no application
    // idempotency key. Best-effort mark the job ambiguous and require operator review.
    try {
      await env.DB.prepare(
        `UPDATE alert_deliveries SET status = 'ambiguous', last_error_code = 'PROVIDER_ACCEPTED_DB_WRITE_FAILED',
          provider_message_id = ?, sent_at = ?, claim_expires_at = NULL, claim_token = NULL
          WHERE id = ? AND status = 'claimed' AND claim_token = ?`,
      )
        .bind(acceptance.providerMessageId, acceptedAt, delivery.id, delivery.claim_token)
        .run();
    } catch {
      console.error(
        JSON.stringify({
          event: "provider_acceptance_persistence_failed",
          deliveryId: delivery.id,
        }),
      );
    }
    return "failed";
  }
  try {
    await applyAcceptedContactSideEffects(env, delivery, acceptedAt);
  } catch {
    console.error(
      JSON.stringify({ event: "accepted_sms_side_effects_deferred", deliveryId: delivery.id }),
    );
  }
  return "accepted";
}

async function processPush(
  env: Env,
  delivery: DeliveryRow,
  row: SessionRow,
  now: Date,
  provider: PushProvider,
): Promise<"accepted" | "retried" | "failed"> {
  const contactPush = delivery.recipient_kind === "emergency_contact";
  const subscriptionQuery = contactPush
    ? `SELECT p.endpoint, p.p256dh, p.auth_secret,
              r.provider_kind, r.vapid_public_key_hash
         FROM contact_push_subscriptions p
        JOIN contact_device_sessions d ON d.id = p.contact_device_session_id
        JOIN sailing_session_contact_push_recipients r
          ON r.contact_push_subscription_id = p.id AND r.sailing_session_id = ?
       WHERE p.id = ? AND p.revoked_at IS NULL AND d.revoked_at IS NULL`
    : `SELECT p.endpoint, p.p256dh, p.auth_secret FROM push_subscriptions p
        JOIN owner_device_sessions d ON d.id = p.owner_device_session_id
       WHERE p.id = ? AND p.revoked_at IS NULL AND d.revoked_at IS NULL AND d.expires_at > ?`;
  const subscription = await env.DB.prepare(subscriptionQuery)
    .bind(
      ...(contactPush
        ? [delivery.sailing_session_id, delivery.recipient_key]
        : [delivery.recipient_key, now.toISOString()]),
    )
    .first<{
      endpoint: string;
      p256dh: string;
      auth_secret: string;
      provider_kind?: string;
      vapid_public_key_hash?: string | null;
    }>();
  if (!subscription) {
    await env.DB.prepare(
      `UPDATE alert_deliveries SET status = 'cancelled', last_error_code = 'subscription_gone',
        claim_expires_at = NULL, claim_token = NULL
        WHERE id = ? AND status = 'claimed' AND claim_token = ?`,
    )
      .bind(delivery.id, delivery.claim_token)
      .run();
    return "failed";
  }
  if (contactPush) {
    const currentProvider = env.PUSH_PROVIDER ?? "mock";
    const currentVapidHash =
      currentProvider === "webpush" && env.VAPID_PUBLIC_KEY
        ? await sha256(env.VAPID_PUBLIC_KEY)
        : null;
    const provenanceMatches =
      (currentProvider === "mock" || currentProvider === "webpush") &&
      subscription.provider_kind === currentProvider &&
      ((currentProvider === "mock" && subscription.vapid_public_key_hash === null) ||
        (currentProvider === "webpush" &&
          currentVapidHash !== null &&
          subscription.vapid_public_key_hash === currentVapidHash));
    if (!provenanceMatches) {
      await env.DB.prepare(
        `UPDATE alert_deliveries SET status = 'permanent_failure',
          last_error_code = 'CONTACT_PUSH_PROVENANCE_MISMATCH',
          claim_expires_at = NULL, claim_token = NULL
          WHERE id = ? AND status = 'claimed' AND claim_token = ?`,
      )
        .bind(delivery.id, delivery.claim_token)
        .run();
      return "failed";
    }
  }
  let acceptance: Awaited<ReturnType<PushProvider["send"]>>;
  try {
    if (!(await isStillRelevant(env, delivery))) {
      await env.DB.prepare(
        `UPDATE alert_deliveries SET status = 'cancelled', last_error_code = 'state_changed_before_send',
          claim_expires_at = NULL, claim_token = NULL
          WHERE id = ? AND status = 'claimed' AND claim_token = ?`,
      )
        .bind(delivery.id, delivery.claim_token)
        .run();
      return "failed";
    }
    if (
      contactPush &&
      ((row.mode === "real" &&
        (env.APP_ENV !== "production" ||
          env.TEST_ONLY_ENVIRONMENT === "true" ||
          env.CONTACT_PUSH_LIVE !== "true" ||
          env.PUSH_PROVIDER !== "webpush")) ||
        (row.mode === "test" &&
          env.PUSH_PROVIDER === "webpush" &&
          env.CONTACT_PUSH_LIVE !== "true"))
    ) {
      throw new PushProviderError(
        "Emergency-contact Web Push is not explicitly live in this environment.",
        "CONTACT_PUSH_NOT_LIVE",
        "permanent",
      );
    }
    const content = await pushContentForDelivery(env, delivery, row);
    acceptance = await provider.send({
      endpoint: subscription.endpoint,
      p256dh: subscription.p256dh,
      authSecret: subscription.auth_secret,
      title: row.mode === "test" ? `${TEST_SMS_PREFIX} — ${content.title}` : content.title,
      body: row.mode === "test" ? `${TEST_SMS_PREFIX}. ${content.body}` : content.body,
      navigate: content.navigate,
      // Web Push topics and displayed notification tags share one stable
      // session/cycle identity, so a resolution cannot sit beside a stale alarm.
      tag: pushTagForDelivery(delivery),
      badge: content.badge,
    });
  } catch (error) {
    const pushError = classifyPushError(error);
    const attempts = delivery.attempt_count;
    const ambiguousRetry =
      contactPush && pushError.kind === "ambiguous" && attempts < MAX_AMBIGUOUS_CONTACT_ATTEMPTS;
    const willRetry = (pushError.kind === "transient" && attempts < 5) || ambiguousRetry;
    const updated = await env.DB.prepare(
      `UPDATE alert_deliveries SET status = ?, last_error_code = ?, next_attempt_at = ?,
        claim_expires_at = NULL, claim_token = NULL
        WHERE id = ? AND status = 'claimed' AND claim_token = ?`,
    )
      .bind(
        pushError.kind === "ambiguous" ? "ambiguous" : willRetry ? "retry" : "permanent_failure",
        pushError.code,
        new Date(
          now.getTime() +
            (pushError.kind === "ambiguous"
              ? ambiguousSmsRetryDelaySeconds(attempts)
              : retryDelaySeconds(attempts)) *
              1_000,
        ).toISOString(),
        delivery.id,
        delivery.claim_token,
      )
      .run();
    if ((updated.meta.changes ?? 0) === 1) {
      await env.DB.prepare(
        `UPDATE ${contactPush ? "contact_push_subscriptions" : "push_subscriptions"}
            SET failure_count = failure_count + 1,
          revoked_at = CASE WHEN ? = 'gone' THEN ? ELSE revoked_at END WHERE id = ?`,
      )
        .bind(pushError.kind, now.toISOString(), delivery.recipient_key)
        .run();
    }
    return willRetry ? "retried" : "failed";
  }
  try {
    const persisted = await env.DB.prepare(
      `UPDATE alert_deliveries SET status = 'accepted', provider_message_id = ?, sent_at = ?,
        claim_expires_at = NULL, claim_token = NULL, last_error_code = NULL
        WHERE id = ? AND status = 'claimed' AND claim_token = ?`,
    )
      .bind(acceptance.providerMessageId, acceptance.acceptedAt, delivery.id, delivery.claim_token)
      .run();
    if ((persisted.meta.changes ?? 0) !== 1) return "failed";
  } catch {
    try {
      await env.DB.prepare(
        `UPDATE alert_deliveries SET status = 'ambiguous', last_error_code = 'PUSH_ACCEPTED_DB_WRITE_FAILED',
          provider_message_id = ?, sent_at = ?, claim_expires_at = NULL, claim_token = NULL
          WHERE id = ? AND status = 'claimed' AND claim_token = ?`,
      )
        .bind(
          acceptance.providerMessageId,
          acceptance.acceptedAt,
          delivery.id,
          delivery.claim_token,
        )
        .run();
    } catch {
      console.error(
        JSON.stringify({ event: "push_acceptance_persistence_failed", deliveryId: delivery.id }),
      );
    }
    return "failed";
  }
  try {
    await env.DB.batch([
      env.DB.prepare(
        `UPDATE ${contactPush ? "contact_push_subscriptions" : "push_subscriptions"}
            SET last_success_at = ?, failure_count = 0 WHERE id = ?`,
      ).bind(acceptance.acceptedAt, delivery.recipient_key),
      env.DB.prepare(
        `INSERT INTO system_health(key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      ).bind(
        contactPush ? "last_successful_contact_push_at" : "last_successful_owner_push_at",
        acceptance.acceptedAt,
        acceptance.acceptedAt,
      ),
    ]);
    if (contactPush) {
      await applyAcceptedContactSideEffects(env, delivery, acceptance.acceptedAt);
    }
  } catch {
    console.error(
      JSON.stringify({
        event: contactPush
          ? "accepted_contact_push_side_effects_deferred"
          : "accepted_owner_push_side_effects_deferred",
        deliveryId: delivery.id,
      }),
    );
  }
  return "accepted";
}

async function claimNext(env: Env, clock: Clock): Promise<DeliveryRow | null> {
  const now = clock.now();
  const nowIso = now.toISOString();
  const candidate = await env.DB.prepare(
    `SELECT id FROM alert_deliveries
      WHERE ((status IN ('pending', 'retry') AND next_attempt_at <= ?)
         OR (status = 'ambiguous' AND provider_message_id IS NULL
             AND (channel = 'sms' OR (channel = 'push' AND recipient_kind = 'emergency_contact'))
             AND attempt_count < ? AND next_attempt_at <= ?)
         OR (status = 'claimed' AND claim_expires_at <= ?))
      ORDER BY CASE alert_type WHEN 'sos' THEN 0 WHEN 'missed' THEN 1 ELSE 2 END, created_at
      LIMIT 1`,
  )
    .bind(nowIso, MAX_AMBIGUOUS_CONTACT_ATTEMPTS, nowIso, nowIso)
    .first<{ id: string }>();
  if (!candidate) return null;
  const claimExpiry = new Date(now.getTime() + 2 * 60_000).toISOString();
  const claimToken = randomId();
  const claimed = await env.DB.prepare(
    `UPDATE alert_deliveries SET status = 'claimed', claimed_at = ?, claim_expires_at = ?, claim_token = ?,
      attempt_count = attempt_count + 1
      WHERE id = ? AND ((status IN ('pending', 'retry') AND next_attempt_at <= ?)
        OR (status = 'ambiguous' AND provider_message_id IS NULL
            AND (channel = 'sms' OR (channel = 'push' AND recipient_kind = 'emergency_contact'))
            AND attempt_count < ? AND next_attempt_at <= ?)
        OR (status = 'claimed' AND claim_expires_at <= ?))`,
  )
    .bind(
      nowIso,
      claimExpiry,
      claimToken,
      candidate.id,
      nowIso,
      MAX_AMBIGUOUS_CONTACT_ATTEMPTS,
      nowIso,
      nowIso,
    )
    .run();
  if ((claimed.meta.changes ?? 0) !== 1) return null;
  return env.DB.prepare("SELECT * FROM alert_deliveries WHERE id = ?")
    .bind(candidate.id)
    .first<DeliveryRow>();
}

export async function runDeadlineScheduler(
  env: Env,
  clock: Clock = systemClock,
  providerFactory: (testMode: boolean) => SmsProvider = (testMode) =>
    createSmsProvider(env, testMode),
  pushProvider: PushProvider = createPushProvider(env),
  recordHeartbeat = true,
  leaseClock: Clock = clock,
): Promise<SchedulerResult> {
  const now = clock.now();
  const nowIso = now.toISOString();
  const result: SchedulerResult = { enqueued: 0, accepted: 0, retried: 0, failed: 0, cancelled: 0 };
  if (recordHeartbeat) await heartbeat(env, "scheduler_last_started_at", nowIso);
  await reconcileAcceptedContactSideEffects(env, nowIso);
  result.enqueued += await reconcileAcceptedIncidents(env, nowIso);
  const sessions = await env.DB.prepare(
    "SELECT * FROM sailing_sessions WHERE status = 'active'",
  ).all<SessionRow>();
  for (const session of sessions.results)
    result.enqueued += await enqueueForSession(env, session, now);

  for (let processed = 0; processed < 100; processed += 1) {
    const delivery = await claimNext(env, leaseClock);
    if (!delivery) break;
    const row = await isStillRelevant(env, delivery);
    if (!row) {
      await env.DB.prepare(
        `UPDATE alert_deliveries SET status = 'cancelled', last_error_code = 'stale_alert',
          claim_expires_at = NULL, claim_token = NULL
          WHERE id = ? AND status = 'claimed' AND claim_token = ?`,
      )
        .bind(delivery.id, delivery.claim_token)
        .run();
      result.cancelled += 1;
      continue;
    }
    const processingNow = leaseClock.now();
    if (delivery.channel === "push") {
      const outcome = await processPush(env, delivery, row, processingNow, pushProvider);
      result[outcome] += 1;
      continue;
    }
    const outcome = await processSms(
      env,
      delivery,
      row,
      processingNow,
      providerFactory(row.mode === "test"),
    );
    result[outcome] += 1;
  }
  if (recordHeartbeat) {
    const completedAt = leaseClock.now().toISOString();
    await heartbeat(env, "scheduler_last_success_at", completedAt);
  }
  return result;
}

export async function runRetentionCleanup(env: Env, clock: Clock = systemClock): Promise<void> {
  const now = clock.now();
  const nowIso = now.toISOString();
  const policy = retentionPolicy(env);
  const contactTestPolicy = contactPushTestAgePolicy(env);
  if (!policy.valid || !contactTestPolicy.valid) {
    throw new Error(
      "Retention or contact push test policy is invalid; cleanup refused to make changes.",
    );
  }
  const cutoffs = retentionCutoffs(now, policy.completedLocationDays, policy.alertAuditDays);
  const locationCutoff = cutoffs.completedLocationsBefore;
  const auditCutoff = cutoffs.alertAuditBefore;
  const confirmedContactTestCutoff = new Date(
    now.getTime() - contactTestPolicy.days * 86_400_000,
  ).toISOString();
  const rateCutoff = new Date(now.getTime() - 2 * 86_400_000).toISOString();
  await env.DB.batch([
    env.DB.prepare(
      `UPDATE sailing_sessions SET public_token_hash = NULL, public_token_selector = NULL, updated_at = ?
        WHERE status = 'ended' AND public_token_expires_at <= ? AND public_token_hash IS NOT NULL`,
    ).bind(nowIso, nowIso),
    env.DB.prepare(
      `DELETE FROM locations WHERE received_at < ? AND sailing_session_id IN
        (SELECT id FROM sailing_sessions WHERE status = 'ended')`,
    ).bind(locationCutoff),
    env.DB.prepare(
      `DELETE FROM alert_deliveries
        WHERE created_at < ?
          AND (
            status IN ('permanent_failure', 'cancelled')
            OR (
              status = 'accepted'
              AND (recipient_kind != 'emergency_contact' OR side_effects_applied_at IS NOT NULL)
            )
            OR (
              status = 'ambiguous'
              AND (provider_message_id IS NOT NULL OR attempt_count >= ?)
              AND (
                recipient_kind != 'emergency_contact'
                OR provider_message_id IS NULL
                OR side_effects_applied_at IS NOT NULL
              )
            )
          )
          AND NOT (
            recipient_kind = 'emergency_contact'
            AND alert_type IN ('missed', 'followup', 'sos', 'start_link')
            AND (
              status = 'accepted'
              OR (status = 'ambiguous' AND provider_message_id IS NOT NULL)
            )
            AND NOT EXISTS (
              SELECT 1 FROM alert_deliveries resolution
               WHERE resolution.sailing_session_id = alert_deliveries.sailing_session_id
                 AND resolution.checkin_cycle = alert_deliveries.checkin_cycle
                 AND resolution.alert_type = 'resolution'
                 AND resolution.channel = alert_deliveries.channel
                 AND resolution.recipient_kind = alert_deliveries.recipient_kind
                 AND resolution.recipient_key = alert_deliveries.recipient_key
                 AND resolution.status = 'accepted'
            )
          )
          AND sailing_session_id IN
            (SELECT id FROM sailing_sessions WHERE status = 'ended')`,
    ).bind(auditCutoff, MAX_AMBIGUOUS_CONTACT_ATTEMPTS),
    env.DB.prepare("DELETE FROM test_alert_requests WHERE created_at < ?").bind(auditCutoff),
    env.DB.prepare(
      `DELETE FROM sailing_sessions
        WHERE status = 'ended' AND ended_at < ?
          AND NOT EXISTS (
            SELECT 1 FROM alert_deliveries a
             WHERE a.sailing_session_id = sailing_sessions.id
          )`,
    ).bind(auditCutoff),
    env.DB.prepare(
      "DELETE FROM owner_device_sessions WHERE revoked_at IS NOT NULL OR expires_at < ?",
    ).bind(nowIso),
    env.DB.prepare(
      "DELETE FROM push_subscriptions WHERE revoked_at IS NOT NULL AND created_at < ?",
    ).bind(auditCutoff),
    env.DB.prepare(
      `DELETE FROM contact_push_test_deliveries
        WHERE (status = 'confirmed' AND confirmed_at IS NOT NULL AND confirmed_at < ?)
           OR ((status != 'confirmed' OR confirmed_at IS NULL) AND created_at < ?)`,
    ).bind(confirmedContactTestCutoff, auditCutoff),
    env.DB.prepare(
      `DELETE FROM contact_push_subscriptions
        WHERE revoked_at IS NOT NULL AND created_at < ?
          AND NOT EXISTS (
            SELECT 1 FROM sailing_session_contact_push_recipients r
            JOIN sailing_sessions s ON s.id = r.sailing_session_id
             WHERE r.contact_push_subscription_id = contact_push_subscriptions.id
               AND (
                 s.status = 'active'
                 OR EXISTS (
                   SELECT 1 FROM alert_deliveries work
                    WHERE work.sailing_session_id = r.sailing_session_id
                      AND work.channel = 'push'
                      AND work.recipient_kind = 'emergency_contact'
                      AND work.recipient_key = r.contact_push_subscription_id
                      AND (
                        work.status IN ('pending', 'claimed', 'retry', 'ambiguous')
                        OR (work.status = 'accepted' AND work.side_effects_applied_at IS NULL)
                      )
                 )
                 OR EXISTS (
                   SELECT 1 FROM alert_deliveries incident
                    WHERE incident.sailing_session_id = r.sailing_session_id
                      AND incident.channel = 'push'
                      AND incident.recipient_kind = 'emergency_contact'
                      AND incident.recipient_key = r.contact_push_subscription_id
                      AND incident.alert_type IN ('missed', 'followup', 'sos', 'start_link')
                      AND (
                        incident.status = 'accepted'
                        OR (incident.status = 'ambiguous' AND incident.provider_message_id IS NOT NULL)
                      )
                      AND NOT EXISTS (
                        SELECT 1 FROM alert_deliveries resolution
                         WHERE resolution.sailing_session_id = incident.sailing_session_id
                           AND resolution.checkin_cycle = incident.checkin_cycle
                           AND resolution.alert_type = 'resolution'
                           AND resolution.channel = incident.channel
                           AND resolution.recipient_kind = incident.recipient_kind
                           AND resolution.recipient_key = incident.recipient_key
                           AND resolution.status = 'accepted'
                      )
                 )
               )
          )
          AND NOT EXISTS (
            SELECT 1 FROM contact_push_test_deliveries t
             WHERE t.contact_push_subscription_id = contact_push_subscriptions.id
          )`,
    ).bind(auditCutoff),
    env.DB.prepare(
      `DELETE FROM contact_device_sessions
        WHERE (revoked_at IS NOT NULL OR expires_at < ?)
          AND NOT EXISTS (
            SELECT 1 FROM contact_push_subscriptions p
            JOIN sailing_session_contact_push_recipients r
              ON r.contact_push_subscription_id = p.id
            JOIN sailing_sessions s ON s.id = r.sailing_session_id
             WHERE p.contact_device_session_id = contact_device_sessions.id
               AND (
                 s.status = 'active'
                 OR EXISTS (
                   SELECT 1 FROM alert_deliveries work
                    WHERE work.sailing_session_id = r.sailing_session_id
                      AND work.channel = 'push'
                      AND work.recipient_kind = 'emergency_contact'
                      AND work.recipient_key = r.contact_push_subscription_id
                      AND (
                        work.status IN ('pending', 'claimed', 'retry', 'ambiguous')
                        OR (work.status = 'accepted' AND work.side_effects_applied_at IS NULL)
                      )
                 )
                 OR EXISTS (
                   SELECT 1 FROM alert_deliveries incident
                    WHERE incident.sailing_session_id = r.sailing_session_id
                      AND incident.channel = 'push'
                      AND incident.recipient_kind = 'emergency_contact'
                      AND incident.recipient_key = r.contact_push_subscription_id
                      AND incident.alert_type IN ('missed', 'followup', 'sos', 'start_link')
                      AND (
                        incident.status = 'accepted'
                        OR (incident.status = 'ambiguous' AND incident.provider_message_id IS NOT NULL)
                      )
                      AND NOT EXISTS (
                        SELECT 1 FROM alert_deliveries resolution
                         WHERE resolution.sailing_session_id = incident.sailing_session_id
                           AND resolution.checkin_cycle = incident.checkin_cycle
                           AND resolution.alert_type = 'resolution'
                           AND resolution.channel = incident.channel
                           AND resolution.recipient_kind = incident.recipient_kind
                           AND resolution.recipient_key = incident.recipient_key
                           AND resolution.status = 'accepted'
                      )
                 )
               )
          )
          AND NOT EXISTS (
            SELECT 1 FROM contact_push_subscriptions p
            JOIN contact_push_test_deliveries t ON t.contact_push_subscription_id = p.id
             WHERE p.contact_device_session_id = contact_device_sessions.id
          )`,
    ).bind(nowIso),
    env.DB.prepare(
      `DELETE FROM contact_pairing_tokens
        WHERE expires_at < ? OR revoked_at IS NOT NULL OR redeemed_at IS NOT NULL`,
    ).bind(nowIso),
    env.DB.prepare("DELETE FROM rate_limit_buckets WHERE updated_at < ?").bind(rateCutoff),
    env.DB.prepare(
      `INSERT INTO system_health(key, value, updated_at) VALUES ('retention_last_success_at', ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    ).bind(nowIso, nowIso),
  ]);
}
