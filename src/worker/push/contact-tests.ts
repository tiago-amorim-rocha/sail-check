import { TEST_SMS_PREFIX } from "../../shared/constants";
import type { Env } from "../env";
import { HttpError } from "../routes/http";
import { randomId, randomToken, sha256 } from "../security/crypto";
import { classifyPushError, createPushProvider, type PushProvider } from "./provider";

type ContactSubscriptionRow = {
  id: string;
  contact_device_session_id: string;
  device_label: string;
  endpoint: string;
  p256dh: string;
  auth_secret: string;
};

type ContactPushTestDeliveryRow = {
  id: string;
  status: string;
  accepted_at: string | null;
  confirmed_at: string | null;
  last_error_code: string | null;
  claim_expires_at: string | null;
  provider_kind: "mock" | "webpush";
  vapid_public_key_hash: string | null;
};

export type ContactPushTestDeliveryView = {
  id: string;
  contactDeviceId: string;
  deviceLabel: string;
  status: string;
  acceptedAt: string | null;
  confirmedAt: string | null;
  errorCode: string | null;
};

type ProcessedDelivery = ContactPushTestDeliveryView & { attempted: boolean };

function assertContactPushProviderReady(env: Env): "mock" | "webpush" {
  const providerKind = env.PUSH_PROVIDER ?? "mock";
  if (providerKind !== "mock" && providerKind !== "webpush") {
    throw new HttpError(
      503,
      "CONTACT_PUSH_PROVIDER_UNAVAILABLE",
      "The emergency-contact push provider is not configured safely.",
    );
  }
  if (providerKind === "webpush") {
    if (env.CONTACT_PUSH_LIVE !== "true") {
      throw new HttpError(
        503,
        "CONTACT_PUSH_LIVE_DISABLED",
        "Real emergency-contact Web Push is disabled.",
      );
    }
    if (!env.VAPID_PUBLIC_KEY || !env.VAPID_PRIVATE_KEY || !env.VAPID_SUBJECT) {
      throw new HttpError(
        503,
        "VAPID_NOT_CONFIGURED",
        "Emergency-contact Web Push credentials are incomplete.",
      );
    }
  }
  return providerKind;
}

function viewDelivery(
  subscription: ContactSubscriptionRow,
  row: ContactPushTestDeliveryRow,
  attempted: boolean,
): ProcessedDelivery {
  return {
    id: row.id,
    contactDeviceId: subscription.contact_device_session_id,
    deviceLabel: subscription.device_label,
    status: row.status,
    acceptedAt: row.accepted_at,
    confirmedAt: row.confirmed_at,
    errorCode: row.last_error_code,
    attempted,
  };
}

async function readDelivery(
  env: Env,
  subscriptionId: string,
  clientRequestId: string,
): Promise<ContactPushTestDeliveryRow> {
  const row = await env.DB.prepare(
    `SELECT id, status, accepted_at, confirmed_at, last_error_code, claim_expires_at,
            provider_kind, vapid_public_key_hash
       FROM contact_push_test_deliveries
      WHERE contact_push_subscription_id = ? AND client_request_id = ?`,
  )
    .bind(subscriptionId, clientRequestId)
    .first<ContactPushTestDeliveryRow>();
  if (!row) {
    throw new HttpError(
      500,
      "CONTACT_PUSH_TEST_WRITE_FAILED",
      "The server could not persist the contact push test request.",
      true,
    );
  }
  return row;
}

async function processSubscription(
  env: Env,
  provider: PushProvider,
  subscription: ContactSubscriptionRow,
  ownerDeviceSessionId: string,
  clientRequestId: string,
  providerKind: "mock" | "webpush",
  vapidPublicKeyHash: string | null,
  now: Date,
): Promise<ProcessedDelivery> {
  const nowIso = now.toISOString();
  await env.DB.prepare(
    `INSERT OR IGNORE INTO contact_push_test_deliveries(
       id, contact_push_subscription_id, requested_by_owner_device_session_id,
       client_request_id, provider_kind, vapid_public_key_hash,
       status, attempt_count, next_attempt_at, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?)`,
  )
    .bind(
      randomId(),
      subscription.id,
      ownerDeviceSessionId,
      clientRequestId,
      providerKind,
      vapidPublicKeyHash,
      nowIso,
      nowIso,
    )
    .run();

  let row = await readDelivery(env, subscription.id, clientRequestId);
  if (row.provider_kind !== providerKind || row.vapid_public_key_hash !== vapidPublicKeyHash) {
    throw new HttpError(
      409,
      "CONTACT_PUSH_TEST_PROVIDER_MISMATCH",
      "This request ID belongs to a test under different push credentials. Send a new test with a new request ID.",
    );
  }
  if (row.status === "accepted" || row.status === "confirmed") {
    return viewDelivery(subscription, row, false);
  }
  if (
    row.status === "ambiguous" ||
    row.status === "permanent_failure" ||
    row.status === "cancelled"
  ) {
    return viewDelivery(subscription, row, false);
  }

  const claimToken = randomToken(16);
  const claimExpiresAt = new Date(now.getTime() + 2 * 60_000).toISOString();
  const claim = await env.DB.prepare(
    `UPDATE contact_push_test_deliveries
        SET status = 'claimed', attempt_count = attempt_count + 1,
            claimed_at = ?, claim_expires_at = ?, claim_token = ?, last_error_code = NULL
      WHERE id = ? AND next_attempt_at <= ?
        AND (
          status IN ('pending', 'retry')
          OR (status = 'claimed' AND claim_expires_at <= ?)
        )`,
  )
    .bind(nowIso, claimExpiresAt, claimToken, row.id, nowIso, nowIso)
    .run();
  if ((claim.meta.changes ?? 0) !== 1) {
    row = await readDelivery(env, subscription.id, clientRequestId);
    return viewDelivery(subscription, row, false);
  }

  let acceptance: Awaited<ReturnType<PushProvider["send"]>>;
  try {
    acceptance = await provider.send({
      endpoint: subscription.endpoint,
      p256dh: subscription.p256dh,
      authSecret: subscription.auth_secret,
      title: TEST_SMS_PREFIX,
      body: `${TEST_SMS_PREFIX}\nSailCheck contact notification test. Open this notification and confirm receipt.`,
      navigate: `/contact-setup#test=${encodeURIComponent(row.id)}`,
      tag: `contact-test-${row.id}`,
    });
  } catch (error) {
    const providerError = classifyPushError(error);
    const status =
      providerError.kind === "transient"
        ? "retry"
        : providerError.kind === "ambiguous"
          ? "ambiguous"
          : "permanent_failure";
    const nextAttemptAt = new Date(now.getTime() + 60_000).toISOString();
    const statements = [
      env.DB.prepare(
        `UPDATE contact_push_test_deliveries
            SET status = ?, next_attempt_at = ?, last_error_code = ?,
                provider_kind = ?, vapid_public_key_hash = ?,
                claim_expires_at = NULL, claim_token = NULL
          WHERE id = ? AND status = 'claimed' AND claim_token = ?`,
      ).bind(
        status,
        nextAttemptAt,
        providerError.code,
        providerKind,
        vapidPublicKeyHash,
        row.id,
        claimToken,
      ),
      env.DB.prepare(
        `UPDATE contact_push_subscriptions
            SET failure_count = failure_count + 1
          WHERE id = ? AND revoked_at IS NULL`,
      ).bind(subscription.id),
    ];
    if (providerError.kind === "gone") {
      statements.push(
        env.DB.prepare(
          "UPDATE contact_push_subscriptions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL",
        ).bind(nowIso, subscription.id),
      );
    }
    await env.DB.batch(statements);
    row = await readDelivery(env, subscription.id, clientRequestId);
    return viewDelivery(subscription, row, true);
  }

  try {
    const results = await env.DB.batch([
      env.DB.prepare(
        `UPDATE contact_push_test_deliveries
            SET status = 'accepted', provider_message_id = ?, accepted_at = ?,
                provider_kind = ?, vapid_public_key_hash = ?,
                last_error_code = NULL, claim_expires_at = NULL, claim_token = NULL
          WHERE id = ? AND status = 'claimed' AND claim_token = ?`,
      ).bind(
        acceptance.providerMessageId,
        acceptance.acceptedAt,
        providerKind,
        vapidPublicKeyHash,
        row.id,
        claimToken,
      ),
      env.DB.prepare(
        `UPDATE contact_push_subscriptions
            SET last_success_at = ?, failure_count = 0
          WHERE id = ? AND revoked_at IS NULL`,
      ).bind(acceptance.acceptedAt, subscription.id),
    ]);
    if ((results[0]?.meta.changes ?? 0) !== 1) {
      throw new Error("The contact push test claim was lost before acceptance persistence.");
    }
  } catch {
    try {
      await env.DB.prepare(
        `UPDATE contact_push_test_deliveries
            SET status = 'ambiguous', provider_message_id = ?, accepted_at = ?,
                provider_kind = ?, vapid_public_key_hash = ?,
                last_error_code = 'PROVIDER_ACCEPTED_DB_WRITE_FAILED',
                claim_expires_at = NULL, claim_token = NULL
          WHERE id = ? AND claim_token = ?`,
      )
        .bind(
          acceptance.providerMessageId,
          acceptance.acceptedAt,
          providerKind,
          vapidPublicKeyHash,
          row.id,
          claimToken,
        )
        .run();
    } catch {
      console.error(JSON.stringify({ event: "contact_push_test_acceptance_persistence_failed" }));
    }
    throw new HttpError(
      503,
      "CONTACT_PUSH_TEST_ACCEPTANCE_UNCONFIRMED",
      "The push service accepted the test, but SailCheck could not persist acceptance. Do not retry with a new request ID until diagnostics are checked.",
    );
  }

  row = await readDelivery(env, subscription.id, clientRequestId);
  return viewDelivery(subscription, row, true);
}

export async function sendContactPushTests(
  env: Env,
  ownerDeviceSessionId: string,
  clientRequestId: string,
  now = new Date(),
): Promise<{
  clientRequestId: string;
  acceptedByPushService: boolean;
  confirmed: boolean;
  deliveries: Array<{ id: string; status: string }>;
}> {
  const providerKind = assertContactPushProviderReady(env);
  const vapidPublicKeyHash =
    providerKind === "webpush" ? await sha256(env.VAPID_PUBLIC_KEY ?? "") : null;
  const subscriptions = await env.DB.prepare(
    `SELECT p.id, p.contact_device_session_id, d.device_label,
            p.endpoint, p.p256dh, p.auth_secret
       FROM contact_push_subscriptions p
       JOIN contact_device_sessions d ON d.id = p.contact_device_session_id
      WHERE p.revoked_at IS NULL AND d.revoked_at IS NULL AND d.expires_at > ?
      ORDER BY d.created_at, p.created_at`,
  )
    .bind(now.toISOString())
    .all<ContactSubscriptionRow>();
  if (subscriptions.results.length === 0) {
    throw new HttpError(
      503,
      "CONTACT_PUSH_SUBSCRIPTION_MISSING",
      "No active emergency-contact push subscription is registered.",
    );
  }

  const provider = createPushProvider(env);
  const processed: ProcessedDelivery[] = [];
  for (const subscription of subscriptions.results) {
    processed.push(
      await processSubscription(
        env,
        provider,
        subscription,
        ownerDeviceSessionId,
        clientRequestId,
        providerKind,
        vapidPublicKeyHash,
        now,
      ),
    );
  }
  const deliveries = processed.map(({ attempted: _attempted, ...delivery }) => delivery);
  const allAccepted = deliveries.every(
    (delivery) => delivery.status === "accepted" || delivery.status === "confirmed",
  );
  if (!allAccepted) {
    const retryable = deliveries.some(
      (delivery) => delivery.status === "retry" || delivery.status === "claimed",
    );
    throw new HttpError(
      503,
      "CONTACT_PUSH_TEST_NOT_ACCEPTED",
      "At least one emergency-contact push test was not confirmed as accepted by the provider.",
      retryable,
      { deliveries },
    );
  }
  return {
    clientRequestId,
    acceptedByPushService: providerKind === "webpush",
    confirmed: deliveries.every((delivery) => delivery.status === "confirmed"),
    deliveries: deliveries.map((delivery) => ({ id: delivery.id, status: delivery.status })),
  };
}
