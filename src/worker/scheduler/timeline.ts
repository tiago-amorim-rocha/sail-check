export type CycleTimeline = {
  acceptedAt: string;
  reminderAt: string;
  deadlineAt: string;
  firstAlertAt: string;
  followupAt: string;
};

export function calculateCycleTimeline(
  acceptedAt: Date,
  checkinIntervalSeconds: number,
  reminderLeadSeconds: number,
  graceSeconds: number,
  followupSeconds: number,
): CycleTimeline {
  const deadline = acceptedAt.getTime() + checkinIntervalSeconds * 1_000;
  const firstAlert = deadline + graceSeconds * 1_000;
  return {
    acceptedAt: acceptedAt.toISOString(),
    reminderAt: new Date(deadline - reminderLeadSeconds * 1_000).toISOString(),
    deadlineAt: new Date(deadline).toISOString(),
    firstAlertAt: new Date(firstAlert).toISOString(),
    followupAt: new Date(firstAlert + followupSeconds * 1_000).toISOString(),
  };
}

export type TimelinePhase = "before_reminder" | "reminder" | "due" | "missed" | "followup";

export function timelinePhase(timeline: CycleTimeline, now: Date): TimelinePhase {
  const value = now.getTime();
  if (value < Date.parse(timeline.reminderAt)) return "before_reminder";
  if (value < Date.parse(timeline.deadlineAt)) return "reminder";
  if (value < Date.parse(timeline.firstAlertAt)) return "due";
  if (value < Date.parse(timeline.followupAt)) return "missed";
  return "followup";
}

export function nextCycle(currentCycle: number): number {
  if (!Number.isSafeInteger(currentCycle) || currentCycle < 1) {
    throw new RangeError("A check-in cycle must be a positive safe integer.");
  }
  return currentCycle + 1;
}

export function estimateServerOffsetMs(
  requestStartedMs: number,
  responseEndedMs: number,
  serverTime: string,
): number {
  const midpoint = requestStartedMs + (responseEndedMs - requestStartedMs) / 2;
  return Date.parse(serverTime) - midpoint;
}

export function locationAgeSeconds(receivedAt: string, now: Date): number {
  return Math.max(0, Math.floor((now.getTime() - Date.parse(receivedAt)) / 1_000));
}

export function retentionCutoffs(
  now: Date,
  completedLocationDays: number,
  alertAuditDays: number,
): { completedLocationsBefore: string; alertAuditBefore: string } {
  if (
    !Number.isInteger(completedLocationDays) ||
    completedLocationDays < 1 ||
    !Number.isInteger(alertAuditDays) ||
    alertAuditDays < completedLocationDays
  ) {
    throw new RangeError("Retention days must be positive integers and audit must not be shorter.");
  }
  return {
    completedLocationsBefore: new Date(
      now.getTime() - completedLocationDays * 86_400_000,
    ).toISOString(),
    alertAuditBefore: new Date(now.getTime() - alertAuditDays * 86_400_000).toISOString(),
  };
}
