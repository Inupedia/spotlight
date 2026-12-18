import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export interface UserPreferenceEntry {
  key: string;
  value: string;
  updatedAt: number;
}

/**
 * Lightweight SQLite-backed (or in-memory) cross-session user business preference
 * store. Conversation history and turn compaction belong to DSH Session; this store
 * holds only explicit user preferences and cross-session business facts.
 */
export class SpotlightPreferenceStore {
  private readonly db: DatabaseSync;

  constructor(dbPath = ":memory:") {
    if (dbPath !== ":memory:") {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS user_preferences (
        project_id TEXT NOT NULL,
        subject_id TEXT NOT NULL,
        pref_key TEXT NOT NULL,
        pref_value TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (project_id, subject_id, pref_key)
      );
    `);
  }

  save(projectId: string, subjectId: string, key: string, value: string): UserPreferenceEntry {
    const normalizedKey = key.trim().slice(0, 120);
    const normalizedValue = value.trim().slice(0, 2000);
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO user_preferences (project_id, subject_id, pref_key, pref_value, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(project_id, subject_id, pref_key)
         DO UPDATE SET pref_value = excluded.pref_value, updated_at = excluded.updated_at`,
      )
      .run(projectId, subjectId, normalizedKey, normalizedValue, now);
    return { key: normalizedKey, value: normalizedValue, updatedAt: now };
  }

  delete(projectId: string, subjectId: string, key: string): boolean {
    const res = this.db
      .prepare(
        `DELETE FROM user_preferences WHERE project_id = ? AND subject_id = ? AND pref_key = ?`,
      )
      .run(projectId, subjectId, key.trim());
    return Number(res.changes ?? 0) > 0;
  }

  list(projectId: string, subjectId: string, query?: string): UserPreferenceEntry[] {
    const rows = this.db
      .prepare(
        `SELECT pref_key, pref_value, updated_at
         FROM user_preferences
         WHERE project_id = ? AND subject_id = ?
         ORDER BY updated_at DESC
         LIMIT 50`,
      )
      .all(projectId, subjectId) as Array<{
      pref_key: string;
      pref_value: string;
      updated_at: number;
    }>;
    const needle = query?.trim().toLocaleLowerCase();
    return rows
      .filter(
        (row) =>
          !needle ||
          row.pref_key.toLocaleLowerCase().includes(needle) ||
          row.pref_value.toLocaleLowerCase().includes(needle),
      )
      .map((row) => ({
        key: row.pref_key,
        value: row.pref_value,
        updatedAt: row.updated_at,
      }));
  }

  summarizeForPrompt(projectId: string, subjectId: string): string | undefined {
    const entries = this.list(projectId, subjectId);
    if (entries.length === 0) return undefined;
    return entries.map((entry) => `- ${entry.key}: ${entry.value}`).join("\n");
  }

  close(): void {
    this.db.close();
  }
}
