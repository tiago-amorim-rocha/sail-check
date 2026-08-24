import type { LocationInput } from "../types";

export type LocationFailureReason =
  | "unsupported"
  | "permission-denied"
  | "timeout"
  | "unavailable"
  | "invalid";

export type LocationAttempt =
  | { ok: true; location: LocationInput }
  | { ok: false; reason: LocationFailureReason; message: string };

type GeolocationPositionLike = {
  timestamp: number;
  coords: {
    latitude: number;
    longitude: number;
    accuracy: number;
    altitude: number | null;
    speed: number | null;
    heading: number | null;
  };
};

type GeolocationErrorLike = {
  code: number;
  PERMISSION_DENIED: number;
  TIMEOUT: number;
};

export const FRESH_LOCATION_OPTIONS = {
  enableHighAccuracy: true,
  maximumAge: 0,
  timeout: 10_000,
} as const;

export function normalizedPositionTimestamp(timestamp: number, now = Date.now()): number | null {
  const maximumSkewMs = 5 * 60_000;
  return Number.isFinite(timestamp) && Math.abs(timestamp - now) <= maximumSkewMs
    ? timestamp
    : null;
}

export function positionToLocation(position: GeolocationPositionLike): LocationInput | null {
  const { coords } = position;
  if (
    !Number.isFinite(coords.latitude) ||
    !Number.isFinite(coords.longitude) ||
    !Number.isFinite(coords.accuracy) ||
    coords.latitude < -90 ||
    coords.latitude > 90 ||
    coords.longitude < -180 ||
    coords.longitude > 180 ||
    coords.accuracy < 0 ||
    coords.accuracy > 100_000
  ) {
    return null;
  }

  const capturedTimestamp = normalizedPositionTimestamp(position.timestamp);
  if (capturedTimestamp === null) return null;
  return {
    clientPointId: crypto.randomUUID(),
    latitude: coords.latitude,
    longitude: coords.longitude,
    accuracyM: coords.accuracy,
    capturedAt: new Date(capturedTimestamp).toISOString(),
    ...(coords.altitude !== null &&
    Number.isFinite(coords.altitude) &&
    coords.altitude >= -1_000 &&
    coords.altitude <= 20_000
      ? { altitudeM: coords.altitude }
      : {}),
    ...(coords.speed !== null &&
    Number.isFinite(coords.speed) &&
    coords.speed >= 0 &&
    coords.speed <= 200
      ? { speedMps: coords.speed }
      : {}),
    ...(coords.heading !== null &&
    Number.isFinite(coords.heading) &&
    coords.heading >= 0 &&
    coords.heading <= 360
      ? { headingDeg: coords.heading }
      : {}),
  };
}

export function isRecentLocation(
  location: LocationInput,
  now = Date.now(),
  maximumAgeMs = 2 * 60_000,
): boolean {
  const capturedAt = Date.parse(location.capturedAt);
  return (
    Number.isFinite(capturedAt) && capturedAt <= now + 30_000 && capturedAt >= now - maximumAgeMs
  );
}

function failureFromError(error: GeolocationErrorLike): LocationAttempt {
  if (error.code === error.PERMISSION_DENIED) {
    return { ok: false, reason: "permission-denied", message: "Location permission is denied." };
  }
  if (error.code === error.TIMEOUT) {
    return {
      ok: false,
      reason: "timeout",
      message: "A fresh GPS position was not available in time.",
    };
  }
  return {
    ok: false,
    reason: "unavailable",
    message: "The device could not provide a GPS position.",
  };
}

export function getFreshLocation(): Promise<LocationAttempt> {
  const browserNavigator = navigator as typeof navigator & {
    geolocation?: {
      getCurrentPosition(
        success: (position: GeolocationPositionLike) => void,
        failure: (error: GeolocationErrorLike) => void,
        options: typeof FRESH_LOCATION_OPTIONS,
      ): void;
    };
  };
  const geolocation = browserNavigator.geolocation;
  if (!geolocation) {
    return Promise.resolve({
      ok: false,
      reason: "unsupported",
      message: "This browser does not provide location access.",
    });
  }

  return new Promise((resolve) => {
    try {
      geolocation.getCurrentPosition(
        (position) => {
          const location = positionToLocation(position);
          resolve(
            location
              ? { ok: true, location }
              : {
                  ok: false,
                  reason: "invalid",
                  message: "The device returned an invalid position.",
                },
          );
        },
        (error) => resolve(failureFromError(error)),
        FRESH_LOCATION_OPTIONS,
      );
    } catch {
      // Permissions Policy, an invalid browser implementation, or a platform
      // failure can throw before either callback runs. Treat that exactly like
      // an unavailable GPS fix so timestamp-only check-in remains possible.
      resolve({
        ok: false,
        reason: "unavailable",
        message: "The device could not start a GPS request.",
      });
    }
  });
}

export function distanceMetres(first: LocationInput, second: LocationInput): number {
  const radius = 6_371_000;
  const radians = (degrees: number) => (degrees * Math.PI) / 180;
  const lat1 = radians(first.latitude);
  const lat2 = radians(second.latitude);
  const deltaLat = radians(second.latitude - first.latitude);
  const deltaLon = radians(second.longitude - first.longitude);
  const haversine =
    Math.sin(deltaLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(deltaLon / 2) ** 2;
  return radius * 2 * Math.atan2(Math.sqrt(haversine), Math.sqrt(1 - haversine));
}
