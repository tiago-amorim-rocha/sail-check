import type { PreflightView } from "../types";

export function serverPreflightAllowsStart(
  preflight: PreflightView | null,
  testMode: boolean,
): boolean {
  return testMode
    ? preflight?.canStartTestSession === true
    : preflight?.canStartRealSession === true;
}
