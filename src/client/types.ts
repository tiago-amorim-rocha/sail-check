export type SessionStatus = "active" | "ended";
export type AlertState = "none" | "missed" | "sos" | "resolved";
export type EmergencyContactChannels = "sms" | "push" | "sms,push";

export type LocationSource = "start" | "checkin" | "foreground_watch" | "sos";

export interface LocationInput {
  clientPointId?: string;
  latitude: number;
  longitude: number;
  accuracyM: number;
  capturedAt: string;
  altitudeM?: number;
  speedMps?: number;
  headingDeg?: number;
}

export interface LocationView extends LocationInput {
  id?: string;
  source: LocationSource;
  receivedAt: string;
}

export interface BoatOption {
  name: string;
  model: string;
}

export interface SessionView {
  id: string;
  status: SessionStatus;
  testMode: boolean;
  contactChannels: EmergencyContactChannels;
  contactSmsRecipientMasked: string | null;
  contactPushRecipientCount: number;
  boatName: string;
  boatModel: string;
  homePort: string;
  routeNote: string;
  startedAt: string;
  expectedReturnAt: string;
  endedAt: string | null;
  checkinIntervalSeconds: number;
  reminderLeadSeconds: number;
  graceSeconds: number;
  followupSeconds: number;
  checkinCycle: number;
  lastCheckinAt: string | null;
  nextCheckinDueAt: string | null;
  lastClientContactAt: string | null;
  alertState: AlertState;
  firstAlertSentAt: string | null;
  alertStartedAt: string | null;
  followupAlertSentAt: string | null;
  contactNotifiedAt: string | null;
  resolvedAt: string | null;
  foregroundLocationEnabled: boolean;
  keepAwake: boolean;
  schedulerHealthy: boolean;
  schedulerHeartbeatAt: string | null;
  lastLocation: LocationView | null;
}

export interface DeviceView {
  id: string;
  label: string;
  createdAt?: string;
  expiresAt?: string;
  lastSeenAt?: string;
  current?: boolean;
  disclaimerAcceptedAt?: string | null;
}

export interface ContactDeviceView {
  id: string;
  label: string;
  createdAt: string | null;
  expiresAt: string | null;
  lastSeenAt: string | null;
  subscriptionCount: number;
  lastPushSuccessAt: string | null;
  lastConfirmedTestAt: string | null;
}

export interface AuthSessionView {
  authenticated: boolean;
  csrfToken?: string;
  device?: DeviceView;
}

export interface EmergencyContactView {
  configured: boolean;
  name: string | null;
  maskedPhone: string | null;
}

export interface AppConfig {
  ownerDisplayName: string;
  timeZone: string;
  homePort: string;
  boats: BoatOption[];
  defaultRouteNote: string;
  defaultCheckinIntervalSeconds: number;
  defaultReminderLeadSeconds: number;
  defaultGraceSeconds: number;
  defaultFollowupSeconds: number;
  defaultLocationUploadSeconds: number;
  maritimeRescuePhone: string;
  generalEmergencyPhone: string;
  emergencyContact: EmergencyContactView;
  emergencyContactChannels: EmergencyContactChannels;
  alertsLive: boolean;
  appVersion: string;
  environment: string;
}

export interface PreflightIssue {
  code: string;
  label: string;
  detail: string;
}

export interface PreflightCheck {
  key: string;
  label: string;
  state: "pass" | "warning" | "fail" | "unknown";
  detail?: string;
}

export interface PreflightView {
  canStartRealSession: boolean;
  canStartTestSession: boolean;
  schedulerHealthy: boolean;
  schedulerHeartbeatAt: string | null;
  emergencyContactConfigured: boolean;
  emergencyContactMasked: string | null;
  contactChannelsValid: boolean;
  contactPushConfigured: boolean;
  contactPushSubscriptionCount: number;
  contactPushTestConfirmed: boolean;
  realContactAlertPathReady: boolean;
  testContactAlertPathReady: boolean;
  lastConfirmedContactPushTestAt: string | null;
  pushConfigured: boolean;
  pushSubscriptionCount: number;
  lastSuccessfulSmsTestAt: string | null;
  hardBlocks: PreflightIssue[];
  warnings: PreflightIssue[];
  checks: PreflightCheck[];
}

export interface HealthView {
  status: string;
  ready: boolean;
  environment: string;
  appVersion: string;
  d1Healthy: boolean | null;
  schedulerHealthy: boolean;
  schedulerHeartbeatAt: string | null;
  schedulerAgeSeconds: number | null;
  activeSessionCount: number | null;
  lastSuccessfulSmsTestAt: string | null;
  lastMockSmsTestAt: string | null;
  lastSuccessfulOwnerPushAt: string | null;
  latestAlertStatus: string | null;
  latestProviderDeliveryStatus: string | null;
  latestProviderErrorCode: string | null;
  smsProvider: string;
  pushProvider: string;
  vapidConfigured: boolean;
  testOnlyEnvironment: boolean;
  liveAlertsEnabled: boolean;
  selectedContactChannels: EmergencyContactChannels;
  contactChannelsValid: boolean;
  contactPushLiveEnabled: boolean;
  contactPushSubscriptionCount: number;
  lastConfirmedContactPushTestAt: string | null;
  pushSubscriptionCount: number;
  retentionNextRunAt: string | null;
  retentionLastRunAt: string | null;
}

export interface PublicEmergencyNumbers {
  maritimeRescue: string;
  generalEmergency: string;
}

export interface PublicSessionView extends SessionView {
  ownerDisplayName: string;
  publicStatusUrl?: string;
}

export interface PublicStatusView {
  session: PublicSessionView;
  locations: LocationView[];
  emergencyNumbers: PublicEmergencyNumbers;
  ownerPhone: string | null;
}

export interface StartSessionInput {
  boatName: string;
  boatModel: string;
  homePort: string;
  routeNote: string;
  expectedReturnAt: string;
  checkinIntervalSeconds: number;
  graceSeconds: number;
  foregroundLocationEnabled: boolean;
  keepAwake: boolean;
  testMode: boolean;
  notifyContactAtStart: boolean;
  acknowledgedWarnings: string[];
  initialLocation?: LocationInput;
}

export type ApiErrorShape = {
  code: string;
  message: string;
  retryable?: boolean;
  details?: unknown;
};

export type ApiEnvelope<T> =
  | { ok: true; data: T; serverTime: string }
  | { ok: false; error: ApiErrorShape; serverTime: string };
