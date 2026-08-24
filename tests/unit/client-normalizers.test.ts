import { describe, expect, it } from "vitest";
import {
  normalizeAuth,
  normalizeConfig,
  normalizeHealth,
  normalizePreflight,
  normalizePublicStatus,
  normalizeSession,
} from "../../src/client/lib/normalizers";

const baseSession = {
  id: "session-1",
  status: "active",
  mode: "test",
  alertState: "missed",
  boatName: "Koopa Troopa",
  startedAt: "2026-08-24T10:00:00.000Z",
  expectedReturnAt: "2026-08-24T12:00:00.000Z",
};

describe("untrusted API response normalization", () => {
  it("keeps session lifecycle separate from emergency alert state", () => {
    const session = normalizeSession(baseSession);
    expect(session.status).toBe("active");
    expect(session.alertState).toBe("missed");

    const publicStatus = normalizePublicStatus({
      state: "sos",
      session: baseSession,
      locations: [],
      emergencyNumbers: {},
    });
    expect(publicStatus.session.status).toBe("active");
    expect(publicStatus.session.alertState).toBe("sos");
  });

  it("preserves server-recorded disclaimer acceptance", () => {
    expect(
      normalizeAuth({
        authenticated: true,
        csrfToken: "token",
        device: {
          id: "device-1",
          label: "iPhone",
          disclaimerAcceptedAt: "2026-08-24T10:00:00.000Z",
        },
      }).device?.disclaimerAcceptedAt,
    ).toBe("2026-08-24T10:00:00.000Z");
  });

  it("exposes redacted provider and delivery diagnostics", () => {
    const health = normalizeHealth({
      d1Status: "reachable",
      smsProvider: "console",
      pushProvider: "mock",
      vapidConfigured: false,
      testOnlyEnvironment: true,
      liveAlertsEnabled: false,
      selectedContactChannels: "push",
      contactChannelsValid: true,
      contactPushLiveEnabled: true,
      contactPushSubscriptionCount: 1,
      lastConfirmedContactPushTestAt: "2026-08-24T11:00:00.000Z",
      pushSubscriptionCount: 2,
      latestAlertDelivery: {
        status: "accepted",
        provider_delivery_status: "delivered",
        last_error_code: null,
      },
    });
    expect(health).toMatchObject({
      d1Healthy: true,
      smsProvider: "console",
      pushProvider: "mock",
      vapidConfigured: false,
      testOnlyEnvironment: true,
      liveAlertsEnabled: false,
      selectedContactChannels: "push",
      contactChannelsValid: true,
      contactPushLiveEnabled: true,
      contactPushSubscriptionCount: 1,
      lastConfirmedContactPushTestAt: "2026-08-24T11:00:00.000Z",
      pushSubscriptionCount: 2,
      latestAlertStatus: "accepted",
      latestProviderDeliveryStatus: "delivered",
    });
  });

  it("preserves selected contact channels and explicit push readiness separately", () => {
    const config = normalizeConfig({
      emergencyContact: {
        name: "Contact",
        maskedPhone: "+••••123",
        channels: ["sms", "push"],
      },
    });
    const preflight = normalizePreflight({
      canStartRealSession: false,
      canStartTestSession: true,
      checks: {
        contactChannelsValid: true,
        contactPushConfigured: true,
        contactPushSubscriptionCount: 2,
        contactPushTestConfirmed: false,
        realContactAlertPathReady: false,
        testContactAlertPathReady: true,
      },
      lastConfirmedContactPushTestAt: null,
      hardBlocks: [],
      warnings: [],
    });

    expect(config.emergencyContactChannels).toBe("sms,push");
    expect(
      normalizeHealth({
        d1Status: "reachable",
        selectedContactChannels: ["push"],
      }).selectedContactChannels,
    ).toBe("push");
    expect(preflight).toMatchObject({
      contactChannelsValid: true,
      contactPushConfigured: true,
      contactPushSubscriptionCount: 2,
      contactPushTestConfirmed: false,
      realContactAlertPathReady: false,
      testContactAlertPathReady: true,
      lastConfirmedContactPushTestAt: null,
    });
  });

  it("recognises a named push-only contact without requiring an SMS number", () => {
    const config = normalizeConfig({
      emergencyContact: { name: "Emergency contact", maskedPhone: null, channels: "push" },
    });

    expect(config.emergencyContact).toMatchObject({
      configured: true,
      name: "Emergency contact",
      maskedPhone: null,
    });
    expect(config.emergencyContactChannels).toBe("push");
  });
});
