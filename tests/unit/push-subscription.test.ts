import { describe, expect, it, vi } from "vitest";
import {
  ensurePushSubscription,
  keyToBase64Url,
  subscriptionUsesVapidKey,
} from "../../src/client/lib/push";

function vapidKey(seed: number): { bytes: ArrayBuffer; encoded: string } {
  const bytes = new Uint8Array(65).fill(seed);
  bytes[0] = 4;
  return { bytes: bytes.buffer, encoded: keyToBase64Url(bytes.buffer) };
}

function subscription(applicationServerKey: ArrayBuffer, unsubscribe = vi.fn(async () => true)) {
  return {
    options: { applicationServerKey, userVisibleOnly: true },
    unsubscribe,
  } as unknown as PushSubscription;
}

function registration(
  existing: PushSubscription | null,
  replacement: PushSubscription,
  subscribe = vi.fn(async () => replacement),
) {
  return {
    pushManager: {
      getSubscription: vi.fn(async () => existing),
      subscribe,
    },
  } as unknown as ServiceWorkerRegistration;
}

describe("VAPID-bound push subscriptions", () => {
  it("reuses a subscription only when its applicationServerKey matches", async () => {
    const key = vapidKey(7);
    const existing = subscription(key.bytes);
    const subscribe = vi.fn();
    const worker = registration(existing, existing, subscribe);

    expect(subscriptionUsesVapidKey(existing, key.encoded)).toBe(true);
    await expect(ensurePushSubscription(worker, key.encoded)).resolves.toBe(existing);
    expect(existing.unsubscribe).not.toHaveBeenCalled();
    expect(subscribe).not.toHaveBeenCalled();
  });

  it("retires and replaces a subscription after VAPID rotation", async () => {
    const oldKey = vapidKey(3);
    const newKey = vapidKey(8);
    const unsubscribe = vi.fn(async () => true);
    const existing = subscription(oldKey.bytes, unsubscribe);
    const replacement = subscription(newKey.bytes);
    const subscribe = vi.fn(async () => replacement);
    const worker = registration(existing, replacement, subscribe);

    expect(subscriptionUsesVapidKey(existing, newKey.encoded)).toBe(false);
    await expect(ensurePushSubscription(worker, newKey.encoded)).resolves.toBe(replacement);
    expect(unsubscribe).toHaveBeenCalledOnce();
    expect(subscribe).toHaveBeenCalledWith({
      userVisibleOnly: true,
      applicationServerKey: expect.any(ArrayBuffer),
    });
  });

  it("fails closed when a stale subscription cannot be retired", async () => {
    const oldKey = vapidKey(4);
    const newKey = vapidKey(9);
    const existing = subscription(
      oldKey.bytes,
      vi.fn(async () => false),
    );
    const replacement = subscription(newKey.bytes);
    const subscribe = vi.fn(async () => replacement);
    const worker = registration(existing, replacement, subscribe);

    await expect(ensurePushSubscription(worker, newKey.encoded)).rejects.toThrow(
      /could not retire its stale push subscription/i,
    );
    expect(subscribe).not.toHaveBeenCalled();
  });
});
