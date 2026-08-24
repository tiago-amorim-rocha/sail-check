import type { Env } from "../env";

const DEFAULT_TEST_MAX_AGE_DAYS = 30;
const MAX_TEST_MAX_AGE_DAYS = 365;

export type ContactPushTestAgePolicy = {
  days: number;
  valid: boolean;
};

export function contactPushTestAgePolicy(env: Env): ContactPushTestAgePolicy {
  const configured = env.CONTACT_PUSH_TEST_MAX_AGE_DAYS;
  if (configured === undefined || configured.trim() === "") {
    return { days: DEFAULT_TEST_MAX_AGE_DAYS, valid: true };
  }
  const parsed = Number(configured);
  const valid = Number.isInteger(parsed) && parsed >= 1 && parsed <= MAX_TEST_MAX_AGE_DAYS;
  return {
    days: valid ? parsed : DEFAULT_TEST_MAX_AGE_DAYS,
    valid,
  };
}
