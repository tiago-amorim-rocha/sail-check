import { describe, expect, it } from "vitest";
import { TEST_SMS_PREFIX } from "../../src/shared/constants";
import type { LocationView } from "../../src/shared/types/api";
import {
  followupSms,
  formatHelsinkiTime,
  missedSms,
  resolutionSms,
  sosSms,
  testSms,
} from "../../src/worker/alerts/messages";
import {
  MockSmsProvider,
  SmsProviderError,
  classifyProviderError,
  createSmsProvider,
} from "../../src/worker/alerts/sms-provider";
import type { SessionRow } from "../../src/worker/db/sessions";
import type { Env } from "../../src/worker/env";

const session: SessionRow = {
  id: "session",
  status: "active",
  mode: "test",
  contact_channels: "sms",
  contact_sms_recipient: "+358401234567",
  alert_state: "missed",
  boat_name: "Koopa Troopa",
  boat_model: "My Helmsman 20",
  home_port: "NJK Koivusaari, Helsinki",
  route_note: "Near shore",
  started_at: "2026-08-24T09:00:00.000Z",
  expected_return_at: "2026-08-24T11:00:00.000Z",
  ended_at: null,
  checkin_interval_seconds: 1200,
  reminder_lead_seconds: 300,
  grace_seconds: 300,
  followup_seconds: 600,
  checkin_cycle: 1,
  last_checkin_at: "2026-08-24T09:20:00.000Z",
  next_checkin_due_at: "2026-08-24T09:40:00.000Z",
  last_client_contact_at: "2026-08-24T09:20:00.000Z",
  last_location_at: "2026-08-24T09:20:00.000Z",
  first_alert_sent_at: "2026-08-24T09:45:00.000Z",
  followup_alert_sent_at: null,
  resolved_at: null,
  public_token_selector: "selector",
  public_token_hash: "hash",
  public_token_version: 1,
  public_token_expires_at: "2026-08-25T09:00:00.000Z",
  foreground_location_enabled: 1,
  keep_awake: 0,
  sos_request_id: null,
  contact_notified_at: "2026-08-24T09:45:00.000Z",
  created_at: "2026-08-24T09:00:00.000Z",
  updated_at: "2026-08-24T09:45:00.000Z",
};

const location: LocationView = {
  id: "location",
  source: "checkin",
  capturedAt: "2026-08-24T09:20:00.000Z",
  receivedAt: "2026-08-24T09:20:01.000Z",
  latitude: 60.16,
  longitude: 24.87,
  accuracyM: 18.4,
  altitudeM: null,
  speedMps: null,
  headingDeg: null,
};

describe("SMS safety wording", () => {
  it("includes last-transmitted caveat and status link in missed SMS", () => {
    const body = missedSms({
      ownerName: "Tiago",
      session,
      location,
      publicUrl: "https://example.test/s/token",
      maritimePhone: "+3582941000",
      emergencyPhone: "112",
    });
    expect(body).toContain("SAILING CHECK-IN MISSED");
    expect(body).toContain("last successfully transmitted position");
    expect(body).toContain("Location accuracy: 18 m");
    expect(body).toContain("https://example.test/s/token");
  });

  it("builds follow-up, resolution, and SOS variants", () => {
    expect(
      followupSms({
        ownerName: "Tiago",
        session,
        location,
        publicUrl: "https://x/s/t",
        now: new Date("2026-08-24T09:55:00Z"),
      }),
    ).toContain("Alert age: 10 minutes");
    expect(resolutionSms("Tiago", "2026-08-24T09:57:00Z")).toContain("server-confirmed time");
    expect(sosSms({ ownerName: "Tiago", session, location, publicUrl: "https://x/s/t" })).toContain(
      "does not automatically contact emergency services",
    );
  });

  it("uses the missed threshold for fallback follow-up age when first acceptance is unknown", () => {
    expect(
      followupSms({
        ownerName: "Tiago",
        session: { ...session, first_alert_sent_at: null },
        location,
        publicUrl: "https://x/s/t",
        now: new Date("2026-08-24T10:00:00Z"),
      }),
    ).toContain("Alert age: 15 minutes");
  });

  it("marks every test unmistakably", async () => {
    expect(testSms("Tiago").startsWith(TEST_SMS_PREFIX)).toBe(true);
    const provider = new MockSmsProvider();
    await provider.send({ to: "+358401234567", body: "ordinary text", idempotencyKey: "test" });
    expect(provider.messages[0]?.body.startsWith(TEST_SMS_PREFIX)).toBe(true);
  });

  it("formats in Europe/Helsinki", () => {
    expect(formatHelsinkiTime("2026-01-10T10:00:00Z")).toBe("12:00");
    expect(formatHelsinkiTime("2026-07-10T10:00:00Z")).toBe("13:00");
  });

  it("preserves explicit provider error classification", () => {
    const error = new SmsProviderError("rate", "TWILIO_HTTP_429", "transient");
    expect(classifyProviderError(error)).toBe(error);
    expect(classifyProviderError(new Error("secret detail"))).toMatchObject({
      code: "PROVIDER_UNKNOWN",
      kind: "transient",
    });
  });

  it("fails a real-session SMS closed when the live Twilio path drifts", async () => {
    const provider = createSmsProvider(
      {
        APP_ENV: "production",
        APP_ORIGIN: "https://sailcheck.example.test",
        ALERTS_LIVE: "true",
        SMS_PROVIDER: "console",
      } as Env,
      false,
    );
    await expect(
      provider.send({
        to: "+358401234567",
        body: "SAILING CHECK-IN MISSED",
        idempotencyKey: "real-cycle",
      }),
    ).rejects.toMatchObject({ code: "REAL_SMS_PATH_NOT_LIVE", kind: "permanent" });
  });
});
