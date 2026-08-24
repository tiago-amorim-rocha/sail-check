export const APP_NAME = "SailCheck";
export const TIME_ZONE = "Europe/Helsinki";

export const BOATS = [
  { name: "Koopa Troopa", model: "My Helmsman 20" },
  { name: "Luigi", model: "Birdie 24" },
] as const;

export const DEFAULTS = {
  ownerDisplayName: "Tiago",
  homePort: "NJK Koivusaari, Helsinki",
  routeNote: "Staying close to Helsinki shore",
  checkinIntervalSeconds: 20 * 60,
  reminderLeadSeconds: 5 * 60,
  graceSeconds: 5 * 60,
  followupSeconds: 10 * 60,
  locationUploadSeconds: 60,
  publicLinkRetentionHours: 24,
  completedLocationRetentionDays: 30,
  alertAuditRetentionDays: 90,
  schedulerHealthySeconds: 3 * 60,
} as const;

export const TEST_TIMINGS = {
  checkinIntervalSeconds: 60,
  reminderLeadSeconds: 20,
  graceSeconds: 20,
  followupSeconds: 60,
} as const;

export const DISCLAIMER =
  "SailCheck is a supplemental personal tool. It does not replace a lifejacket, float plan, VHF, PLB, suitable weather judgement, or proper seamanship; it does not guarantee rescue or automatically contact emergency services.";

export const TEST_SMS_PREFIX = "TEST ONLY — NO EMERGENCY";
