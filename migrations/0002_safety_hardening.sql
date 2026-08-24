PRAGMA foreign_keys = ON;

DROP INDEX IF EXISTS idx_locations_session_received;
CREATE INDEX idx_locations_session_captured
  ON locations(sailing_session_id, captured_at DESC, received_at DESC);

CREATE TABLE test_alert_requests (
  client_request_id TEXT PRIMARY KEY,
  owner_device_session_id TEXT NOT NULL REFERENCES owner_device_sessions(id) ON DELETE CASCADE,
  status TEXT NOT NULL CHECK (status IN ('pending', 'claimed', 'accepted', 'retry', 'permanent_failure', 'ambiguous')),
  provider_message_id TEXT,
  last_error_code TEXT,
  created_at TEXT NOT NULL,
  claim_expires_at TEXT,
  accepted_at TEXT
);

CREATE INDEX idx_test_alert_requests_created
  ON test_alert_requests(created_at);

CREATE TABLE sos_receipts (
  id TEXT PRIMARY KEY,
  sailing_session_id TEXT NOT NULL REFERENCES sailing_sessions(id) ON DELETE CASCADE,
  client_request_id TEXT NOT NULL,
  checkin_cycle INTEGER NOT NULL,
  accepted_at TEXT NOT NULL,
  location_updated INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  UNIQUE (sailing_session_id, client_request_id)
);

CREATE INDEX idx_sos_receipts_session_cycle
  ON sos_receipts(sailing_session_id, checkin_cycle);

ALTER TABLE alert_deliveries ADD COLUMN claim_token TEXT;
ALTER TABLE alert_deliveries ADD COLUMN side_effects_applied_at TEXT;

UPDATE system_health
   SET value = '2', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
 WHERE key = 'schema_version';
