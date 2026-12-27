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
  allow_push?: boolean;
  allow_spawn_conversation?: boolean;
  project_id?: string;
  default_channel?: string;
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
}

export interface AppConfig {
  default_delivery_mode: EffectiveDeliveryMode;
  max_hops: number;
  inline_body_limit_bytes: number;
  inline_batch_limit_bytes: number;
  projects: Record<string, ProjectConfig>;
  mirror: MirrorConfig;
  router: RouterConfig;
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

export interface PolicyConfig {
  max_body_bytes?: number;
  blocked_patterns?: BlockedPatternRule[];
  blocked_literals?: Array<string | { id?: string; category?: string; value: string; case_sensitive?: boolean; reason?: string }>;
  blocked_path_prefixes?: Array<string | { id?: string; category?: string; prefix: string; reason?: string }>;
  blocked_routes?: RouteRule[];
  allowed_routes?: RouteRule[];
}

export interface PolicyViolation {
  rule_id: string;
  category: string;
  reason: string;
}

export interface PolicyResult {
  allowed: boolean;
  violations: PolicyViolation[];
}

export interface SessionRecord {
  conversation_id: string;
  project_alias: string;
  workspace_paths: string[];
  cwd: string;
  model_name: string | null;
  role: string | null;
  topics: string[];
  accept_incoming: boolean;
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
  created_at: string;
  updated_at: string;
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
}

export interface AuditEvent {
  timestamp: string;
  event: string;
  [key: string]: unknown;
}
