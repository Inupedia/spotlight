import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  CreateRunRequest,
  FrontendToolManifestV1,
  SpotlightCapabilitySession,
  SpotlightSkill,
  SpotlightSkillRegistration,
  SpotlightThread,
  SpotlightTurn,
  SpotlightTurnEvent,
} from "@inupedia/spotlight-protocol";

export interface StoredCapabilitySession extends SpotlightCapabilitySession {
  toolManifest: FrontendToolManifestV1;
  registrations: SpotlightSkillRegistration[];
  skills: SpotlightSkill[];
}

export interface StoredTurn {
  id: string;
  threadId: string;
  request: CreateRunRequest;
  startedAt: number;
  completedAt?: number;
  status: "in_progress" | "completed" | "failed" | "interrupted";
  events: unknown[];
  canonicalEvents?: SpotlightTurnEvent[];
  finalResponse?: string;
}

export interface StoredToolApproval {
  turnId: string;
  correlationId: string;
  toolName: string;
  inputDigest: string;
  status: "pending" | "approved" | "denied";
  decidedBy?: string;
  decidedAt?: number;
  reason?: string;
}

interface LegacyDurableSnapshot {
  schemaVersion: 1;
  capabilities?: Record<string, StoredCapabilitySession>;
  threads?: Record<string, { thread: SpotlightThread; turnIds: string[] }>;
  turns?: Record<string, StoredTurn>;
}

export interface DurableStateOptions {
  /** Retain completed turns for this duration (default 7 days). */
  turnRetentionMs?: number;
  /** Maximum completed turns retained per project (default 5000). */
  maxRetainedTurns?: number;
}

const DEFAULT_TURN_RETENTION_MS = 7 * 24 * 60 * 60_000;
const DEFAULT_MAX_RETAINED_TURNS = 5_000;

function safeClone<T>(value: T): T {
  return structuredClone(value);
}

/**
 * Durable control-plane store backed by SQLite WAL (or `:memory:` when no
 * stateDir is provided). Replaces whole-file JSON rewriting with O(1)
 * append-only event inserts, subject-scoped thread isolation, tool approval
 * ledger, retention pruning, and crash recovery of interrupted turns.
 */
export class SpotlightDurableState {
  private readonly db: DatabaseSync;
  private readonly filePath: string | null;
  private readonly turnRetentionMs: number;
  private readonly maxRetainedTurns: number;
  private digestCounter = 0;

  constructor(stateDir?: string, options: DurableStateOptions = {}) {
    this.turnRetentionMs = options.turnRetentionMs ?? DEFAULT_TURN_RETENTION_MS;
    this.maxRetainedTurns =
      options.maxRetainedTurns ?? DEFAULT_MAX_RETAINED_TURNS;
    const trimmedDir = stateDir?.trim() || "";
    if (trimmedDir) {
      this.filePath = join(trimmedDir, "spotlight-state.sqlite");
      mkdirSync(dirname(this.filePath), { recursive: true });
      this.db = new DatabaseSync(this.filePath);
      this.db.exec("PRAGMA journal_mode = WAL;");
      this.db.exec("PRAGMA synchronous = NORMAL;");
      this.db.exec("PRAGMA busy_timeout = 5000;");
    } else {
      this.filePath = null;
      this.db = new DatabaseSync(":memory:");
    }
    this.initSchema();
    if (trimmedDir) {
      this.migrateLegacyJsonIfNeeded(join(trimmedDir, "spotlight-state.json"));
      this.recoverInterruptedTurns();
    }
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS capability_sessions (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        manifest_digest TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        payload_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_cap_expires ON capability_sessions(expires_at);

      CREATE TABLE IF NOT EXISTS threads (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        subject_id TEXT,
        status TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        archived_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_threads_project_updated
        ON threads(project_id, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_threads_project_subject
        ON threads(project_id, subject_id, updated_at DESC);

      CREATE TABLE IF NOT EXISTS turns (
        id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        request_json TEXT NOT NULL,
        started_at INTEGER NOT NULL,
        completed_at INTEGER,
        status TEXT NOT NULL,
        final_response TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_turns_thread_started
        ON turns(thread_id, started_at ASC);
      CREATE INDEX IF NOT EXISTS idx_turns_status
        ON turns(status, completed_at);

      CREATE TABLE IF NOT EXISTS turn_events (
        turn_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        seq INTEGER NOT NULL,
        event_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (turn_id, kind, seq)
      );

      CREATE TABLE IF NOT EXISTS tool_approvals (
        turn_id TEXT NOT NULL,
        correlation_id TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        input_digest TEXT NOT NULL,
        status TEXT NOT NULL,
        decided_by TEXT,
        decided_at INTEGER,
        reason TEXT,
        PRIMARY KEY (turn_id, correlation_id)
      );
    `);
  }

  private migrateLegacyJsonIfNeeded(legacyPath: string): void {
    if (!existsSync(legacyPath)) return;
    const countRow = this.db
      .prepare(
        "SELECT (SELECT COUNT(*) FROM threads) + (SELECT COUNT(*) FROM turns) + (SELECT COUNT(*) FROM capability_sessions) AS total",
      )
      .get() as { total: number | bigint };
    if (Number(countRow.total) > 0) return;

    try {
      const parsed = JSON.parse(
        readFileSync(legacyPath, "utf8"),
      ) as LegacyDurableSnapshot;
      if (parsed?.schemaVersion !== 1) return;
      this.db.exec("BEGIN;");
      try {
        for (const session of Object.values(parsed.capabilities ?? {})) {
          this.db
            .prepare(
              `INSERT OR IGNORE INTO capability_sessions
               (id, project_id, manifest_digest, created_at, expires_at, payload_json)
               VALUES (?, ?, ?, ?, ?, ?)`,
            )
            .run(
              session.id,
              session.projectId,
              session.manifestDigest,
              session.createdAt,
              session.expiresAt,
              JSON.stringify(session),
            );
        }
        for (const record of Object.values(parsed.threads ?? {})) {
          const t = record.thread;
          this.db
            .prepare(
              `INSERT OR IGNORE INTO threads
               (id, project_id, subject_id, status, created_at, updated_at, archived_at)
               VALUES (?, ?, NULL, ?, ?, ?, ?)`,
            )
            .run(
              t.id,
              t.projectId,
              t.status,
              t.createdAt,
              t.updatedAt ?? t.createdAt,
              t.archivedAt ?? null,
            );
        }
        for (const turn of Object.values(parsed.turns ?? {})) {
          this.db
            .prepare(
              `INSERT OR IGNORE INTO turns
               (id, thread_id, request_json, started_at, completed_at, status, final_response)
               VALUES (?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(
              turn.id,
              turn.threadId,
              JSON.stringify(turn.request),
              turn.startedAt,
              turn.completedAt ?? null,
              turn.status,
              turn.finalResponse ?? null,
            );
          (turn.events ?? []).forEach((event, index) => {
            this.db
              .prepare(
                `INSERT OR IGNORE INTO turn_events (turn_id, kind, seq, event_json, created_at)
                 VALUES (?, 'legacy', ?, ?, ?)`,
              )
              .run(turn.id, index + 1, JSON.stringify(event), turn.startedAt);
          });
        }
        this.db.exec("COMMIT;");
      } catch (error) {
        this.db.exec("ROLLBACK;");
        throw error;
      }
    } catch {
      // Ignore corrupt legacy JSON file and proceed with fresh SQLite store.
    }
  }

  /**
   * Startup sweeper: marks turns left `in_progress` by an unclean restart as
   * `interrupted` and appends a terminal `turn.failed` canonical event so
   * reconnecting clients terminate cleanly instead of looping.
   */
  recoverInterruptedTurns(now = Date.now()): number {
    const stale = this.db
      .prepare(
        "SELECT id, thread_id, started_at FROM turns WHERE status = 'in_progress'",
      )
      .all() as Array<{ id: string; thread_id: string; started_at: number }>;
    if (stale.length === 0) return 0;

    this.db.exec("BEGIN;");
    try {
      for (const row of stale) {
        this.db
          .prepare(
            "UPDATE turns SET status = 'interrupted', completed_at = ? WHERE id = ?",
          )
          .run(now, row.id);
        this.db
          .prepare(
            "UPDATE threads SET status = CASE WHEN archived_at IS NOT NULL THEN 'closed' ELSE 'idle' END, updated_at = ? WHERE id = ?",
          )
          .run(now, row.thread_id);
        const maxSeqRow = this.db
          .prepare(
            "SELECT COALESCE(MAX(seq), 0) AS max_seq FROM turn_events WHERE turn_id = ? AND kind = 'canonical'",
          )
          .get(row.id) as { max_seq: number | bigint };
        const nextSeq = Number(maxSeqRow.max_seq) + 1;
        const turn: SpotlightTurn = {
          id: row.id,
          threadId: row.thread_id,
          status: "interrupted",
          startedAt: row.started_at,
          completedAt: now,
        };
        const failedEvent: SpotlightTurnEvent = {
          type: "turn.failed",
          at: now,
          seq: nextSeq,
          threadId: row.thread_id,
          turnId: row.id,
          turn,
          error: {
            code: "SERVER_RESTARTED",
            message: "Spotlight server restarted while this turn was running.",
          },
        };
        this.db
          .prepare(
            `INSERT OR REPLACE INTO turn_events (turn_id, kind, seq, event_json, created_at)
             VALUES (?, 'canonical', ?, ?, ?)`,
          )
          .run(row.id, nextSeq, JSON.stringify(failedEvent), now);
      }
      this.db.exec("COMMIT;");
      this.digestCounter += stale.length;
    } catch (error) {
      this.db.exec("ROLLBACK;");
      throw error;
    }
    return stale.length;
  }

  isHealthy(): boolean {
    try {
      const row = this.db.prepare("SELECT 1 AS ok").get() as { ok: number };
      return Number(row?.ok) === 1;
    } catch {
      return false;
    }
  }

  close(): void {
    this.db.close();
  }

  createCapability(input: {
    projectId: string;
    manifest: FrontendToolManifestV1;
    registrations: SpotlightSkillRegistration[];
    skills: SpotlightSkill[];
    ttlMs?: number;
  }): StoredCapabilitySession {
    this.pruneCapabilities();
    const createdAt = Date.now();
    const id = randomUUID();
    const session: StoredCapabilitySession = {
      id,
      projectId: input.projectId,
      manifestDigest: input.manifest.manifestDigest,
      createdAt,
      expiresAt: createdAt + (input.ttlMs ?? 24 * 60 * 60_000),
      toolManifest: safeClone(input.manifest),
      registrations: safeClone(input.registrations),
      skills: safeClone(input.skills),
    };
    this.db
      .prepare(
        `INSERT INTO capability_sessions
         (id, project_id, manifest_digest, created_at, expires_at, payload_json)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        session.id,
        session.projectId,
        session.manifestDigest,
        session.createdAt,
        session.expiresAt,
        JSON.stringify(session),
      );
    this.digestCounter += 1;
    return safeClone(session);
  }

  getCapability(id: string | undefined): StoredCapabilitySession | null {
    if (!id) return null;
    const row = this.db
      .prepare(
        "SELECT expires_at, payload_json FROM capability_sessions WHERE id = ?",
      )
      .get(id) as { expires_at: number; payload_json: string } | undefined;
    if (!row) return null;
    if (row.expires_at <= Date.now()) {
      this.db.prepare("DELETE FROM capability_sessions WHERE id = ?").run(id);
      this.digestCounter += 1;
      return null;
    }
    return JSON.parse(row.payload_json) as StoredCapabilitySession;
  }

  private pruneCapabilities(): void {
    this.db
      .prepare("DELETE FROM capability_sessions WHERE expires_at <= ?")
      .run(Date.now());
  }

  pruneOldTurns(now = Date.now()): number {
    const cutoff = now - this.turnRetentionMs;
    const expiredIds = this.db
      .prepare(
        `SELECT id FROM turns
         WHERE status != 'in_progress' AND completed_at IS NOT NULL AND completed_at < ?`,
      )
      .all(cutoff) as Array<{ id: string }>;

    const excessIds = this.db
      .prepare(
        `SELECT id FROM turns
         WHERE status != 'in_progress'
         ORDER BY started_at DESC
         LIMIT -1 OFFSET ?`,
      )
      .all(this.maxRetainedTurns) as Array<{ id: string }>;

    const toDelete = new Set([
      ...expiredIds.map((r) => r.id),
      ...excessIds.map((r) => r.id),
    ]);
    if (toDelete.size === 0) return 0;

    this.db.exec("BEGIN;");
    try {
      const delEvents = this.db.prepare(
        "DELETE FROM turn_events WHERE turn_id = ?",
      );
      const delApprovals = this.db.prepare(
        "DELETE FROM tool_approvals WHERE turn_id = ?",
      );
      const delTurn = this.db.prepare("DELETE FROM turns WHERE id = ?");
      for (const id of toDelete) {
        delEvents.run(id);
        delApprovals.run(id);
        delTurn.run(id);
      }
      this.db.exec("COMMIT;");
      this.digestCounter += 1;
    } catch (error) {
      this.db.exec("ROLLBACK;");
      throw error;
    }
    return toDelete.size;
  }

  private rowToThread(row: {
    id: string;
    project_id: string;
    status: string;
    created_at: number;
    updated_at: number;
    archived_at: number | null;
  }): SpotlightThread {
    return {
      id: row.id,
      projectId: row.project_id,
      status: row.status as SpotlightThread["status"],
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      ...(row.archived_at != null ? { archivedAt: row.archived_at } : {}),
    };
  }

  createThread(
    projectId: string,
    requestedId?: string,
    subjectId?: string,
  ): SpotlightThread {
    const id = requestedId?.trim() || randomUUID();
    const existing = this.db
      .prepare(
        "SELECT id, project_id, subject_id, status, created_at, updated_at, archived_at FROM threads WHERE id = ?",
      )
      .get(id) as
      | {
          id: string;
          project_id: string;
          subject_id: string | null;
          status: string;
          created_at: number;
          updated_at: number;
          archived_at: number | null;
        }
      | undefined;
    if (existing) {
      if (
        subjectId &&
        existing.subject_id &&
        existing.subject_id !== subjectId
      ) {
        throw new Error("THREAD_FORBIDDEN");
      }
      return this.rowToThread(existing);
    }
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO threads (id, project_id, subject_id, status, created_at, updated_at, archived_at)
         VALUES (?, ?, ?, 'idle', ?, ?, NULL)`,
      )
      .run(id, projectId, subjectId ?? null, now, now);
    this.digestCounter += 1;
    return {
      id,
      projectId,
      status: "idle",
      createdAt: now,
      updatedAt: now,
    };
  }

  getThread(id: string, subjectId?: string): SpotlightThread | null {
    const row = this.db
      .prepare(
        "SELECT id, project_id, subject_id, status, created_at, updated_at, archived_at FROM threads WHERE id = ?",
      )
      .get(id) as
      | {
          id: string;
          project_id: string;
          subject_id: string | null;
          status: string;
          created_at: number;
          updated_at: number;
          archived_at: number | null;
        }
      | undefined;
    if (!row) return null;
    if (subjectId && row.subject_id !== subjectId) return null;
    return this.rowToThread(row);
  }

  getThreadSubject(id: string): string | null {
    const row = this.db
      .prepare("SELECT subject_id FROM threads WHERE id = ?")
      .get(id) as { subject_id: string | null } | undefined;
    return row?.subject_id ?? null;
  }

  listThreads(
    projectId: string,
    includeArchived = false,
    subjectId?: string,
  ): SpotlightThread[] {
    const conditions = ["project_id = ?"];
    const params: Array<string | number> = [projectId];
    if (!includeArchived) conditions.push("archived_at IS NULL");
    if (subjectId) {
      conditions.push("subject_id = ?");
      params.push(subjectId);
    }
    const rows = this.db
      .prepare(
        `SELECT id, project_id, status, created_at, updated_at, archived_at
         FROM threads
         WHERE ${conditions.join(" AND ")}
         ORDER BY updated_at DESC`,
      )
      .all(...params) as Array<{
      id: string;
      project_id: string;
      status: string;
      created_at: number;
      updated_at: number;
      archived_at: number | null;
    }>;
    return rows.map((row) => this.rowToThread(row));
  }

  archiveThread(id: string, subjectId?: string): SpotlightThread | null {
    const existing = this.getThread(id, subjectId);
    if (!existing) return null;
    const now = Date.now();
    this.db
      .prepare(
        "UPDATE threads SET status = 'closed', archived_at = ?, updated_at = ? WHERE id = ?",
      )
      .run(now, now, id);
    this.digestCounter += 1;
    return {
      ...existing,
      status: "closed",
      archivedAt: now,
      updatedAt: now,
    };
  }

  forkThread(id: string, subjectId?: string): SpotlightThread | null {
    const sourceRow = this.db
      .prepare(
        "SELECT id, project_id, subject_id, status, created_at, updated_at, archived_at FROM threads WHERE id = ?",
      )
      .get(id) as
      | {
          id: string;
          project_id: string;
          subject_id: string | null;
          status: string;
          created_at: number;
          updated_at: number;
          archived_at: number | null;
        }
      | undefined;
    if (!sourceRow) return null;
    if (subjectId && sourceRow.subject_id !== subjectId) return null;

    const target = this.createThread(
      sourceRow.project_id,
      undefined,
      sourceRow.subject_id ?? subjectId,
    );
    const sourceTurns = this.threadTurns(id).filter(
      (turn) => turn.status !== "in_progress",
    );
    const now = Date.now();
    this.db.exec("BEGIN;");
    try {
      for (const sourceTurn of sourceTurns) {
        const targetTurnId = randomUUID();
        this.db
          .prepare(
            `INSERT INTO turns (id, thread_id, request_json, started_at, completed_at, status, final_response)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            targetTurnId,
            target.id,
            JSON.stringify(sourceTurn.request),
            sourceTurn.startedAt,
            sourceTurn.completedAt ?? null,
            sourceTurn.status,
            sourceTurn.finalResponse ?? null,
          );
        sourceTurn.events.forEach((event, idx) => {
          this.db
            .prepare(
              `INSERT INTO turn_events (turn_id, kind, seq, event_json, created_at)
               VALUES (?, 'legacy', ?, ?, ?)`,
            )
            .run(targetTurnId, idx + 1, JSON.stringify(event), sourceTurn.startedAt);
        });
        for (const event of sourceTurn.canonicalEvents ?? []) {
          const rebound = {
            ...event,
            threadId: target.id,
            turnId: targetTurnId,
          };
          this.db
            .prepare(
              `INSERT INTO turn_events (turn_id, kind, seq, event_json, created_at)
               VALUES (?, 'canonical', ?, ?, ?)`,
            )
            .run(targetTurnId, event.seq, JSON.stringify(rebound), event.at);
        }
      }
      this.db
        .prepare("UPDATE threads SET updated_at = ? WHERE id = ?")
        .run(now, target.id);
      this.db.exec("COMMIT;");
      this.digestCounter += 1;
    } catch (error) {
      this.db.exec("ROLLBACK;");
      throw error;
    }
    return this.getThread(target.id);
  }

  startTurn(turn: StoredTurn, subjectId?: string): void {
    const existingThread = this.db
      .prepare("SELECT id FROM threads WHERE id = ?")
      .get(turn.threadId);
    if (!existingThread) {
      this.createThread(turn.request.projectId ?? "", turn.threadId, subjectId);
    }
    this.db.exec("BEGIN;");
    try {
      this.db
        .prepare(
          `INSERT OR REPLACE INTO turns (id, thread_id, request_json, started_at, completed_at, status, final_response)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          turn.id,
          turn.threadId,
          JSON.stringify(turn.request),
          turn.startedAt,
          turn.completedAt ?? null,
          turn.status,
          turn.finalResponse ?? null,
        );
      turn.events.forEach((event, idx) => {
        this.db
          .prepare(
            `INSERT OR REPLACE INTO turn_events (turn_id, kind, seq, event_json, created_at)
             VALUES (?, 'legacy', ?, ?, ?)`,
          )
          .run(turn.id, idx + 1, JSON.stringify(event), turn.startedAt);
      });
      for (const event of turn.canonicalEvents ?? []) {
        this.db
          .prepare(
            `INSERT OR REPLACE INTO turn_events (turn_id, kind, seq, event_json, created_at)
             VALUES (?, 'canonical', ?, ?, ?)`,
          )
          .run(turn.id, event.seq, JSON.stringify(event), event.at);
      }
      this.db
        .prepare(
          "UPDATE threads SET status = 'running', updated_at = ? WHERE id = ?",
        )
        .run(turn.startedAt, turn.threadId);
      this.db.exec("COMMIT;");
      this.digestCounter += 1;
    } catch (error) {
      this.db.exec("ROLLBACK;");
      throw error;
    }
  }

  /** Append a legacy run event (O(1) SQLite INSERT, no full-file rewrite). */
  appendTurnEvent(turnId: string, event: unknown): void {
    const exists = this.db
      .prepare("SELECT 1 FROM turns WHERE id = ?")
      .get(turnId);
    if (!exists) return;
    const seq =
      typeof (event as { seq?: unknown })?.seq === "number"
        ? (event as { seq: number }).seq
        : Number(
            (
              this.db
                .prepare(
                  "SELECT COALESCE(MAX(seq), 0) AS m FROM turn_events WHERE turn_id = ? AND kind = 'legacy'",
                )
                .get(turnId) as { m: number | bigint }
            ).m,
          ) + 1;
    this.db
      .prepare(
        `INSERT OR REPLACE INTO turn_events (turn_id, kind, seq, event_json, created_at)
         VALUES (?, 'legacy', ?, ?, ?)`,
      )
      .run(turnId, seq, JSON.stringify(event), Date.now());
    this.digestCounter += 1;
  }

  /** Append one canonical SpotlightTurnEvent with its immutable sequence number. */
  appendCanonicalTurnEvent(turnId: string, event: SpotlightTurnEvent): void {
    const exists = this.db
      .prepare("SELECT 1 FROM turns WHERE id = ?")
      .get(turnId);
    if (!exists) return;
    this.db
      .prepare(
        `INSERT OR REPLACE INTO turn_events (turn_id, kind, seq, event_json, created_at)
         VALUES (?, 'canonical', ?, ?, ?)`,
      )
      .run(turnId, event.seq, JSON.stringify(event), event.at);
    this.digestCounter += 1;
  }

  getCanonicalTurnEvents(
    turnId: string,
    afterSeq = 0,
  ): SpotlightTurnEvent[] {
    const rows = this.db
      .prepare(
        `SELECT event_json FROM turn_events
         WHERE turn_id = ? AND kind = 'canonical' AND seq > ?
         ORDER BY seq ASC`,
      )
      .all(turnId, afterSeq) as Array<{ event_json: string }>;
    return rows.map((row) => JSON.parse(row.event_json) as SpotlightTurnEvent);
  }

  finishTurn(
    turnId: string,
    status: StoredTurn["status"],
    finalResponse?: string,
  ): void {
    const row = this.db
      .prepare("SELECT thread_id FROM turns WHERE id = ?")
      .get(turnId) as { thread_id: string } | undefined;
    if (!row) return;
    const now = Date.now();
    this.db.exec("BEGIN;");
    try {
      this.db
        .prepare(
          "UPDATE turns SET status = ?, completed_at = ?, final_response = ? WHERE id = ?",
        )
        .run(status, now, finalResponse ?? null, turnId);
      this.db
        .prepare(
          `UPDATE threads
           SET status = CASE WHEN archived_at IS NOT NULL THEN 'closed' ELSE 'idle' END,
               updated_at = ?
           WHERE id = ?`,
        )
        .run(now, row.thread_id);
      this.db.exec("COMMIT;");
      this.digestCounter += 1;
    } catch (error) {
      this.db.exec("ROLLBACK;");
      throw error;
    }
    this.pruneOldTurns(now);
  }

  getTurn(id: string): StoredTurn | null {
    const row = this.db
      .prepare(
        "SELECT id, thread_id, request_json, started_at, completed_at, status, final_response FROM turns WHERE id = ?",
      )
      .get(id) as
      | {
          id: string;
          thread_id: string;
          request_json: string;
          started_at: number;
          completed_at: number | null;
          status: StoredTurn["status"];
          final_response: string | null;
        }
      | undefined;
    if (!row) return null;
    const legacyRows = this.db
      .prepare(
        "SELECT event_json FROM turn_events WHERE turn_id = ? AND kind = 'legacy' ORDER BY seq ASC",
      )
      .all(id) as Array<{ event_json: string }>;
    const canonicalRows = this.db
      .prepare(
        "SELECT event_json FROM turn_events WHERE turn_id = ? AND kind = 'canonical' ORDER BY seq ASC",
      )
      .all(id) as Array<{ event_json: string }>;
    return {
      id: row.id,
      threadId: row.thread_id,
      request: JSON.parse(row.request_json) as CreateRunRequest,
      startedAt: row.started_at,
      ...(row.completed_at != null ? { completedAt: row.completed_at } : {}),
      status: row.status,
      events: legacyRows.map((e) => JSON.parse(e.event_json)),
      ...(canonicalRows.length > 0
        ? {
            canonicalEvents: canonicalRows.map(
              (e) => JSON.parse(e.event_json) as SpotlightTurnEvent,
            ),
          }
        : {}),
      ...(row.final_response != null ? { finalResponse: row.final_response } : {}),
    };
  }

  threadTurns(threadId: string): StoredTurn[] {
    const rows = this.db
      .prepare("SELECT id FROM turns WHERE thread_id = ? ORDER BY started_at ASC")
      .all(threadId) as Array<{ id: string }>;
    return rows
      .map((row) => this.getTurn(row.id))
      .filter((turn): turn is StoredTurn => Boolean(turn));
  }

  recordToolApprovalPending(input: {
    turnId: string;
    correlationId: string;
    toolName: string;
    inputDigest: string;
    reason?: string;
  }): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO tool_approvals
         (turn_id, correlation_id, tool_name, input_digest, status, decided_by, decided_at, reason)
         VALUES (?, ?, ?, ?, 'pending', NULL, NULL, ?)`,
      )
      .run(
        input.turnId,
        input.correlationId,
        input.toolName,
        input.inputDigest,
        input.reason ?? null,
      );
  }

  decideToolApproval(input: {
    turnId: string;
    correlationId: string;
    approved: boolean;
    inputDigest?: string;
    decidedBy?: string;
    reason?: string;
  }): StoredToolApproval | null {
    const existing = this.getToolApproval(input.turnId, input.correlationId);
    if (!existing) return null;
    if (input.inputDigest && existing.inputDigest !== input.inputDigest) {
      throw new Error("APPROVAL_INPUT_DIGEST_MISMATCH");
    }
    const now = Date.now();
    const status = input.approved ? "approved" : "denied";
    this.db
      .prepare(
        `UPDATE tool_approvals
         SET status = ?, decided_by = ?, decided_at = ?, reason = COALESCE(?, reason)
         WHERE turn_id = ? AND correlation_id = ?`,
      )
      .run(
        status,
        input.decidedBy ?? null,
        now,
        input.reason ?? null,
        input.turnId,
        input.correlationId,
      );
    return this.getToolApproval(input.turnId, input.correlationId);
  }

  getToolApproval(
    turnId: string,
    correlationId: string,
  ): StoredToolApproval | null {
    const row = this.db
      .prepare(
        `SELECT turn_id, correlation_id, tool_name, input_digest, status, decided_by, decided_at, reason
         FROM tool_approvals
         WHERE turn_id = ? AND correlation_id = ?`,
      )
      .get(turnId, correlationId) as
      | {
          turn_id: string;
          correlation_id: string;
          tool_name: string;
          input_digest: string;
          status: StoredToolApproval["status"];
          decided_by: string | null;
          decided_at: number | null;
          reason: string | null;
        }
      | undefined;
    if (!row) return null;
    return {
      turnId: row.turn_id,
      correlationId: row.correlation_id,
      toolName: row.tool_name,
      inputDigest: row.input_digest,
      status: row.status,
      ...(row.decided_by != null ? { decidedBy: row.decided_by } : {}),
      ...(row.decided_at != null ? { decidedAt: row.decided_at } : {}),
      ...(row.reason != null ? { reason: row.reason } : {}),
    };
  }

  /** Stable identifier useful in diagnostics without serializing full state. */
  snapshotDigest(): string {
    const counts = this.db
      .prepare(
        `SELECT
          (SELECT COUNT(*) FROM capability_sessions) AS caps,
          (SELECT COUNT(*) FROM threads) AS threads,
          (SELECT COUNT(*) FROM turns) AS turns,
          (SELECT COUNT(*) FROM turn_events) AS events`,
      )
      .get() as { caps: number; threads: number; turns: number; events: number };
    return createHash("sha256")
      .update(
        JSON.stringify({
          caps: Number(counts.caps),
          threads: Number(counts.threads),
          turns: Number(counts.turns),
          events: Number(counts.events),
          counter: this.digestCounter,
        }),
      )
      .digest("hex");
  }
}
