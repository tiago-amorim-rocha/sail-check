import "cloudflare:test";

declare global {
  namespace Cloudflare {
    interface Env {
      DB: D1Database;
      TEST_MIGRATIONS: D1Migration[];
      APP_ENV: string;
      APP_ORIGIN: string;
      APP_VERSION: string;
      OWNER_BOOTSTRAP_SECRET: string;
      TOKEN_HASH_SECRET: string;
      EMERGENCY_CONTACT_NAME: string;
      EMERGENCY_CONTACT_PHONE_E164: string;
      EMERGENCY_CONTACT_CHANNELS?: string;
      OWNER_PHONE_E164: string;
      SMS_PROVIDER: string;
      ALERTS_LIVE: string;
      PUSH_PROVIDER: string;
      CONTACT_PUSH_LIVE?: string;
      CONTACT_PUSH_TEST_MAX_AGE_DAYS?: string;
      TEST_ONLY_ENVIRONMENT: string;
      ALLOW_SCHEDULED_TIME_OVERRIDE: string;
      TEST_SMS_ALLOWLIST: string;
    }
  }
}
