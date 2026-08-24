import type { LocationView } from "../types";
import { effectiveLocationInstant, formatAge, formatDateTime } from "../lib/time";

export function LocationSummary({
  location,
  timeZone,
  now,
  prominent = false,
}: {
  location: LocationView | null;
  timeZone: string;
  now: number;
  prominent?: boolean;
}) {
  if (!location) {
    return (
      <div className={`location-summary ${prominent ? "location-summary--prominent" : ""}`}>
        <strong>No location received</strong>
        <span>The server has no successfully transmitted position for this session.</span>
      </div>
    );
  }

  const effectiveAt = effectiveLocationInstant(location);
  const conservativeAgeAt = effectiveAt === null ? null : new Date(effectiveAt).toISOString();

  return (
    <div className={`location-summary ${prominent ? "location-summary--prominent" : ""}`}>
      <span className="location-kicker">Last successfully transmitted position</span>
      <strong className="location-age">Location age: {formatAge(conservativeAgeAt, now)}</strong>
      <span>
        Device captured{" "}
        <time dateTime={location.capturedAt}>{formatDateTime(location.capturedAt, timeZone)}</time>
        {` · accuracy ±${Math.round(location.accuracyM)} m`}
      </span>
      <span>
        Server received{" "}
        <time dateTime={location.receivedAt}>{formatDateTime(location.receivedAt, timeZone)}</time>
      </span>
      <span className="coordinates">
        {location.latitude.toFixed(5)}, {location.longitude.toFixed(5)}
      </span>
    </div>
  );
}
