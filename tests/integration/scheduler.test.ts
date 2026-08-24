import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { TEST_SMS_PREFIX } from "../../src/shared/constants";
import type { StartSessionInput } from "../../src/shared/schemas/api";
import {
  MockSmsProvider,
  SmsProviderError,
  type SmsProvider,
} from "../../src/worker/alerts/sms-provider";
import type { Env } from "../../src/worker/env";
import {
  MockPushProvider,
  type PushMessage,
  type PushProvider,
} from "../../src/worker/push/provider";
import { sha256 } from "../../src/worker/security/crypto";
import { runDeadlineScheduler, runRetentionCleanup } from "../../src/worker/scheduler/engine";
import type { Clock } from "../../src/worker/services/clock";
import { checkIn, endSession, startSession, triggerSos } from "../../src/worker/services/sessions";

const testEnv = env as unknown as Env;

class FakeClock implements Clock {
  constructor(public value: Date) {}
  now(): Date {
    return this.value;
  }
}

async function setHeartbeat(now: Date): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO system_health(key, value, updated_at) VALUES ('scheduler_last_success_at', ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  )
    .bind(now.toISOString(), now.toISOString())
    .run();
}

async function seedContactPush(
  now: Date,
  suffix = "",
): Promise<{ subscriptionId: string; endpoint: string }> {
  const idSuffix = suffix ? `-${suffix}` : "";
  const deviceId = `contact-device${idSuffix}`;
  const subscriptionId = `contact-push${idSuffix}`;
  const endpoint = `https://push.example.test/contact${idSuffix}`;
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO contact_device_sessions(
        id, pairing_token_id, token_hash, device_label, created_at, expires_at, last_seen_at
      ) VALUES (?, NULL, ?, 'Wife iPhone', ?, ?, ?)`,
    ).bind(
      deviceId,
      `contact-token-hash${idSuffix}`,
      now.toISOString(),
      new Date(now.getTime() + 180 * 86_400_000).toISOString(),
      now.toISOString(),
    ),
    env.DB.prepare(
      `INSERT INTO contact_push_subscriptions(
        id, contact_device_session_id, endpoint, p256dh, auth_secret, created_at
      ) VALUES (?, ?, ?, 'contact-key', 'contact-auth', ?)`,
    ).bind(subscriptionId, deviceId, endpoint, now.toISOString()),
  ]);
  return { subscriptionId, endpoint };
}

function input(now: Date): StartSessionInput {
  return {
    boatName: "Koopa Troopa",
    boatModel: "My Helmsman 20",
    homePort: "NJK Koivusaari, Helsinki",
    routeNote: "Test route",
    expectedReturnAt: new Date(now.getTime() + 60 * 60_000).toISOString(),
    checkinIntervalSeconds: 60,
    graceSeconds: 20,
    foregroundLocationEnabled: true,
    keepAwake: false,
    testMode: true,
    notifyContactAtStart: false,
    acknowledgedWarnings: ["MOCK_ALERTS", "PUSH_UNAVAILABLE", "GPS_UNAVAILABLE"],
  };
}

describe("at-least-once scheduler", () => {
  it("sends each pre-deadline and due push reminder exactly once", async () => {
    const startedAt = new Date("2026-08-24T09:00:00.000Z");
    await setHeartbeat(startedAt);
    await startSession(testEnv, input(startedAt), startedAt);
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO owner_device_sessions(id, token_hash, device_label, created_at, expires_at, last_seen_at)
         VALUES ('device', 'hash', 'test', ?, ?, ?)`,
      ).bind(startedAt.toISOString(), "2027-01-01T00:00:00.000Z", startedAt.toISOString()),
      env.DB.prepare(
        `INSERT INTO push_subscriptions(id, owner_device_session_id, endpoint, p256dh, auth_secret, created_at)
         VALUES ('push', 'device', 'https://push.example.test/1', 'key', 'auth', ?)`,
      ).bind(startedAt.toISOString()),
    ]);
    const clock = new FakeClock(new Date("2026-08-24T09:00:39.999Z"));
    const sms = new MockSmsProvider(true, () => clock.now());
    const push = new MockPushProvider();
    await runDeadlineScheduler(testEnv, clock, () => sms, push);
    expect(push.messages).toHaveLength(0);
    clock.value = new Date("2026-08-24T09:00:40.000Z");
    await runDeadlineScheduler(testEnv, clock, () => sms, push);
    await runDeadlineScheduler(testEnv, clock, () => sms, push);
    expect(push.messages).toHaveLength(1);
    const reminderTag = push.messages[0]?.tag;
    expect(reminderTag).toMatch(/^sc-[A-Za-z0-9]+-[0-9a-z]+-o$/u);
    expect(reminderTag?.length).toBeLessThanOrEqual(32);
    expect(push.messages[0]?.title.startsWith(TEST_SMS_PREFIX)).toBe(true);
    clock.value = new Date("2026-08-24T09:01:00.000Z");
    await runDeadlineScheduler(testEnv, clock, () => sms, push);
    await runDeadlineScheduler(testEnv, clock, () => sms, push);
    expect(push.messages).toHaveLength(2);
    expect(push.messages[1]?.title).toContain("due now");
    expect(push.messages[1]?.tag).toBe(reminderTag);
    expect(new Set(push.messages.map((message) => message.tag)).size).toBe(1);
  });

  it("sends a missed alert once, follows up once, and resolves once after late check-in", async () => {
    const startedAt = new Date("2026-08-24T10:00:00.000Z");
    await setHeartbeat(startedAt);
    const started = await startSession(testEnv, input(startedAt), startedAt);
    const clock = new FakeClock(new Date("2026-08-24T10:01:19.999Z"));
    const provider = new MockSmsProvider(true, () => clock.now());
    const providerFactory = () => provider;

    const early = await runDeadlineScheduler(testEnv, clock, providerFactory);
    expect(early.accepted).toBe(0);
    expect(provider.messages).toHaveLength(0);

    clock.value = new Date("2026-08-24T10:01:20.000Z");
    const first = await runDeadlineScheduler(testEnv, clock, providerFactory);
    expect(first.accepted).toBe(1);
    expect(provider.messages).toHaveLength(1);
    expect(provider.messages[0]?.body.startsWith(TEST_SMS_PREFIX)).toBe(true);
    expect(provider.messages[0]?.body).toContain("SAILING CHECK-IN MISSED");

    await runDeadlineScheduler(testEnv, clock, providerFactory);
    expect(provider.messages).toHaveLength(1);

    clock.value = new Date("2026-08-24T10:02:20.000Z");
    await runDeadlineScheduler(testEnv, clock, providerFactory);
    expect(provider.messages).toHaveLength(2);
    expect(provider.messages[1]?.body).toContain("STILL UNRESOLVED");

    clock.value = new Date("2026-08-24T10:02:47.000Z");
    const accepted = await checkIn(
      testEnv,
      started.session.id,
      { clientRequestId: crypto.randomUUID() },
      clock.value,
    );
    expect(accepted.session.checkinCycle).toBe(2);
    await runDeadlineScheduler(testEnv, clock, providerFactory);
    expect(provider.messages).toHaveLength(3);
    expect(provider.messages[2]?.body).toContain("SAILING ALERT RESOLVED");
    await runDeadlineScheduler(testEnv, clock, providerFactory);
    expect(provider.messages).toHaveLength(3);
  });

  it("resolves an incident when only the fallback follow-up reached the contact", async () => {
    const startedAt = new Date("2026-08-24T10:05:00.000Z");
    await setHeartbeat(startedAt);
    const started = await startSession(testEnv, input(startedAt), startedAt);
    const clock = new FakeClock(new Date("2026-08-24T10:06:20.000Z"));
    const attemptedBodies: string[] = [];
    const acceptedBodies: string[] = [];
    const provider: SmsProvider = {
      async send(message) {
        attemptedBodies.push(message.body);
        if (message.body.includes("SAILING CHECK-IN MISSED")) {
          throw new SmsProviderError("Rejected first alert", "FIRST_ALERT_REJECTED", "permanent");
        }
        acceptedBodies.push(message.body);
        return {
          providerMessageId: `mock_${crypto.randomUUID()}`,
          acceptedAt: clock.now().toISOString(),
        };
      },
    };

    await runDeadlineScheduler(testEnv, clock, () => provider);
    expect(attemptedBodies).toHaveLength(1);
    expect(acceptedBodies).toHaveLength(0);
    const missed = await env.DB.prepare(
      `SELECT status FROM alert_deliveries
        WHERE sailing_session_id = ? AND alert_type = 'missed'`,
    )
      .bind(started.session.id)
      .first<{ status: string }>();
    expect(missed?.status).toBe("permanent_failure");

    clock.value = new Date("2026-08-24T10:07:20.000Z");
    await runDeadlineScheduler(testEnv, clock, () => provider);
    expect(acceptedBodies).toHaveLength(1);
    expect(acceptedBodies[0]).toContain("SAILING ALERT STILL UNRESOLVED");

    clock.value = new Date("2026-08-24T10:07:30.000Z");
    await checkIn(
      testEnv,
      started.session.id,
      { clientRequestId: crypto.randomUUID() },
      clock.value,
    );
    await runDeadlineScheduler(testEnv, clock, () => provider);
    await runDeadlineScheduler(testEnv, clock, () => provider);
    expect(acceptedBodies).toHaveLength(2);
    expect(acceptedBodies[1]).toContain("SAILING ALERT RESOLVED");
    const resolutions = await env.DB.prepare(
      `SELECT status FROM alert_deliveries
        WHERE sailing_session_id = ? AND alert_type = 'resolution'`,
    )
      .bind(started.session.id)
      .all<{ status: string }>();
    expect(resolutions.results).toEqual([{ status: "accepted" }]);
  });

  it("keeps the session's validated SMS recipient when environment configuration changes", async () => {
    const startedAt = new Date("2026-08-24T10:15:00.000Z");
    await setHeartbeat(startedAt);
    const originalRecipient = "+358401111111";
    const changedRecipient = "+358402222222";
    const startEnv = { ...testEnv, EMERGENCY_CONTACT_PHONE_E164: originalRecipient } satisfies Env;
    const started = await startSession(startEnv, input(startedAt), startedAt);
    const stored = await env.DB.prepare(
      "SELECT contact_sms_recipient FROM sailing_sessions WHERE id = ?",
    )
      .bind(started.session.id)
      .first<{ contact_sms_recipient: string | null }>();
    expect(stored?.contact_sms_recipient).toBe(originalRecipient);

    const changedEnv = {
      ...startEnv,
      EMERGENCY_CONTACT_PHONE_E164: changedRecipient,
    } satisfies Env;
    const clock = new FakeClock(new Date("2026-08-24T10:16:20.000Z"));
    const sms = new MockSmsProvider(true, () => clock.now());
    await runDeadlineScheduler(changedEnv, clock, () => sms);

    expect(sms.messages).toHaveLength(1);
    expect(sms.messages[0]?.to).toBe(originalRecipient);
    expect(sms.messages[0]?.to).not.toBe(changedRecipient);
  });

  it("refuses invalid retention and preserves an ended session with pending resolution work", async () => {
    const startedAt = new Date("2026-06-01T10:00:00.000Z");
    await setHeartbeat(startedAt);
    const started = await startSession(testEnv, input(startedAt), startedAt);
    const endedAt = new Date(startedAt.getTime() + 60_000);
    await endSession(testEnv, started.session.id, false, endedAt);
    await env.DB.prepare(
      `INSERT INTO alert_deliveries(
         id, sailing_session_id, checkin_cycle, alert_type, channel, recipient_kind,
         recipient_key, status, next_attempt_at, created_at
       ) VALUES (?, ?, 1, 'resolution', 'sms', 'emergency_contact',
                 'emergency_contact', 'pending', ?, ?)`,
    )
      .bind(crypto.randomUUID(), started.session.id, endedAt.toISOString(), endedAt.toISOString())
      .run();
    const cleanupAt = new Date(startedAt.getTime() + 2 * 86_400_000);

    await expect(
      runRetentionCleanup(
        { ...testEnv, COMPLETED_LOCATION_RETENTION_DAYS: "0" },
        new FakeClock(cleanupAt),
      ),
    ).rejects.toThrow("cleanup refused");
    await runRetentionCleanup(
      {
        ...testEnv,
        COMPLETED_LOCATION_RETENTION_DAYS: "1",
        ALERT_AUDIT_RETENTION_DAYS: "1",
      },
      new FakeClock(cleanupAt),
    );
    expect(
      await env.DB.prepare("SELECT id FROM sailing_sessions WHERE id = ?")
        .bind(started.session.id)
        .first(),
    ).not.toBeNull();
    expect(
      await env.DB.prepare(
        "SELECT id FROM alert_deliveries WHERE sailing_session_id = ? AND status = 'pending'",
      )
        .bind(started.session.id)
        .first(),
    ).not.toBeNull();

    await env.DB.prepare(
      `UPDATE alert_deliveries SET status = 'accepted', sent_at = ?, side_effects_applied_at = ?
        WHERE sailing_session_id = ?`,
    )
      .bind(endedAt.toISOString(), endedAt.toISOString(), started.session.id)
      .run();
    await runRetentionCleanup(
      {
        ...testEnv,
        COMPLETED_LOCATION_RETENTION_DAYS: "1",
        ALERT_AUDIT_RETENTION_DAYS: "1",
      },
      new FakeClock(cleanupAt),
    );
    expect(
      await env.DB.prepare("SELECT id FROM sailing_sessions WHERE id = ?")
        .bind(started.session.id)
        .first(),
    ).toBeNull();
  });

  it("retains accepted contact incidents until resolution side effects are durably applied", async () => {
    const startedAt = new Date("2026-06-01T11:00:00.000Z");
    await setHeartbeat(startedAt);
    const started = await startSession(testEnv, input(startedAt), startedAt);
    const endedAt = new Date(startedAt.getTime() + 60_000);
    await endSession(testEnv, started.session.id, false, endedAt);
    const incidentId = crypto.randomUUID();
    await env.DB.prepare(
      `INSERT INTO alert_deliveries(
         id, sailing_session_id, checkin_cycle, alert_type, channel, recipient_kind,
         recipient_key, status, attempt_count, next_attempt_at, provider_message_id,
         created_at, sent_at
       ) VALUES (?, ?, 1, 'missed', 'sms', 'emergency_contact',
                 'emergency_contact', 'accepted', 1, ?, 'accepted-before-cleanup', ?, ?)`,
    )
      .bind(
        incidentId,
        started.session.id,
        startedAt.toISOString(),
        startedAt.toISOString(),
        startedAt.toISOString(),
      )
      .run();

    const cleanupAt = new Date(startedAt.getTime() + 2 * 86_400_000);
    const retentionEnv = {
      ...testEnv,
      COMPLETED_LOCATION_RETENTION_DAYS: "1",
      ALERT_AUDIT_RETENTION_DAYS: "1",
    } satisfies Env;
    await runRetentionCleanup(retentionEnv, new FakeClock(cleanupAt));
    const retained = await env.DB.prepare(
      "SELECT side_effects_applied_at FROM alert_deliveries WHERE id = ?",
    )
      .bind(incidentId)
      .first<{ side_effects_applied_at: string | null }>();
    expect(retained).toEqual({ side_effects_applied_at: null });
    expect(
      await env.DB.prepare("SELECT id FROM sailing_sessions WHERE id = ?")
        .bind(started.session.id)
        .first(),
    ).not.toBeNull();

    const sms = new MockSmsProvider(true, () => cleanupAt);
    await runDeadlineScheduler(
      testEnv,
      new FakeClock(cleanupAt),
      () => sms,
      new MockPushProvider(() => cleanupAt),
    );
    expect(sms.messages).toHaveLength(1);
    expect(sms.messages[0]?.body).toContain("SAILING ALERT RESOLVED");
    const reconciled = await env.DB.prepare(
      "SELECT side_effects_applied_at FROM alert_deliveries WHERE id = ?",
    )
      .bind(incidentId)
      .first<{ side_effects_applied_at: string | null }>();
    expect(reconciled?.side_effects_applied_at).not.toBeNull();
    const resolution = await env.DB.prepare(
      `SELECT status FROM alert_deliveries
        WHERE sailing_session_id = ? AND alert_type = 'resolution'
          AND channel = 'sms' AND recipient_key = 'emergency_contact'`,
    )
      .bind(started.session.id)
      .first<{ status: string }>();
    expect(resolution?.status).toBe("accepted");
  });

  it("keeps recent confirmed contact tests even when audit retention is shorter", async () => {
    const createdAt = new Date("2026-06-01T12:00:00.000Z");
    const contact = await seedContactPush(createdAt, "retained-test");
    const cleanupAt = new Date(createdAt.getTime() + 2 * 86_400_000);
    const confirmedAt = new Date(cleanupAt.getTime() - 12 * 60 * 60_000);
    const deliveryId = crypto.randomUUID();
    await env.DB.prepare(
      `INSERT INTO contact_push_test_deliveries(
         id, contact_push_subscription_id, requested_by_owner_device_session_id,
         client_request_id, provider_kind, vapid_public_key_hash, status,
         attempt_count, next_attempt_at, created_at, accepted_at, confirmed_at
       ) VALUES (?, ?, NULL, ?, 'webpush', 'current-key-hash', 'confirmed',
                 1, ?, ?, ?, ?)`,
    )
      .bind(
        deliveryId,
        contact.subscriptionId,
        crypto.randomUUID(),
        createdAt.toISOString(),
        createdAt.toISOString(),
        confirmedAt.toISOString(),
        confirmedAt.toISOString(),
      )
      .run();
    await env.DB.batch([
      env.DB.prepare("UPDATE contact_push_subscriptions SET revoked_at = ? WHERE id = ?").bind(
        new Date(createdAt.getTime() + 60_000).toISOString(),
        contact.subscriptionId,
      ),
      env.DB.prepare(
        `UPDATE contact_device_sessions SET revoked_at = ?, expires_at = ?
          WHERE id = (SELECT contact_device_session_id FROM contact_push_subscriptions WHERE id = ?)`,
      ).bind(
        new Date(createdAt.getTime() + 60_000).toISOString(),
        new Date(createdAt.getTime() + 60_000).toISOString(),
        contact.subscriptionId,
      ),
    ]);
    const retentionEnv = {
      ...testEnv,
      COMPLETED_LOCATION_RETENTION_DAYS: "1",
      ALERT_AUDIT_RETENTION_DAYS: "1",
      CONTACT_PUSH_TEST_MAX_AGE_DAYS: "30",
    } satisfies Env;

    await runRetentionCleanup(retentionEnv, new FakeClock(cleanupAt));
    expect(
      await env.DB.prepare("SELECT id FROM contact_push_test_deliveries WHERE id = ?")
        .bind(deliveryId)
        .first(),
    ).not.toBeNull();

    await runRetentionCleanup(
      retentionEnv,
      new FakeClock(new Date(confirmedAt.getTime() + 31 * 86_400_000)),
    );
    expect(
      await env.DB.prepare("SELECT id FROM contact_push_test_deliveries WHERE id = ?")
        .bind(deliveryId)
        .first(),
    ).toBeNull();
    await expect(
      runRetentionCleanup(
        { ...retentionEnv, CONTACT_PUSH_TEST_MAX_AGE_DAYS: "0" },
        new FakeClock(cleanupAt),
      ),
    ).rejects.toThrow("cleanup refused");
  });

  it("does not cascade-delete contact push credentials snapshotted by an active session", async () => {
    const startedAt = new Date("2026-06-01T13:00:00.000Z");
    await setHeartbeat(startedAt);
    const contact = await seedContactPush(startedAt, "active-snapshot");
    const pushOnlyEnv = {
      ...testEnv,
      EMERGENCY_CONTACT_CHANNELS: "push",
      PUSH_PROVIDER: "mock",
    } satisfies Env;
    const started = await startSession(pushOnlyEnv, input(startedAt), startedAt);
    const cleanupAt = new Date(startedAt.getTime() + 2 * 86_400_000);
    await env.DB.batch([
      env.DB.prepare("UPDATE contact_push_subscriptions SET revoked_at = ? WHERE id = ?").bind(
        new Date(startedAt.getTime() + 60_000).toISOString(),
        contact.subscriptionId,
      ),
      env.DB.prepare(
        `UPDATE contact_device_sessions SET revoked_at = ?, expires_at = ?
          WHERE id = (SELECT contact_device_session_id FROM contact_push_subscriptions WHERE id = ?)`,
      ).bind(
        new Date(startedAt.getTime() + 60_000).toISOString(),
        new Date(startedAt.getTime() + 60_000).toISOString(),
        contact.subscriptionId,
      ),
    ]);

    await runRetentionCleanup(
      {
        ...pushOnlyEnv,
        COMPLETED_LOCATION_RETENTION_DAYS: "1",
        ALERT_AUDIT_RETENTION_DAYS: "1",
      },
      new FakeClock(cleanupAt),
    );
    expect(
      await env.DB.prepare("SELECT id FROM contact_push_subscriptions WHERE id = ?")
        .bind(contact.subscriptionId)
        .first(),
    ).not.toBeNull();
    expect(
      await env.DB.prepare(
        `SELECT contact_push_subscription_id
           FROM sailing_session_contact_push_recipients
          WHERE sailing_session_id = ? AND contact_push_subscription_id = ?`,
      )
        .bind(started.session.id, contact.subscriptionId)
        .first(),
    ).not.toBeNull();
    expect(
      await env.DB.prepare(
        `SELECT d.id FROM contact_device_sessions d
          JOIN contact_push_subscriptions p ON p.contact_device_session_id = d.id
         WHERE p.id = ?`,
      )
        .bind(contact.subscriptionId)
        .first(),
    ).not.toBeNull();
  });

  it("preserves an ended session's expired contact device until its resolution is sent", async () => {
    const startedAt = new Date("2026-06-01T13:20:00.000Z");
    await setHeartbeat(startedAt);
    const contact = await seedContactPush(startedAt, "ended-resolution");
    const pushOnlyEnv = {
      ...testEnv,
      EMERGENCY_CONTACT_CHANNELS: "push",
      PUSH_PROVIDER: "mock",
      COMPLETED_LOCATION_RETENTION_DAYS: "1",
      ALERT_AUDIT_RETENTION_DAYS: "1",
    } satisfies Env;
    const started = await startSession(pushOnlyEnv, input(startedAt), startedAt);
    await triggerSos(pushOnlyEnv, started.session.id, crypto.randomUUID(), undefined, startedAt);
    await runDeadlineScheduler(
      pushOnlyEnv,
      new FakeClock(startedAt),
      () => new MockSmsProvider(),
      new MockPushProvider(() => startedAt),
    );
    const endedAt = new Date(startedAt.getTime() + 60_000);
    await endSession(pushOnlyEnv, started.session.id, false, endedAt);
    await env.DB.prepare(
      `UPDATE contact_device_sessions SET expires_at = ?
        WHERE id = (SELECT contact_device_session_id
                      FROM contact_push_subscriptions WHERE id = ?)`,
    )
      .bind(endedAt.toISOString(), contact.subscriptionId)
      .run();
    const cleanupAt = new Date(startedAt.getTime() + 2 * 86_400_000);

    await runRetentionCleanup(pushOnlyEnv, new FakeClock(cleanupAt));
    expect(
      await env.DB.prepare("SELECT id FROM contact_push_subscriptions WHERE id = ?")
        .bind(contact.subscriptionId)
        .first(),
    ).not.toBeNull();
    expect(
      await env.DB.prepare(
        `SELECT d.id FROM contact_device_sessions d
          JOIN contact_push_subscriptions p ON p.contact_device_session_id = d.id
         WHERE p.id = ?`,
      )
        .bind(contact.subscriptionId)
        .first(),
    ).not.toBeNull();
    expect(
      await env.DB.prepare(
        `SELECT contact_push_subscription_id
           FROM sailing_session_contact_push_recipients
          WHERE sailing_session_id = ? AND contact_push_subscription_id = ?`,
      )
        .bind(started.session.id, contact.subscriptionId)
        .first(),
    ).not.toBeNull();
    const pendingResolution = await env.DB.prepare(
      `SELECT status FROM alert_deliveries
        WHERE sailing_session_id = ? AND alert_type = 'resolution'`,
    )
      .bind(started.session.id)
      .first<{ status: string }>();
    expect(pendingResolution?.status).toBe("pending");

    const resolutionPush = new MockPushProvider(() => cleanupAt);
    await runDeadlineScheduler(
      pushOnlyEnv,
      new FakeClock(cleanupAt),
      () => new MockSmsProvider(),
      resolutionPush,
    );
    expect(resolutionPush.messages).toHaveLength(1);
    expect(resolutionPush.messages[0]?.title).toContain("alert resolved");
  });

  it("preserves push credentials for an accepted incident with deferred side effects", async () => {
    const startedAt = new Date("2026-06-01T13:40:00.000Z");
    await setHeartbeat(startedAt);
    const contact = await seedContactPush(startedAt, "deferred-side-effects");
    const pushOnlyEnv = {
      ...testEnv,
      EMERGENCY_CONTACT_CHANNELS: "push",
      PUSH_PROVIDER: "mock",
      COMPLETED_LOCATION_RETENTION_DAYS: "1",
      ALERT_AUDIT_RETENTION_DAYS: "1",
    } satisfies Env;
    const started = await startSession(pushOnlyEnv, input(startedAt), startedAt);
    const endedAt = new Date(startedAt.getTime() + 60_000);
    await endSession(pushOnlyEnv, started.session.id, false, endedAt);
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO alert_deliveries(
           id, sailing_session_id, checkin_cycle, alert_type, channel, recipient_kind,
           recipient_key, status, attempt_count, next_attempt_at, provider_message_id,
           sent_at, created_at, side_effects_applied_at
         ) VALUES (?, ?, 1, 'sos', 'push', 'emergency_contact', ?, 'accepted', 1,
                   ?, 'mock_deferred', ?, ?, NULL)`,
      ).bind(
        crypto.randomUUID(),
        started.session.id,
        contact.subscriptionId,
        startedAt.toISOString(),
        startedAt.toISOString(),
        startedAt.toISOString(),
      ),
      env.DB.prepare(`UPDATE contact_push_subscriptions SET revoked_at = ? WHERE id = ?`).bind(
        endedAt.toISOString(),
        contact.subscriptionId,
      ),
      env.DB.prepare(
        `UPDATE contact_device_sessions SET expires_at = ?, revoked_at = ?
          WHERE id = (SELECT contact_device_session_id
                        FROM contact_push_subscriptions WHERE id = ?)`,
      ).bind(endedAt.toISOString(), endedAt.toISOString(), contact.subscriptionId),
    ]);
    const cleanupAt = new Date(startedAt.getTime() + 2 * 86_400_000);

    await runRetentionCleanup(pushOnlyEnv, new FakeClock(cleanupAt));
    expect(
      await env.DB.prepare("SELECT id FROM contact_push_subscriptions WHERE id = ?")
        .bind(contact.subscriptionId)
        .first(),
    ).not.toBeNull();
    expect(
      await env.DB.prepare(
        `SELECT side_effects_applied_at FROM alert_deliveries
          WHERE sailing_session_id = ? AND alert_type = 'sos'`,
      )
        .bind(started.session.id)
        .first<{ side_effects_applied_at: string | null }>(),
    ).toEqual({ side_effects_applied_at: null });

    const resolutionPush = new MockPushProvider(() => cleanupAt);
    await runDeadlineScheduler(
      pushOnlyEnv,
      new FakeClock(cleanupAt),
      () => new MockSmsProvider(),
      resolutionPush,
    );
    expect(resolutionPush.messages).toHaveLength(0);
    const reconciled = await env.DB.prepare(
      `SELECT alert_type, status, side_effects_applied_at FROM alert_deliveries
        WHERE sailing_session_id = ? ORDER BY alert_type`,
    )
      .bind(started.session.id)
      .all<{ alert_type: string; status: string; side_effects_applied_at: string | null }>();
    expect(reconciled.results).toEqual([
      {
        alert_type: "resolution",
        status: "cancelled",
        side_effects_applied_at: null,
      },
      {
        alert_type: "sos",
        status: "accepted",
        side_effects_applied_at: startedAt.toISOString(),
      },
    ]);
  });

  it("sends push-only contact missed, follow-up, and resolution alerts exactly once", async () => {
    const startedAt = new Date("2026-08-24T10:30:00.000Z");
    await setHeartbeat(startedAt);
    await seedContactPush(startedAt);
    const pushOnlyEnv = {
      ...testEnv,
      EMERGENCY_CONTACT_CHANNELS: "push",
      PUSH_PROVIDER: "mock",
    } satisfies Env;
    const started = await startSession(pushOnlyEnv, input(startedAt), startedAt);
    expect(started.session.contactChannels).toBe("push");
    const clock = new FakeClock(new Date("2026-08-24T10:31:20.000Z"));
    const sms = new MockSmsProvider(true, () => clock.now());
    const push = new MockPushProvider(() => clock.now());

    await runDeadlineScheduler(pushOnlyEnv, clock, () => sms, push);
    await runDeadlineScheduler(pushOnlyEnv, clock, () => sms, push);
    expect(sms.messages).toHaveLength(0);
    expect(push.messages).toHaveLength(1);
    expect(push.messages[0]?.title).toContain(TEST_SMS_PREFIX);
    expect(push.messages[0]?.title).toContain("check-in missed");
    expect(push.messages[0]?.body).not.toContain("60.");

    clock.value = new Date("2026-08-24T10:32:20.000Z");
    await runDeadlineScheduler(pushOnlyEnv, clock, () => sms, push);
    await runDeadlineScheduler(pushOnlyEnv, clock, () => sms, push);
    expect(push.messages).toHaveLength(2);
    expect(push.messages[1]?.title).toContain("still unresolved");

    clock.value = new Date("2026-08-24T10:32:30.000Z");
    await checkIn(
      pushOnlyEnv,
      started.session.id,
      { clientRequestId: crypto.randomUUID() },
      clock.value,
    );
    await runDeadlineScheduler(pushOnlyEnv, clock, () => sms, push);
    await runDeadlineScheduler(pushOnlyEnv, clock, () => sms, push);
    expect(push.messages).toHaveLength(3);
    expect(push.messages[2]?.title).toContain("alert resolved");
    expect(push.messages.every((message) => message.tag.length <= 32)).toBe(true);
    expect(new Set(push.messages.map((message) => message.tag)).size).toBe(1);

    const deliveries = await env.DB.prepare(
      `SELECT alert_type, channel, recipient_kind, status FROM alert_deliveries
        WHERE recipient_kind = 'emergency_contact' ORDER BY created_at`,
    ).all<{
      alert_type: string;
      channel: string;
      recipient_kind: string;
      status: string;
    }>();
    expect(deliveries.results.map((delivery) => delivery.alert_type)).toEqual([
      "missed",
      "followup",
      "resolution",
    ]);
    expect(deliveries.results.every((delivery) => delivery.channel === "push")).toBe(true);
    expect(deliveries.results.every((delivery) => delivery.status === "accepted")).toBe(true);
  });

  it("fails closed instead of alerting an unconfirmed replacement contact subscription", async () => {
    const startedAt = new Date("2026-08-24T10:45:00.000Z");
    await setHeartbeat(startedAt);
    const original = await seedContactPush(startedAt, "confirmed-original");
    const vapidPublicKey = "current-vapid-public-key";
    const vapidPublicKeyHash = await sha256(vapidPublicKey);
    await env.DB.prepare(
      `INSERT INTO contact_push_test_deliveries(
         id, contact_push_subscription_id, requested_by_owner_device_session_id,
         client_request_id, provider_kind, vapid_public_key_hash, status,
         attempt_count, next_attempt_at, created_at, accepted_at, confirmed_at
       ) VALUES (?, ?, NULL, ?, 'webpush', ?, 'confirmed', 1, ?, ?, ?, ?)`,
    )
      .bind(
        crypto.randomUUID(),
        original.subscriptionId,
        crypto.randomUUID(),
        vapidPublicKeyHash,
        startedAt.toISOString(),
        startedAt.toISOString(),
        startedAt.toISOString(),
        startedAt.toISOString(),
      )
      .run();
    const realEnv = {
      ...testEnv,
      APP_ENV: "production",
      TEST_ONLY_ENVIRONMENT: "false",
      EMERGENCY_CONTACT_CHANNELS: "push",
      PUSH_PROVIDER: "webpush",
      CONTACT_PUSH_LIVE: "true",
      VAPID_PUBLIC_KEY: vapidPublicKey,
      VAPID_PRIVATE_KEY: "test-private-key",
      VAPID_SUBJECT: "mailto:test@example.test",
    } satisfies Env;
    const realInput: StartSessionInput = {
      ...input(startedAt),
      testMode: false,
      checkinIntervalSeconds: 600,
      graceSeconds: 300,
    };
    const started = await startSession(realEnv, realInput, startedAt);

    await env.DB.batch([
      env.DB.prepare("UPDATE contact_push_subscriptions SET revoked_at = ? WHERE id = ?").bind(
        new Date(startedAt.getTime() + 60_000).toISOString(),
        original.subscriptionId,
      ),
      env.DB.prepare(
        `INSERT INTO contact_push_subscriptions(
           id, contact_device_session_id, endpoint, p256dh, auth_secret, created_at
         ) SELECT 'contact-push-unconfirmed-replacement', contact_device_session_id,
                  'https://push.example.test/unconfirmed-replacement', 'new-key', 'new-auth', ?
             FROM contact_push_subscriptions WHERE id = ?`,
      ).bind(new Date(startedAt.getTime() + 60_000).toISOString(), original.subscriptionId),
    ]);

    const clock = new FakeClock(new Date(startedAt.getTime() + 15 * 60_000));
    const push = new MockPushProvider(() => clock.now());
    await runDeadlineScheduler(realEnv, clock, () => new MockSmsProvider(), push);
    expect(push.messages).toHaveLength(0);
    const delivery = await env.DB.prepare(
      `SELECT status, recipient_key, last_error_code FROM alert_deliveries
        WHERE sailing_session_id = ? AND alert_type = 'missed' AND channel = 'push'`,
    )
      .bind(started.session.id)
      .first<{ status: string; recipient_key: string; last_error_code: string | null }>();
    expect(delivery).toEqual({
      status: "permanent_failure",
      recipient_key: original.subscriptionId,
      last_error_code: "CONTACT_PUSH_SUBSCRIPTION_MISSING",
    });
  });

  it.each([
    { name: "provider change", snapshotVapidKey: null },
    { name: "VAPID key rotation", snapshotVapidKey: "previous-vapid-public-key" },
  ])("revalidates contact-push $name before processing queued work", async (testCase) => {
    const startedAt = new Date("2026-08-24T10:47:00.000Z");
    await setHeartbeat(startedAt);
    await seedContactPush(startedAt, testCase.name.replaceAll(" ", "-"));
    const startEnv = {
      ...testEnv,
      EMERGENCY_CONTACT_CHANNELS: "push",
      PUSH_PROVIDER: "mock",
    } satisfies Env;
    const started = await startSession(startEnv, input(startedAt), startedAt);
    await triggerSos(startEnv, started.session.id, crypto.randomUUID(), undefined, startedAt);
    if (testCase.snapshotVapidKey) {
      await env.DB.prepare(
        `UPDATE sailing_session_contact_push_recipients
            SET provider_kind = 'webpush', vapid_public_key_hash = ?
          WHERE sailing_session_id = ?`,
      )
        .bind(await sha256(testCase.snapshotVapidKey), started.session.id)
        .run();
    }
    const changedEnv = {
      ...startEnv,
      PUSH_PROVIDER: "webpush",
      CONTACT_PUSH_LIVE: "true",
      VAPID_PUBLIC_KEY: "current-vapid-public-key",
      VAPID_PRIVATE_KEY: "current-vapid-private-key",
      VAPID_SUBJECT: "mailto:test@example.test",
    } satisfies Env;
    const push = new MockPushProvider(() => startedAt);
    await runDeadlineScheduler(
      changedEnv,
      new FakeClock(startedAt),
      () => new MockSmsProvider(),
      push,
    );

    expect(push.messages).toHaveLength(0);
    const delivery = await env.DB.prepare(
      `SELECT status, last_error_code FROM alert_deliveries
        WHERE sailing_session_id = ? AND alert_type = 'sos' AND channel = 'push'`,
    )
      .bind(started.session.id)
      .first<{ status: string; last_error_code: string | null }>();
    expect(delivery).toEqual({
      status: "permanent_failure",
      last_error_code: "CONTACT_PUSH_PROVENANCE_MISMATCH",
    });
  });

  it("records permanent missed and follow-up failures when the last contact push is revoked", async () => {
    const startedAt = new Date("2026-08-24T10:35:00.000Z");
    await setHeartbeat(startedAt);
    const contact = await seedContactPush(startedAt);
    const pushOnlyEnv = {
      ...testEnv,
      EMERGENCY_CONTACT_CHANNELS: "push",
      PUSH_PROVIDER: "mock",
    } satisfies Env;
    const started = await startSession(pushOnlyEnv, input(startedAt), startedAt);
    await env.DB.prepare("UPDATE contact_push_subscriptions SET revoked_at = ? WHERE id = ?")
      .bind(new Date("2026-08-24T10:35:30.000Z").toISOString(), contact.subscriptionId)
      .run();

    const clock = new FakeClock(new Date("2026-08-24T10:36:20.000Z"));
    const sms = new MockSmsProvider(true, () => clock.now());
    const push = new MockPushProvider(() => clock.now());
    await runDeadlineScheduler(pushOnlyEnv, clock, () => sms, push);
    await runDeadlineScheduler(pushOnlyEnv, clock, () => sms, push);
    expect(push.messages).toHaveLength(0);

    const missed = await env.DB.prepare(
      `SELECT status, attempt_count, recipient_key, last_error_code
         FROM alert_deliveries
        WHERE sailing_session_id = ? AND alert_type = 'missed' AND channel = 'push'`,
    )
      .bind(started.session.id)
      .first<{
        status: string;
        attempt_count: number;
        recipient_key: string;
        last_error_code: string;
      }>();
    expect(missed).toEqual({
      status: "permanent_failure",
      attempt_count: 0,
      recipient_key: contact.subscriptionId,
      last_error_code: "CONTACT_PUSH_SUBSCRIPTION_MISSING",
    });

    clock.value = new Date("2026-08-24T10:37:19.999Z");
    await runDeadlineScheduler(pushOnlyEnv, clock, () => sms, push);
    expect(
      await env.DB.prepare(
        "SELECT COUNT(*) AS count FROM alert_deliveries WHERE alert_type = 'followup'",
      ).first<{ count: number }>(),
    ).toEqual({ count: 0 });

    clock.value = new Date("2026-08-24T10:37:20.000Z");
    await runDeadlineScheduler(pushOnlyEnv, clock, () => sms, push);
    await runDeadlineScheduler(pushOnlyEnv, clock, () => sms, push);
    const followup = await env.DB.prepare(
      `SELECT status, attempt_count, recipient_key, last_error_code
         FROM alert_deliveries
        WHERE sailing_session_id = ? AND alert_type = 'followup' AND channel = 'push'`,
    )
      .bind(started.session.id)
      .first<{
        status: string;
        attempt_count: number;
        recipient_key: string;
        last_error_code: string;
      }>();
    expect(followup).toEqual({
      status: "permanent_failure",
      attempt_count: 0,
      recipient_key: contact.subscriptionId,
      last_error_code: "CONTACT_PUSH_SUBSCRIPTION_MISSING",
    });
    const count = await env.DB.prepare(
      `SELECT COUNT(*) AS count FROM alert_deliveries
        WHERE sailing_session_id = ? AND alert_type IN ('missed', 'followup')`,
    )
      .bind(started.session.id)
      .first<{ count: number }>();
    expect(count?.count).toBe(2);
  });

  it("fans a contact alert out to SMS and push when both were selected at start", async () => {
    const startedAt = new Date("2026-08-24T10:45:00.000Z");
    await setHeartbeat(startedAt);
    await seedContactPush(startedAt);
    const dualEnv = {
      ...testEnv,
      EMERGENCY_CONTACT_CHANNELS: "sms,push",
      PUSH_PROVIDER: "mock",
    } satisfies Env;
    const started = await startSession(dualEnv, input(startedAt), startedAt);
    expect(started.session.contactChannels).toBe("sms,push");
    const clock = new FakeClock(new Date("2026-08-24T10:46:20.000Z"));
    const sms = new MockSmsProvider(true, () => clock.now());
    const push = new MockPushProvider(() => clock.now());

    await runDeadlineScheduler(dualEnv, clock, () => sms, push);
    await runDeadlineScheduler(dualEnv, clock, () => sms, push);
    expect(sms.messages).toHaveLength(1);
    expect(push.messages).toHaveLength(1);
    expect(sms.messages[0]?.body).toContain("SAILING CHECK-IN MISSED");
    expect(push.messages[0]?.title).toContain("check-in missed");

    const counts = await env.DB.prepare(
      `SELECT channel, COUNT(*) AS count FROM alert_deliveries
        WHERE sailing_session_id = ? AND alert_type = 'missed'
        GROUP BY channel ORDER BY channel`,
    )
      .bind(started.session.id)
      .all<{ channel: string; count: number }>();
    expect(counts.results).toEqual([
      { channel: "push", count: 1 },
      { channel: "sms", count: 1 },
    ]);
  });

  it("bases each channel and recipient follow-up on that delivery's accepted time", async () => {
    const startedAt = new Date("2026-08-24T11:00:00.000Z");
    await setHeartbeat(startedAt);
    const firstPush = await seedContactPush(startedAt, "first");
    const secondPush = await seedContactPush(startedAt, "second");
    const dualEnv = {
      ...testEnv,
      EMERGENCY_CONTACT_CHANNELS: "sms,push",
      PUSH_PROVIDER: "mock",
    } satisfies Env;
    const started = await startSession(dualEnv, input(startedAt), startedAt);
    const firstAlertAt = new Date("2026-08-24T11:01:20.000Z");
    const clock = new FakeClock(firstAlertAt);
    const sms = new MockSmsProvider(true, () => clock.now());
    const pushMessages: PushMessage[] = [];
    const pushAttempts = new Map<string, number>();
    const push: PushProvider = {
      async send(message) {
        pushMessages.push(message);
        const attempt = (pushAttempts.get(message.endpoint) ?? 0) + 1;
        pushAttempts.set(message.endpoint, attempt);
        const initialOffset = message.endpoint === firstPush.endpoint ? 30_000 : 45_000;
        return {
          providerMessageId: `push_${pushMessages.length}`,
          acceptedAt:
            attempt === 1
              ? new Date(firstAlertAt.getTime() + initialOffset).toISOString()
              : clock.now().toISOString(),
        };
      },
    };

    await runDeadlineScheduler(dualEnv, clock, () => sms, push);
    expect(sms.messages).toHaveLength(1);
    expect(pushMessages).toHaveLength(2);

    const followupRecipients = async (): Promise<string[]> => {
      const rows = await env.DB.prepare(
        `SELECT channel, recipient_key FROM alert_deliveries
          WHERE sailing_session_id = ? AND alert_type = 'followup'`,
      )
        .bind(started.session.id)
        .all<{ channel: string; recipient_key: string }>();
      return rows.results.map((row) => `${row.channel}:${row.recipient_key}`).sort();
    };

    clock.value = new Date("2026-08-24T11:02:20.000Z");
    await runDeadlineScheduler(dualEnv, clock, () => sms, push);
    expect(await followupRecipients()).toEqual(["sms:emergency_contact"]);

    clock.value = new Date("2026-08-24T11:02:50.000Z");
    await runDeadlineScheduler(dualEnv, clock, () => sms, push);
    expect(await followupRecipients()).toEqual([
      `push:${firstPush.subscriptionId}`,
      "sms:emergency_contact",
    ]);

    clock.value = new Date("2026-08-24T11:03:05.000Z");
    await runDeadlineScheduler(dualEnv, clock, () => sms, push);
    expect(await followupRecipients()).toEqual([
      `push:${firstPush.subscriptionId}`,
      `push:${secondPush.subscriptionId}`,
      "sms:emergency_contact",
    ]);
  });

  it("preserves an accepted contact push as ambiguous when its first D1 update fails", async () => {
    const startedAt = new Date("2026-08-24T11:15:00.000Z");
    await setHeartbeat(startedAt);
    await seedContactPush(startedAt);
    const pushOnlyEnv = {
      ...testEnv,
      EMERGENCY_CONTACT_CHANNELS: "push",
      PUSH_PROVIDER: "mock",
    } satisfies Env;
    const started = await startSession(pushOnlyEnv, input(startedAt), startedAt);
    const clock = new FakeClock(new Date("2026-08-24T11:16:20.000Z"));
    const sms = new MockSmsProvider(true, () => clock.now());
    const push = new MockPushProvider(() => clock.now());
    await env.DB.prepare(
      `CREATE TRIGGER fail_push_acceptance_update
       BEFORE UPDATE OF status ON alert_deliveries
       WHEN OLD.channel = 'push' AND NEW.status = 'accepted'
       BEGIN
         SELECT RAISE(FAIL, 'simulated push acceptance persistence failure');
       END`,
    ).run();

    try {
      const result = await runDeadlineScheduler(pushOnlyEnv, clock, () => sms, push);
      expect(result.failed).toBe(1);
      expect(push.messages).toHaveLength(1);
      const delivery = await env.DB.prepare(
        `SELECT status, provider_message_id, sent_at, last_error_code
           FROM alert_deliveries
          WHERE sailing_session_id = ? AND alert_type = 'missed' AND channel = 'push'`,
      )
        .bind(started.session.id)
        .first<{
          status: string;
          provider_message_id: string | null;
          sent_at: string | null;
          last_error_code: string | null;
        }>();
      expect(delivery).toMatchObject({
        status: "ambiguous",
        sent_at: clock.value.toISOString(),
        last_error_code: "PUSH_ACCEPTED_DB_WRITE_FAILED",
      });
      expect(delivery?.provider_message_id).toMatch(/^mock_push_/u);

      await runDeadlineScheduler(pushOnlyEnv, clock, () => sms, push);
      expect(push.messages).toHaveLength(1);
    } finally {
      await env.DB.prepare("DROP TRIGGER IF EXISTS fail_push_acceptance_update").run();
    }
  });

  it("ending before the deadline prevents future alerts", async () => {
    const startedAt = new Date("2026-08-24T12:00:00.000Z");
    await setHeartbeat(startedAt);
    const started = await startSession(testEnv, input(startedAt), startedAt);
    await endSession(testEnv, started.session.id, true, new Date("2026-08-24T12:00:30.000Z"));
    const clock = new FakeClock(new Date("2026-08-24T12:05:00.000Z"));
    const provider = new MockSmsProvider(true, () => clock.now());
    await runDeadlineScheduler(testEnv, clock, () => provider);
    expect(provider.messages).toHaveLength(0);
  });

  it("preserves an explicitly requested start link across an immediate check-in", async () => {
    const startedAt = new Date("2026-08-24T12:30:00.000Z");
    await setHeartbeat(startedAt);
    const started = await startSession(
      testEnv,
      { ...input(startedAt), notifyContactAtStart: true },
      startedAt,
    );
    await checkIn(
      testEnv,
      started.session.id,
      { clientRequestId: crypto.randomUUID() },
      new Date("2026-08-24T12:30:05.000Z"),
    );
    const clock = new FakeClock(new Date("2026-08-24T12:30:06.000Z"));
    const provider = new MockSmsProvider(true, () => clock.now());
    await runDeadlineScheduler(testEnv, clock, () => provider);
    expect(provider.messages).toHaveLength(1);
    expect(provider.messages[0]?.body).toContain("SAILING SESSION STARTED");
  });

  it("SOS enqueues one immediate logical SMS across retries", async () => {
    const startedAt = new Date("2026-08-24T13:00:00.000Z");
    await setHeartbeat(startedAt);
    const started = await startSession(testEnv, input(startedAt), startedAt);
    const requestId = crypto.randomUUID();
    await triggerSos(testEnv, started.session.id, requestId, undefined, startedAt);
    await triggerSos(testEnv, started.session.id, requestId, undefined, startedAt);
    const clock = new FakeClock(startedAt);
    const provider = new MockSmsProvider(true, () => clock.now());
    await runDeadlineScheduler(testEnv, clock, () => provider);
    await runDeadlineScheduler(testEnv, clock, () => provider);
    expect(provider.messages).toHaveLength(1);
    expect(provider.messages[0]?.body).toContain("SAILING SOS");
  });

  it("treats distinct SOS request IDs in one cycle as the same incident", async () => {
    const startedAt = new Date("2026-08-24T13:05:00.000Z");
    await setHeartbeat(startedAt);
    const started = await startSession(testEnv, input(startedAt), startedAt);
    const first = await triggerSos(
      testEnv,
      started.session.id,
      crypto.randomUUID(),
      undefined,
      startedAt,
    );
    const second = await triggerSos(
      testEnv,
      started.session.id,
      crypto.randomUUID(),
      undefined,
      new Date("2026-08-24T13:05:10.000Z"),
    );
    expect(first.idempotentReplay).toBe(false);
    expect(second.idempotentReplay).toBe(true);
    expect(second.session.alertStartedAt).toBe(first.session.alertStartedAt);
    const receipts = await env.DB.prepare(
      "SELECT COUNT(*) AS count FROM sos_receipts WHERE sailing_session_id = ? AND checkin_cycle = 1",
    )
      .bind(started.session.id)
      .first<{ count: number }>();
    expect(receipts?.count).toBe(1);

    const provider = new MockSmsProvider();
    await runDeadlineScheduler(
      testEnv,
      new FakeClock(new Date("2026-08-24T13:05:11.000Z")),
      () => provider,
    );
    expect(
      provider.messages.filter((message) => message.body.includes("SAILING SOS")),
    ).toHaveLength(1);
  });

  it("makes a same-cycle SOS location replay exact and rejects altered payloads", async () => {
    const startedAt = new Date("2026-08-24T13:07:00.000Z");
    await setHeartbeat(startedAt);
    const started = await startSession(testEnv, input(startedAt), startedAt);
    await triggerSos(testEnv, started.session.id, crypto.randomUUID(), undefined, startedAt);
    const requestId = crypto.randomUUID();
    const location = {
      latitude: 60.17,
      longitude: 24.89,
      accuracyM: 12,
      altitudeM: 3,
      speedMps: 1.5,
      headingDeg: 215,
      capturedAt: "2026-08-24T13:07:10.000Z",
    };
    const added = await triggerSos(
      testEnv,
      started.session.id,
      requestId,
      location,
      new Date("2026-08-24T13:07:10.000Z"),
    );
    expect(added.idempotentReplay).toBe(true);
    expect(added.locationUpdated).toBe(true);

    // The exact stored payload remains a successful replay even when its
    // capture time is no longer fresh enough for a brand-new point.
    const replay = await triggerSos(
      testEnv,
      started.session.id,
      requestId,
      location,
      new Date("2026-08-24T13:17:10.000Z"),
    );
    expect(replay.idempotentReplay).toBe(true);
    expect(replay.locationUpdated).toBe(true);
    expect(replay.locationWarning).toBeUndefined();

    const beforeConflict = await env.DB.prepare(
      `SELECT last_client_contact_at, last_location_at FROM sailing_sessions WHERE id = ?`,
    )
      .bind(started.session.id)
      .first<{ last_client_contact_at: string; last_location_at: string | null }>();
    await expect(
      triggerSos(
        testEnv,
        started.session.id,
        requestId,
        {
          ...location,
          latitude: 60.21,
          capturedAt: "2026-08-24T13:17:20.000Z",
        },
        new Date("2026-08-24T13:17:20.000Z"),
      ),
    ).rejects.toMatchObject({ status: 409, code: "SOS_LOCATION_ID_CONFLICT" });
    const afterConflict = await env.DB.prepare(
      `SELECT last_client_contact_at, last_location_at FROM sailing_sessions WHERE id = ?`,
    )
      .bind(started.session.id)
      .first<{ last_client_contact_at: string; last_location_at: string | null }>();
    expect(afterConflict).toEqual(beforeConflict);
    const points = await env.DB.prepare(
      `SELECT latitude, captured_at FROM locations
        WHERE sailing_session_id = ? AND client_point_id = ?`,
    )
      .bind(started.session.id, `sos:${requestId}`)
      .all<{ latitude: number; captured_at: string }>();
    expect(points.results).toEqual([
      { latitude: location.latitude, captured_at: location.capturedAt },
    ]);
  });

  it("sends one resolution when a check-in follows an accepted SOS", async () => {
    const startedAt = new Date("2026-08-24T13:10:00.000Z");
    await setHeartbeat(startedAt);
    const started = await startSession(testEnv, input(startedAt), startedAt);
    await triggerSos(testEnv, started.session.id, crypto.randomUUID(), undefined, startedAt);
    const clock = new FakeClock(startedAt);
    const provider = new MockSmsProvider(true, () => clock.now());

    await runDeadlineScheduler(testEnv, clock, () => provider);
    expect(provider.messages.map((message) => message.body)).toHaveLength(1);
    expect(provider.messages[0]?.body).toContain("SAILING SOS");

    clock.value = new Date("2026-08-24T13:10:10.000Z");
    await checkIn(
      testEnv,
      started.session.id,
      { clientRequestId: crypto.randomUUID() },
      clock.value,
    );
    await runDeadlineScheduler(testEnv, clock, () => provider);
    await runDeadlineScheduler(testEnv, clock, () => provider);
    expect(provider.messages).toHaveLength(2);
    expect(provider.messages[1]?.body).toContain("SAILING ALERT RESOLVED");
  });

  it("does not lose SOS or resolution when check-in races provider acceptance", async () => {
    const startedAt = new Date("2026-08-24T13:20:00.000Z");
    await setHeartbeat(startedAt);
    const started = await startSession(testEnv, input(startedAt), startedAt);
    await triggerSos(testEnv, started.session.id, crypto.randomUUID(), undefined, startedAt);
    const clock = new FakeClock(new Date("2026-08-24T13:20:10.000Z"));
    const bodies: string[] = [];
    let interleaved = false;
    const provider: SmsProvider = {
      async send(message) {
        bodies.push(message.body);
        if (!interleaved && message.body.includes("SAILING SOS")) {
          interleaved = true;
          await checkIn(
            testEnv,
            started.session.id,
            { clientRequestId: crypto.randomUUID() },
            clock.value,
          );
        }
        return {
          providerMessageId: `race_${bodies.length}`,
          acceptedAt: clock.value.toISOString(),
        };
      },
    };

    await runDeadlineScheduler(testEnv, clock, () => provider);
    await runDeadlineScheduler(testEnv, clock, () => provider);
    expect(bodies).toHaveLength(2);
    expect(bodies[0]).toContain("SAILING SOS");
    expect(bodies[1]).toContain("SAILING ALERT RESOLVED");
    const resolutionCount = await env.DB.prepare(
      "SELECT COUNT(*) AS count FROM alert_deliveries WHERE alert_type = 'resolution'",
    ).first<{ count: number }>();
    expect(resolutionCount?.count).toBe(1);
  });

  it("binds SOS retries to their original cycle and permits a later distinct SOS", async () => {
    const startedAt = new Date("2026-08-24T13:30:00.000Z");
    await setHeartbeat(startedAt);
    const started = await startSession(testEnv, input(startedAt), startedAt);
    const clock = new FakeClock(startedAt);
    const provider = new MockSmsProvider(true, () => clock.now());
    const firstRequestId = crypto.randomUUID();
    const first = await triggerSos(
      testEnv,
      started.session.id,
      firstRequestId,
      undefined,
      clock.value,
    );
    expect(first.sosCheckinCycle).toBe(1);
    await runDeadlineScheduler(testEnv, clock, () => provider);

    clock.value = new Date("2026-08-24T13:30:10.000Z");
    await checkIn(
      testEnv,
      started.session.id,
      { clientRequestId: crypto.randomUUID() },
      clock.value,
    );
    await runDeadlineScheduler(testEnv, clock, () => provider);
    const second = await triggerSos(
      testEnv,
      started.session.id,
      crypto.randomUUID(),
      undefined,
      clock.value,
    );
    expect(second.sosCheckinCycle).toBe(2);
    await runDeadlineScheduler(testEnv, clock, () => provider);

    const replay = await triggerSos(
      testEnv,
      started.session.id,
      firstRequestId,
      undefined,
      clock.value,
    );
    expect(replay.idempotentReplay).toBe(true);
    expect(replay.sosCheckinCycle).toBe(1);
    await runDeadlineScheduler(testEnv, clock, () => provider);
    expect(
      provider.messages.filter((message) => message.body.includes("SAILING SOS")),
    ).toHaveLength(2);
  });

  it("revives a cancelled resolution after the session is safe again", async () => {
    const startedAt = new Date("2026-08-24T13:40:00.000Z");
    await setHeartbeat(startedAt);
    const started = await startSession(testEnv, input(startedAt), startedAt);
    const clock = new FakeClock(new Date("2026-08-24T13:41:20.000Z"));
    const provider = new MockSmsProvider(true, () => clock.now());
    await runDeadlineScheduler(testEnv, clock, () => provider);
    await checkIn(
      testEnv,
      started.session.id,
      { clientRequestId: crypto.randomUUID() },
      clock.value,
    );
    await env.DB.prepare(
      `UPDATE alert_deliveries SET status = 'cancelled', last_error_code = 'stale_alert'
        WHERE sailing_session_id = ? AND alert_type = 'resolution'`,
    )
      .bind(started.session.id)
      .run();

    await runDeadlineScheduler(testEnv, clock, () => provider);
    expect(
      provider.messages.filter((message) => message.body.includes("SAILING ALERT RESOLVED")),
    ).toHaveLength(1);
  });

  it("records transient failures for bounded retry and keeps the heartbeat healthy", async () => {
    const startedAt = new Date("2026-08-24T14:00:00.000Z");
    await setHeartbeat(startedAt);
    await startSession(testEnv, input(startedAt), startedAt);
    const clock = new FakeClock(new Date("2026-08-24T14:01:20.000Z"));
    const transient: SmsProvider = {
      async send() {
        throw new SmsProviderError("temporary", "TWILIO_HTTP_503", "transient");
      },
    };
    const result = await runDeadlineScheduler(testEnv, clock, () => transient);
    expect(result.retried).toBe(1);
    const delivery = await env.DB.prepare(
      "SELECT status, attempt_count, last_error_code FROM alert_deliveries WHERE alert_type = 'missed'",
    ).first<{ status: string; attempt_count: number; last_error_code: string }>();
    expect(delivery).toMatchObject({
      status: "retry",
      attempt_count: 1,
      last_error_code: "TWILIO_HTTP_503",
    });
    const heartbeat = await env.DB.prepare(
      "SELECT value FROM system_health WHERE key = 'scheduler_last_success_at'",
    ).first<{ value: string }>();
    expect(heartbeat?.value).toBe(clock.value.toISOString());
  });

  it("reconciles ambiguous SMS outcomes before bounded retries and preserves a fallback chain", async () => {
    const startedAt = new Date("2026-08-24T14:30:00.000Z");
    await setHeartbeat(startedAt);
    await startSession(testEnv, input(startedAt), startedAt);
    const clock = new FakeClock(new Date("2026-08-24T14:31:20.000Z"));
    const attemptedBodies: string[] = [];
    const ambiguous: SmsProvider = {
      async send(message) {
        attemptedBodies.push(message.body);
        throw new SmsProviderError("unknown outcome", "TWILIO_AMBIGUOUS_NETWORK", "ambiguous");
      },
    };

    const first = await runDeadlineScheduler(testEnv, clock, () => ambiguous);
    expect(first.retried).toBe(1);
    expect(attemptedBodies).toHaveLength(1);
    await runDeadlineScheduler(testEnv, clock, () => ambiguous);
    expect(attemptedBodies).toHaveLength(1);

    clock.value = new Date("2026-08-24T14:33:20.000Z");
    const second = await runDeadlineScheduler(testEnv, clock, () => ambiguous);
    expect(second.retried).toBe(1);
    expect(attemptedBodies).toHaveLength(2);

    clock.value = new Date("2026-08-24T14:38:20.000Z");
    const third = await runDeadlineScheduler(testEnv, clock, () => ambiguous);
    expect(third.failed).toBe(1);
    expect(attemptedBodies).toHaveLength(3);
    const missed = await env.DB.prepare(
      `SELECT status, attempt_count, provider_message_id
         FROM alert_deliveries WHERE alert_type = 'missed'`,
    ).first<{ status: string; attempt_count: number; provider_message_id: string | null }>();
    expect(missed).toEqual({ status: "ambiguous", attempt_count: 3, provider_message_id: null });

    // The fallback delay begins only after this delivery's last reconciliation
    // attempt is exhausted, rather than at the original session grace deadline.
    await runDeadlineScheduler(testEnv, clock, () => ambiguous);
    expect(attemptedBodies).toHaveLength(3);
    clock.value = new Date("2026-08-24T14:39:19.999Z");
    await runDeadlineScheduler(testEnv, clock, () => ambiguous);
    expect(attemptedBodies).toHaveLength(3);
    clock.value = new Date("2026-08-24T14:39:20.000Z");
    await runDeadlineScheduler(testEnv, clock, () => ambiguous);
    expect(attemptedBodies).toHaveLength(4);
    expect(attemptedBodies[3]).toContain("SAILING ALERT STILL UNRESOLVED");
    const followup = await env.DB.prepare(
      `SELECT status, attempt_count FROM alert_deliveries WHERE alert_type = 'followup'`,
    ).first<{ status: string; attempt_count: number }>();
    expect(followup).toEqual({ status: "ambiguous", attempt_count: 1 });
    await runDeadlineScheduler(testEnv, clock, () => ambiguous);
    expect(attemptedBodies).toHaveLength(4);
  });

  it("sends one resolution when an ambiguous alert may have reached the contact", async () => {
    const startedAt = new Date("2026-08-24T14:45:00.000Z");
    await setHeartbeat(startedAt);
    const started = await startSession(testEnv, input(startedAt), startedAt);
    const clock = new FakeClock(new Date("2026-08-24T14:46:20.000Z"));
    const ambiguous: SmsProvider = {
      async send() {
        throw new SmsProviderError("unknown outcome", "TWILIO_AMBIGUOUS_NETWORK", "ambiguous");
      },
    };
    await runDeadlineScheduler(testEnv, clock, () => ambiguous);

    clock.value = new Date("2026-08-24T14:46:40.000Z");
    await checkIn(
      testEnv,
      started.session.id,
      { clientRequestId: crypto.randomUUID() },
      clock.value,
    );
    const resolutionProvider = new MockSmsProvider(true, () => clock.now());
    await runDeadlineScheduler(testEnv, clock, () => resolutionProvider);
    await runDeadlineScheduler(testEnv, clock, () => resolutionProvider);

    expect(resolutionProvider.messages).toHaveLength(1);
    expect(resolutionProvider.messages[0]?.body).toContain("SAILING ALERT RESOLVED");
    const resolutionCount = await env.DB.prepare(
      "SELECT COUNT(*) AS count FROM alert_deliveries WHERE alert_type = 'resolution'",
    ).first<{ count: number }>();
    expect(resolutionCount?.count).toBe(1);
  });

  it("does not retry a permanent destination/provider error indefinitely", async () => {
    const startedAt = new Date("2026-08-24T15:00:00.000Z");
    await setHeartbeat(startedAt);
    await startSession(testEnv, input(startedAt), startedAt);
    const clock = new FakeClock(new Date("2026-08-24T15:01:20.000Z"));
    const permanent: SmsProvider = {
      async send() {
        throw new SmsProviderError("invalid", "INVALID_PHONE", "permanent");
      },
    };
    await runDeadlineScheduler(testEnv, clock, () => permanent);
    await runDeadlineScheduler(testEnv, clock, () => permanent);
    const delivery = await env.DB.prepare(
      "SELECT status, attempt_count FROM alert_deliveries WHERE alert_type = 'missed'",
    ).first<{ status: string; attempt_count: number }>();
    expect(delivery).toEqual({ status: "permanent_failure", attempt_count: 1 });
  });

  it("never accepts a real-session SMS through a mock or console provider after config drift", async () => {
    const startedAt = new Date("2026-08-24T16:00:00.000Z");
    await setHeartbeat(startedAt);
    const realEnv = {
      ...testEnv,
      APP_ENV: "production",
      TEST_ONLY_ENVIRONMENT: "false",
      SMS_PROVIDER: "twilio",
      ALERTS_LIVE: "true",
      TWILIO_FROM_NUMBER: "+15005550006",
    } satisfies Env;
    const realInput: StartSessionInput = {
      ...input(startedAt),
      testMode: false,
      checkinIntervalSeconds: 600,
      graceSeconds: 180,
    };
    await startSession(realEnv, realInput, startedAt);

    const driftedEnv = { ...realEnv, SMS_PROVIDER: "console" } satisfies Env;
    const result = await runDeadlineScheduler(
      driftedEnv,
      new FakeClock(new Date("2026-08-24T16:13:00.000Z")),
    );
    expect(result.accepted).toBe(0);
    expect(result.failed).toBe(1);
    const delivery = await env.DB.prepare(
      "SELECT status, last_error_code FROM alert_deliveries WHERE alert_type = 'missed'",
    ).first<{ status: string; last_error_code: string }>();
    expect(delivery).toEqual({
      status: "permanent_failure",
      last_error_code: "REAL_SMS_PATH_NOT_LIVE",
    });
  });
});
