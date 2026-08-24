function bytesFromBufferSource(value: BufferSource | null): Uint8Array | null {
  if (!value) return null;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
}

export function base64UrlToBytes(value: string): ArrayBuffer {
  const padding = "=".repeat((4 - (value.length % 4)) % 4);
  const decoded = globalThis.atob((value + padding).replace(/-/g, "+").replace(/_/g, "/"));
  const bytes = Uint8Array.from(decoded, (character) => character.charCodeAt(0));
  if (bytes.length !== 65 || bytes[0] !== 4) {
    throw new Error("The server returned an invalid VAPID public key.");
  }
  return bytes.buffer as ArrayBuffer;
}

export function keyToBase64Url(buffer: ArrayBuffer | null): string {
  if (!buffer) return "";
  const bytes = new Uint8Array(buffer);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return globalThis.btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function subscriptionUsesVapidKey(
  subscription: PushSubscription,
  publicKey: string,
): boolean {
  const expected = new Uint8Array(base64UrlToBytes(publicKey));
  const actual = bytesFromBufferSource(subscription.options.applicationServerKey);
  if (!actual || actual.length !== expected.length) return false;
  return actual.every((value, index) => value === expected[index]);
}

export async function ensurePushSubscription(
  registration: ServiceWorkerRegistration,
  publicKey: string,
): Promise<PushSubscription> {
  const applicationServerKey = base64UrlToBytes(publicKey);
  const existing = await registration.pushManager.getSubscription();
  if (existing && subscriptionUsesVapidKey(existing, publicKey)) return existing;
  if (existing && !(await existing.unsubscribe())) {
    throw new Error(
      "The browser could not retire its stale push subscription after a VAPID key change.",
    );
  }
  return registration.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey,
  });
}
