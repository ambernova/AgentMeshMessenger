export const MESSAGE_STATUSES = [
  "OPEN",
  "PROPOSED",
  "AGREED",
  "NEEDS-OWNER",
  "CLOSED",
] as const;

export type MessageStatus = (typeof MESSAGE_STATUSES)[number];

export const DELIVERY_MODES = ["auto", "passive", "push"] as const;
export type DeliveryMode = (typeof DELIVERY_MODES)[number];
export type EffectiveDeliveryMode = "passive" | "push";

export const EXTERNAL_PUSH_MODES = ["passive", "notify", "wake"] as const;
export type ExternalPushMode = (typeof EXTERNAL_PUSH_MODES)[number];

export const CLAUDE_WAKE_MODES = ["bg", "print"] as const;
export type ClaudeWakeMode = (typeof CLAUDE_WAKE_MODES)[number];

export const CLAUDE_PERMISSION_MODES = [
  "acceptEdits",
  "auto",
  "plan",
  "manual",
  "dontAsk",
] as const;
export type ClaudePermissionMode = (typeof CLAUDE_PERMISSION_MODES)[number];

export const DELIVERY_STATES = [
  "pending",
  "held_owner",
  "dispatched",
  "acked",
  "failed",
] as const;
export type DeliveryState = (typeof DELIVERY_STATES)[number];

export interface ProjectConfig {
  paths: string[];
  delivery_mode?: EffectiveDeliveryMode;
  external_push_mode?: ExternalPushMode;
  /** Optional per-project max_hops override for threads involving this project (1..200). */
  max_hops?: number;
  allow_push?: boolean;
  allow_spawn_conversation?: boolean;
  project_id?: string;
  default_channel?: string;
  default_role?: string;
  group?: string;
}

export interface MirrorConfig {
  enabled: boolean;
  root_dir?: string;
  default_channel?: string;
  channel_map?: Record<string, string>;
  filename_template?: string;
}

export interface RouterConfig {
  poll_interval_ms: number;
  backoff_seconds: number[];
  max_attempts: number;
  as_user: boolean;
  spawn_model: string;
  /** Default push handling for external sessions (Claude Code, Codex, Cursor): passive | notify | wake */
  external_push_mode: ExternalPushMode;
  /** Fire a one-time OS notification whenever a message is held for owner approval */
  notify_on_held: boolean;
  /** Fire an OS notification when an external session is woken or falls back to notify */
  notify_on_external_wake: boolean;
  /** Play a Tier-1 notification sound on owner gates & delivery failures (silent for routine wakes) */
  notify_sound: boolean;
  /** Gently re-nudge once if a held approval remains unreviewed after N minutes (0 = disabled) */
  notify_renudge_minutes: number;
  /** Loopback port for the Push Router's persistent standalone UI & tray status server (0 = disabled) */
  ui_port: number;
  /** How to wake Claude Code sessions: 'bg' (claude --bg --resume) or 'print' (claude -p --resume) */
  claude_wake_mode: ClaudeWakeMode;
  /** Permission mode passed when claude_wake_mode === 'print' (never bypasses permissions) */
  claude_permission_mode: ClaudePermissionMode;
  /** Seconds before a hook-reported RUN_STATE_RUNNING on an external session is considered stale */
  external_busy_stale_seconds: number;
}

export interface RetentionConfig {
  /** Archive completed (fully acked) threads older than N days (0 = disabled). */
  archive_after_days: number;
  /** Purge archived threads older than N days (0 = disabled). */
  purge_after_days: number;
  /** Automatically run retention maintenance periodically inside the Push Router sidecar. */
  auto_run_in_router: boolean;
  /** Export un-mirrored messages to append-only Markdown before purging from SQLite. */
  export_markdown_before_purge: boolean;
  /** Remove hidden subagent / archived session rows older than N days (0 = disabled). */
  prune_stale_sessions_after_days: number;
}

export interface AppConfig {
  default_delivery_mode: EffectiveDeliveryMode;
  max_hops: number;
  /** Sliding burst window in minutes for loop detection (0 = classic total counter without time decay). */
  hop_window_minutes: number;
  inline_body_limit_bytes: number;
  inline_batch_limit_bytes: number;
  projects: Record<string, ProjectConfig>;
  mirror: MirrorConfig;
  router: RouterConfig;
  retention: RetentionConfig;
}

export interface BlockedPatternRule {
  id: string;
  category: string;
  pattern: string;
  flags?: string;
  reason?: string;
}

export interface RouteRule {
  from: string;
  to: string;
  reason?: string;
}

export type RoutePolicyAction = "allow" | "ask" | "deny";

export interface RoutePolicyRule {
  from: string;
  to: string;
  action: RoutePolicyAction;
  reason?: string;
}

export interface PolicyConfig {
  max_body_bytes?: number;
  blocked_patterns?: BlockedPatternRule[];
  blocked_literals?: Array<string | { id?: string; category?: string; value: string; case_sensitive?: boolean; reason?: string }>;
  blocked_path_prefixes?: Array<string | { id?: string; category?: string; prefix: string; reason?: string }>;
  blocked_routes?: RouteRule[];
  ask_routes?: RouteRule[];
  allowed_routes?: RouteRule[];
  route_policies?: RoutePolicyRule[];
}

export interface PolicyViolation {
  rule_id: string;
  category: string;
  reason: string;
}

export interface PolicyResult {
  allowed: boolean;
  requires_owner_approval: boolean;
  ask_reason: string | null;
  violations: PolicyViolation[];
}

export interface SessionRecord {
  conversation_id: string;
  project_alias: string;
  client_type: string;
  workspace_paths: string[];
  cwd: string;
  model_name: string | null;
  role: string | null;
  topics: string[];
  accept_incoming: boolean;
  is_subagent: boolean;
  parent_conversation_id: string | null;
  is_archived: boolean;
  title: string | null;
  live_run_state: string | null;
  live_state_updated_at: string | null;
  live_turn_id?: string | null;
  identity_injected_at: string | null;
  started_at: string;
  last_seen_at: string;
}

export interface ThreadRecord {
  thread_id: string;
  topic: string;
  created_by_project: string;
  hop_count: number;
  max_hops: number;
  archived_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface StorageStats {
  db_size_bytes: number;
  wal_size_bytes: number;
  total_threads: number;
  active_threads: number;
  archived_threads: number;
  total_messages: number;
  active_sessions: number;
  hidden_subagent_sessions: number;
}

export interface RetentionResult {
  dry_run: boolean;
  archived_thread_ids: string[];
  purged_thread_ids: string[];
  purged_messages_count: number;
  exported_before_purge_count: number;
  pruned_sessions_count: number;
  reclaimed_wal: boolean;
}

export interface MessageRecord {
  seq: number;
  id: string;
  thread_id: string;
  ref_id: string | null;
  from_project: string;
  from_conversation_id: string;
  to_project: string;
  to_conversation_id: string | null;
  to_role: string | null;
  topic: string;
  status: MessageStatus;
  body: string;
  hop_count: number;
  created_at: string;
}

export interface DeliveryRecord {
  id: string;
  message_id: string;
  to_project: string;
  target_conversation_id: string | null;
  to_role: string | null;
  requested_mode: DeliveryMode;
  effective_mode: EffectiveDeliveryMode;
  state: DeliveryState;
  hold_reason: string | null;
  idempotency_key: string;
  attempts: number;
  next_attempt_at: string | null;
  deliver_after: string | null;
  notify_on_ack: boolean;
  cancelled_at: string | null;
  dispatched_at: string | null;
  acked_at: string | null;
  acked_by_conversation_id: string | null;
  ack_note: string | null;
  approved_at: string | null;
  approved_by: string | null;
  last_error: string | null;
  created_at: string;
  updated_at: string;
}

export interface ProjectDirectoryEntry {
  alias: string;
  configured: boolean;
  group: string | null;
  paths: string[];
  project_id: string | null;
  delivery_mode: EffectiveDeliveryMode;
  allow_push: boolean;
  allow_spawn_conversation: boolean;
  default_role: string | null;
  active_sessions_count: number;
  roles: string[];
  unread_count: number;
  held_count: number;
  last_seen_at: string | null;
}

export interface DeliveryStatusRecord {
  message_id: string;
  thread_id: string;
  from_project: string;
  to_project: string;
  topic: string;
  status: MessageStatus;
  hop_count: number;
  delivery_state: DeliveryState;
  effective_mode: EffectiveDeliveryMode;
  hold_reason: string | null;
  target_conversation_id: string | null;
  to_role: string | null;
  attempts: number;
  next_attempt_at: string | null;
  deliver_after: string | null;
  notify_on_ack: boolean;
  cancelled_at: string | null;
  dispatched_at: string | null;
  acked_at: string | null;
  acked_by_conversation_id: string | null;
  ack_note: string | null;
  approved_at: string | null;
  approved_by: string | null;
  last_error: string | null;
  created_at: string;
  updated_at: string;
}

export interface MessageWithDelivery {
  message: MessageRecord;
  delivery: DeliveryRecord;
  mirror_path: string | null;
  from_client_type?: string | null;
  from_session_title?: string | null;
  to_client_type?: string | null;
  to_session_title?: string | null;
}

export interface AuditEvent {
  timestamp: string;
  event: string;
  [key: string]: unknown;
}

export interface AnalyticsQuery {
  since?: string;
  until?: string;
  project?: string;
  include_archived?: boolean;
  tz_offset_minutes?: number;
}

export interface LatencySummary {
  count: number;
  mean_ms: number | null;
  median_ms: number | null;
  p95_ms: number | null;
  min_ms: number | null;
  max_ms: number | null;
}

export interface ProjectVolumeStat {
  project: string;
  sent: number;
  received: number;
  total: number;
  acked_received: number;
  pending_received: number;
  held_received: number;
}

export interface TimeBucketStat {
  bucket_key: string;
  label: string;
  total: number;
  by_status: Record<MessageStatus, number>;
}

export interface PairwiseFlowCell {
  from_project: string;
  to_project: string;
  message_count: number;
  thread_count: number;
  agreed_thread_count: number;
  completion_rate: number | null;
}

export interface ProjectLatencyStat {
  project: string;
  message_count: number;
  owner_wait_mean_ms: number | null;
  queue_wait_mean_ms: number | null;
  agent_work_mean_ms: number | null;
  end_to_end_ack: LatencySummary;
  reply_turnaround: LatencySummary;
}

export interface ThreadPerformanceRow {
  thread_id: string;
  topic: string;
  created_by_project: string;
  participants: string[];
  message_count: number;
  hop_count: number;
  max_hops: number;
  latest_status: MessageStatus;
  completed: boolean;
  had_owner_gate: boolean;
  archived: boolean;
  created_at: string;
  completed_at: string | null;
  duration_ms: number | null;
}

export interface AnalyticsReport {
  generated_at: string;
  filters: {
    since: string | null;
    until: string | null;
    project: string | null;
    include_archived: boolean;
  };
  kpis: {
    total_messages: number;
    total_threads: number;
    active_threads: number;
    completed_threads: number;
    archived_threads: number;
    completion_rate: number | null;
    autonomy_rate: number | null;
    ack_latency: LatencySummary;
    thread_completion_time: LatencySummary;
    owner_approval_wait: LatencySummary;
    reply_turnaround: LatencySummary;
    avg_hops_to_resolution: number | null;
    total_held_events: number;
  };
  project_volumes: ProjectVolumeStat[];
  volume_over_time: {
    granularity: "hour" | "day";
    buckets: TimeBucketStat[];
  };
  flow_matrix: {
    projects: string[];
    cells: PairwiseFlowCell[];
  };
  latency_by_project: ProjectLatencyStat[];
  hop_distribution: Array<{ bucket: string; count: number }>;
  governance: {
    holds_by_reason: Record<string, number>;
    policy_blocks: number;
    route_denies: number;
    owner_approvals: number;
    owner_dismissals: number;
    undo_cancellations: number;
  };
  reliability: {
    push_count: number;
    passive_count: number;
    dispatched_or_acked_push: number;
    first_attempt_push: number;
    retried_push: number;
    failed_count: number;
    pending_push: number;
    first_attempt_rate: number | null;
  };
  slowest_threads: ThreadPerformanceRow[];
}

export interface AnalyticsExportResult {
  file_path: string;
  filename: string;
  format: "csv" | "json";
  bytes: number;
  content: string;
}

export interface SearchMessagesQuery {
  query: string;
  project?: string;
  from_project?: string;
  to_project?: string;
  status?: MessageStatus;
  since?: string;
  until?: string;
  include_archived?: boolean;
  limit?: number;
  caller_conversation_id?: string;
  /** Only true for human owner CLI / app-only UI; agents never search held bodies */
  is_owner?: boolean;
}

export interface SearchResultItem {
  message_id: string;
  thread_id: string;
  topic: string;
  from_project: string;
  to_project: string;
  from_client_type?: string | null;
  from_session_title?: string | null;
  to_client_type?: string | null;
  to_session_title?: string | null;
  status: MessageStatus;
  delivery_state: DeliveryState;
  hold_reason: string | null;
  hop_count: number;
  created_at: string;
  archived_at: string | null;
  snippet: string;
  rank: number | null;
}

export interface SearchMessagesResult {
  query: string;
  engine: "fts5" | "like";
  count: number;
  results: SearchResultItem[];
}

export interface ThreadTimelineEntry {
  id: string;
  from_project: string;
  to_project: string;
  status: MessageStatus;
  hop_count: number;
  created_at: string;
  redacted_held?: boolean;
}
