const DEFAULT_ZONE = "Europe/Helsinki";

export function parseInstant(value: string | null | undefined): number | null {
  if (!value) return null;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? timestamp : null;
}

export function effectiveLocationInstant(location: {
  capturedAt: string;
  receivedAt: string;
}): number | null {
  const capturedAt = parseInstant(location.capturedAt);
  const receivedAt = parseInstant(location.receivedAt);
  if (capturedAt === null) return receivedAt;
  if (receivedAt === null) return capturedAt;
  return Math.min(capturedAt, receivedAt);
}

export function formatDateTime(
  value: string | null | undefined,
  timeZone = DEFAULT_ZONE,
  options: Intl.DateTimeFormatOptions = {},
): string {
  const timestamp = parseInstant(value);
  if (timestamp === null) return "Not yet";
  return new Intl.DateTimeFormat("en-FI", {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone,
    ...options,
  }).format(timestamp);
}

export function formatClock(value: string | null | undefined, timeZone = DEFAULT_ZONE): string {
  const timestamp = parseInstant(value);
  if (timestamp === null) return "—";
  return new Intl.DateTimeFormat("en-FI", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
    timeZone,
  }).format(timestamp);
}

export function formatDuration(seconds: number): string {
  const total = Math.max(0, Math.round(seconds));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  return hours > 0
    ? `${hours}:${String(minutes).padStart(2, "0")}:${String(secs).padStart(2, "0")}`
    : `${minutes}:${String(secs).padStart(2, "0")}`;
}

export function formatAge(value: string | null | undefined, nowMs = Date.now()): string {
  const timestamp = parseInstant(value);
  if (timestamp === null) return "No position received";
  const seconds = Math.max(0, Math.floor((nowMs - timestamp) / 1000));
  if (seconds < 10) return "just now";
  if (seconds < 60) return `${seconds} seconds ago`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? "" : "s"} ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} hour${hours === 1 ? "" : "s"} ago`;
  const days = Math.floor(hours / 24);
  return `${days} day${days === 1 ? "" : "s"} ago`;
}

type DateTimeParts = {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
};

function partsInZone(timestamp: number, timeZone: string): DateTimeParts | null {
  try {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    }).formatToParts(timestamp);
    const values = new Map(parts.map((part) => [part.type, part.value]));
    const result = {
      year: Number(values.get("year")),
      month: Number(values.get("month")),
      day: Number(values.get("day")),
      hour: Number(values.get("hour")),
      minute: Number(values.get("minute")),
      second: Number(values.get("second")),
    };
    return Object.values(result).every(Number.isFinite) ? result : null;
  } catch {
    return null;
  }
}

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

export function toDateTimeLocal(date: Date, timeZone = DEFAULT_ZONE): string {
  const parts = partsInZone(date.getTime(), timeZone);
  if (!parts) return "";
  return `${parts.year}-${pad(parts.month)}-${pad(parts.day)}T${pad(parts.hour)}:${pad(parts.minute)}`;
}

export function toIsoFromDateTimeLocal(value: string, timeZone = DEFAULT_ZONE): string | null {
  const match = value.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/);
  if (!match) return null;
  const desired: DateTimeParts = {
    year: Number(match[1]),
    month: Number(match[2]),
    day: Number(match[3]),
    hour: Number(match[4]),
    minute: Number(match[5]),
    second: 0,
  };
  const naiveUtc = Date.UTC(
    desired.year,
    desired.month - 1,
    desired.day,
    desired.hour,
    desired.minute,
  );
  if (!Number.isFinite(naiveUtc)) return null;

  let candidate = naiveUtc;
  for (let iteration = 0; iteration < 3; iteration += 1) {
    const actual = partsInZone(candidate, timeZone);
    if (!actual) return null;
    const representedAsUtc = Date.UTC(
      actual.year,
      actual.month - 1,
      actual.day,
      actual.hour,
      actual.minute,
      actual.second,
    );
    candidate = naiveUtc - (representedAsUtc - candidate);
  }

  const verified = partsInZone(candidate, timeZone);
  if (
    !verified ||
    verified.year !== desired.year ||
    verified.month !== desired.month ||
    verified.day !== desired.day ||
    verified.hour !== desired.hour ||
    verified.minute !== desired.minute
  ) {
    return null;
  }
  return new Date(candidate).toISOString();
}

let bestRoundTripMs = Number.POSITIVE_INFINITY;
let offsetMs = 0;

export function observeServerTime(
  serverTime: string,
  requestStartedAt: number,
  responseEndedAt: number,
): void {
  const parsed = Date.parse(serverTime);
  if (!Number.isFinite(parsed)) return;
  const roundTrip = Math.max(0, responseEndedAt - requestStartedAt);
  if (roundTrip <= bestRoundTripMs * 1.25) {
    offsetMs = parsed - (requestStartedAt + roundTrip / 2);
    bestRoundTripMs = Math.min(bestRoundTripMs, roundTrip);
  }
}

export function estimatedServerNow(clientNow = Date.now()): number {
  return clientNow + offsetMs;
}
