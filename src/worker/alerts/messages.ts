import { TEST_SMS_PREFIX, TIME_ZONE } from "../../shared/constants";
import type { LocationView } from "../../shared/types/api";
import type { SessionRow } from "../db/sessions";

const timeFormatter = new Intl.DateTimeFormat("en-GB", {
  timeZone: TIME_ZONE,
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

export function formatHelsinkiTime(value: string | null): string {
  return value ? timeFormatter.format(new Date(value)) : "not received";
}

function locationLines(location: LocationView | null): string[] {
  if (!location) return ["Last location received: not available"];
  return [
    `Last location captured: ${formatHelsinkiTime(location.capturedAt)}`,
    `Received by SailCheck: ${formatHelsinkiTime(location.receivedAt)}`,
    `Location accuracy: ${Math.round(location.accuracyM)} m`,
  ];
}

export function missedSms(input: {
  ownerName: string;
  session: SessionRow;
  location: LocationView | null;
  publicUrl: string;
  maritimePhone: string;
  emergencyPhone: string;
}): string {
  return [
    "SAILING CHECK-IN MISSED",
    `${input.ownerName} has not completed the expected sailing check-in.`,
    `Boat: ${input.session.boat_name}`,
    `Last successful check-in: ${formatHelsinkiTime(input.session.last_checkin_at)}`,
    ...locationLines(input.location),
    `Expected return: ${formatHelsinkiTime(input.session.expected_return_at)}`,
    "Open live status:",
    input.publicUrl,
    `First try calling ${input.ownerName}. The location is only the last successfully transmitted position. In a genuine emergency at sea in Finland, contact Maritime Search and Rescue (${input.maritimePhone}) or ${input.emergencyPhone}.`,
  ].join("\n");
}

export function followupSms(input: {
  ownerName: string;
  session: SessionRow;
  location: LocationView | null;
  publicUrl: string;
  now: Date;
}): string {
  const missedAt = input.session.next_checkin_due_at
    ? Date.parse(input.session.next_checkin_due_at) + input.session.grace_seconds * 1_000
    : Number.NaN;
  const alertStart = input.session.first_alert_sent_at
    ? Date.parse(input.session.first_alert_sent_at)
    : Number.isFinite(missedAt)
      ? missedAt
      : input.now.getTime();
  const age = Math.max(0, Math.floor((input.now.getTime() - alertStart) / 60_000));
  return [
    "SAILING ALERT STILL UNRESOLVED",
    `${input.ownerName} has still not checked in.`,
    `Alert age: ${age} minutes`,
    `Latest location captured: ${formatHelsinkiTime(input.location?.capturedAt ?? null)}`,
    "Open live status:",
    input.publicUrl,
  ].join("\n");
}

export function resolutionSms(ownerName: string, resolvedAt: string): string {
  return [
    "SAILING ALERT RESOLVED",
    `${ownerName} checked in or ended the session safely at ${formatHelsinkiTime(resolvedAt)}.`,
    "At that server-confirmed time, no further alert was active. Treat any later alert as a new incident.",
  ].join("\n");
}

export function sosSms(input: {
  ownerName: string;
  session: SessionRow;
  location: LocationView | null;
  publicUrl: string;
}): string {
  return [
    "SAILING SOS FROM SAILCHECK",
    `${input.ownerName} deliberately triggered an SOS alert.`,
    `Boat: ${input.session.boat_name}`,
    ...locationLines(input.location),
    "Open live status:",
    input.publicUrl,
    `Try calling ${input.ownerName}. This does not automatically contact emergency services; the location is only the last successfully transmitted position.`,
  ].join("\n");
}

export function startLinkSms(ownerName: string, session: SessionRow, publicUrl: string): string {
  return [
    "SAILING SESSION STARTED",
    `${ownerName} started a solo sail aboard ${session.boat_name}.`,
    `Expected return: ${formatHelsinkiTime(session.expected_return_at)}`,
    "Read-only status:",
    publicUrl,
  ].join("\n");
}

export function testSms(ownerName: string): string {
  return [
    TEST_SMS_PREFIX,
    `This is a SailCheck test requested by ${ownerName}.`,
    "No sailing emergency has been reported. Please confirm receipt with the sailor.",
  ].join("\n");
}
