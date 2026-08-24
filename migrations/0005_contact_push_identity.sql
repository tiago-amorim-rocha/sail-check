PRAGMA foreign_keys = ON;

ALTER TABLE sailing_sessions
  ADD COLUMN contact_channels TEXT NOT NULL DEFAULT 'sms'
  CHECK (contact_channels IN ('sms', 'push', 'sms,push'));

-- Emergency-contact devices are a separate trust domain. Pairing grants only
-- contact status/push capabilities and never creates an owner session.
CREATE TABLE contact_pairing_tokens (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  created_by_owner_device_session_id TEXT REFERENCES owner_device_sessions(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  redeemed_at TEXT,
  revoked_at TEXT,
  CHECK (expires_at > created_at)
);

CREATE INDEX idx_contact_pairing_tokens_active
  ON contact_pairing_tokens(expires_at, redeemed_at, revoked_at);

CREATE TABLE contact_device_sessions (
  id TEXT PRIMARY KEY,
  pairing_token_id TEXT UNIQUE REFERENCES contact_pairing_tokens(id) ON DELETE SET NULL,
  token_hash TEXT NOT NULL UNIQUE,
  device_label TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  revoked_at TEXT,
  CHECK (expires_at > created_at)
);

CREATE INDEX idx_contact_device_sessions_active
  ON contact_device_sessions(expires_at, revoked_at);

CREATE TABLE contact_push_subscriptions (
  id TEXT PRIMARY KEY,
  contact_device_session_id TEXT NOT NULL REFERENCES contact_device_sessions(id) ON DELETE CASCADE,
  endpoint TEXT NOT NULL UNIQUE,
  p256dh TEXT NOT NULL,
  auth_secret TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_success_at TEXT,
  failure_count INTEGER NOT NULL DEFAULT 0 CHECK (failure_count >= 0),
  revoked_at TEXT
);

CREATE INDEX idx_contact_push_subscriptions_active
  ON contact_push_subscriptions(contact_device_session_id, revoked_at);

-- A client request ID is idempotent for each selected contact subscription.
-- `accepted` means only that the push service accepted the request;
-- `confirmed` is reserved for a later explicit contact-device confirmation.
CREATE TABLE contact_push_test_deliveries (
  id TEXT PRIMARY KEY,
  contact_push_subscription_id TEXT NOT NULL REFERENCES contact_push_subscriptions(id) ON DELETE CASCADE,
  requested_by_owner_device_session_id TEXT REFERENCES owner_device_sessions(id) ON DELETE SET NULL,
  client_request_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (
    status IN (
      'pending',
      'claimed',
      'accepted',
      'confirmed',
      'retry',
      'permanent_failure',
      'cancelled',
      'ambiguous'
    )
  ),
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  next_attempt_at TEXT NOT NULL,
  provider_message_id TEXT,
  last_error_code TEXT,
  created_at TEXT NOT NULL,
  claimed_at TEXT,
  claim_expires_at TEXT,
  claim_token TEXT,
  accepted_at TEXT,
  confirmed_at TEXT,
  UNIQUE (contact_push_subscription_id, client_request_id)
);

CREATE INDEX idx_contact_push_test_deliveries_retry
  ON contact_push_test_deliveries(status, next_attempt_at);
CREATE INDEX idx_contact_push_test_deliveries_subscription
  ON contact_push_test_deliveries(contact_push_subscription_id, created_at DESC);

INSERT INTO system_health(key, value, updated_at)
VALUES ('schema_version', '5', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
ON CONFLICT(key) DO UPDATE SET
  value = excluded.value,
  updated_at = excluded.updated_at;
