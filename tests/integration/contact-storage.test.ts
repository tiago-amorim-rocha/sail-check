import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";

const now = "2026-08-24T20:00:00.000Z";
const expires = "2026-08-24T20:15:00.000Z";

async function seedContactSubscription(): Promise<void> {
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO owner_device_sessions(
         id, token_hash, device_label, created_at, expires_at, last_seen_at
       ) VALUES ('owner-device', 'owner-hash', 'Owner iPhone', ?, '2027-01-01T00:00:00.000Z', ?)`,
    ).bind(now, now),
    env.DB.prepare(
      `INSERT INTO contact_pairing_tokens(
         id, token_hash, created_by_owner_device_session_id, created_at, expires_at
       ) VALUES ('pairing', 'pairing-hash', 'owner-device', ?, ?)`,
    ).bind(now, expires),
    env.DB.prepare(
      `INSERT INTO contact_device_sessions(
         id, pairing_token_id, token_hash, device_label, created_at, expires_at, last_seen_at
       ) VALUES (
         'contact-device', 'pairing', 'contact-session-hash', 'Contact iPhone', ?,
         '2027-01-01T00:00:00.000Z', ?
       )`,
    ).bind(now, now),
    env.DB.prepare(
      `INSERT INTO contact_push_subscriptions(
         id, contact_device_session_id, endpoint, p256dh, auth_secret, created_at
       ) VALUES (
         'contact-push', 'contact-device', 'https://push.example.test/contact',
         'public-key-material', 'auth-secret', ?
       )`,
    ).bind(now),
  ]);
}

describe("emergency-contact storage isolation", () => {
  it("enforces one device session per one-time pairing token", async () => {
    await seedContactSubscription();

    await expect(
      env.DB.prepare(
        `INSERT INTO contact_device_sessions(
           id, pairing_token_id, token_hash, device_label, created_at, expires_at, last_seen_at
         ) VALUES (
           'second-contact-device', 'pairing', 'second-contact-session-hash',
           'Second Contact iPhone', ?, '2027-01-01T00:00:00.000Z', ?
         )`,
      )
        .bind(now, now)
        .run(),
    ).rejects.toThrow();
  });

  it("keeps provider acceptance distinct from explicit contact confirmation", async () => {
    await seedContactSubscription();
    await env.DB.prepare(
      `INSERT INTO contact_push_test_deliveries(
       id, contact_push_subscription_id, requested_by_owner_device_session_id,
         client_request_id, provider_kind, vapid_public_key_hash,
         status, attempt_count, next_attempt_at, created_at, accepted_at
       ) VALUES ('delivery', 'contact-push', 'owner-device', ?, 'mock', NULL,
                 'accepted', 1, ?, ?, ?)`,
    )
      .bind(crypto.randomUUID(), now, now, now)
      .run();

    const accepted = await env.DB.prepare(
      "SELECT status, accepted_at, confirmed_at FROM contact_push_test_deliveries WHERE id = 'delivery'",
    ).first<{ status: string; accepted_at: string | null; confirmed_at: string | null }>();
    expect(accepted).toEqual({ status: "accepted", accepted_at: now, confirmed_at: null });

    await env.DB.prepare(
      `UPDATE contact_push_test_deliveries
          SET status = 'confirmed', confirmed_at = ?
        WHERE id = 'delivery' AND status = 'accepted'`,
    )
      .bind(now)
      .run();
    const confirmed = await env.DB.prepare(
      "SELECT status, confirmed_at FROM contact_push_test_deliveries WHERE id = 'delivery'",
    ).first<{ status: string; confirmed_at: string | null }>();
    expect(confirmed).toEqual({ status: "confirmed", confirmed_at: now });
  });
});
