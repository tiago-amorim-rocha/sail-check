export interface Clock {
  now(): Date;
}

export const systemClock: Clock = {
  now: () => new Date(),
};

export function scheduledProcessingTime(
  scheduledTime: number,
  appEnvironment: string | undefined,
  allowOverride: string | undefined,
  actualNow = new Date(),
): Date {
  if (appEnvironment !== "production" && allowOverride === "true") {
    const scheduled = new Date(scheduledTime);
    if (Number.isFinite(scheduled.getTime())) return scheduled;
  }
  return actualNow;
}

export function addSeconds(instant: Date, seconds: number): Date {
  return new Date(instant.getTime() + seconds * 1_000);
}

export function isFresh(timestamp: string | null, now: Date, maxAgeSeconds: number): boolean {
  if (!timestamp) return false;
  const value = Date.parse(timestamp);
  return (
    Number.isFinite(value) &&
    now.getTime() - value >= 0 &&
    now.getTime() - value < maxAgeSeconds * 1_000
  );
}
