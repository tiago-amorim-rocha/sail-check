import { describe, expect, it } from "vitest";
import {
  confirmsNewerServerCheckin,
  shouldAdoptSessionSnapshot,
} from "../../src/client/lib/session-snapshot";
import type { SessionView } from "../../src/client/types";

function session(overrides: Partial<SessionView> = {}): SessionView {
  return {
    id: "session-1",
    status: "active",
    testMode: true,
    contactChannels: "sms",
    contactSmsRecipientMasked: "+•••••••567",
    contactPushRecipientCount: 0,
    boatName: "Koopa Troopa",
    boatModel: "My Helmsman 20",
    homePort: "NJK Koivusaari, Helsinki",
    routeNote: "",
    startedAt: "2026-08-24T10:00:00.000Z",
    expectedReturnAt: "2026-08-24T12:00:00.000Z",
    endedAt: null,
    checkinIntervalSeconds: 60,
    reminderLeadSeconds: 20,
    graceSeconds: 20,
    followupSeconds: 60,
    checkinCycle: 2,
    lastCheckinAt: "2026-08-24T10:01:00.000Z",
    nextCheckinDueAt: "2026-08-24T10:02:00.000Z",
    lastClientContactAt: "2026-08-24T10:01:00.000Z",
    alertState: "none",
    firstAlertSentAt: null,
    alertStartedAt: null,
    followupAlertSentAt: null,
    contactNotifiedAt: null,
    resolvedAt: null,
    foregroundLocationEnabled: false,
    keepAwake: false,
    schedulerHealthy: true,
    schedulerHeartbeatAt: "2026-08-24T10:01:00.000Z",
    lastLocation: null,
    ...overrides,
  };
}

describe("session response ordering", () => {
  it("rejects an older check-in cycle and accepts a newer cycle", () => {
    const current = session();
    expect(shouldAdoptSessionSnapshot(current, session({ checkinCycle: 1 }))).toBe(false);
    expect(shouldAdoptSessionSnapshot(current, session({ checkinCycle: 3 }))).toBe(true);
  });

  it("rejects a same-cycle response with an older deadline or location", () => {
    const current = session({
      lastLocation: {
        source: "checkin",
        latitude: 60,
        longitude: 24,
        accuracyM: 10,
        capturedAt: "2026-08-24T10:01:30.000Z",
        receivedAt: "2026-08-24T10:01:31.000Z",
      },
    });
    expect(
      shouldAdoptSessionSnapshot(
        current,
        session({ nextCheckinDueAt: "2026-08-24T10:01:30.000Z" }),
      ),
    ).toBe(false);
    expect(
      shouldAdoptSessionSnapshot(
        current,
        session({
          lastLocation: {
            source: "foreground_watch",
            latitude: 60,
            longitude: 24,
            accuracyM: 10,
            capturedAt: "2026-08-24T10:01:00.000Z",
            receivedAt: "2026-08-24T10:01:40.000Z",
          },
        }),
      ),
    ).toBe(false);
  });

  it("uses conservative location time when the phone clock is fast", () => {
    const current = session({
      lastLocation: {
        source: "foreground_watch",
        latitude: 60.1,
        longitude: 24.7,
        accuracyM: 20,
        capturedAt: "2026-08-24T10:06:00.000Z",
        receivedAt: "2026-08-24T10:01:00.000Z",
      },
    });
    const next = session({
      lastLocation: {
        source: "foreground_watch",
        latitude: 60.2,
        longitude: 24.8,
        accuracyM: 15,
        capturedAt: "2026-08-24T10:02:00.000Z",
        receivedAt: "2026-08-24T10:02:00.000Z",
      },
    });

    expect(shouldAdoptSessionSnapshot(current, next)).toBe(true);
  });

  it("does not regress an alert and never revives an ended session", () => {
    expect(
      shouldAdoptSessionSnapshot(
        session({ alertState: "missed" }),
        session({ alertState: "none" }),
      ),
    ).toBe(false);
    expect(
      shouldAdoptSessionSnapshot(
        session({ status: "ended", endedAt: "2026-08-24T10:03:00.000Z" }),
        session(),
      ),
    ).toBe(false);
  });

  it("recognises only a complete authoritative timer reset after a lost response", () => {
    const before = session({ checkinCycle: 2 });
    expect(
      confirmsNewerServerCheckin(
        before,
        session({
          checkinCycle: 3,
          lastCheckinAt: "2026-08-24T10:02:00.000Z",
          nextCheckinDueAt: "2026-08-24T10:03:00.000Z",
        }),
      ),
    ).toBe(true);
    expect(confirmsNewerServerCheckin(before, session())).toBe(false);
    expect(
      confirmsNewerServerCheckin(before, session({ checkinCycle: 3, nextCheckinDueAt: null })),
    ).toBe(false);
    expect(
      confirmsNewerServerCheckin(
        before,
        session({
          checkinCycle: 3,
          lastCheckinAt: "2026-08-24T10:04:00.000Z",
          nextCheckinDueAt: "2026-08-24T10:03:00.000Z",
        }),
      ),
    ).toBe(false);
  });
});
