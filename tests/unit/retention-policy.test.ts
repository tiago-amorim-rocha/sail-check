import { describe, expect, it } from "vitest";
import type { Env } from "../../src/worker/env";
import { retentionPolicy } from "../../src/worker/services/retention-policy";

describe("runtime retention policy", () => {
  it("accepts the documented defaults", () => {
    expect(retentionPolicy({} as Env)).toEqual({
      completedLocationDays: 30,
      alertAuditDays: 90,
      publicLinkHours: 24,
      valid: true,
    });
  });

  it("fails closed for zero, excessive, or internally inconsistent values", () => {
    expect(retentionPolicy({ COMPLETED_LOCATION_RETENTION_DAYS: "0" } as Env).valid).toBe(false);
    expect(retentionPolicy({ PUBLIC_LINK_RETENTION_HOURS: "9999" } as Env).valid).toBe(false);
    expect(
      retentionPolicy({
        COMPLETED_LOCATION_RETENTION_DAYS: "90",
        ALERT_AUDIT_RETENTION_DAYS: "30",
      } as Env).valid,
    ).toBe(false);
  });
});
