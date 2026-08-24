import { describe, expect, it } from "vitest";
import {
  MAX_QUEUED_LOCATION_AGE_MS,
  shouldRetainQueuedLocation,
  type QueuedLocation,
} from "../../src/client/lib/idb";

function point(overrides: Partial<QueuedLocation> = {}): QueuedLocation {
  return {
    id: "point-1",
    sessionId: "session-1",
    queuedAt: "2026-08-24T10:00:00.000Z",
    location: {
      clientPointId: "3f856db5-cbca-4c50-a625-6f25dc147afb",
      latitude: 60.1,
      longitude: 24.8,
      accuracyM: 20,
      capturedAt: "2026-08-24T10:00:00.000Z",
    },
    ...overrides,
  };
}

describe("offline location queue retention", () => {
  const now = Date.parse("2026-08-24T11:00:00.000Z");

  it("keeps only recent points for the server-confirmed active session", () => {
    expect(shouldRetainQueuedLocation(point(), "session-1", now)).toBe(true);
    expect(shouldRetainQueuedLocation(point(), "session-2", now)).toBe(false);
    expect(shouldRetainQueuedLocation(point(), null, now)).toBe(false);
  });

  it("drops invalid, future, and 24-hour-old queue entries even before authentication", () => {
    expect(
      shouldRetainQueuedLocation(
        point({ queuedAt: new Date(now - MAX_QUEUED_LOCATION_AGE_MS).toISOString() }),
        undefined,
        now,
      ),
    ).toBe(false);
    expect(
      shouldRetainQueuedLocation(
        point({ queuedAt: new Date(now + 1).toISOString() }),
        undefined,
        now,
      ),
    ).toBe(false);
    expect(shouldRetainQueuedLocation(point({ queuedAt: "invalid" }), undefined, now)).toBe(false);
  });
});
