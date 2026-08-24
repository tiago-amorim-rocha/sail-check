import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { StartSessionInput } from "../../src/shared/schemas/api";
import type { Env } from "../../src/worker/env";
import { MockPushProvider } from "../../src/worker/push/provider";
import { runDeadlineScheduler } from "../../src/worker/scheduler/engine";
import type { Clock } from "../../src/worker/services/clock";
import { startSession } from "../../src/worker/services/sessions";

const baseEnv = env as unknown as Env;

class FakeClock implements Clock {
  constructor(public value: Date) {}
  now(): Date {
    return this.value;
  }
}

async function seedHeartbeatAndContact(now: Date): Promise<{
  deviceId: string;
  subscriptionId: string;
}> {
  const deviceId = crypto.randomUUID();
  const subscriptionId = crypto.randomUUID();
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO system_health(key, value, updated_at)
       VALUES ('scheduler_last_success_at', ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    ).bind(now.toISOString(), now.toISOString()),
    env.DB.prepare(
      `INSERT INTO contact_device_sessions(
         id, pairing_token_id, token_hash, device_label, created_at, expires_at, last_seen_at
       ) VALUES (?, NULL, ?, 'Wife iPhone', ?, ?, ?)`,
    ).bind(
      deviceId,
      `hash-${deviceId}`,
      now.toISOString(),
      new Date(now.getTime() + 180 * 86_400_000).toISOString(),
      now.toISOString(),
    ),
    env.DB.prepare(
      `INSERT INTO contact_push_subscriptions(
         id, contact_device_session_id, endpoint, p256dh, auth_secret, created_at
       ) VALUES (?, ?, ?, 'test-key', 'test-auth', ?)`,
    ).bind(
      subscriptionId,
      deviceId,
      `https://push.example.test/${subscriptionId}`,
      now.toISOString(),
    ),
  ]);
  return { deviceId, subscriptionId };
}

function testInput(now: Date): StartSessionInput {
  return {
    boatName: "Koopa Troopa",
    boatModel: "My Helmsman 20",
    homePort: "NJK Koivusaari, Helsinki",
    routeNote: "Snapshot test",
    expectedReturnAt: new Date(now.getTime() + 60 * 60_000).toISOString(),
    checkinIntervalSeconds: 60,
    graceSeconds: 20,
    foregroundLocationEnabled: false,
    keepAwake: false,
    testMode: true,
    notifyContactAtStart: false,
    acknowledgedWarnings: ["GPS_UNAVAILABLE", "PUSH_UNAVAILABLE"],
  };
}

function pushOnlyEnv(db: D1Database = env.DB): Env {
  return {
    ...baseEnv,
    DB: db,
    EMERGENCY_CONTACT_CHANNELS: "push",
    PUSH_PROVIDER: "mock",
  };
}

describe("session emergency-contact push snapshots", () => {
  it("keeps an explicitly selected push recipient through later auth expiry", async () => {
    const startedAt = new Date("2026-08-24T17:00:00.000Z");
    const contact = await seedHeartbeatAndContact(startedAt);
    const session = await startSession(pushOnlyEnv(), testInput(startedAt), startedAt);
    expect(session.session.contactPushRecipientCount).toBe(1);

    await env.DB.prepare(`UPDATE contact_device_sessions SET expires_at = ? WHERE id = ?`)
      .bind(new Date(startedAt.getTime() + 1_000).toISOString(), contact.deviceId)
      .run();
    const clock = new FakeClock(new Date(startedAt.getTime() + 80_000));
    const push = new MockPushProvider(() => clock.now());
    await runDeadlineScheduler(pushOnlyEnv(), clock, undefined, push);

    expect(push.messages).toHaveLength(1);
    expect(push.messages[0]?.title).toContain("TEST ONLY");
    expect(push.messages[0]?.title).toContain("missed");
    const delivery = await env.DB.prepare(
      `SELECT recipient_key, status FROM alert_deliveries
        WHERE sailing_session_id = ? AND alert_type = 'missed' AND channel = 'push'`,
    )
      .bind(session.session.id)
      .first<{ recipient_key: string; status: string }>();
    expect(delivery).toEqual({ recipient_key: contact.subscriptionId, status: "accepted" });
  });

  it("atomically refuses start when the last push recipient is revoked after preflight", async () => {
    const startedAt = new Date("2026-08-24T18:00:00.000Z");
    const contact = await seedHeartbeatAndContact(startedAt);
    const realDb = env.DB;
    let intercepted = false;
    const raceDb = new Proxy(realDb, {
      get(target, property, receiver) {
        if (property === "batch") {
          return async (statements: D1PreparedStatement[]) => {
            if (!intercepted) {
              intercepted = true;
              await realDb
                .prepare("UPDATE contact_push_subscriptions SET revoked_at = ? WHERE id = ?")
                .bind(startedAt.toISOString(), contact.subscriptionId)
                .run();
            }
            return realDb.batch(statements);
          };
        }
        const value = Reflect.get(target, property, receiver) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as unknown as D1Database;

    await expect(
      startSession(pushOnlyEnv(raceDb), testInput(startedAt), startedAt),
    ).rejects.toMatchObject({ code: "CONTACT_PUSH_READINESS_CHANGED" });
    expect(intercepted).toBe(true);
    expect(
      await env.DB.prepare("SELECT id FROM sailing_sessions WHERE status = 'active'").first(),
    ).toBeNull();
    expect(
      await env.DB.prepare("SELECT * FROM sailing_session_contact_push_recipients").first(),
    ).toBeNull();
  });
});
