import { type Context, Hono } from "hono";
import { BOATS, DEFAULTS, DISCLAIMER, TEST_TIMINGS, TIME_ZONE } from "../../shared/constants";
import {
  bootstrapSchema,
  checkinSchema,
  contactEnrollmentSchema,
  contactInvitationSchema,
  contactPushTestConfirmationSchema,
  contactPushTestSchema,
  emptyJsonSchema,
  endSessionSchema,
  locationUploadSchema,
  pushSubscriptionLookupSchema,
  pushSubscriptionSchema,
  sosSchema,
  startSessionSchema,
  testAlertSchema,
} from "../../shared/schemas/api";
import {
  configuredContactAlertChannels,
  sessionContactAlertChannels,
} from "../alerts/contact-channels";
import { testSms } from "../alerts/messages";
import { classifyProviderError, createSmsProvider } from "../alerts/sms-provider";
import {
  authenticateContact,
  clearContactSessionCookie,
  contactCsrfForToken,
  hashContactPairingToken,
  hashContactSessionToken,
  requireContactAuth,
  requireContactMutationSecurity,
  writeContactSessionCookie,
} from "../auth/contact-session";
import {
  authenticate,
  clearSessionCookie,
  csrfForToken,
  requireAuth,
  requireMutationSecurity,
  writeSessionCookie,
} from "../auth/session";
import {
  getActiveSessionRow,
  getSchedulerHeartbeat,
  getSessionRow,
  listLocations,
  type SessionRow,
  sessionRowToOwnerView,
  sessionRowToView,
} from "../db/sessions";
import type { AppBindings } from "../env";
import { isProduction } from "../env";
import { sendContactPushTests } from "../push/contact-tests";
import { runDeadlineScheduler } from "../scheduler/engine";
import {
  buildPublicToken,
  constantTimeEqual,
  randomId,
  randomToken,
  sha256,
} from "../security/crypto";
import { securityHeaders } from "../security/headers";
import { enforceRateLimit } from "../security/rate-limit";
import { validateTwilioSignature } from "../security/twilio-signature";
import { isFresh } from "../services/clock";
import { buildPreflight, maskPhone, securitySecretsConfigured } from "../services/preflight";
import {
  checkIn,
  endSession,
  revokePublicLink,
  startSession,
  triggerSos,
  uploadLocation,
} from "../services/sessions";
import { fail, HttpError, ok, parseJson } from "./http";

export const app = new Hono<AppBindings>();

app.use("*", securityHeaders);

app.onError((error, context) => {
  if (error instanceof HttpError) return fail(context, error);
  console.error(JSON.stringify({ event: "request_failed", code: "UNHANDLED_ERROR" }));
  return fail(
    context,
    new HttpError(500, "INTERNAL_ERROR", "An unexpected server error occurred.", true),
  );
});

app.notFound((context) => fail(context, new HttpError(404, "NOT_FOUND", "Route not found.")));

function requireExactOrigin(origin: string | undefined, expected: string): void {
  if (!origin || origin.replace(/\/$/u, "") !== expected.replace(/\/$/u, "")) {
    throw new HttpError(403, "ORIGIN_REJECTED", "Request Origin is not allowed.");
  }
}

function nextDailyUtcRun(now: Date, hour: number, minute: number): Date {
  const candidate = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), hour, minute, 0, 0),
  );
  if (candidate.getTime() <= now.getTime()) candidate.setUTCDate(candidate.getUTCDate() + 1);
  return candidate;
}

function requireUuid(value: string, label: string): string {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(value)) {
    throw new HttpError(404, "NOT_FOUND", `${label} was not found.`);
  }
  return value;
}

const CONTACT_SESSION_LIFETIME_MS = 180 * 24 * 60 * 60_000;
const CONTACT_TEST_CONFIRMATION_WINDOW_MS = 24 * 60 * 60_000;

app.get("/healthz", (context) =>
  context.json({ ok: true, service: "sailcheck", serverTime: new Date().toISOString() }),
);

app.get("/readyz", async (context) => {
  const now = new Date();
  try {
    const [schema, heartbeat] = await Promise.all([
      context.env.DB.prepare("SELECT value FROM system_health WHERE key = 'schema_version'").first<{
        value: string;
      }>(),
      getSchedulerHeartbeat(context.env.DB),
    ]);
    const schedulerHealthy = isFresh(heartbeat, now, DEFAULTS.schedulerHealthySeconds);
    const ready = schema?.value === "8" && schedulerHealthy;
    return context.json(
      {
        ok: ready,
        d1: schema?.value === "8",
        schedulerHealthy,
        serverTime: now.toISOString(),
      },
      ready ? 200 : 503,
    );
  } catch {
    return context.json(
      { ok: false, d1: false, schedulerHealthy: false, serverTime: now.toISOString() },
      503,
    );
  }
});

app.post("/api/providers/twilio/status/:deliveryId", async (context) => {
  const contentType = context.req.header("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  if (contentType !== "application/x-www-form-urlencoded") {
    throw new HttpError(415, "FORM_REQUIRED", "Twilio status callbacks must be form encoded.");
  }
  const declaredLength = Number(context.req.header("content-length") ?? 0);
  if (Number.isFinite(declaredLength) && declaredLength > 8_192) {
    throw new HttpError(413, "BODY_TOO_LARGE", "Callback body is too large.");
  }
  const text = new TextDecoder().decode(await context.req.raw.arrayBuffer());
  if (new TextEncoder().encode(text).byteLength > 8_192) {
    throw new HttpError(413, "BODY_TOO_LARGE", "Callback body is too large.");
  }
  if (!context.env.TWILIO_AUTH_TOKEN) {
    throw new HttpError(
      503,
      "TWILIO_CALLBACK_NOT_CONFIGURED",
      "Twilio callback validation is unavailable.",
    );
  }
  const parameters = new URLSearchParams(text);
  const callbackUrl = `${context.env.APP_ORIGIN.replace(/\/$/u, "")}/api/providers/twilio/status/${encodeURIComponent(context.req.param("deliveryId"))}`;
  const signatureValid = await validateTwilioSignature(
    context.env.TWILIO_AUTH_TOKEN,
    callbackUrl,
    parameters,
    context.req.header("x-twilio-signature") ?? "",
  );
  if (!signatureValid)
    throw new HttpError(403, "TWILIO_SIGNATURE_REJECTED", "Callback signature is invalid.");

  const messageSid = parameters.get("MessageSid") ?? "";
  const accountSid = parameters.get("AccountSid") ?? "";
  const providerStatus = (parameters.get("MessageStatus") ?? "").toLowerCase();
  if (
    !/^(SM|MM)[0-9a-fA-F]{32}$/u.test(messageSid) ||
    accountSid !== context.env.TWILIO_ACCOUNT_SID ||
    !/^[a-z_]{1,32}$/u.test(providerStatus)
  ) {
    throw new HttpError(422, "INVALID_TWILIO_CALLBACK", "Callback fields are invalid.");
  }
  const positiveStatuses = new Set(["accepted", "queued", "sending", "sent", "delivered"]);
  const failureStatuses = new Set(["failed", "undelivered"]);
  const positive = positiveStatuses.has(providerStatus);
  const failed = failureStatuses.has(providerStatus);
  const errorCode = parameters.get("ErrorCode");
  const safeErrorCode =
    errorCode && /^\d{1,10}$/u.test(errorCode)
      ? `TWILIO_${providerStatus.toUpperCase()}_${errorCode}`
      : `TWILIO_${providerStatus.toUpperCase()}`;
  const nowIso = new Date().toISOString();
  await context.env.DB.prepare(
    `UPDATE alert_deliveries SET
      provider_message_id = COALESCE(provider_message_id, ?),
      provider_delivery_status = ?, provider_status_updated_at = ?,
      status = CASE
        WHEN ? = 1 THEN 'permanent_failure'
        WHEN ? = 1 AND status IN ('pending', 'claimed', 'retry', 'ambiguous') THEN 'accepted'
        ELSE status END,
      sent_at = CASE WHEN ? = 1 THEN COALESCE(sent_at, ?) ELSE sent_at END,
      side_effects_applied_at = CASE
        WHEN ? = 1 AND status IN ('pending', 'claimed', 'retry', 'ambiguous') THEN NULL
        ELSE side_effects_applied_at END,
      last_error_code = CASE WHEN ? = 1 THEN ? WHEN ? = 1 THEN NULL ELSE last_error_code END,
      claim_expires_at = NULL, claim_token = NULL
     WHERE id = ? AND channel = 'sms'
       AND (provider_message_id IS NULL OR provider_message_id = ?)`,
  )
    .bind(
      messageSid,
      providerStatus,
      nowIso,
      failed ? 1 : 0,
      positive ? 1 : 0,
      positive ? 1 : 0,
      nowIso,
      positive ? 1 : 0,
      failed ? 1 : 0,
      safeErrorCode,
      positive ? 1 : 0,
      context.req.param("deliveryId"),
      messageSid,
    )
    .run();
  return context.body(null, 204);
});

app.post("/api/auth/bootstrap", async (context) => {
  requireExactOrigin(context.req.header("origin"), context.env.APP_ORIGIN);
  if (!securitySecretsConfigured(context.env)) {
    throw new HttpError(
      503,
      "BOOTSTRAP_NOT_CONFIGURED",
      "Owner authentication secrets are not configured securely.",
    );
  }
  await enforceRateLimit(context, "bootstrap", 5, 15 * 60);
  const input = await parseJson(context, bootstrapSchema, 2_048);
  if (!constantTimeEqual(input.code, context.env.OWNER_BOOTSTRAP_SECRET)) {
    throw new HttpError(401, "INVALID_BOOTSTRAP_CODE", "The access code is invalid.");
  }
  const rawToken = randomToken(32);
  const tokenHash = await sha256(`${context.env.TOKEN_HASH_SECRET}:${rawToken}`);
  const now = new Date();
  const expires = new Date(now.getTime() + 180 * 24 * 60 * 60_000);
  const id = randomId();
  await context.env.DB.prepare(
    `INSERT INTO owner_device_sessions(
      id, token_hash, device_label, created_at, expires_at, last_seen_at, disclaimer_accepted_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      id,
      tokenHash,
      input.deviceLabel,
      now.toISOString(),
      expires.toISOString(),
      now.toISOString(),
      null,
    )
    .run();
  writeSessionCookie(context, rawToken, expires);
  return ok(
    context,
    {
      authenticated: true,
      csrfToken: await csrfForToken(context.env, rawToken),
      device: { id, label: input.deviceLabel, expiresAt: expires.toISOString() },
    },
    201,
  );
});

app.get("/api/auth/session", async (context) => {
  const auth = await authenticate(context);
  if (!auth) return ok(context, { authenticated: false as const });
  return ok(context, {
    authenticated: true as const,
    csrfToken: auth.csrfToken,
    device: {
      id: auth.row.id,
      label: auth.row.device_label,
      createdAt: auth.row.created_at,
      expiresAt: auth.row.expires_at,
      lastSeenAt: auth.row.last_seen_at,
      disclaimerAcceptedAt: auth.row.disclaimer_accepted_at,
    },
  });
});

app.post("/api/auth/disclaimer", requireAuth, requireMutationSecurity, async (context) => {
  await parseJson(context, emptyJsonSchema, 64);
  const acceptedAt = new Date().toISOString();
  await context.env.DB.prepare(
    `UPDATE owner_device_sessions
        SET disclaimer_accepted_at = COALESCE(disclaimer_accepted_at, ?)
      WHERE id = ? AND revoked_at IS NULL`,
  )
    .bind(acceptedAt, context.get("deviceSessionId"))
    .run();
  const row = await context.env.DB.prepare(
    "SELECT disclaimer_accepted_at FROM owner_device_sessions WHERE id = ? AND revoked_at IS NULL",
  )
    .bind(context.get("deviceSessionId"))
    .first<{ disclaimer_accepted_at: string | null }>();
  if (!row?.disclaimer_accepted_at) {
    throw new HttpError(
      409,
      "DISCLAIMER_NOT_RECORDED",
      "The safety disclaimer was not recorded.",
      true,
    );
  }
  return ok(context, { disclaimerAcceptedAt: row.disclaimer_accepted_at });
});

app.post("/api/auth/logout", requireAuth, requireMutationSecurity, async (context) => {
  const nowIso = new Date().toISOString();
  await context.env.DB.batch([
    context.env.DB.prepare("UPDATE owner_device_sessions SET revoked_at = ? WHERE id = ?").bind(
      nowIso,
      context.get("deviceSessionId"),
    ),
    context.env.DB.prepare(
      "UPDATE push_subscriptions SET revoked_at = ? WHERE owner_device_session_id = ? AND revoked_at IS NULL",
    ).bind(nowIso, context.get("deviceSessionId")),
  ]);
  clearSessionCookie(context);
  return ok(context, { authenticated: false });
});

app.get("/api/auth/devices", requireAuth, async (context) => {
  const rows = await context.env.DB.prepare(
    `SELECT id, device_label, created_at, expires_at, last_seen_at
       FROM owner_device_sessions WHERE revoked_at IS NULL AND expires_at > ?
      ORDER BY last_seen_at DESC`,
  )
    .bind(new Date().toISOString())
    .all<{
      id: string;
      device_label: string;
      created_at: string;
      expires_at: string;
      last_seen_at: string;
    }>();
  return ok(
    context,
    rows.results.map((row) => ({
      id: row.id,
      label: row.device_label,
      createdAt: row.created_at,
      expiresAt: row.expires_at,
      lastSeenAt: row.last_seen_at,
      current: row.id === context.get("deviceSessionId"),
    })),
  );
});

app.delete("/api/auth/devices/:id", requireAuth, requireMutationSecurity, async (context) => {
  const id = context.req.param("id");
  const nowIso = new Date().toISOString();
  const results = await context.env.DB.batch([
    context.env.DB.prepare(
      "UPDATE owner_device_sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL",
    ).bind(nowIso, id),
    context.env.DB.prepare(
      "UPDATE push_subscriptions SET revoked_at = ? WHERE owner_device_session_id = ? AND revoked_at IS NULL",
    ).bind(nowIso, id),
  ]);
  if ((results[0]?.meta.changes ?? 0) !== 1)
    throw new HttpError(404, "DEVICE_NOT_FOUND", "Active device was not found.");
  if (id === context.get("deviceSessionId")) {
    clearSessionCookie(context);
  }
  return ok(context, { revoked: true });
});

app.post("/api/contact/invitations", requireAuth, requireMutationSecurity, async (context) => {
  const input = await parseJson(context, contactInvitationSchema, 128);
  await enforceRateLimit(
    context,
    "contact_invitation",
    10,
    60 * 60,
    context.get("deviceSessionId"),
  );
  const rawToken = randomToken(32);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + input.expiresInMinutes * 60_000);
  const invitationId = randomId();
  await context.env.DB.prepare(
    `INSERT INTO contact_pairing_tokens(
       id, token_hash, created_by_owner_device_session_id, created_at, expires_at
     ) VALUES (?, ?, ?, ?, ?)`,
  )
    .bind(
      invitationId,
      await hashContactPairingToken(context.env, rawToken),
      context.get("deviceSessionId"),
      now.toISOString(),
      expiresAt.toISOString(),
    )
    .run();
  const setupUrl = `${context.env.APP_ORIGIN.replace(/\/$/u, "")}/contact-setup#pairingToken=${encodeURIComponent(rawToken)}`;
  return ok(
    context,
    {
      pairingToken: rawToken,
      setupUrl,
      expiresAt: expiresAt.toISOString(),
    },
    201,
  );
});

app.get("/api/contact/devices", requireAuth, async (context) => {
  const vapidPublicKeyHash = context.env.VAPID_PUBLIC_KEY
    ? await sha256(context.env.VAPID_PUBLIC_KEY)
    : null;
  const rows = await context.env.DB.prepare(
    `SELECT d.id, d.device_label, d.created_at, d.expires_at, d.last_seen_at,
            COUNT(DISTINCT p.id) AS push_subscription_count,
            MAX(p.last_success_at) AS last_push_accepted_at,
            MAX(CASE
              WHEN t.status = 'confirmed' AND t.provider_kind = 'webpush'
                AND t.vapid_public_key_hash = ? THEN t.confirmed_at
              ELSE NULL
            END)
              AS last_test_confirmed_at
       FROM contact_device_sessions d
       LEFT JOIN contact_push_subscriptions p
         ON p.contact_device_session_id = d.id AND p.revoked_at IS NULL
       LEFT JOIN contact_push_test_deliveries t
         ON t.contact_push_subscription_id = p.id
      WHERE d.revoked_at IS NULL AND d.expires_at > ?
      GROUP BY d.id, d.device_label, d.created_at, d.expires_at, d.last_seen_at
      ORDER BY d.last_seen_at DESC`,
  )
    .bind(vapidPublicKeyHash, new Date().toISOString())
    .all<{
      id: string;
      device_label: string;
      created_at: string;
      expires_at: string;
      last_seen_at: string;
      push_subscription_count: number;
      last_push_accepted_at: string | null;
      last_test_confirmed_at: string | null;
    }>();
  return ok(context, {
    devices: rows.results.map((row) => ({
      id: row.id,
      label: row.device_label,
      createdAt: row.created_at,
      expiresAt: row.expires_at,
      lastSeenAt: row.last_seen_at,
      subscriptionCount: row.push_subscription_count,
      lastPushSuccessAt: row.last_push_accepted_at,
      lastConfirmedTestAt: row.last_test_confirmed_at,
    })),
  });
});

app.delete("/api/contact/devices/:id", requireAuth, requireMutationSecurity, async (context) => {
  await parseJson(context, emptyJsonSchema, 128);
  const contactDeviceId = requireUuid(context.req.param("id"), "Contact device");
  const nowIso = new Date().toISOString();
  const results = await context.env.DB.batch([
    context.env.DB.prepare(
      "UPDATE contact_device_sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL",
    ).bind(nowIso, contactDeviceId),
    context.env.DB.prepare(
      `UPDATE contact_push_subscriptions SET revoked_at = ?
          WHERE contact_device_session_id = ? AND revoked_at IS NULL`,
    ).bind(nowIso, contactDeviceId),
    context.env.DB.prepare(
      `UPDATE contact_push_test_deliveries
            SET status = 'cancelled', claim_expires_at = NULL, claim_token = NULL
          WHERE contact_push_subscription_id IN (
            SELECT id FROM contact_push_subscriptions WHERE contact_device_session_id = ?
          ) AND status IN ('pending', 'claimed', 'retry')`,
    ).bind(contactDeviceId),
  ]);
  if ((results[0]?.meta.changes ?? 0) !== 1) {
    throw new HttpError(404, "CONTACT_DEVICE_NOT_FOUND", "Active contact device was not found.");
  }
  return ok(context, { revoked: true });
});

app.post("/api/contact/push/tests", requireAuth, requireMutationSecurity, async (context) => {
  const input = await parseJson(context, contactPushTestSchema, 256);
  await enforceRateLimit(context, "contact_push_test", 3, 60 * 60, context.get("deviceSessionId"));
  return ok(
    context,
    await sendContactPushTests(context.env, context.get("deviceSessionId"), input.clientRequestId),
  );
});

app.post("/api/contact/enroll", async (context) => {
  requireExactOrigin(context.req.header("origin"), context.env.APP_ORIGIN);
  if (context.env.TOKEN_HASH_SECRET.length < 32) {
    throw new HttpError(
      503,
      "CONTACT_AUTH_NOT_CONFIGURED",
      "Emergency-contact authentication is not configured securely.",
    );
  }
  const input = await parseJson(context, contactEnrollmentSchema, 1_024);
  await enforceRateLimit(context, "contact_enrollment", 10, 15 * 60);
  const pairingHash = await hashContactPairingToken(context.env, input.pairingToken);
  const rawSessionToken = randomToken(32);
  const sessionHash = await hashContactSessionToken(context.env, rawSessionToken);
  const now = new Date();
  const nowIso = now.toISOString();
  const expiresAt = new Date(now.getTime() + CONTACT_SESSION_LIFETIME_MS);
  const contactDeviceId = randomId();
  let results: D1Result<unknown>[];
  try {
    results = await context.env.DB.batch([
      context.env.DB.prepare(
        `INSERT INTO contact_device_sessions(
           id, pairing_token_id, token_hash, device_label,
           created_at, expires_at, last_seen_at
         )
         SELECT ?, id, ?, ?, ?, ?, ?
           FROM contact_pairing_tokens
          WHERE token_hash = ? AND redeemed_at IS NULL AND revoked_at IS NULL AND expires_at > ?
            AND NOT EXISTS (
              SELECT 1 FROM contact_device_sessions d
               WHERE d.pairing_token_id = contact_pairing_tokens.id
            )`,
      ).bind(
        contactDeviceId,
        sessionHash,
        input.deviceLabel,
        nowIso,
        expiresAt.toISOString(),
        nowIso,
        pairingHash,
        nowIso,
      ),
      context.env.DB.prepare(
        `UPDATE contact_pairing_tokens SET redeemed_at = ?
          WHERE token_hash = ? AND redeemed_at IS NULL AND revoked_at IS NULL AND expires_at > ?
            AND EXISTS (
              SELECT 1 FROM contact_device_sessions d
               WHERE d.id = ? AND d.pairing_token_id = contact_pairing_tokens.id
            )`,
      ).bind(nowIso, pairingHash, nowIso, contactDeviceId),
    ]);
  } catch {
    throw new HttpError(
      401,
      "CONTACT_PAIRING_INVALID",
      "The contact pairing code is invalid, expired, revoked, or already used.",
    );
  }
  if ((results[0]?.meta.changes ?? 0) !== 1 || (results[1]?.meta.changes ?? 0) !== 1) {
    throw new HttpError(
      401,
      "CONTACT_PAIRING_INVALID",
      "The contact pairing code is invalid, expired, revoked, or already used.",
    );
  }
  writeContactSessionCookie(context, rawSessionToken, expiresAt);
  return ok(
    context,
    {
      authenticated: true as const,
      csrfToken: await contactCsrfForToken(context.env, rawSessionToken),
      device: {
        id: contactDeviceId,
        label: input.deviceLabel,
        createdAt: nowIso,
        expiresAt: expiresAt.toISOString(),
        lastSeenAt: nowIso,
      },
    },
    201,
  );
});

app.get("/api/contact/session", async (context) => {
  const auth = await authenticateContact(context);
  if (!auth) return ok(context, { authenticated: false as const });
  return ok(context, {
    authenticated: true as const,
    csrfToken: auth.csrfToken,
    device: {
      id: auth.row.id,
      label: auth.row.device_label,
      createdAt: auth.row.created_at,
      expiresAt: auth.row.expires_at,
      lastSeenAt: auth.row.last_seen_at,
    },
  });
});

app.post(
  "/api/contact/logout",
  requireContactAuth,
  requireContactMutationSecurity,
  async (context) => {
    await parseJson(context, emptyJsonSchema, 128);
    const contactDeviceId = context.get("contactDeviceSessionId");
    const nowIso = new Date().toISOString();
    await context.env.DB.batch([
      context.env.DB.prepare(
        "UPDATE contact_device_sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL",
      ).bind(nowIso, contactDeviceId),
      context.env.DB.prepare(
        `UPDATE contact_push_subscriptions SET revoked_at = ?
          WHERE contact_device_session_id = ? AND revoked_at IS NULL`,
      ).bind(nowIso, contactDeviceId),
      context.env.DB.prepare(
        `UPDATE contact_push_test_deliveries
            SET status = 'cancelled', claim_expires_at = NULL, claim_token = NULL
          WHERE contact_push_subscription_id IN (
            SELECT id FROM contact_push_subscriptions WHERE contact_device_session_id = ?
          ) AND status IN ('pending', 'claimed', 'retry')`,
      ).bind(contactDeviceId),
    ]);
    clearContactSessionCookie(context);
    return ok(context, { authenticated: false as const });
  },
);

app.get("/api/contact/push/public-key", requireContactAuth, (context) => {
  const configured =
    context.env.PUSH_PROVIDER === "webpush" &&
    Boolean(
      context.env.VAPID_PUBLIC_KEY && context.env.VAPID_PRIVATE_KEY && context.env.VAPID_SUBJECT,
    );
  return ok(context, {
    publicKey: configured ? context.env.VAPID_PUBLIC_KEY : null,
    configured,
    liveDeliveryEnabled: configured && context.env.CONTACT_PUSH_LIVE === "true",
  });
});

app.post(
  "/api/contact/push/subscriptions",
  requireContactAuth,
  requireContactMutationSecurity,
  async (context) => {
    const input = await parseJson(context, pushSubscriptionSchema, 4_096);
    const contactDeviceId = context.get("contactDeviceSessionId");
    const nowIso = new Date().toISOString();
    await context.env.DB.batch([
      // A session snapshot identifies one concrete subscription row and key
      // pair. Never reassign it to another device or mutate its credentials.
      // Retire a changed/re-paired endpoint inside this transaction so the
      // registration below creates a fresh unsnapshotted identity. An exact
      // repeat from the same active device remains idempotent.
      context.env.DB.prepare(
        `UPDATE contact_push_subscriptions
            SET endpoint = 'https://revoked.invalid/' || id,
                revoked_at = COALESCE(revoked_at, ?)
          WHERE endpoint = ?
            AND EXISTS (
              SELECT 1 FROM sailing_session_contact_push_recipients snapshot
               WHERE snapshot.contact_push_subscription_id = contact_push_subscriptions.id
            )
            AND (
              (
                contact_device_session_id = ?
                AND (revoked_at IS NOT NULL OR p256dh <> ? OR auth_secret <> ?)
              )
              OR (
                contact_device_session_id <> ?
                AND (
                  revoked_at IS NOT NULL OR NOT EXISTS (
                    SELECT 1 FROM contact_device_sessions prior_device
                     WHERE prior_device.id = contact_push_subscriptions.contact_device_session_id
                       AND prior_device.revoked_at IS NULL AND prior_device.expires_at > ?
                  )
                )
              )
            )`,
      ).bind(
        nowIso,
        input.endpoint,
        contactDeviceId,
        input.p256dh,
        input.authSecret,
        contactDeviceId,
        nowIso,
      ),
      context.env.DB.prepare(
        `INSERT INTO contact_push_subscriptions(
           id, contact_device_session_id, endpoint, p256dh, auth_secret, created_at
         )
         SELECT ?, ?, ?, ?, ?, ?
          WHERE NOT EXISTS (
            SELECT 1 FROM push_subscriptions owner_push
            JOIN owner_device_sessions owner_device
              ON owner_device.id = owner_push.owner_device_session_id
            WHERE owner_push.endpoint = ? AND owner_push.revoked_at IS NULL
              AND owner_device.revoked_at IS NULL AND owner_device.expires_at > ?
          )
         ON CONFLICT(endpoint) DO UPDATE SET
           contact_device_session_id = excluded.contact_device_session_id,
           p256dh = excluded.p256dh,
           auth_secret = excluded.auth_secret,
           created_at = excluded.created_at,
           last_success_at = NULL,
           failure_count = 0,
           revoked_at = NULL
         WHERE contact_push_subscriptions.contact_device_session_id = excluded.contact_device_session_id
            OR contact_push_subscriptions.revoked_at IS NOT NULL
            OR NOT EXISTS (
              SELECT 1 FROM contact_device_sessions prior_device
               WHERE prior_device.id = contact_push_subscriptions.contact_device_session_id
                 AND prior_device.revoked_at IS NULL AND prior_device.expires_at > ?
            )`,
      ).bind(
        randomId(),
        contactDeviceId,
        input.endpoint,
        input.p256dh,
        input.authSecret,
        nowIso,
        input.endpoint,
        nowIso,
        nowIso,
      ),
      context.env.DB.prepare(
        `UPDATE contact_push_subscriptions SET revoked_at = ?
          WHERE contact_device_session_id = ? AND endpoint <> ? AND revoked_at IS NULL
            AND EXISTS (
              SELECT 1 FROM contact_push_subscriptions current_push
               WHERE current_push.contact_device_session_id = ?
                 AND current_push.endpoint = ? AND current_push.revoked_at IS NULL
            )`,
      ).bind(nowIso, contactDeviceId, input.endpoint, contactDeviceId, input.endpoint),
      context.env.DB.prepare(
        `UPDATE contact_push_test_deliveries
            SET status = 'cancelled', confirmed_at = NULL,
                claim_expires_at = NULL, claim_token = NULL
          WHERE contact_push_subscription_id IN (
            SELECT id FROM contact_push_subscriptions
             WHERE contact_device_session_id = ?
          ) AND status IN ('pending', 'claimed', 'accepted', 'confirmed', 'retry')
            AND EXISTS (
              SELECT 1 FROM contact_push_subscriptions current_push
               WHERE current_push.contact_device_session_id = ?
                 AND current_push.endpoint = ? AND current_push.revoked_at IS NULL
            )`,
      ).bind(contactDeviceId, contactDeviceId, input.endpoint),
    ]);
    const stored = await context.env.DB.prepare(
      `SELECT id FROM contact_push_subscriptions
        WHERE endpoint = ? AND contact_device_session_id = ? AND revoked_at IS NULL`,
    )
      .bind(input.endpoint, contactDeviceId)
      .first<{ id: string }>();
    if (!stored) {
      throw new HttpError(
        409,
        "PUSH_ENDPOINT_ROLE_OR_OWNERSHIP_CONFLICT",
        "This push endpoint belongs to another active SailCheck role or contact device.",
      );
    }
    return ok(context, { id: stored.id, subscribed: true }, 201);
  },
);

app.post(
  "/api/contact/push/subscriptions/verify",
  requireContactAuth,
  requireContactMutationSecurity,
  async (context) => {
    const input = await parseJson(context, pushSubscriptionLookupSchema, 2_304);
    const subscription = await context.env.DB.prepare(
      `SELECT id FROM contact_push_subscriptions
        WHERE contact_device_session_id = ? AND endpoint = ? AND revoked_at IS NULL`,
    )
      .bind(context.get("contactDeviceSessionId"), input.endpoint)
      .first<{ id: string }>();
    return ok(context, { registered: Boolean(subscription) });
  },
);

app.delete(
  "/api/contact/push/subscriptions/:id",
  requireContactAuth,
  requireContactMutationSecurity,
  async (context) => {
    await parseJson(context, emptyJsonSchema, 128);
    const subscriptionId = requireUuid(context.req.param("id"), "Push subscription");
    const contactDeviceId = context.get("contactDeviceSessionId");
    const nowIso = new Date().toISOString();
    const results = await context.env.DB.batch([
      context.env.DB.prepare(
        `UPDATE contact_push_subscriptions SET revoked_at = ?
          WHERE id = ? AND contact_device_session_id = ? AND revoked_at IS NULL`,
      ).bind(nowIso, subscriptionId, contactDeviceId),
      context.env.DB.prepare(
        `UPDATE contact_push_test_deliveries
            SET status = 'cancelled', claim_expires_at = NULL, claim_token = NULL
          WHERE contact_push_subscription_id = ?
            AND status IN ('pending', 'claimed', 'retry')`,
      ).bind(subscriptionId),
    ]);
    if ((results[0]?.meta.changes ?? 0) !== 1) {
      throw new HttpError(404, "SUBSCRIPTION_NOT_FOUND", "Subscription was not found.");
    }
    return ok(context, { revoked: true });
  },
);

app.post(
  "/api/contact/push/tests/:deliveryId/confirm",
  requireContactAuth,
  requireContactMutationSecurity,
  async (context) => {
    await parseJson(context, contactPushTestConfirmationSchema, 128);
    const deliveryId = requireUuid(context.req.param("deliveryId"), "Push test delivery");
    const contactDeviceId = context.get("contactDeviceSessionId");
    const existing = await context.env.DB.prepare(
      `SELECT t.status, t.accepted_at, t.confirmed_at
         FROM contact_push_test_deliveries t
         JOIN contact_push_subscriptions p ON p.id = t.contact_push_subscription_id
        WHERE t.id = ? AND p.contact_device_session_id = ? AND p.revoked_at IS NULL`,
    )
      .bind(deliveryId, contactDeviceId)
      .first<{ status: string; accepted_at: string | null; confirmed_at: string | null }>();
    if (!existing) {
      throw new HttpError(404, "CONTACT_PUSH_TEST_NOT_FOUND", "Push test delivery was not found.");
    }
    if (existing.status === "confirmed" && existing.confirmed_at) {
      return ok(context, {
        confirmed: true as const,
        confirmedAt: existing.confirmed_at,
      });
    }
    if (!existing.accepted_at || existing.status !== "accepted") {
      throw new HttpError(
        409,
        "CONTACT_PUSH_TEST_NOT_ACCEPTED",
        "The push provider has not confirmed acceptance of this test delivery.",
      );
    }
    const now = new Date();
    if (Date.parse(existing.accepted_at) < now.getTime() - CONTACT_TEST_CONFIRMATION_WINDOW_MS) {
      throw new HttpError(
        409,
        "CONTACT_PUSH_TEST_CONFIRMATION_EXPIRED",
        "This push test is too old to confirm; ask the owner to send a new test.",
      );
    }
    const confirmedAt = now.toISOString();
    const update = await context.env.DB.prepare(
      `UPDATE contact_push_test_deliveries SET status = 'confirmed', confirmed_at = ?
        WHERE id = ? AND status = 'accepted' AND accepted_at IS NOT NULL
          AND contact_push_subscription_id IN (
            SELECT id FROM contact_push_subscriptions
             WHERE contact_device_session_id = ? AND revoked_at IS NULL
          )`,
    )
      .bind(confirmedAt, deliveryId, contactDeviceId)
      .run();
    if ((update.meta.changes ?? 0) !== 1) {
      throw new HttpError(
        409,
        "CONTACT_PUSH_TEST_CONFIRMATION_NOT_RECORDED",
        "The server did not confirm receipt of the contact push test.",
        true,
      );
    }
    return ok(context, {
      confirmed: true as const,
      confirmedAt,
    });
  },
);

app.get("/api/config", requireAuth, (context) =>
  ok(context, {
    ownerDisplayName: context.env.OWNER_DISPLAY_NAME ?? DEFAULTS.ownerDisplayName,
    timeZone: TIME_ZONE,
    homePort: context.env.HOME_PORT ?? DEFAULTS.homePort,
    defaultRouteNote: context.env.DEFAULT_ROUTE_NOTE ?? DEFAULTS.routeNote,
    boats: BOATS,
    defaults: DEFAULTS,
    disclaimer: DISCLAIMER,
    emergencyContact: {
      name: context.env.EMERGENCY_CONTACT_NAME ?? "Not configured",
      maskedPhone: maskPhone(context.env.EMERGENCY_CONTACT_PHONE_E164),
      channels: configuredContactAlertChannels(context.env).canonical,
    },
    emergencyNumbers: {
      maritimeRescue: context.env.MARITIME_RESCUE_PHONE ?? "+3582941000",
      generalEmergency: context.env.GENERAL_EMERGENCY_PHONE ?? "112",
    },
    liveAlertsEnabled: isProduction(context.env) && context.env.ALERTS_LIVE === "true",
    contactPushLiveEnabled: isProduction(context.env) && context.env.CONTACT_PUSH_LIVE === "true",
  }),
);

app.get("/api/health", requireAuth, async (context) => {
  const now = new Date();
  const contactChannels = configuredContactAlertChannels(context.env);
  const vapidPublicKeyHash = context.env.VAPID_PUBLIC_KEY
    ? await sha256(context.env.VAPID_PUBLIC_KEY)
    : null;
  const [
    heartbeat,
    smsTest,
    mockSmsTest,
    activeCount,
    latestAlert,
    retention,
    pushCount,
    lastPush,
    contactPushCount,
    lastConfirmedContactPushTest,
  ] = await Promise.all([
    getSchedulerHeartbeat(context.env.DB),
    context.env.DB.prepare(
      "SELECT value FROM system_health WHERE key = 'last_successful_sms_test_at'",
    ).first<{
      value: string;
    }>(),
    context.env.DB.prepare(
      "SELECT value FROM system_health WHERE key = 'last_mock_sms_test_at'",
    ).first<{
      value: string;
    }>(),
    context.env.DB.prepare(
      "SELECT COUNT(*) AS count FROM sailing_sessions WHERE status = 'active'",
    ).first<{
      count: number;
    }>(),
    context.env.DB.prepare(
      `SELECT alert_type, channel, status, provider_delivery_status,
              provider_status_updated_at, last_error_code, created_at, sent_at
         FROM alert_deliveries
        ORDER BY COALESCE(provider_status_updated_at, sent_at, created_at) DESC, created_at DESC
        LIMIT 1`,
    ).first<Record<string, string | null>>(),
    context.env.DB.prepare(
      "SELECT value FROM system_health WHERE key = 'retention_last_success_at'",
    ).first<{
      value: string;
    }>(),
    context.env.DB.prepare(
      `SELECT COUNT(*) AS count FROM push_subscriptions p
        JOIN owner_device_sessions d ON d.id = p.owner_device_session_id
       WHERE p.revoked_at IS NULL AND d.revoked_at IS NULL AND d.expires_at > ?`,
    )
      .bind(now.toISOString())
      .first<{ count: number }>(),
    context.env.DB.prepare(
      "SELECT value FROM system_health WHERE key = 'last_successful_owner_push_at'",
    ).first<{ value: string }>(),
    context.env.DB.prepare(
      `SELECT COUNT(*) AS count FROM contact_push_subscriptions p
        JOIN contact_device_sessions d ON d.id = p.contact_device_session_id
       WHERE p.revoked_at IS NULL AND d.revoked_at IS NULL AND d.expires_at > ?`,
    )
      .bind(now.toISOString())
      .first<{ count: number }>(),
    context.env.DB.prepare(
      `WITH active_subscriptions AS (
         SELECT p.id,
                (SELECT MAX(t.confirmed_at)
                   FROM contact_push_test_deliveries t
                  WHERE t.contact_push_subscription_id = p.id
                    AND t.status = 'confirmed'
                    AND t.provider_kind = 'webpush'
                    AND t.vapid_public_key_hash = ?) AS confirmed_at
           FROM contact_push_subscriptions p
           JOIN contact_device_sessions d ON d.id = p.contact_device_session_id
          WHERE p.revoked_at IS NULL AND d.revoked_at IS NULL AND d.expires_at > ?
       )
       SELECT CASE
                WHEN COUNT(*) > 0 AND COUNT(confirmed_at) = COUNT(*) THEN MIN(confirmed_at)
                ELSE NULL
              END AS confirmed_at
         FROM active_subscriptions`,
    )
      .bind(vapidPublicKeyHash, now.toISOString())
      .first<{ confirmed_at: string | null }>(),
  ]);
  return ok(context, {
    appVersion: context.env.APP_VERSION ?? "development",
    environment: context.env.APP_ENV ?? "development",
    d1Status: "reachable",
    schedulerHeartbeatAt: heartbeat,
    schedulerHealthy: isFresh(heartbeat, now, DEFAULTS.schedulerHealthySeconds),
    schedulerAgeSeconds: heartbeat
      ? Math.max(0, Math.floor((now.getTime() - Date.parse(heartbeat)) / 1_000))
      : null,
    activeSessionCount: activeCount?.count ?? 0,
    smsProvider: context.env.SMS_PROVIDER ?? "console",
    pushProvider: context.env.PUSH_PROVIDER ?? "mock",
    vapidConfigured: Boolean(
      context.env.VAPID_PUBLIC_KEY && context.env.VAPID_PRIVATE_KEY && context.env.VAPID_SUBJECT,
    ),
    testOnlyEnvironment: context.env.TEST_ONLY_ENVIRONMENT === "true",
    liveAlertsEnabled: context.env.ALERTS_LIVE === "true",
    selectedContactChannels: contactChannels.canonical,
    contactChannelsValid: contactChannels.valid,
    contactPushLiveEnabled: context.env.CONTACT_PUSH_LIVE === "true",
    contactPushSubscriptionCount: contactPushCount?.count ?? 0,
    lastConfirmedContactPushTestAt: lastConfirmedContactPushTest?.confirmed_at ?? null,
    lastSuccessfulSmsTestAt: smsTest?.value ?? null,
    lastMockSmsTestAt: mockSmsTest?.value ?? null,
    latestAlertDelivery: latestAlert ?? null,
    retentionLastRunAt: retention?.value ?? null,
    retentionNextScheduledAt: nextDailyUtcRun(now, 2, 15).toISOString(),
    pushSubscriptionCount: pushCount?.count ?? 0,
    lastSuccessfulOwnerPushAt: lastPush?.value ?? null,
  });
});

app.get("/api/preflight", requireAuth, async (context) =>
  ok(context, await buildPreflight(context.env)),
);

app.post("/api/alerts/test", requireAuth, requireMutationSecurity, async (context) => {
  const input = await parseJson(context, testAlertSchema, 256);
  type TestRequestRow = {
    status: string;
    accepted_at: string | null;
    last_error_code: string | null;
  };
  const existing = await context.env.DB.prepare(
    `SELECT status, accepted_at, last_error_code FROM test_alert_requests
      WHERE client_request_id = ? AND owner_device_session_id = ?`,
  )
    .bind(input.clientRequestId, context.get("deviceSessionId"))
    .first<TestRequestRow>();
  const isRealProvider =
    (context.env.SMS_PROVIDER ?? "console") === "twilio" && context.env.ALERTS_LIVE === "true";
  if (existing?.status === "accepted" && existing.accepted_at) {
    return ok(context, {
      acceptedAt: existing.accepted_at,
      realProvider: isRealProvider,
      idempotentReplay: true,
    });
  }
  if (existing?.status === "ambiguous" || existing?.status === "permanent_failure") {
    throw new HttpError(
      503,
      existing.last_error_code ?? "TEST_SMS_FAILED",
      existing.status === "ambiguous"
        ? "The prior test SMS outcome is unknown; inspect diagnostics before sending another."
        : "The prior test SMS request failed permanently.",
    );
  }
  await enforceRateLimit(context, "test_sms", 3, 60 * 60);
  const destination = context.env.EMERGENCY_CONTACT_PHONE_E164;
  if (!destination)
    throw new HttpError(503, "EMERGENCY_CONTACT_MISSING", "Emergency contact is not configured.");
  const now = new Date();
  const nowIso = now.toISOString();
  await context.env.DB.prepare(
    `INSERT OR IGNORE INTO test_alert_requests(
      client_request_id, owner_device_session_id, status, created_at
    ) VALUES (?, ?, 'pending', ?)`,
  )
    .bind(input.clientRequestId, context.get("deviceSessionId"), nowIso)
    .run();
  const claim = await context.env.DB.prepare(
    `UPDATE test_alert_requests SET status = 'claimed', claim_expires_at = ?, last_error_code = NULL
      WHERE client_request_id = ? AND owner_device_session_id = ?
        AND (status IN ('pending', 'retry') OR (status = 'claimed' AND claim_expires_at <= ?))`,
  )
    .bind(
      new Date(now.getTime() + 2 * 60_000).toISOString(),
      input.clientRequestId,
      context.get("deviceSessionId"),
      nowIso,
    )
    .run();
  if ((claim.meta.changes ?? 0) !== 1) {
    const concurrent = await context.env.DB.prepare(
      `SELECT status, accepted_at, last_error_code FROM test_alert_requests
        WHERE client_request_id = ? AND owner_device_session_id = ?`,
    )
      .bind(input.clientRequestId, context.get("deviceSessionId"))
      .first<TestRequestRow>();
    if (concurrent?.status === "accepted" && concurrent.accepted_at) {
      return ok(context, {
        acceptedAt: concurrent.accepted_at,
        realProvider: isRealProvider,
        idempotentReplay: true,
      });
    }
    throw new HttpError(
      409,
      "TEST_SMS_IN_PROGRESS",
      "This test SMS request is already being processed.",
      true,
    );
  }
  const provider = createSmsProvider(context.env, true);
  let acceptance: Awaited<ReturnType<typeof provider.send>>;
  try {
    acceptance = await provider.send({
      to: destination,
      body: testSms(context.env.OWNER_DISPLAY_NAME ?? DEFAULTS.ownerDisplayName),
      idempotencyKey: `test:${context.get("deviceSessionId")}:${input.clientRequestId}`,
    });
  } catch (error) {
    const providerError = classifyProviderError(error);
    await context.env.DB.prepare(
      `UPDATE test_alert_requests SET status = ?, last_error_code = ?, claim_expires_at = NULL
        WHERE client_request_id = ? AND owner_device_session_id = ?`,
    )
      .bind(
        providerError.kind === "transient"
          ? "retry"
          : providerError.kind === "ambiguous"
            ? "ambiguous"
            : "permanent_failure",
        providerError.code,
        input.clientRequestId,
        context.get("deviceSessionId"),
      )
      .run();
    throw new HttpError(
      503,
      providerError.code,
      providerError.kind === "ambiguous"
        ? "The test SMS outcome is unknown; inspect diagnostics before sending another."
        : "The test SMS provider did not accept the message.",
      providerError.kind === "transient",
    );
  }
  const key = isRealProvider ? "last_successful_sms_test_at" : "last_mock_sms_test_at";
  try {
    await context.env.DB.batch([
      context.env.DB.prepare(
        `UPDATE test_alert_requests SET status = 'accepted', provider_message_id = ?, accepted_at = ?,
          claim_expires_at = NULL WHERE client_request_id = ? AND owner_device_session_id = ?
          AND status = 'claimed'`,
      ).bind(
        acceptance.providerMessageId,
        acceptance.acceptedAt,
        input.clientRequestId,
        context.get("deviceSessionId"),
      ),
      context.env.DB.prepare(
        `INSERT INTO system_health(key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      ).bind(key, acceptance.acceptedAt, acceptance.acceptedAt),
    ]);
  } catch {
    try {
      await context.env.DB.prepare(
        `UPDATE test_alert_requests SET status = 'ambiguous', last_error_code = 'PROVIDER_ACCEPTED_DB_WRITE_FAILED',
          provider_message_id = ?, accepted_at = ?, claim_expires_at = NULL
          WHERE client_request_id = ? AND owner_device_session_id = ?`,
      )
        .bind(
          acceptance.providerMessageId,
          acceptance.acceptedAt,
          input.clientRequestId,
          context.get("deviceSessionId"),
        )
        .run();
    } catch {
      console.error(JSON.stringify({ event: "test_sms_acceptance_persistence_failed" }));
    }
    throw new HttpError(
      503,
      "TEST_SMS_ACCEPTANCE_UNCONFIRMED",
      "The provider accepted the test SMS, but SailCheck could not persist confirmation. Do not retry until diagnostics are checked.",
    );
  }
  return ok(context, {
    acceptedAt: acceptance.acceptedAt,
    realProvider: isRealProvider,
    idempotentReplay: false,
  });
});

app.get("/api/push/public-key", requireAuth, (context) => {
  const configured =
    context.env.PUSH_PROVIDER === "webpush" &&
    Boolean(
      context.env.VAPID_PUBLIC_KEY && context.env.VAPID_PRIVATE_KEY && context.env.VAPID_SUBJECT,
    );
  return ok(context, {
    publicKey: configured ? context.env.VAPID_PUBLIC_KEY : null,
    configured,
  });
});

app.post("/api/push/subscriptions", requireAuth, requireMutationSecurity, async (context) => {
  const input = await parseJson(context, pushSubscriptionSchema, 4_096);
  const id = randomId();
  const ownerDeviceId = context.get("deviceSessionId");
  const nowIso = new Date().toISOString();
  await context.env.DB.batch([
    context.env.DB.prepare(
      `INSERT INTO push_subscriptions(
        id, owner_device_session_id, endpoint, p256dh, auth_secret, created_at
      )
      SELECT ?, ?, ?, ?, ?, ?
       WHERE NOT EXISTS (
         SELECT 1 FROM contact_push_subscriptions contact_push
         JOIN contact_device_sessions contact_device
           ON contact_device.id = contact_push.contact_device_session_id
         WHERE contact_push.endpoint = ? AND contact_push.revoked_at IS NULL
           AND contact_device.revoked_at IS NULL AND contact_device.expires_at > ?
       )
      ON CONFLICT(endpoint) DO UPDATE SET
        owner_device_session_id = excluded.owner_device_session_id,
        p256dh = excluded.p256dh,
        auth_secret = excluded.auth_secret,
        created_at = excluded.created_at,
        last_success_at = NULL,
        failure_count = 0,
        revoked_at = NULL
      WHERE push_subscriptions.owner_device_session_id = excluded.owner_device_session_id
         OR push_subscriptions.revoked_at IS NOT NULL
         OR NOT EXISTS (
           SELECT 1 FROM owner_device_sessions prior_device
            WHERE prior_device.id = push_subscriptions.owner_device_session_id
              AND prior_device.revoked_at IS NULL AND prior_device.expires_at > ?
         )`,
    ).bind(
      id,
      ownerDeviceId,
      input.endpoint,
      input.p256dh,
      input.authSecret,
      nowIso,
      input.endpoint,
      nowIso,
      nowIso,
    ),
    context.env.DB.prepare(
      `UPDATE push_subscriptions SET revoked_at = ?
        WHERE owner_device_session_id = ? AND endpoint <> ? AND revoked_at IS NULL
          AND EXISTS (
            SELECT 1 FROM push_subscriptions current_push
             WHERE current_push.owner_device_session_id = ?
               AND current_push.endpoint = ? AND current_push.revoked_at IS NULL
          )`,
    ).bind(nowIso, ownerDeviceId, input.endpoint, ownerDeviceId, input.endpoint),
  ]);
  const stored = await context.env.DB.prepare(
    `SELECT id FROM push_subscriptions
      WHERE endpoint = ? AND owner_device_session_id = ? AND revoked_at IS NULL`,
  )
    .bind(input.endpoint, ownerDeviceId)
    .first<{ id: string }>();
  if (!stored) {
    throw new HttpError(
      409,
      "PUSH_ENDPOINT_ROLE_OR_OWNERSHIP_CONFLICT",
      "This push endpoint belongs to another active SailCheck role or owner device.",
    );
  }
  return ok(context, { id: stored.id, subscribed: true }, 201);
});

app.post(
  "/api/push/subscriptions/verify",
  requireAuth,
  requireMutationSecurity,
  async (context) => {
    const input = await parseJson(context, pushSubscriptionLookupSchema, 2_304);
    const subscription = await context.env.DB.prepare(
      `SELECT id FROM push_subscriptions
        WHERE owner_device_session_id = ? AND endpoint = ? AND revoked_at IS NULL`,
    )
      .bind(context.get("deviceSessionId"), input.endpoint)
      .first<{ id: string }>();
    return ok(context, { registered: Boolean(subscription) });
  },
);

app.delete("/api/push/subscriptions/:id", requireAuth, requireMutationSecurity, async (context) => {
  const result = await context.env.DB.prepare(
    `UPDATE push_subscriptions SET revoked_at = ? WHERE id = ? AND owner_device_session_id = ?`,
  )
    .bind(new Date().toISOString(), context.req.param("id"), context.get("deviceSessionId"))
    .run();
  if ((result.meta.changes ?? 0) !== 1)
    throw new HttpError(404, "SUBSCRIPTION_NOT_FOUND", "Subscription was not found.");
  return ok(context, { revoked: true });
});

app.post("/api/sessions", requireAuth, requireMutationSecurity, async (context) => {
  const input = await parseJson(context, startSessionSchema);
  const device = await context.env.DB.prepare(
    `SELECT disclaimer_accepted_at, expires_at FROM owner_device_sessions
      WHERE id = ? AND revoked_at IS NULL`,
  )
    .bind(context.get("deviceSessionId"))
    .first<{ disclaimer_accepted_at: string | null; expires_at: string }>();
  if (!device?.disclaimer_accepted_at) {
    throw new HttpError(
      409,
      "DISCLAIMER_REQUIRED",
      "Accept the safety disclaimer on this device before starting a session.",
    );
  }
  const followupSeconds = input.testMode ? TEST_TIMINGS.followupSeconds : DEFAULTS.followupSeconds;
  const requiredCredentialCoverageUntil = new Date(
    Date.parse(input.expectedReturnAt) + (input.graceSeconds + followupSeconds) * 1_000,
  ).toISOString();
  if (device.expires_at <= requiredCredentialCoverageUntil) {
    throw new HttpError(
      409,
      "OWNER_SESSION_EXPIRES_TOO_SOON",
      "This owner-device session expires before the sailing plan and alert window end. Sign in again before starting.",
    );
  }
  if (configuredContactAlertChannels(context.env).channels.includes("push")) {
    const contactCoverage = await context.env.DB.prepare(
      `SELECT COUNT(*) AS recipient_count,
              COALESCE(SUM(CASE WHEN d.expires_at > ? THEN 1 ELSE 0 END), 0)
                AS covered_recipient_count
         FROM contact_push_subscriptions p
        JOIN contact_device_sessions d ON d.id = p.contact_device_session_id
       WHERE p.revoked_at IS NULL AND d.revoked_at IS NULL AND d.expires_at > ?`,
    )
      .bind(requiredCredentialCoverageUntil, new Date().toISOString())
      .first<{ recipient_count: number; covered_recipient_count: number }>();
    if (!contactCoverage || contactCoverage.recipient_count < 1) {
      throw new HttpError(
        503,
        "CONTACT_PUSH_SUBSCRIPTION_MISSING",
        "No active paired contact push recipient is available.",
      );
    }
    if (contactCoverage.covered_recipient_count !== contactCoverage.recipient_count) {
      throw new HttpError(
        503,
        "CONTACT_DEVICE_EXPIRES_TOO_SOON",
        "Every active paired contact push recipient must remain valid through the sailing plan and alert window.",
      );
    }
  }
  return ok(context, await startSession(context.env, input), 201);
});

app.get("/api/sessions/current", requireAuth, async (context) => {
  const row = await getActiveSessionRow(context.env.DB);
  return ok(context, { session: row ? await sessionRowToOwnerView(context.env.DB, row) : null });
});

app.get("/api/sessions/:id", requireAuth, async (context) => {
  const row = await getSessionRow(context.env.DB, context.req.param("id"));
  if (!row) throw new HttpError(404, "SESSION_NOT_FOUND", "Sailing session was not found.");
  return ok(context, { session: await sessionRowToOwnerView(context.env.DB, row) });
});

app.post("/api/sessions/:id/checkins", requireAuth, requireMutationSecurity, async (context) => {
  const input = await parseJson(context, checkinSchema);
  return ok(context, await checkIn(context.env, context.req.param("id"), input));
});

app.post("/api/sessions/:id/locations", requireAuth, requireMutationSecurity, async (context) => {
  const input = await parseJson(context, locationUploadSchema);
  return ok(context, await uploadLocation(context.env, context.req.param("id"), input.location));
});

app.post("/api/sessions/:id/end", requireAuth, requireMutationSecurity, async (context) => {
  const input = await parseJson(context, endSessionSchema);
  return ok(context, await endSession(context.env, context.req.param("id"), input.notifyContact));
});

app.delete("/api/sessions/:id", requireAuth, requireMutationSecurity, async (context) => {
  await parseJson(context, emptyJsonSchema, 128);
  const sessionId = context.req.param("id");
  const row = await getSessionRow(context.env.DB, sessionId);
  if (!row) throw new HttpError(404, "SESSION_NOT_FOUND", "Sailing session was not found.");
  if (row.status !== "ended") {
    throw new HttpError(
      409,
      "ACTIVE_SESSION_DELETE_BLOCKED",
      "End the active session safely before deleting its data.",
    );
  }
  const unsettled = await context.env.DB.prepare(
    `SELECT COUNT(*) AS count FROM alert_deliveries
      WHERE sailing_session_id = ? AND status IN ('pending', 'retry', 'claimed', 'ambiguous')`,
  )
    .bind(sessionId)
    .first<{ count: number }>();
  const unresolvedAccepted = await context.env.DB.prepare(
    `SELECT COUNT(*) AS count FROM alert_deliveries incident
      WHERE incident.sailing_session_id = ?
        AND incident.alert_type IN ('missed', 'followup', 'sos', 'start_link')
        AND incident.status = 'accepted'
        AND NOT EXISTS (
          SELECT 1 FROM alert_deliveries resolution
           WHERE resolution.sailing_session_id = incident.sailing_session_id
             AND resolution.checkin_cycle = incident.checkin_cycle
             AND resolution.alert_type = 'resolution'
             AND resolution.channel = incident.channel
             AND resolution.recipient_kind = incident.recipient_kind
             AND resolution.recipient_key = incident.recipient_key
             AND resolution.status = 'accepted'
        )`,
  )
    .bind(sessionId)
    .first<{ count: number }>();
  if ((unsettled?.count ?? 0) > 0 || (unresolvedAccepted?.count ?? 0) > 0) {
    throw new HttpError(
      409,
      "ALERT_DELIVERY_UNSETTLED",
      "Completed-session data cannot be deleted until contact-alert delivery is safely settled.",
      true,
    );
  }
  await context.env.DB.prepare("DELETE FROM sailing_sessions WHERE id = ? AND status = 'ended'")
    .bind(sessionId)
    .run();
  if (await getSessionRow(context.env.DB, sessionId)) {
    throw new HttpError(
      409,
      "SESSION_DELETE_NOT_CONFIRMED",
      "The server did not confirm data deletion.",
      true,
    );
  }
  return ok(context, { deleted: true });
});

app.post("/api/sessions/:id/sos", requireAuth, requireMutationSecurity, async (context) => {
  await enforceRateLimit(context, "sos", 5, 10 * 60);
  const input = await parseJson(context, sosSchema);
  const created = await triggerSos(
    context.env,
    context.req.param("id"),
    input.clientRequestId,
    input.location,
  );
  // SOS work is processed immediately; Cron remains the retry path.
  // Inline processing improves SOS latency but must not impersonate the Cron health signal.
  await runDeadlineScheduler(context.env, undefined, undefined, undefined, false);
  const deliveries = await context.env.DB.prepare(
    `SELECT channel, status, last_error_code, sent_at
       FROM alert_deliveries
      WHERE sailing_session_id = ? AND checkin_cycle = ? AND alert_type = 'sos'
        AND recipient_kind = 'emergency_contact'
      ORDER BY channel, created_at, id`,
  )
    .bind(context.req.param("id"), created.sosCheckinCycle)
    .all<{
      channel: "sms" | "push";
      status: string;
      last_error_code: string | null;
      sent_at: string | null;
    }>();
  const contactDeliveries = deliveries.results.map((delivery) => ({
    channel: delivery.channel,
    status: delivery.status,
    providerAcceptedAt: delivery.sent_at,
    errorCode: delivery.last_error_code,
  }));
  const selectedChannels = sessionContactAlertChannels(created.session.contactChannels);
  const providerAcceptedCount = contactDeliveries.filter(
    (delivery) => delivery.status === "accepted",
  ).length;
  const expectedDestinationCount = selectedChannels.reduce(
    (count, channel) => count + (channel === "sms" ? 1 : created.session.contactPushRecipientCount),
    0,
  );
  const allSelectedDestinationsAccepted =
    expectedDestinationCount > 0 &&
    contactDeliveries.length === expectedDestinationCount &&
    providerAcceptedCount === expectedDestinationCount &&
    selectedChannels.every((channel) => {
      const matching = contactDeliveries.filter((delivery) => delivery.channel === channel);
      const expectedForChannel = channel === "sms" ? 1 : created.session.contactPushRecipientCount;
      return (
        matching.length === expectedForChannel &&
        matching.every((delivery) => delivery.status === "accepted")
      );
    });
  return ok(context, {
    ...created,
    contactDeliveries,
    expectedDestinationCount,
    providerAcceptedCount,
    allSelectedDestinationsAccepted,
  });
});

app.post(
  "/api/sessions/:id/revoke-public-link",
  requireAuth,
  requireMutationSecurity,
  async (context) => {
    await parseJson(context, emptyJsonSchema, 128);
    return ok(context, {
      revoked: true,
      ...(await revokePublicLink(context.env, context.req.param("id"))),
    });
  },
);

app.post("/api/dev/run-scheduler", requireAuth, requireMutationSecurity, async (context) => {
  if (isProduction(context.env)) throw new HttpError(404, "NOT_FOUND", "Route not found.");
  await parseJson(context, emptyJsonSchema, 128);
  return ok(context, await runDeadlineScheduler(context.env));
});

async function resolvePublicSession(
  context: Context<AppBindings>,
  token: string,
): Promise<SessionRow> {
  if (!securitySecretsConfigured(context.env)) {
    throw new HttpError(
      503,
      "PUBLIC_TOKEN_VALIDATION_UNAVAILABLE",
      "Private status-link validation is unavailable.",
      true,
    );
  }
  const parts = token.split(".");
  if (parts.length !== 2 || parts[0].length < 32 || parts[1].length < 32) {
    throw new HttpError(404, "PUBLIC_SESSION_NOT_FOUND", "This status link is invalid or expired.");
  }
  // Normal polling is roughly 144 requests/hour per open page. Give several viewers
  // behind one NAT enough headroom while keeping both broad-IP and token-scoped abuse bounded.
  await enforceRateLimit(context, "public_status_ip", 2_400, 60 * 60);
  await enforceRateLimit(context, "public_status_selector", 1_200, 60 * 60, parts[0]);
  const row = await context.env.DB.prepare(
    `SELECT * FROM sailing_sessions
      WHERE public_token_selector = ? AND public_token_hash IS NOT NULL
        AND (status = 'active' OR public_token_expires_at > ?)`,
  )
    .bind(parts[0], new Date().toISOString())
    .first<SessionRow>();
  if (!row)
    throw new HttpError(404, "PUBLIC_SESSION_NOT_FOUND", "This status link is invalid or expired.");
  const expectedToken = await buildPublicToken(
    context.env.TOKEN_HASH_SECRET,
    row.id,
    row.public_token_selector ?? "",
    row.public_token_version,
  );
  const [suppliedHash, expectedHash] = await Promise.all([
    sha256(`${context.env.TOKEN_HASH_SECRET}:${token}`),
    sha256(`${context.env.TOKEN_HASH_SECRET}:${expectedToken}`),
  ]);
  if (
    !constantTimeEqual(suppliedHash, expectedHash) ||
    !constantTimeEqual(suppliedHash, row.public_token_hash ?? "")
  ) {
    throw new HttpError(404, "PUBLIC_SESSION_NOT_FOUND", "This status link is invalid or expired.");
  }
  return row;
}

app.get("/api/public/s/:token", async (context) => {
  const row = await resolvePublicSession(context, context.req.param("token"));
  const [session, locations] = await Promise.all([
    sessionRowToView(context.env.DB, row),
    listLocations(context.env.DB, row.id),
  ]);
  context.header("X-Robots-Tag", "noindex, nofollow, noarchive");
  return ok(context, {
    session,
    state:
      row.status === "ended" ? "ended" : row.alert_state === "none" ? "active" : row.alert_state,
    ownerDisplayName: context.env.OWNER_DISPLAY_NAME ?? DEFAULTS.ownerDisplayName,
    ownerPhone: context.env.OWNER_PHONE_E164 ?? null,
    locations,
    emergencyNumbers: {
      maritimeRescue: context.env.MARITIME_RESCUE_PHONE ?? "+3582941000",
      generalEmergency: context.env.GENERAL_EMERGENCY_PHONE ?? "112",
    },
    instructions: {
      first: "First try calling the sailor.",
      location:
        "The map shows only the last successfully transmitted position, not necessarily the current position.",
      emergency: "Contact emergency services when genuinely concerned.",
    },
  });
});

app.get("/s/:token", async (context) => {
  context.header("X-Robots-Tag", "noindex, nofollow, noarchive");
  if (!context.env.ASSETS)
    throw new HttpError(503, "ASSETS_UNAVAILABLE", "The responder app shell is unavailable.");
  const assetUrl = new URL("/", context.req.url);
  const response = await context.env.ASSETS.fetch(new Request(assetUrl, context.req.raw));
  const headers = new Headers(response.headers);
  headers.set("Cache-Control", "no-store, max-age=0");
  headers.set("Referrer-Policy", "no-referrer");
  headers.set("X-Robots-Tag", "noindex, nofollow, noarchive");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
});
