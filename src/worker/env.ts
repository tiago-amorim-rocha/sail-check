export interface Env {
  DB: D1Database;
  ASSETS?: Fetcher;
  APP_ENV?: string;
  APP_ORIGIN: string;
  APP_VERSION?: string;
  OWNER_DISPLAY_NAME?: string;
  HOME_PORT?: string;
  DEFAULT_ROUTE_NOTE?: string;
  OWNER_BOOTSTRAP_SECRET: string;
  TOKEN_HASH_SECRET: string;
  EMERGENCY_CONTACT_NAME?: string;
  EMERGENCY_CONTACT_PHONE_E164?: string;
  EMERGENCY_CONTACT_CHANNELS?: string;
  OWNER_PHONE_E164?: string;
  MARITIME_RESCUE_PHONE?: string;
  GENERAL_EMERGENCY_PHONE?: string;
  ALERTS_LIVE?: string;
  TEST_ONLY_ENVIRONMENT?: string;
  ALLOW_SCHEDULED_TIME_OVERRIDE?: string;
  SMS_PROVIDER?: string;
  TEST_SMS_ALLOWLIST?: string;
  TWILIO_ACCOUNT_SID?: string;
  TWILIO_AUTH_TOKEN?: string;
  TWILIO_API_KEY_SID?: string;
  TWILIO_API_KEY_SECRET?: string;
  TWILIO_FROM_NUMBER?: string;
  VAPID_PUBLIC_KEY?: string;
  VAPID_PRIVATE_KEY?: string;
  VAPID_SUBJECT?: string;
  PUSH_PROVIDER?: string;
  CONTACT_PUSH_LIVE?: string;
  CONTACT_PUSH_TEST_MAX_AGE_DAYS?: string;
  COMPLETED_LOCATION_RETENTION_DAYS?: string;
  ALERT_AUDIT_RETENTION_DAYS?: string;
  PUBLIC_LINK_RETENTION_HOURS?: string;
}

export type AppVariables = {
  deviceSessionId: string;
  csrfToken: string;
  contactDeviceSessionId: string;
  contactCsrfToken: string;
};

export type AppBindings = { Bindings: Env; Variables: AppVariables };

export function isProduction(env: Env): boolean {
  return env.APP_ENV === "production";
}
