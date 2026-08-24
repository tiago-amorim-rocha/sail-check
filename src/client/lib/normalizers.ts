import type {
  AlertState,
  AppConfig,
  AuthSessionView,
  BoatOption,
  DeviceView,
  EmergencyContactChannels,
  HealthView,
  LocationSource,
  LocationView,
  PreflightCheck,
  PreflightIssue,
  PreflightView,
  PublicEmergencyNumbers,
  PublicSessionView,
  PublicStatusView,
  SessionStatus,
  SessionView,
} from "../types";

type JsonRecord = Record<string, unknown>;

export const DEFAULT_CONFIG: AppConfig = {
  ownerDisplayName: "Tiago",
  timeZone: "Europe/Helsinki",
  homePort: "NJK Koivusaari, Helsinki",
  boats: [
    { name: "Koopa Troopa", model: "My Helmsman 20" },
    { name: "Luigi", model: "Birdie 24" },
  ],
  defaultRouteNote: "Staying close to Helsinki shore",
  defaultCheckinIntervalSeconds: 20 * 60,
  defaultReminderLeadSeconds: 5 * 60,
  defaultGraceSeconds: 5 * 60,
  defaultFollowupSeconds: 10 * 60,
  defaultLocationUploadSeconds: 60,
  maritimeRescuePhone: "+358 294 1000",
  generalEmergencyPhone: "112",
  emergencyContact: { configured: false, name: null, maskedPhone: null },
  emergencyContactChannels: "sms",
  alertsLive: false,
  appVersion: "unknown",
  environment: "unknown",
};

function record(value: unknown): JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as JsonRecord)
    : {};
}

function valueFor(source: JsonRecord, ...keys: string[]): unknown {
  for (const key of keys) {
    if (key in source) return source[key];
  }
  return undefined;
}

function text(source: JsonRecord, keys: string[], fallback = ""): string {
  const value = valueFor(source, ...keys);
  return typeof value === "string" ? value : fallback;
}

function contactChannelsText(source: JsonRecord, keys: string[], fallback: string): string {
  const value = valueFor(source, ...keys);
  if (typeof value === "string") return value;
  if (Array.isArray(value) && value.every((item) => typeof item === "string")) {
    return value.join(",");
  }
  return fallback;
}

function nullableText(source: JsonRecord, keys: string[]): string | null {
  const value = valueFor(source, ...keys);
  return typeof value === "string" && value.length > 0 ? value : null;
}

function numberValue(source: JsonRecord, keys: string[], fallback = 0): number {
  const value = valueFor(source, ...keys);
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function nullableNumber(source: JsonRecord, keys: string[]): number | null {
  const value = valueFor(source, ...keys);
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function booleanValue(source: JsonRecord, keys: string[], fallback = false): boolean {
  const value = valueFor(source, ...keys);
  if (typeof value === "boolean") return value;
  if (value === 1 || value === "1" || value === "true") return true;
  if (value === 0 || value === "0" || value === "false") return false;
  return fallback;
}

function arrayValue(source: JsonRecord, keys: string[]): unknown[] {
  const value = valueFor(source, ...keys);
  return Array.isArray(value) ? value : [];
}

function normalizeStatus(value: string): SessionStatus {
  return value === "ended" ? "ended" : "active";
}

function normalizeAlertState(value: string): AlertState {
  if (value === "missed" || value === "sos" || value === "resolved") return value;
  return "none";
}

function normalizeContactChannels(value: string): EmergencyContactChannels {
  const channels = new Set(
    value
      .split(",")
      .map((channel) => channel.trim().toLowerCase())
      .filter((channel) => channel === "sms" || channel === "push"),
  );
  if (channels.has("sms") && channels.has("push")) return "sms,push";
  if (channels.has("push")) return "push";
  return "sms";
}

function normalizeSource(value: string): LocationSource {
  if (value === "start" || value === "foreground_watch" || value === "sos") return value;
  return "checkin";
}

export function normalizeLocation(value: unknown): LocationView | null {
  const source = record(value);
  const latitude = numberValue(source, ["latitude"], Number.NaN);
  const longitude = numberValue(source, ["longitude"], Number.NaN);
  const accuracyM = numberValue(source, ["accuracyM", "accuracy_m"], Number.NaN);
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude) || !Number.isFinite(accuracyM))
    return null;
  const altitude = nullableNumber(source, ["altitudeM", "altitude_m"]);
  const speed = nullableNumber(source, ["speedMps", "speed_mps"]);
  const heading = nullableNumber(source, ["headingDeg", "heading_deg"]);
  return {
    id: nullableText(source, ["id"]) ?? undefined,
    clientPointId: nullableText(source, ["clientPointId", "client_point_id"]) ?? undefined,
    latitude,
    longitude,
    accuracyM,
    capturedAt: text(source, ["capturedAt", "captured_at"], new Date(0).toISOString()),
    receivedAt: text(source, ["receivedAt", "received_at"], new Date(0).toISOString()),
    source: normalizeSource(text(source, ["source"], "checkin")),
    ...(altitude !== null ? { altitudeM: altitude } : {}),
    ...(speed !== null ? { speedMps: speed } : {}),
    ...(heading !== null ? { headingDeg: heading } : {}),
  };
}

export function normalizeSession(value: unknown): SessionView {
  const source = record(value);
  const nestedLocation = normalizeLocation(
    valueFor(source, "lastLocation", "last_location", "latestLocation", "latest_location"),
  );
  const alertState = normalizeAlertState(text(source, ["alertState", "alert_state"], "none"));
  return {
    id: text(source, ["id"]),
    status: normalizeStatus(text(source, ["status"], "active")),
    testMode:
      booleanValue(source, ["testMode", "test_mode"]) || text(source, ["mode"], "real") === "test",
    contactChannels: (() => {
      const value = text(source, ["contactChannels", "contact_channels"], "sms");
      return value === "push" || value === "sms,push" ? value : "sms";
    })(),
    contactSmsRecipientMasked: nullableText(source, [
      "contactSmsRecipientMasked",
      "contact_sms_recipient_masked",
    ]),
    contactPushRecipientCount: numberValue(source, [
      "contactPushRecipientCount",
      "contact_push_recipient_count",
    ]),
    boatName: text(source, ["boatName", "boat_name"]),
    boatModel: text(source, ["boatModel", "boat_model"]),
    homePort: text(source, ["homePort", "home_port"]),
    routeNote: text(source, ["routeNote", "route_note"]),
    startedAt: text(source, ["startedAt", "started_at"]),
    expectedReturnAt: text(source, ["expectedReturnAt", "expected_return_at"]),
    endedAt: nullableText(source, ["endedAt", "ended_at"]),
    checkinIntervalSeconds: numberValue(source, [
      "checkinIntervalSeconds",
      "checkin_interval_seconds",
    ]),
    reminderLeadSeconds: numberValue(source, ["reminderLeadSeconds", "reminder_lead_seconds"]),
    graceSeconds: numberValue(source, ["graceSeconds", "grace_seconds"]),
    followupSeconds: numberValue(source, ["followupSeconds", "followup_seconds"]),
    checkinCycle: numberValue(source, ["checkinCycle", "checkin_cycle"]),
    lastCheckinAt: nullableText(source, ["lastCheckinAt", "last_checkin_at"]),
    nextCheckinDueAt: nullableText(source, ["nextCheckinDueAt", "next_checkin_due_at"]),
    lastClientContactAt: nullableText(source, ["lastClientContactAt", "last_client_contact_at"]),
    alertState,
    firstAlertSentAt: nullableText(source, ["firstAlertSentAt", "first_alert_sent_at"]),
    alertStartedAt: nullableText(source, ["alertStartedAt", "alert_started_at"]),
    followupAlertSentAt: nullableText(source, ["followupAlertSentAt", "followup_alert_sent_at"]),
    contactNotifiedAt: nullableText(source, ["contactNotifiedAt", "contact_notified_at"]),
    resolvedAt: nullableText(source, ["resolvedAt", "resolved_at"]),
    foregroundLocationEnabled: booleanValue(source, [
      "foregroundLocationEnabled",
      "foreground_location_enabled",
    ]),
    keepAwake: booleanValue(source, ["keepAwake", "keep_awake"]),
    schedulerHealthy: booleanValue(source, ["schedulerHealthy", "scheduler_healthy"]),
    schedulerHeartbeatAt: nullableText(source, ["schedulerHeartbeatAt", "scheduler_heartbeat_at"]),
    lastLocation: nestedLocation,
  };
}

function normalizeBoat(value: unknown): BoatOption | null {
  const source = record(value);
  const name = text(source, ["name", "boatName", "boat_name"]);
  if (!name) return null;
  return { name, model: text(source, ["model", "boatModel", "boat_model"]) };
}

export function normalizeConfig(value: unknown): AppConfig {
  const source = record(value);
  const defaultsSource = record(valueFor(source, "defaults"));
  const contactSource = record(valueFor(source, "emergencyContact", "emergency_contact"));
  const contactName =
    nullableText(contactSource, ["name"]) ?? nullableText(source, ["emergencyContactName"]);
  const maskedContactPhone =
    nullableText(contactSource, ["maskedPhone", "masked_phone"]) ??
    nullableText(source, ["emergencyContactMasked", "emergency_contact_masked"]);
  const explicitContactConfigured =
    valueFor(contactSource, "configured") ??
    valueFor(source, "emergencyContactConfigured", "emergency_contact_configured");
  const emergencyNumbersSource = record(valueFor(source, "emergencyNumbers", "emergency_numbers"));
  const boats = arrayValue(source, ["boats"])
    .map(normalizeBoat)
    .filter((boat): boat is BoatOption => boat !== null);
  return {
    ownerDisplayName: text(
      source,
      ["ownerDisplayName", "owner_display_name"],
      DEFAULT_CONFIG.ownerDisplayName,
    ),
    timeZone: text(source, ["timeZone", "time_zone"], DEFAULT_CONFIG.timeZone),
    homePort: text(source, ["homePort", "home_port"], DEFAULT_CONFIG.homePort),
    boats: boats.length ? boats : DEFAULT_CONFIG.boats,
    defaultRouteNote: text(
      source,
      ["defaultRouteNote", "default_route_note"],
      DEFAULT_CONFIG.defaultRouteNote,
    ),
    defaultCheckinIntervalSeconds: numberValue(
      Object.keys(defaultsSource).length ? defaultsSource : source,
      [
        "defaultCheckinIntervalSeconds",
        "default_checkin_interval_seconds",
        "checkinIntervalSeconds",
      ],
      DEFAULT_CONFIG.defaultCheckinIntervalSeconds,
    ),
    defaultReminderLeadSeconds: numberValue(
      Object.keys(defaultsSource).length ? defaultsSource : source,
      ["defaultReminderLeadSeconds", "default_reminder_lead_seconds", "reminderLeadSeconds"],
      DEFAULT_CONFIG.defaultReminderLeadSeconds,
    ),
    defaultGraceSeconds: numberValue(
      Object.keys(defaultsSource).length ? defaultsSource : source,
      ["defaultGraceSeconds", "default_grace_seconds", "graceSeconds"],
      DEFAULT_CONFIG.defaultGraceSeconds,
    ),
    defaultFollowupSeconds: numberValue(
      Object.keys(defaultsSource).length ? defaultsSource : source,
      ["defaultFollowupSeconds", "default_followup_seconds", "followupSeconds"],
      DEFAULT_CONFIG.defaultFollowupSeconds,
    ),
    defaultLocationUploadSeconds: numberValue(
      Object.keys(defaultsSource).length ? defaultsSource : source,
      ["defaultLocationUploadSeconds", "default_location_upload_seconds", "locationUploadSeconds"],
      DEFAULT_CONFIG.defaultLocationUploadSeconds,
    ),
    maritimeRescuePhone: text(
      Object.keys(emergencyNumbersSource).length ? emergencyNumbersSource : source,
      ["maritimeRescuePhone", "maritime_rescue_phone", "maritimeRescue"],
      DEFAULT_CONFIG.maritimeRescuePhone,
    ),
    generalEmergencyPhone: text(
      Object.keys(emergencyNumbersSource).length ? emergencyNumbersSource : source,
      ["generalEmergencyPhone", "general_emergency_phone", "generalEmergency"],
      DEFAULT_CONFIG.generalEmergencyPhone,
    ),
    emergencyContact: {
      configured:
        typeof explicitContactConfigured === "boolean"
          ? explicitContactConfigured
          : maskedContactPhone !== null ||
            (contactName !== null && contactName.trim().toLowerCase() !== "not configured"),
      name: contactName,
      maskedPhone: maskedContactPhone,
    },
    emergencyContactChannels: normalizeContactChannels(
      contactChannelsText(
        contactSource,
        ["channels", "alertChannels", "alert_channels"],
        contactChannelsText(
          source,
          [
            "emergencyContactChannels",
            "emergency_contact_channels",
            "contactChannels",
            "contact_channels",
          ],
          DEFAULT_CONFIG.emergencyContactChannels,
        ),
      ),
    ),
    alertsLive: booleanValue(source, ["alertsLive", "alerts_live", "liveAlertsEnabled"]),
    appVersion: text(source, ["appVersion", "app_version"], DEFAULT_CONFIG.appVersion),
    environment: text(source, ["environment"], DEFAULT_CONFIG.environment),
  };
}

function normalizeIssue(value: unknown): PreflightIssue {
  const source = record(value);
  const fallback = typeof value === "string" ? value : "Preflight check failed.";
  return {
    code: text(source, ["code"], fallback),
    label: text(source, ["label", "message"], fallback),
    detail: text(source, ["detail", "message"], fallback),
  };
}

function normalizeCheck(value: unknown): PreflightCheck {
  const source = record(value);
  const rawState = text(source, ["state", "status"], "unknown");
  const state =
    rawState === "pass" || rawState === "warning" || rawState === "fail" ? rawState : "unknown";
  return {
    key: text(source, ["key", "code"], "unknown"),
    label: text(source, ["label", "name"], "System check"),
    state,
    detail: nullableText(source, ["detail", "message"]) ?? undefined,
  };
}

export function normalizePreflight(value: unknown): PreflightView {
  const source = record(value);
  const checksValue = valueFor(source, "checks");
  const checksSource = record(checksValue);
  const checkLabels: Record<string, string> = {
    serverReachable: "Server reachable",
    d1Reachable: "D1 database",
    schedulerHealthy: "Scheduler heartbeat",
    emergencyContactConfigured: "Emergency contact",
    contactChannelsValid: "Emergency-contact channel selection",
    contactPushConfigured: "Emergency-contact Web Push",
    contactPushSubscriptionCount: "Paired contact push subscriptions",
    contactPushTestConfirmed: "Explicit contact push test",
    realContactAlertPathReady: "Real emergency-contact alert path",
    testContactAlertPathReady: "Test emergency-contact alert path",
    smsProviderConfigured: "SMS provider",
    testSmsPathReady: "Test SMS path",
    pushConfigured: "Web Push server keys",
    pushSubscriptionCount: "Owner push subscriptions",
  };
  const normalizedChecks = Array.isArray(checksValue)
    ? checksValue.map(normalizeCheck)
    : Object.entries(record(checksValue)).map(([key, value]) => ({
        key,
        label: checkLabels[key] ?? key,
        state:
          value === true || (typeof value === "number" && value > 0)
            ? ("pass" as const)
            : value === false || value === 0
              ? ("warning" as const)
              : ("unknown" as const),
        ...(typeof value === "number"
          ? { detail: `${value} active subscription${value === 1 ? "" : "s"}` }
          : {}),
      }));
  const hardBlocks = arrayValue(source, ["hardBlocks", "hard_blocks"]).map(normalizeIssue);
  const warnings = arrayValue(source, ["warnings"]).map(normalizeIssue);
  return {
    canStartRealSession: booleanValue(source, ["canStartRealSession", "can_start_real_session"]),
    canStartTestSession: booleanValue(source, ["canStartTestSession", "can_start_test_session"]),
    schedulerHealthy: booleanValue(
      source,
      ["schedulerHealthy", "scheduler_healthy"],
      booleanValue(checksSource, ["schedulerHealthy", "scheduler_healthy"]),
    ),
    schedulerHeartbeatAt: nullableText(source, ["schedulerHeartbeatAt", "scheduler_heartbeat_at"]),
    emergencyContactConfigured: booleanValue(
      source,
      ["emergencyContactConfigured", "emergency_contact_configured"],
      booleanValue(checksSource, ["emergencyContactConfigured", "emergency_contact_configured"]),
    ),
    emergencyContactMasked: nullableText(source, [
      "emergencyContactMasked",
      "emergency_contact_masked",
    ]),
    contactChannelsValid: booleanValue(
      source,
      ["contactChannelsValid", "contact_channels_valid"],
      booleanValue(checksSource, ["contactChannelsValid", "contact_channels_valid"]),
    ),
    contactPushConfigured: booleanValue(
      source,
      ["contactPushConfigured", "contact_push_configured"],
      booleanValue(checksSource, ["contactPushConfigured", "contact_push_configured"]),
    ),
    contactPushSubscriptionCount: numberValue(
      source,
      ["contactPushSubscriptionCount", "contact_push_subscription_count"],
      numberValue(checksSource, [
        "contactPushSubscriptionCount",
        "contact_push_subscription_count",
      ]),
    ),
    contactPushTestConfirmed: booleanValue(
      source,
      ["contactPushTestConfirmed", "contact_push_test_confirmed"],
      booleanValue(checksSource, ["contactPushTestConfirmed", "contact_push_test_confirmed"]),
    ),
    realContactAlertPathReady: booleanValue(
      source,
      ["realContactAlertPathReady", "real_contact_alert_path_ready"],
      booleanValue(checksSource, ["realContactAlertPathReady", "real_contact_alert_path_ready"]),
    ),
    testContactAlertPathReady: booleanValue(
      source,
      ["testContactAlertPathReady", "test_contact_alert_path_ready"],
      booleanValue(checksSource, ["testContactAlertPathReady", "test_contact_alert_path_ready"]),
    ),
    lastConfirmedContactPushTestAt: nullableText(source, [
      "lastConfirmedContactPushTestAt",
      "last_confirmed_contact_push_test_at",
    ]),
    pushConfigured: booleanValue(
      source,
      ["pushConfigured", "push_configured"],
      booleanValue(checksSource, ["pushConfigured", "push_configured"]),
    ),
    pushSubscriptionCount: numberValue(
      source,
      ["pushSubscriptionCount", "push_subscription_count"],
      numberValue(checksSource, ["pushSubscriptionCount", "push_subscription_count"]),
    ),
    lastSuccessfulSmsTestAt: nullableText(source, [
      "lastSuccessfulSmsTestAt",
      "last_successful_sms_test_at",
    ]),
    hardBlocks,
    warnings,
    checks: normalizedChecks,
  };
}

export function normalizeHealth(value: unknown): HealthView {
  const source = record(value);
  const d1Status = text(source, ["d1Status", "d1_status"]);
  const d1Healthy =
    typeof valueFor(source, "d1Healthy", "d1_healthy") === "boolean"
      ? booleanValue(source, ["d1Healthy", "d1_healthy"])
      : d1Status
        ? d1Status === "reachable"
        : null;
  const latestAlert = record(valueFor(source, "latestAlertDelivery", "latest_alert_delivery"));
  return {
    status: text(source, ["status"], "unknown"),
    ready:
      typeof valueFor(source, "ready") === "boolean"
        ? booleanValue(source, ["ready"])
        : d1Healthy === true,
    environment: text(source, ["environment"], "unknown"),
    appVersion: text(source, ["appVersion", "app_version"], "unknown"),
    d1Healthy,
    schedulerHealthy: booleanValue(source, ["schedulerHealthy", "scheduler_healthy"]),
    schedulerHeartbeatAt: nullableText(source, ["schedulerHeartbeatAt", "scheduler_heartbeat_at"]),
    schedulerAgeSeconds: nullableNumber(source, ["schedulerAgeSeconds", "scheduler_age_seconds"]),
    activeSessionCount: nullableNumber(source, ["activeSessionCount", "active_session_count"]),
    lastSuccessfulSmsTestAt: nullableText(source, [
      "lastSuccessfulSmsTestAt",
      "last_successful_sms_test_at",
    ]),
    lastMockSmsTestAt: nullableText(source, ["lastMockSmsTestAt", "last_mock_sms_test_at"]),
    lastSuccessfulOwnerPushAt: nullableText(source, [
      "lastSuccessfulOwnerPushAt",
      "last_successful_owner_push_at",
    ]),
    latestAlertStatus:
      nullableText(source, ["latestAlertStatus", "latest_alert_status"]) ??
      nullableText(latestAlert, ["status"]),
    latestProviderDeliveryStatus:
      nullableText(source, ["latestProviderDeliveryStatus", "latest_provider_delivery_status"]) ??
      nullableText(latestAlert, ["provider_delivery_status", "providerDeliveryStatus"]),
    latestProviderErrorCode:
      nullableText(source, ["latestProviderErrorCode", "latest_provider_error_code"]) ??
      nullableText(latestAlert, ["last_error_code", "lastErrorCode"]),
    smsProvider: text(source, ["smsProvider", "sms_provider"], "unknown"),
    pushProvider: text(source, ["pushProvider", "push_provider"], "unknown"),
    vapidConfigured: booleanValue(source, ["vapidConfigured", "vapid_configured"]),
    testOnlyEnvironment: booleanValue(source, ["testOnlyEnvironment", "test_only_environment"]),
    liveAlertsEnabled: booleanValue(source, ["liveAlertsEnabled", "live_alerts_enabled"]),
    selectedContactChannels: normalizeContactChannels(
      contactChannelsText(
        source,
        ["selectedContactChannels", "selected_contact_channels"],
        DEFAULT_CONFIG.emergencyContactChannels,
      ),
    ),
    contactChannelsValid: booleanValue(source, ["contactChannelsValid", "contact_channels_valid"]),
    contactPushLiveEnabled: booleanValue(source, [
      "contactPushLiveEnabled",
      "contact_push_live_enabled",
    ]),
    contactPushSubscriptionCount: numberValue(source, [
      "contactPushSubscriptionCount",
      "contact_push_subscription_count",
    ]),
    lastConfirmedContactPushTestAt: nullableText(source, [
      "lastConfirmedContactPushTestAt",
      "last_confirmed_contact_push_test_at",
    ]),
    pushSubscriptionCount: numberValue(source, [
      "pushSubscriptionCount",
      "push_subscription_count",
    ]),
    retentionNextRunAt: nullableText(source, [
      "retentionNextRunAt",
      "retention_next_run_at",
      "retentionNextScheduledAt",
      "retention_next_scheduled_at",
    ]),
    retentionLastRunAt: nullableText(source, ["retentionLastRunAt", "retention_last_run_at"]),
  };
}

export function normalizeAuth(value: unknown): AuthSessionView {
  const source = record(value);
  const deviceSource = record(valueFor(source, "device"));
  let device: DeviceView | undefined;
  if (Object.keys(deviceSource).length > 0) {
    device = {
      id: text(deviceSource, ["id"]),
      label: text(deviceSource, ["label", "deviceLabel", "device_label"], "This device"),
      createdAt: nullableText(deviceSource, ["createdAt", "created_at"]) ?? undefined,
      expiresAt: nullableText(deviceSource, ["expiresAt", "expires_at"]) ?? undefined,
      lastSeenAt: nullableText(deviceSource, ["lastSeenAt", "last_seen_at"]) ?? undefined,
      current: booleanValue(deviceSource, ["current"]),
      disclaimerAcceptedAt: nullableText(deviceSource, [
        "disclaimerAcceptedAt",
        "disclaimer_accepted_at",
      ]),
    };
  }
  return {
    authenticated: booleanValue(source, ["authenticated"]),
    csrfToken: nullableText(source, ["csrfToken", "csrf_token"]) ?? undefined,
    device,
  };
}

export function normalizePublicStatus(value: unknown): PublicStatusView {
  const source = record(value);
  const sessionSource = record(valueFor(source, "session"));
  const session = normalizeSession(sessionSource) as PublicSessionView;
  const publicState = text(source, ["state"]);
  if (publicState === "ended") session.status = "ended";
  else if (publicState) session.alertState = normalizeAlertState(publicState);
  session.ownerDisplayName = text(
    sessionSource,
    ["ownerDisplayName", "owner_display_name"],
    text(source, ["ownerDisplayName", "owner_display_name"], "Sailor"),
  );
  session.publicStatusUrl =
    nullableText(sessionSource, ["publicStatusUrl", "public_status_url"]) ?? undefined;
  const numbersSource = record(valueFor(source, "emergencyNumbers", "emergency_numbers"));
  const emergencyNumbers: PublicEmergencyNumbers = {
    maritimeRescue: text(numbersSource, ["maritimeRescue", "maritime_rescue"], "+358 294 1000"),
    generalEmergency: text(numbersSource, ["generalEmergency", "general_emergency"], "112"),
  };
  return {
    session,
    locations: arrayValue(source, ["locations"])
      .map(normalizeLocation)
      .filter((location): location is LocationView => location !== null),
    emergencyNumbers,
    ownerPhone: nullableText(source, ["ownerPhone", "owner_phone"]),
  };
}
