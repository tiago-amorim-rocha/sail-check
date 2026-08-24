import { TEST_SMS_PREFIX } from "../../shared/constants";
import type { Env } from "../env";
import { isE164 } from "../services/preflight";

export type SmsMessage = {
  to: string;
  body: string;
  idempotencyKey: string;
  statusCallbackUrl?: string;
};

export type SmsAcceptance = {
  providerMessageId: string;
  acceptedAt: string;
};

export interface SmsProvider {
  send(message: SmsMessage): Promise<SmsAcceptance>;
}

export class SmsProviderError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly kind: "transient" | "permanent" | "ambiguous",
  ) {
    super(message);
  }
}

function withTestPrefix(body: string): string {
  return body.startsWith(TEST_SMS_PREFIX) ? body : `${TEST_SMS_PREFIX}\n\n${body}`;
}

export class MockSmsProvider implements SmsProvider {
  readonly messages: SmsMessage[] = [];

  constructor(
    private readonly forceTestPrefix = true,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async send(message: SmsMessage): Promise<SmsAcceptance> {
    this.messages.push({
      ...message,
      body: this.forceTestPrefix ? withTestPrefix(message.body) : message.body,
    });
    return {
      providerMessageId: `mock_${crypto.randomUUID()}`,
      acceptedAt: this.now().toISOString(),
    };
  }
}

export class ConsoleSmsProvider implements SmsProvider {
  async send(message: SmsMessage): Promise<SmsAcceptance> {
    const body = withTestPrefix(message.body);
    console.info(
      JSON.stringify({
        event: "mock_sms_accepted",
        provider: "console",
        idempotencyKey: message.idempotencyKey,
        messageCharacters: body.length,
        destinationSuffix: message.to.slice(-3),
      }),
    );
    return {
      providerMessageId: `console_${crypto.randomUUID()}`,
      acceptedAt: new Date().toISOString(),
    };
  }
}

class DisabledSmsProvider implements SmsProvider {
  constructor(
    private readonly code = "SMS_PROVIDER_UNKNOWN",
    private readonly message = "Unknown SMS provider configuration.",
  ) {}

  async send(): Promise<SmsAcceptance> {
    throw new SmsProviderError(this.message, this.code, "permanent");
  }
}

export class TwilioSmsProvider implements SmsProvider {
  constructor(
    private readonly env: Env,
    private readonly testMode: boolean,
  ) {}

  async send(message: SmsMessage): Promise<SmsAcceptance> {
    if (this.env.ALERTS_LIVE !== "true") {
      throw new SmsProviderError("Live SMS is disabled.", "LIVE_SMS_DISABLED", "permanent");
    }
    if (!this.testMode && this.env.APP_ENV !== "production") {
      throw new SmsProviderError(
        "Real-looking SMS is allowed only in the production environment.",
        "REAL_SMS_OUTSIDE_PRODUCTION",
        "permanent",
      );
    }
    if (!isE164(message.to) || !isE164(this.env.TWILIO_FROM_NUMBER)) {
      throw new SmsProviderError(
        "SMS phone configuration is invalid.",
        "INVALID_PHONE",
        "permanent",
      );
    }
    if (this.testMode) {
      const allowlist = new Set(
        (this.env.TEST_SMS_ALLOWLIST ?? "")
          .split(",")
          .map((value) => value.trim())
          .filter(Boolean),
      );
      if (!allowlist.has(message.to)) {
        throw new SmsProviderError(
          "Test destination is not allowlisted.",
          "TEST_DESTINATION_BLOCKED",
          "permanent",
        );
      }
    }
    const accountSid = this.env.TWILIO_ACCOUNT_SID;
    const hasApiKeyPair = Boolean(this.env.TWILIO_API_KEY_SID && this.env.TWILIO_API_KEY_SECRET);
    const username = hasApiKeyPair ? this.env.TWILIO_API_KEY_SID : accountSid;
    const password = hasApiKeyPair ? this.env.TWILIO_API_KEY_SECRET : this.env.TWILIO_AUTH_TOKEN;
    if (!accountSid || !username || !password || !this.env.TWILIO_FROM_NUMBER) {
      throw new SmsProviderError(
        "Twilio credentials are incomplete.",
        "TWILIO_NOT_CONFIGURED",
        "permanent",
      );
    }
    const body = this.testMode ? withTestPrefix(message.body) : message.body;
    const form = new URLSearchParams({
      To: message.to,
      From: this.env.TWILIO_FROM_NUMBER,
      Body: body,
    });
    if (message.statusCallbackUrl) form.set("StatusCallback", message.statusCallbackUrl);
    let response: Response;
    try {
      response = await fetch(
        `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(accountSid)}/Messages.json`,
        {
          method: "POST",
          headers: {
            Authorization: `Basic ${btoa(`${username}:${password}`)}`,
            "Content-Type": "application/x-www-form-urlencoded",
          },
          body: form,
          signal: AbortSignal.timeout(10_000),
        },
      );
    } catch {
      throw new SmsProviderError(
        "The Twilio request outcome is unknown after a network failure.",
        "TWILIO_AMBIGUOUS_NETWORK",
        "ambiguous",
      );
    }
    if (!response.ok) {
      const kind = response.status === 429 || response.status >= 500 ? "transient" : "permanent";
      throw new SmsProviderError(
        "Twilio rejected the message request.",
        `TWILIO_HTTP_${response.status}`,
        kind,
      );
    }
    let payload: { sid?: unknown; status?: unknown };
    try {
      payload = (await response.json()) as { sid?: unknown; status?: unknown };
    } catch {
      throw new SmsProviderError(
        "Twilio accepted the HTTP request but returned an unreadable response.",
        "TWILIO_INVALID_RESPONSE",
        "ambiguous",
      );
    }
    if (typeof payload.sid !== "string" || !/^(SM|MM)[0-9a-fA-F]{32}$/u.test(payload.sid)) {
      throw new SmsProviderError(
        "Twilio returned an invalid acceptance response.",
        "TWILIO_INVALID_RESPONSE",
        "ambiguous",
      );
    }
    return { providerMessageId: payload.sid, acceptedAt: new Date().toISOString() };
  }
}

export function createSmsProvider(env: Env, testMode: boolean): SmsProvider {
  const provider = env.SMS_PROVIDER ?? "console";
  if (
    !testMode &&
    (env.APP_ENV !== "production" ||
      env.TEST_ONLY_ENVIRONMENT === "true" ||
      env.ALERTS_LIVE !== "true" ||
      provider !== "twilio")
  ) {
    return new DisabledSmsProvider(
      "REAL_SMS_PATH_NOT_LIVE",
      "Real-session SMS requires the live production Twilio path.",
    );
  }
  if (provider === "twilio") return new TwilioSmsProvider(env, testMode);
  if (provider === "mock") return new MockSmsProvider();
  if (provider === "console") return new ConsoleSmsProvider();
  return new DisabledSmsProvider();
}

export function classifyProviderError(error: unknown): SmsProviderError {
  if (error instanceof SmsProviderError) return error;
  return new SmsProviderError("Unexpected provider failure.", "PROVIDER_UNKNOWN", "transient");
}
