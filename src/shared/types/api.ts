export type ApiSuccess<T> = {
  ok: true;
  data: T;
  serverTime: string;
};

export type ApiFailure = {
  ok: false;
  error: {
    code: string;
    message: string;
    retryable?: boolean;
    details?: unknown;
  };
  serverTime: string;
};

export type ApiEnvelope<T> = ApiSuccess<T> | ApiFailure;

export type SessionStatus = "active" | "ended";
export type AlertState = "none" | "missed" | "sos" | "resolved";
export type SessionMode = "real" | "test";
export type EmergencyContactChannels = "sms" | "push" | "sms,push";
export type LocationSource = "start" | "checkin" | "foreground_watch" | "sos";

export type LocationView = {
  id: string;
  source: LocationSource;
  capturedAt: string;
  receivedAt: string;
  latitude: number;
  longitude: number;
  accuracyM: number;
  altitudeM: number | null;
  speedMps: number | null;
  headingDeg: number | null;
};

export type SessionView = {
  id: string;
  status: SessionStatus;
  mode: SessionMode;
  contactChannels: EmergencyContactChannels;
  alertState: AlertState;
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
  lastCheckinAt: string;
  nextCheckinDueAt: string | null;
  lastClientContactAt: string;
  lastLocationAt: string | null;
  firstAlertSentAt: string | null;
  alertStartedAt: string | null;
  followupAlertSentAt: string | null;
  contactNotifiedAt: string | null;
  resolvedAt: string | null;
  foregroundLocationEnabled: boolean;
  keepAwake: boolean;
  schedulerHealthy: boolean;
  schedulerHeartbeatAt: string | null;
  latestLocation: LocationView | null;
};
