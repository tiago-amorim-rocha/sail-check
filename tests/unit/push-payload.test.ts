import { describe, expect, it } from "vitest";
import { buildWebPushPayload, type PushMessage } from "../../src/worker/push/provider";

function message(overrides: Partial<PushMessage> = {}): PushMessage {
  return {
    endpoint: "https://push.example.test/device",
    p256dh: "p256dh",
    authSecret: "auth",
    title: "SailCheck",
    body: "Test body",
    navigate: "/active",
    tag: "test-tag",
    ...overrides,
  };
}

describe("Web Push badge payload", () => {
  it("omits app_badge when a notification must preserve the existing badge", () => {
    const payload = JSON.parse(buildWebPushPayload(message())) as {
      notification: Record<string, unknown>;
    };
    expect(payload.notification).not.toHaveProperty("app_badge");
  });

  it("includes an explicit zero only for notifications intended to clear the badge", () => {
    const payload = JSON.parse(buildWebPushPayload(message({ badge: 0 }))) as {
      notification: Record<string, unknown>;
    };
    expect(payload.notification.app_badge).toBe("0");
  });
});
