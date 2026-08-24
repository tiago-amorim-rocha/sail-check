ALTER TABLE alert_deliveries ADD COLUMN provider_delivery_status TEXT;
ALTER TABLE alert_deliveries ADD COLUMN provider_status_updated_at TEXT;

UPDATE system_health
   SET value = '3', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
 WHERE key = 'schema_version';
