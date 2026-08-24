import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";

const migration7 = readFileSync(
  new URL("../../migrations/0007_session_sms_recipient_snapshot.sql", import.meta.url),
  "utf8",
);
const migration8 = readFileSync(
  new URL("../../migrations/0008_session_contact_push_snapshot.sql", import.meta.url),
  "utf8",
);

function executeMigration(db: DatabaseSync, sql: string): void {
  try {
    db.exec(`BEGIN IMMEDIATE;\n${sql}\nCOMMIT;`);
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // The original migration failure is the useful result.
    }
    throw error;
  }
}

function legacyDatabase(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE sailing_sessions (
      id TEXT PRIMARY KEY,
      status TEXT NOT NULL,
      contact_channels TEXT NOT NULL
    );
    CREATE TABLE alert_deliveries (
      id TEXT PRIMARY KEY,
      sailing_session_id TEXT NOT NULL,
      checkin_cycle INTEGER NOT NULL,
      alert_type TEXT NOT NULL,
      channel TEXT NOT NULL,
      recipient_kind TEXT NOT NULL,
      recipient_key TEXT NOT NULL,
      status TEXT NOT NULL,
      provider_message_id TEXT,
      side_effects_applied_at TEXT
    );
    CREATE TABLE contact_push_subscriptions (id TEXT PRIMARY KEY);
    CREATE TABLE system_health (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
  return db;
}

describe("upgrade migration safety guards", () => {
  it("refuses v7 while a legacy SMS session can still alert", () => {
    const db = legacyDatabase();
    db.exec("INSERT INTO sailing_sessions VALUES ('active-sms', 'active', 'sms')");
    expect(() => executeMigration(db, migration7)).toThrow(/CHECK constraint failed/u);
    expect(
      db
        .prepare(
          "SELECT COUNT(*) AS count FROM pragma_table_info('sailing_sessions') WHERE name = 'contact_sms_recipient'",
        )
        .get(),
    ).toEqual({ count: 0 });
    db.close();
  });

  it("allows v7 only after SMS work is ended and settled", () => {
    const db = legacyDatabase();
    db.exec("INSERT INTO sailing_sessions VALUES ('ended-sms', 'ended', 'sms')");
    db.exec(`
      INSERT INTO alert_deliveries VALUES
        ('incident', 'ended-sms', 4, 'missed', 'sms', 'emergency_contact',
         'emergency_contact', 'accepted', 'SMaccepted', '2026-08-24T10:00:00.000Z'),
        ('resolution', 'ended-sms', 4, 'resolution', 'sms', 'emergency_contact',
         'emergency_contact', 'accepted', 'SMresolved', '2026-08-24T10:01:00.000Z');
    `);
    executeMigration(db, migration7);
    expect(
      db
        .prepare(
          "SELECT COUNT(*) AS count FROM pragma_table_info('sailing_sessions') WHERE name = 'contact_sms_recipient'",
        )
        .get(),
    ).toEqual({ count: 1 });
    expect(
      db.prepare("SELECT value FROM system_health WHERE key = 'schema_version'").get(),
    ).toEqual({ value: "7" });
    db.close();
  });

  it("refuses v7 when an accepted legacy SMS incident has no accepted resolution", () => {
    const db = legacyDatabase();
    db.exec("INSERT INTO sailing_sessions VALUES ('ended-sms', 'ended', 'sms')");
    db.exec(`
      INSERT INTO alert_deliveries VALUES
        ('incident', 'ended-sms', 4, 'followup', 'sms', 'emergency_contact',
         'emergency_contact', 'accepted', 'SMaccepted', '2026-08-24T10:00:00.000Z'),
        ('resolution', 'ended-sms', 4, 'resolution', 'sms', 'emergency_contact',
         'emergency_contact', 'cancelled', NULL, NULL);
    `);
    expect(() => executeMigration(db, migration7)).toThrow(/CHECK constraint failed/u);
    expect(
      db
        .prepare(
          "SELECT COUNT(*) AS count FROM pragma_table_info('sailing_sessions') WHERE name = 'contact_sms_recipient'",
        )
        .get(),
    ).toEqual({ count: 0 });
    db.close();
  });

  it("refuses v8 while a legacy contact-push session can still alert", () => {
    const db = legacyDatabase();
    db.exec("ALTER TABLE sailing_sessions ADD COLUMN contact_sms_recipient TEXT");
    db.exec("INSERT INTO sailing_sessions VALUES ('active-push', 'active', 'push', NULL)");
    expect(() => executeMigration(db, migration8)).toThrow(/CHECK constraint failed/u);
    expect(
      db
        .prepare(
          "SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name = 'sailing_session_contact_push_recipients'",
        )
        .get(),
    ).toEqual({ count: 0 });
    db.close();
  });

  it("creates the v8 recipient snapshot schema on a safe database", () => {
    const db = legacyDatabase();
    db.exec("ALTER TABLE sailing_sessions ADD COLUMN contact_sms_recipient TEXT");
    executeMigration(db, migration8);
    expect(
      db
        .prepare(
          "SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name = 'sailing_session_contact_push_recipients'",
        )
        .get(),
    ).toEqual({ count: 1 });
    expect(
      db.prepare("SELECT value FROM system_health WHERE key = 'schema_version'").get(),
    ).toEqual({ value: "8" });
    db.close();
  });

  it("refuses v8 when an accepted provider-identified push incident lacks resolution", () => {
    const db = legacyDatabase();
    db.exec("ALTER TABLE sailing_sessions ADD COLUMN contact_sms_recipient TEXT");
    db.exec("INSERT INTO sailing_sessions VALUES ('ended-push', 'ended', 'push', NULL)");
    db.exec(`
      INSERT INTO alert_deliveries VALUES
        ('incident', 'ended-push', 2, 'sos', 'push', 'emergency_contact',
         'legacy-push-recipient', 'accepted', 'webpush_provider_id', NULL);
    `);
    expect(() => executeMigration(db, migration8)).toThrow(/CHECK constraint failed/u);
    expect(
      db
        .prepare(
          "SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name = 'sailing_session_contact_push_recipients'",
        )
        .get(),
    ).toEqual({ count: 0 });
    db.close();
  });
});
