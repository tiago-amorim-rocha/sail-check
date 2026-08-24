-- An upgrade cannot safely invent the destination that was configured when an
-- older SMS session started. Refuse the migration while any legacy session or
-- delivery could still send SMS, including a provider-accepted incident that
-- has not yet received an accepted resolution. New databases have no rows and
-- pass this guard. Existing installations must end/drain those jobs first.
CREATE TABLE migration_0007_sms_snapshot_guard (
  unsafe_row_count INTEGER NOT NULL CHECK (unsafe_row_count = 0)
);

INSERT INTO migration_0007_sms_snapshot_guard(unsafe_row_count)
SELECT COUNT(*)
  FROM sailing_sessions s
 WHERE (s.status = 'active' AND s.contact_channels IN ('sms', 'sms,push'))
    OR EXISTS (
      SELECT 1
        FROM alert_deliveries a
       WHERE a.sailing_session_id = s.id
         AND a.channel = 'sms'
         AND a.recipient_kind = 'emergency_contact'
         AND a.status IN ('pending', 'claimed', 'retry', 'ambiguous')
    )
    OR EXISTS (
      SELECT 1
        FROM alert_deliveries incident
       WHERE incident.sailing_session_id = s.id
         AND incident.channel = 'sms'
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

DROP TABLE migration_0007_sms_snapshot_guard;

ALTER TABLE sailing_sessions ADD COLUMN contact_sms_recipient TEXT;

INSERT INTO system_health(key, value, updated_at)
VALUES ('schema_version', '7', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at;
