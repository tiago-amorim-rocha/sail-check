import { describe, expect, it } from "vitest";
import { parseContactAlertChannels } from "../../src/worker/alerts/contact-channels";

describe("emergency-contact channel policy", () => {
  it("defaults to SMS for existing deployments", () => {
    expect(parseContactAlertChannels(undefined)).toEqual({
      channels: ["sms"],
      canonical: "sms",
      valid: true,
      unknown: [],
    });
  });

  it("supports push instead of or alongside SMS and rejects unknown channels", () => {
    expect(parseContactAlertChannels("push").channels).toEqual(["push"]);
    expect(parseContactAlertChannels("sms,push,push").canonical).toBe("sms,push");
    expect(parseContactAlertChannels("email")).toMatchObject({ valid: false, channels: [] });
    expect(parseContactAlertChannels("push,email")).toMatchObject({
      valid: false,
      channels: ["push"],
      unknown: ["email"],
    });
  });
});
