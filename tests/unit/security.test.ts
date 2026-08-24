import { describe, expect, it } from "vitest";
import {
  buildPublicToken,
  constantTimeEqual,
  randomToken,
  sha256,
} from "../../src/worker/security/crypto";
import type { Env } from "../../src/worker/env";
import {
  isEmergencyDialNumber,
  securitySecretsConfigured,
} from "../../src/worker/services/preflight";

describe("privacy tokens", () => {
  it("generates at least 256 random bits and stores a one-way hash", async () => {
    const selector = randomToken(32);
    const token = await buildPublicToken("secret", "session", selector, 1);
    expect(selector.length).toBeGreaterThanOrEqual(43);
    expect(token).not.toContain("session");
    expect(await sha256(`secret:${token}`)).not.toBe(token);
  });

  it("binds public tokens to session and version", async () => {
    const selector = "A".repeat(43);
    const first = await buildPublicToken("secret", "session-a", selector, 1);
    expect(await buildPublicToken("secret", "session-a", selector, 1)).toBe(first);
    expect(await buildPublicToken("secret", "session-b", selector, 1)).not.toBe(first);
    expect(await buildPublicToken("secret", "session-a", selector, 2)).not.toBe(first);
  });

  it("compares equal and unequal secret material", () => {
    expect(constantTimeEqual("same", "same")).toBe(true);
    expect(constantTimeEqual("same", "different")).toBe(false);
    expect(constantTimeEqual("short", "shorter")).toBe(false);
  });
});

describe("security secret configuration", () => {
  const configured = {
    OWNER_BOOTSTRAP_SECRET: "bootstrap-secret-that-is-longer-than-32-characters",
    TOKEN_HASH_SECRET: "independent-token-secret-longer-than-32-characters",
  } as Env;

  it("requires long bootstrap and token-hash material", () => {
    expect(securitySecretsConfigured(configured)).toBe(true);
    expect(securitySecretsConfigured({ ...configured, OWNER_BOOTSTRAP_SECRET: "short" })).toBe(
      false,
    );
    expect(securitySecretsConfigured({ ...configured, TOKEN_HASH_SECRET: "short" })).toBe(false);
  });
});

describe("emergency call number configuration", () => {
  it("accepts E.164 numbers and short emergency codes only", () => {
    expect(isEmergencyDialNumber("+3582941000")).toBe(true);
    expect(isEmergencyDialNumber("112")).toBe(true);
    expect(isEmergencyDialNumber("0294 1000")).toBe(false);
    expect(isEmergencyDialNumber("tel:+3582941000")).toBe(false);
    expect(isEmergencyDialNumber("12")).toBe(false);
  });
});
