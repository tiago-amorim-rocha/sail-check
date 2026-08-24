PRAGMA foreign_keys = ON;

-- The v8 scheduler selects emergency-contact push recipients from a session
-- snapshot. An older active or unsettled push path has no trustworthy
-- snapshot, including an accepted incident without an accepted resolution, so
-- fail the upgrade instead of silently losing the original recipient.
CREATE TABLE migration_0008_contact_push_snapshot_guard (
  unsafe_row_count INTEGER NOT NULL CHECK (unsafe_row_count = 0)
);

INSERT INTO migration_0008_contact_push_snapshot_guard(unsafe_row_count)
SELECT COUNT(*)
  FROM sailing_sessions s
 WHERE (s.status = 'active' AND s.contact_channels IN ('push', 'sms,push'))
    OR EXISTS (
      SELECT 1
        FROM alert_deliveries a
       WHERE a.sailing_session_id = s.id
         AND a.channel = 'push'
         AND a.recipient_kind = 'emergency_contact'
         AND a.status IN ('pending', 'claimed', 'retry', 'ambiguous')
    )
    OR EXISTS (
      SELECT 1
        FROM alert_deliveries incident
       WHERE incident.sailing_session_id = s.id
         AND incident.channel = 'push'
         AND incident.recipient_kind = 'emergency_contact'
         AND incident.alert_type IN ('missed', 'followup', 'sos', 'start_link')
         AND (
           incident.status = 'accepted'
           OR (incident.status = 'ambiguous' AND incident.provider_message_id IS NOT NULL)
         )
         AND NOT EXISTS (
           SELECT 1
             FROM alert_deliveries resolution
            WHERE resolution.sailing_session_id = incident.sailing_session_id
              AND resolution.checkin_cycle = incident.checkin_cycle
              AND resolution.alert_type = 'resolution'
              AND resolution.channel = incident.channel
              AND resolution.recipient_kind = incident.recipient_kind
              AND resolution.recipient_key = incident.recipient_key
              AND resolution.status = 'accepted'
         )
    );

DROP TABLE migration_0008_contact_push_snapshot_guard;

CREATE TABLE sailing_session_contact_push_recipients (
  sailing_session_id TEXT NOT NULL REFERENCES sailing_sessions(id) ON DELETE CASCADE,
  contact_push_subscription_id TEXT NOT NULL REFERENCES contact_push_subscriptions(id) ON DELETE CASCADE,
  selected_at TEXT NOT NULL,
  provider_kind TEXT NOT NULL CHECK (provider_kind IN ('mock', 'webpush')),
  vapid_public_key_hash TEXT,
  PRIMARY KEY (sailing_session_id, contact_push_subscription_id),
  CHECK (provider_kind = 'mock' OR vapid_public_key_hash IS NOT NULL)
);

CREATE INDEX idx_session_contact_push_subscription
  ON sailing_session_contact_push_recipients(contact_push_subscription_id, sailing_session_id);

INSERT INTO system_health(key, value, updated_at)
VALUES ('schema_version', '8', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at;
