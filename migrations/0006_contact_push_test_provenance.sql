PRAGMA foreign_keys = ON;

-- Existing test rows predate trustworthy provider provenance. Conservatively
-- classify them as mock so none can satisfy the real Web Push readiness gate.
ALTER TABLE contact_push_test_deliveries
  ADD COLUMN provider_kind TEXT NOT NULL DEFAULT 'mock'
  CHECK (provider_kind IN ('mock', 'webpush'));

ALTER TABLE contact_push_test_deliveries
  ADD COLUMN vapid_public_key_hash TEXT
  CHECK (provider_kind = 'mock' OR vapid_public_key_hash IS NOT NULL);

INSERT INTO system_health(key, value, updated_at)
VALUES ('schema_version', '6', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
ON CONFLICT(key) DO UPDATE SET
  value = excluded.value,
  updated_at = excluded.updated_at;
