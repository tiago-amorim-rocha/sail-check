import webpush, { WebPushError } from "web-push";
import type { Env } from "../env";

export type PushMessage = {
  endpoint: string;
  p256dh: string;
  authSecret: string;
  title: string;
  body: string;
  navigate: string;
  tag: string;
  badge?: number;
};

export type PushAcceptance = { providerMessageId: string; acceptedAt: string };

export interface PushProvider {
  send(message: PushMessage): Promise<PushAcceptance>;
}

export function buildWebPushPayload(message: PushMessage): string {
  return JSON.stringify({
    web_push: 8030,
    notification: {
      title: message.title,
      body: message.body,
      navigate: message.navigate,
      silent: false,
      tag: message.tag,
      ...(message.badge === undefined ? {} : { app_badge: String(message.badge) }),
    },
  });
}

export class PushProviderError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly kind: "transient" | "permanent" | "gone" | "ambiguous",
  ) {
    super(message);
  }
}

export class MockPushProvider implements PushProvider {
  readonly messages: PushMessage[] = [];

  constructor(private readonly now: () => Date = () => new Date()) {}

  async send(message: PushMessage): Promise<PushAcceptance> {
    this.messages.push(message);
    return {
      providerMessageId: `mock_push_${crypto.randomUUID()}`,
      acceptedAt: this.now().toISOString(),
    };
  }
}

export class WebPushProvider implements PushProvider {
  constructor(private readonly env: Env) {}

  async send(message: PushMessage): Promise<PushAcceptance> {
    if (!this.env.VAPID_PUBLIC_KEY || !this.env.VAPID_PRIVATE_KEY || !this.env.VAPID_SUBJECT) {
      throw new PushProviderError(
        "VAPID credentials are incomplete.",
        "VAPID_NOT_CONFIGURED",
        "permanent",
      );
    }
    const payload = buildWebPushPayload(message);
    try {
      const result = await webpush.sendNotification(
        {
          endpoint: message.endpoint,
          expirationTime: null,
          keys: { p256dh: message.p256dh, auth: message.authSecret },
        },
        payload,
        {
          vapidDetails: {
            subject: this.env.VAPID_SUBJECT,
            publicKey: this.env.VAPID_PUBLIC_KEY,
            privateKey: this.env.VAPID_PRIVATE_KEY,
          },
          TTL: 10 * 60,
          urgency: "high",
          topic: message.tag.replace(/[^A-Za-z0-9_-]/gu, "-").slice(0, 32),
          timeout: 10_000,
          contentEncoding: "aes128gcm",
        },
      );
      if (result.statusCode >= 200 && result.statusCode < 300) {
        return {
          providerMessageId: `webpush_${crypto.randomUUID()}`,
          acceptedAt: new Date().toISOString(),
        };
      }
      throw new PushProviderError(
        "Push service returned an unexpected response.",
        `PUSH_HTTP_${result.statusCode}`,
        result.statusCode === 429 || result.statusCode >= 500 ? "transient" : "permanent",
      );
    } catch (error) {
      if (error instanceof PushProviderError) throw error;
      if (error instanceof WebPushError) {
        if (error.statusCode === 404 || error.statusCode === 410) {
          throw new PushProviderError(
            "Push subscription expired.",
            `PUSH_HTTP_${error.statusCode}`,
            "gone",
          );
        }
        const kind =
          error.statusCode === 429 || error.statusCode >= 500 ? "transient" : "permanent";
        throw new PushProviderError(
          "Push service rejected the request.",
          `PUSH_HTTP_${error.statusCode}`,
          kind,
        );
      }
      if (error instanceof Error && /timeout|network|socket|ECONN/iu.test(error.message)) {
        throw new PushProviderError(
          "Push request outcome is unknown.",
          "PUSH_AMBIGUOUS_NETWORK",
          "ambiguous",
        );
      }
      throw new PushProviderError(
        "Web Push configuration is invalid.",
        "PUSH_CONFIGURATION_ERROR",
        "permanent",
      );
    }
  }
}

export function createPushProvider(env: Env): PushProvider {
  return env.PUSH_PROVIDER === "webpush" ? new WebPushProvider(env) : new MockPushProvider();
}

export function classifyPushError(error: unknown): PushProviderError {
  if (error instanceof PushProviderError) return error;
  return new PushProviderError("Unexpected push provider failure.", "PUSH_UNKNOWN", "transient");
}
