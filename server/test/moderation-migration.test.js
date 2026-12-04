import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../db.js";

test("existing databases support moderation and audit log migration", () => {
  const directory = mkdtempSync(
    join(tmpdir(), "quizlink-migration-")
  );

  const databasePath = join(directory, "legacy.db");

  try {
    const legacy = new DatabaseSync(databasePath);

    try {
      let schema = readFileSync(
        new URL("../schema.sql", import.meta.url),
        "utf8"
      );

      schema = schema.replace(
        /    moderation_status TEXT NOT NULL DEFAULT 'visible'\s+CHECK \(moderation_status IN \('visible', 'hidden'\)\),\n/,
        ""
      );

      schema = schema.split(
        "CREATE TABLE IF NOT EXISTS admin_audit_logs"
      )[0];

      legacy.exec(schema);

      assert.ok(!legacy.prepare(
        "PRAGMA table_info(study_sets)"
      ).all().some(
        (column) => column.name === "moderation_status"
      ));

      legacy.prepare(`
        INSERT INTO users (
          email, password_hash, display_name
        ) VALUES (?, ?, ?)
      `).run(
        "legacy@example.test",
        "test-password-hash",
        "Legacy User"
      );

      legacy.prepare(`
        INSERT INTO study_sets (
          owner_id, title, visibility
        ) VALUES (?, ?, ?)
      `).run(1, "Existing Study Set", "public");

    } finally {
      legacy.close();
    }

    const migrated = openDatabase(databasePath);

    try {
      const set = migrated.prepare(`
        SELECT title, visibility, moderation_status
        FROM study_sets WHERE study_set_id = 1
      `).get();

      assert.equal(set.title, "Existing Study Set");
      assert.equal(set.visibility, "public");
      assert.equal(set.moderation_status, "visible");

      const auditTable = migrated.prepare(`
        SELECT name FROM sqlite_master
        WHERE type = 'table'
          AND name = 'admin_audit_logs'
      `).get();

      assert.ok(auditTable);

      assert.deepEqual(
        migrated.prepare("PRAGMA foreign_key_check").all(),
        []
      );

    } finally {
      migrated.close();
    }

    // Verify the migration can safely run again.
    const reopened = openDatabase(databasePath);

    try {
      assert.equal(reopened.prepare(`
        SELECT COUNT(*) AS count FROM study_sets
      `).get().count, 1);
    } finally {
      reopened.close();
    }

  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
