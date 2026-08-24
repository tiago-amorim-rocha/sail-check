type PushPermissionState = NotificationPermission | "unsupported";

export function ownerPushPermissionPresentation(permission: PushPermissionState): {
  value: string;
  detail: string;
  tone: "warning" | "danger";
} {
  if (permission === "granted") {
    return {
      value: "Permission granted — registration unverified",
      detail:
        "Permission alone does not prove that this device still has a current VAPID subscription registered with the server.",
      tone: "warning",
    };
  }
  if (permission === "denied") {
    return {
      value: "Denied",
      detail: "Owner reminder notifications are denied in this device's settings.",
      tone: "danger",
    };
  }
  if (permission === "unsupported") {
    return {
      value: "Unsupported",
      detail: "This browser does not expose notification permission for owner reminders.",
      tone: "warning",
    };
  }
  return {
    value: "Not enabled",
    detail: "Owner reminder notification permission has not been granted.",
    tone: "warning",
  };
}

export function acceptedSmsTestTimestamp(value: unknown): string | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const acceptedAt = (value as Record<string, unknown>).acceptedAt;
  if (typeof acceptedAt !== "string") return null;
  const parsed = Date.parse(acceptedAt);
  if (!Number.isFinite(parsed)) return null;
  // Worker acceptance timestamps are generated with Date#toISOString. Requiring
  // that canonical UTC representation avoids treating arbitrary date-like text
  // as an explicit provider-acceptance acknowledgement.
  return new Date(parsed).toISOString() === acceptedAt ? acceptedAt : null;
}
