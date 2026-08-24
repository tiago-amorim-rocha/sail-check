import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { ApiEnvelope } from "../../src/shared/types/api";
import type { Env } from "../../src/worker/env";
import { app } from "../../src/worker/routes/app";
import { sha256 } from "../../src/worker/security/crypto";
import { buildPreflight } from "../../src/worker/services/preflight";

const origin = "https://sailcheck.test";
const testEnv = env as unknown as Env;

type Auth = { cookie: string; csrf: string; id: string };

async function request(
  path: string,
  init: RequestInit = {},
  environment: Env = testEnv,
): Promise<Response> {
  return app.request(`${origin}${path}`, init, environment);
}

function mutationHeaders(auth: Auth): Record<string, string> {
  return {
    Cookie: auth.cookie,
    Origin: origin,
    "Content-Type": "application/json",
    "X-CSRF-Token": auth.csrf,
  };
}

async function bootstrapOwner(label = "Owner iPhone"): Promise<Auth> {
  const response = await request("/api/auth/bootstrap", {
    method: "POST",
    headers: { Origin: origin, "Content-Type": "application/json" },
    body: JSON.stringify({
      code: "test-bootstrap-secret-at-least-32-bytes-long",
      deviceLabel: label,
    }),
  });
  const payload = (await response.json()) as ApiEnvelope<{
    csrfToken: string;
    device: { id: string };
  }>;
  if (!payload.ok) throw new Error(payload.error.message);
  const cookie = response.headers.get("set-cookie")?.split(";", 1)[0];
  if (!cookie) throw new Error("Missing owner cookie");
  return { cookie, csrf: payload.data.csrfToken, id: payload.data.device.id };
}

async function createInvitation(owner: Auth): Promise<{
  pairingToken: string;
  setupUrl: string;
  expiresAt: string;
}> {
  const response = await request("/api/contact/invitations", {
    method: "POST",
    headers: mutationHeaders(owner),
    body: JSON.stringify({ expiresInMinutes: 15 }),
  });
  const payload = (await response.json()) as ApiEnvelope<{
    pairingToken: string;
    setupUrl: string;
    expiresAt: string;
  }>;
  if (!payload.ok) throw new Error(payload.error.message);
  return payload.data;
}

async function enrollContact(pairingToken: string, label = "Contact iPhone"): Promise<Auth> {
  const response = await request("/api/contact/enroll", {
    method: "POST",
    headers: { Origin: origin, "Content-Type": "application/json" },
    body: JSON.stringify({ pairingToken, deviceLabel: label }),
  });
  const payload = (await response.json()) as ApiEnvelope<{
    csrfToken: string;
    device: { id: string };
  }>;
  if (!payload.ok) throw new Error(payload.error.message);
  const cookie = response.headers.get("set-cookie")?.split(";", 1)[0];
  if (!cookie) throw new Error("Missing contact cookie");
  return { cookie, csrf: payload.data.csrfToken, id: payload.data.device.id };
}

const contactSubscription = {
  endpoint: "https://push.example.test/contact-device",
  p256dh: "contact-p256dh-value-at-least-twenty-characters",
  authSecret: "contact-auth-secret",
};

async function subscribeContact(contact: Auth, endpoint = contactSubscription.endpoint) {
  return request("/api/contact/push/subscriptions", {
    method: "POST",
    headers: mutationHeaders(contact),
    body: JSON.stringify({ ...contactSubscription, endpoint }),
  });
}

async function subscribeOwner(owner: Auth, endpoint: string) {
  return request("/api/push/subscriptions", {
    method: "POST",
    headers: mutationHeaders(owner),
    body: JSON.stringify({ ...contactSubscription, endpoint }),
  });
}

describe("emergency-contact role routes", () => {
  it("creates a fragment-only invitation and atomically consumes it once", async () => {
    const owner = await bootstrapOwner();
    const invitation = await createInvitation(owner);
    expect(invitation.pairingToken).toHaveLength(43);
    expect(invitation.setupUrl).toBe(
      `${origin}/contact-setup#pairingToken=${invitation.pairingToken}`,
    );
    expect(new URL(invitation.setupUrl).search).toBe("");

    const stored = await env.DB.prepare(
      "SELECT token_hash FROM contact_pairing_tokens LIMIT 1",
    ).first<{ token_hash: string }>();
    expect(stored?.token_hash).not.toBe(invitation.pairingToken);

    const bodies = ["First Contact", "Second Contact"].map((deviceLabel) =>
      request("/api/contact/enroll", {
        method: "POST",
        headers: { Origin: origin, "Content-Type": "application/json" },
        body: JSON.stringify({ pairingToken: invitation.pairingToken, deviceLabel }),
      }),
    );
    const responses = await Promise.all(bodies);
    expect(responses.map((response) => response.status).sort()).toEqual([201, 401]);
    const count = await env.DB.prepare(
      "SELECT COUNT(*) AS count FROM contact_device_sessions",
    ).first<{ count: number }>();
    expect(count?.count).toBe(1);
  });

  it("keeps owner and contact cookies, CSRF tokens, and push endpoints role-scoped", async () => {
    const owner = await bootstrapOwner();
    const contact = await enrollContact((await createInvitation(owner)).pairingToken);

    expect(
      (await request("/api/sessions/current", { headers: { Cookie: contact.cookie } })).status,
    ).toBe(401);
    expect(
      (await request("/api/contact/push/public-key", { headers: { Cookie: owner.cookie } })).status,
    ).toBe(401);
    const wrongCsrf = await request("/api/contact/push/subscriptions", {
      method: "POST",
      headers: { ...mutationHeaders(contact), "X-CSRF-Token": owner.csrf },
      body: JSON.stringify(contactSubscription),
    });
    expect(wrongCsrf.status).toBe(403);

    expect((await subscribeContact(contact)).status).toBe(201);
    const ownerConflict = await request("/api/push/subscriptions", {
      method: "POST",
      headers: mutationHeaders(owner),
      body: JSON.stringify(contactSubscription),
    });
    expect(ownerConflict.status).toBe(409);

    const ownerEndpoint = "https://push.example.test/owner-only";
    expect(
      (
        await request("/api/push/subscriptions", {
          method: "POST",
          headers: mutationHeaders(owner),
          body: JSON.stringify({ ...contactSubscription, endpoint: ownerEndpoint }),
        })
      ).status,
    ).toBe(201);
    expect((await subscribeContact(contact, ownerEndpoint)).status).toBe(409);

    const secondContact = await enrollContact(
      (await createInvitation(owner)).pairingToken,
      "Other Contact iPhone",
    );
    expect((await subscribeContact(secondContact)).status).toBe(409);
  });

  it("atomically retires a device's replaced push subscription without losing it on conflict", async () => {
    const owner = await bootstrapOwner();
    const contact = await enrollContact((await createInvitation(owner)).pairingToken);
    const ownerOld = "https://push.example.test/owner-old";
    const ownerCurrent = "https://push.example.test/owner-current";
    const contactOld = "https://push.example.test/contact-old";
    const contactCurrent = "https://push.example.test/contact-current";

    expect((await subscribeOwner(owner, ownerOld)).status).toBe(201);
    expect((await subscribeOwner(owner, ownerCurrent)).status).toBe(201);
    expect((await subscribeContact(contact, contactOld)).status).toBe(201);
    expect((await subscribeContact(contact, contactCurrent)).status).toBe(201);

    const conflict = await subscribeContact(contact, ownerCurrent);
    expect(conflict.status).toBe(409);

    const ownerRows = await env.DB.prepare(
      `SELECT endpoint, revoked_at FROM push_subscriptions
        WHERE owner_device_session_id = ? ORDER BY endpoint`,
    )
      .bind(owner.id)
      .all<{ endpoint: string; revoked_at: string | null }>();
    expect(ownerRows.results).toEqual([
      { endpoint: ownerCurrent, revoked_at: null },
      { endpoint: ownerOld, revoked_at: expect.any(String) },
    ]);
    const contactRows = await env.DB.prepare(
      `SELECT endpoint, revoked_at FROM contact_push_subscriptions
        WHERE contact_device_session_id = ? ORDER BY endpoint`,
    )
      .bind(contact.id)
      .all<{ endpoint: string; revoked_at: string | null }>();
    expect(contactRows.results).toEqual([
      { endpoint: contactCurrent, revoked_at: null },
      { endpoint: contactOld, revoked_at: expect.any(String) },
    ]);
  });

  it("creates a new recipient identity when a snapshotted endpoint is paired to a new device", async () => {
    const owner = await bootstrapOwner();
    expect(
      (
        await request("/api/auth/disclaimer", {
          method: "POST",
          headers: mutationHeaders(owner),
          body: "{}",
        })
      ).status,
    ).toBe(200);
    const originalContact = await enrollContact((await createInvitation(owner)).pairingToken);
    expect((await subscribeContact(originalContact)).status).toBe(201);
    const originalSubscription = await env.DB.prepare(
      `SELECT id FROM contact_push_subscriptions
        WHERE contact_device_session_id = ? AND endpoint = ?`,
    )
      .bind(originalContact.id, contactSubscription.endpoint)
      .first<{ id: string }>();
    if (!originalSubscription) throw new Error("Missing original contact subscription");

    const now = new Date();
    await env.DB.prepare(
      `INSERT INTO system_health(key, value, updated_at)
       VALUES ('scheduler_last_success_at', ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    )
      .bind(now.toISOString(), now.toISOString())
      .run();
    const pushOnlyEnv = {
      ...testEnv,
      EMERGENCY_CONTACT_CHANNELS: "push",
      PUSH_PROVIDER: "mock",
    } satisfies Env;
    const startedResponse = await request(
      "/api/sessions",
      {
        method: "POST",
        headers: mutationHeaders(owner),
        body: JSON.stringify({
          boatName: "Koopa Troopa",
          boatModel: "My Helmsman 20",
          homePort: "NJK Koivusaari, Helsinki",
          routeNote: "Recipient identity regression",
          expectedReturnAt: new Date(now.getTime() + 2 * 60 * 60_000).toISOString(),
          checkinIntervalSeconds: 60,
          graceSeconds: 20,
          foregroundLocationEnabled: false,
          keepAwake: false,
          testMode: true,
          notifyContactAtStart: false,
          acknowledgedWarnings: ["MOCK_ALERTS", "PUSH_UNAVAILABLE", "GPS_UNAVAILABLE"],
        }),
      },
      pushOnlyEnv,
    );
    const started = (await startedResponse.json()) as ApiEnvelope<{
      session: { id: string };
    }>;
    if (!started.ok) throw new Error(started.error.message);
    const snapshot = await env.DB.prepare(
      `SELECT contact_push_subscription_id
         FROM sailing_session_contact_push_recipients
        WHERE sailing_session_id = ?`,
    )
      .bind(started.data.session.id)
      .first<{ contact_push_subscription_id: string }>();
    expect(snapshot?.contact_push_subscription_id).toBe(originalSubscription.id);

    // An exact service-worker re-registration is idempotent and may keep the
    // row identity already captured by the active session.
    expect((await subscribeContact(originalContact)).status).toBe(201);
    expect(
      await env.DB.prepare(
        `SELECT id FROM contact_push_subscriptions
          WHERE endpoint = ? AND contact_device_session_id = ? AND revoked_at IS NULL`,
      )
        .bind(contactSubscription.endpoint, originalContact.id)
        .first<{ id: string }>(),
    ).toEqual({ id: originalSubscription.id });

    // A key rotation on that same endpoint is a new recipient identity. The
    // active session remains pinned to the now-retired original credentials.
    const rotated = await request("/api/contact/push/subscriptions", {
      method: "POST",
      headers: mutationHeaders(originalContact),
      body: JSON.stringify({
        ...contactSubscription,
        p256dh: "rotated-contact-p256dh-value-at-least-twenty-characters",
        authSecret: "rotated-contact-auth-secret",
      }),
    });
    expect(rotated.status).toBe(201);
    const rotatedSubscription = await env.DB.prepare(
      `SELECT id, p256dh, auth_secret FROM contact_push_subscriptions
        WHERE endpoint = ? AND contact_device_session_id = ? AND revoked_at IS NULL`,
    )
      .bind(contactSubscription.endpoint, originalContact.id)
      .first<{ id: string; p256dh: string; auth_secret: string }>();
    expect(rotatedSubscription).toEqual({
      id: expect.any(String),
      p256dh: "rotated-contact-p256dh-value-at-least-twenty-characters",
      auth_secret: "rotated-contact-auth-secret",
    });
    expect(rotatedSubscription?.id).not.toBe(originalSubscription.id);
    expect(
      await env.DB.prepare(
        `SELECT contact_push_subscription_id
           FROM sailing_session_contact_push_recipients
          WHERE sailing_session_id = ?`,
      )
        .bind(started.data.session.id)
        .first<{ contact_push_subscription_id: string }>(),
    ).toEqual({ contact_push_subscription_id: originalSubscription.id });

    expect(
      (
        await request(`/api/contact/devices/${originalContact.id}`, {
          method: "DELETE",
          headers: mutationHeaders(owner),
          body: "{}",
        })
      ).status,
    ).toBe(200);
    const replacementContact = await enrollContact(
      (await createInvitation(owner)).pairingToken,
      "Replacement Contact iPhone",
    );
    expect((await subscribeContact(replacementContact)).status).toBe(201);

    const replacementSubscription = await env.DB.prepare(
      `SELECT id, contact_device_session_id FROM contact_push_subscriptions
        WHERE endpoint = ? AND revoked_at IS NULL`,
    )
      .bind(contactSubscription.endpoint)
      .first<{ id: string; contact_device_session_id: string }>();
    expect(replacementSubscription).toEqual({
      id: expect.any(String),
      contact_device_session_id: replacementContact.id,
    });
    expect(replacementSubscription?.id).not.toBe(originalSubscription.id);
    const preservedOriginal = await env.DB.prepare(
      `SELECT contact_device_session_id, endpoint, revoked_at
         FROM contact_push_subscriptions WHERE id = ?`,
    )
      .bind(originalSubscription.id)
      .first<{
        contact_device_session_id: string;
        endpoint: string;
        revoked_at: string | null;
      }>();
    expect(preservedOriginal).toMatchObject({
      contact_device_session_id: originalContact.id,
      endpoint: `https://revoked.invalid/${originalSubscription.id}`,
      revoked_at: expect.any(String),
    });
    expect(
      await env.DB.prepare(
        `SELECT contact_push_subscription_id
           FROM sailing_session_contact_push_recipients
          WHERE sailing_session_id = ?`,
      )
        .bind(started.data.session.id)
        .first<{ contact_push_subscription_id: string }>(),
    ).toEqual({ contact_push_subscription_id: originalSubscription.id });
  });

  it("reports SOS acceptance per snapshotted push recipient", async () => {
    const owner = await bootstrapOwner();
    expect(
      (
        await request("/api/auth/disclaimer", {
          method: "POST",
          headers: mutationHeaders(owner),
          body: "{}",
        })
      ).status,
    ).toBe(200);
    const firstContact = await enrollContact(
      (await createInvitation(owner)).pairingToken,
      "First Contact iPhone",
    );
    const secondContact = await enrollContact(
      (await createInvitation(owner)).pairingToken,
      "Second Contact iPhone",
    );
    const firstEndpoint = "https://push.example.test/contact-sos-first";
    const secondEndpoint = "https://push.example.test/contact-sos-second";
    expect((await subscribeContact(firstContact, firstEndpoint)).status).toBe(201);
    expect((await subscribeContact(secondContact, secondEndpoint)).status).toBe(201);

    const now = new Date();
    await env.DB.prepare(
      `INSERT INTO system_health(key, value, updated_at)
       VALUES ('scheduler_last_success_at', ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    )
      .bind(now.toISOString(), now.toISOString())
      .run();
    const pushOnlyEnv = {
      ...testEnv,
      EMERGENCY_CONTACT_CHANNELS: "push",
      PUSH_PROVIDER: "mock",
    } satisfies Env;
    const start = await request(
      "/api/sessions",
      {
        method: "POST",
        headers: mutationHeaders(owner),
        body: JSON.stringify({
          boatName: "Koopa Troopa",
          boatModel: "My Helmsman 20",
          homePort: "NJK Koivusaari, Helsinki",
          routeNote: "Per-recipient SOS regression",
          expectedReturnAt: new Date(now.getTime() + 2 * 60 * 60_000).toISOString(),
          checkinIntervalSeconds: 60,
          graceSeconds: 20,
          foregroundLocationEnabled: false,
          keepAwake: false,
          testMode: true,
          notifyContactAtStart: false,
          acknowledgedWarnings: ["MOCK_ALERTS", "PUSH_UNAVAILABLE", "GPS_UNAVAILABLE"],
        }),
      },
      pushOnlyEnv,
    );
    const started = (await start.json()) as ApiEnvelope<{
      session: { id: string; contactPushRecipientCount: number };
    }>;
    if (!started.ok) throw new Error(started.error.message);
    expect(started.data.session.contactPushRecipientCount).toBe(2);
    expect(
      (
        await request(`/api/contact/devices/${firstContact.id}`, {
          method: "DELETE",
          headers: mutationHeaders(owner),
          body: "{}",
        })
      ).status,
    ).toBe(200);

    const sos = await request(
      `/api/sessions/${started.data.session.id}/sos`,
      {
        method: "POST",
        headers: mutationHeaders(owner),
        body: JSON.stringify({ clientRequestId: crypto.randomUUID() }),
      },
      pushOnlyEnv,
    );
    const payload = (await sos.json()) as ApiEnvelope<{
      expectedDestinationCount: number;
      providerAcceptedCount: number;
      allSelectedDestinationsAccepted: boolean;
      contactDeliveries: Array<{
        channel: string;
        status: string;
        errorCode: string | null;
      }>;
    }>;
    if (!payload.ok) throw new Error(payload.error.message);
    expect(payload.data.expectedDestinationCount).toBe(2);
    expect(payload.data.providerAcceptedCount).toBe(1);
    expect(payload.data.allSelectedDestinationsAccepted).toBe(false);
    expect(payload.data.contactDeliveries).toHaveLength(2);
    expect(payload.data.contactDeliveries.map((delivery) => delivery.status).sort()).toEqual([
      "accepted",
      "permanent_failure",
    ]);
    expect(payload.data.contactDeliveries).toContainEqual({
      channel: "push",
      status: "permanent_failure",
      errorCode: "CONTACT_PUSH_SUBSCRIPTION_MISSING",
      providerAcceptedAt: null,
    });
    const recipientRows = await env.DB.prepare(
      `SELECT d.recipient_key, d.status
         FROM alert_deliveries d
        WHERE d.sailing_session_id = ? AND d.alert_type = 'sos' AND d.channel = 'push'
        ORDER BY d.recipient_key`,
    )
      .bind(started.data.session.id)
      .all<{ recipient_key: string; status: string }>();
    const snapshotIds = await env.DB.prepare(
      `SELECT contact_push_subscription_id
         FROM sailing_session_contact_push_recipients
        WHERE sailing_session_id = ? ORDER BY contact_push_subscription_id`,
    )
      .bind(started.data.session.id)
      .all<{ contact_push_subscription_id: string }>();
    expect(recipientRows.results.map((row) => row.recipient_key)).toEqual(
      snapshotIds.results.map((row) => row.contact_push_subscription_id),
    );
  });

  it("returns canonical contact-channel strings for the owner client contract", async () => {
    const owner = await bootstrapOwner();
    const dualChannelEnv: Env = { ...testEnv, EMERGENCY_CONTACT_CHANNELS: "sms,push" };
    const config = (await (
      await request("/api/config", { headers: { Cookie: owner.cookie } }, dualChannelEnv)
    ).json()) as ApiEnvelope<{ emergencyContact: { channels: string } }>;
    if (!config.ok) throw new Error(config.error.message);
    expect(config.data.emergencyContact.channels).toBe("sms,push");

    const health = (await (
      await request("/api/health", { headers: { Cookie: owner.cookie } }, dualChannelEnv)
    ).json()) as ApiEnvelope<{ selectedContactChannels: string }>;
    if (!health.ok) throw new Error(health.error.message);
    expect(health.data.selectedContactChannels).toBe("sms,push");
  });

  it("records provider acceptance separately from contact confirmation without exposing secrets", async () => {
    const owner = await bootstrapOwner();
    const contact = await enrollContact((await createInvitation(owner)).pairingToken);
    expect((await subscribeContact(contact)).status).toBe(201);

    const clientRequestId = crypto.randomUUID();
    const send = await request("/api/contact/push/tests", {
      method: "POST",
      headers: mutationHeaders(owner),
      body: JSON.stringify({ clientRequestId }),
    });
    const sent = (await send.json()) as ApiEnvelope<{
      clientRequestId: string;
      acceptedByPushService: boolean;
      confirmed: boolean;
      deliveries: Array<{ id: string; status: string }>;
    }>;
    expect(sent.ok && sent.data).toMatchObject({
      clientRequestId,
      acceptedByPushService: false,
      confirmed: false,
      deliveries: [{ status: "accepted" }],
    });
    if (!sent.ok) throw new Error(sent.error.message);
    const deliveryId = sent.data.deliveries[0]?.id;
    if (!deliveryId) throw new Error("Missing delivery ID");
    const stored = await env.DB.prepare(
      `SELECT provider_kind, vapid_public_key_hash, accepted_at, confirmed_at
         FROM contact_push_test_deliveries WHERE id = ?`,
    )
      .bind(deliveryId)
      .first<{
        provider_kind: string;
        vapid_public_key_hash: string | null;
        accepted_at: string | null;
        confirmed_at: string | null;
      }>();
    expect(stored).toMatchObject({
      provider_kind: "mock",
      vapid_public_key_hash: null,
      accepted_at: expect.any(String),
      confirmed_at: null,
    });

    const otherContact = await enrollContact(
      (await createInvitation(owner)).pairingToken,
      "Other Contact",
    );
    const crossDevice = await request(`/api/contact/push/tests/${deliveryId}/confirm`, {
      method: "POST",
      headers: mutationHeaders(otherContact),
      body: "{}",
    });
    expect(crossDevice.status).toBe(404);

    const confirmation = await request(`/api/contact/push/tests/${deliveryId}/confirm`, {
      method: "POST",
      headers: mutationHeaders(contact),
      body: "{}",
    });
    const confirmed = (await confirmation.json()) as ApiEnvelope<{
      confirmed: true;
      confirmedAt: string;
    }>;
    if (!confirmed.ok) throw new Error(confirmed.error.message);
    expect(confirmed.data.confirmed).toBe(true);
    const replay = (await (
      await request(`/api/contact/push/tests/${deliveryId}/confirm`, {
        method: "POST",
        headers: mutationHeaders(contact),
        body: "{}",
      })
    ).json()) as ApiEnvelope<{ confirmed: true; confirmedAt: string }>;
    if (!replay.ok) throw new Error(replay.error.message);
    expect(replay.data.confirmedAt).toBe(confirmed.data.confirmedAt);

    const devicesPayload = (await (
      await request("/api/contact/devices", { headers: { Cookie: owner.cookie } })
    ).json()) as ApiEnvelope<{
      devices: Array<Record<string, unknown>>;
    }>;
    expect(devicesPayload.ok && devicesPayload.data.devices[0]).toMatchObject({
      id: contact.id,
      subscriptionCount: 1,
      lastPushSuccessAt: expect.any(String),
      lastConfirmedTestAt: null,
    });
    expect(JSON.stringify(devicesPayload)).not.toContain(contactSubscription.endpoint);
    expect(JSON.stringify(devicesPayload)).not.toContain(contactSubscription.authSecret);
    expect(JSON.stringify(devicesPayload)).not.toContain(contactSubscription.p256dh);
  });

  it("gates real Web Push and binds readiness to the exact VAPID public key", async () => {
    const owner = await bootstrapOwner();
    const contact = await enrollContact((await createInvitation(owner)).pairingToken);
    expect((await subscribeContact(contact)).status).toBe(201);
    const secondContact = await enrollContact(
      (await createInvitation(owner)).pairingToken,
      "Second Contact iPhone",
    );
    expect(
      (await subscribeContact(secondContact, "https://push.example.test/second-contact-device"))
        .status,
    ).toBe(201);
    const blockedEnv: Env = {
      ...testEnv,
      PUSH_PROVIDER: "webpush",
      CONTACT_PUSH_LIVE: "false",
      VAPID_PUBLIC_KEY: "current-vapid-public-key",
      VAPID_PRIVATE_KEY: "private-key-placeholder",
      VAPID_SUBJECT: "mailto:test@example.test",
    };
    const blocked = await request(
      "/api/contact/push/tests",
      {
        method: "POST",
        headers: mutationHeaders(owner),
        body: JSON.stringify({ clientRequestId: crypto.randomUUID() }),
      },
      blockedEnv,
    );
    expect(blocked.status).toBe(503);
    const blockedPayload = (await blocked.json()) as ApiEnvelope<unknown>;
    expect(!blockedPayload.ok && blockedPayload.error.code).toBe("CONTACT_PUSH_LIVE_DISABLED");

    const now = new Date();
    const vapidPublicKeyHash = await sha256(blockedEnv.VAPID_PUBLIC_KEY ?? "");
    const subscriptions = await env.DB.prepare(
      "SELECT id, contact_device_session_id FROM contact_push_subscriptions",
    ).all<{ id: string; contact_device_session_id: string }>();
    const firstSubscription = subscriptions.results.find(
      (row) => row.contact_device_session_id === contact.id,
    );
    const secondSubscription = subscriptions.results.find(
      (row) => row.contact_device_session_id === secondContact.id,
    );
    if (!firstSubscription || !secondSubscription) {
      throw new Error("Missing contact subscriptions");
    }
    const firstConfirmedAt = new Date(now.getTime() - 2 * 60_000).toISOString();
    const secondConfirmedAt = new Date(now.getTime() - 60_000).toISOString();
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO contact_push_test_deliveries(
           id, contact_push_subscription_id, requested_by_owner_device_session_id,
           client_request_id, provider_kind, vapid_public_key_hash, status,
           attempt_count, next_attempt_at, created_at, accepted_at, confirmed_at
         ) VALUES (?, ?, ?, ?, 'webpush', ?, 'confirmed', 1, ?, ?, ?, ?)`,
      ).bind(
        crypto.randomUUID(),
        firstSubscription.id,
        owner.id,
        crypto.randomUUID(),
        vapidPublicKeyHash,
        firstConfirmedAt,
        firstConfirmedAt,
        firstConfirmedAt,
        firstConfirmedAt,
      ),
      env.DB.prepare(
        `INSERT INTO system_health(key, value, updated_at)
         VALUES ('scheduler_last_success_at', ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      ).bind(now.toISOString(), now.toISOString()),
    ]);
    const readyEnv: Env = {
      ...blockedEnv,
      APP_ENV: "production",
      TEST_ONLY_ENVIRONMENT: "false",
      CONTACT_PUSH_LIVE: "true",
      EMERGENCY_CONTACT_CHANNELS: "push",
    };
    const partiallyConfirmed = await buildPreflight(readyEnv, now);
    expect(partiallyConfirmed.checks.contactPushSubscriptionCount).toBe(2);
    expect(partiallyConfirmed.checks.contactPushConfirmedSubscriptionCount).toBe(1);
    expect(partiallyConfirmed.checks.contactPushTestConfirmed).toBe(false);
    expect(partiallyConfirmed.lastConfirmedContactPushTestAt).toBeNull();
    expect(partiallyConfirmed.canStartRealSession).toBe(false);
    const partialHealth = (await (
      await request(
        "/api/health",
        {
          headers: {
            Cookie: owner.cookie.replace("sailcheck_session_dev", "__Host-sailcheck_session"),
          },
        },
        readyEnv,
      )
    ).json()) as ApiEnvelope<{ lastConfirmedContactPushTestAt: string | null }>;
    if (!partialHealth.ok) throw new Error(partialHealth.error.message);
    expect(partialHealth.data.lastConfirmedContactPushTestAt).toBeNull();

    await env.DB.prepare(
      `INSERT INTO contact_push_test_deliveries(
         id, contact_push_subscription_id, requested_by_owner_device_session_id,
         client_request_id, provider_kind, vapid_public_key_hash, status,
         attempt_count, next_attempt_at, created_at, accepted_at, confirmed_at
       ) VALUES (?, ?, ?, ?, 'webpush', ?, 'confirmed', 1, ?, ?, ?, ?)`,
    )
      .bind(
        crypto.randomUUID(),
        secondSubscription.id,
        owner.id,
        crypto.randomUUID(),
        vapidPublicKeyHash,
        secondConfirmedAt,
        secondConfirmedAt,
        secondConfirmedAt,
        secondConfirmedAt,
      )
      .run();
    const ready = await buildPreflight(readyEnv, now);
    expect(ready.checks.contactPushConfirmedSubscriptionCount).toBe(2);
    expect(ready.checks.contactPushTestConfirmed).toBe(true);
    expect(ready.lastConfirmedContactPushTestAt).toBe(firstConfirmedAt);
    expect(ready.canStartRealSession).toBe(true);
    const readyHealth = (await (
      await request(
        "/api/health",
        {
          headers: {
            Cookie: owner.cookie.replace("sailcheck_session_dev", "__Host-sailcheck_session"),
          },
        },
        readyEnv,
      )
    ).json()) as ApiEnvelope<{ lastConfirmedContactPushTestAt: string | null }>;
    if (!readyHealth.ok) throw new Error(readyHealth.error.message);
    expect(readyHealth.data.lastConfirmedContactPushTestAt).toBe(firstConfirmedAt);

    const rotated = await buildPreflight(
      { ...readyEnv, VAPID_PUBLIC_KEY: "rotated-vapid-public-key" },
      now,
    );
    expect(rotated.checks.contactPushTestConfirmed).toBe(false);
    expect(rotated.canStartRealSession).toBe(false);

    const invalidAgePolicy = await buildPreflight(
      { ...readyEnv, CONTACT_PUSH_TEST_MAX_AGE_DAYS: "99999" },
      now,
    );
    expect(invalidAgePolicy.canStartRealSession).toBe(false);
    expect(invalidAgePolicy.hardBlocks.map((issue) => issue.code)).toContain(
      "CONTACT_PUSH_TEST_POLICY_INVALID",
    );

    const currentlyFreshButNotSailCovering = new Date(
      now.getTime() - (30 * 24 * 60 * 60_000 - 60 * 60_000),
    ).toISOString();
    await env.DB.prepare(
      `UPDATE contact_push_test_deliveries
          SET confirmed_at = ?, accepted_at = ?, created_at = ?
        WHERE status = 'confirmed'`,
    )
      .bind(
        currentlyFreshButNotSailCovering,
        currentlyFreshButNotSailCovering,
        currentlyFreshButNotSailCovering,
      )
      .run();
    const expiresDuringMaximumSail = await buildPreflight(readyEnv, now);
    expect(expiresDuringMaximumSail.canStartRealSession).toBe(false);
    expect(expiresDuringMaximumSail.checks.contactPushTestConfirmed).toBe(false);
    expect(expiresDuringMaximumSail.hardBlocks.map((issue) => issue.code)).toContain(
      "CONTACT_PUSH_TEST_STALE",
    );
  });

  it("does not report expired contact devices or their subscriptions as active", async () => {
    const owner = await bootstrapOwner();
    const contact = await enrollContact((await createInvitation(owner)).pairingToken);
    expect((await subscribeContact(contact)).status).toBe(201);
    await env.DB.prepare(
      "UPDATE contact_device_sessions SET created_at = ?, expires_at = ? WHERE id = ?",
    )
      .bind(
        new Date(Date.now() - 2 * 86_400_000).toISOString(),
        new Date(Date.now() - 86_400_000).toISOString(),
        contact.id,
      )
      .run();

    const devices = (await (
      await request("/api/contact/devices", { headers: { Cookie: owner.cookie } })
    ).json()) as ApiEnvelope<{ devices: Array<{ id: string }> }>;
    if (!devices.ok) throw new Error(devices.error.message);
    expect(devices.data.devices).toEqual([]);
  });

  it("revokes contact access and blocks credentials that expire before a sail ends", async () => {
    const owner = await bootstrapOwner();
    const disclaimer = await request("/api/auth/disclaimer", {
      method: "POST",
      headers: mutationHeaders(owner),
      body: "{}",
    });
    expect(disclaimer.status).toBe(200);
    const coveredContact = await enrollContact((await createInvitation(owner)).pairingToken);
    expect((await subscribeContact(coveredContact)).status).toBe(201);
    const nearExpiryContact = await enrollContact(
      (await createInvitation(owner)).pairingToken,
      "Near-expiry Contact",
    );
    expect(
      (await subscribeContact(nearExpiryContact, "https://push.example.test/near-expiry-contact"))
        .status,
    ).toBe(201);
    const expectedReturnAt = new Date(Date.now() + 2 * 60 * 60_000).toISOString();
    await env.DB.prepare("UPDATE contact_device_sessions SET expires_at = ? WHERE id = ?")
      .bind(new Date(Date.now() + 2 * 60 * 60_000 + 30_000).toISOString(), nearExpiryContact.id)
      .run();
    const start = await request(
      "/api/sessions",
      {
        method: "POST",
        headers: mutationHeaders(owner),
        body: JSON.stringify({
          boatName: "Koopa Troopa",
          boatModel: "My Helmsman 20",
          homePort: "NJK Koivusaari, Helsinki",
          routeNote: "Test route",
          expectedReturnAt,
          checkinIntervalSeconds: 60,
          graceSeconds: 20,
          foregroundLocationEnabled: true,
          keepAwake: false,
          testMode: true,
          notifyContactAtStart: false,
          acknowledgedWarnings: ["MOCK_ALERTS", "PUSH_UNAVAILABLE"],
        }),
      },
      { ...testEnv, EMERGENCY_CONTACT_CHANNELS: "push" },
    );
    expect(start.status).toBe(503);
    const startPayload = (await start.json()) as ApiEnvelope<unknown>;
    expect(!startPayload.ok && startPayload.error.code).toBe("CONTACT_DEVICE_EXPIRES_TOO_SOON");

    const revoked = await request(`/api/contact/devices/${nearExpiryContact.id}`, {
      method: "DELETE",
      headers: mutationHeaders(owner),
      body: "{}",
    });
    expect(revoked.status).toBe(200);
    const session = (await (
      await request("/api/contact/session", { headers: { Cookie: nearExpiryContact.cookie } })
    ).json()) as ApiEnvelope<{ authenticated: boolean }>;
    expect(session.ok && session.data.authenticated).toBe(false);
    expect(
      (
        await request("/api/contact/push/public-key", {
          headers: { Cookie: nearExpiryContact.cookie },
        })
      ).status,
    ).toBe(401);
  });

  it("blocks a start when the authenticated owner session expires inside the alert window", async () => {
    const owner = await bootstrapOwner();
    expect(
      (
        await request("/api/auth/disclaimer", {
          method: "POST",
          headers: mutationHeaders(owner),
          body: "{}",
        })
      ).status,
    ).toBe(200);
    const expectedReturnAt = new Date(Date.now() + 2 * 60 * 60_000);
    await env.DB.prepare("UPDATE owner_device_sessions SET expires_at = ? WHERE id = ?")
      .bind(new Date(expectedReturnAt.getTime() + 30_000).toISOString(), owner.id)
      .run();
    const response = await request("/api/sessions", {
      method: "POST",
      headers: mutationHeaders(owner),
      body: JSON.stringify({
        boatName: "Koopa Troopa",
        boatModel: "My Helmsman 20",
        homePort: "NJK Koivusaari, Helsinki",
        routeNote: "Test route",
        expectedReturnAt: expectedReturnAt.toISOString(),
        checkinIntervalSeconds: 60,
        graceSeconds: 20,
        foregroundLocationEnabled: true,
        keepAwake: false,
        testMode: true,
        notifyContactAtStart: false,
        acknowledgedWarnings: ["MOCK_ALERTS", "PUSH_UNAVAILABLE"],
      }),
    });
    expect(response.status).toBe(409);
    const payload = (await response.json()) as ApiEnvelope<unknown>;
    expect(!payload.ok && payload.error.code).toBe("OWNER_SESSION_EXPIRES_TOO_SOON");
  });
});
