import { describe, expect, it } from "vitest";
import { serverPreflightAllowsStart } from "../../src/client/lib/start-gate";
import type { PreflightView } from "../../src/client/types";

const preflight = {
  canStartRealSession: true,
  canStartTestSession: false,
} as PreflightView;

describe("server start gate", () => {
  it("allows a push-only real deployment when the aggregate server preflight passes", () => {
    expect(serverPreflightAllowsStart(preflight, false)).toBe(true);
  });

  it("keeps real and test-mode authority separate", () => {
    expect(serverPreflightAllowsStart(preflight, true)).toBe(false);
    expect(serverPreflightAllowsStart(null, false)).toBe(false);
  });
});
