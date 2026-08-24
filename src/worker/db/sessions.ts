import { DEFAULTS } from "../../shared/constants";
import type { EmergencyContactChannels, LocationView, SessionView } from "../../shared/types/api";
import { isFresh } from "../services/clock";

export type SessionRow = {
  id: string;
  status: "active" | "ended";
  mode: "real" | "test";
  contact_channels: EmergencyContactChannels;
  contact_sms_recipient: string | null;
  alert_state: "none" | "missed" | "sos" | "resolved";
  boat_name: string;
  boat_model: string;
  home_port: string;
  route_note: string;
  started_at: string;
  expected_return_at: string;
  ended_at: string | null;
  checkin_interval_seconds: number;
  reminder_lead_seconds: number;
  grace_seconds: number;
  followup_seconds: number;
  checkin_cycle: number;
  last_checkin_at: string;
  next_checkin_due_at: string | null;
  last_client_contact_at: string;
  last_location_at: string | null;
  first_alert_sent_at: string | null;
  followup_alert_sent_at: string | null;
  resolved_at: string | null;
  public_token_selector: string | null;
  public_token_hash: string | null;
  public_token_version: number;
  public_token_expires_at: string;
  foreground_location_enabled: number;
  keep_awake: number;
  sos_request_id: string | null;
  contact_notified_at: string | null;
  created_at: string;
  updated_at: string;
};

export type OwnerSessionView = SessionView & {
  contactSmsRecipientMasked: string | null;
  contactPushRecipientCount: number;
};

type LocationRow = {
  id: string;
  source: LocationView["source"];
  captured_at: string;
  received_at: string;
  latitude: number;
  longitude: number;
  accuracy_m: number;
  altitude_m: number | null;
  speed_mps: number | null;
  heading_deg: number | null;
};

export async function getSchedulerHeartbeat(db: D1Database): Promise<string | null> {
  const row = await db
    .prepare("SELECT value FROM system_health WHERE key = 'scheduler_last_success_at'")
    .first<{ value: string }>();
  return row?.value ?? null;
}

export async function getActiveSessionRow(db: D1Database): Promise<SessionRow | null> {
  return db
    .prepare("SELECT * FROM sailing_sessions WHERE status = 'active' LIMIT 1")
    .first<SessionRow>();
}

export async function getSessionRow(db: D1Database, id: string): Promise<SessionRow | null> {
  return db.prepare("SELECT * FROM sailing_sessions WHERE id = ?").bind(id).first<SessionRow>();
}

export async function getLatestLocation(
  db: D1Database,
  sessionId: string,
): Promise<LocationView | null> {
  const row = await db
    .prepare(
      `SELECT id, source, captured_at, received_at, latitude, longitude, accuracy_m,
              altitude_m, speed_mps, heading_deg
         FROM locations WHERE sailing_session_id = ?
        ORDER BY MIN(captured_at, received_at) DESC, received_at DESC, id DESC LIMIT 1`,
    )
    .bind(sessionId)
    .first<LocationRow>();
  return row ? locationRowToView(row) : null;
}

export async function listLocations(
  db: D1Database,
  sessionId: string,
  limit = 200,
): Promise<LocationView[]> {
  const rows = await db
    .prepare(
      `SELECT id, source, captured_at, received_at, latitude, longitude, accuracy_m,
              altitude_m, speed_mps, heading_deg
         FROM locations WHERE sailing_session_id = ?
        ORDER BY MIN(captured_at, received_at) DESC, received_at DESC, id DESC LIMIT ?`,
    )
    .bind(sessionId, limit)
    .all<LocationRow>();
  return rows.results.map(locationRowToView).reverse();
}

function locationRowToView(row: LocationRow): LocationView {
  return {
    id: row.id,
    source: row.source,
    capturedAt: row.captured_at,
    receivedAt: row.received_at,
    latitude: row.latitude,
    longitude: row.longitude,
    accuracyM: row.accuracy_m,
    altitudeM: row.altitude_m,
    speedMps: row.speed_mps,
    headingDeg: row.heading_deg,
  };
}

export async function sessionRowToView(
  db: D1Database,
  row: SessionRow,
  now = new Date(),
): Promise<SessionView> {
  const [latestLocation, schedulerHeartbeatAt, sosReceipt] = await Promise.all([
    getLatestLocation(db, row.id),
    getSchedulerHeartbeat(db),
    row.alert_state === "sos" && row.sos_request_id
      ? db
          .prepare(
            `SELECT accepted_at FROM sos_receipts
              WHERE sailing_session_id = ? AND client_request_id = ?`,
          )
          .bind(row.id, row.sos_request_id)
          .first<{ accepted_at: string }>()
      : Promise.resolve(null),
  ]);
  const missedThresholdMs = row.next_checkin_due_at
    ? Date.parse(row.next_checkin_due_at) + row.grace_seconds * 1_000
    : Number.NaN;
  const missedAt = Number.isFinite(missedThresholdMs)
    ? new Date(missedThresholdMs).toISOString()
    : null;
  const alertStartedAt =
    row.alert_state === "sos"
      ? (sosReceipt?.accepted_at ?? null)
      : row.alert_state === "missed"
        ? missedAt
        : null;
  return {
    id: row.id,
    status: row.status,
    mode: row.mode,
    contactChannels: row.contact_channels,
    alertState: row.alert_state,
    boatName: row.boat_name,
    boatModel: row.boat_model,
    homePort: row.home_port,
    routeNote: row.route_note,
    startedAt: row.started_at,
    expectedReturnAt: row.expected_return_at,
    endedAt: row.ended_at,
    checkinIntervalSeconds: row.checkin_interval_seconds,
    reminderLeadSeconds: row.reminder_lead_seconds,
    graceSeconds: row.grace_seconds,
    followupSeconds: row.followup_seconds,
    checkinCycle: row.checkin_cycle,
    lastCheckinAt: row.last_checkin_at,
    nextCheckinDueAt: row.next_checkin_due_at,
    lastClientContactAt: row.last_client_contact_at,
    lastLocationAt: row.last_location_at,
    firstAlertSentAt: row.first_alert_sent_at,
    alertStartedAt,
    followupAlertSentAt: row.followup_alert_sent_at,
    contactNotifiedAt: row.contact_notified_at,
    resolvedAt: row.resolved_at,
    foregroundLocationEnabled: row.foreground_location_enabled === 1,
    keepAwake: row.keep_awake === 1,
    schedulerHealthy: isFresh(schedulerHeartbeatAt, now, DEFAULTS.schedulerHealthySeconds),
    schedulerHeartbeatAt,
    latestLocation,
  };
}

function maskPrivatePhone(value: string | null): string | null {
  if (!value) return null;
  const visible = value.slice(-3);
  return `${value.startsWith("+") ? "+" : ""}${"•".repeat(Math.max(4, value.length - visible.length - 1))}${visible}`;
}

export async function sessionRowToOwnerView(
  db: D1Database,
  row: SessionRow,
  now = new Date(),
): Promise<OwnerSessionView> {
  const [session, pushRecipients] = await Promise.all([
    sessionRowToView(db, row, now),
    db
      .prepare(
        `SELECT COUNT(*) AS count
           FROM sailing_session_contact_push_recipients
          WHERE sailing_session_id = ?`,
      )
      .bind(row.id)
      .first<{ count: number }>(),
  ]);
  return {
    ...session,
    contactSmsRecipientMasked: maskPrivatePhone(row.contact_sms_recipient),
    contactPushRecipientCount: pushRecipients?.count ?? 0,
  };
}
