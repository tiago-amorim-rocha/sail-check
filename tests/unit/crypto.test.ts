import { describe, expect, it } from "vitest";
import {
  buildPublicToken,
  constantTimeEqual,
  randomToken,
  sha256,
} from "../../src/worker/security/crypto";

describe("private responder tokens", () => {
  it("uses a 256-bit random selector and a session/version-bound signature", async () => {
    const selector = randomToken(32);
    expect(selector).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    const token = await buildPublicToken("independent-test-secret", "session-a", selector, 1);
    expect(token.startsWith(`${selector}.`)).toBe(true);
    expect(await buildPublicToken("independent-test-secret", "session-a", selector, 1)).toBe(token);
    expect(await buildPublicToken("independent-test-secret", "session-b", selector, 1)).not.toBe(
      token,
    );
    expect(await buildPublicToken("independent-test-secret", "session-a", selector, 2)).not.toBe(
      token,
    );
  });

  it("stores and compares a one-way token hash rather than the bearer token", async () => {
    const token = await buildPublicToken(
      "independent-test-secret",
      "session-a",
      randomToken(32),
      1,
    );
    const stored = await sha256(`independent-test-secret:${token}`);
    expect(stored).not.toContain(token);
    expect(constantTimeEqual(stored, await sha256(`independent-test-secret:${token}`))).toBe(true);
    expect(constantTimeEqual(stored, await sha256(`independent-test-secret:${token}x`))).toBe(
      false,
    );
  });
});
