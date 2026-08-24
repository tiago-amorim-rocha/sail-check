import { applyD1Migrations, env } from "cloudflare:test";
import { beforeEach } from "vitest";

beforeEach(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  await env.DB.batch([
    env.DB.prepare("DELETE FROM contact_push_test_deliveries"),
    env.DB.prepare("DELETE FROM contact_push_subscriptions"),
    env.DB.prepare("DELETE FROM contact_device_sessions"),
    env.DB.prepare("DELETE FROM contact_pairing_tokens"),
    env.DB.prepare("DELETE FROM alert_deliveries"),
    env.DB.prepare("DELETE FROM checkin_receipts"),
    env.DB.prepare("DELETE FROM sos_receipts"),
    env.DB.prepare("DELETE FROM locations"),
    env.DB.prepare("DELETE FROM push_subscriptions"),
    env.DB.prepare("DELETE FROM test_alert_requests"),
    env.DB.prepare("DELETE FROM sailing_sessions"),
    env.DB.prepare("DELETE FROM owner_device_sessions"),
    env.DB.prepare("DELETE FROM rate_limit_buckets"),
    env.DB.prepare("DELETE FROM system_health"),
    env.DB.prepare(
      "INSERT INTO system_health(key, value, updated_at) VALUES ('schema_version', '8', ?)",
    ).bind(new Date().toISOString()),
  ]);
});
