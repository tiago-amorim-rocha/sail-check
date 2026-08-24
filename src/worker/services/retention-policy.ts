import { DEFAULTS } from "../../shared/constants";
import type { Env } from "../env";

export type RetentionPolicy = {
  completedLocationDays: number;
  alertAuditDays: number;
  publicLinkHours: number;
  valid: boolean;
};

function boundedInteger(
  configured: string | undefined,
  fallback: number,
  minimum: number,
  maximum: number,
): { value: number; valid: boolean } {
  if (configured === undefined || configured.trim() === "") {
    return { value: fallback, valid: true };
  }
  const parsed = Number(configured);
  const valid = Number.isInteger(parsed) && parsed >= minimum && parsed <= maximum;
  return { value: valid ? parsed : fallback, valid };
}

export function retentionPolicy(env: Env): RetentionPolicy {
  const completed = boundedInteger(
    env.COMPLETED_LOCATION_RETENTION_DAYS,
    DEFAULTS.completedLocationRetentionDays,
    1,
    365,
  );
  const audit = boundedInteger(
    env.ALERT_AUDIT_RETENTION_DAYS,
    DEFAULTS.alertAuditRetentionDays,
    1,
    3_650,
  );
  const publicLink = boundedInteger(
    env.PUBLIC_LINK_RETENTION_HOURS,
    DEFAULTS.publicLinkRetentionHours,
    1,
    720,
  );
  return {
    completedLocationDays: completed.value,
    alertAuditDays: audit.value,
    publicLinkHours: publicLink.value,
    valid: completed.valid && audit.valid && publicLink.valid && audit.value >= completed.value,
  };
}
