PRAGMA foreign_keys = ON;

UPDATE sailing_sessions
   SET sos_request_id = (
     SELECT r.client_request_id
       FROM sos_receipts r
      WHERE r.sailing_session_id = sailing_sessions.id
        AND r.checkin_cycle = sailing_sessions.checkin_cycle
      ORDER BY r.accepted_at, r.id
      LIMIT 1
   )
 WHERE sos_request_id IS NOT NULL
   AND EXISTS (
     SELECT 1 FROM sos_receipts r
      WHERE r.sailing_session_id = sailing_sessions.id
        AND r.checkin_cycle = sailing_sessions.checkin_cycle
   );

DELETE FROM sos_receipts
 WHERE EXISTS (
   SELECT 1 FROM sos_receipts earlier
    WHERE earlier.sailing_session_id = sos_receipts.sailing_session_id
      AND earlier.checkin_cycle = sos_receipts.checkin_cycle
      AND (
        earlier.accepted_at < sos_receipts.accepted_at OR
        (earlier.accepted_at = sos_receipts.accepted_at AND earlier.id < sos_receipts.id)
      )
 );

CREATE UNIQUE INDEX idx_sos_receipts_session_cycle_unique
  ON sos_receipts(sailing_session_id, checkin_cycle);

UPDATE system_health
   SET value = '4', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
 WHERE key = 'schema_version';
