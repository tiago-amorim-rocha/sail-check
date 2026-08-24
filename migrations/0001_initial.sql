PRAGMA foreign_keys = ON;

CREATE TABLE owner_device_sessions (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  device_label TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  revoked_at TEXT,
  disclaimer_accepted_at TEXT
);

CREATE INDEX idx_owner_device_sessions_active
  ON owner_device_sessions(expires_at, revoked_at);

CREATE TABLE sailing_sessions (
  id TEXT PRIMARY KEY,
  status TEXT NOT NULL CHECK (status IN ('active', 'ended')),
  mode TEXT NOT NULL CHECK (mode IN ('real', 'test')),
  alert_state TEXT NOT NULL CHECK (alert_state IN ('none', 'missed', 'sos', 'resolved')),
  boat_name TEXT NOT NULL,
  boat_model TEXT NOT NULL,
  home_port TEXT NOT NULL,
  route_note TEXT NOT NULL,
  started_at TEXT NOT NULL,
  expected_return_at TEXT NOT NULL,
  ended_at TEXT,
  checkin_interval_seconds INTEGER NOT NULL CHECK (checkin_interval_seconds BETWEEN 20 AND 86400),
  reminder_lead_seconds INTEGER NOT NULL CHECK (reminder_lead_seconds >= 0),
  grace_seconds INTEGER NOT NULL CHECK (grace_seconds >= 0),
  followup_seconds INTEGER NOT NULL CHECK (followup_seconds >= 0),
  checkin_cycle INTEGER NOT NULL CHECK (checkin_cycle >= 1),
  last_checkin_at TEXT NOT NULL,
  next_checkin_due_at TEXT,
  last_client_contact_at TEXT NOT NULL,
  last_location_at TEXT,
  first_alert_sent_at TEXT,
  followup_alert_sent_at TEXT,
  resolved_at TEXT,
  public_token_selector TEXT,
  public_token_hash TEXT UNIQUE,
  public_token_version INTEGER NOT NULL DEFAULT 1,
  public_token_expires_at TEXT NOT NULL,
  foreground_location_enabled INTEGER NOT NULL DEFAULT 1,
  keep_awake INTEGER NOT NULL DEFAULT 0,
  sos_request_id TEXT,
  contact_notified_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE UNIQUE INDEX idx_one_active_sailing_session
  ON sailing_sessions(status) WHERE status = 'active';
CREATE INDEX idx_sailing_sessions_due
  ON sailing_sessions(status, next_checkin_due_at);
CREATE INDEX idx_sailing_sessions_public_selector
  ON sailing_sessions(public_token_selector, public_token_expires_at);

CREATE TABLE locations (
  id TEXT PRIMARY KEY,
  client_point_id TEXT,
  sailing_session_id TEXT NOT NULL REFERENCES sailing_sessions(id) ON DELETE CASCADE,
  source TEXT NOT NULL CHECK (source IN ('start', 'checkin', 'foreground_watch', 'sos')),
  captured_at TEXT NOT NULL,
  received_at TEXT NOT NULL,
  latitude REAL NOT NULL CHECK (latitude BETWEEN -90 AND 90),
  longitude REAL NOT NULL CHECK (longitude BETWEEN -180 AND 180),
  accuracy_m REAL NOT NULL CHECK (accuracy_m >= 0),
  altitude_m REAL,
  speed_mps REAL,
  heading_deg REAL,
  UNIQUE (sailing_session_id, client_point_id)
);

CREATE INDEX idx_locations_session_received
  ON locations(sailing_session_id, received_at DESC);

CREATE TABLE checkin_receipts (
  id TEXT PRIMARY KEY,
  sailing_session_id TEXT NOT NULL REFERENCES sailing_sessions(id) ON DELETE CASCADE,
  client_request_id TEXT NOT NULL,
  accepted_at TEXT NOT NULL,
  resulting_cycle INTEGER NOT NULL,
  next_checkin_due_at TEXT NOT NULL,
  location_updated INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  UNIQUE (sailing_session_id, client_request_id),
  UNIQUE (sailing_session_id, resulting_cycle)
);

CREATE TABLE push_subscriptions (
  id TEXT PRIMARY KEY,
  owner_device_session_id TEXT NOT NULL REFERENCES owner_device_sessions(id) ON DELETE CASCADE,
  endpoint TEXT NOT NULL UNIQUE,
  p256dh TEXT NOT NULL,
  auth_secret TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_success_at TEXT,
  failure_count INTEGER NOT NULL DEFAULT 0,
  revoked_at TEXT
);

CREATE TABLE alert_deliveries (
  id TEXT PRIMARY KEY,
  sailing_session_id TEXT NOT NULL REFERENCES sailing_sessions(id) ON DELETE CASCADE,
  checkin_cycle INTEGER NOT NULL,
  alert_type TEXT NOT NULL CHECK (alert_type IN ('pre_reminder', 'due_reminder', 'missed', 'followup', 'resolution', 'sos', 'start_link', 'test')),
  channel TEXT NOT NULL CHECK (channel IN ('sms', 'push')),
  recipient_kind TEXT NOT NULL CHECK (recipient_kind IN ('owner', 'emergency_contact')),
  recipient_key TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'claimed', 'accepted', 'retry', 'permanent_failure', 'cancelled', 'ambiguous')),
  attempt_count INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT NOT NULL,
  provider_message_id TEXT,
  last_error_code TEXT,
  created_at TEXT NOT NULL,
  claimed_at TEXT,
  claim_expires_at TEXT,
  sent_at TEXT,
  UNIQUE (sailing_session_id, checkin_cycle, alert_type, channel, recipient_key)
);

CREATE INDEX idx_alert_deliveries_retry
  ON alert_deliveries(status, next_attempt_at);
CREATE INDEX idx_alert_deliveries_session
  ON alert_deliveries(sailing_session_id, created_at DESC);

CREATE TABLE system_health (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE rate_limit_buckets (
  bucket_key TEXT PRIMARY KEY,
  window_started_at TEXT NOT NULL,
  count INTEGER NOT NULL,
  updated_at TEXT NOT NULL
);

INSERT INTO system_health(key, value, updated_at)
VALUES ('schema_version', '1', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
