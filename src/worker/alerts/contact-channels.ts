import type { Env } from "../env";

export type ContactAlertChannel = "sms" | "push";

export type ContactAlertChannelSelection = {
  channels: ContactAlertChannel[];
  canonical: string;
  valid: boolean;
  unknown: string[];
};

export function parseContactAlertChannels(value: string | undefined): ContactAlertChannelSelection {
  const requested = (value ?? "sms")
    .split(",")
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
  const unknown = requested.filter((item) => item !== "sms" && item !== "push");
  const channels = [...new Set(requested)].filter(
    (item): item is ContactAlertChannel => item === "sms" || item === "push",
  );
  return {
    channels,
    canonical: channels.join(","),
    valid: channels.length > 0 && unknown.length === 0,
    unknown,
  };
}

export function configuredContactAlertChannels(env: Env): ContactAlertChannelSelection {
  return parseContactAlertChannels(env.EMERGENCY_CONTACT_CHANNELS);
}

export function sessionContactAlertChannels(value: string): ContactAlertChannel[] {
  return parseContactAlertChannels(value).channels;
}
