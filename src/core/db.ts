import { DatabaseSync } from "node:sqlite";

export interface Migration {
  version: number;
  name: string;
  sql: string;
}

const MIGRATIONS: Migration[] = [
  {
    version: 1,
    name: "initial_schema",
    sql: `
      CREATE TABLE IF NOT EXISTS sessions (
        conversation_id TEXT PRIMARY KEY,
        project_alias TEXT NOT NULL,
        workspace_paths_json TEXT NOT NULL DEFAULT '[]',
        cwd TEXT NOT NULL DEFAULT '',
        model_name TEXT,
        role TEXT,
        topics_json TEXT NOT NULL DEFAULT '[]',
        accept_incoming INTEGER NOT NULL DEFAULT 1,
        identity_injected_at TEXT,
        started_at TEXT NOT NULL,
        last_seen_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_sessions_project_last_seen
        ON sessions (project_alias, last_seen_at DESC);

      CREATE TABLE IF NOT EXISTS threads (
        thread_id TEXT PRIMARY KEY,
        topic TEXT NOT NULL,
        created_by_project TEXT NOT NULL,
        hop_count INTEGER NOT NULL DEFAULT 0,
        max_hops INTEGER NOT NULL DEFAULT 4,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS messages (
        seq INTEGER PRIMARY KEY,
        id TEXT NOT NULL UNIQUE,
        thread_id TEXT NOT NULL REFERENCES threads(thread_id),
        ref_id TEXT,
        from_project TEXT NOT NULL,
        from_conversation_id TEXT NOT NULL,
        to_project TEXT NOT NULL,
        to_conversation_id TEXT,
        to_role TEXT,
        topic TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('OPEN', 'PROPOSED', 'AGREED', 'NEEDS-OWNER', 'CLOSED')),
        body TEXT NOT NULL,
        hop_count INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_messages_thread_seq
        ON messages (thread_id, seq ASC);

      CREATE INDEX IF NOT EXISTS idx_messages_to_project_seq
        ON messages (to_project, seq DESC);

      -- Enforce append-only immutability at the database level
      CREATE TRIGGER IF NOT EXISTS trg_messages_immutable_update
        BEFORE UPDATE ON messages
      BEGIN
        SELECT RAISE(ABORT, 'messages table is immutable; append a reply referencing ref_id instead');
      END;

      CREATE TRIGGER IF NOT EXISTS trg_messages_immutable_delete
        BEFORE DELETE ON messages
      BEGIN
        SELECT RAISE(ABORT, 'messages table is append-only; rows cannot be deleted');
      END;

      CREATE TABLE IF NOT EXISTS deliveries (
        id TEXT PRIMARY KEY,
        message_id TEXT NOT NULL UNIQUE REFERENCES messages(id),
        to_project TEXT NOT NULL,
        target_conversation_id TEXT,
        to_role TEXT,
        requested_mode TEXT NOT NULL CHECK (requested_mode IN ('auto', 'passive', 'push')),
        effective_mode TEXT NOT NULL CHECK (effective_mode IN ('passive', 'push')),
        state TEXT NOT NULL CHECK (state IN ('pending', 'held_owner', 'dispatched', 'acked', 'failed')),
        hold_reason TEXT,
        idempotency_key TEXT NOT NULL UNIQUE,
        attempts INTEGER NOT NULL DEFAULT 0,
        next_attempt_at TEXT,
        dispatched_at TEXT,
        acked_at TEXT,
        acked_by_conversation_id TEXT,
        ack_note TEXT,
        approved_at TEXT,
        approved_by TEXT,
        last_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_deliveries_project_state
        ON deliveries (to_project, state, created_at ASC);

      CREATE INDEX IF NOT EXISTS idx_deliveries_push_queue
        ON deliveries (effective_mode, state, next_attempt_at);

      CREATE TABLE IF NOT EXISTS injection_receipts (
        message_id TEXT NOT NULL REFERENCES messages(id),
        conversation_id TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('message', 'held_banner')),
        injected_at TEXT NOT NULL,
        PRIMARY KEY (message_id, conversation_id, kind)
      );

      CREATE TABLE IF NOT EXISTS mirror_records (
        message_id TEXT PRIMARY KEY REFERENCES messages(id),
        file_path TEXT NOT NULL,
        mirrored_at TEXT NOT NULL
      );
    `,
  },
  {
    version: 2,
    name: "delivery_notifications_and_undo",
    sql: `
      ALTER TABLE deliveries ADD COLUMN deliver_after TEXT;
      ALTER TABLE deliveries ADD COLUMN notify_on_ack INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE deliveries ADD COLUMN cancelled_at TEXT;
    `,
  },
  {
    version: 3,
    name: "session_runtime_metadata_and_subagent_filter",
    sql: `
      ALTER TABLE sessions ADD COLUMN is_subagent INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE sessions ADD COLUMN parent_conversation_id TEXT;
      ALTER TABLE sessions ADD COLUMN title TEXT;
      ALTER TABLE sessions ADD COLUMN live_run_state TEXT;
      ALTER TABLE sessions ADD COLUMN live_state_updated_at TEXT;
      ALTER TABLE sessions ADD COLUMN is_archived INTEGER NOT NULL DEFAULT 0;
    `,
  },
  {
    version: 4,
    name: "thread_archival_and_guarded_retention_purge",
    sql: `
      ALTER TABLE threads ADD COLUMN archived_at TEXT;

      CREATE INDEX IF NOT EXISTS idx_threads_archived_updated
        ON threads (archived_at, updated_at DESC);

      CREATE TABLE IF NOT EXISTS retention_purge_guard (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        active INTEGER NOT NULL DEFAULT 0
      );

      INSERT OR IGNORE INTO retention_purge_guard (id, active) VALUES (1, 0);

      -- Replace unconditional delete trigger with guarded trigger:
      -- ad-hoc DELETEs remain strictly blocked; only owner retention purge inside
      -- an explicit BEGIN IMMEDIATE transaction may prune expired archived rows.
      DROP TRIGGER IF EXISTS trg_messages_immutable_delete;

      CREATE TRIGGER trg_messages_immutable_delete
        BEFORE DELETE ON messages
        WHEN (SELECT active FROM retention_purge_guard WHERE id = 1) != 1
      BEGIN
        SELECT RAISE(ABORT, 'messages table is append-only; rows cannot be deleted outside owner retention purge');
      END;
    `,
  },
  {
    version: 5,
    name: "session_client_type",
    sql: `
      ALTER TABLE sessions ADD COLUMN client_type TEXT NOT NULL DEFAULT 'antigravity';
    `,
  },
  {
    version: 6,
    name: "messages_fts5_search",
    sql: `
      CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
        topic,
        body,
        from_project,
        to_project,
        content='messages',
        content_rowid='seq',
        tokenize='unicode61'
      );

      CREATE TRIGGER IF NOT EXISTS trg_messages_fts_insert
        AFTER INSERT ON messages
      BEGIN
        INSERT INTO messages_fts(rowid, topic, body, from_project, to_project)
        VALUES (new.seq, new.topic, new.body, new.from_project, new.to_project);
      END;

      CREATE TRIGGER IF NOT EXISTS trg_messages_fts_delete
        AFTER DELETE ON messages
      BEGIN
        INSERT INTO messages_fts(messages_fts, rowid, topic, body, from_project, to_project)
        VALUES ('delete', old.seq, old.topic, old.body, old.from_project, old.to_project);
      END;

      INSERT INTO messages_fts(messages_fts) VALUES('rebuild');
    `,
  },
  {
    version: 7,
    name: "notification_receipts",
    sql: `
      CREATE TABLE IF NOT EXISTS notification_receipts (
        message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
        kind TEXT NOT NULL CHECK (kind IN ('held_owner', 'external_notify')),
        notified_at TEXT NOT NULL,
        PRIMARY KEY (message_id, kind)
      );
    `,
  },
  {
    version: 8,
    name: "notification_receipts_renudge",
    sql: `
      CREATE TABLE IF NOT EXISTS notification_receipts_v8 (
        message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
        kind TEXT NOT NULL CHECK (kind IN ('held_owner', 'held_owner_renudge', 'external_notify')),
        notified_at TEXT NOT NULL,
        PRIMARY KEY (message_id, kind)
      );
      INSERT OR IGNORE INTO notification_receipts_v8 (message_id, kind, notified_at)
      SELECT message_id, kind, notified_at FROM notification_receipts;
      DROP TABLE notification_receipts;
      ALTER TABLE notification_receipts_v8 RENAME TO notification_receipts;
    `,
  },
  {
    version: 9,
    name: "session_lifecycle_and_wake_waiters",
    sql: `
      ALTER TABLE sessions ADD COLUMN owner_opt_out INTEGER NOT NULL DEFAULT 0;

      CREATE TABLE IF NOT EXISTS wake_waiters (
        conversation_id TEXT PRIMARY KEY,
        pid INTEGER NOT NULL,
        lease_token TEXT NOT NULL,
        started_at TEXT NOT NULL,
        heartbeat_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_wake_waiters_heartbeat
        ON wake_waiters (heartbeat_at);
    `,
  },
  {
    version: 10,
    name: "injection_receipt_ack_token",
    sql: `
      ALTER TABLE injection_receipts ADD COLUMN ack_token TEXT;
    `,
  },
  {
    version: 11,
    name: "session_live_turn_id",
    sql: `
      ALTER TABLE sessions ADD COLUMN live_turn_id TEXT;
    `,
  },
];

export const LATEST_SCHEMA_VERSION = MIGRATIONS[MIGRATIONS.length - 1]!.version;

export function hasMessagesFts(db: DatabaseSync): boolean {
  try {
    const row = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'messages_fts'",
      )
      .get() as { name: string } | undefined;
    return Boolean(row?.name);
  } catch {
    return false;
  }
}

export function getSchemaVersion(db: DatabaseSync): number {
  try {
    const row = db
      .prepare("SELECT COALESCE(MAX(version), 0) AS v FROM schema_migrations")
      .get() as { v: number } | undefined;
    return row?.v ?? 0;
  } catch {
    return 0;
  }
}

export function openBusDatabase(
  dbPath: string,
  options?: { skipMigrations?: boolean },
): DatabaseSync {
  const db = new DatabaseSync(dbPath);
  // Configure concurrency & durability pragmas before any writes
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA synchronous = NORMAL;");
  db.exec("PRAGMA foreign_keys = ON;");
  if (!options?.skipMigrations) {
    runMigrations(db);
  }
  return db;
}

export function runMigrations(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL
    );
  `);

  const appliedRows = db
    .prepare("SELECT version FROM schema_migrations")
    .all() as Array<{ version: number }>;
  const applied = new Set(appliedRows.map((r) => r.version));

  for (const migration of MIGRATIONS) {
    if (applied.has(migration.version)) {
      continue;
    }
    withImmediateTransaction(db, () => {
      // Re-check inside lock for concurrent cold-starts
      const exists = db
        .prepare("SELECT 1 AS found FROM schema_migrations WHERE version = ?")
        .get(migration.version) as { found: number } | undefined;
      if (exists) {
        return;
      }
      try {
        db.exec(migration.sql);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (
          migration.name === "messages_fts5_search" &&
          /no such module:\s*fts5/i.test(msg)
        ) {
          // Node.js 22.5–22.15 builds omit SQLITE_ENABLE_FTS5; gracefully fall back to LIKE search.
        } else {
          throw err;
        }
      }
      db.prepare(
        "INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)",
      ).run(migration.version, migration.name, new Date().toISOString());
    });
  }
}

export function withImmediateTransaction<T>(
  db: DatabaseSync,
  fn: () => T,
): T {
  db.exec("BEGIN IMMEDIATE;");
  try {
    const result = fn();
    db.exec("COMMIT;");
    return result;
  } catch (err) {
    try {
      db.exec("ROLLBACK;");
    } catch {
      // Ignore rollback errors if transaction was already closed
    }
    throw err;
  }
}
