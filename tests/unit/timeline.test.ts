import { describe, expect, it } from "vitest";
import { scheduledProcessingTime } from "../../src/worker/services/clock";
import {
  calculateCycleTimeline,
  estimateServerOffsetMs,
  locationAgeSeconds,
  nextCycle,
  retentionCutoffs,
  timelinePhase,
} from "../../src/worker/scheduler/timeline";

describe("server-owned cycle timeline", () => {
  const start = new Date("2026-08-24T10:00:00.000Z");
  const timeline = calculateCycleTimeline(start, 1_200, 300, 300, 600);

  it("calculates reminder, deadline, grace, and follow-up instants", () => {
    expect(timeline).toEqual({
      acceptedAt: "2026-08-24T10:00:00.000Z",
      reminderAt: "2026-08-24T10:15:00.000Z",
      deadlineAt: "2026-08-24T10:20:00.000Z",
      firstAlertAt: "2026-08-24T10:25:00.000Z",
      followupAt: "2026-08-24T10:35:00.000Z",
    });
  });

  it("changes phase exactly at each server instant", () => {
    expect(timelinePhase(timeline, new Date("2026-08-24T10:14:59.999Z"))).toBe("before_reminder");
    expect(timelinePhase(timeline, new Date(timeline.reminderAt))).toBe("reminder");
    expect(timelinePhase(timeline, new Date(timeline.deadlineAt))).toBe("due");
    expect(timelinePhase(timeline, new Date(timeline.firstAlertAt))).toBe("missed");
    expect(timelinePhase(timeline, new Date(timeline.followupAt))).toBe("followup");
  });

  it("increments cycles monotonically", () => {
    expect(nextCycle(1)).toBe(2);
    expect(nextCycle(41)).toBe(42);
    expect(() => nextCycle(0)).toThrow(RangeError);
  });

  it("estimates clock offset using the request midpoint", () => {
    expect(estimateServerOffsetMs(1_000, 1_200, new Date(1_600).toISOString())).toBe(500);
  });

  it("never displays a negative location age", () => {
    expect(
      locationAgeSeconds("2026-08-24T10:00:00.000Z", new Date("2026-08-24T10:01:05.900Z")),
    ).toBe(65);
    expect(
      locationAgeSeconds("2026-08-24T10:02:00.000Z", new Date("2026-08-24T10:01:00.000Z")),
    ).toBe(0);
  });

  it("uses separate retention windows", () => {
    expect(retentionCutoffs(start, 30, 90)).toEqual({
      completedLocationsBefore: "2026-07-25T10:00:00.000Z",
      alertAuditBefore: "2026-05-26T10:00:00.000Z",
    });
    expect(() => retentionCutoffs(start, 0, 90)).toThrow(RangeError);
    expect(() => retentionCutoffs(start, 90, 30)).toThrow(RangeError);
  });

  it("uses actual server time for delayed production Cron delivery", () => {
    const scheduled = Date.parse("2026-08-24T10:00:00.000Z");
    const actual = new Date("2026-08-24T10:03:17.000Z");
    expect(scheduledProcessingTime(scheduled, "production", "true", actual)).toBe(actual);
    expect(scheduledProcessingTime(scheduled, "development", "true", actual).toISOString()).toBe(
      "2026-08-24T10:00:00.000Z",
    );
    expect(scheduledProcessingTime(scheduled, "development", "false", actual)).toBe(actual);
  });
});
