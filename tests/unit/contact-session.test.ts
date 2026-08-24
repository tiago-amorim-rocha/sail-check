import { describe, expect, it } from "vitest";
import {
  contactCsrfForToken,
  hashContactPairingToken,
  hashContactSessionToken,
} from "../../src/worker/auth/contact-session";
import type { Env } from "../../src/worker/env";

const env = {
  TOKEN_HASH_SECRET: "independent-contact-test-secret-that-is-long-enough",
} as Env;

describe("emergency-contact credential scopes", () => {
  it("is deterministic inside a scope and unlinkable across scopes", async () => {
    const rawToken = "contact-token-with-at-least-256-bits-of-random-material";
    const [pairing, session, csrf] = await Promise.all([
      hashContactPairingToken(env, rawToken),
      hashContactSessionToken(env, rawToken),
      contactCsrfForToken(env, rawToken),
    ]);

    expect(await hashContactPairingToken(env, rawToken)).toBe(pairing);
    expect(new Set([pairing, session, csrf]).size).toBe(3);
    expect(pairing).not.toContain(rawToken);
    expect(session).not.toContain(rawToken);
    expect(csrf).not.toContain(rawToken);
  });

  it("binds hashes to the server secret", async () => {
    const rawToken = "another-contact-token-with-high-entropy-placeholder";
    const first = await hashContactSessionToken(env, rawToken);
    const second = await hashContactSessionToken(
      { ...env, TOKEN_HASH_SECRET: "a-different-independent-contact-test-secret-value" },
      rawToken,
    );
    expect(second).not.toBe(first);
  });
});
