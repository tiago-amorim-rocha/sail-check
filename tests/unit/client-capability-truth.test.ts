import { describe, expect, it } from "vitest";
import {
  acceptedSmsTestTimestamp,
  ownerPushPermissionPresentation,
} from "../../src/client/lib/capability-truth";

describe("safety capability presentation", () => {
  it("never presents notification permission alone as verified or green", () => {
    expect(ownerPushPermissionPresentation("granted")).toEqual({
      value: "Permission granted — registration unverified",
      detail:
        "Permission alone does not prove that this device still has a current VAPID subscription registered with the server.",
      tone: "warning",
    });
    expect(ownerPushPermissionPresentation("denied").tone).toBe("danger");
  });

  it("requires a canonical server acceptance timestamp before claiming an SMS test was accepted", () => {
    expect(acceptedSmsTestTimestamp({ acceptedAt: "2026-08-24T10:00:00.000Z" })).toBe(
      "2026-08-24T10:00:00.000Z",
    );
    expect(acceptedSmsTestTimestamp({})).toBeNull();
    expect(acceptedSmsTestTimestamp({ acceptedAt: "yesterday" })).toBeNull();
    expect(acceptedSmsTestTimestamp({ acceptedAt: "2026-08-24T10:00:00Z" })).toBeNull();
  });
});
