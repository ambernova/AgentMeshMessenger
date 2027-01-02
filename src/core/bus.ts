import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { computeAnalyticsReport, formatAnalyticsCsv } from "./analytics.js";
import { AuditLogger } from "./audit.js";
import {
  loadConfig,
  normalizePath,
  resolveEffectiveDeliveryMode,
  resolveExternalPushMode,
  resolveProjectAlias,
  resolveProjectMaxHops,
} from "./config.js";
import { hasMessagesFts, openBusDatabase, withImmediateTransaction } from "./db.js";
import { writeAppendOnlyMarkdown } from "./mirror.js";
import { ensureMessengerDirs, getMessengerPaths, type MessengerPaths } from "./paths.js";
import { evaluatePolicy, loadPolicy } from "./policy.js";
import type {
  AnalyticsExportResult,
  AnalyticsQuery,
  AnalyticsReport,
  AppConfig,
  AuditEvent,
  ClaudePermissionMode,
  ClaudeWakeMode,
  DeliveryMode,
  DeliveryRecord,
  DeliveryState,
  DeliveryStatusRecord,
  EffectiveDeliveryMode,
  ExternalPushMode,
  MessageRecord,
  MessageStatus,
  MessageWithDelivery,
  PolicyViolation,
  ProjectDirectoryEntry,
  RetentionConfig,
  RetentionResult,
  RoutePolicyAction,
  RoutePolicyRule,
  RouteRule,
  SearchMessagesQuery,
  SearchMessagesResult,
  SearchResultItem,
  SessionRecord,
  StorageStats,
  ThreadRecord,
  ThreadTimelineEntry,
} from "./types.js";

export class BusError extends Error {
  readonly code: string;
  readonly details?: unknown;

  constructor(code: string, message: string, details?: unknown) {
    super(message);
    this.name = "BusError";
    this.code = code;
    this.details = details;
  }
}

export interface RegisterSessionInput {
  conversation_id: string;
  workspace_paths: string[];
  cwd?: string;
  client_type?: string;
  role?: string | null;
  model_name?: string | null;
  title?: string | null;
  live_run_state?: string | null;
  /** Optional ISO timestamp of when the state event occurred (for monotonic ordering). */
  live_state_at?: string | null;
  /** Optional turn identifier associated with the running/idle transition. */
  live_turn_id?: string | null;
  is_subagent?: boolean;
  parent_conversation_id?: string | null;
  /** When true (e.g. SessionStart / active hook), unarchive a non-subagent session archived by SessionEnd and restore accept_incoming unless owner opted out. */
  reactivate_archived?: boolean;
}

export interface SessionRuntimeMetadata {
  title?: string | null;
  live_run_state?: string | null;
  /** Optional ISO timestamp of when the state event occurred (for monotonic ordering). */
  live_state_at?: string | null;
  /** Optional turn identifier associated with the running/idle transition. */
  live_turn_id?: string | null;
  is_subagent?: boolean;
  parent_conversation_id?: string | null;
  is_archived?: boolean;
}

export interface UpdateSessionInput {
  conversation_id: string;
  role?: string | null;
  topics?: string[];
  accept_incoming?: boolean;
}

export interface SendMessageInput {
  conversation_id: string;
  to_project: string;
  topic: string;
  body: string;
  status?: MessageStatus;
  thread_id?: string;
  ref_id?: string;
  to_conversation_id?: string;
  to_role?: string;
  delivery_mode?: DeliveryMode;
  notify_on_ack?: boolean;
  /** Optional deterministic ISO timestamp (internal/testing clock override; never exposed via MCP). */
  now_iso?: string;
}

export interface SendMessageResult {
  message: MessageRecord;
  delivery: DeliveryRecord;
  mirror_path: string | null;
}

export interface InboxQuery {
  project?: string;
  conversation_id?: string;
  status?: MessageStatus;
  topic?: string;
  since?: string;
  until?: string;
  unread_only?: boolean;
  include_held?: boolean;
  /** Only true for human owner CLI / app-only UI; agents must never see held bodies */
  include_held_bodies?: boolean;
  limit?: number;
}

export interface InboxResult {
  project: string;
  messages: MessageWithDelivery[];
  held_count: number;
  held_summaries: Array<{
    id: string;
    thread_id: string;
    from_project: string;
    to_project: string;
    topic: string;
    status: MessageStatus;
    hold_reason: string | null;
    created_at: string;
  }>;
}

export interface ReadThreadOptions {
  thread_or_msg_id: string;
  caller_conversation_id?: string;
  /** Only true for human owner CLI / app-only UI */
  is_owner?: boolean;
  /** When true, compacts earlier messages into concise previews while keeping the latest message full */
  compact?: boolean;
}

export interface ReadThreadResult {
  thread: ThreadRecord;
  compact?: boolean;
  participants?: string[];
  total_messages?: number;
  approx_saved_bytes?: number;
  status_timeline?: ThreadTimelineEntry[];
  messages: Array<
    MessageWithDelivery & {
      redacted_held?: boolean;
      compacted?: boolean;
      full_body_bytes?: number;
      omitted_bytes?: number;
    }
  >;
}

export interface AckInput {
  conversation_id: string;
  message_ids: string[];
  note?: string;
  /** Optional one-time capability token from hook/wake injection for synthetic MCP fallback sessions. */
  ack_token?: string;
}

export interface AckResult {
  acked_ids: string[];
  already_acked_ids: string[];
  not_found_ids: string[];
  held_ids: string[];
  unauthorized_ids: string[];
  notification_message_ids: string[];
}

export interface ClaimedDeliveryRollback {
  message_id: string;
  was_untargeted: boolean;
  was_pending: boolean;
}

export interface PreInvocationCheckResult {
  session: SessionRecord;
  needs_identity_injection: boolean;
  deliverable_messages: MessageWithDelivery[];
  claimed_deliveries: ClaimedDeliveryRollback[];
  /** One-time receipt token recorded on injection_receipts for synthetic MCP fallback acking. */
  ack_token?: string | null;
  held_messages: Array<{
    id: string;
    thread_id: string;
    from_project: string;
    to_project: string;
    topic: string;
    status: MessageStatus;
    hold_reason: string | null;
    created_at: string;
  }>;
}

export interface ApproveOwnerGateResult {
  message: MessageRecord;
  delivery: DeliveryRecord;
  thread: ThreadRecord;
}

export interface ExportMarkdownInput {
  thread_id?: string;
  since?: string;
  until?: string;
  output_dir?: string;
  channel?: string;
  /** Only true for owner CLI; agents cannot export held_owner payloads */
  is_owner?: boolean;
}

export interface ExportMarkdownResult {
  exported_count: number;
  files: Array<{ message_id: string; file_path: string }>;
}

export interface ThreadSummary {
  thread_id: string;
  topic: string;
  created_by_project: string;
  hop_count: number;
  max_hops: number;
  archived_at: string | null;
  created_at: string;
  updated_at: string;
  message_count: number;
  unread_count: number;
  held_count: number;
  latest_message_id: string;
  latest_from: string;
  latest_to: string;
  latest_from_client?: string | null;
  latest_from_title?: string | null;
  latest_to_client?: string | null;
  latest_to_title?: string | null;
  latest_status: MessageStatus;
  latest_delivery_state: DeliveryState;
  latest_preview: string;
  participants: string[];
}

export interface OwnerComposeInput {
  to_project: string;
  topic: string;
  body: string;
  status?: MessageStatus;
  thread_id?: string;
  ref_id?: string;
  to_conversation_id?: string;
  to_role?: string;
  delivery_mode?: DeliveryMode;
  delay_seconds?: number;
}

interface SessionRow {
  conversation_id: string;
  project_alias: string;
  client_type?: string | null;
  workspace_paths_json: string;
  cwd: string;
  model_name: string | null;
  role: string | null;
  topics_json: string;
  accept_incoming: number;
  is_subagent: number;
  parent_conversation_id: string | null;
  is_archived: number;
  title: string | null;
  live_run_state: string | null;
  live_state_updated_at: string | null;
  live_turn_id?: string | null;
  identity_injected_at: string | null;
  started_at: string;
  last_seen_at: string;
}

interface JoinedMessageRow {
  m_seq: number;
  m_id: string;
  m_thread_id: string;
  m_ref_id: string | null;
  m_from_project: string;
  m_from_conversation_id: string;
  m_to_project: string;
  m_to_conversation_id: string | null;
  m_to_role: string | null;
  m_topic: string;
  m_status: MessageStatus;
  m_body: string;
  m_hop_count: number;
  m_created_at: string;
  d_id: string;
  d_message_id: string;
  d_to_project: string;
  d_target_conversation_id: string | null;
  d_to_role: string | null;
  d_requested_mode: DeliveryMode;
  d_effective_mode: "passive" | "push";
  d_state: DeliveryState;
  d_hold_reason: string | null;
  d_idempotency_key: string;
  d_attempts: number;
  d_next_attempt_at: string | null;
  d_deliver_after: string | null;
  d_notify_on_ack: number;
  d_cancelled_at: string | null;
  d_dispatched_at: string | null;
  d_acked_at: string | null;
  d_acked_by_conversation_id: string | null;
  d_ack_note: string | null;
  d_approved_at: string | null;
  d_approved_by: string | null;
  d_last_error: string | null;
  d_created_at: string;
  d_updated_at: string;
  mr_file_path: string | null;
  sf_client_type?: string | null;
  sf_title?: string | null;
  st_client_type?: string | null;
  st_title?: string | null;
}

const JOINED_SELECT = `
  SELECT
    m.seq AS m_seq,
    m.id AS m_id,
    m.thread_id AS m_thread_id,
    m.ref_id AS m_ref_id,
    m.from_project AS m_from_project,
    m.from_conversation_id AS m_from_conversation_id,
    m.to_project AS m_to_project,
    m.to_conversation_id AS m_to_conversation_id,
    m.to_role AS m_to_role,
    m.topic AS m_topic,
    m.status AS m_status,
    m.body AS m_body,
    m.hop_count AS m_hop_count,
    m.created_at AS m_created_at,
    d.id AS d_id,
    d.message_id AS d_message_id,
    d.to_project AS d_to_project,
    d.target_conversation_id AS d_target_conversation_id,
    d.to_role AS d_to_role,
    d.requested_mode AS d_requested_mode,
    d.effective_mode AS d_effective_mode,
    d.state AS d_state,
    d.hold_reason AS d_hold_reason,
    d.idempotency_key AS d_idempotency_key,
    d.attempts AS d_attempts,
    d.next_attempt_at AS d_next_attempt_at,
    d.deliver_after AS d_deliver_after,
    d.notify_on_ack AS d_notify_on_ack,
    d.cancelled_at AS d_cancelled_at,
    d.dispatched_at AS d_dispatched_at,
    d.acked_at AS d_acked_at,
    d.acked_by_conversation_id AS d_acked_by_conversation_id,
    d.ack_note AS d_ack_note,
    d.approved_at AS d_approved_at,
    d.approved_by AS d_approved_by,
    d.last_error AS d_last_error,
    d.created_at AS d_created_at,
    d.updated_at AS d_updated_at,
    mr.file_path AS mr_file_path,
    sf.client_type AS sf_client_type,
    sf.title AS sf_title,
    st.client_type AS st_client_type,
    st.title AS st_title
  FROM messages m
  JOIN deliveries d ON d.message_id = m.id
  LEFT JOIN mirror_records mr ON mr.message_id = m.id
  LEFT JOIN sessions sf ON sf.conversation_id = m.from_conversation_id
  LEFT JOIN sessions st ON st.conversation_id = COALESCE(d.acked_by_conversation_id, d.target_conversation_id, m.to_conversation_id)
`;

const CODEX_UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function getCodexSessionVariants(rawId: string): {
  nativeUuid: string;
  bareId: string;
  prefixedId: string;
} | null {
  const trimmed = rawId.trim();
  if (!trimmed) return null;
  if (CODEX_UUID_RE.test(trimmed)) {
    return {
      nativeUuid: trimmed,
      bareId: trimmed,
      prefixedId: `codex-${trimmed}`,
    };
  }
  if (trimmed.startsWith("codex-")) {
    const bare = trimmed.slice("codex-".length);
    if (CODEX_UUID_RE.test(bare)) {
      return {
        nativeUuid: bare,
        bareId: bare,
        prefixedId: trimmed,
      };
    }
  }
  return null;
}

/**
 * Enforces monotonic event ordering and turn-identity protection for session
 * live_run_state transitions:
 * - A delayed event with eventAt < existing.live_state_updated_at cannot overwrite newer state.
 * - A Stop/idle event carrying an older turn_id cannot clear a newer active turn's RUN_STATE_RUNNING.
 */
export function shouldApplySessionStateTransition(
  existing: {
    live_run_state: string | null;
    live_state_updated_at: string | null;
    live_turn_id?: string | null;
  },
  incoming: {
    live_run_state: string | null | undefined;
    event_at: string;
    turn_id?: string | null;
  },
): boolean {
  if (!incoming.live_run_state) {
    return false;
  }
  const existingMs = existing.live_state_updated_at
    ? Date.parse(existing.live_state_updated_at)
    : NaN;
  const incomingMs = Date.parse(incoming.event_at);

  // Never let an older timestamp overwrite a newer recorded state transition
  if (
    !Number.isNaN(existingMs) &&
    !Number.isNaN(incomingMs) &&
    incomingMs < existingMs
  ) {
    return false;
  }

  // Never let a delayed Stop/idle for a previous turn clear a newer active turn
  if (
    incoming.live_run_state === "RUN_STATE_IDLE" &&
    existing.live_run_state === "RUN_STATE_RUNNING" &&
    existing.live_turn_id &&
    incoming.turn_id &&
    incoming.turn_id !== existing.live_turn_id
  ) {
    return false;
  }

  return true;
}

function mapSessionRow(row: SessionRow): SessionRecord {
  return {
    conversation_id: row.conversation_id,
    project_alias: row.project_alias,
    client_type: row.client_type || "antigravity",
    workspace_paths: JSON.parse(row.workspace_paths_json) as string[],
    cwd: row.cwd,
    model_name: row.model_name,
    role: row.role,
    topics: JSON.parse(row.topics_json) as string[],
    accept_incoming: row.accept_incoming !== 0,
    is_subagent: row.is_subagent !== 0,
    parent_conversation_id: row.parent_conversation_id ?? null,
    is_archived: row.is_archived !== 0,
    title: row.title ?? null,
    live_run_state: row.live_run_state ?? null,
    live_state_updated_at: row.live_state_updated_at ?? null,
    live_turn_id: row.live_turn_id ?? null,
    identity_injected_at: row.identity_injected_at,
    started_at: row.started_at,
    last_seen_at: row.last_seen_at,
  };
}

function mapJoinedRow(row: JoinedMessageRow): MessageWithDelivery {
  return {
    message: {
      seq: row.m_seq,
      id: row.m_id,
      thread_id: row.m_thread_id,
      ref_id: row.m_ref_id,
      from_project: row.m_from_project,
      from_conversation_id: row.m_from_conversation_id,
      to_project: row.m_to_project,
      to_conversation_id: row.m_to_conversation_id,
      to_role: row.m_to_role,
      topic: row.m_topic,
      status: row.m_status,
      body: row.m_body,
      hop_count: row.m_hop_count,
      created_at: row.m_created_at,
    },
    delivery: {
      id: row.d_id,
      message_id: row.d_message_id,
      to_project: row.d_to_project,
      target_conversation_id: row.d_target_conversation_id,
      to_role: row.d_to_role,
      requested_mode: row.d_requested_mode,
      effective_mode: row.d_effective_mode,
      state: row.d_state,
      hold_reason: row.d_hold_reason,
      idempotency_key: row.d_idempotency_key,
      attempts: row.d_attempts,
      next_attempt_at: row.d_next_attempt_at,
      deliver_after: row.d_deliver_after,
      notify_on_ack: row.d_notify_on_ack !== 0,
      cancelled_at: row.d_cancelled_at,
      dispatched_at: row.d_dispatched_at,
      acked_at: row.d_acked_at,
      acked_by_conversation_id: row.d_acked_by_conversation_id,
      ack_note: row.d_ack_note,
      approved_at: row.d_approved_at,
      approved_by: row.d_approved_by,
      last_error: row.d_last_error,
      created_at: row.d_created_at,
      updated_at: row.d_updated_at,
    },
    mirror_path: row.mr_file_path,
    from_client_type: resolveClientTypeFromRow(
      row.m_from_project,
      row.m_from_conversation_id,
      row.sf_client_type,
    ),
    from_session_title: resolveSessionTitleFromRow(
      row.m_from_project,
      row.m_from_conversation_id,
      row.sf_title,
    ),
    to_client_type: resolveClientTypeFromRow(
      row.m_to_project,
      row.d_acked_by_conversation_id ??
        row.d_target_conversation_id ??
        row.m_to_conversation_id,
      row.st_client_type,
    ),
    to_session_title: resolveSessionTitleFromRow(
      row.m_to_project,
      row.d_acked_by_conversation_id ??
        row.d_target_conversation_id ??
        row.m_to_conversation_id,
      row.st_title,
    ),
  };
}

function resolveClientTypeFromRow(
  project: string,
  conversationId: string | null | undefined,
  joinedClientType: string | null | undefined,
): string | null {
  if (joinedClientType) return joinedClientType;
  if (
    project === "owner" ||
    conversationId === "owner-ui" ||
    conversationId === "owner-cli"
  ) {
    return "owner";
  }
  if (conversationId?.startsWith("claude-")) return "claude-code";
  if (conversationId?.startsWith("codex-")) return "codex";
  if (conversationId?.startsWith("ext-claude-desktop-")) return "claude-desktop";
  if (conversationId?.startsWith("ext-cursor-")) return "cursor";
  return null;
}

function resolveSessionTitleFromRow(
  project: string,
  conversationId: string | null | undefined,
  joinedTitle: string | null | undefined,
): string | null {
  if (joinedTitle && joinedTitle.trim().length > 0) return joinedTitle.trim();
  if (
    project === "owner" ||
    conversationId === "owner-ui" ||
    conversationId === "owner-cli"
  ) {
    return "Owner";
  }
  return null;
}

export class MessageBus {
  readonly paths: MessengerPaths;
  readonly db: DatabaseSync;
  readonly audit: AuditLogger;

  constructor(explicitHomeDir?: string, options?: { skipMigrations?: boolean }) {
    this.paths = getMessengerPaths(explicitHomeDir);
    ensureMessengerDirs(this.paths);
    this.db = openBusDatabase(this.paths.dbPath, options);
    this.audit = new AuditLogger(this.paths.auditLogPath);
  }

  getConfig(): AppConfig {
    return loadConfig(this.paths.configPath);
  }

  close(): void {
    this.db.close();
  }

  /**
   * Resolves a Codex session identifier across bare `<uuid>` and `codex-<uuid>` forms
   * strictly by exact UUID equivalence (never by worktree or title).
   * Preserves exact existing IDs without creating duplicate rows.
   */
  resolveCodexSessionId(rawId: string, clientTypeHint?: string): string {
    const trimmed = rawId.trim();
    if (!trimmed) return trimmed;
    const exact = this.db
      .prepare("SELECT conversation_id FROM sessions WHERE conversation_id = ?")
      .get(trimmed) as { conversation_id: string } | undefined;
    if (exact) {
      return exact.conversation_id;
    }
    const variants = getCodexSessionVariants(trimmed);
    if (!variants) {
      return trimmed;
    }
    const isCodexContext =
      clientTypeHint === "codex" || trimmed.startsWith("codex-");
    const alternate =
      trimmed === variants.bareId ? variants.prefixedId : variants.bareId;
    const twin = this.db
      .prepare(
        "SELECT conversation_id, client_type FROM sessions WHERE conversation_id = ?",
      )
      .get(alternate) as
      | { conversation_id: string; client_type: string | null }
      | undefined;
    if (twin && (twin.client_type === "codex" || isCodexContext)) {
      return twin.conversation_id;
    }
    return trimmed;
  }

  private getCodexEquivalentIds(
    conversationId: string,
    clientType?: string | null,
  ): string[] {
    const variants = getCodexSessionVariants(conversationId);
    if (
      variants &&
      (clientType === "codex" || conversationId.startsWith("codex-"))
    ) {
      return [variants.bareId, variants.prefixedId];
    }
    return [conversationId];
  }

  private clearBusyBackoffForSessionTx(
    conversationId: string,
    projectAlias: string | null,
    clientType: string | null,
    now: string,
  ): number {
    const ids = this.getCodexEquivalentIds(conversationId, clientType);
    const idPlaceholders = ids.map(() => "?").join(", ");
    const params: string[] = [now, ...ids];
    let projectClause = "";
    if (projectAlias) {
      projectClause = " OR (target_conversation_id IS NULL AND to_project = ?)";
      params.push(projectAlias);
    }
    const res = this.db
      .prepare(
        `UPDATE deliveries
         SET next_attempt_at = NULL,
             updated_at = ?
         WHERE state = 'pending'
           AND last_error = 'TARGET_BUSY_RUNNING'
           AND (target_conversation_id IN (${idPlaceholders})${projectClause})`,
      )
      .run(...params);
    return Number(res.changes ?? 0);
  }

  clearBusyBackoffForSession(conversationId: string): number {
    const now = new Date().toISOString();
    return withImmediateTransaction(this.db, () => {
      const resolvedId = this.resolveCodexSessionId(conversationId);
      const sess = this.db
        .prepare(
          "SELECT conversation_id, project_alias, client_type FROM sessions WHERE conversation_id = ?",
        )
        .get(resolvedId) as
        | { conversation_id: string; project_alias: string; client_type: string | null }
        | undefined;
      if (!sess) return 0;
      return this.clearBusyBackoffForSessionTx(
        sess.conversation_id,
        sess.project_alias,
        sess.client_type,
        now,
      );
    });
  }

  registerOrTouchSession(input: RegisterSessionInput): SessionRecord {
    const config = this.getConfig();
    const alias = resolveProjectAlias(input.workspace_paths, input.cwd, config);
    const now = new Date().toISOString();
    const stateEventAt = input.live_state_at?.trim() || now;
    const pathsJson = JSON.stringify(input.workspace_paths ?? []);
    const cwd = input.cwd ?? input.workspace_paths[0] ?? "";

    return withImmediateTransaction(this.db, () => {
      const effectiveConversationId = this.resolveCodexSessionId(
        input.conversation_id,
        input.client_type,
      );
      const existing = this.db
        .prepare("SELECT * FROM sessions WHERE conversation_id = ?")
        .get(effectiveConversationId) as SessionRow | undefined;

      let transitionedToIdle = false;
      if (existing) {
        const aliasChanged = existing.project_alias !== alias;
        const reactivate = input.reactivate_archived ? 1 : 0;
        const applyState = shouldApplySessionStateTransition(existing, {
          live_run_state: input.live_run_state,
          event_at: stateEventAt,
          turn_id: input.live_turn_id,
        });
        const nextRunState = applyState ? (input.live_run_state ?? null) : null;
        const nextStateAt = applyState ? stateEventAt : null;
        const nextTurnId = applyState
          ? input.live_turn_id !== undefined
            ? input.live_turn_id
            : nextRunState === "RUN_STATE_RUNNING"
              ? null
              : existing.live_turn_id ?? null
          : existing.live_turn_id ?? null;
        transitionedToIdle = applyState && nextRunState === "RUN_STATE_IDLE";

        this.db
          .prepare(
            `UPDATE sessions
             SET project_alias = ?,
                 client_type = COALESCE(?, client_type),
                 workspace_paths_json = ?,
                 cwd = ?,
                 model_name = COALESCE(?, model_name),
                 role = COALESCE(?, role),
                 title = COALESCE(?, title),
                 live_run_state = COALESCE(?, live_run_state),
                 live_state_updated_at = COALESCE(?, live_state_updated_at),
                 live_turn_id = ?,
                 is_subagent = CASE WHEN ? = 1 THEN 1 ELSE is_subagent END,
                 parent_conversation_id = COALESCE(?, parent_conversation_id),
                 is_archived = CASE WHEN ? = 1 AND ? = 0 AND is_subagent = 0 THEN 0 ELSE is_archived END,
                 accept_incoming = CASE
                   WHEN ? = 1 THEN 0
                   WHEN ? = 1 AND is_subagent = 0 AND COALESCE(owner_opt_out, 0) = 0 THEN 1
                   ELSE accept_incoming
                 END,
                 identity_injected_at = CASE WHEN ? = 1 THEN NULL ELSE identity_injected_at END,
                 last_seen_at = ?
             WHERE conversation_id = ?`,
          )
          .run(
            alias,
            input.client_type ?? null,
            pathsJson,
            cwd,
            input.model_name ?? null,
            input.role ?? null,
            input.title ?? null,
            nextRunState,
            nextStateAt,
            nextTurnId,
            input.is_subagent ? 1 : 0,
            input.parent_conversation_id ?? null,
            reactivate,
            input.is_subagent ? 1 : 0,
            input.is_subagent ? 1 : 0,
            reactivate,
            aliasChanged ? 1 : 0,
            now,
            effectiveConversationId,
          );
      } else {
        const isSub = input.is_subagent ? 1 : 0;
        const clientType = input.client_type?.trim() || "antigravity";
        transitionedToIdle = input.live_run_state === "RUN_STATE_IDLE";
        this.db
          .prepare(
            `INSERT INTO sessions (
              conversation_id, project_alias, client_type, workspace_paths_json, cwd, model_name,
              role, topics_json, accept_incoming, is_subagent, parent_conversation_id,
              is_archived, title, live_run_state, live_state_updated_at, live_turn_id,
              identity_injected_at, started_at, last_seen_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, '[]', ?, ?, ?, 0, ?, ?, ?, ?, NULL, ?, ?)`,
          )
          .run(
            effectiveConversationId,
            alias,
            clientType,
            pathsJson,
            cwd,
            input.model_name ?? null,
            input.role ?? null,
            isSub ? 0 : 1,
            isSub,
            input.parent_conversation_id ?? null,
            input.title ?? null,
            input.live_run_state ?? null,
            input.live_run_state ? stateEventAt : null,
            input.live_turn_id ?? null,
            now,
            now,
          );

        this.audit.log("session_registered", {
          conversation_id: effectiveConversationId,
          project_alias: alias,
          client_type: clientType,
          is_subagent: Boolean(input.is_subagent),
        });
      }

      const row = this.db
        .prepare("SELECT * FROM sessions WHERE conversation_id = ?")
        .get(effectiveConversationId) as unknown as SessionRow;

      if (transitionedToIdle) {
        this.clearBusyBackoffForSessionTx(
          row.conversation_id,
          row.project_alias,
          row.client_type ?? null,
          now,
        );
      }

      // Deduplicate: archive any alternate Codex bare/prefixed twin row for the exact same UUID
      const codexVariants =
        row.client_type === "codex"
          ? getCodexSessionVariants(row.conversation_id)
          : null;
      if (codexVariants) {
        const twinId =
          row.conversation_id === codexVariants.bareId
            ? codexVariants.prefixedId
            : codexVariants.bareId;
        this.db
          .prepare(
            `UPDATE sessions
             SET is_archived = 1, accept_incoming = 0
             WHERE conversation_id = ? AND is_archived = 0`,
          )
          .run(twinId);
      }

      // Deduplicate: when a native UUID external session registers via hook for a (client_type, cwd),
      // archive any ephemeral synthetic MCP bridge row (<client>-<8hex>) for the same workspace.
      const syntheticRe = /^(claude-code|codex|cursor|mcp)-[0-9a-f]{8}$/i;
      if (
        row.client_type &&
        row.client_type !== "antigravity" &&
        !syntheticRe.test(row.conversation_id) &&
        cwd
      ) {
        const dupes = this.db
          .prepare(
            `SELECT conversation_id FROM sessions
             WHERE is_archived = 0
               AND client_type = ?
               AND cwd = ?
               AND conversation_id != ?`,
          )
          .all(row.client_type, cwd, row.conversation_id) as Array<{
          conversation_id: string;
        }>;
        for (const d of dupes) {
          if (syntheticRe.test(d.conversation_id)) {
            this.db
              .prepare(
                "UPDATE sessions SET is_archived = 1, accept_incoming = 0 WHERE conversation_id = ?",
              )
              .run(d.conversation_id);
          }
        }
      }

      return mapSessionRow(row);
    });
  }

  archiveSession(conversationId: string, archived = true): SessionRecord {
    return withImmediateTransaction(this.db, () => {
      const existing = this.db
        .prepare("SELECT * FROM sessions WHERE conversation_id = ?")
        .get(conversationId) as SessionRow | undefined;
      if (!existing) {
        throw new BusError("NOT_FOUND", `Session '${conversationId}' not found.`);
      }
      this.db
        .prepare(
          `UPDATE sessions
           SET is_archived = ?,
               accept_incoming = CASE
                 WHEN ? = 1 THEN 0
                 WHEN is_subagent = 0 AND COALESCE(owner_opt_out, 0) = 0 THEN 1
                 ELSE accept_incoming
               END,
               live_run_state = CASE WHEN ? = 1 THEN 'NOT_FOUND' ELSE live_run_state END
           WHERE conversation_id = ?`,
        )
        .run(archived ? 1 : 0, archived ? 1 : 0, archived ? 1 : 0, conversationId);
      if (archived) {
        this.db
          .prepare("DELETE FROM wake_waiters WHERE conversation_id = ?")
          .run(conversationId);
      }
      const updated = this.db
        .prepare("SELECT * FROM sessions WHERE conversation_id = ?")
        .get(conversationId) as unknown as SessionRow;
      return mapSessionRow(updated);
    });
  }

  /**
   * Archives stale/dead external sessions (synthetic MCP bridges, short-lived orphan
   * sub-turn helper sessions, deleted git worktrees, and NOT_FOUND rows) and reconciles
   * worktree project aliases back to their parent repository alias.
   */
  cleanupStaleExternalSessions(options?: {
    syntheticMaxAgeMinutes?: number;
    missingCwdMinAgeMinutes?: number;
    orphanMinAgeMinutes?: number;
  }): {
    archived_synthetic: number;
    archived_not_found: number;
    archived_missing_cwd: number;
    archived_orphans: number;
    reconciled_aliases: number;
  } {
    const synthMaxAgeMs = (options?.syntheticMaxAgeMinutes ?? 5) * 60_000;
    const missingCwdMinAgeMs = (options?.missingCwdMinAgeMinutes ?? 5) * 60_000;
    const orphanMinAgeMs = (options?.orphanMinAgeMinutes ?? 2) * 60_000;
    const nowMs = Date.now();
    const syntheticRe = /^(claude-code|codex|cursor|mcp)-[0-9a-f]{8}$/i;
    const config = this.getConfig();

    let archived_synthetic = 0;
    let archived_not_found = 0;
    let archived_missing_cwd = 0;
    let archived_orphans = 0;
    let reconciled_aliases = 0;

    const rows = this.db
      .prepare(
        `SELECT s.conversation_id, s.project_alias, s.client_type, s.workspace_paths_json,
                s.cwd, s.live_run_state, s.started_at, s.last_seen_at,
                (SELECT COUNT(*) FROM messages m WHERE m.from_conversation_id = s.conversation_id) AS sent_count,
                (SELECT COUNT(*) FROM deliveries d WHERE d.target_conversation_id = s.conversation_id) AS targeted_count
         FROM sessions s
         WHERE s.is_archived = 0 AND s.is_subagent = 0`,
      )
      .all() as Array<{
      conversation_id: string;
      project_alias: string;
      client_type: string;
      workspace_paths_json: string;
      cwd: string;
      live_run_state: string | null;
      started_at: string;
      last_seen_at: string;
      sent_count: number;
      targeted_count: number;
    }>;

    // Count active peers per (client_type, cwd) to detect ephemeral orphan helper sessions
    const peerCounts = new Map<string, number>();
    for (const r of rows) {
      if (r.client_type !== "antigravity" && r.cwd) {
        const key = `${r.client_type}::${r.cwd}`;
        peerCounts.set(key, (peerCounts.get(key) ?? 0) + 1);
      }
    }

    const toArchive: string[] = [];
    const aliasFixes: Array<{ id: string; alias: string }> = [];

    for (const r of rows) {
      // Reconcile git worktree project aliases to their parent repo alias
      if (r.cwd) {
        let wsPaths: string[] = [];
        try {
          wsPaths = JSON.parse(r.workspace_paths_json) as string[];
        } catch {
          wsPaths = [];
        }
        const canonical = resolveProjectAlias(wsPaths, r.cwd, config);
        if (canonical && canonical !== r.project_alias) {
          aliasFixes.push({ id: r.conversation_id, alias: canonical });
          reconciled_aliases++;
        }
      }

      if (r.live_run_state === "NOT_FOUND") {
        toArchive.push(r.conversation_id);
        archived_not_found++;
        continue;
      }

      if (r.client_type === "antigravity") {
        continue;
      }

      const lastMs = Date.parse(r.last_seen_at) || 0;
      const startMs = Date.parse(r.started_at) || lastMs;
      const ageMs = nowMs - lastMs;
      const lifetimeMs = Math.max(0, lastMs - startMs);

      if (syntheticRe.test(r.conversation_id) && ageMs >= synthMaxAgeMs) {
        toArchive.push(r.conversation_id);
        archived_synthetic++;
        continue;
      }

      // Ephemeral helper / sub-turn Claude/Codex invocations that lived <5s, sent 0 messages,
      // and never closed cleanly (stuck RUNNING/null or duplicated an active session in same cwd)
      const hasPeers = (peerCounts.get(`${r.client_type}::${r.cwd}`) ?? 0) > 1;
      if (
        lifetimeMs < 5_000 &&
        ageMs >= orphanMinAgeMs &&
        r.sent_count === 0 &&
        r.targeted_count === 0 &&
        (r.live_run_state !== "RUN_STATE_IDLE" || hasPeers)
      ) {
        toArchive.push(r.conversation_id);
        archived_orphans++;
        continue;
      }

      if (r.cwd && ageMs >= missingCwdMinAgeMs && !existsSync(r.cwd)) {
        toArchive.push(r.conversation_id);
        archived_missing_cwd++;
        continue;
      }
    }

    if (toArchive.length > 0 || aliasFixes.length > 0) {
      withImmediateTransaction(this.db, () => {
        if (aliasFixes.length > 0) {
          const aliasStmt = this.db.prepare(
            "UPDATE sessions SET project_alias = ? WHERE conversation_id = ?",
          );
          for (const fix of aliasFixes) {
            aliasStmt.run(fix.alias, fix.id);
          }
        }
        if (toArchive.length > 0) {
          const archiveStmt = this.db.prepare(
            "UPDATE sessions SET is_archived = 1, accept_incoming = 0 WHERE conversation_id = ?",
          );
          for (const id of toArchive) {
            archiveStmt.run(id);
          }
        }
      });
    }

    return {
      archived_synthetic,
      archived_not_found,
      archived_missing_cwd,
      archived_orphans,
      reconciled_aliases,
    };
  }

  markIdentityInjected(conversationId: string): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        "UPDATE sessions SET identity_injected_at = COALESCE(identity_injected_at, ?) WHERE conversation_id = ?",
      )
      .run(now, conversationId);
  }

  getSession(conversationId: string): SessionRecord | null {
    const resolvedId = this.resolveCodexSessionId(conversationId);
    const row = this.db
      .prepare("SELECT * FROM sessions WHERE conversation_id = ?")
      .get(resolvedId) as SessionRow | undefined;
    return row ? mapSessionRow(row) : null;
  }

  /**
   * Touches last_seen_at for an already-registered session without overwriting its
   * hook-registered workspace path or title (important for worktree MCP bridges).
   */
  touchExistingSession(conversationId: string): SessionRecord | null {
    const now = new Date().toISOString();
    return withImmediateTransaction(this.db, () => {
      const resolvedId = this.resolveCodexSessionId(conversationId);
      const existing = this.db
        .prepare("SELECT * FROM sessions WHERE conversation_id = ?")
        .get(resolvedId) as SessionRow | undefined;
      if (!existing) return null;
      this.db
        .prepare(
          `UPDATE sessions
           SET is_archived = CASE WHEN is_subagent = 0 THEN 0 ELSE is_archived END,
               accept_incoming = CASE WHEN is_subagent = 0 AND COALESCE(owner_opt_out, 0) = 0 THEN 1 ELSE accept_incoming END,
               last_seen_at = ?
           WHERE conversation_id = ?`,
        )
        .run(now, resolvedId);
      const updated = this.db
        .prepare("SELECT * FROM sessions WHERE conversation_id = ?")
        .get(resolvedId) as unknown as SessionRow;
      return mapSessionRow(updated);
    });
  }

  /**
   * Single-waiter-per-session lease management for Claude Code `asyncRewake: true` hooks.
   */
  acquireWakeLease(conversationId: string, pid: number, leaseToken: string): void {
    const now = new Date().toISOString();
    withImmediateTransaction(this.db, () => {
      this.db
        .prepare(
          `INSERT INTO wake_waiters (conversation_id, pid, lease_token, started_at, heartbeat_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(conversation_id) DO UPDATE SET
             pid = excluded.pid,
             lease_token = excluded.lease_token,
             started_at = excluded.started_at,
             heartbeat_at = excluded.heartbeat_at`,
        )
        .run(conversationId, pid, leaseToken, now, now);
    });
  }

  refreshWakeLease(conversationId: string, leaseToken: string): boolean {
    const now = new Date().toISOString();
    return withImmediateTransaction(this.db, () => {
      const sess = this.db
        .prepare("SELECT is_archived, is_subagent FROM sessions WHERE conversation_id = ?")
        .get(conversationId) as { is_archived: number; is_subagent: number } | undefined;
      if (sess && (sess.is_archived !== 0 || sess.is_subagent !== 0)) {
        this.db
          .prepare("DELETE FROM wake_waiters WHERE conversation_id = ? AND lease_token = ?")
          .run(conversationId, leaseToken);
        return false;
      }
      const res = this.db
        .prepare(
          `UPDATE wake_waiters
           SET heartbeat_at = ?
           WHERE conversation_id = ? AND lease_token = ?`,
        )
        .run(now, conversationId, leaseToken);
      return Number(res.changes) > 0;
    });
  }

  releaseWakeLease(conversationId: string, leaseToken?: string): void {
    withImmediateTransaction(this.db, () => {
      if (leaseToken) {
        this.db
          .prepare("DELETE FROM wake_waiters WHERE conversation_id = ? AND lease_token = ?")
          .run(conversationId, leaseToken);
      } else {
        this.db
          .prepare("DELETE FROM wake_waiters WHERE conversation_id = ?")
          .run(conversationId);
      }
    });
  }

  hasLiveWakeWaiter(conversationId: string, maxAgeSeconds = 30): boolean {
    const cutoffIso = new Date(Date.now() - maxAgeSeconds * 1000).toISOString();
    const row = this.db
      .prepare(
        `SELECT pid, heartbeat_at FROM wake_waiters
         WHERE conversation_id = ? AND heartbeat_at >= ?`,
      )
      .get(conversationId, cutoffIso) as { pid: number; heartbeat_at: string } | undefined;
    if (!row) return false;
    if (row.pid > 0) {
      try {
        process.kill(row.pid, 0);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === "ESRCH") {
          return false;
        }
      }
    }
    return true;
  }

  updateSessionRegistration(input: UpdateSessionInput): SessionRecord {
    const now = new Date().toISOString();
    return withImmediateTransaction(this.db, () => {
      const existing = this.db
        .prepare("SELECT * FROM sessions WHERE conversation_id = ?")
        .get(input.conversation_id) as SessionRow | undefined;
      if (!existing) {
        throw new BusError(
          "SESSION_NOT_FOUND",
          `Session '${input.conversation_id}' is not registered. Sessions are auto-registered on SessionStart/PreInvocation.`,
        );
      }

      const role = input.role !== undefined ? input.role : existing.role;
      const topicsJson =
        input.topics !== undefined ? JSON.stringify(input.topics) : existing.topics_json;
      const acceptIncoming =
        input.accept_incoming !== undefined
          ? input.accept_incoming
            ? 1
            : 0
          : existing.accept_incoming;

      this.db
        .prepare(
          `UPDATE sessions
           SET role = ?,
               topics_json = ?,
               accept_incoming = ?,
               owner_opt_out = CASE WHEN ? IS NOT NULL THEN ? ELSE owner_opt_out END,
               last_seen_at = ?
           WHERE conversation_id = ?`,
        )
        .run(
          role,
          topicsJson,
          acceptIncoming,
          input.accept_incoming !== undefined ? 1 : null,
          input.accept_incoming === false ? 1 : 0,
          now,
          input.conversation_id,
        );

      const updated = this.db
        .prepare("SELECT * FROM sessions WHERE conversation_id = ?")
        .get(input.conversation_id) as unknown as SessionRow;
      return mapSessionRow(updated);
    });
  }

  updateSessionRuntimeMetadata(
    conversationId: string,
    meta: SessionRuntimeMetadata,
  ): void {
    const now = new Date().toISOString();
    const stateEventAt = meta.live_state_at?.trim() || now;
    withImmediateTransaction(this.db, () => {
      const resolvedId = this.resolveCodexSessionId(conversationId);
      const existing = this.db
        .prepare("SELECT * FROM sessions WHERE conversation_id = ?")
        .get(resolvedId) as SessionRow | undefined;
      if (!existing) {
        return;
      }
      const isSub = meta.is_subagent === true ? 1 : meta.is_subagent === false ? 0 : null;
      const isArch = meta.is_archived === true ? 1 : meta.is_archived === false ? 0 : null;
      const applyState = shouldApplySessionStateTransition(existing, {
        live_run_state: meta.live_run_state,
        event_at: stateEventAt,
        turn_id: meta.live_turn_id,
      });
      const nextRunState = applyState ? (meta.live_run_state ?? null) : null;
      const nextStateAt = applyState ? stateEventAt : null;
      const nextTurnId = applyState
        ? meta.live_turn_id !== undefined
          ? meta.live_turn_id
          : nextRunState === "RUN_STATE_RUNNING"
            ? null
            : existing.live_turn_id ?? null
        : existing.live_turn_id ?? null;

      this.db
        .prepare(
          `UPDATE sessions
           SET title = COALESCE(?, title),
               live_run_state = COALESCE(?, live_run_state),
               live_state_updated_at = COALESCE(?, live_state_updated_at),
               live_turn_id = ?,
               is_subagent = COALESCE(?, is_subagent),
               parent_conversation_id = COALESCE(?, parent_conversation_id),
               is_archived = COALESCE(?, is_archived),
               accept_incoming = CASE WHEN COALESCE(?, is_subagent) = 1 OR COALESCE(?, is_archived) = 1 THEN 0 ELSE accept_incoming END
           WHERE conversation_id = ?`,
        )
        .run(
          meta.title ?? null,
          nextRunState,
          nextStateAt,
          nextTurnId,
          isSub,
          meta.parent_conversation_id ?? null,
          isArch,
          isSub,
          isArch,
          resolvedId,
        );

      if (applyState && nextRunState === "RUN_STATE_IDLE") {
        this.clearBusyBackoffForSessionTx(
          existing.conversation_id,
          existing.project_alias,
          existing.client_type ?? null,
          now,
        );
      }
    });
  }

  listSessions(
    projectFilter?: string,
    options?: { includeSubagents?: boolean; includeArchived?: boolean },
  ): SessionRecord[] {
    const conditions: string[] = [];
    const params: string[] = [];
    if (projectFilter) {
      conditions.push("project_alias = ?");
      params.push(projectFilter);
    }
    if (!options?.includeSubagents) {
      conditions.push("is_subagent = 0");
    }
    if (!options?.includeArchived) {
      conditions.push("is_archived = 0");
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const rows = this.db
      .prepare(`SELECT * FROM sessions ${where} ORDER BY last_seen_at DESC`)
      .all(...params) as unknown as SessionRow[];
    return rows.map(mapSessionRow);
  }

  sendMessage(input: SendMessageInput): SendMessageResult {
    const config = this.getConfig();
    const senderSession = this.getSession(input.conversation_id);
    if (!senderSession) {
      const countRow = this.db.prepare("SELECT COUNT(*) AS c FROM sessions").get() as { c: number };
      this.audit.log("unknown_session", {
        op: "sendMessage",
        conversation_id: input.conversation_id,
        pid: process.pid,
        db_path: this.paths.dbPath,
        known_sessions: countRow.c,
      });
      throw new BusError(
        "UNKNOWN_SESSION",
        `Caller conversation_id '${input.conversation_id}' is not registered in sessions.`,
      );
    }

    const senderConversationId = senderSession.conversation_id;
    const fromProject = senderSession.project_alias;
    const toProject = input.to_project.trim();
    const resolvedToConversationId = input.to_conversation_id?.trim()
      ? this.resolveCodexSessionId(input.to_conversation_id.trim())
      : null;
    const topic = input.topic.trim();
    const body = input.body;
    const status: MessageStatus = input.status ?? "OPEN";
    const requestedMode: DeliveryMode = input.delivery_mode ?? "auto";

    if (!toProject) {
      throw new BusError("INVALID_INPUT", "to_project is required.");
    }
    if (!topic) {
      throw new BusError("INVALID_INPUT", "topic is required.");
    }
    if (!body || body.trim().length === 0) {
      throw new BusError("INVALID_INPUT", "body must not be empty.");
    }

    // 1. Synchronous fail-closed content-policy check BEFORE any persistence or mirror write
    const loadedPolicy = loadPolicy(this.paths.policyPath);
    const policyResult = evaluatePolicy(
      { from_project: fromProject, to_project: toProject, topic, body },
      loadedPolicy,
    );
    if (!policyResult.allowed) {
      this.audit.log("policy_rejected", {
        from_project: fromProject,
        to_project: toProject,
        from_conversation_id: input.conversation_id,
        violations: policyResult.violations.map((v: PolicyViolation) => ({
          rule_id: v.rule_id,
          category: v.category,
        })),
      });
      throw new BusError(
        "POLICY_VIOLATION",
        `Message blocked by content policy: ${policyResult.violations
          .map((v) => `[${v.category}/${v.rule_id}] ${v.reason}`)
          .join("; ")}`,
        { violations: policyResult.violations },
      );
    }

    const effectiveMode = resolveEffectiveDeliveryMode(
      requestedMode,
      toProject,
      config,
    );
    const now =
      input.now_iso && !Number.isNaN(Date.parse(input.now_iso))
        ? new Date(Date.parse(input.now_iso)).toISOString()
        : new Date().toISOString();

    // 2. Persist thread + immutable message + delivery atomically
    const persisted = withImmediateTransaction(this.db, () => {
      let threadId = input.thread_id?.trim() || "";
      let refId = input.ref_id?.trim() || null;
      let refSeq: number | null = null;

      if (refId) {
        const parentMsg = this.db
          .prepare("SELECT id, seq, thread_id FROM messages WHERE id = ?")
          .get(refId) as { id: string; seq: number; thread_id: string } | undefined;
        if (!parentMsg) {
          throw new BusError("REF_NOT_FOUND", `Referenced message '${refId}' does not exist.`);
        }
        if (threadId && threadId !== parentMsg.thread_id) {
          throw new BusError(
            "THREAD_MISMATCH",
            `ref_id '${refId}' belongs to thread '${parentMsg.thread_id}', not '${threadId}'.`,
          );
        }
        threadId = parentMsg.thread_id;
        refSeq = parentMsg.seq;
      }

      let hopCount = 0;
      let maxHops = resolveProjectMaxHops(toProject, fromProject, config);
      let isExistingThread = false;

      if (threadId) {
        const existingThread = this.db
          .prepare("SELECT * FROM threads WHERE thread_id = ?")
          .get(threadId) as ThreadRecord | undefined;
        if (existingThread) {
          isExistingThread = true;
          maxHops = existingThread.max_hops;
          if (config.hop_window_minutes > 0) {
            const windowCutoffIso = new Date(
              Date.parse(now) - config.hop_window_minutes * 60_000,
            ).toISOString();
            const resetRow = this.db
              .prepare(
                `SELECT MAX(ts) AS last_reset FROM (
                   SELECT MAX(d.approved_at) AS ts
                   FROM deliveries d
                   JOIN messages m ON m.id = d.message_id
                   WHERE m.thread_id = ? AND d.approved_at IS NOT NULL
                   UNION ALL
                   SELECT MAX(created_at) AS ts
                   FROM messages
                   WHERE thread_id = ? AND from_project = 'owner'
                 )`,
              )
              .get(threadId, threadId) as { last_reset: string | null } | undefined;
            const lastResetAt = resetRow?.last_reset ?? null;
            const recentRow = this.db
              .prepare(
                `SELECT COUNT(*) AS c
                 FROM messages
                 WHERE thread_id = ?
                   AND from_project != 'owner'
                   AND topic NOT LIKE 'ack:%'
                   AND created_at >= ?
                   AND (? IS NULL OR created_at > ?)`,
              )
              .get(threadId, windowCutoffIso, lastResetAt, lastResetAt) as { c: number };
            hopCount = Math.min(existingThread.hop_count + 1, recentRow.c + 1);
          } else {
            hopCount = existingThread.hop_count + 1;
          }
          this.db
            .prepare(
              "UPDATE threads SET hop_count = ?, archived_at = NULL, updated_at = ? WHERE thread_id = ?",
            )
            .run(hopCount, now, threadId);
        } else {
          this.db
            .prepare(
              `INSERT INTO threads (thread_id, topic, created_by_project, hop_count, max_hops, created_at, updated_at)
               VALUES (?, ?, ?, 0, ?, ?, ?)`,
            )
            .run(threadId, topic, fromProject, maxHops, now, now);
        }
      } else {
        threadId = `THR-${randomUUID().slice(0, 8)}`;
        this.db
          .prepare(
            `INSERT INTO threads (thread_id, topic, created_by_project, hop_count, max_hops, created_at, updated_at)
             VALUES (?, ?, ?, 0, ?, ?, ?)`,
          )
          .run(threadId, topic, fromProject, maxHops, now, now);
      }

      const nextSeqRow = this.db
        .prepare("SELECT COALESCE(MAX(seq), 0) + 1 AS next_seq FROM messages")
        .get() as { next_seq: number };
      const seq = nextSeqRow.next_seq;
      const msgId = `MSG-${String(seq).padStart(4, "0")}`;

      this.db
        .prepare(
          `INSERT INTO messages (
            seq, id, thread_id, ref_id, from_project, from_conversation_id,
            to_project, to_conversation_id, to_role, topic, status, body, hop_count, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          seq,
          msgId,
          threadId,
          refId,
          fromProject,
          senderConversationId,
          toProject,
          resolvedToConversationId,
          input.to_role ?? null,
          topic,
          status,
          body,
          hopCount,
          now,
        );

      // Governance check: NEEDS-OWNER, hop_count >= max_hops, or route ask policy => held_owner
      let deliveryState: DeliveryState = "pending";
      let holdReason: string | null = null;
      if (status === "NEEDS-OWNER") {
        deliveryState = "held_owner";
        holdReason = "NEEDS_OWNER_STATUS";
      } else if (hopCount >= maxHops) {
        deliveryState = "held_owner";
        holdReason = "MAX_HOPS_EXCEEDED";
      } else if (policyResult.requires_owner_approval) {
        deliveryState = "held_owner";
        holdReason = policyResult.ask_reason ?? "ROUTE_ASK_POLICY";
      }

      const deliveryId = `DLV-${randomUUID().slice(0, 8)}`;
      const idempotencyKey = `${msgId}:${toProject}:${resolvedToConversationId ?? "*"}`;

      this.db
        .prepare(
          `INSERT INTO deliveries (
            id, message_id, to_project, target_conversation_id, to_role,
            requested_mode, effective_mode, state, hold_reason, idempotency_key,
            attempts, next_attempt_at, deliver_after, notify_on_ack, cancelled_at,
            dispatched_at, acked_at, acked_by_conversation_id,
            ack_note, approved_at, approved_by, last_error, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, NULL, ?, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, ?, ?)`,
        )
        .run(
          deliveryId,
          msgId,
          toProject,
          resolvedToConversationId,
          input.to_role ?? null,
          requestedMode,
          effectiveMode,
          deliveryState,
          holdReason,
          idempotencyKey,
          input.notify_on_ack ? 1 : 0,
          now,
          now,
        );

      // Implicitly acknowledge earlier non-held deliveries on this thread addressed to the
      // replying session (strictly guarded to messages <= ref_id or already injected into
      // this session so brand-new concurrent messages are never swallowed, and never touching held_owner).
      const implicitlyAckedIds: string[] = [];
      if (isExistingThread) {
        const senderEquivIds = this.getCodexEquivalentIds(
          senderConversationId,
          senderSession.client_type,
        );
        const senderPh = senderEquivIds.map(() => "?").join(", ");
        const eligibleRows = this.db
          .prepare(
            `SELECT m.id
             FROM messages m
             JOIN deliveries d ON d.message_id = m.id
             WHERE m.thread_id = ?
               AND m.seq < ?
               AND m.from_conversation_id NOT IN (${senderPh})
               AND d.state IN ('pending', 'dispatched')
               AND (
                 d.target_conversation_id IN (${senderPh})
                 OR (d.target_conversation_id IS NULL AND d.to_project = ?)
               )
               AND (
                 (? IS NOT NULL AND m.seq <= ?)
                 OR EXISTS (
                   SELECT 1 FROM injection_receipts ir
                   WHERE ir.message_id = m.id
                     AND ir.conversation_id IN (${senderPh})
                     AND ir.kind = 'message'
                 )
               )`,
          )
          .all(
            threadId,
            seq,
            ...senderEquivIds,
            ...senderEquivIds,
            fromProject,
            refSeq,
            refSeq,
            ...senderEquivIds,
          ) as Array<{ id: string }>;

        if (eligibleRows.length > 0) {
          const implicitNote = `Implicitly acknowledged by reply ${msgId}`;
          const updStmt = this.db.prepare(
            `UPDATE deliveries
             SET state = 'acked',
                 next_attempt_at = NULL,
                 last_error = NULL,
                 acked_at = COALESCE(acked_at, ?),
                 acked_by_conversation_id = COALESCE(acked_by_conversation_id, ?),
                 ack_note = COALESCE(ack_note, ?),
                 updated_at = ?
             WHERE message_id = ? AND state IN ('pending', 'dispatched')`,
          );
          for (const row of eligibleRows) {
            const r = updStmt.run(now, senderConversationId, implicitNote, now, row.id);
            if (Number(r.changes) > 0) {
              implicitlyAckedIds.push(row.id);
            }
          }
        }
      }

      // Touch sender session last_seen_at
      this.db
        .prepare("UPDATE sessions SET last_seen_at = ? WHERE conversation_id = ?")
        .run(now, senderConversationId);

      const joined = this.db
        .prepare(`${JOINED_SELECT} WHERE m.id = ?`)
        .get(msgId) as unknown as JoinedMessageRow;
      return { record: mapJoinedRow(joined), implicitlyAckedIds };
    });

    const persistedRecord = persisted.record;

    // 3. Optional append-only Markdown mirror
    let mirrorPath: string | null = null;
    if (config.mirror.enabled && config.mirror.root_dir) {
      mirrorPath = writeAppendOnlyMarkdown(persistedRecord.message, config);
      this.db
        .prepare(
          "INSERT INTO mirror_records (message_id, file_path, mirrored_at) VALUES (?, ?, ?)",
        )
        .run(persistedRecord.message.id, mirrorPath, new Date().toISOString());
    }

    if (persisted.implicitlyAckedIds.length > 0) {
      this.audit.log("messages_implicitly_acked_on_reply", {
        reply_message_id: persistedRecord.message.id,
        thread_id: persistedRecord.message.thread_id,
        conversation_id: input.conversation_id,
        acked_message_ids: persisted.implicitlyAckedIds,
      });
    }

    this.audit.log("message_sent", {
      message_id: persistedRecord.message.id,
      thread_id: persistedRecord.message.thread_id,
      from_project: fromProject,
      to_project: toProject,
      status,
      hop_count: persistedRecord.message.hop_count,
      effective_mode: effectiveMode,
      delivery_state: persistedRecord.delivery.state,
      hold_reason: persistedRecord.delivery.hold_reason,
      mirrored: Boolean(mirrorPath),
    });

    return {
      message: persistedRecord.message,
      delivery: persistedRecord.delivery,
      mirror_path: mirrorPath,
    };
  }

  getInbox(query: InboxQuery): InboxResult {
    let project = query.project?.trim() ?? "";
    let sessionRole: string | null = null;
    let callerSession: SessionRecord | null = null;
    if (!project && query.conversation_id) {
      callerSession = this.getSession(query.conversation_id);
      if (!callerSession) {
        throw new BusError(
          "UNKNOWN_SESSION",
          `Session '${query.conversation_id}' is not registered.`,
        );
      }
      project = callerSession.project_alias;
      sessionRole = callerSession.role;
    } else if (query.conversation_id) {
      callerSession = this.getSession(query.conversation_id);
      sessionRole = callerSession?.role ?? null;
    }

    if (!project && !query.include_held_bodies) {
      throw new BusError(
        "INVALID_INPUT",
        "Either 'project' or a registered 'conversation_id' must be provided.",
      );
    }

    const conditions: string[] = [];
    const params: Array<string | number> = [];

    if (query.conversation_id && !query.include_held_bodies) {
      const callerEquivIds = this.getCodexEquivalentIds(
        callerSession?.conversation_id ?? query.conversation_id,
        callerSession?.client_type,
      );
      const callerPh = callerEquivIds.map(() => "?").join(", ");
      if (query.project?.trim()) {
        // Explicit project filter requested by caller: keep project filter plus target filter
        conditions.push("d.to_project = ?");
        params.push(project);
        conditions.push(
          `(d.target_conversation_id IS NULL OR d.target_conversation_id IN (${callerPh}))`,
        );
        params.push(...callerEquivIds);
      } else {
        // Session inbox: deliver messages explicitly addressed to this session even if
        // its project_alias changed (e.g. worktree alias reconciliation) or Codex ID prefix varied,
        // plus untargeted messages for its current project_alias.
        conditions.push(
          `(d.target_conversation_id IN (${callerPh}) OR (d.target_conversation_id IS NULL AND d.to_project = ?))`,
        );
        params.push(...callerEquivIds, project);
      }
      if (sessionRole) {
        conditions.push("(d.to_role IS NULL OR d.to_role = ?)");
        params.push(sessionRole);
      } else {
        conditions.push("d.to_role IS NULL");
      }
    } else if (project) {
      conditions.push("d.to_project = ?");
      params.push(project);
    }
    if (query.status) {
      conditions.push("m.status = ?");
      params.push(query.status);
    }
    if (query.topic) {
      conditions.push("m.topic = ?");
      params.push(query.topic);
    }
    if (query.since) {
      conditions.push("m.created_at >= ?");
      params.push(query.since);
    }
    if (query.until) {
      conditions.push("m.created_at <= ?");
      params.push(query.until);
    }
    if (query.unread_only !== false) {
      conditions.push("d.state != 'acked'");
    }
    if (!query.include_held_bodies) {
      conditions.push("(d.deliver_after IS NULL OR d.deliver_after <= ?)");
      params.push(new Date().toISOString());
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const limit = Math.min(Math.max(query.limit ?? 50, 1), 200);
    const rows = this.db
      .prepare(`${JOINED_SELECT} ${whereClause} ORDER BY m.seq DESC LIMIT ?`)
      .all(...params, limit) as unknown as JoinedMessageRow[];

    const projectDefaults = this.buildProjectSessionDefaultsMap();
    const mapped = rows.map((r) =>
      this.enrichEndpointDefaults(mapJoinedRow(r), projectDefaults),
    );
    const heldRows = mapped.filter((item) => item.delivery.state === "held_owner");
    const nonHeldRows = mapped.filter((item) => item.delivery.state !== "held_owner");

    const messages = query.include_held_bodies ? mapped : nonHeldRows;

    return {
      project: project || "*",
      messages,
      held_count: heldRows.length,
      held_summaries:
        query.include_held || query.include_held_bodies
          ? heldRows.map((h) => ({
              id: h.message.id,
              thread_id: h.message.thread_id,
              from_project: h.message.from_project,
              to_project: h.message.to_project,
              topic: h.message.topic,
              status: h.message.status,
              hold_reason: h.delivery.hold_reason,
              created_at: h.message.created_at,
            }))
          : [],
    };
  }

  readThread(options: ReadThreadOptions): ReadThreadResult {
    let threadId = options.thread_or_msg_id.trim();
    const byMsg = this.db
      .prepare("SELECT thread_id FROM messages WHERE id = ?")
      .get(threadId) as { thread_id: string } | undefined;
    if (byMsg) {
      threadId = byMsg.thread_id;
    }

    const thread = this.db
      .prepare("SELECT * FROM threads WHERE thread_id = ?")
      .get(threadId) as ThreadRecord | undefined;
    if (!thread) {
      throw new BusError(
        "THREAD_NOT_FOUND",
        `No thread or message found for '${options.thread_or_msg_id}'.`,
      );
    }

    const rows = this.db
      .prepare(`${JOINED_SELECT} WHERE m.thread_id = ? ORDER BY m.seq ASC`)
      .all(threadId) as unknown as JoinedMessageRow[];

    const projectDefaults = this.buildProjectSessionDefaultsMap();

    const messages: Array<MessageWithDelivery & { redacted_held?: boolean }> = rows.map((r) => {
      const item = this.enrichEndpointDefaults(mapJoinedRow(r), projectDefaults);
      const isSender =
        options.caller_conversation_id !== undefined &&
        item.message.from_conversation_id === options.caller_conversation_id;
      if (item.delivery.state === "held_owner" && !options.is_owner && !isSender) {
        return {
          ...item,
          message: {
            ...item.message,
            body: `[HELD: awaiting human owner approval (${item.delivery.hold_reason ?? "NEEDS-OWNER"})]`,
          },
          redacted_held: true,
        };
      }
      return item;
    });

    if (!options.compact) {
      return { thread, messages };
    }

    const participantSet = new Set<string>();
    const timeline: ThreadTimelineEntry[] = [];
    let savedBytes = 0;

    const compactedMessages = messages.map((item, idx) => {
      participantSet.add(item.message.from_project);
      participantSet.add(item.message.to_project);
      timeline.push({
        id: item.message.id,
        from_project: item.message.from_project,
        to_project: item.message.to_project,
        status: item.message.status,
        hop_count: item.message.hop_count,
        created_at: item.message.created_at,
        ...(item.redacted_held ? { redacted_held: true } : {}),
      });

      const isLatest = idx === messages.length - 1;
      if (isLatest || item.redacted_held) {
        return item;
      }

      const fullBytes = Buffer.byteLength(item.message.body, "utf8");
      const preview = buildCompactPreview(item.message.body, 280);
      const previewBytes = Buffer.byteLength(preview, "utf8");
      const omitted = Math.max(0, fullBytes - previewBytes);
      if (omitted === 0) {
        return item;
      }
      savedBytes += omitted;
      return {
        ...item,
        message: {
          ...item.message,
          body: preview,
        },
        compacted: true,
        full_body_bytes: fullBytes,
        omitted_bytes: omitted,
      };
    });

    return {
      thread,
      compact: true,
      participants: [...participantSet].sort(),
      total_messages: messages.length,
      approx_saved_bytes: savedBytes,
      status_timeline: timeline,
      messages: compactedMessages,
    };
  }

  searchMessages(options: SearchMessagesQuery): SearchMessagesResult {
    const rawQuery = options.query.trim();
    if (!rawQuery) {
      throw new BusError("INVALID_INPUT", "Search query must not be empty.");
    }
    const limit = Math.max(1, Math.min(options.limit ?? 20, 100));
    const includeArchived = options.include_archived !== false;

    const whereClauses: string[] = [];
    const params: Array<string | number> = [];

    // Security invariant: never let non-sender agents search or oracle-probe held bodies
    if (!options.is_owner) {
      if (options.caller_conversation_id) {
        whereClauses.push(
          "(d.state != 'held_owner' OR m.from_conversation_id = ?)",
        );
        params.push(options.caller_conversation_id);
      } else {
        whereClauses.push("d.state != 'held_owner'");
      }
    }

    if (options.project) {
      whereClauses.push("(m.from_project = ? OR m.to_project = ?)");
      params.push(options.project, options.project);
    }
    if (options.from_project) {
      whereClauses.push("m.from_project = ?");
      params.push(options.from_project);
    }
    if (options.to_project) {
      whereClauses.push("m.to_project = ?");
      params.push(options.to_project);
    }
    if (options.status) {
      whereClauses.push("m.status = ?");
      params.push(options.status);
    }
    if (options.since) {
      whereClauses.push("m.created_at >= ?");
      params.push(options.since);
    }
    if (options.until) {
      whereClauses.push("m.created_at <= ?");
      params.push(options.until);
    }
    if (!includeArchived) {
      whereClauses.push("t.archived_at IS NULL");
    }

    const extraWhere =
      whereClauses.length > 0 ? `AND ${whereClauses.join(" AND ")}` : "";

    type SearchRow = {
      id: string;
      thread_id: string;
      topic: string;
      body: string;
      from_project: string;
      from_conversation_id: string;
      to_project: string;
      to_conversation_id: string | null;
      d_target_conversation_id: string | null;
      d_acked_by_conversation_id: string | null;
      sf_client_type: string | null;
      sf_title: string | null;
      st_client_type: string | null;
      st_title: string | null;
      status: MessageStatus;
      d_state: DeliveryState;
      d_hold_reason: string | null;
      hop_count: number;
      created_at: string;
      archived_at: string | null;
      snippet_body: string | null;
      snippet_topic: string | null;
      rank: number | null;
    };

    const projectDefaults = this.buildProjectSessionDefaultsMap();

    const mapSearchRow = (r: SearchRow, snippet: string): SearchResultItem => {
      const fromClient =
        resolveClientTypeFromRow(r.from_project, r.from_conversation_id, r.sf_client_type) ??
        projectDefaults.get(r.from_project)?.client_type ??
        null;
      const fromTitle =
        resolveSessionTitleFromRow(r.from_project, r.from_conversation_id, r.sf_title) ??
        projectDefaults.get(r.from_project)?.title ??
        null;
      const toConv =
        r.d_acked_by_conversation_id ??
        r.d_target_conversation_id ??
        r.to_conversation_id;
      const toClient =
        resolveClientTypeFromRow(r.to_project, toConv, r.st_client_type) ??
        projectDefaults.get(r.to_project)?.client_type ??
        null;
      const toTitle =
        resolveSessionTitleFromRow(r.to_project, toConv, r.st_title) ??
        projectDefaults.get(r.to_project)?.title ??
        null;
      return {
        message_id: r.id,
        thread_id: r.thread_id,
        topic: r.topic,
        from_project: r.from_project,
        to_project: r.to_project,
        from_client_type: fromClient,
        from_session_title: fromTitle,
        to_client_type: toClient,
        to_session_title: toTitle,
        status: r.status,
        delivery_state: r.d_state,
        hold_reason: r.d_hold_reason,
        hop_count: r.hop_count,
        created_at: r.created_at,
        archived_at: r.archived_at,
        snippet,
        rank: typeof r.rank === "number" ? Number(r.rank.toFixed(4)) : null,
      };
    };

    const runFts = (ftsQuery: string): SearchRow[] => {
      const sql = `
        SELECT
          m.id, m.thread_id, m.topic, m.body,
          m.from_project, m.from_conversation_id,
          m.to_project, m.to_conversation_id,
          d.target_conversation_id AS d_target_conversation_id,
          d.acked_by_conversation_id AS d_acked_by_conversation_id,
          sf.client_type AS sf_client_type, sf.title AS sf_title,
          st.client_type AS st_client_type, st.title AS st_title,
          m.status,
          d.state AS d_state, d.hold_reason AS d_hold_reason,
          m.hop_count, m.created_at, t.archived_at,
          snippet(messages_fts, 1, '«', '»', '…', 20) AS snippet_body,
          snippet(messages_fts, 0, '«', '»', '…', 12) AS snippet_topic,
          bm25(messages_fts, 4.0, 1.0, 2.0, 2.0) AS rank
        FROM messages_fts
        JOIN messages m ON m.seq = messages_fts.rowid
        JOIN deliveries d ON d.message_id = m.id
        JOIN threads t ON t.thread_id = m.thread_id
        LEFT JOIN sessions sf ON sf.conversation_id = m.from_conversation_id
        LEFT JOIN sessions st ON st.conversation_id = COALESCE(d.acked_by_conversation_id, d.target_conversation_id, m.to_conversation_id)
        WHERE messages_fts MATCH ?
        ${extraWhere}
        ORDER BY rank ASC, m.seq DESC
        LIMIT ?
      `;
      return this.db
        .prepare(sql)
        .all(ftsQuery, ...params, limit) as unknown as SearchRow[];
    };

    if (hasMessagesFts(this.db)) {
      let rows: SearchRow[] | null = null;
      try {
        rows = runFts(rawQuery);
      } catch {
        // Retry with safely quoted tokens if raw punctuation (e.g., MSG-0001, a/b, foo:bar) tripped FTS5 syntax
        const safeQuery = buildSafeFts5Query(rawQuery);
        if (safeQuery) {
          try {
            rows = runFts(safeQuery);
          } catch {
            rows = null;
          }
        }
      }

      if (rows !== null) {
        const results: SearchResultItem[] = rows.map((r) => {
          const bestSnippet =
            r.snippet_body && r.snippet_body.includes("«")
              ? r.snippet_body
              : r.snippet_topic && r.snippet_topic.includes("«")
                ? r.snippet_topic
                : r.snippet_body || buildCompactPreview(r.body, 180);
          return mapSearchRow(r, bestSnippet.replace(/\s+/g, " ").trim());
        });
        return {
          query: rawQuery,
          engine: "fts5",
          count: results.length,
          results,
        };
      }
    }

    // Graceful LIKE fallback (also handles pure-symbol queries FTS5 tokenizers skip)
    const likePattern = `%${rawQuery.replace(/[%_\\]/g, "\\$&")}%`;
    const likeSql = `
      SELECT
        m.id, m.thread_id, m.topic, m.body,
        m.from_project, m.from_conversation_id,
        m.to_project, m.to_conversation_id,
        d.target_conversation_id AS d_target_conversation_id,
        d.acked_by_conversation_id AS d_acked_by_conversation_id,
        sf.client_type AS sf_client_type, sf.title AS sf_title,
        st.client_type AS st_client_type, st.title AS st_title,
        m.status,
        d.state AS d_state, d.hold_reason AS d_hold_reason,
        m.hop_count, m.created_at, t.archived_at,
        NULL AS snippet_body,
        NULL AS snippet_topic,
        NULL AS rank
      FROM messages m
      JOIN deliveries d ON d.message_id = m.id
      JOIN threads t ON t.thread_id = m.thread_id
      LEFT JOIN sessions sf ON sf.conversation_id = m.from_conversation_id
      LEFT JOIN sessions st ON st.conversation_id = COALESCE(d.acked_by_conversation_id, d.target_conversation_id, m.to_conversation_id)
      WHERE (
        m.topic LIKE ? ESCAPE '\\'
        OR m.body LIKE ? ESCAPE '\\'
        OR m.from_project LIKE ? ESCAPE '\\'
        OR m.to_project LIKE ? ESCAPE '\\'
        OR m.id LIKE ? ESCAPE '\\'
      )
      ${extraWhere}
      ORDER BY m.seq DESC
      LIMIT ?
    `;
    const likeRows = this.db
      .prepare(likeSql)
      .all(
        likePattern,
        likePattern,
        likePattern,
        likePattern,
        likePattern,
        ...params,
        limit,
      ) as unknown as SearchRow[];

    const results: SearchResultItem[] = likeRows.map((r) =>
      mapSearchRow(r, buildLikeExcerpt(r.body, rawQuery, 180)),
    );

    return {
      query: rawQuery,
      engine: "like",
      count: results.length,
      results,
    };
  }

  ackMessages(input: AckInput): AckResult {
    const session = this.getSession(input.conversation_id);
    if (!session) {
      const countRow = this.db.prepare("SELECT COUNT(*) AS c FROM sessions").get() as { c: number };
      this.audit.log("unknown_session", {
        op: "ackMessages",
        conversation_id: input.conversation_id,
        pid: process.pid,
        db_path: this.paths.dbPath,
        known_sessions: countRow.c,
      });
      throw new BusError(
        "UNKNOWN_SESSION",
        `Caller conversation_id '${input.conversation_id}' is not registered.`,
      );
    }

    const now = new Date().toISOString();
    const config = this.getConfig();
    const acked_ids: string[] = [];
    const already_acked_ids: string[] = [];
    const not_found_ids: string[] = [];
    const held_ids: string[] = [];
    const unauthorized_ids: string[] = [];
    const notification_message_ids: string[] = [];

    const callerEquivSet = new Set(
      this.getCodexEquivalentIds(session.conversation_id, session.client_type),
    );
    const ackedById = session.conversation_id;

    withImmediateTransaction(this.db, () => {
      for (const msgId of input.message_ids) {
        const joined = this.db
          .prepare(`${JOINED_SELECT} WHERE m.id = ?`)
          .get(msgId) as unknown as JoinedMessageRow | undefined;
        if (!joined) {
          not_found_ids.push(msgId);
          continue;
        }
        // Exact explicit target (or exact Codex bare/prefixed UUID twin) matches caller
        const isExactTarget =
          Boolean(joined.d_target_conversation_id) &&
          callerEquivSet.has(joined.d_target_conversation_id!);
        let authorized = isExactTarget;
        if (!authorized && !joined.d_target_conversation_id) {
          // Untargeted delivery -> authorized when caller belongs to the target project
          authorized = joined.d_to_project === session.project_alias;
        }
        if (
          !authorized &&
          joined.d_target_conversation_id &&
          input.ack_token?.trim()
        ) {
          // Condition #2: synthetic MCP fallback connection in the same project (matching either
          // d_to_project or the target session's current renamed alias) can ack via per-delivery ack_token.
          const targetSession = this.getSession(joined.d_target_conversation_id);
          const sameProject =
            joined.d_to_project === session.project_alias ||
            targetSession?.project_alias === session.project_alias;
          if (sameProject) {
            const receiptRow = this.db
              .prepare(
                `SELECT ack_token FROM injection_receipts
                 WHERE message_id = ?
                   AND conversation_id = ?
                   AND kind = 'message'
                   AND ack_token IS NOT NULL`,
              )
              .get(msgId, joined.d_target_conversation_id) as { ack_token: string } | undefined;
            if (receiptRow?.ack_token) {
              const expected = Buffer.from(receiptRow.ack_token, "utf8");
              const provided = Buffer.from(input.ack_token.trim(), "utf8");
              if (expected.length === provided.length && timingSafeEqual(expected, provided)) {
                authorized = true;
              }
            }
          }
        }
        if (!authorized) {
          unauthorized_ids.push(msgId);
          continue;
        }
        if (joined.d_state === "held_owner") {
          held_ids.push(msgId);
          continue;
        }
        if (joined.d_state === "acked") {
          already_acked_ids.push(msgId);
          continue;
        }
        this.db
          .prepare(
            `UPDATE deliveries
             SET state = 'acked',
                 next_attempt_at = NULL,
                 last_error = NULL,
                 acked_at = ?,
                 acked_by_conversation_id = ?,
                 ack_note = ?,
                 updated_at = ?
             WHERE message_id = ?`,
          )
          .run(now, ackedById, input.note ?? null, now, msgId);
        acked_ids.push(msgId);

        // Optional non-looping completion callback to original sender when notify_on_ack is set
        if (
          joined.d_notify_on_ack !== 0 &&
          joined.m_from_project !== "owner" &&
          joined.m_from_conversation_id !== "owner-ui" &&
          joined.m_from_conversation_id !== input.conversation_id
        ) {
          const nextSeqRow = this.db
            .prepare("SELECT COALESCE(MAX(seq), 0) + 1 AS next_seq FROM messages")
            .get() as { next_seq: number };
          const notifSeq = nextSeqRow.next_seq;
          const notifMsgId = `MSG-${String(notifSeq).padStart(4, "0")}`;
          const notifTopic = `ack:${joined.m_topic}`.slice(0, 160);
          const notifBody = [
            `Acknowledgment receipt for **${msgId}** (${joined.m_topic}).`,
            `- Acknowledged by: \`${session.project_alias}\` (session \`${input.conversation_id}\`)`,
            ...(input.note ? [`- Note: ${input.note}`] : []),
          ].join("\n");
          const notifEffectiveMode = resolveEffectiveDeliveryMode(
            "auto",
            joined.m_from_project,
            config,
          );
          const notifDeliveryId = `DLV-${randomUUID().slice(0, 8)}`;
          const notifIdemKey = `${notifMsgId}:${joined.m_from_project}:${joined.m_from_conversation_id}`;

          const latestStatusRow = this.db
            .prepare(
              "SELECT status FROM messages WHERE thread_id = ? ORDER BY seq DESC LIMIT 1",
            )
            .get(joined.m_thread_id) as { status: MessageStatus } | undefined;
          const notifStatus: MessageStatus =
            latestStatusRow?.status === "CLOSED" ? "CLOSED" : "AGREED";

          this.db
            .prepare(
              `INSERT INTO messages (
                seq, id, thread_id, ref_id, from_project, from_conversation_id,
                to_project, to_conversation_id, to_role, topic, status, body, hop_count, created_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, 0, ?)`,
            )
            .run(
              notifSeq,
              notifMsgId,
              joined.m_thread_id,
              msgId,
              session.project_alias,
              input.conversation_id,
              joined.m_from_project,
              joined.m_from_conversation_id,
              notifTopic,
              notifStatus,
              notifBody,
              now,
            );

          this.db
            .prepare(
              `INSERT INTO deliveries (
                id, message_id, to_project, target_conversation_id, to_role,
                requested_mode, effective_mode, state, hold_reason, idempotency_key,
                attempts, next_attempt_at, deliver_after, notify_on_ack, cancelled_at,
                dispatched_at, acked_at, acked_by_conversation_id,
                ack_note, approved_at, approved_by, last_error, created_at, updated_at
              ) VALUES (?, ?, ?, ?, NULL, 'auto', ?, 'pending', NULL, ?, 0, NULL, NULL, 0, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, ?, ?)`,
            )
            .run(
              notifDeliveryId,
              notifMsgId,
              joined.m_from_project,
              joined.m_from_conversation_id,
              notifEffectiveMode,
              notifIdemKey,
              now,
              now,
            );

          this.db
            .prepare("UPDATE threads SET updated_at = ? WHERE thread_id = ?")
            .run(now, joined.m_thread_id);

          notification_message_ids.push(notifMsgId);
        }
      }
    });

    if (unauthorized_ids.length > 0) {
      this.audit.log("ack_unauthorized_blocked", {
        conversation_id: input.conversation_id,
        project_alias: session.project_alias,
        message_ids: unauthorized_ids,
      });
    }

    if (acked_ids.length > 0) {
      this.audit.log("messages_acked", {
        conversation_id: input.conversation_id,
        project_alias: session.project_alias,
        message_ids: acked_ids,
        notification_message_ids,
      });
    }

    return {
      acked_ids,
      already_acked_ids,
      not_found_ids,
      held_ids,
      unauthorized_ids,
      notification_message_ids,
    };
  }

  /**
   * Used by PreInvocation (invocationNum === 0), SessionStart, and external hooks.
   * Atomically fetches uninjected deliverable messages + held banners for this
   * session, marks pending deliveries as dispatched, optionally claims untargeted
   * deliveries exclusively so multiple sessions never race, and records injection_receipts.
   */
  collectForHookInjection(
    conversationId: string,
    workspacePaths: string[],
    cwd?: string,
    modelName?: string | null,
    clientType?: string,
    options?: {
      exclusiveClaim?: boolean;
      reactivateArchived?: boolean;
    },
  ): PreInvocationCheckResult {
    const session = this.registerOrTouchSession({
      conversation_id: conversationId,
      workspace_paths: workspacePaths,
      cwd,
      model_name: modelName,
      client_type: clientType,
      reactivate_archived: options?.reactivateArchived,
    });

    const now = new Date().toISOString();
    const needsIdentity = session.identity_injected_at === null;

    const batchAckToken =
      session.client_type && session.client_type !== "antigravity"
        ? randomBytes(6).toString("hex")
        : null;

    const canonicalId = session.conversation_id;
    const equivIds = this.getCodexEquivalentIds(canonicalId, session.client_type);
    const equivPh = equivIds.map(() => "?").join(", ");

    const { deliverable, claimed, held } = withImmediateTransaction(this.db, () => {
      if (needsIdentity) {
        this.db
          .prepare(
            "UPDATE sessions SET identity_injected_at = ? WHERE conversation_id = ?",
          )
          .run(now, canonicalId);
      }

      if (!session.accept_incoming) {
        return {
          deliverable: [] as MessageWithDelivery[],
          claimed: [] as ClaimedDeliveryRollback[],
          held: [] as JoinedMessageRow[],
        };
      }

      const roleCondition = session.role
        ? "(d.to_role IS NULL OR d.to_role = ?)"
        : "d.to_role IS NULL";
      const deliverableParams: string[] = [
        ...equivIds,
        session.project_alias,
        now,
        ...equivIds,
        ...equivIds,
      ];
      if (session.role) {
        deliverableParams.push(session.role);
      }

      const deliverableRows = this.db
        .prepare(
          `${JOINED_SELECT}
           WHERE (d.target_conversation_id IN (${equivPh}) OR (d.target_conversation_id IS NULL AND d.to_project = ?))
             AND d.state IN ('pending', 'dispatched')
             AND (d.deliver_after IS NULL OR d.deliver_after <= ?)
             AND m.from_conversation_id NOT IN (${equivPh})
             AND NOT EXISTS (
               SELECT 1 FROM injection_receipts ir
               WHERE ir.message_id = m.id
                 AND ir.conversation_id IN (${equivPh})
                 AND ir.kind = 'message'
             )
             AND ${roleCondition}
           ORDER BY m.seq ASC`,
        )
        .all(...deliverableParams) as unknown as JoinedMessageRow[];

      const insertReceipt = this.db.prepare(
        `INSERT OR IGNORE INTO injection_receipts (message_id, conversation_id, kind, injected_at, ack_token)
         VALUES (?, ?, ?, ?, ?)`,
      );
      const claimUntargetedStmt = this.db.prepare(
        `UPDATE deliveries
         SET target_conversation_id = ?,
             state = CASE WHEN state = 'pending' THEN 'dispatched' ELSE state END,
             dispatched_at = COALESCE(dispatched_at, ?),
             updated_at = ?
         WHERE message_id = ?
           AND target_conversation_id IS NULL
           AND state IN ('pending', 'dispatched')`,
      );
      const markDispatchedStmt = this.db.prepare(
        `UPDATE deliveries
         SET state = 'dispatched',
             dispatched_at = COALESCE(dispatched_at, ?),
             updated_at = ?
         WHERE message_id = ?
           AND state = 'pending'`,
      );

      const claimedDeliverable: MessageWithDelivery[] = [];
      const claimedRollbacks: ClaimedDeliveryRollback[] = [];

      for (const row of deliverableRows) {
        const wasUntargeted = row.d_target_conversation_id === null;
        const wasPending = row.d_state === "pending";
        const shouldClaimExclusive =
          wasUntargeted && Boolean(options?.exclusiveClaim);

        if (shouldClaimExclusive) {
          const res = claimUntargetedStmt.run(canonicalId, now, now, row.m_id);
          if (Number(res.changes) === 0) {
            continue;
          }
        } else if (wasPending) {
          markDispatchedStmt.run(now, now, row.m_id);
        }

        insertReceipt.run(row.m_id, canonicalId, "message", now, batchAckToken);
        claimedRollbacks.push({
          message_id: row.m_id,
          was_untargeted: shouldClaimExclusive,
          was_pending: wasPending,
        });
        const mapped = mapJoinedRow(row);
        if (shouldClaimExclusive) {
          mapped.delivery.target_conversation_id = canonicalId;
        }
        if (wasPending) {
          mapped.delivery.state = "dispatched";
          mapped.delivery.dispatched_at = mapped.delivery.dispatched_at ?? now;
          mapped.delivery.updated_at = now;
        }
        claimedDeliverable.push(mapped);
      }

      const heldRows = this.db
        .prepare(
          `${JOINED_SELECT}
           WHERE d.to_project = ?
             AND d.state = 'held_owner'
             AND NOT EXISTS (
               SELECT 1 FROM injection_receipts ir
               WHERE ir.message_id = m.id
                 AND ir.conversation_id IN (${equivPh})
                 AND ir.kind = 'held_banner'
             )
           ORDER BY m.seq ASC`,
        )
        .all(session.project_alias, ...equivIds) as unknown as JoinedMessageRow[];

      for (const row of heldRows) {
        insertReceipt.run(row.m_id, canonicalId, "held_banner", now, null);
      }

      return {
        deliverable: claimedDeliverable,
        claimed: claimedRollbacks,
        held: heldRows,
      };
    });

    if (deliverable.length > 0 || held.length > 0) {
      this.audit.log("hook_injected", {
        conversation_id: canonicalId,
        project_alias: session.project_alias,
        message_ids: deliverable.map((d) => d.message.id),
        held_banner_ids: held.map((h) => h.m_id),
      });
    }

    return {
      session: {
        ...session,
        identity_injected_at: session.identity_injected_at ?? now,
      },
      needs_identity_injection: needsIdentity,
      deliverable_messages: deliverable,
      claimed_deliveries: claimed,
      ack_token: deliverable.length > 0 ? batchAckToken : null,
      held_messages: held.map((h) => ({
        id: h.m_id,
        thread_id: h.m_thread_id,
        from_project: h.m_from_project,
        to_project: h.m_to_project,
        topic: h.m_topic,
        status: h.m_status,
        hold_reason: h.d_hold_reason,
        created_at: h.m_created_at,
      })),
    };
  }

  /**
   * Rolls back hook/waiter injection receipts and delivery claims if stdout/stderr
   * write fails before the host receives the injected payload.
   */
  releaseHookDeliveryClaim(
    conversationId: string,
    claimed: ClaimedDeliveryRollback[],
    heldBannerIds: string[] = [],
  ): void {
    if (claimed.length === 0 && heldBannerIds.length === 0) return;
    const now = new Date().toISOString();
    withImmediateTransaction(this.db, () => {
      const delReceipt = this.db.prepare(
        "DELETE FROM injection_receipts WHERE message_id = ? AND conversation_id = ? AND kind = ?",
      );
      for (const item of claimed) {
        delReceipt.run(item.message_id, conversationId, "message");
        if (item.was_pending && item.was_untargeted) {
          this.db
            .prepare(
              `UPDATE deliveries
               SET state = 'pending', dispatched_at = NULL, target_conversation_id = NULL, updated_at = ?
               WHERE message_id = ? AND state = 'dispatched' AND target_conversation_id = ?`,
            )
            .run(now, item.message_id, conversationId);
        } else if (item.was_pending) {
          this.db
            .prepare(
              `UPDATE deliveries
               SET state = 'pending', dispatched_at = NULL, updated_at = ?
               WHERE message_id = ? AND state = 'dispatched'`,
            )
            .run(now, item.message_id);
        } else if (item.was_untargeted) {
          this.db
            .prepare(
              `UPDATE deliveries
               SET target_conversation_id = NULL, updated_at = ?
               WHERE message_id = ? AND target_conversation_id = ? AND state != 'acked'`,
            )
            .run(now, item.message_id, conversationId);
        }
      }
      for (const heldId of heldBannerIds) {
        delReceipt.run(heldId, conversationId, "held_banner");
      }
    });
  }

  /**
   * Atomically claims deliverable non-held, non-explicitly-passive messages for an idle
   * Claude Code `asyncRewake: true` waiter. Shares `injection_receipts` and atomic
   * `target_conversation_id` claiming with `UserPromptSubmit` so a message arriving
   * concurrently with a user prompt is delivered exactly once.
   */
  claimDeliverableForWakeWaiter(
    conversationId: string,
  ): {
    session: SessionRecord;
    messages: MessageWithDelivery[];
    claimed: ClaimedDeliveryRollback[];
    ack_token: string;
  } | null {
    const config = this.getConfig();
    const now = new Date().toISOString();
    const ackToken = randomBytes(6).toString("hex");

    return withImmediateTransaction(this.db, () => {
      const sessRow = this.db
        .prepare("SELECT * FROM sessions WHERE conversation_id = ?")
        .get(conversationId) as SessionRow | undefined;
      if (!sessRow) return null;
      const session = mapSessionRow(sessRow);
      if (session.is_archived || session.is_subagent || !session.accept_incoming) {
        return null;
      }

      // Per-project or global on/off gate: only wake when external_push_mode === "wake"
      if (resolveExternalPushMode(session.project_alias, config) !== "wake") {
        return null;
      }

      const roleCondition = session.role
        ? "(d.to_role IS NULL OR d.to_role = ?)"
        : "d.to_role IS NULL";
      const params: string[] = [
        conversationId,
        session.project_alias,
        now,
        conversationId,
        conversationId,
      ];
      if (session.role) {
        params.push(session.role);
      }

      // Never wake on held_owner, explicitly passive (requested_mode = 'passive'), or
      // threads that have reached max_hops without owner approval.
      // Explicit target_conversation_id matches survive project_alias renames.
      const rows = this.db
        .prepare(
          `${JOINED_SELECT}
           JOIN threads t ON t.thread_id = m.thread_id
           WHERE (d.target_conversation_id = ? OR (d.target_conversation_id IS NULL AND d.to_project = ?))
             AND d.state IN ('pending', 'dispatched')
             AND d.requested_mode != 'passive'
             AND (m.hop_count < t.max_hops OR d.approved_at IS NOT NULL)
             AND (d.deliver_after IS NULL OR d.deliver_after <= ?)
             AND m.from_conversation_id != ?
             AND NOT EXISTS (
               SELECT 1 FROM injection_receipts ir
               WHERE ir.message_id = m.id
                 AND ir.conversation_id = ?
                 AND ir.kind = 'message'
             )
             AND ${roleCondition}
           ORDER BY m.seq ASC`,
        )
        .all(...params) as unknown as JoinedMessageRow[];

      if (rows.length === 0) {
        return null;
      }

      const insertReceipt = this.db.prepare(
        `INSERT OR IGNORE INTO injection_receipts (message_id, conversation_id, kind, injected_at, ack_token)
         VALUES (?, ?, 'message', ?, ?)`,
      );
      const claimUntargetedStmt = this.db.prepare(
        `UPDATE deliveries
         SET target_conversation_id = ?,
             state = CASE WHEN state = 'pending' THEN 'dispatched' ELSE state END,
             dispatched_at = COALESCE(dispatched_at, ?),
             updated_at = ?
         WHERE message_id = ?
           AND target_conversation_id IS NULL
           AND state IN ('pending', 'dispatched')`,
      );
      const markDispatchedStmt = this.db.prepare(
        `UPDATE deliveries
         SET state = 'dispatched',
             dispatched_at = COALESCE(dispatched_at, ?),
             updated_at = ?
         WHERE message_id = ?
           AND state = 'pending'`,
      );

      const claimedMessages: MessageWithDelivery[] = [];
      const claimedRollbacks: ClaimedDeliveryRollback[] = [];

      for (const row of rows) {
        const wasUntargeted = row.d_target_conversation_id === null;
        const wasPending = row.d_state === "pending";

        if (wasUntargeted) {
          const res = claimUntargetedStmt.run(conversationId, now, now, row.m_id);
          if (Number(res.changes) === 0) {
            continue;
          }
        } else if (wasPending) {
          markDispatchedStmt.run(now, now, row.m_id);
        }

        insertReceipt.run(row.m_id, conversationId, now, ackToken);
        claimedRollbacks.push({
          message_id: row.m_id,
          was_untargeted: wasUntargeted,
          was_pending: wasPending,
        });
        const mapped = mapJoinedRow(row);
        mapped.delivery.target_conversation_id = conversationId;
        if (wasPending) {
          mapped.delivery.state = "dispatched";
          mapped.delivery.dispatched_at = mapped.delivery.dispatched_at ?? now;
          mapped.delivery.updated_at = now;
        }
        claimedMessages.push(mapped);
      }

      if (claimedMessages.length === 0) {
        return null;
      }

      this.audit.log("external_async_rewake_claimed", {
        conversation_id: conversationId,
        project_alias: session.project_alias,
        message_ids: claimedMessages.map((m) => m.message.id),
      });

      return {
        session,
        messages: claimedMessages,
        claimed: claimedRollbacks,
        ack_token: ackToken,
      };
    });
  }

  /**
   * OWNER-ONLY: Releases a held_owner delivery back to pending and resets thread hop_count to 0.
   * Optionally extends the thread's max_hops cap (e.g. +20) for trusted long-running threads.
   * Never expose this to model-visible MCP tools.
   */
  approveOwnerGate(
    msgId: string,
    approvedBy = "owner-cli",
    options?: { extend_max_hops?: number },
  ): ApproveOwnerGateResult {
    const now = new Date().toISOString();
    const extendBy = options?.extend_max_hops ?? 0;
    if (
      extendBy !== 0 &&
      (!Number.isInteger(extendBy) || extendBy < 1 || extendBy > 200)
    ) {
      throw new BusError(
        "INVALID_INPUT",
        "extend_max_hops must be an integer between 1 and 200.",
      );
    }
    const result = withImmediateTransaction(this.db, () => {
      const joined = this.db
        .prepare(`${JOINED_SELECT} WHERE m.id = ?`)
        .get(msgId) as unknown as JoinedMessageRow | undefined;
      if (!joined) {
        throw new BusError("MESSAGE_NOT_FOUND", `Message '${msgId}' not found.`);
      }
      if (joined.d_state !== "held_owner") {
        throw new BusError(
          "NOT_HELD",
          `Message '${msgId}' is in state '${joined.d_state}', not 'held_owner'.`,
        );
      }

      this.db
        .prepare(
          `UPDATE deliveries
           SET state = 'pending', hold_reason = NULL, approved_at = ?, approved_by = ?, updated_at = ?
           WHERE message_id = ?`,
        )
        .run(now, approvedBy, now, msgId);

      // Reset thread hop_count to 0 upon human approval, and optionally raise max_hops
      if (extendBy > 0) {
        this.db
          .prepare(
            "UPDATE threads SET hop_count = 0, max_hops = MIN(200, max_hops + ?), updated_at = ? WHERE thread_id = ?",
          )
          .run(extendBy, now, joined.m_thread_id);
      } else {
        this.db
          .prepare("UPDATE threads SET hop_count = 0, updated_at = ? WHERE thread_id = ?")
          .run(now, joined.m_thread_id);
      }

      const updatedJoined = this.db
        .prepare(`${JOINED_SELECT} WHERE m.id = ?`)
        .get(msgId) as unknown as JoinedMessageRow;
      const updatedThread = this.db
        .prepare("SELECT * FROM threads WHERE thread_id = ?")
        .get(joined.m_thread_id) as unknown as ThreadRecord;

      const mapped = mapJoinedRow(updatedJoined);
      return {
        message: mapped.message,
        delivery: mapped.delivery,
        thread: updatedThread,
      };
    });

    this.audit.log("owner_gate_approved", {
      message_id: msgId,
      thread_id: result.thread.thread_id,
      approved_by: approvedBy,
      ...(extendBy > 0 ? { extend_max_hops: extendBy, new_max_hops: result.thread.max_hops } : {}),
    });

    return result;
  }

  /**
   * OWNER-ONLY: Update a specific thread's max_hops cap (1..200) without changing the global default.
   */
  setThreadMaxHops(
    threadId: string,
    maxHops: number,
    actor = "owner-ui",
  ): ThreadRecord {
    if (!Number.isInteger(maxHops) || maxHops < 1 || maxHops > 200) {
      throw new BusError("INVALID_INPUT", "max_hops must be an integer between 1 and 200.");
    }
    const now = new Date().toISOString();
    const updated = withImmediateTransaction(this.db, () => {
      const existing = this.db
        .prepare("SELECT * FROM threads WHERE thread_id = ?")
        .get(threadId) as ThreadRecord | undefined;
      if (!existing) {
        throw new BusError("THREAD_NOT_FOUND", `Thread '${threadId}' not found.`);
      }
      this.db
        .prepare("UPDATE threads SET max_hops = ?, updated_at = ? WHERE thread_id = ?")
        .run(maxHops, now, threadId);
      return this.db
        .prepare("SELECT * FROM threads WHERE thread_id = ?")
        .get(threadId) as unknown as ThreadRecord;
    });
    this.audit.log("thread_max_hops_updated", {
      thread_id: threadId,
      max_hops: maxHops,
      actor,
    });
    return updated;
  }

  exportMarkdown(input: ExportMarkdownInput): ExportMarkdownResult {
    const config = this.getConfig();
    const rootDir = input.output_dir ?? config.mirror.root_dir;
    if (!rootDir) {
      throw new BusError(
        "MIRROR_NOT_CONFIGURED",
        "No output_dir provided and mirror.root_dir is not set in config.json.",
      );
    }

    const conditions: string[] = [];
    const params: string[] = [];
    if (!input.is_owner) {
      conditions.push("d.state != 'held_owner'");
    }
    if (input.thread_id) {
      conditions.push("m.thread_id = ?");
      params.push(input.thread_id);
    }
    if (input.since) {
      conditions.push("m.created_at >= ?");
      params.push(input.since);
    }
    if (input.until) {
      conditions.push("m.created_at <= ?");
      params.push(input.until);
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const rows = this.db
      .prepare(`${JOINED_SELECT} ${where} ORDER BY m.seq ASC`)
      .all(...params) as unknown as JoinedMessageRow[];

    const files: Array<{ message_id: string; file_path: string }> = [];
    for (const row of rows) {
      const mapped = mapJoinedRow(row);
      const filePath = writeAppendOnlyMarkdown(mapped.message, config, {
        rootDir,
        channel: input.channel,
      });
      files.push({ message_id: mapped.message.id, file_path: filePath });
    }

    this.audit.log("markdown_exported", {
      exported_count: files.length,
      thread_id: input.thread_id ?? null,
    });

    return { exported_count: files.length, files };
  }

  // ---------------------------------------------------------------------------
  // Phase 2: Active Push Router Queue Operations
  // ---------------------------------------------------------------------------

  listPushEligibleDeliveries(nowIso = new Date().toISOString()): MessageWithDelivery[] {
    const rows = this.db
      .prepare(
        `${JOINED_SELECT}
         WHERE d.effective_mode = 'push'
           AND d.state = 'pending'
           AND (d.deliver_after IS NULL OR d.deliver_after <= ?)
           AND (d.next_attempt_at IS NULL OR d.next_attempt_at <= ?)
         ORDER BY m.seq ASC`,
      )
      .all(nowIso, nowIso) as unknown as JoinedMessageRow[];
    return rows.map(mapJoinedRow);
  }

  /**
   * Returns pending deliveries (including effective_mode='passive') whose target
   * project has external_push_mode != 'passive' and at least one active external
   * (non-Antigravity) session.
   */
  listExternalPendingDeliveries(nowIso = new Date().toISOString()): MessageWithDelivery[] {
    const cfg = this.getConfig();
    const rows = this.db
      .prepare(
        `${JOINED_SELECT}
         WHERE d.state = 'pending'
           AND (d.deliver_after IS NULL OR d.deliver_after <= ?)
           AND (d.next_attempt_at IS NULL OR d.next_attempt_at <= ?)
           AND EXISTS (
             SELECT 1 FROM sessions s
             WHERE (
                 s.conversation_id = d.target_conversation_id
                 OR (s.client_type = 'codex' AND (
                   'codex-' || s.conversation_id = d.target_conversation_id
                   OR s.conversation_id = 'codex-' || d.target_conversation_id
                 ))
                 OR (d.target_conversation_id IS NULL AND s.project_alias = d.to_project)
               )
               AND s.accept_incoming = 1
               AND s.is_subagent = 0
               AND s.is_archived = 0
               AND s.client_type != 'antigravity'
               AND s.conversation_id != m.from_conversation_id
           )
         ORDER BY m.seq ASC`,
      )
      .all(nowIso, nowIso) as unknown as JoinedMessageRow[];
    return rows
      .map(mapJoinedRow)
      .filter((item) => {
        const targetSess = item.delivery.target_conversation_id
          ? this.getSession(item.delivery.target_conversation_id)
          : null;
        const effectiveProject =
          targetSess?.project_alias || item.delivery.to_project;
        return resolveExternalPushMode(effectiveProject, cfg) !== "passive";
      });
  }

  /**
   * Metadata-only summary of currently held_owner deliveries (never exposes message bodies).
   * Safe for CLI hooks and the local Menu Bar tray indicator.
   */
  listHeldSummaries(
    projectFilter?: string,
    limit = 50,
  ): Array<{
    id: string;
    thread_id: string;
    from_project: string;
    to_project: string;
    from_client_type: string | null;
    to_client_type: string | null;
    topic: string;
    status: MessageStatus;
    hold_reason: string;
    created_at: string;
  }> {
    const safeLimit = Math.min(Math.max(limit, 1), 200);
    const params: Array<string | number> = [];
    let where = "WHERE d.state = 'held_owner'";
    if (projectFilter) {
      where += " AND (m.from_project = ? OR d.to_project = ?)";
      params.push(projectFilter, projectFilter);
    }
    const rows = this.db
      .prepare(
        `SELECT m.id, m.thread_id, m.from_project, d.to_project,
                m.topic, m.status, d.hold_reason, m.created_at,
                sf.client_type AS from_client_type,
                st.client_type AS to_client_type
         FROM messages m
         JOIN deliveries d ON d.message_id = m.id
         LEFT JOIN sessions sf ON sf.conversation_id = m.from_conversation_id
         LEFT JOIN sessions st ON st.conversation_id = COALESCE(d.target_conversation_id, d.acked_by_conversation_id)
         ${where}
         ORDER BY m.seq DESC
         LIMIT ?`,
      )
      .all(...params, safeLimit) as Array<{
      id: string;
      thread_id: string;
      from_project: string;
      to_project: string;
      topic: string;
      status: MessageStatus;
      hold_reason: string | null;
      created_at: string;
      from_client_type: string | null;
      to_client_type: string | null;
    }>;

    const defaults = this.buildProjectSessionDefaultsMap();
    return rows.map((r) => ({
      id: r.id,
      thread_id: r.thread_id,
      from_project: r.from_project,
      to_project: r.to_project,
      from_client_type:
        r.from_client_type ??
        (r.from_project === "owner" ? "owner" : defaults.get(r.from_project)?.client_type ?? null),
      to_client_type:
        r.to_client_type ?? defaults.get(r.to_project)?.client_type ?? null,
      topic: r.topic,
      status: r.status,
      hold_reason: r.hold_reason ?? r.status,
      created_at: r.created_at,
    }));
  }

  listUnnotifiedHeldDeliveries(): MessageWithDelivery[] {
    const rows = this.db
      .prepare(
        `${JOINED_SELECT}
         WHERE d.state = 'held_owner'
           AND NOT EXISTS (
             SELECT 1 FROM notification_receipts nr
             WHERE nr.message_id = m.id AND nr.kind = 'held_owner'
           )
         ORDER BY m.seq ASC`,
      )
      .all() as unknown as JoinedMessageRow[];
    return rows.map(mapJoinedRow);
  }

  /**
   * Returns held_owner messages that received an initial 'held_owner' alert at least
   * `renudgeMinutes` ago and have NOT yet received a one-time 'held_owner_renudge' reminder.
   */
  listHeldDeliveriesNeedingRenudge(renudgeMinutes: number): MessageWithDelivery[] {
    if (renudgeMinutes <= 0) return [];
    const cutoffIso = new Date(Date.now() - renudgeMinutes * 60_000).toISOString();
    const rows = this.db
      .prepare(
        `${JOINED_SELECT}
         JOIN notification_receipts nr0
           ON nr0.message_id = m.id AND nr0.kind = 'held_owner'
         WHERE d.state = 'held_owner'
           AND nr0.notified_at <= ?
           AND NOT EXISTS (
             SELECT 1 FROM notification_receipts nr1
             WHERE nr1.message_id = m.id AND nr1.kind = 'held_owner_renudge'
           )
         ORDER BY m.seq ASC`,
      )
      .all(cutoffIso) as unknown as JoinedMessageRow[];
    return rows.map(mapJoinedRow);
  }

  hasNotificationReceipt(
    messageId: string,
    kind: "held_owner" | "held_owner_renudge" | "external_notify",
  ): boolean {
    const row = this.db
      .prepare(
        "SELECT 1 AS found FROM notification_receipts WHERE message_id = ? AND kind = ?",
      )
      .get(messageId, kind) as { found: number } | undefined;
    return Boolean(row?.found);
  }

  recordNotificationReceipt(
    messageId: string,
    kind: "held_owner" | "held_owner_renudge" | "external_notify",
  ): void {
    const now = new Date().toISOString();
    withImmediateTransaction(this.db, () => {
      this.db
        .prepare(
          `INSERT OR IGNORE INTO notification_receipts (message_id, kind, notified_at)
           VALUES (?, ?, ?)`,
        )
        .run(messageId, kind, now);
    });
  }

  getThread(threadId: string): ThreadRecord | null {
    const row = this.db
      .prepare("SELECT * FROM threads WHERE thread_id = ?")
      .get(threadId) as unknown as ThreadRecord | undefined;
    return row ?? null;
  }

  /**
   * Ordered candidate sessions for single-target active push:
   * 1. Explicit target_conversation_id (if routable and not sender)
   * 2. Explicit to_role (when specified), ordered by last_seen_at DESC
   * 3. Project's configured default_role (e.g. "lead"), ordered by last_seen_at DESC
   * 4. Matching subscribed topic, ordered by last_seen_at DESC
   * 5. Remaining accept_incoming=true sessions in to_project (excluding sender)
   */
  getPushCandidateSessions(item: MessageWithDelivery): SessionRecord[] {
    if (item.delivery.target_conversation_id) {
      // Look up explicit target_conversation_id directly so delivery survives project_alias renames.
      const explicit = this.getSession(item.delivery.target_conversation_id);
      if (
        explicit &&
        !explicit.is_archived &&
        !explicit.is_subagent &&
        explicit.accept_incoming &&
        explicit.conversation_id !== item.message.from_conversation_id
      ) {
        return [explicit];
      }
      return [];
    }

    const sessions = this.listSessions(item.delivery.to_project).filter(
      (s) => s.accept_incoming && s.conversation_id !== item.message.from_conversation_id,
    );

    if (item.delivery.to_role) {
      return sessions.filter((s) => s.role === item.delivery.to_role);
    }

    const defaultRole = this.getConfig().projects[item.delivery.to_project]?.default_role;
    const ordered: SessionRecord[] = [];
    const seen = new Set<string>();
    const pushUnique = (list: SessionRecord[]) => {
      for (const s of list) {
        if (!seen.has(s.conversation_id)) {
          seen.add(s.conversation_id);
          ordered.push(s);
        }
      }
    };

    if (defaultRole) {
      pushUnique(sessions.filter((s) => s.role === defaultRole));
    }
    pushUnique(sessions.filter((s) => s.topics.includes(item.message.topic)));
    pushUnique(sessions);
    return ordered;
  }

  transitionDeliveryToHeld(messageId: string, holdReason: string): void {
    const now = new Date().toISOString();
    withImmediateTransaction(this.db, () => {
      this.db
        .prepare(
          `UPDATE deliveries
           SET state = 'held_owner', hold_reason = ?, next_attempt_at = NULL, updated_at = ?
           WHERE message_id = ? AND state = 'pending'`,
        )
        .run(holdReason, now, messageId);
    });
    this.audit.log("push_held_owner", {
      message_id: messageId,
      hold_reason: holdReason,
    });
  }

  /**
   * Idempotently marks a pending delivery as dispatched to a concrete conversation
   * and records an injection_receipt so PreInvocation does not double-inject on wake.
   * Returns false if the delivery was already dispatched/acked/held.
   */
  markDeliveryDispatched(
    messageId: string,
    targetConversationId: string,
    expectedIdempotencyKey: string,
    suppressHookInjection = true,
  ): boolean {
    const now = new Date().toISOString();
    return withImmediateTransaction(this.db, () => {
      const current = this.db
        .prepare("SELECT state, idempotency_key FROM deliveries WHERE message_id = ?")
        .get(messageId) as { state: DeliveryState; idempotency_key: string } | undefined;
      if (
        !current ||
        current.state !== "pending" ||
        current.idempotency_key !== expectedIdempotencyKey
      ) {
        return false;
      }

      this.db
        .prepare(
          `UPDATE deliveries
           SET state = 'dispatched',
               target_conversation_id = ?,
               attempts = attempts + 1,
               next_attempt_at = NULL,
               dispatched_at = ?,
               last_error = NULL,
               updated_at = ?
           WHERE message_id = ? AND state = 'pending'`,
        )
        .run(targetConversationId, now, now, messageId);

      // Record injection receipt for Antigravity native pushes so PreInvocation does not double-inject.
      // External wakes pass suppressHookInjection=false so UserPromptSubmit still delivers if un-acked.
      if (suppressHookInjection) {
        this.db
          .prepare(
            `INSERT OR IGNORE INTO injection_receipts (message_id, conversation_id, kind, injected_at)
             VALUES (?, ?, 'message', ?)`,
          )
          .run(messageId, targetConversationId, now);
      }

      return true;
    });
  }

  scheduleDeliveryRetry(
    messageId: string,
    delaySeconds: number,
    reason: string,
    maxAttempts: number,
    countAttempt = true,
  ): { state: DeliveryState; attempts: number; next_attempt_at: string | null } {
    const nowMs = Date.now();
    const now = new Date(nowMs).toISOString();
    return withImmediateTransaction(this.db, () => {
      const current = this.db
        .prepare("SELECT state, attempts FROM deliveries WHERE message_id = ?")
        .get(messageId) as { state: DeliveryState; attempts: number } | undefined;
      if (!current || current.state !== "pending") {
        return {
          state: current?.state ?? "failed",
          attempts: current?.attempts ?? 0,
          next_attempt_at: null,
        };
      }

      const nextAttempts = countAttempt ? current.attempts + 1 : current.attempts;
      const exhausted = countAttempt && nextAttempts >= maxAttempts;
      const nextState: DeliveryState = exhausted ? "failed" : "pending";
      const nextAttemptAt = exhausted
        ? null
        : new Date(nowMs + delaySeconds * 1000).toISOString();

      this.db
        .prepare(
          `UPDATE deliveries
           SET state = ?, attempts = ?, next_attempt_at = ?, last_error = ?, updated_at = ?
           WHERE message_id = ? AND state = 'pending'`,
        )
        .run(nextState, nextAttempts, nextAttemptAt, reason, now, messageId);

      return { state: nextState, attempts: nextAttempts, next_attempt_at: nextAttemptAt };
    });
  }

  // ---------------------------------------------------------------------------
  // Phase 3: Owner UI Control Plane Operations (App-Only / CLI Only)
  // ---------------------------------------------------------------------------

  listThreadSummaries(
    limit = 100,
    options?: { includeArchived?: boolean; onlyArchived?: boolean; since?: string; until?: string },
  ): ThreadSummary[] {
    const safeLimit = Math.min(Math.max(limit, 1), 300);
    const conditions: string[] = [];
    const params: Array<string | number> = [];

    if (options?.onlyArchived) {
      conditions.push("archived_at IS NOT NULL");
    } else if (options?.includeArchived === false) {
      conditions.push("archived_at IS NULL");
    }
    if (options?.since) {
      conditions.push("updated_at >= ?");
      params.push(options.since);
    }
    if (options?.until) {
      conditions.push("updated_at <= ?");
      params.push(options.until);
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const threads = this.db
      .prepare(`SELECT * FROM threads ${where} ORDER BY updated_at DESC LIMIT ?`)
      .all(...params, safeLimit) as unknown as ThreadRecord[];

    const summaries: ThreadSummary[] = [];
    const projectDefaults = this.buildProjectSessionDefaultsMap();
    for (const thread of threads) {
      const rows = this.db
        .prepare(`${JOINED_SELECT} WHERE m.thread_id = ? ORDER BY m.seq ASC`)
        .all(thread.thread_id) as unknown as JoinedMessageRow[];
      if (rows.length === 0) continue;

      const latest = rows[rows.length - 1]!;
      const latestEnriched = this.enrichEndpointDefaults(
        mapJoinedRow(latest),
        projectDefaults,
      );
      const participants = new Set<string>();
      let unreadCount = 0;
      let heldCount = 0;

      for (const r of rows) {
        participants.add(r.m_from_project);
        participants.add(r.m_to_project);
        if (r.d_state === "held_owner") {
          heldCount++;
        } else if (r.d_state !== "acked") {
          unreadCount++;
        }
      }

      // Preserve CLOSED if a trailing automatic `ack:*` receipt was appended after a CLOSED message
      let effectiveLatestStatus: MessageStatus = latest.m_status;
      if (latest.m_topic.startsWith("ack:") && latest.m_status === "AGREED") {
        for (let i = rows.length - 2; i >= 0; i--) {
          const prev = rows[i]!;
          if (!prev.m_topic.startsWith("ack:")) {
            if (prev.m_status === "CLOSED") {
              effectiveLatestStatus = "CLOSED";
            }
            break;
          }
        }
      }

      const preview = latest.m_body.trim().replace(/\s+/g, " ").slice(0, 140);
      summaries.push({
        thread_id: thread.thread_id,
        topic: thread.topic,
        created_by_project: thread.created_by_project,
        hop_count: thread.hop_count,
        max_hops: thread.max_hops,
        archived_at: thread.archived_at ?? null,
        created_at: thread.created_at,
        updated_at: thread.updated_at,
        message_count: rows.length,
        unread_count: unreadCount,
        held_count: heldCount,
        latest_message_id: latest.m_id,
        latest_from: latest.m_from_project,
        latest_to: latest.m_to_project,
        latest_from_client: latestEnriched.from_client_type ?? null,
        latest_from_title: latestEnriched.from_session_title ?? null,
        latest_to_client: latestEnriched.to_client_type ?? null,
        latest_to_title: latestEnriched.to_session_title ?? null,
        latest_status: effectiveLatestStatus,
        latest_delivery_state: latest.d_state,
        latest_preview: preview + (latest.m_body.trim().length > 140 ? "..." : ""),
        participants: Array.from(participants),
      });
    }

    return summaries;
  }

  private buildProjectSessionDefaultsMap(): Map<
    string,
    { client_type: string; title: string | null }
  > {
    const map = new Map<string, { client_type: string; title: string | null }>();
    const sessions = this.listSessions(undefined, {
      includeSubagents: false,
      includeArchived: false,
    });
    const cfg = this.getConfig();
    // Group active sessions by project_alias, preferring configured default_role then most recent
    const byProject = new Map<string, SessionRecord[]>();
    for (const s of sessions) {
      const list = byProject.get(s.project_alias) ?? [];
      list.push(s);
      byProject.set(s.project_alias, list);
    }
    for (const [alias, list] of byProject) {
      const defaultRole = cfg.projects[alias]?.default_role;
      const preferred =
        (defaultRole ? list.find((s) => s.role === defaultRole) : undefined) ??
        list[0];
      if (preferred) {
        map.set(alias, {
          client_type: preferred.client_type,
          title: preferred.title,
        });
      }
    }
    return map;
  }

  private enrichEndpointDefaults(
    item: MessageWithDelivery,
    projectDefaults: Map<string, { client_type: string; title: string | null }>,
  ): MessageWithDelivery {
    const fromFallback = projectDefaults.get(item.message.from_project);
    const toFallback = projectDefaults.get(item.message.to_project);
    return {
      ...item,
      from_client_type: item.from_client_type ?? fromFallback?.client_type ?? null,
      from_session_title: item.from_session_title ?? fromFallback?.title ?? null,
      to_client_type: item.to_client_type ?? toFallback?.client_type ?? null,
      to_session_title: item.to_session_title ?? toFallback?.title ?? null,
    };
  }

  dismissHeldMessage(
    msgId: string,
    dismissedBy = "owner-ui",
    reason = "Dismissed by owner",
  ): MessageWithDelivery {
    const now = new Date().toISOString();
    const result = withImmediateTransaction(this.db, () => {
      const joined = this.db
        .prepare(`${JOINED_SELECT} WHERE m.id = ?`)
        .get(msgId) as unknown as JoinedMessageRow | undefined;
      if (!joined) {
        throw new BusError("MESSAGE_NOT_FOUND", `Message '${msgId}' not found.`);
      }
      if (joined.d_state !== "held_owner") {
        throw new BusError(
          "NOT_HELD",
          `Message '${msgId}' is in state '${joined.d_state}', not 'held_owner'.`,
        );
      }

      this.db
        .prepare(
          `UPDATE deliveries
           SET state = 'acked',
               hold_reason = 'DISMISSED_BY_OWNER',
               acked_at = ?,
               acked_by_conversation_id = ?,
               ack_note = ?,
               updated_at = ?
           WHERE message_id = ?`,
        )
        .run(now, dismissedBy, reason, now, msgId);

      const updated = this.db
        .prepare(`${JOINED_SELECT} WHERE m.id = ?`)
        .get(msgId) as unknown as JoinedMessageRow;
      return mapJoinedRow(updated);
    });

    this.audit.log("owner_gate_dismissed", {
      message_id: msgId,
      thread_id: result.message.thread_id,
      dismissed_by: dismissedBy,
    });
    return result;
  }

  sendOwnerMessage(input: OwnerComposeInput): SendMessageResult {
    const config = this.getConfig();
    const fromProject = "owner";
    const fromConversationId = "owner-ui";
    const toProject = input.to_project.trim();
    const topic = input.topic.trim();
    const body = input.body;
    const status: MessageStatus = input.status ?? "OPEN";
    const requestedMode: DeliveryMode = input.delivery_mode ?? "auto";

    if (!toProject) {
      throw new BusError("INVALID_INPUT", "to_project is required.");
    }
    if (!topic) {
      throw new BusError("INVALID_INPUT", "topic is required.");
    }
    if (!body || body.trim().length === 0) {
      throw new BusError("INVALID_INPUT", "body must not be empty.");
    }

    // Policy still applies even to owner-composed messages
    const loadedPolicy = loadPolicy(this.paths.policyPath);
    const policyResult = evaluatePolicy(
      { from_project: fromProject, to_project: toProject, topic, body },
      loadedPolicy,
    );
    if (!policyResult.allowed) {
      this.audit.log("policy_rejected", {
        from_project: fromProject,
        to_project: toProject,
        from_conversation_id: fromConversationId,
        violations: policyResult.violations.map((v: PolicyViolation) => ({
          rule_id: v.rule_id,
          category: v.category,
        })),
      });
      throw new BusError(
        "POLICY_VIOLATION",
        `Message blocked by content policy: ${policyResult.violations
          .map((v) => `[${v.category}/${v.rule_id}] ${v.reason}`)
          .join("; ")}`,
        { violations: policyResult.violations },
      );
    }

    const effectiveMode = resolveEffectiveDeliveryMode(
      requestedMode,
      toProject,
      config,
    );
    const now = new Date().toISOString();

    const persisted = withImmediateTransaction(this.db, () => {
      let threadId = input.thread_id?.trim() || "";
      const refId = input.ref_id?.trim() || null;

      if (refId) {
        const parentMsg = this.db
          .prepare("SELECT id, thread_id FROM messages WHERE id = ?")
          .get(refId) as { id: string; thread_id: string } | undefined;
        if (!parentMsg) {
          throw new BusError("REF_NOT_FOUND", `Referenced message '${refId}' does not exist.`);
        }
        if (threadId && threadId !== parentMsg.thread_id) {
          throw new BusError(
            "THREAD_MISMATCH",
            `ref_id '${refId}' belongs to thread '${parentMsg.thread_id}', not '${threadId}'.`,
          );
        }
        threadId = parentMsg.thread_id;
      }

      const maxHops = config.max_hops;
      if (threadId) {
        const existingThread = this.db
          .prepare("SELECT * FROM threads WHERE thread_id = ?")
          .get(threadId) as unknown as ThreadRecord | undefined;
        if (existingThread) {
          // Human owner intervention resets thread hop_count to 0 and unarchives if archived
          this.db
            .prepare(
              "UPDATE threads SET hop_count = 0, archived_at = NULL, updated_at = ? WHERE thread_id = ?",
            )
            .run(now, threadId);
        } else {
          this.db
            .prepare(
              `INSERT INTO threads (thread_id, topic, created_by_project, hop_count, max_hops, created_at, updated_at)
               VALUES (?, ?, ?, 0, ?, ?, ?)`,
            )
            .run(threadId, topic, fromProject, maxHops, now, now);
        }
      } else {
        threadId = `THR-${randomUUID().slice(0, 8)}`;
        this.db
          .prepare(
            `INSERT INTO threads (thread_id, topic, created_by_project, hop_count, max_hops, created_at, updated_at)
             VALUES (?, ?, ?, 0, ?, ?, ?)`,
          )
          .run(threadId, topic, fromProject, maxHops, now, now);
      }

      const nextSeqRow = this.db
        .prepare("SELECT COALESCE(MAX(seq), 0) + 1 AS next_seq FROM messages")
        .get() as { next_seq: number };
      const seq = nextSeqRow.next_seq;
      const msgId = `MSG-${String(seq).padStart(4, "0")}`;

      this.db
        .prepare(
          `INSERT INTO messages (
            seq, id, thread_id, ref_id, from_project, from_conversation_id,
            to_project, to_conversation_id, to_role, topic, status, body, hop_count, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
        )
        .run(
          seq,
          msgId,
          threadId,
          refId,
          fromProject,
          fromConversationId,
          toProject,
          input.to_conversation_id ?? null,
          input.to_role ?? null,
          topic,
          status,
          body,
          now,
        );

      const deliveryState: DeliveryState = status === "NEEDS-OWNER" ? "held_owner" : "pending";
      const holdReason = status === "NEEDS-OWNER" ? "NEEDS_OWNER_STATUS" : null;
      const deliveryId = `DLV-${randomUUID().slice(0, 8)}`;
      const idempotencyKey = `${msgId}:${toProject}:${input.to_conversation_id ?? "*"}`;
      const clampedDelay =
        typeof input.delay_seconds === "number" && input.delay_seconds > 0
          ? Math.min(Math.floor(input.delay_seconds), 60)
          : 0;
      const deliverAfter =
        clampedDelay > 0 && deliveryState === "pending"
          ? new Date(Date.now() + clampedDelay * 1000).toISOString()
          : null;

      this.db
        .prepare(
          `INSERT INTO deliveries (
            id, message_id, to_project, target_conversation_id, to_role,
            requested_mode, effective_mode, state, hold_reason, idempotency_key,
            attempts, next_attempt_at, deliver_after, notify_on_ack, cancelled_at,
            dispatched_at, acked_at, acked_by_conversation_id,
            ack_note, approved_at, approved_by, last_error, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, 0, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, ?, ?)`,
        )
        .run(
          deliveryId,
          msgId,
          toProject,
          input.to_conversation_id ?? null,
          input.to_role ?? null,
          requestedMode,
          effectiveMode,
          deliveryState,
          holdReason,
          idempotencyKey,
          deliverAfter,
          deliverAfter,
          now,
          now,
        );

      const joined = this.db
        .prepare(`${JOINED_SELECT} WHERE m.id = ?`)
        .get(msgId) as unknown as JoinedMessageRow;
      return mapJoinedRow(joined);
    });

    let mirrorPath: string | null = null;
    if (config.mirror.enabled && config.mirror.root_dir) {
      mirrorPath = writeAppendOnlyMarkdown(persisted.message, config);
      this.db
        .prepare(
          "INSERT INTO mirror_records (message_id, file_path, mirrored_at) VALUES (?, ?, ?)",
        )
        .run(persisted.message.id, mirrorPath, new Date().toISOString());
    }

    this.audit.log("owner_message_sent", {
      message_id: persisted.message.id,
      thread_id: persisted.message.thread_id,
      to_project: toProject,
      status,
      effective_mode: effectiveMode,
      delivery_state: persisted.delivery.state,
    });

    return {
      message: persisted.message,
      delivery: persisted.delivery,
      mirror_path: mirrorPath,
    };
  }

  readRecentAuditEvents(limit = 50): AuditEvent[] {
    if (!existsSync(this.paths.auditLogPath)) {
      return [];
    }
    try {
      const raw = readFileSync(this.paths.auditLogPath, "utf8");
      const lines = raw
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => l.length > 0);
      const slice = lines.slice(-Math.min(Math.max(limit, 1), 200)).reverse();
      const events: AuditEvent[] = [];
      for (const line of slice) {
        try {
          events.push(JSON.parse(line) as AuditEvent);
        } catch {
          // Skip malformed lines
        }
      }
      return events;
    } catch {
      return [];
    }
  }

  setProjectDeliveryMode(
    projectAlias: string,
    mode: EffectiveDeliveryMode,
  ): AppConfig {
    const alias = projectAlias.trim();
    if (!alias) {
      throw new BusError("INVALID_INPUT", "project_alias is required.");
    }
    const cfg = this.getConfig();
    if (!cfg.projects[alias]) {
      cfg.projects[alias] = {
        paths: [],
        delivery_mode: mode,
        allow_push: mode === "push",
        allow_spawn_conversation: false,
      };
    } else {
      cfg.projects[alias]!.delivery_mode = mode;
      if (mode === "push") {
        cfg.projects[alias]!.allow_push = true;
      }
    }
    writeFileSync(this.paths.configPath, `${JSON.stringify(cfg, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    this.audit.log("project_delivery_mode_updated", {
      project_alias: alias,
      delivery_mode: mode,
    });
    return cfg;
  }

  setExternalPushMode(
    projectAliasOrGlobal: string,
    mode: ExternalPushMode | null,
  ): AppConfig {
    const target = projectAliasOrGlobal.trim();
    if (!target) {
      throw new BusError("INVALID_INPUT", "project_alias (or '*') is required.");
    }
    const cfg = this.getConfig();
    if (target === "*") {
      if (!mode) {
        throw new BusError("INVALID_INPUT", "Global external_push_mode cannot be null.");
      }
      cfg.router.external_push_mode = mode;
    } else {
      if (!cfg.projects[target]) {
        if (mode) {
          cfg.projects[target] = {
            paths: [],
            external_push_mode: mode,
            allow_push: true,
            allow_spawn_conversation: false,
          };
        }
      } else if (mode === null) {
        delete cfg.projects[target]!.external_push_mode;
      } else {
        cfg.projects[target]!.external_push_mode = mode;
      }
    }
    writeFileSync(this.paths.configPath, `${JSON.stringify(cfg, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    this.audit.log("external_push_mode_updated", {
      target,
      external_push_mode: mode ?? "inherit",
    });
    return cfg;
  }

  /**
   * OWNER-ONLY: Set or clear a per-project max_hops override (1..200, or null to inherit global).
   * Optionally updates active (non-archived) threads created by or targeting that project.
   */
  setProjectMaxHops(
    projectAlias: string,
    maxHops: number | null,
    applyToActiveThreads = false,
  ): { config: AppConfig; updated_active_threads: number } {
    const alias = projectAlias.trim();
    if (!alias) {
      throw new BusError("INVALID_INPUT", "project_alias is required.");
    }
    if (
      maxHops !== null &&
      (!Number.isInteger(maxHops) || maxHops < 1 || maxHops > 200)
    ) {
      throw new BusError(
        "INVALID_INPUT",
        "max_hops must be an integer between 1 and 200, or null to inherit.",
      );
    }
    const cfg = this.getConfig();
    if (!cfg.projects[alias]) {
      if (maxHops !== null) {
        cfg.projects[alias] = {
          paths: [],
          max_hops: maxHops,
          allow_push: true,
          allow_spawn_conversation: false,
        };
      }
    } else if (maxHops === null) {
      delete cfg.projects[alias]!.max_hops;
    } else {
      cfg.projects[alias]!.max_hops = maxHops;
    }
    writeFileSync(this.paths.configPath, `${JSON.stringify(cfg, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });

    let updatedActiveThreads = 0;
    if (applyToActiveThreads) {
      const effectiveCap = maxHops ?? cfg.max_hops;
      const res = withImmediateTransaction(this.db, () =>
        this.db
          .prepare(
            `UPDATE threads
             SET max_hops = ?
             WHERE archived_at IS NULL
               AND (
                 created_by_project = ?
                 OR EXISTS (
                   SELECT 1 FROM messages m
                   WHERE m.thread_id = threads.thread_id
                     AND (m.from_project = ? OR m.to_project = ?)
                 )
               )`,
          )
          .run(effectiveCap, alias, alias, alias),
      );
      updatedActiveThreads = Number(res.changes ?? 0);
    }

    this.audit.log("project_max_hops_updated", {
      project_alias: alias,
      max_hops: maxHops ?? "inherit",
      updated_active_threads: updatedActiveThreads,
    });
    return { config: cfg, updated_active_threads: updatedActiveThreads };
  }

  updateRouterNotificationConfig(patch: {
    external_push_mode?: ExternalPushMode;
    notify_on_held?: boolean;
    notify_on_external_wake?: boolean;
    notify_sound?: boolean;
    notify_renudge_minutes?: number;
    ui_port?: number;
    claude_wake_mode?: ClaudeWakeMode;
    claude_permission_mode?: ClaudePermissionMode;
  }): AppConfig {
    const cfg = this.getConfig();
    if (patch.external_push_mode !== undefined) {
      cfg.router.external_push_mode = patch.external_push_mode;
    }
    if (patch.notify_on_held !== undefined) {
      cfg.router.notify_on_held = patch.notify_on_held;
    }
    if (patch.notify_on_external_wake !== undefined) {
      cfg.router.notify_on_external_wake = patch.notify_on_external_wake;
    }
    if (patch.notify_sound !== undefined) {
      cfg.router.notify_sound = patch.notify_sound;
    }
    if (patch.notify_renudge_minutes !== undefined) {
      cfg.router.notify_renudge_minutes = patch.notify_renudge_minutes;
    }
    if (patch.ui_port !== undefined) {
      cfg.router.ui_port = patch.ui_port;
    }
    if (patch.claude_wake_mode !== undefined) {
      cfg.router.claude_wake_mode = patch.claude_wake_mode;
    }
    if (patch.claude_permission_mode !== undefined) {
      cfg.router.claude_permission_mode = patch.claude_permission_mode;
    }
    writeFileSync(this.paths.configPath, `${JSON.stringify(cfg, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    this.audit.log("router_notification_config_updated", patch);
    return cfg;
  }

  updateBusConfig(patch: {
    default_delivery_mode?: EffectiveDeliveryMode;
    max_hops?: number;
    hop_window_minutes?: number;
    apply_max_hops_to_active_threads?: boolean;
    inline_body_limit_bytes?: number;
    inline_batch_limit_bytes?: number;
    poll_interval_ms?: number;
    max_attempts?: number;
    backoff_seconds?: number[];
    as_user?: boolean;
    spawn_model?: string;
    external_busy_stale_seconds?: number;
    ui_port?: number;
    external_push_mode?: ExternalPushMode;
    notify_on_held?: boolean;
    notify_on_external_wake?: boolean;
    notify_sound?: boolean;
    notify_renudge_minutes?: number;
    claude_wake_mode?: ClaudeWakeMode;
    claude_permission_mode?: ClaudePermissionMode;
    mirror_enabled?: boolean;
    mirror_root_dir?: string;
    mirror_default_channel?: string;
    mirror_filename_template?: string;
  }): { config: AppConfig; updated_active_threads: number } {
    const cfg = this.getConfig();

    if (patch.default_delivery_mode !== undefined) {
      cfg.default_delivery_mode = patch.default_delivery_mode;
    }
    if (patch.max_hops !== undefined) {
      if (!Number.isInteger(patch.max_hops) || patch.max_hops < 1 || patch.max_hops > 200) {
        throw new BusError("INVALID_INPUT", "max_hops must be an integer between 1 and 200.");
      }
      cfg.max_hops = patch.max_hops;
    }
    if (patch.hop_window_minutes !== undefined) {
      if (
        !Number.isInteger(patch.hop_window_minutes) ||
        patch.hop_window_minutes < 0 ||
        patch.hop_window_minutes > 1440
      ) {
        throw new BusError(
          "INVALID_INPUT",
          "hop_window_minutes must be an integer between 0 and 1440.",
        );
      }
      cfg.hop_window_minutes = patch.hop_window_minutes;
    }
    if (patch.inline_body_limit_bytes !== undefined) {
      if (
        !Number.isInteger(patch.inline_body_limit_bytes) ||
        patch.inline_body_limit_bytes < 256 ||
        patch.inline_body_limit_bytes > 1_048_576
      ) {
        throw new BusError(
          "INVALID_INPUT",
          "inline_body_limit_bytes must be between 256 and 1048576.",
        );
      }
      cfg.inline_body_limit_bytes = patch.inline_body_limit_bytes;
    }
    if (patch.inline_batch_limit_bytes !== undefined) {
      if (
        !Number.isInteger(patch.inline_batch_limit_bytes) ||
        patch.inline_batch_limit_bytes < 512 ||
        patch.inline_batch_limit_bytes > 2_097_152
      ) {
        throw new BusError(
          "INVALID_INPUT",
          "inline_batch_limit_bytes must be between 512 and 2097152.",
        );
      }
      cfg.inline_batch_limit_bytes = patch.inline_batch_limit_bytes;
    }

    if (patch.poll_interval_ms !== undefined) {
      if (
        !Number.isInteger(patch.poll_interval_ms) ||
        patch.poll_interval_ms < 200 ||
        patch.poll_interval_ms > 60_000
      ) {
        throw new BusError(
          "INVALID_INPUT",
          "poll_interval_ms must be between 200 and 60000.",
        );
      }
      cfg.router.poll_interval_ms = patch.poll_interval_ms;
    }
    if (patch.max_attempts !== undefined) {
      if (
        !Number.isInteger(patch.max_attempts) ||
        patch.max_attempts < 1 ||
        patch.max_attempts > 200
      ) {
        throw new BusError("INVALID_INPUT", "max_attempts must be between 1 and 200.");
      }
      cfg.router.max_attempts = patch.max_attempts;
    }
    if (patch.backoff_seconds !== undefined) {
      if (
        !Array.isArray(patch.backoff_seconds) ||
        patch.backoff_seconds.length === 0 ||
        !patch.backoff_seconds.every((n) => Number.isInteger(n) && n > 0 && n <= 3600)
      ) {
        throw new BusError(
          "INVALID_INPUT",
          "backoff_seconds must be a non-empty list of positive integers (1..3600).",
        );
      }
      cfg.router.backoff_seconds = patch.backoff_seconds;
    }
    if (patch.as_user !== undefined) {
      cfg.router.as_user = patch.as_user;
    }
    if (patch.spawn_model !== undefined) {
      const trimmed = patch.spawn_model.trim();
      if (!trimmed) {
        throw new BusError("INVALID_INPUT", "spawn_model must not be empty.");
      }
      cfg.router.spawn_model = trimmed;
    }
    if (patch.external_busy_stale_seconds !== undefined) {
      if (
        !Number.isInteger(patch.external_busy_stale_seconds) ||
        patch.external_busy_stale_seconds < 30 ||
        patch.external_busy_stale_seconds > 86_400
      ) {
        throw new BusError(
          "INVALID_INPUT",
          "external_busy_stale_seconds must be between 30 and 86400.",
        );
      }
      cfg.router.external_busy_stale_seconds = patch.external_busy_stale_seconds;
    }
    if (patch.ui_port !== undefined) {
      if (
        !Number.isInteger(patch.ui_port) ||
        patch.ui_port < 0 ||
        patch.ui_port > 65535
      ) {
        throw new BusError("INVALID_INPUT", "ui_port must be between 0 and 65535.");
      }
      cfg.router.ui_port = patch.ui_port;
    }
    if (patch.external_push_mode !== undefined) {
      cfg.router.external_push_mode = patch.external_push_mode;
    }
    if (patch.notify_on_held !== undefined) {
      cfg.router.notify_on_held = patch.notify_on_held;
    }
    if (patch.notify_on_external_wake !== undefined) {
      cfg.router.notify_on_external_wake = patch.notify_on_external_wake;
    }
    if (patch.notify_sound !== undefined) {
      cfg.router.notify_sound = patch.notify_sound;
    }
    if (patch.notify_renudge_minutes !== undefined) {
      cfg.router.notify_renudge_minutes = patch.notify_renudge_minutes;
    }
    if (patch.claude_wake_mode !== undefined) {
      cfg.router.claude_wake_mode = patch.claude_wake_mode;
    }
    if (patch.claude_permission_mode !== undefined) {
      cfg.router.claude_permission_mode = patch.claude_permission_mode;
    }

    if (patch.mirror_enabled !== undefined) {
      cfg.mirror.enabled = patch.mirror_enabled;
    }
    if (patch.mirror_root_dir !== undefined) {
      const trimmed = patch.mirror_root_dir.trim();
      cfg.mirror.root_dir = trimmed ? normalizePath(trimmed) : undefined;
    }
    if (patch.mirror_default_channel !== undefined) {
      const trimmed = patch.mirror_default_channel.trim();
      if (trimmed) cfg.mirror.default_channel = trimmed;
    }
    if (patch.mirror_filename_template !== undefined) {
      const trimmed = patch.mirror_filename_template.trim();
      if (trimmed) cfg.mirror.filename_template = trimmed;
    }

    writeFileSync(this.paths.configPath, `${JSON.stringify(cfg, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });

    let updatedActiveThreads = 0;
    if (patch.apply_max_hops_to_active_threads && patch.max_hops !== undefined) {
      const res = withImmediateTransaction(this.db, () =>
        this.db
          .prepare("UPDATE threads SET max_hops = ? WHERE archived_at IS NULL")
          .run(cfg.max_hops),
      );
      updatedActiveThreads = Number(res.changes ?? 0);
    }

    this.audit.log("bus_config_updated", {
      keys: Object.keys(patch).filter((k) => patch[k as keyof typeof patch] !== undefined),
      max_hops: cfg.max_hops,
      updated_active_threads: updatedActiveThreads,
    });

    return { config: cfg, updated_active_threads: updatedActiveThreads };
  }

  /**
   * Read-only project discovery (configured projects + any dynamic aliases in sessions),
   * including empty projects with 0 open sessions.
   */
  listProjects(groupFilter?: string): ProjectDirectoryEntry[] {
    const cfg = this.getConfig();
    const sessions = this.listSessions();
    const aliasSet = new Set<string>(Object.keys(cfg.projects));
    for (const s of sessions) {
      aliasSet.add(s.project_alias);
    }

    const countsRows = this.db
      .prepare(
        `SELECT to_project,
                SUM(CASE WHEN state = 'held_owner' THEN 1 ELSE 0 END) AS held_count,
                SUM(CASE WHEN state NOT IN ('acked', 'held_owner') THEN 1 ELSE 0 END) AS unread_count
         FROM deliveries
         GROUP BY to_project`,
      )
      .all() as Array<{ to_project: string; held_count: number; unread_count: number }>;
    const countMap = new Map(countsRows.map((r) => [r.to_project, r]));

    const entries: ProjectDirectoryEntry[] = [];
    for (const alias of Array.from(aliasSet).sort()) {
      const projCfg = cfg.projects[alias];
      const group = projCfg?.group ?? null;
      if (groupFilter && group !== groupFilter) {
        continue;
      }

      const projSessions = sessions.filter((s) => s.project_alias === alias);
      const roles = Array.from(
        new Set(projSessions.map((s) => s.role).filter((r): r is string => Boolean(r))),
      ).sort();
      const counts = countMap.get(alias);

      entries.push({
        alias,
        configured: Boolean(projCfg),
        group,
        paths: projCfg?.paths ?? [],
        project_id: projCfg?.project_id ?? null,
        delivery_mode: projCfg?.delivery_mode ?? cfg.default_delivery_mode,
        allow_push: projCfg?.allow_push !== false,
        allow_spawn_conversation: Boolean(projCfg?.allow_spawn_conversation),
        default_role: projCfg?.default_role ?? null,
        active_sessions_count: projSessions.length,
        roles,
        unread_count: counts?.unread_count ?? 0,
        held_count: counts?.held_count ?? 0,
        last_seen_at: projSessions[0]?.last_seen_at ?? null,
      });
    }

    return entries;
  }

  getDeliveryStatus(messageId: string): DeliveryStatusRecord {
    const joined = this.db
      .prepare(`${JOINED_SELECT} WHERE m.id = ?`)
      .get(messageId) as unknown as JoinedMessageRow | undefined;
    if (!joined) {
      throw new BusError("MESSAGE_NOT_FOUND", `Message '${messageId}' not found.`);
    }
    const item = mapJoinedRow(joined);
    return {
      message_id: item.message.id,
      thread_id: item.message.thread_id,
      from_project: item.message.from_project,
      to_project: item.message.to_project,
      topic: item.message.topic,
      status: item.message.status,
      hop_count: item.message.hop_count,
      delivery_state: item.delivery.state,
      effective_mode: item.delivery.effective_mode,
      hold_reason: item.delivery.hold_reason,
      target_conversation_id: item.delivery.target_conversation_id,
      to_role: item.delivery.to_role,
      attempts: item.delivery.attempts,
      next_attempt_at: item.delivery.next_attempt_at,
      deliver_after: item.delivery.deliver_after,
      notify_on_ack: item.delivery.notify_on_ack,
      cancelled_at: item.delivery.cancelled_at,
      dispatched_at: item.delivery.dispatched_at,
      acked_at: item.delivery.acked_at,
      acked_by_conversation_id: item.delivery.acked_by_conversation_id,
      ack_note: item.delivery.ack_note,
      approved_at: item.delivery.approved_at,
      approved_by: item.delivery.approved_by,
      last_error: item.delivery.last_error,
      created_at: item.delivery.created_at,
      updated_at: item.delivery.updated_at,
    };
  }

  /**
   * OWNER-ONLY: Cancels a delayed message during its undo window before it is
   * dispatched or acknowledged.
   */
  cancelDelayedMessage(
    msgId: string,
    cancelledBy = "owner-ui",
  ): MessageWithDelivery {
    const now = new Date().toISOString();
    const result = withImmediateTransaction(this.db, () => {
      const joined = this.db
        .prepare(`${JOINED_SELECT} WHERE m.id = ?`)
        .get(msgId) as unknown as JoinedMessageRow | undefined;
      if (!joined) {
        throw new BusError("MESSAGE_NOT_FOUND", `Message '${msgId}' not found.`);
      }
      if (joined.d_state !== "pending") {
        throw new BusError(
          "ALREADY_DELIVERED",
          `Message '${msgId}' is already in state '${joined.d_state}' and can no longer be cancelled.`,
        );
      }

      this.db
        .prepare(
          `UPDATE deliveries
           SET state = 'acked',
               cancelled_at = ?,
               hold_reason = 'CANCELLED_BY_OWNER',
               acked_at = ?,
               acked_by_conversation_id = ?,
               ack_note = 'Cancelled during undo window',
               next_attempt_at = NULL,
               updated_at = ?
           WHERE message_id = ? AND state = 'pending'`,
        )
        .run(now, now, cancelledBy, now, msgId);

      const updated = this.db
        .prepare(`${JOINED_SELECT} WHERE m.id = ?`)
        .get(msgId) as unknown as JoinedMessageRow;
      return mapJoinedRow(updated);
    });

    this.audit.log("owner_message_cancelled", {
      message_id: msgId,
      thread_id: result.message.thread_id,
      cancelled_by: cancelledBy,
    });
    return result;
  }

  // ---------------------------------------------------------------------------
  // Owner-Only Route Policy Management (policy.json)
  // ---------------------------------------------------------------------------

  getRoutePolicies(): {
    route_policies: RoutePolicyRule[];
    blocked_routes: RouteRule[];
    ask_routes: RouteRule[];
    load_error: string | null;
  } {
    const loaded = loadPolicy(this.paths.policyPath);
    if (loaded.loadError || !loaded.config) {
      return {
        route_policies: [],
        blocked_routes: [],
        ask_routes: [],
        load_error: loaded.loadError ?? "Failed to load policy.json",
      };
    }
    return {
      route_policies: Array.isArray(loaded.config.route_policies)
        ? loaded.config.route_policies
        : [],
      blocked_routes: Array.isArray(loaded.config.blocked_routes)
        ? loaded.config.blocked_routes
        : [],
      ask_routes: Array.isArray(loaded.config.ask_routes)
        ? loaded.config.ask_routes
        : [],
      load_error: null,
    };
  }

  upsertRoutePolicy(input: {
    from: string;
    to: string;
    action: RoutePolicyAction;
    reason?: string;
  }): RoutePolicyRule[] {
    const from = input.from.trim();
    const to = input.to.trim();
    if (!from || !to) {
      throw new BusError("INVALID_INPUT", "'from' and 'to' project aliases (or '*') are required.");
    }
    const loaded = loadPolicy(this.paths.policyPath);
    if (loaded.loadError || !loaded.config) {
      throw new BusError(
        "POLICY_CONFIG_ERROR",
        `Cannot update policy.json because it failed to parse: ${loaded.loadError ?? "unknown error"}`,
      );
    }

    const policy = structuredClone(loaded.config);
    const rules: RoutePolicyRule[] = Array.isArray(policy.route_policies)
      ? [...policy.route_policies]
      : [];

    const reason = input.reason?.trim() || undefined;
    const newRule: RoutePolicyRule = {
      from,
      to,
      action: input.action,
      ...(reason ? { reason } : {}),
    };

    const existingIdx = rules.findIndex(
      (r) =>
        r.from.toLowerCase() === from.toLowerCase() &&
        r.to.toLowerCase() === to.toLowerCase(),
    );
    if (existingIdx >= 0) {
      rules[existingIdx] = newRule;
    } else if (from === "*" && to === "*") {
      // Keep catch-all wildcard at the end so specific rules match first
      rules.push(newRule);
    } else {
      const catchAllIdx = rules.findIndex((r) => r.from === "*" && r.to === "*");
      if (catchAllIdx >= 0) {
        rules.splice(catchAllIdx, 0, newRule);
      } else {
        rules.push(newRule);
      }
    }

    policy.route_policies = rules;
    writeFileSync(this.paths.policyPath, `${JSON.stringify(policy, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });

    this.audit.log("route_policy_updated", {
      from,
      to,
      action: input.action,
    });
    return rules;
  }

  deleteRoutePolicy(from: string, to: string): RoutePolicyRule[] {
    const fromTrim = from.trim();
    const toTrim = to.trim();
    const loaded = loadPolicy(this.paths.policyPath);
    if (loaded.loadError || !loaded.config) {
      throw new BusError(
        "POLICY_CONFIG_ERROR",
        `Cannot update policy.json because it failed to parse: ${loaded.loadError ?? "unknown error"}`,
      );
    }

    const policy = structuredClone(loaded.config);
    const rules: RoutePolicyRule[] = Array.isArray(policy.route_policies)
      ? policy.route_policies.filter(
          (r) =>
            !(
              r.from.toLowerCase() === fromTrim.toLowerCase() &&
              r.to.toLowerCase() === toTrim.toLowerCase()
            ),
        )
      : [];

    policy.route_policies = rules;
    writeFileSync(this.paths.policyPath, `${JSON.stringify(policy, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });

    this.audit.log("route_policy_deleted", {
      from: fromTrim,
      to: toTrim,
    });
    return rules;
  }

  // ---------------------------------------------------------------------------
  // Owner-Only Retention: Archival, Purge & Storage Stats
  // ---------------------------------------------------------------------------

  archiveThread(threadId: string, archivedBy = "owner"): ThreadRecord {
    const now = new Date().toISOString();
    const updated = withImmediateTransaction(this.db, () => {
      const thread = this.db
        .prepare("SELECT * FROM threads WHERE thread_id = ?")
        .get(threadId) as unknown as ThreadRecord | undefined;
      if (!thread) {
        throw new BusError("THREAD_NOT_FOUND", `Thread '${threadId}' not found.`);
      }
      const heldRow = this.db
        .prepare(
          `SELECT COUNT(*) AS c
           FROM messages m
           JOIN deliveries d ON d.message_id = m.id
           WHERE m.thread_id = ? AND d.state = 'held_owner'`,
        )
        .get(threadId) as { c: number };
      if (heldRow.c > 0) {
        throw new BusError(
          "THREAD_HAS_HELD_MESSAGES",
          `Thread '${threadId}' has ${heldRow.c} held message(s); approve or dismiss them before archiving.`,
        );
      }

      this.db
        .prepare("UPDATE threads SET archived_at = COALESCE(archived_at, ?) WHERE thread_id = ?")
        .run(now, threadId);
      return this.db
        .prepare("SELECT * FROM threads WHERE thread_id = ?")
        .get(threadId) as unknown as ThreadRecord;
    });

    this.audit.log("thread_archived", {
      thread_id: threadId,
      archived_by: archivedBy,
    });
    return updated;
  }

  unarchiveThread(threadId: string, unarchivedBy = "owner"): ThreadRecord {
    const updated = withImmediateTransaction(this.db, () => {
      const thread = this.db
        .prepare("SELECT * FROM threads WHERE thread_id = ?")
        .get(threadId) as unknown as ThreadRecord | undefined;
      if (!thread) {
        throw new BusError("THREAD_NOT_FOUND", `Thread '${threadId}' not found.`);
      }
      this.db
        .prepare("UPDATE threads SET archived_at = NULL WHERE thread_id = ?")
        .run(threadId);
      return this.db
        .prepare("SELECT * FROM threads WHERE thread_id = ?")
        .get(threadId) as unknown as ThreadRecord;
    });

    this.audit.log("thread_unarchived", {
      thread_id: threadId,
      unarchived_by: unarchivedBy,
    });
    return updated;
  }

  /**
   * OWNER-ONLY: Silently marks all non-held unread (`pending`/`dispatched`) deliveries
   * in a thread as `acked` without appending any new message or notifying any agent.
   * Leaves `held_owner` deliveries untouched so owner approval gates remain enforced.
   */
  markThreadRead(
    threadId: string,
    actor = "owner-ui",
  ): {
    thread_id: string;
    marked_read_count: number;
    remaining_held_count: number;
  } {
    const now = new Date().toISOString();
    const res = withImmediateTransaction(this.db, () => {
      const thread = this.db
        .prepare("SELECT thread_id FROM threads WHERE thread_id = ?")
        .get(threadId) as { thread_id: string } | undefined;
      if (!thread) {
        throw new BusError("THREAD_NOT_FOUND", `Thread '${threadId}' not found.`);
      }

      const upd = this.db
        .prepare(
          `UPDATE deliveries
           SET state = 'acked',
               next_attempt_at = NULL,
               last_error = NULL,
               acked_at = COALESCE(acked_at, ?),
               acked_by_conversation_id = COALESCE(acked_by_conversation_id, ?),
               ack_note = COALESCE(ack_note, 'Marked read by owner'),
               updated_at = ?
           WHERE message_id IN (SELECT id FROM messages WHERE thread_id = ?)
             AND state IN ('pending', 'dispatched')`,
        )
        .run(now, actor, now, threadId);

      const heldRow = this.db
        .prepare(
          `SELECT COUNT(*) AS c
           FROM messages m
           JOIN deliveries d ON d.message_id = m.id
           WHERE m.thread_id = ? AND d.state = 'held_owner'`,
        )
        .get(threadId) as { c: number };

      return {
        thread_id: threadId,
        marked_read_count: Number(upd.changes ?? 0),
        remaining_held_count: heldRow.c,
      };
    });

    if (res.marked_read_count > 0) {
      this.audit.log("thread_marked_read", {
        thread_id: threadId,
        actor,
        marked_read_count: res.marked_read_count,
        remaining_held_count: res.remaining_held_count,
      });
    }
    return res;
  }

  /**
   * Silently closes a thread as the human owner without waking or notifying any agent:
   * - Settles any remaining pending/dispatched deliveries on the thread as acked
   * - Appends an immutable `status: "CLOSED"` owner closure record pre-marked `acked`
   *   so neither Push Router nor lifecycle hooks ever deliver or inject it
   * - Optionally archives the thread out of the active Inbox
   */
  closeThreadSilently(
    threadId: string,
    options?: { closed_by?: string; note?: string; archive?: boolean },
  ): {
    thread: ThreadRecord;
    message: MessageWithDelivery;
    settled_pending_count: number;
  } {
    const closedBy = options?.closed_by?.trim() || "owner-ui";
    const note =
      options?.note?.trim() ||
      "Thread closed silently by owner (no agent notification).";
    const archive = Boolean(options?.archive);
    const now = new Date().toISOString();

    const result = withImmediateTransaction(this.db, () => {
      const thread = this.db
        .prepare("SELECT * FROM threads WHERE thread_id = ?")
        .get(threadId) as unknown as ThreadRecord | undefined;
      if (!thread) {
        throw new BusError("THREAD_NOT_FOUND", `Thread '${threadId}' not found.`);
      }

      const heldRow = this.db
        .prepare(
          `SELECT COUNT(*) AS c
           FROM messages m
           JOIN deliveries d ON d.message_id = m.id
           WHERE m.thread_id = ? AND d.state = 'held_owner'`,
        )
        .get(threadId) as { c: number };
      if (heldRow.c > 0) {
        throw new BusError(
          "THREAD_HAS_HELD_MESSAGES",
          `Thread '${threadId}' has ${heldRow.c} held message(s); approve or dismiss them before closing.`,
        );
      }

      // Settle any pending/dispatched deliveries on this thread so Push Router & hooks stay silent
      const settled = this.db
        .prepare(
          `UPDATE deliveries
           SET state = 'acked',
               next_attempt_at = NULL,
               last_error = NULL,
               acked_at = COALESCE(acked_at, ?),
               acked_by_conversation_id = COALESCE(acked_by_conversation_id, ?),
               ack_note = COALESCE(ack_note, 'Thread closed silently by owner'),
               updated_at = ?
           WHERE message_id IN (SELECT id FROM messages WHERE thread_id = ?)
             AND state IN ('pending', 'dispatched')`,
        )
        .run(now, closedBy, now, threadId);
      const settledPendingCount = Number(settled.changes ?? 0);

      const latestRow = this.db
        .prepare(
          `SELECT id, from_project, to_project, topic
           FROM messages
           WHERE thread_id = ?
           ORDER BY seq DESC
           LIMIT 1`,
        )
        .get(threadId) as
        | { id: string; from_project: string; to_project: string; topic: string }
        | undefined;

      const toProject =
        latestRow && latestRow.from_project !== "owner"
          ? latestRow.from_project
          : latestRow?.to_project || thread.created_by_project || "owner";
      const topic = latestRow?.topic || thread.topic;
      const refId = latestRow?.id ?? null;

      const nextSeqRow = this.db
        .prepare("SELECT COALESCE(MAX(seq), 0) + 1 AS next_seq FROM messages")
        .get() as { next_seq: number };
      const seq = nextSeqRow.next_seq;
      const msgId = `MSG-${String(seq).padStart(4, "0")}`;

      this.db
        .prepare(
          `INSERT INTO messages (
            seq, id, thread_id, ref_id, from_project, from_conversation_id,
            to_project, to_conversation_id, to_role, topic, status, body, hop_count, created_at
          ) VALUES (?, ?, ?, ?, 'owner', ?, ?, NULL, NULL, ?, 'CLOSED', ?, 0, ?)`,
        )
        .run(seq, msgId, threadId, refId, closedBy, toProject, topic, note, now);

      const deliveryId = `DLV-${randomUUID().slice(0, 8)}`;
      const idempotencyKey = `${msgId}:${toProject}:silent-close`;
      this.db
        .prepare(
          `INSERT INTO deliveries (
            id, message_id, to_project, target_conversation_id, to_role,
            requested_mode, effective_mode, state, hold_reason, idempotency_key,
            attempts, next_attempt_at, deliver_after, notify_on_ack, cancelled_at,
            dispatched_at, acked_at, acked_by_conversation_id,
            ack_note, approved_at, approved_by, last_error, created_at, updated_at
          ) VALUES (?, ?, ?, NULL, NULL, 'passive', 'passive', 'acked', NULL, ?, 0, NULL, NULL, 0, NULL, NULL, ?, ?, 'silent-owner-close', NULL, NULL, NULL, ?, ?)`,
        )
        .run(deliveryId, msgId, toProject, idempotencyKey, now, closedBy, now, now);

      this.db
        .prepare(
          `UPDATE threads
           SET hop_count = 0,
               archived_at = CASE WHEN ? = 1 THEN COALESCE(archived_at, ?) ELSE archived_at END,
               updated_at = ?
           WHERE thread_id = ?`,
        )
        .run(archive ? 1 : 0, now, now, threadId);

      const updatedThread = this.db
        .prepare("SELECT * FROM threads WHERE thread_id = ?")
        .get(threadId) as unknown as ThreadRecord;
      const insertedMsg = this.db
        .prepare(`${JOINED_SELECT} WHERE m.id = ?`)
        .get(msgId) as unknown as JoinedMessageRow;

      return {
        thread: updatedThread,
        message: mapJoinedRow(insertedMsg),
        settled_pending_count: settledPendingCount,
      };
    });

    this.audit.log("thread_closed_silently", {
      thread_id: threadId,
      message_id: result.message.message.id,
      closed_by: closedBy,
      archived: archive,
      settled_pending_count: result.settled_pending_count,
    });

    return result;
  }

  getStorageStats(): StorageStats {
    const safeSize = (p: string): number => {
      try {
        return existsSync(p) ? statSync(p).size : 0;
      } catch {
        return 0;
      }
    };

    const threadCounts = this.db
      .prepare(
        `SELECT COUNT(*) AS total,
                SUM(CASE WHEN archived_at IS NULL THEN 1 ELSE 0 END) AS active,
                SUM(CASE WHEN archived_at IS NOT NULL THEN 1 ELSE 0 END) AS archived
         FROM threads`,
      )
      .get() as { total: number; active: number | null; archived: number | null };

    const msgCount = this.db
      .prepare("SELECT COUNT(*) AS c FROM messages")
      .get() as { c: number };

    const sessCounts = this.db
      .prepare(
        `SELECT SUM(CASE WHEN is_subagent = 0 AND is_archived = 0 THEN 1 ELSE 0 END) AS active,
                SUM(CASE WHEN is_subagent = 1 OR is_archived = 1 THEN 1 ELSE 0 END) AS hidden
         FROM sessions`,
      )
      .get() as { active: number | null; hidden: number | null };

    return {
      db_size_bytes: safeSize(this.paths.dbPath),
      wal_size_bytes: safeSize(`${this.paths.dbPath}-wal`),
      total_threads: threadCounts.total ?? 0,
      active_threads: threadCounts.active ?? 0,
      archived_threads: threadCounts.archived ?? 0,
      total_messages: msgCount.c ?? 0,
      active_sessions: sessCounts.active ?? 0,
      hidden_subagent_sessions: sessCounts.hidden ?? 0,
    };
  }

  updateRetentionConfig(partial: Partial<RetentionConfig>): AppConfig {
    const cfg = this.getConfig();
    const next: RetentionConfig = { ...cfg.retention };

    if (partial.archive_after_days !== undefined) {
      if (!Number.isInteger(partial.archive_after_days) || partial.archive_after_days < 0) {
        throw new BusError("INVALID_INPUT", "archive_after_days must be a non-negative integer.");
      }
      next.archive_after_days = partial.archive_after_days;
    }
    if (partial.purge_after_days !== undefined) {
      if (!Number.isInteger(partial.purge_after_days) || partial.purge_after_days < 0) {
        throw new BusError("INVALID_INPUT", "purge_after_days must be a non-negative integer.");
      }
      next.purge_after_days = partial.purge_after_days;
    }
    if (partial.prune_stale_sessions_after_days !== undefined) {
      if (
        !Number.isInteger(partial.prune_stale_sessions_after_days) ||
        partial.prune_stale_sessions_after_days < 0
      ) {
        throw new BusError(
          "INVALID_INPUT",
          "prune_stale_sessions_after_days must be a non-negative integer.",
        );
      }
      next.prune_stale_sessions_after_days = partial.prune_stale_sessions_after_days;
    }
    if (typeof partial.auto_run_in_router === "boolean") {
      next.auto_run_in_router = partial.auto_run_in_router;
    }
    if (typeof partial.export_markdown_before_purge === "boolean") {
      next.export_markdown_before_purge = partial.export_markdown_before_purge;
    }

    cfg.retention = next;
    writeFileSync(this.paths.configPath, `${JSON.stringify(cfg, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    this.audit.log("retention_config_updated", { ...next });
    return cfg;
  }

  /**
   * Owner-controlled two-stage retention maintenance:
   * 1. Archive fully-acked threads older than archive_after_days.
   * 2. Export (optional) and purge archived fully-acked threads older than purge_after_days.
   * 3. Prune stale hidden subagent / archived session rows older than prune_stale_sessions_after_days.
   * 4. Reclaim WAL/DB space on disk when rows were purged.
   */
  runRetentionMaintenance(options?: {
    dry_run?: boolean;
    now_iso?: string;
    archive_after_days?: number;
    purge_after_days?: number;
    prune_stale_sessions_after_days?: number;
  }): RetentionResult {
    const cfg = this.getConfig();
    const dryRun = Boolean(options?.dry_run);
    const nowMs = options?.now_iso ? Date.parse(options.now_iso) : Date.now();
    const nowIso = new Date(nowMs).toISOString();

    const archiveDays =
      options?.archive_after_days ?? cfg.retention.archive_after_days;
    const purgeDays =
      options?.purge_after_days ?? cfg.retention.purge_after_days;
    const pruneSessionDays =
      options?.prune_stale_sessions_after_days ??
      cfg.retention.prune_stale_sessions_after_days;

    const result: RetentionResult = {
      dry_run: dryRun,
      archived_thread_ids: [],
      purged_thread_ids: [],
      purged_messages_count: 0,
      exported_before_purge_count: 0,
      pruned_sessions_count: 0,
      reclaimed_wal: false,
    };

    // Stage 1: Archive fully-acked threads older than archiveDays
    if (archiveDays > 0) {
      const archiveCutoff = new Date(nowMs - archiveDays * 86_400_000).toISOString();
      const archivable = this.db
        .prepare(
          `SELECT t.thread_id
           FROM threads t
           WHERE t.archived_at IS NULL
             AND t.updated_at <= ?
             AND NOT EXISTS (
               SELECT 1
               FROM messages m
               JOIN deliveries d ON d.message_id = m.id
               WHERE m.thread_id = t.thread_id
                 AND d.state != 'acked'
             )
           ORDER BY t.updated_at ASC`,
        )
        .all(archiveCutoff) as Array<{ thread_id: string }>;

      result.archived_thread_ids = archivable.map((r) => r.thread_id);

      if (!dryRun && result.archived_thread_ids.length > 0) {
        withImmediateTransaction(this.db, () => {
          const stmt = this.db.prepare(
            "UPDATE threads SET archived_at = ? WHERE thread_id = ? AND archived_at IS NULL",
          );
          for (const tid of result.archived_thread_ids) {
            stmt.run(nowIso, tid);
          }
        });
      }
    }

    // Stage 2: Purge archived, fully-acked threads whose archived_at <= purgeCutoff
    if (purgeDays > 0) {
      const purgeCutoff = new Date(nowMs - purgeDays * 86_400_000).toISOString();
      const purgeable = this.db
        .prepare(
          `SELECT t.thread_id
           FROM threads t
           WHERE t.archived_at IS NOT NULL
             AND t.archived_at <= ?
             AND NOT EXISTS (
               SELECT 1
               FROM messages m
               JOIN deliveries d ON d.message_id = m.id
               WHERE m.thread_id = t.thread_id
                 AND d.state != 'acked'
             )
           ORDER BY t.archived_at ASC`,
        )
        .all(purgeCutoff) as Array<{ thread_id: string }>;

      result.purged_thread_ids = purgeable.map((r) => r.thread_id);

      if (result.purged_thread_ids.length > 0) {
        // Count messages and optionally export un-mirrored messages before deletion
        const archiveExportRoot =
          cfg.mirror.root_dir ?? join(this.paths.homeDir, "archive");
        for (const tid of result.purged_thread_ids) {
          const rows = this.db
            .prepare(`${JOINED_SELECT} WHERE m.thread_id = ? ORDER BY m.seq ASC`)
            .all(tid) as unknown as JoinedMessageRow[];
          result.purged_messages_count += rows.length;

          if (!dryRun && cfg.retention.export_markdown_before_purge) {
            for (const row of rows) {
              if (!row.mr_file_path) {
                const mapped = mapJoinedRow(row);
                writeAppendOnlyMarkdown(mapped.message, cfg, {
                  rootDir: archiveExportRoot,
                  channel: "purged-archive",
                });
                result.exported_before_purge_count++;
              }
            }
          }
        }

        if (!dryRun) {
          withImmediateTransaction(this.db, () => {
            this.db.prepare("UPDATE retention_purge_guard SET active = 1 WHERE id = 1").run();
            try {
              const delReceipts = this.db.prepare(
                "DELETE FROM injection_receipts WHERE message_id IN (SELECT id FROM messages WHERE thread_id = ?)",
              );
              const delMirrors = this.db.prepare(
                "DELETE FROM mirror_records WHERE message_id IN (SELECT id FROM messages WHERE thread_id = ?)",
              );
              const delDeliveries = this.db.prepare(
                "DELETE FROM deliveries WHERE message_id IN (SELECT id FROM messages WHERE thread_id = ?)",
              );
              const delMessages = this.db.prepare(
                "DELETE FROM messages WHERE thread_id = ?",
              );
              const delThread = this.db.prepare(
                "DELETE FROM threads WHERE thread_id = ?",
              );

              for (const tid of result.purged_thread_ids) {
                delReceipts.run(tid);
                delMirrors.run(tid);
                delDeliveries.run(tid);
                delMessages.run(tid);
                delThread.run(tid);
              }
            } finally {
              this.db.prepare("UPDATE retention_purge_guard SET active = 0 WHERE id = 1").run();
            }
          });
        }
      }
    }

    // Stage 3: Prune stale hidden subagent / archived session rows
    if (pruneSessionDays > 0) {
      const sessCutoff = new Date(nowMs - pruneSessionDays * 86_400_000).toISOString();
      const staleCountRow = this.db
        .prepare(
          `SELECT COUNT(*) AS c FROM sessions
           WHERE (is_subagent = 1 OR is_archived = 1) AND last_seen_at <= ?`,
        )
        .get(sessCutoff) as { c: number };
      result.pruned_sessions_count = staleCountRow.c ?? 0;

      if (!dryRun && result.pruned_sessions_count > 0) {
        withImmediateTransaction(this.db, () => {
          this.db
            .prepare(
              `DELETE FROM sessions
               WHERE (is_subagent = 1 OR is_archived = 1) AND last_seen_at <= ?`,
            )
            .run(sessCutoff);
        });
      }
    }

    // Stage 4: Reclaim WAL & DB space on disk
    if (
      !dryRun &&
      (result.purged_messages_count > 0 || result.pruned_sessions_count > 0)
    ) {
      try {
        this.db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
        if (result.purged_messages_count > 0) {
          this.db.exec("VACUUM;");
        }
        result.reclaimed_wal = true;
      } catch {
        // Non-fatal if another reader holds a brief WAL lock
      }
    }

    if (
      !dryRun &&
      (result.archived_thread_ids.length > 0 ||
        result.purged_thread_ids.length > 0 ||
        result.pruned_sessions_count > 0)
    ) {
      this.audit.log("retention_maintenance_completed", {
        archived_threads: result.archived_thread_ids.length,
        purged_threads: result.purged_thread_ids.length,
        purged_messages: result.purged_messages_count,
        exported_before_purge: result.exported_before_purge_count,
        pruned_sessions: result.pruned_sessions_count,
      });
    }

    return result;
  }

  /**
   * Compute full workflow analytics (volumes, time-series, pairwise flow matrix,
   * lifecycle latency decomposition, governance, push reliability, and thread
   * performance) over the requested date range and optional project filter.
   */
  getAnalytics(query: AnalyticsQuery = {}): AnalyticsReport {
    return computeAnalyticsReport(this.db, this.paths.auditLogPath, query);
  }

  /**
   * Export the analytics report for the requested period as CSV or JSON under
   * `<homeDir>/exports/` and return both the written file path and content.
   */
  exportAnalytics(
    query: AnalyticsQuery,
    format: "csv" | "json",
  ): AnalyticsExportResult {
    const report = this.getAnalytics(query);
    const exportsDir = join(this.paths.homeDir, "exports");
    mkdirSync(exportsDir, { recursive: true, mode: 0o700 });

    const stamp = new Date()
      .toISOString()
      .replace(/[:.]/g, "-")
      .replace("T", "_")
      .slice(0, 19);
    const projSlug = (report.filters.project ?? "all")
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, "-");
    const filename = `analytics-${projSlug}-${stamp}.${format}`;
    const filePath = join(exportsDir, filename);

    const content =
      format === "csv"
        ? formatAnalyticsCsv(report)
        : `${JSON.stringify(report, null, 2)}\n`;

    writeFileSync(filePath, content, { encoding: "utf8", mode: 0o600 });

    return {
      file_path: filePath,
      filename,
      format,
      bytes: Buffer.byteLength(content, "utf8"),
      content,
    };
  }
}

function buildCompactPreview(body: string, maxChars = 280): string {
  const normalized = body.trim();
  if (normalized.length <= maxChars) {
    return normalized;
  }
  const lines = normalized.split(/\r?\n/);
  const headings = lines
    .filter((l) => /^#{1,4}\s+\S/.test(l.trim()))
    .slice(0, 3)
    .map((l) => l.trim().replace(/^#+\s+/, ""));
  const collapsed = normalized.replace(/\s+/g, " ");
  const prefix = headings.length > 0 ? `[Sections: ${headings.join(" | ")}] ` : "";
  const budget = Math.max(80, maxChars - prefix.length);
  const excerpt =
    collapsed.length > budget
      ? `${collapsed.slice(0, budget - 1).trimEnd()}…`
      : collapsed;
  return `${prefix}${excerpt}`;
}

function buildSafeFts5Query(raw: string): string | null {
  const tokens = raw
    .trim()
    .split(/\s+/)
    .map((t) => t.replace(/"/g, "").trim())
    .filter((t) => t.length > 0);
  if (tokens.length === 0) {
    return null;
  }
  return tokens.map((t) => `"${t}"`).join(" ");
}

function buildLikeExcerpt(body: string, term: string, maxChars = 180): string {
  const collapsed = body.replace(/\s+/g, " ").trim();
  if (collapsed.length <= maxChars) {
    return collapsed;
  }
  const idx = collapsed.toLowerCase().indexOf(term.toLowerCase());
  if (idx === -1) {
    return `${collapsed.slice(0, maxChars - 1).trimEnd()}…`;
  }
  const half = Math.floor(maxChars / 2);
  const start = Math.max(0, idx - half);
  const end = Math.min(collapsed.length, start + maxChars);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < collapsed.length ? "…" : "";
  return `${prefix}${collapsed.slice(start, end).trim()}${suffix}`;
}
