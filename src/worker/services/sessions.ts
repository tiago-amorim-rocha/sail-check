import { DEFAULTS, TEST_TIMINGS } from "../../shared/constants";
import { configuredContactAlertChannels } from "../alerts/contact-channels";
import { contactDeliveryStatements, enqueueContactDeliveries } from "../alerts/contact-deliveries";
import type { CheckinInput, LocationInput, StartSessionInput } from "../../shared/schemas/api";
import type { EmergencyContactChannels, LocationSource } from "../../shared/types/api";
import {
  getActiveSessionRow,
  getSessionRow,
  type OwnerSessionView,
  sessionRowToOwnerView,
  type SessionRow,
} from "../db/sessions";
import type { Env } from "../env";
import { HttpError } from "../routes/http";
import { buildPublicToken, randomId, randomToken, sha256 } from "../security/crypto";
import {
  buildSessionPushSnapshotPlan,
  sessionPushEligibility,
  sessionPushSnapshotStatement,
} from "../push/session-recipients";
import { addSeconds } from "./clock";
import { buildPreflight } from "./preflight";
import { retentionPolicy } from "./retention-policy";

function isLocationTimeUsable(
  location: LocationInput,
  now: Date,
  maximumAgeMs = 24 * 60 * 60_000,
): boolean {
  const captured = Date.parse(location.capturedAt);
  return (
    Number.isFinite(captured) &&
    captured <= now.getTime() + 5 * 60_000 &&
    captured >= now.getTime() - maximumAgeMs
  );
}

function normalizedLocation(
  location: LocationInput | undefined,
  now: Date,
  maximumAgeMs?: number,
): LocationInput | undefined {
  if (!location || !isLocationTimeUsable(location, now, maximumAgeMs)) return undefined;
  return { ...location, capturedAt: new Date(location.capturedAt).toISOString() };
}

function effectiveLocationAt(location: LocationInput, receivedAt: string): string {
  return new Date(Math.min(Date.parse(location.capturedAt), Date.parse(receivedAt))).toISOString();
}

function locationStatement(
  env: Env,
  sessionId: string,
  source: LocationSource,
  location: LocationInput,
  receivedAt: string,
): D1PreparedStatement {
  return env.DB.prepare(
    `INSERT OR IGNORE INTO locations(
       id, client_point_id, sailing_session_id, source, captured_at, received_at,
       latitude, longitude, accuracy_m, altitude_m, speed_mps, heading_deg
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(
    randomId(),
    location.clientPointId ?? null,
    sessionId,
    source,
    location.capturedAt,
    receivedAt,
    location.latitude,
    location.longitude,
    location.accuracyM,
    location.altitudeM ?? null,
    location.speedMps ?? null,
    location.headingDeg ?? null,
  );
}

function acceptedCheckinLocationStatement(
  env: Env,
  sessionId: string,
  clientRequestId: string,
  location: LocationInput,
  receivedAt: string,
  resultingCycle: number,
): D1PreparedStatement {
  return env.DB.prepare(
    `INSERT OR IGNORE INTO locations(
       id, client_point_id, sailing_session_id, source, captured_at, received_at,
       latitude, longitude, accuracy_m, altitude_m, speed_mps, heading_deg
     )
     SELECT ?, ?, ?, 'checkin', ?, ?, ?, ?, ?, ?, ?, ?
      WHERE EXISTS (
        SELECT 1 FROM checkin_receipts
         WHERE sailing_session_id = ? AND client_request_id = ?
           AND accepted_at = ? AND resulting_cycle = ?
      )`,
  ).bind(
    randomId(),
    // The check-in request ID is already the authoritative idempotency key.
    // Using it for the point prevents a reused client point ID from making an
    // accepted check-in falsely report that a fresh location was stored.
    `checkin:${clientRequestId}`,
    sessionId,
    location.capturedAt,
    receivedAt,
    location.latitude,
    location.longitude,
    location.accuracyM,
    location.altitudeM ?? null,
    location.speedMps ?? null,
    location.headingDeg ?? null,
    sessionId,
    clientRequestId,
    receivedAt,
    resultingCycle,
  );
}

function acceptedSosLocationStatement(
  env: Env,
  sessionId: string,
  clientRequestId: string,
  location: LocationInput,
  receivedAt: string,
  checkinCycle: number,
): D1PreparedStatement {
  return env.DB.prepare(
    `INSERT OR IGNORE INTO locations(
       id, client_point_id, sailing_session_id, source, captured_at, received_at,
       latitude, longitude, accuracy_m, altitude_m, speed_mps, heading_deg
     )
     SELECT ?, ?, ?, 'sos', ?, ?, ?, ?, ?, ?, ?, ?
      WHERE EXISTS (
        SELECT 1 FROM sos_receipts
         WHERE sailing_session_id = ? AND client_request_id = ?
           AND accepted_at = ? AND checkin_cycle = ?
      )`,
  ).bind(
    randomId(),
    // SOS receipt idempotency owns this point for the same reason as check-ins.
    `sos:${clientRequestId}`,
    sessionId,
    location.capturedAt,
    receivedAt,
    location.latitude,
    location.longitude,
    location.accuracyM,
    location.altitudeM ?? null,
    location.speedMps ?? null,
    location.headingDeg ?? null,
    sessionId,
    clientRequestId,
    receivedAt,
    checkinCycle,
  );
}

function activeSosLocationStatement(
  env: Env,
  sessionId: string,
  clientRequestId: string,
  location: LocationInput,
  receivedAt: string,
  checkinCycle: number,
): D1PreparedStatement {
  return env.DB.prepare(
    `INSERT OR IGNORE INTO locations(
       id, client_point_id, sailing_session_id, source, captured_at, received_at,
       latitude, longitude, accuracy_m, altitude_m, speed_mps, heading_deg
     )
     SELECT ?, ?, ?, 'sos', ?, ?, ?, ?, ?, ?, ?, ?
      WHERE EXISTS (
        SELECT 1 FROM sailing_sessions
         WHERE id = ? AND status = 'active' AND checkin_cycle = ? AND alert_state = 'sos'
      )`,
  ).bind(
    randomId(),
    `sos:${clientRequestId}`,
    sessionId,
    location.capturedAt,
    receivedAt,
    location.latitude,
    location.longitude,
    location.accuracyM,
    location.altitudeM ?? null,
    location.speedMps ?? null,
    location.headingDeg ?? null,
    sessionId,
    checkinCycle,
  );
}

type StoredSosLocation = {
  source: string;
  captured_at: string;
  received_at: string;
  latitude: number;
  longitude: number;
  accuracy_m: number;
  altitude_m: number | null;
  speed_mps: number | null;
  heading_deg: number | null;
};

function canonicalLocationPayload(location: LocationInput | undefined): LocationInput | undefined {
  if (!location) return undefined;
  const capturedAt = Date.parse(location.capturedAt);
  if (!Number.isFinite(capturedAt)) return undefined;
  return { ...location, capturedAt: new Date(capturedAt).toISOString() };
}

function storedSosLocationMatches(stored: StoredSosLocation, location: LocationInput): boolean {
  return (
    stored.source === "sos" &&
    stored.captured_at === location.capturedAt &&
    stored.latitude === location.latitude &&
    stored.longitude === location.longitude &&
    stored.accuracy_m === location.accuracyM &&
    stored.altitude_m === (location.altitudeM ?? null) &&
    stored.speed_mps === (location.speedMps ?? null) &&
    stored.heading_deg === (location.headingDeg ?? null)
  );
}

async function storedSosLocation(
  env: Env,
  sessionId: string,
  clientRequestId: string,
): Promise<StoredSosLocation | null> {
  return env.DB.prepare(
    `SELECT source, captured_at, received_at, latitude, longitude, accuracy_m,
            altitude_m, speed_mps, heading_deg
       FROM locations
      WHERE sailing_session_id = ? AND client_point_id = ?`,
  )
    .bind(sessionId, `sos:${clientRequestId}`)
    .first<StoredSosLocation>();
}

function activeSosMetadataStatement(
  env: Env,
  sessionId: string,
  clientRequestId: string,
  location: LocationInput | undefined,
  nowIso: string,
  checkinCycle: number,
): D1PreparedStatement {
  if (!location) {
    return env.DB.prepare(
      `UPDATE sailing_sessions SET last_client_contact_at = ?, updated_at = ?
        WHERE id = ? AND status = 'active' AND checkin_cycle = ? AND alert_state = 'sos'
          AND NOT EXISTS (
            SELECT 1 FROM locations
             WHERE sailing_session_id = ? AND client_point_id = ?
          )`,
    ).bind(nowIso, nowIso, sessionId, checkinCycle, sessionId, `sos:${clientRequestId}`);
  }
  return env.DB.prepare(
    `WITH exact_point AS (
       SELECT min(captured_at, received_at) AS effective_at
         FROM locations
        WHERE sailing_session_id = ? AND client_point_id = ? AND source = 'sos'
          AND captured_at = ? AND latitude = ? AND longitude = ? AND accuracy_m = ?
          AND altitude_m IS ? AND speed_mps IS ? AND heading_deg IS ?
        LIMIT 1
     )
     UPDATE sailing_sessions SET
       last_client_contact_at = ?,
       last_location_at = CASE
         WHEN last_location_at IS NULL OR (SELECT effective_at FROM exact_point) > last_location_at
           THEN (SELECT effective_at FROM exact_point)
         ELSE last_location_at END,
       updated_at = ?
      WHERE id = ? AND status = 'active' AND checkin_cycle = ? AND alert_state = 'sos'
        AND EXISTS (SELECT 1 FROM exact_point)`,
  ).bind(
    sessionId,
    `sos:${clientRequestId}`,
    location.capturedAt,
    location.latitude,
    location.longitude,
    location.accuracyM,
    location.altitudeM ?? null,
    location.speedMps ?? null,
    location.headingDeg ?? null,
    nowIso,
    nowIso,
    sessionId,
    checkinCycle,
  );
}

function activeForegroundLocationStatement(
  env: Env,
  sessionId: string,
  location: LocationInput & { clientPointId: string },
  receivedAt: string,
): D1PreparedStatement {
  return env.DB.prepare(
    `INSERT OR IGNORE INTO locations(
       id, client_point_id, sailing_session_id, source, captured_at, received_at,
       latitude, longitude, accuracy_m, altitude_m, speed_mps, heading_deg
     )
     SELECT ?, ?, ?, 'foreground_watch', ?, ?, ?, ?, ?, ?, ?, ?
      WHERE EXISTS (
        SELECT 1 FROM sailing_sessions
         WHERE id = ? AND status = 'active' AND foreground_location_enabled = 1
      )`,
  ).bind(
    randomId(),
    location.clientPointId,
    sessionId,
    location.capturedAt,
    receivedAt,
    location.latitude,
    location.longitude,
    location.accuracyM,
    location.altitudeM ?? null,
    location.speedMps ?? null,
    location.headingDeg ?? null,
    sessionId,
  );
}

async function publicLinkForRow(env: Env, row: SessionRow): Promise<string | null> {
  if (!row.public_token_selector || !row.public_token_hash) return null;
  const token = await buildPublicToken(
    env.TOKEN_HASH_SECRET,
    row.id,
    row.public_token_selector,
    row.public_token_version,
  );
  return `${env.APP_ORIGIN.replace(/\/$/u, "")}/s/${encodeURIComponent(token)}`;
}

type ContactIncident = {
  checkin_cycle: number;
  channel: "sms" | "push";
  recipient_key: string;
};

async function acceptedContactIncidentResolutionStatements(
  env: Env,
  sessionId: string,
  alertTypes: Array<"missed" | "followup" | "sos" | "start_link">,
  requiredSessionState: "resolved" | "ended",
  nowIso: string,
): Promise<D1PreparedStatement[]> {
  if (alertTypes.length === 0) return [];
  const placeholders = alertTypes.map(() => "?").join(", ");
  const incidents = await env.DB.prepare(
    `SELECT DISTINCT checkin_cycle, channel, recipient_key
       FROM alert_deliveries
      WHERE sailing_session_id = ? AND recipient_kind = 'emergency_contact'
        AND alert_type IN (${placeholders}) AND status IN ('accepted', 'ambiguous')`,
  )
    .bind(sessionId, ...alertTypes)
    .all<ContactIncident>();
  return incidents.results.map((incident) =>
    env.DB.prepare(
      `INSERT OR IGNORE INTO alert_deliveries(
        id, sailing_session_id, checkin_cycle, alert_type, channel, recipient_kind,
        recipient_key, status, next_attempt_at, created_at
      )
      SELECT ?, ?, ?, 'resolution', ?, 'emergency_contact', ?, 'pending', ?, ?
       WHERE EXISTS (
         SELECT 1 FROM sailing_sessions
          WHERE id = ? AND ${
            requiredSessionState === "ended" ? "status = 'ended'" : "alert_state = 'resolved'"
          }
       )`,
    ).bind(
      randomId(),
      sessionId,
      incident.checkin_cycle,
      incident.channel,
      incident.recipient_key,
      nowIso,
      nowIso,
      sessionId,
    ),
  );
}

async function ensureSosAlertJobs(
  env: Env,
  row: SessionRow,
  checkinCycle: number,
  nowIso: string,
): Promise<boolean> {
  if (row.status === "active" && row.alert_state === "sos") {
    await enqueueContactDeliveries(env, {
      sessionId: row.id,
      checkinCycle,
      alertType: "sos",
      contactChannels: row.contact_channels,
      sessionMode: row.mode,
      nowIso,
    });
  }
  const queued = await env.DB.prepare(
    `SELECT id FROM alert_deliveries
      WHERE sailing_session_id = ? AND checkin_cycle = ? AND alert_type = 'sos'
        AND recipient_kind = 'emergency_contact'
      LIMIT 1`,
  )
    .bind(row.id, checkinCycle)
    .first<{ id: string }>();
  return Boolean(queued);
}

export async function startSession(
  env: Env,
  input: StartSessionInput,
  now = new Date(),
): Promise<{
  session: OwnerSessionView;
  publicStatusUrl: string;
  locationUpdated: boolean;
  locationWarning?: string;
}> {
  const preflight = await buildPreflight(env, now);
  const modeAllowed = input.testMode
    ? preflight.canStartTestSession
    : preflight.canStartRealSession;
  if (!modeAllowed) {
    const relevantBlocks = input.testMode
      ? preflight.hardBlocks.filter(
          (issue) =>
            ![
              "LIVE_CONTACT_PATH_UNAVAILABLE",
              "CONTACT_PUSH_TEST_STALE",
              "TEST_ONLY_ENVIRONMENT",
            ].includes(issue.code),
        )
      : preflight.hardBlocks.filter((issue) => issue.code !== "TEST_CONTACT_PATH_UNAVAILABLE");
    throw new HttpError(
      503,
      "PREFLIGHT_BLOCKED",
      "Server safety preflight failed.",
      true,
      relevantBlocks,
    );
  }
  const expectedReturn = new Date(input.expectedReturnAt);
  if (
    expectedReturn.getTime() <= now.getTime() ||
    expectedReturn.getTime() > now.getTime() + 7 * 24 * 60 * 60_000
  ) {
    throw new HttpError(
      422,
      "INVALID_EXPECTED_RETURN",
      "Expected return must be in the future and within seven days.",
    );
  }
  if (input.testMode) {
    if (
      input.checkinIntervalSeconds !== TEST_TIMINGS.checkinIntervalSeconds ||
      input.graceSeconds !== TEST_TIMINGS.graceSeconds
    ) {
      throw new HttpError(
        422,
        "INVALID_TEST_TIMINGS",
        "Test sessions must use the isolated accelerated timings.",
      );
    }
  } else if (
    input.checkinIntervalSeconds === TEST_TIMINGS.checkinIntervalSeconds ||
    input.graceSeconds === TEST_TIMINGS.graceSeconds
  ) {
    throw new HttpError(
      422,
      "TEST_TIMING_FOR_REAL_SESSION",
      "Accelerated timings require Test Mode.",
    );
  }
  const contactChannels = configuredContactAlertChannels(env);
  if (!contactChannels.valid) {
    throw new HttpError(
      503,
      "CONTACT_CHANNELS_INVALID",
      "The server emergency-contact channel policy is invalid.",
    );
  }
  const sessionContactChannels = contactChannels.canonical as EmergencyContactChannels;
  const contactSmsRecipient = contactChannels.channels.includes("sms")
    ? (env.EMERGENCY_CONTACT_PHONE_E164 ?? null)
    : null;
  const initialLocation = normalizedLocation(input.initialLocation, now, 5 * 60_000);
  const requiredAcknowledgements = [
    ...(!initialLocation ? ["GPS_UNAVAILABLE"] : []),
    ...(!preflight.checks.pushConfigured ? ["PUSH_UNAVAILABLE"] : []),
  ];
  const missingAcknowledgements = requiredAcknowledgements.filter(
    (code) => !input.acknowledgedWarnings.includes(code),
  );
  if (missingAcknowledgements.length > 0) {
    throw new HttpError(
      422,
      "DEGRADED_CONFIRMATION_REQUIRED",
      "Starting without GPS or owner push reminders requires explicit confirmation.",
      false,
      missingAcknowledgements,
    );
  }
  const existing = await getActiveSessionRow(env.DB);
  if (existing)
    throw new HttpError(409, "ACTIVE_SESSION_EXISTS", "Only one sailing session may be active.");

  const id = randomId();
  const selector = randomToken(32);
  const publicToken = await buildPublicToken(env.TOKEN_HASH_SECRET, id, selector, 1);
  const publicTokenHash = await sha256(`${env.TOKEN_HASH_SECRET}:${publicToken}`);
  const nowIso = now.toISOString();
  const interval = input.checkinIntervalSeconds;
  const reminderLead = input.testMode
    ? TEST_TIMINGS.reminderLeadSeconds
    : DEFAULTS.reminderLeadSeconds;
  const followup = input.testMode ? TEST_TIMINGS.followupSeconds : DEFAULTS.followupSeconds;
  const contactPushSelected = contactChannels.channels.includes("push");
  const pushSnapshotPlan = contactPushSelected
    ? await buildSessionPushSnapshotPlan(env, {
        mode: input.testMode ? "test" : "real",
        now,
        expectedReturnAt: expectedReturn,
        graceSeconds: input.graceSeconds,
        followupSeconds: followup,
      })
    : null;
  const pushEligibility = pushSnapshotPlan
    ? sessionPushEligibility(pushSnapshotPlan)
    : { sql: "1 = 1", bindings: [] };
  const deadline = addSeconds(now, interval).toISOString();
  const activeTokenExpiry = new Date(now.getTime() + 30 * 24 * 60 * 60_000).toISOString();
  const initialLocationAt = initialLocation ? effectiveLocationAt(initialLocation, nowIso) : null;
  const statements: D1PreparedStatement[] = [
    env.DB.prepare(
      `INSERT INTO sailing_sessions(
        id, status, mode, contact_channels, contact_sms_recipient, alert_state,
        boat_name, boat_model, home_port, route_note,
        started_at, expected_return_at, checkin_interval_seconds, reminder_lead_seconds,
        grace_seconds, followup_seconds, checkin_cycle, last_checkin_at, next_checkin_due_at,
        last_client_contact_at, last_location_at, public_token_selector, public_token_hash,
        public_token_expires_at, foreground_location_enabled, keep_awake, created_at, updated_at
      ) SELECT ?, 'active', ?, ?, ?, 'none', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
        WHERE ${pushEligibility.sql}`,
    ).bind(
      id,
      input.testMode ? "test" : "real",
      sessionContactChannels,
      contactSmsRecipient,
      input.boatName,
      input.boatModel,
      input.homePort,
      input.routeNote,
      nowIso,
      expectedReturn.toISOString(),
      interval,
      reminderLead,
      input.graceSeconds,
      followup,
      nowIso,
      deadline,
      nowIso,
      initialLocationAt,
      selector,
      publicTokenHash,
      activeTokenExpiry,
      input.foregroundLocationEnabled ? 1 : 0,
      input.keepAwake ? 1 : 0,
      nowIso,
      nowIso,
      ...pushEligibility.bindings,
    ),
  ];
  if (pushSnapshotPlan) {
    statements.push(sessionPushSnapshotStatement(env, id, pushSnapshotPlan));
  }
  if (initialLocation) {
    statements.push(locationStatement(env, id, "start", initialLocation, nowIso));
  }
  if (input.notifyContactAtStart) {
    statements.push(
      ...(await contactDeliveryStatements(env, {
        sessionId: id,
        checkinCycle: 1,
        alertType: "start_link",
        contactChannels: sessionContactChannels,
        sessionMode: input.testMode ? "test" : "real",
        nowIso,
      })),
    );
  }
  try {
    await env.DB.batch(statements);
  } catch (error) {
    const active = await getActiveSessionRow(env.DB);
    if (active && active.id !== id)
      throw new HttpError(409, "ACTIVE_SESSION_EXISTS", "Only one sailing session may be active.");
    if (contactPushSelected) {
      throw new HttpError(
        503,
        "CONTACT_PUSH_READINESS_CHANGED",
        "Emergency-contact push readiness changed while the session was starting. No session was started; run preflight again.",
        true,
      );
    }
    throw error;
  }
  const row = await getSessionRow(env.DB, id);
  if (!row) {
    if (contactPushSelected) {
      throw new HttpError(
        503,
        "CONTACT_PUSH_READINESS_CHANGED",
        "Emergency-contact push readiness changed while the session was starting. No session was started; run preflight again.",
        true,
      );
    }
    throw new HttpError(
      500,
      "SESSION_WRITE_FAILED",
      "The server could not confirm the new session.",
      true,
    );
  }
  return {
    session: await sessionRowToOwnerView(env.DB, row, now),
    publicStatusUrl: `${env.APP_ORIGIN.replace(/\/$/u, "")}/s/${encodeURIComponent(publicToken)}`,
    locationUpdated: Boolean(initialLocation),
    ...(input.initialLocation && !initialLocation
      ? { locationWarning: "The GPS point had an unusable device timestamp and was not stored." }
      : {}),
  };
}

export async function checkIn(
  env: Env,
  sessionId: string,
  input: CheckinInput,
  now = new Date(),
): Promise<{
  session: OwnerSessionView;
  locationUpdated: boolean;
  idempotentReplay: boolean;
  locationWarning?: string;
}> {
  const prior = await env.DB.prepare(
    `SELECT location_updated, resulting_cycle FROM checkin_receipts
      WHERE sailing_session_id = ? AND client_request_id = ?`,
  )
    .bind(sessionId, input.clientRequestId)
    .first<{ location_updated: number; resulting_cycle: number }>();
  if (prior) {
    const replayRow = await getSessionRow(env.DB, sessionId);
    if (!replayRow) throw new HttpError(404, "SESSION_NOT_FOUND", "Sailing session was not found.");
    if (replayRow.checkin_cycle < prior.resulting_cycle) {
      throw new HttpError(
        409,
        "CHECKIN_NOT_COMMITTED",
        "The prior check-in receipt is not reflected in the session.",
        true,
      );
    }
    return {
      session: await sessionRowToOwnerView(env.DB, replayRow, now),
      locationUpdated: prior.location_updated === 1,
      idempotentReplay: true,
    };
  }
  const row = await getSessionRow(env.DB, sessionId);
  if (!row) throw new HttpError(404, "SESSION_NOT_FOUND", "Sailing session was not found.");
  if (row.status !== "active")
    throw new HttpError(409, "SESSION_NOT_ACTIVE", "The session has already ended.");
  const acceptedLocation = normalizedLocation(input.location, now, 5 * 60_000);
  const nowIso = now.toISOString();
  const acceptedLocationAt = acceptedLocation
    ? effectiveLocationAt(acceptedLocation, nowIso)
    : nowIso;
  const nextCycle = row.checkin_cycle + 1;
  const nextDeadline = addSeconds(now, row.checkin_interval_seconds).toISOString();
  const resolutionStatements = ["missed", "sos"].includes(row.alert_state)
    ? await acceptedContactIncidentResolutionStatements(
        env,
        sessionId,
        ["missed", "followup", "sos"],
        "resolved",
        nowIso,
      )
    : [];
  const statements: D1PreparedStatement[] = [
    env.DB.prepare(
      `UPDATE sailing_sessions SET
        checkin_cycle = ?, last_checkin_at = ?, next_checkin_due_at = ?,
        last_client_contact_at = ?,
        last_location_at = CASE
          WHEN ? = 1 AND (last_location_at IS NULL OR ? > last_location_at) THEN ?
          ELSE last_location_at END,
        alert_state = CASE WHEN alert_state IN ('missed', 'sos') THEN 'resolved' ELSE alert_state END,
        resolved_at = CASE WHEN alert_state IN ('missed', 'sos') THEN ? ELSE resolved_at END,
        first_alert_sent_at = CASE WHEN alert_state IN ('missed', 'sos') THEN NULL ELSE first_alert_sent_at END,
        followup_alert_sent_at = CASE WHEN alert_state IN ('missed', 'sos') THEN NULL ELSE followup_alert_sent_at END,
        updated_at = ?
       WHERE id = ? AND status = 'active' AND checkin_cycle = ?`,
    ).bind(
      nextCycle,
      nowIso,
      nextDeadline,
      nowIso,
      acceptedLocation ? 1 : 0,
      acceptedLocationAt,
      acceptedLocationAt,
      nowIso,
      nowIso,
      sessionId,
      row.checkin_cycle,
    ),
    env.DB.prepare(
      `INSERT INTO checkin_receipts(
        id, sailing_session_id, client_request_id, accepted_at, resulting_cycle,
        next_checkin_due_at, location_updated, created_at
      )
      SELECT ?, id, ?, ?, ?, ?, ?, ?
        FROM sailing_sessions
       WHERE id = ? AND status = 'active' AND checkin_cycle = ?
         AND last_checkin_at = ? AND next_checkin_due_at = ?`,
    ).bind(
      randomId(),
      input.clientRequestId,
      nowIso,
      nextCycle,
      nextDeadline,
      acceptedLocation ? 1 : 0,
      nowIso,
      sessionId,
      nextCycle,
      nowIso,
      nextDeadline,
    ),
  ];
  if (acceptedLocation) {
    statements.push(
      acceptedCheckinLocationStatement(
        env,
        sessionId,
        input.clientRequestId,
        acceptedLocation,
        nowIso,
        nextCycle,
      ),
    );
  }
  statements.push(
    env.DB.prepare(
      `UPDATE alert_deliveries SET status = 'cancelled', last_error_code = 'cycle_advanced'
        WHERE sailing_session_id = ? AND checkin_cycle = ?
          AND status IN ('pending', 'retry')
          AND alert_type NOT IN ('resolution', 'sos', 'start_link')`,
    ).bind(sessionId, row.checkin_cycle),
    ...resolutionStatements,
  );
  let replayedAfterConflict = false;
  try {
    await env.DB.batch(statements);
  } catch (error) {
    const duplicate = await env.DB.prepare(
      "SELECT location_updated FROM checkin_receipts WHERE sailing_session_id = ? AND client_request_id = ?",
    )
      .bind(sessionId, input.clientRequestId)
      .first<{ location_updated: number }>();
    if (duplicate) {
      replayedAfterConflict = true;
    } else {
      const concurrent = await getSessionRow(env.DB, sessionId);
      if (concurrent?.status !== "active" || concurrent.checkin_cycle !== row.checkin_cycle) {
        throw new HttpError(
          409,
          "STALE_CHECKIN",
          "Another request changed this session; refresh before retrying.",
          true,
        );
      }
      throw error;
    }
  }
  const receipt = await env.DB.prepare(
    `SELECT location_updated, resulting_cycle FROM checkin_receipts
      WHERE sailing_session_id = ? AND client_request_id = ?`,
  )
    .bind(sessionId, input.clientRequestId)
    .first<{ location_updated: number; resulting_cycle: number }>();
  const updated = await getSessionRow(env.DB, sessionId);
  if (!receipt || !updated || updated.checkin_cycle < receipt.resulting_cycle) {
    throw new HttpError(
      409,
      "STALE_CHECKIN",
      "Another check-in changed this session; refresh before retrying.",
      true,
    );
  }
  return {
    session: await sessionRowToOwnerView(env.DB, updated, now),
    locationUpdated: receipt.location_updated === 1,
    idempotentReplay: replayedAfterConflict,
    ...(input.location && !acceptedLocation
      ? {
          locationWarning:
            "The GPS point had an unusable device timestamp; the check-in time was still accepted.",
        }
      : {}),
  };
}

export async function uploadLocation(
  env: Env,
  sessionId: string,
  location: LocationInput & { clientPointId: string },
  now = new Date(),
): Promise<{ session: OwnerSessionView; accepted: true; idempotentReplay: boolean }> {
  const row = await getSessionRow(env.DB, sessionId);
  if (!row) throw new HttpError(404, "SESSION_NOT_FOUND", "Sailing session was not found.");
  if (row.status !== "active")
    throw new HttpError(409, "SESSION_NOT_ACTIVE", "The session has ended.");
  if (row.foreground_location_enabled !== 1) {
    throw new HttpError(
      409,
      "FOREGROUND_LOCATION_DISABLED",
      "Foreground location uploads are disabled for this session.",
    );
  }
  const acceptedLocation = normalizedLocation(location, now);
  if (!acceptedLocation) {
    throw new HttpError(
      422,
      "INVALID_LOCATION_TIME",
      "Location capture time is outside the accepted range.",
    );
  }
  const nowIso = now.toISOString();
  const acceptedLocationAt = effectiveLocationAt(acceptedLocation, nowIso);
  const results = await env.DB.batch([
    activeForegroundLocationStatement(
      env,
      sessionId,
      { ...acceptedLocation, clientPointId: location.clientPointId },
      nowIso,
    ),
    env.DB.prepare(
      `UPDATE sailing_sessions SET
        last_location_at = CASE
          WHEN EXISTS (
            SELECT 1 FROM locations
             WHERE sailing_session_id = ? AND client_point_id = ?
               AND source = 'foreground_watch' AND captured_at = ? AND received_at = ?
               AND latitude = ? AND longitude = ? AND accuracy_m = ?
               AND altitude_m IS ? AND speed_mps IS ? AND heading_deg IS ?
          ) AND (last_location_at IS NULL OR ? > last_location_at) THEN ?
          ELSE last_location_at END,
        last_client_contact_at = ?, updated_at = ?
        WHERE id = ? AND status = 'active'`,
    ).bind(
      sessionId,
      location.clientPointId,
      acceptedLocation.capturedAt,
      nowIso,
      acceptedLocation.latitude,
      acceptedLocation.longitude,
      acceptedLocation.accuracyM,
      acceptedLocation.altitudeM ?? null,
      acceptedLocation.speedMps ?? null,
      acceptedLocation.headingDeg ?? null,
      acceptedLocationAt,
      acceptedLocationAt,
      nowIso,
      nowIso,
      sessionId,
    ),
  ]);
  const updated = await getSessionRow(env.DB, sessionId);
  if (!updated)
    throw new HttpError(
      500,
      "LOCATION_WRITE_FAILED",
      "Location storage could not be confirmed.",
      true,
    );
  const storedPoint = await env.DB.prepare(
    `SELECT source, captured_at, latitude, longitude, accuracy_m,
            altitude_m, speed_mps, heading_deg
       FROM locations WHERE sailing_session_id = ? AND client_point_id = ?`,
  )
    .bind(sessionId, location.clientPointId)
    .first<{
      source: string;
      captured_at: string;
      latitude: number;
      longitude: number;
      accuracy_m: number;
      altitude_m: number | null;
      speed_mps: number | null;
      heading_deg: number | null;
    }>();
  if (!storedPoint) {
    if (updated.status !== "active") {
      throw new HttpError(
        409,
        "SESSION_NOT_ACTIVE",
        "The session ended before the point was stored.",
      );
    }
    throw new HttpError(
      503,
      "LOCATION_WRITE_FAILED",
      "The server could not confirm foreground location storage.",
      true,
    );
  }
  const samePoint =
    storedPoint.source === "foreground_watch" &&
    storedPoint.captured_at === acceptedLocation.capturedAt &&
    storedPoint.latitude === acceptedLocation.latitude &&
    storedPoint.longitude === acceptedLocation.longitude &&
    storedPoint.accuracy_m === acceptedLocation.accuracyM &&
    storedPoint.altitude_m === (acceptedLocation.altitudeM ?? null) &&
    storedPoint.speed_mps === (acceptedLocation.speedMps ?? null) &&
    storedPoint.heading_deg === (acceptedLocation.headingDeg ?? null);
  if (!samePoint) {
    throw new HttpError(
      409,
      "LOCATION_POINT_ID_CONFLICT",
      "This foreground point ID was already used for different location data.",
    );
  }
  return {
    session: await sessionRowToOwnerView(env.DB, updated, now),
    accepted: true,
    idempotentReplay: (results[0]?.meta.changes ?? 0) !== 1,
  };
}

export async function endSession(
  env: Env,
  sessionId: string,
  notifyContact: boolean,
  now = new Date(),
): Promise<{ session: OwnerSessionView }> {
  const row = await getSessionRow(env.DB, sessionId);
  if (!row) throw new HttpError(404, "SESSION_NOT_FOUND", "Sailing session was not found.");
  if (row.status === "ended") return { session: await sessionRowToOwnerView(env.DB, row, now) };
  const nowIso = now.toISOString();
  const publicExpiry = new Date(
    now.getTime() + retentionPolicy(env).publicLinkHours * 60 * 60_000,
  ).toISOString();
  const resolutionStatements = await acceptedContactIncidentResolutionStatements(
    env,
    sessionId,
    notifyContact ? ["missed", "followup", "sos", "start_link"] : ["missed", "followup", "sos"],
    "ended",
    nowIso,
  );
  const statements: D1PreparedStatement[] = [
    env.DB.prepare(
      `UPDATE sailing_sessions SET status = 'ended', ended_at = ?, next_checkin_due_at = NULL,
        last_client_contact_at = ?, alert_state = CASE WHEN alert_state = 'none' THEN 'none' ELSE 'resolved' END,
        resolved_at = CASE WHEN alert_state = 'none' THEN resolved_at ELSE ? END,
        public_token_expires_at = ?, updated_at = ? WHERE id = ? AND status = 'active'`,
    ).bind(nowIso, nowIso, nowIso, publicExpiry, nowIso, sessionId),
    env.DB.prepare(
      `UPDATE alert_deliveries SET status = 'cancelled', last_error_code = 'session_ended'
        WHERE sailing_session_id = ? AND status IN ('pending', 'retry')
          AND alert_type NOT IN ('resolution', 'sos')`,
    ).bind(sessionId),
    ...resolutionStatements,
  ];
  await env.DB.batch(statements);
  const updated = await getSessionRow(env.DB, sessionId);
  if (updated?.status !== "ended") {
    throw new HttpError(
      500,
      "END_NOT_CONFIRMED",
      "The server did not confirm the session ended.",
      true,
    );
  }
  return { session: await sessionRowToOwnerView(env.DB, updated, now) };
}

export async function triggerSos(
  env: Env,
  sessionId: string,
  clientRequestId: string,
  location: LocationInput | undefined,
  now = new Date(),
): Promise<{
  session: OwnerSessionView;
  publicStatusUrl: string | null;
  sosCheckinCycle: number;
  idempotentReplay: boolean;
  locationUpdated: boolean;
  locationWarning?: string;
}> {
  type SosReceipt = { checkin_cycle: number; location_updated: number };
  const prior = await env.DB.prepare(
    `SELECT checkin_cycle, location_updated FROM sos_receipts
      WHERE sailing_session_id = ? AND client_request_id = ?`,
  )
    .bind(sessionId, clientRequestId)
    .first<SosReceipt>();
  if (prior) {
    const replayRow = await getSessionRow(env.DB, sessionId);
    if (!replayRow) throw new HttpError(404, "SESSION_NOT_FOUND", "Sailing session was not found.");
    if (!(await ensureSosAlertJobs(env, replayRow, prior.checkin_cycle, now.toISOString()))) {
      throw new HttpError(
        503,
        "SOS_ALERT_PATH_UNAVAILABLE",
        "The server recorded the SOS but could not confirm an emergency-contact alert job. Use the call buttons and another way to contact your emergency contact now.",
        true,
      );
    }
    return {
      session: await sessionRowToOwnerView(env.DB, replayRow, now),
      publicStatusUrl: await publicLinkForRow(env, replayRow),
      sosCheckinCycle: prior.checkin_cycle,
      idempotentReplay: true,
      locationUpdated: prior.location_updated === 1,
    };
  }
  const acceptedLocation = normalizedLocation(location, now, 5 * 60_000);
  const submittedLocation = canonicalLocationPayload(location);
  const nowIso = now.toISOString();
  const acceptedLocationAt = acceptedLocation
    ? effectiveLocationAt(acceptedLocation, nowIso)
    : nowIso;
  let receipt: SosReceipt | null = null;
  let createdByThisRequest = false;
  for (let attempt = 0; attempt < 3 && !receipt; attempt += 1) {
    const row = await getSessionRow(env.DB, sessionId);
    if (!row) throw new HttpError(404, "SESSION_NOT_FOUND", "Sailing session was not found.");
    if (row.status !== "active")
      throw new HttpError(409, "SESSION_NOT_ACTIVE", "The session has ended.");
    const existingCycle = await env.DB.prepare(
      `SELECT checkin_cycle, location_updated FROM sos_receipts
        WHERE sailing_session_id = ? AND checkin_cycle = ?
        ORDER BY accepted_at, id LIMIT 1`,
    )
      .bind(sessionId, row.checkin_cycle)
      .first<SosReceipt>();
    if (existingCycle) {
      const pointBeforeWrite = await storedSosLocation(env, sessionId, clientRequestId);
      if (
        pointBeforeWrite &&
        (!submittedLocation || !storedSosLocationMatches(pointBeforeWrite, submittedLocation))
      ) {
        throw new HttpError(
          409,
          "SOS_LOCATION_ID_CONFLICT",
          "This SOS request ID was already used with different location data.",
        );
      }
      // A delayed exact replay remains valid even after its captured-at time
      // has aged outside the fresh-location acceptance window. The stored row,
      // rather than the client's current clock, is the idempotency evidence.
      const locationForMetadata = pointBeforeWrite ? submittedLocation : acceptedLocation;
      const replayStatements: D1PreparedStatement[] = [];
      if (acceptedLocation && !pointBeforeWrite) {
        replayStatements.push(
          activeSosLocationStatement(
            env,
            sessionId,
            clientRequestId,
            acceptedLocation,
            nowIso,
            row.checkin_cycle,
          ),
        );
      }
      replayStatements.push(
        activeSosMetadataStatement(
          env,
          sessionId,
          clientRequestId,
          locationForMetadata,
          nowIso,
          row.checkin_cycle,
        ),
      );
      await env.DB.batch(replayStatements);
      const storedPoint = await storedSosLocation(env, sessionId, clientRequestId);
      if (
        storedPoint &&
        (!submittedLocation || !storedSosLocationMatches(storedPoint, submittedLocation))
      ) {
        throw new HttpError(
          409,
          "SOS_LOCATION_ID_CONFLICT",
          "This SOS request ID was already used with different location data.",
        );
      }
      const replayRow = await getSessionRow(env.DB, sessionId);
      if (
        replayRow?.status === "active" &&
        replayRow.checkin_cycle === row.checkin_cycle &&
        replayRow.alert_state === "sos"
      ) {
        if (acceptedLocation && !storedPoint) {
          throw new HttpError(
            503,
            "SOS_LOCATION_WRITE_FAILED",
            "The SOS remains active, but the server could not confirm storage of this GPS point. The previous position remains last known.",
            true,
          );
        }
        if (!(await ensureSosAlertJobs(env, replayRow, existingCycle.checkin_cycle, nowIso))) {
          throw new HttpError(
            503,
            "SOS_ALERT_PATH_UNAVAILABLE",
            "The server recorded the SOS but could not confirm an emergency-contact alert job. Use the call buttons and another way to contact your emergency contact now.",
            true,
          );
        }
        return {
          session: await sessionRowToOwnerView(env.DB, replayRow, now),
          publicStatusUrl: await publicLinkForRow(env, replayRow),
          sosCheckinCycle: existingCycle.checkin_cycle,
          idempotentReplay: true,
          locationUpdated: Boolean(storedPoint),
          ...(location && !acceptedLocation && !storedPoint
            ? {
                locationWarning:
                  "The GPS point had an unusable device timestamp and was not stored.",
              }
            : {}),
        };
      }
      continue;
    }
    const statements: D1PreparedStatement[] = [
      env.DB.prepare(
        `INSERT OR IGNORE INTO sos_receipts(
          id, sailing_session_id, client_request_id, checkin_cycle,
          accepted_at, location_updated, created_at
        )
        SELECT ?, id, ?, checkin_cycle, ?, ?, ?
          FROM sailing_sessions
         WHERE id = ? AND status = 'active' AND checkin_cycle = ?`,
      ).bind(
        randomId(),
        clientRequestId,
        nowIso,
        acceptedLocation ? 1 : 0,
        nowIso,
        sessionId,
        row.checkin_cycle,
      ),
      env.DB.prepare(
        `UPDATE sailing_sessions SET alert_state = 'sos', sos_request_id = ?,
          last_client_contact_at = ?,
          last_location_at = CASE
            WHEN ? = 1 AND (last_location_at IS NULL OR ? > last_location_at) THEN ?
            ELSE last_location_at END,
          updated_at = ?
         WHERE id = ? AND status = 'active' AND checkin_cycle = ?
           AND EXISTS (
             SELECT 1 FROM sos_receipts
              WHERE sailing_session_id = ? AND client_request_id = ? AND checkin_cycle = ?
           )`,
      ).bind(
        clientRequestId,
        nowIso,
        acceptedLocation ? 1 : 0,
        acceptedLocationAt,
        acceptedLocationAt,
        nowIso,
        sessionId,
        row.checkin_cycle,
        sessionId,
        clientRequestId,
        row.checkin_cycle,
      ),
    ];
    if (acceptedLocation) {
      statements.push(
        acceptedSosLocationStatement(
          env,
          sessionId,
          clientRequestId,
          acceptedLocation,
          nowIso,
          row.checkin_cycle,
        ),
      );
    }
    const results = await env.DB.batch(statements);
    createdByThisRequest ||= (results[0]?.meta.changes ?? 0) === 1;
    receipt = await env.DB.prepare(
      `SELECT checkin_cycle, location_updated FROM sos_receipts
        WHERE sailing_session_id = ? AND client_request_id = ?`,
    )
      .bind(sessionId, clientRequestId)
      .first<SosReceipt>();
  }
  const updated = await getSessionRow(env.DB, sessionId);
  if (!receipt) {
    if (updated?.status === "ended") {
      throw new HttpError(
        409,
        "SESSION_NOT_ACTIVE",
        "The session ended before the server accepted the SOS.",
      );
    }
    throw new HttpError(
      409,
      "STALE_SOS",
      "The session changed while accepting SOS; retry immediately.",
      true,
    );
  }
  const sosAlertQueued = updated
    ? await ensureSosAlertJobs(env, updated, receipt.checkin_cycle, nowIso)
    : false;
  if (!updated || !sosAlertQueued) {
    throw new HttpError(
      503,
      "SOS_ALERT_PATH_UNAVAILABLE",
      "The server recorded the SOS but could not confirm an emergency-contact alert job. Use the call buttons and another way to contact your emergency contact now.",
      true,
    );
  }
  return {
    session: await sessionRowToOwnerView(env.DB, updated, now),
    publicStatusUrl: await publicLinkForRow(env, updated),
    sosCheckinCycle: receipt.checkin_cycle,
    idempotentReplay: !createdByThisRequest,
    locationUpdated: receipt.location_updated === 1,
    ...(location && !acceptedLocation
      ? { locationWarning: "The GPS point had an unusable device timestamp and was not stored." }
      : {}),
  };
}

export async function revokePublicLink(
  env: Env,
  sessionId: string,
  now = new Date(),
): Promise<{ publicStatusUrl: string | null }> {
  const row = await getSessionRow(env.DB, sessionId);
  if (!row) throw new HttpError(404, "SESSION_NOT_FOUND", "Sailing session was not found.");
  if (row.status === "ended") {
    await env.DB.prepare(
      `UPDATE sailing_sessions SET public_token_hash = NULL, public_token_selector = NULL,
        public_token_expires_at = ?, updated_at = ? WHERE id = ?`,
    )
      .bind(now.toISOString(), now.toISOString(), sessionId)
      .run();
    return { publicStatusUrl: null };
  }
  const selector = randomToken(32);
  const version = row.public_token_version + 1;
  const token = await buildPublicToken(env.TOKEN_HASH_SECRET, row.id, selector, version);
  const tokenHash = await sha256(`${env.TOKEN_HASH_SECRET}:${token}`);
  const result = await env.DB.prepare(
    `UPDATE sailing_sessions SET public_token_selector = ?, public_token_hash = ?,
      public_token_version = ?, updated_at = ? WHERE id = ? AND public_token_version = ?`,
  )
    .bind(selector, tokenHash, version, now.toISOString(), sessionId, row.public_token_version)
    .run();
  if (result.meta.changes !== 1)
    throw new HttpError(404, "SESSION_NOT_FOUND", "Sailing session was not found.");
  return {
    publicStatusUrl: `${env.APP_ORIGIN.replace(/\/$/u, "")}/s/${encodeURIComponent(token)}`,
  };
}

export { publicLinkForRow };
