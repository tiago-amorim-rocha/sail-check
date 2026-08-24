import type { AlertState, SessionView } from "../types";
import { effectiveLocationInstant } from "./time";

function instant(value: string | null): number | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function isOlderNullableInstant(next: string | null, current: string | null): boolean {
  const currentValue = instant(current);
  if (currentValue === null) return false;
  const nextValue = instant(next);
  return nextValue === null || nextValue < currentValue;
}

const ALERT_PROGRESS: Record<AlertState, number> = {
  none: 0,
  missed: 1,
  resolved: 2,
  sos: 3,
};

/**
 * Reject an out-of-order representation of the same authoritative session.
 * Network responses may complete in any order, especially when foreground
 * location uploads overlap a check-in or a polling refresh.
 */
export function shouldAdoptSessionSnapshot(current: SessionView, next: SessionView): boolean {
  if (!next.id || next.id !== current.id) return false;
  if (current.status === "ended") return next.status === "ended";
  if (next.status === "ended") return true;

  if (next.checkinCycle !== current.checkinCycle) {
    return next.checkinCycle > current.checkinCycle;
  }

  if (isOlderNullableInstant(next.lastCheckinAt, current.lastCheckinAt)) return false;
  if (isOlderNullableInstant(next.lastClientContactAt, current.lastClientContactAt)) return false;
  if (isOlderNullableInstant(next.nextCheckinDueAt, current.nextCheckinDueAt)) return false;
  const currentLocationInstant = current.lastLocation
    ? effectiveLocationInstant(current.lastLocation)
    : null;
  const nextLocationInstant = next.lastLocation
    ? effectiveLocationInstant(next.lastLocation)
    : null;
  if (
    currentLocationInstant !== null &&
    (nextLocationInstant === null || nextLocationInstant < currentLocationInstant)
  ) {
    return false;
  }
  if (
    nextLocationInstant === currentLocationInstant &&
    isOlderNullableInstant(
      next.lastLocation?.receivedAt ?? null,
      current.lastLocation?.receivedAt ?? null,
    )
  ) {
    return false;
  }

  return ALERT_PROGRESS[next.alertState] >= ALERT_PROGRESS[current.alertState];
}

/**
 * Determine whether an authoritative refresh proves that some check-in reset
 * the server timer after a response was lost. It deliberately does not claim
 * which device produced the check-in; the UI describes this as a newer
 * server-confirmed check-in rather than attributing it to the interrupted tap.
 */
export function confirmsNewerServerCheckin(
  beforeRequest: SessionView,
  refreshed: SessionView,
): boolean {
  if (
    !refreshed.id ||
    refreshed.id !== beforeRequest.id ||
    refreshed.status !== "active" ||
    refreshed.checkinCycle <= beforeRequest.checkinCycle
  ) {
    return false;
  }
  const confirmedAt = instant(refreshed.lastCheckinAt);
  const nextDueAt = instant(refreshed.nextCheckinDueAt);
  return confirmedAt !== null && nextDueAt !== null && nextDueAt > confirmedAt;
}
