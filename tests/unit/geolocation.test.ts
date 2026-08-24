import { afterEach, describe, expect, it, vi } from "vitest";
import {
  getFreshLocation,
  isRecentLocation,
  normalizedPositionTimestamp,
  positionToLocation,
} from "../../src/client/lib/geolocation";

afterEach(() => {
  vi.unstubAllGlobals();
});

type TestPosition = {
  timestamp: number;
  coords: {
    latitude: number;
    longitude: number;
    accuracy: number;
    altitude: number | null;
    altitudeAccuracy: number | null;
    heading: number | null;
    speed: number | null;
    toJSON: () => Record<string, never>;
  };
  toJSON: () => Record<string, never>;
};

function position(timestamp: number): TestPosition {
  return {
    timestamp,
    coords: {
      latitude: 60.162,
      longitude: 24.878,
      accuracy: 18,
      altitude: null,
      altitudeAccuracy: null,
      heading: null,
      speed: null,
      toJSON: () => ({}),
    },
    toJSON: () => ({}),
  };
}

describe("geolocation capture-time integrity", () => {
  it("never fabricates a current timestamp for stale, future, or invalid positions", () => {
    const now = Date.parse("2026-08-24T10:00:00.000Z");
    expect(normalizedPositionTimestamp(now - 6 * 60_000, now)).toBeNull();
    expect(normalizedPositionTimestamp(now + 6 * 60_000, now)).toBeNull();
    expect(normalizedPositionTimestamp(Number.NaN, now)).toBeNull();
    expect(normalizedPositionTimestamp(now - 60_000, now)).toBe(now - 60_000);
  });

  it("drops a position whose device capture time cannot be trusted", () => {
    expect(positionToLocation(position(Date.now() - 6 * 60_000))).toBeNull();
    expect(positionToLocation(position(Date.now() + 6 * 60_000))).toBeNull();
  });

  it("drops impossible accuracy and omits anomalous optional sensor values", () => {
    const unusableAccuracy = position(Date.now());
    unusableAccuracy.coords.accuracy = 100_001;
    expect(positionToLocation(unusableAccuracy)).toBeNull();

    const anomalousOptionals = position(Date.now());
    anomalousOptionals.coords.altitude = 25_000;
    anomalousOptionals.coords.speed = -1;
    anomalousOptionals.coords.heading = 361;
    const normalized = positionToLocation(anomalousOptionals);
    expect(normalized).toMatchObject({
      latitude: 60.162,
      longitude: 24.878,
      accuracyM: 18,
    });
    expect(normalized).not.toHaveProperty("altitudeM");
    expect(normalized).not.toHaveProperty("speedMps");
    expect(normalized).not.toHaveProperty("headingDeg");
  });

  it("requires the start form to reacquire an old successful position", () => {
    const now = Date.parse("2026-08-24T10:00:00.000Z");
    const recent = {
      latitude: 60.162,
      longitude: 24.878,
      accuracyM: 18,
      capturedAt: new Date(now - 60_000).toISOString(),
    };
    expect(isRecentLocation(recent, now)).toBe(true);
    expect(
      isRecentLocation({ ...recent, capturedAt: new Date(now - 121_000).toISOString() }, now),
    ).toBe(false);
    expect(
      isRecentLocation({ ...recent, capturedAt: new Date(now + 31_000).toISOString() }, now),
    ).toBe(false);
  });

  it("turns a synchronous browser GPS exception into an explicit degraded result", async () => {
    vi.stubGlobal("navigator", {
      geolocation: {
        getCurrentPosition() {
          throw new DOMException("Blocked by policy", "SecurityError");
        },
      },
    });

    await expect(getFreshLocation()).resolves.toEqual({
      ok: false,
      reason: "unavailable",
      message: "The device could not start a GPS request.",
    });
  });
});
