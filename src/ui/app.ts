import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps/app-with-deps";
import { z } from "zod";
import type { AnalyticsExportResult, AnalyticsReport } from "../core/types.js";
import {
  renderAnalyticsTab,
  type AnalyticsDatePreset,
  type AnalyticsThreadSort,
} from "./analytics-view.js";

interface ThreadSummary {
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
  latest_status: string;
  latest_delivery_state: string;
  latest_preview: string;
  participants: string[];
}

interface MessageRecord {
  id: string;
  thread_id: string;
  ref_id: string | null;
  from_project: string;
  from_conversation_id: string;
  to_project: string;
  topic: string;
  status: string;
  body: string;
  hop_count: number;
  created_at: string;
}

interface DeliveryRecord {
  state: string;
  effective_mode: string;
  hold_reason: string | null;
  deliver_after: string | null;
  cancelled_at: string | null;
  acked_at: string | null;
  acked_by_conversation_id: string | null;
  ack_note: string | null;
  approved_at: string | null;
  approved_by: string | null;
  dispatched_at: string | null;
  last_error: string | null;
}

interface MessageWithDelivery {
  message: MessageRecord;
  delivery: DeliveryRecord;
  mirror_path: string | null;
  from_client_type?: string | null;
  from_session_title?: string | null;
  to_client_type?: string | null;
  to_session_title?: string | null;
}

interface SessionWithState {
  conversation_id: string;
  project_alias: string;
  client_type?: string;
  cwd?: string;
  title: string | null;
  role: string | null;
  topics: string[];
  accept_incoming: boolean;
  last_seen_at: string;
  run_state: string;
}

interface ProjectSummary {
  alias: string;
  group: string | null;
  default_role: string | null;
  delivery_mode: string;
  external_push_mode?: "passive" | "notify" | "wake" | null;
  max_hops?: number | null;
  allow_push: boolean;
  allow_spawn_conversation: boolean;
}

interface BusCoreConfig {
  default_delivery_mode: "passive" | "push";
  max_hops: number;
  hop_window_minutes?: number;
  inline_body_limit_bytes: number;
  inline_batch_limit_bytes: number;
}

interface MirrorSettings {
  enabled: boolean;
  root_dir?: string;
  default_channel: string;
  filename_template: string;
}

interface RouterExternalConfig {
  poll_interval_ms?: number;
  backoff_seconds?: number[];
  max_attempts?: number;
  as_user?: boolean;
  spawn_model?: string;
  external_busy_stale_seconds?: number;
  external_push_mode: "passive" | "notify" | "wake";
  notify_on_held: boolean;
  notify_on_external_wake: boolean;
  notify_sound?: boolean;
  notify_renudge_minutes?: number;
  ui_port?: number;
  claude_wake_mode: "bg" | "print";
  claude_permission_mode: string;
}

interface AuditEvent {
  timestamp: string;
  event: string;
  [key: string]: unknown;
}

interface RoutePolicyRule {
  from: string;
  to: string;
  action: "allow" | "ask" | "deny";
  reason?: string;
}

interface RetentionConfig {
  archive_after_days: number;
  purge_after_days: number;
  auto_run_in_router: boolean;
  export_markdown_before_purge: boolean;
  prune_stale_sessions_after_days: number;
}

interface StorageStats {
  db_size_bytes: number;
  wal_size_bytes: number;
  total_threads: number;
  active_threads: number;
  archived_threads: number;
  total_messages: number;
  active_sessions: number;
  hidden_subagent_sessions: number;
}

interface RetentionResult {
  dry_run: boolean;
  archived_thread_ids: string[];
  purged_thread_ids: string[];
  purged_messages_count: number;
  exported_before_purge_count: number;
  pruned_sessions_count: number;
  reclaimed_wal: boolean;
}

interface SnapshotPayload {
  home_dir: string;
  mirror_enabled: boolean;
  bus_config?: BusCoreConfig;
  mirror?: MirrorSettings;
  router?: RouterExternalConfig;
  retention: RetentionConfig;
  storage_stats: StorageStats;
  threads: ThreadSummary[];
  held_messages: MessageWithDelivery[];
  sessions: SessionWithState[];
  projects: ProjectSummary[];
  route_policies: RoutePolicyRule[];
  policy_load_error: string | null;
  recent_audit: AuditEvent[];
}

interface ThreadDetailPayload {
  thread: {
    thread_id: string;
    topic: string;
    hop_count: number;
    max_hops: number;
    archived_at?: string | null;
  };
  messages: MessageWithDelivery[];
}

interface SearchResultItemPayload {
  message_id: string;
  thread_id: string;
  topic: string;
  from_project: string;
  to_project: string;
  from_client_type?: string | null;
  from_session_title?: string | null;
  to_client_type?: string | null;
  to_session_title?: string | null;
  status: string;
  delivery_state: string;
  hold_reason: string | null;
  hop_count: number;
  created_at: string;
  archived_at: string | null;
  snippet: string;
  rank: number | null;
}

interface SearchMessagesPayload {
  query: string;
  engine: "fts5" | "like";
  count: number;
  results: SearchResultItemPayload[];
}

type ActiveTab = "inbox" | "approvals" | "sessions" | "analytics" | "audit";
type StatusFilter = "ALL" | "UNREAD" | "OPEN" | "PROPOSED" | "AGREED" | "NEEDS-OWNER" | "CLOSED" | "ARCHIVED";
type DatePreset = "TODAY" | "THIS_WEEK" | "THIS_MONTH" | "CUSTOM" | "ALL";

const state = {
  tab: "inbox" as ActiveTab,
  projectFilter: "ALL",
  statusFilter: "ALL" as StatusFilter,
  datePreset: "TODAY" as DatePreset,
  customDateFrom: "",
  customDateTo: "",
  searchQuery: "",
  searchLoading: false,
  searchResponse: null as SearchMessagesPayload | null,
  selectedThreadId: null as string | null,
  selectedApprovalMsgId: null as string | null,
  approvalThreadDetail: null as ThreadDetailPayload | null,
  approvalThreadLoading: false,
  expandedApprovalHops: new Set<string>(),
  pendingScrollToHeldApproval: false,
  pendingScrollInboxTop: false,
  snapshot: null as SnapshotPayload | null,
  threadDetail: null as ThreadDetailPayload | null,
  analyticsReport: null as AnalyticsReport | null,
  analyticsLoading: false,
  analyticsDatePreset: "TODAY" as AnalyticsDatePreset,
  analyticsCustomFrom: "",
  analyticsCustomTo: "",
  analyticsProjectFilter: "ALL",
  analyticsIncludeArchived: true,
  analyticsThreadSort: "duration" as AnalyticsThreadSort,
  lastAnalyticsExport: null as { file_path: string; filename: string; format: "csv" | "json" } | null,
  lastRetentionResult: null as RetentionResult | null,
  composeOpen: false,
  threadUnreadOnly: false,
  showStaleSessions: false,
  busy: false,
  canUpdateContext: false,
  seenHeldIdsInitialized: false,
  seenHeldIds: new Set<string>(),
  toast: null as {
    text: string;
    isError?: boolean;
    isWarn?: boolean;
    undoMsgId?: string;
    reviewMsgId?: string;
    reviewThreadId?: string;
  } | null,
};

let toastTimer: number | null = null;
let pollTimer: number | null = null;
let searchDebounceTimer: number | null = null;
let searchSeq = 0;

const standaloneToken =
  document
    .querySelector<HTMLMetaElement>('meta[name="agy-standalone-token"]')
    ?.content?.trim() || null;
const isStandaloneMode = Boolean(standaloneToken);
let standaloneTheme: "light" | "dark" =
  typeof window !== "undefined" &&
  window.matchMedia?.("(prefers-color-scheme: dark)").matches
    ? "dark"
    : "light";

declare const __APP_VERSION__: string | undefined;
declare const __BUILD_COMMIT__: string | undefined;

const APP_VERSION = typeof __APP_VERSION__ === "string" && __APP_VERSION__ ? __APP_VERSION__ : "0.5.1";
const BUILD_COMMIT = typeof __BUILD_COMMIT__ === "string" ? __BUILD_COMMIT__ : "";

const app = new App(
  { name: "agy-messenger-inbox", version: APP_VERSION },
  { availableDisplayModes: ["inline", "fullscreen"] },
);

function playAttentionChime(): void {
  try {
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const now = ctx.currentTime;
    const playTone = (freq: number, startOffset: number, dur: number) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "sine";
      osc.frequency.setValueAtTime(freq, now + startOffset);
      gain.gain.setValueAtTime(0.0001, now + startOffset);
      gain.gain.exponentialRampToValueAtTime(0.06, now + startOffset + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + startOffset + dur);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + startOffset);
      osc.stop(now + startOffset + dur + 0.02);
    };
    playTone(659.25, 0, 0.14);
    playTone(880, 0.12, 0.22);
    window.setTimeout(() => {
      void ctx.close().catch(() => {});
    }, 600);
  } catch {
    // Best-effort audio chime (blocked by autoplay policy until user interacts)
  }
}

function updateDocumentAttentionBadge(heldCount: number, unreadCount: number): void {
  if (!isStandaloneMode || typeof document === "undefined") return;
  if (heldCount > 0) {
    document.title = `(${heldCount}!) Approvals · AgentMeshMessenger`;
  } else if (unreadCount > 0) {
    document.title = `(${unreadCount}) AgentMeshMessenger`;
  } else {
    document.title = "AgentMeshMessenger";
  }

  const badgeDot =
    heldCount > 0
      ? `<circle cx="25" cy="7" r="6" fill="#f59e0b" stroke="#0f1419" stroke-width="2"/>`
      : unreadCount > 0
        ? `<circle cx="25" cy="7" r="5" fill="#38bdf8" stroke="#0f1419" stroke-width="2"/>`
        : "";
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#38bdf8"/><stop offset="55%" stop-color="#6366f1"/><stop offset="100%" stop-color="#a855f7"/></linearGradient></defs><rect width="32" height="32" rx="7" fill="url(#g)"/><text x="16" y="21" text-anchor="middle" fill="#fff" font-family="system-ui,sans-serif" font-weight="700" font-size="13">AM</text>${badgeDot}</svg>`;
  const href = `data:image/svg+xml,${encodeURIComponent(svg)}`;
  let link = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
  if (!link) {
    link = document.createElement("link");
    link.rel = "icon";
    document.head.appendChild(link);
  }
  if (link.href !== href) {
    link.href = href;
  }
}

function esc(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** Lightweight safe Markdown formatter (always HTML-escapes first). */
function renderMarkdownLite(raw: string): string {
  const escaped = esc(raw);
  // Extract fenced code blocks first so inline formatting does not alter them
  const blocks: string[] = [];
  let text = escaped.replace(/```[^\n]*\n([\s\S]*?)```/g, (_m, code: string) => {
    const idx = blocks.length;
    blocks.push(`<pre class="md-pre"><code>${code.replace(/\n$/, "")}</code></pre>`);
    return `\u0000BLOCK_${idx}\u0000`;
  });

  // Inline code
  text = text.replace(/`([^`\n]+)`/g, '<code class="md-code">$1</code>');
  // Bold (**text**)
  text = text.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");

  // Restore fenced code blocks
  text = text.replace(/\u0000BLOCK_(\d+)\u0000/g, (_m, idx: string) => blocks[Number(idx)] ?? "");
  return text;
}

function relTime(iso: string | null | undefined): string {
  if (!iso) return "-";
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return iso;
  const diffSec = Math.floor((Date.now() - t) / 1000);
  if (diffSec < 60) return `${Math.max(diffSec, 0)}s ago`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  return new Date(t).toLocaleDateString();
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function getDateWindowFor(
  preset: DatePreset,
  customFrom: string,
  customTo: string,
): { startMs: number | null; endMs: number | null } {
  const now = new Date();
  if (preset === "TODAY") {
    const start = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    return { startMs: start, endMs: null };
  }
  if (preset === "THIS_WEEK") {
    // Start of local week (Monday 00:00)
    const day = now.getDay();
    const diffToMon = (day + 6) % 7;
    const start = new Date(
      now.getFullYear(),
      now.getMonth(),
      now.getDate() - diffToMon,
    ).getTime();
    return { startMs: start, endMs: null };
  }
  if (preset === "THIS_MONTH") {
    const start = new Date(now.getFullYear(), now.getMonth(), 1).getTime();
    return { startMs: start, endMs: null };
  }
  if (preset === "CUSTOM") {
    const startMs = customFrom
      ? new Date(`${customFrom}T00:00:00`).getTime()
      : null;
    const endMs = customTo
      ? new Date(`${customTo}T23:59:59.999`).getTime()
      : null;
    return {
      startMs: startMs && !Number.isNaN(startMs) ? startMs : null,
      endMs: endMs && !Number.isNaN(endMs) ? endMs : null,
    };
  }
  return { startMs: null, endMs: null };
}

function getDateWindow(): { startMs: number | null; endMs: number | null } {
  return getDateWindowFor(state.datePreset, state.customDateFrom, state.customDateTo);
}

function buildAnalyticsQueryArgs(): Record<string, unknown> {
  const { startMs, endMs } = getDateWindowFor(
    state.analyticsDatePreset,
    state.analyticsCustomFrom,
    state.analyticsCustomTo,
  );
  const args: Record<string, unknown> = {
    include_archived: state.analyticsIncludeArchived,
    tz_offset_minutes: new Date().getTimezoneOffset(),
  };
  if (startMs !== null) args.since = new Date(startMs).toISOString();
  if (endMs !== null) args.until = new Date(endMs).toISOString();
  if (state.analyticsProjectFilter !== "ALL") {
    args.project = state.analyticsProjectFilter;
  }
  return args;
}

async function refreshAnalytics(silent = false): Promise<void> {
  if (!silent) {
    state.analyticsLoading = true;
    render();
  }
  try {
    state.analyticsReport = await callAppTool<AnalyticsReport>(
      "app_get_analytics",
      buildAnalyticsQueryArgs(),
    );
  } catch (err) {
    if (!silent) {
      showToast(err instanceof Error ? err.message : String(err), true);
    }
  } finally {
    state.analyticsLoading = false;
    render();
  }
}

async function handleExportAnalytics(format: "csv" | "json"): Promise<void> {
  try {
    state.analyticsLoading = true;
    render();
    const exported = await callAppTool<AnalyticsExportResult>(
      "app_export_analytics",
      {
        format,
        ...buildAnalyticsQueryArgs(),
      },
    );
    state.lastAnalyticsExport = {
      file_path: exported.file_path,
      filename: exported.filename,
      format: exported.format,
    };
    try {
      await navigator.clipboard?.writeText(exported.content);
    } catch {
      // Clipboard may be restricted in some sandboxed frames
    }
    try {
      const blob = new Blob([exported.content], {
        type: format === "csv" ? "text/csv;charset=utf-8" : "application/json;charset=utf-8",
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = exported.filename;
      a.click();
      URL.revokeObjectURL(url);
    } catch {
      // File is still saved on disk and openable via Open File button
    }
    showToast(`Exported ${exported.filename} (${formatBytes(exported.bytes)}).`);
  } catch (err) {
    showToast(err instanceof Error ? err.message : String(err), true);
  } finally {
    state.analyticsLoading = false;
    render();
  }
}

async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fallback for sandboxed iframes where navigator.clipboard is restricted
  }
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.top = "-9999px";
    ta.style.left = "-9999px";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

function findMessageBodyById(msgId: string): string | null {
  const fromInbox = state.threadDetail?.messages.find((i) => i.message.id === msgId);
  if (fromInbox) return fromInbox.message.body;
  const fromApproval = state.approvalThreadDetail?.messages.find(
    (i) => i.message.id === msgId,
  );
  if (fromApproval) return fromApproval.message.body;
  const fromHeld = state.snapshot?.held_messages.find((i) => i.message.id === msgId);
  if (fromHeld) return fromHeld.message.body;
  return null;
}

function showToast(
  text: string,
  isError = false,
  undoMsgId?: string,
  extra?: { isWarn?: boolean; reviewMsgId?: string; reviewThreadId?: string },
): void {
  state.toast = { text, isError, undoMsgId, ...extra };
  render();
  if (toastTimer) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(
    () => {
      state.toast = null;
      render();
    },
    undoMsgId || extra?.reviewMsgId ? 9500 : 3500,
  );
}

function toFileUri(filePath: string): string {
  if (filePath.startsWith("file://")) return filePath;
  const normalized = filePath.replace(/\\/g, "/");
  if (/^[a-zA-Z]:\//.test(normalized)) {
    return `file:///${encodeURI(normalized)}`;
  }
  return `file://${encodeURI(normalized.startsWith("/") ? normalized : `/${normalized}`)}`;
}

function parseToolJson<T>(result: unknown): T {
  const res = result as {
    isError?: boolean;
    structuredContent?: T;
    content?: Array<{ type?: string; text?: string }>;
  };
  if (res.isError) {
    const errText = res.content?.[0]?.text ?? "Tool error";
    try {
      const parsed = JSON.parse(errText) as { message?: string };
      throw new Error(parsed.message ?? errText);
    } catch {
      throw new Error(errText);
    }
  }
  if (res.structuredContent !== undefined) {
    return res.structuredContent;
  }
  const text = res.content?.[0]?.text;
  if (!text) {
    throw new Error("Empty tool response");
  }
  return JSON.parse(text) as T;
}

async function callAppTool<T>(
  name: string,
  args: Record<string, unknown> = {},
): Promise<T> {
  if (isStandaloneMode && standaloneToken) {
    const resp = await fetch("/api/tool", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Agy-Token": standaloneToken,
      },
      body: JSON.stringify({ name, arguments: args }),
    });
    const payload = (await resp.json()) as {
      ok?: boolean;
      result?: T;
      message?: string;
      error?: string;
    };
    if (!resp.ok || !payload.ok) {
      throw new Error(payload.message ?? payload.error ?? `HTTP ${resp.status}`);
    }
    return payload.result as T;
  }
  const res = await app.callServerTool({ name, arguments: args });
  return parseToolJson<T>(res);
}

async function refreshAll(silent = false): Promise<void> {
  if (!silent) {
    state.busy = true;
    render();
  }
  try {
    const snap = await callAppTool<SnapshotPayload>("app_get_inbox_snapshot", {});
    state.snapshot = snap;

    // Detect newly arrived held approvals on live background refreshes for instant growl alert
    const currentHeldIds = new Set(snap.held_messages.map((h) => h.message.id));
    if (!state.seenHeldIdsInitialized) {
      state.seenHeldIds = currentHeldIds;
      state.seenHeldIdsInitialized = true;
    } else {
      const newlyHeld = snap.held_messages.filter(
        (h) => !state.seenHeldIds.has(h.message.id),
      );
      state.seenHeldIds = currentHeldIds;
      if (newlyHeld.length > 0) {
        const first = newlyHeld[0]!;
        const reason = first.delivery.hold_reason ?? first.message.status;
        showToast(
          `Attention needed: ${first.message.id} (${first.message.from_project} → ${first.message.to_project} · ${reason})`,
          false,
          undefined,
          {
            isWarn: true,
            reviewMsgId: first.message.id,
            reviewThreadId: first.message.thread_id,
          },
        );
        if (snap.router?.notify_sound !== false) {
          playAttentionChime();
        }
      }
    }

    const visibleThreads = getFilteredThreads();
    if (
      !state.selectedThreadId ||
      (visibleThreads.length > 0 &&
        !visibleThreads.some((t) => t.thread_id === state.selectedThreadId))
    ) {
      state.selectedThreadId = visibleThreads[0]?.thread_id ?? null;
    }

    if (state.selectedThreadId) {
      try {
        state.threadDetail = await callAppTool<ThreadDetailPayload>("app_read_thread", {
          thread_or_msg_id: state.selectedThreadId,
        });
      } catch {
        state.threadDetail = null;
      }
    } else {
      state.threadDetail = null;
    }

    const visibleHeld = getFilteredHeldMessages();
    const prevApprovalId = state.selectedApprovalMsgId;
    if (
      !state.selectedApprovalMsgId ||
      !visibleHeld.some((h) => h.message.id === state.selectedApprovalMsgId)
    ) {
      state.selectedApprovalMsgId = visibleHeld[0]?.message.id ?? null;
      if (state.selectedApprovalMsgId !== prevApprovalId) {
        state.expandedApprovalHops.clear();
        state.pendingScrollToHeldApproval = Boolean(state.selectedApprovalMsgId);
      }
    }

    if (state.tab === "approvals" && state.selectedApprovalMsgId) {
      const selectedHeld = visibleHeld.find(
        (h) => h.message.id === state.selectedApprovalMsgId,
      );
      if (selectedHeld) {
        try {
          state.approvalThreadDetail = await callAppTool<ThreadDetailPayload>(
            "app_read_thread",
            { thread_or_msg_id: selectedHeld.message.thread_id },
          );
        } catch {
          state.approvalThreadDetail = null;
        }
      } else {
        state.approvalThreadDetail = null;
      }
    } else if (!state.selectedApprovalMsgId) {
      state.approvalThreadDetail = null;
    }

    if (state.tab === "analytics") {
      try {
        state.analyticsReport = await callAppTool<AnalyticsReport>(
          "app_get_analytics",
          buildAnalyticsQueryArgs(),
        );
      } catch {
        // Keep previous analytics snapshot on silent background poll error
      }
    }
  } catch (err) {
    if (!silent) {
      showToast(err instanceof Error ? err.message : String(err), true);
    }
  } finally {
    state.busy = false;
    render();
  }
}

async function selectThread(threadId: string): Promise<void> {
  if (state.selectedThreadId !== threadId) {
    state.threadUnreadOnly = false;
  }
  state.selectedThreadId = threadId;
  state.pendingScrollInboxTop = true;
  render();
  try {
    state.threadDetail = await callAppTool<ThreadDetailPayload>("app_read_thread", {
      thread_or_msg_id: threadId,
    });
  } catch (err) {
    showToast(err instanceof Error ? err.message : String(err), true);
  }
  render();
}

async function selectApproval(
  msgId: string,
  threadId: string,
  silent = false,
): Promise<void> {
  const prevThreadId = state.approvalThreadDetail?.thread.thread_id ?? null;
  state.selectedApprovalMsgId = msgId;
  if (!silent) {
    if (prevThreadId !== threadId) {
      state.expandedApprovalHops.clear();
      state.approvalThreadDetail = null;
    }
    state.approvalThreadLoading = true;
    state.pendingScrollToHeldApproval = true;
    render();
  }
  try {
    const td = await callAppTool<ThreadDetailPayload>("app_read_thread", {
      thread_or_msg_id: threadId,
    });
    if (state.selectedApprovalMsgId !== msgId) return;
    state.approvalThreadDetail = td;
  } catch (err) {
    if (!silent) {
      showToast(err instanceof Error ? err.message : String(err), true);
    }
  } finally {
    if (state.selectedApprovalMsgId === msgId) {
      state.approvalThreadLoading = false;
      render();
    }
  }
}

async function handleApprove(msgId: string, extendMaxHops?: number): Promise<void> {
  try {
    const res = await callAppTool<{ thread?: { max_hops?: number } }>(
      "app_approve_owner_gate",
      {
        message_id: msgId,
        ...(extendMaxHops ? { extend_max_hops: extendMaxHops } : {}),
      },
    );
    if (state.selectedApprovalMsgId === msgId) {
      state.selectedApprovalMsgId = null;
      state.approvalThreadDetail = null;
      state.expandedApprovalHops.clear();
    }
    const newCap = res.thread?.max_hops;
    showToast(
      extendMaxHops && newCap
        ? `Approved ${msgId} — hop_count reset & thread cap raised to ${newCap}.`
        : `Approved ${msgId} — released for delivery & hop_count reset.`,
    );
    await refreshAll(true);
  } catch (err) {
    showToast(err instanceof Error ? err.message : String(err), true);
  }
}

async function handleExtendThreadHops(threadId: string, nextMaxHops: number): Promise<void> {
  try {
    const res = await callAppTool<{ thread?: { max_hops?: number } }>(
      "app_set_thread_max_hops",
      {
        thread_id: threadId,
        max_hops: nextMaxHops,
      },
    );
    showToast(`Thread ${threadId} max_hops raised to ${res.thread?.max_hops ?? nextMaxHops}.`);
    await refreshAll(true);
  } catch (err) {
    showToast(err instanceof Error ? err.message : String(err), true);
  }
}

async function handleDismiss(msgId: string): Promise<void> {
  try {
    await callAppTool("app_dismiss_held", { message_id: msgId });
    if (state.selectedApprovalMsgId === msgId) {
      state.selectedApprovalMsgId = null;
      state.approvalThreadDetail = null;
      state.expandedApprovalHops.clear();
    }
    showToast(`Dismissed held message ${msgId}.`);
    await refreshAll(true);
  } catch (err) {
    showToast(err instanceof Error ? err.message : String(err), true);
  }
}

async function handleCancelDelayed(msgId: string): Promise<void> {
  try {
    await callAppTool("app_cancel_delayed_message", { message_id: msgId });
    showToast(`Cancelled ${msgId} before delivery.`);
    await refreshAll(true);
  } catch (err) {
    showToast(err instanceof Error ? err.message : String(err), true);
  }
}

async function handleOpenMirrorFile(filePath: string): Promise<void> {
  if (isStandaloneMode) {
    await navigator.clipboard?.writeText(filePath).catch(() => {});
    showToast(`Copied file path: ${filePath}`);
    return;
  }
  try {
    const uri = toFileUri(filePath);
    const res = await app.request(
      {
        method: "com.google.antigravity/toggle-aux-pane",
        params: { tabType: "fileView", uri },
      },
      z.object({ isError: z.boolean().optional() }).passthrough(),
    );
    if (res?.isError) {
      await navigator.clipboard?.writeText(filePath).catch(() => {});
      showToast(`Path copied (preview available in side pane): ${filePath}`);
    }
  } catch {
    await navigator.clipboard?.writeText(filePath).catch(() => {});
    showToast(`Copied mirror path: ${filePath}`);
  }
}

async function handleAttachThreadToChat(): Promise<void> {
  if (!state.threadDetail || !state.canUpdateContext) return;
  const t = state.threadDetail.thread;
  const lines = [
    `Inter-Project Thread ${t.thread_id} — ${t.topic} (hops ${t.hop_count}/${t.max_hops}):`,
    ...state.threadDetail.messages.map(
      (item) =>
        `- ${item.message.id} [${item.message.from_project} -> ${item.message.to_project}] (${item.message.status}/${item.delivery.state}): ${item.message.body}`,
    ),
  ];
  try {
    await app.updateModelContext({
      content: [
        {
          type: "text",
          text: lines.join("\n"),
        },
      ],
    });
    showToast(`Attached ${t.thread_id} to your next chat message.`);
  } catch (err) {
    showToast(err instanceof Error ? err.message : String(err), true);
  }
}

async function handleToggleIncoming(
  conversationId: string,
  acceptIncoming: boolean,
): Promise<void> {
  try {
    await callAppTool("app_toggle_session_incoming", {
      conversation_id: conversationId,
      accept_incoming: acceptIncoming,
    });
    showToast(`Updated routing for ${conversationId.slice(0, 8)}…`);
    await refreshAll(true);
  } catch (err) {
    showToast(err instanceof Error ? err.message : String(err), true);
  }
}

async function handleHideSession(conversationId: string): Promise<void> {
  try {
    await callAppTool("app_toggle_session_incoming", {
      conversation_id: conversationId,
      archived: true,
    });
    showToast(`Hidden session ${conversationId.slice(0, 8)}…`);
    await refreshAll(true);
  } catch (err) {
    showToast(err instanceof Error ? err.message : String(err), true);
  }
}

function isStaleSession(s: SessionWithState): boolean {
  if (s.run_state === "NOT_FOUND") return true;
  const isExternal = Boolean(s.client_type && s.client_type !== "antigravity");
  if (!isExternal) return false;
  const lastMs = Date.parse(s.last_seen_at);
  return !Number.isNaN(lastMs) && Date.now() - lastMs > 24 * 3600 * 1000;
}

async function handleToggleProjectMode(
  alias: string,
  nextMode: "push" | "passive",
): Promise<void> {
  try {
    await callAppTool("app_set_project_delivery_mode", {
      project_alias: alias,
      delivery_mode: nextMode,
    });
    showToast(`${alias} delivery mode set to ${nextMode}.`);
    await refreshAll(true);
  } catch (err) {
    showToast(err instanceof Error ? err.message : String(err), true);
  }
}

async function handleUpsertRoutePolicy(
  from: string,
  to: string,
  action: "allow" | "ask" | "deny",
  reason?: string,
): Promise<void> {
  try {
    await callAppTool("app_upsert_route_policy", {
      from,
      to,
      action,
      ...(reason ? { reason } : {}),
    });
    showToast(`Route ${from} -> ${to} set to ${action.toUpperCase()}.`);
    await refreshAll(true);
  } catch (err) {
    showToast(err instanceof Error ? err.message : String(err), true);
  }
}

async function handleDeleteRoutePolicy(from: string, to: string): Promise<void> {
  try {
    await callAppTool("app_delete_route_policy", { from, to });
    showToast(`Removed route policy ${from} -> ${to}.`);
    await refreshAll(true);
  } catch (err) {
    showToast(err instanceof Error ? err.message : String(err), true);
  }
}

async function handleArchiveThread(threadId: string, archived: boolean): Promise<void> {
  try {
    await callAppTool("app_archive_thread", { thread_id: threadId, archived });
    showToast(archived ? `Archived ${threadId}.` : `Restored ${threadId} to active inbox.`);
    await refreshAll(true);
  } catch (err) {
    showToast(err instanceof Error ? err.message : String(err), true);
  }
}

async function handleMarkThreadRead(threadId: string): Promise<void> {
  try {
    const res = await callAppTool<{
      thread_id: string;
      marked_read_count: number;
      remaining_held_count: number;
    }>("app_mark_thread_read", { thread_id: threadId });
    showToast(
      res.marked_read_count > 0
        ? `Marked ${res.marked_read_count} message(s) read in ${threadId}.`
        : `No unread non-held messages in ${threadId}.`,
    );
    await refreshAll(true);
  } catch (err) {
    showToast(err instanceof Error ? err.message : String(err), true);
  }
}

async function handleCloseThreadSilently(threadId: string): Promise<void> {
  try {
    const res = await callAppTool<{ message_id: string; settled_pending_count: number }>(
      "app_close_thread_silently",
      { thread_id: threadId },
    );
    showToast(
      `Closed ${threadId} silently via ${res.message_id} (no agent notified).`,
    );
    await refreshAll(true);
  } catch (err) {
    showToast(err instanceof Error ? err.message : String(err), true);
  }
}

async function handleRunRetention(dryRun: boolean): Promise<void> {
  try {
    const res = await callAppTool<RetentionResult>("app_run_retention", {
      dry_run: dryRun,
    });
    state.lastRetentionResult = res;
    showToast(
      dryRun
        ? `Dry run: ${res.archived_thread_ids.length} to archive, ${res.purged_thread_ids.length} to purge.`
        : `Retention done: archived ${res.archived_thread_ids.length}, purged ${res.purged_thread_ids.length} thread(s).`,
    );
    await refreshAll(true);
  } catch (err) {
    showToast(err instanceof Error ? err.message : String(err), true);
  }
}

function getFilteredThreads(): ThreadSummary[] {
  const threads = state.snapshot?.threads ?? [];
  const { startMs, endMs } = getDateWindow();

  return threads.filter((t) => {
    const isArchived = Boolean(t.archived_at);
    if (state.statusFilter === "ARCHIVED") {
      if (!isArchived) return false;
    } else if (isArchived) {
      return false;
    }

    if (
      state.projectFilter !== "ALL" &&
      !t.participants.includes(state.projectFilter)
    ) {
      return false;
    }

    if (startMs !== null || endMs !== null) {
      const updatedMs = Date.parse(t.updated_at);
      if (!Number.isNaN(updatedMs)) {
        if (startMs !== null && updatedMs < startMs) return false;
        if (endMs !== null && updatedMs > endMs) return false;
      }
    }

    if (state.statusFilter === "UNREAD") {
      return t.unread_count > 0 || t.held_count > 0;
    }
    if (state.statusFilter !== "ALL" && state.statusFilter !== "ARCHIVED") {
      return t.latest_status === state.statusFilter;
    }
    return true;
  });
}

function getProjectOptions(): string[] {
  const set = new Set<string>();
  for (const p of state.snapshot?.projects ?? []) set.add(p.alias);
  for (const s of state.snapshot?.sessions ?? []) set.add(s.project_alias);
  return Array.from(set).sort();
}

function shortAgentLabel(clientType: string | null | undefined): string {
  if (!clientType) return "";
  switch (clientType) {
    case "antigravity":
      return "agy";
    case "claude-code":
      return "claude";
    case "claude-desktop":
      return "claude-desktop";
    case "codex":
      return "codex";
    case "cursor":
      return "cursor";
    case "owner":
      return "owner";
    default:
      return clientType;
  }
}

function formatEndpointHtml(
  project: string,
  clientType: string | null | undefined,
  sessionTitle?: string | null,
): string {
  const agent = shortAgentLabel(clientType);
  const titleAttr = sessionTitle ? ` title="${esc(sessionTitle)}"` : "";
  const agentHtml = agent
    ? ` <span class="agent-tag">(${esc(agent)})</span>`
    : "";
  return `<span${titleAttr}><b>${esc(project)}</b>${agentHtml}</span>`;
}

function formatSessionTitlesLine(
  fromTitle: string | null | undefined,
  toTitle: string | null | undefined,
): string {
  const f = fromTitle?.trim() || "";
  const t = toTitle?.trim() || "";
  if (!f && !t) return "";
  return `<div class="session-route-sub">${esc(f || "—")} &rarr; ${esc(t || "—")}</div>`;
}

function fallbackSessionTitle(s: SessionWithState): string {
  if (s.title && s.title.trim()) return s.title.trim();
  if (s.cwd) {
    const parts = s.cwd.replace(/\\/g, "/").split("/").filter(Boolean);
    const leaf = parts[parts.length - 1];
    if (leaf) {
      const agent = shortAgentLabel(s.client_type || "antigravity");
      return `${agent || "session"} (${leaf})`;
    }
  }
  return "Untitled";
}

function renderSearchSnippet(raw: string): string {
  return esc(raw).replace(/«([^»]+)»/g, '<mark class="search-hl">$1</mark>');
}

async function runInboxSearch(immediate = false): Promise<void> {
  const q = state.searchQuery.trim();
  if (!q) {
    state.searchLoading = false;
    state.searchResponse = null;
    render();
    return;
  }
  const execute = async () => {
    const seq = ++searchSeq;
    state.searchLoading = true;
    render();
    try {
      const args: Record<string, unknown> = {
        query: q,
        include_archived: true,
        limit: 30,
      };
      if (state.projectFilter !== "ALL") {
        args.project = state.projectFilter;
      }
      if (
        state.statusFilter !== "ALL" &&
        state.statusFilter !== "UNREAD" &&
        state.statusFilter !== "ARCHIVED"
      ) {
        args.status = state.statusFilter;
      }
      const res = await callAppTool<SearchMessagesPayload>(
        "app_search_messages",
        args,
      );
      if (seq !== searchSeq) return;
      state.searchResponse = res;
    } catch (err) {
      if (seq !== searchSeq) return;
      showToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      if (seq === searchSeq) {
        state.searchLoading = false;
        render();
      }
    }
  };
  if (searchDebounceTimer !== null) {
    window.clearTimeout(searchDebounceTimer);
    searchDebounceTimer = null;
  }
  if (immediate) {
    void execute();
  } else {
    searchDebounceTimer = window.setTimeout(() => {
      searchDebounceTimer = null;
      void execute();
    }, 220);
  }
}

function renderInboxTab(): string {
  const threads = getFilteredThreads();
  const projects = getProjectOptions();
  const filters: StatusFilter[] = [
    "ALL",
    "UNREAD",
    "OPEN",
    "PROPOSED",
    "AGREED",
    "NEEDS-OWNER",
    "CLOSED",
    "ARCHIVED",
  ];
  const datePresets: Array<{ id: DatePreset; label: string }> = [
    { id: "TODAY", label: "Today" },
    { id: "THIS_WEEK", label: "This Week" },
    { id: "THIS_MONTH", label: "This Month" },
    { id: "CUSTOM", label: "Custom" },
    { id: "ALL", label: "All Time" },
  ];

  const isSearching = state.searchQuery.trim().length > 0;
  const searchResults = state.searchResponse?.results ?? [];

  const threadCards = isSearching
    ? state.searchLoading && !state.searchResponse
      ? `<div class="empty">Searching messages...</div>`
      : searchResults.length === 0
        ? `<div class="empty">
             <div>No messages matching "${esc(state.searchQuery.trim())}".</div>
             <button class="btn btn-sm" style="margin-top:8px" id="btn-clear-search-empty">Clear Search</button>
           </div>`
        : searchResults
            .map((r) => {
              const selected = r.thread_id === state.selectedThreadId ? "selected" : "";
              return `
                <div class="thread-card ${selected}" data-select-thread="${esc(r.thread_id)}">
                  <div class="thread-card-head">
                    <span class="thread-topic">${esc(r.topic)}</span>
                    <span class="badge status-${esc(r.status)}">${esc(r.status)}</span>
                  </div>
                  <div class="thread-meta">
                    <span class="mono">${esc(r.message_id)}</span>
                    <span>&middot;</span>
                    <span>${formatEndpointHtml(r.from_project, r.from_client_type, r.from_session_title)} &rarr; ${formatEndpointHtml(r.to_project, r.to_client_type, r.to_session_title)}</span>
                    ${r.delivery_state === "held_owner" ? `<span class="badge state-held_owner">HELD</span>` : ""}
                    ${r.archived_at ? `<span class="badge">ARCHIVED</span>` : ""}
                    <span style="margin-left:auto">${esc(relTime(r.created_at))}</span>
                  </div>
                  ${formatSessionTitlesLine(r.from_session_title, r.to_session_title)}
                  <div class="thread-preview">${renderSearchSnippet(r.snippet)}</div>
                </div>
              `;
            })
            .join("")
    : threads.length === 0
      ? `<div class="empty">
           <div>No matching threads${state.datePreset !== "ALL" ? " in this date range" : ""}.</div>
           ${
             state.datePreset !== "ALL"
               ? `<button class="btn btn-sm" style="margin-top:8px" data-date-preset="ALL">Show All Time</button>`
               : ""
           }
         </div>`
      : threads
          .map((t) => {
            const selected = t.thread_id === state.selectedThreadId ? "selected" : "";
            return `
              <div class="thread-card ${selected}" data-select-thread="${esc(t.thread_id)}">
                <div class="thread-card-head">
                  <span class="thread-topic">${esc(t.topic)}</span>
                  <span class="badge status-${esc(t.latest_status)}">${esc(t.latest_status)}</span>
                </div>
                <div class="thread-meta">
                  <span>${formatEndpointHtml(t.latest_from, t.latest_from_client, t.latest_from_title)} &rarr; ${formatEndpointHtml(t.latest_to, t.latest_to_client, t.latest_to_title)}</span>
                  <span>&middot;</span>
                  <span class="mono">${t.message_count} msg${t.message_count === 1 ? "" : "s"}</span>
                  <span>&middot;</span>
                  <span>hops ${t.hop_count}/${t.max_hops}</span>
                  ${t.held_count > 0 ? `<span class="badge state-held_owner">${t.held_count} HELD</span>` : ""}
                  ${t.unread_count > 0 ? `<span class="badge state-pending">${t.unread_count} unread</span>` : ""}
                  <span style="margin-left:auto">${esc(relTime(t.updated_at))}</span>
                </div>
                ${formatSessionTitlesLine(t.latest_from_title, t.latest_to_title)}
                <div class="thread-preview">${esc(t.latest_preview)}</div>
              </div>
            `;
          })
          .join("");

  let detailHtml = `<div class="empty">Select a thread to inspect its timeline.</div>`;
  if (state.threadDetail) {
    const td = state.threadDetail;
    const latestMsg = td.messages[td.messages.length - 1]?.message;
    const defaultReplyTo =
      latestMsg && latestMsg.from_project !== "owner"
        ? latestMsg.from_project
        : latestMsg?.to_project ?? projects[0] ?? "";

    const unreadNonHeldCount = td.messages.filter(
      (item) =>
        !item.delivery.cancelled_at &&
        (item.delivery.state === "pending" || item.delivery.state === "dispatched"),
    ).length;
    const filterUnreadOnly = state.threadUnreadOnly && unreadNonHeldCount > 0;
    const visibleMessages = filterUnreadOnly
      ? td.messages.filter(
          (item) =>
            !item.delivery.cancelled_at &&
            (item.delivery.state === "pending" || item.delivery.state === "dispatched"),
        )
      : td.messages;

    const msgCards = [...visibleMessages]
      .reverse()
      .map((item) => {
        const m = item.message;
        const d = item.delivery;
        const isHeld = d.state === "held_owner";
        const isCancelled = Boolean(d.cancelled_at);
        const isUnread =
          !isCancelled && (d.state === "pending" || d.state === "dispatched");
        const isImplicitReplyAck = Boolean(
          d.state === "acked" &&
            d.ack_note &&
            d.ack_note.startsWith("Implicitly acknowledged by reply "),
        );
        const remainingSec =
          d.state === "pending" && d.deliver_after
            ? Math.max(0, Math.ceil((Date.parse(d.deliver_after) - Date.now()) / 1000))
            : 0;
        return `
          <div class="msg-card ${isHeld ? "held" : isUnread ? "unread" : ""}">
            <div class="msg-head">
              <div>
                <div class="msg-route">
                  ${isUnread ? `<span class="unread-dot" title="Unread (not yet acked)"></span>` : ""}
                  <span class="mono">${esc(m.id)}</span>
                  <span>${formatEndpointHtml(m.from_project, item.from_client_type, item.from_session_title)} &rarr; ${formatEndpointHtml(m.to_project, item.to_client_type, item.to_session_title)}</span>
                  <span class="badge status-${esc(m.status)}">${esc(m.status)}</span>
                  ${
                    isCancelled
                      ? `<span class="badge state-failed">CANCELLED</span>`
                      : isImplicitReplyAck
                        ? `<span class="badge state-acked" title="${esc(d.ack_note ?? "")}">acked (via reply)</span>`
                        : `<span class="badge state-${esc(d.state)}">${esc(d.state)}</span>`
                  }
                  ${remainingSec > 0 ? `<span class="badge state-held_owner">sending in ${remainingSec}s</span>` : ""}
                  ${d.hold_reason && !isCancelled ? `<span class="badge state-held_owner">${esc(d.hold_reason)}</span>` : ""}
                </div>
                ${formatSessionTitlesLine(item.from_session_title, item.to_session_title)}
              </div>
              <span class="mono" style="color:var(--fg-2)">hop ${m.hop_count} &middot; ${esc(relTime(m.created_at))}</span>
            </div>
            <div class="msg-body">${renderMarkdownLite(m.body)}</div>
            <div class="msg-foot">
              <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
                <span>mode: <b>${esc(d.effective_mode)}</b></span>
                ${d.acked_at && !isCancelled ? `<span>&middot; acked ${esc(relTime(d.acked_at))}</span>` : ""}
                ${d.approved_at ? `<span>&middot; approved by ${esc(d.approved_by ?? "owner")}</span>` : ""}
                ${item.mirror_path ? `<button class="btn btn-sm" data-open-file="${esc(item.mirror_path)}">Open Memo .md</button>` : ""}
              </div>
              <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center">
                <button class="btn btn-sm" data-copy="${esc(m.id)}" title="Copy message ID (${esc(m.id)})">Copy ID</button>
                <button class="btn btn-sm" data-copy-msg-body="${esc(m.id)}" title="Copy full message text">Copy Message</button>
                ${
                  isHeld
                    ? `<button class="btn btn-sm btn-success" data-approve="${esc(m.id)}">Approve &amp; Dispatch</button>
                       <button class="btn btn-sm btn-danger" data-dismiss="${esc(m.id)}">Dismiss</button>`
                    : remainingSec > 0
                      ? `<button class="btn btn-sm btn-danger" data-cancel-delayed="${esc(m.id)}">Undo Send</button>`
                      : ""
                }
              </div>
            </div>
          </div>
        `;
      })
      .join("");

    const isThreadClosed =
      latestMsg?.status === "CLOSED" ||
      (latestMsg?.topic.startsWith("ack:") &&
        [...td.messages]
          .reverse()
          .find((item) => !item.message.topic.startsWith("ack:"))?.message.status === "CLOSED");

    detailHtml = `
      <div class="detail-header">
        <div>
          <div class="detail-title">${esc(td.thread.topic)}</div>
          <div class="detail-sub">${esc(td.thread.thread_id)} &middot; hops ${td.thread.hop_count}/${td.thread.max_hops} &middot; ${td.messages.length} message(s) &middot; latest first</div>
        </div>
        <div style="display:flex;gap:6px;flex-wrap:wrap">
          ${
            state.canUpdateContext
              ? `<button class="btn btn-sm" id="btn-attach-thread">Attach to Chat</button>`
              : ""
          }
          ${
            unreadNonHeldCount > 0
              ? `<button class="btn btn-sm ${filterUnreadOnly ? "btn-toggle-active" : ""}" id="btn-toggle-thread-unread" title="Filter this thread to unread messages only">${filterUnreadOnly ? `Showing Unread (${unreadNonHeldCount})` : `Unread Only (${unreadNonHeldCount})`}</button>
                 <button class="btn btn-sm" data-mark-thread-read="${esc(td.thread.thread_id)}" title="Silently mark all non-held unread messages in this thread as read (no agent notification)">Mark Read (${unreadNonHeldCount})</button>`
              : ""
          }
          ${
            !isThreadClosed && td.thread.max_hops < 200
              ? `<button class="btn btn-sm" data-extend-thread-hops="${esc(td.thread.thread_id)}" data-next-max-hops="${Math.min(200, td.thread.max_hops + 20)}" title="Give this thread +20 more hops before loop protection pauses it">+20 Hops</button>`
              : ""
          }
          ${
            !isThreadClosed
              ? `<button class="btn btn-sm" data-close-thread-silent="${esc(td.thread.thread_id)}" title="Mark CLOSED and settle pending deliveries without notifying or waking any agent">Close Silently</button>`
              : ""
          }
          ${
            td.thread.archived_at
              ? `<button class="btn btn-sm" data-archive-thread="${esc(td.thread.thread_id)}" data-archive-next="false">Unarchive</button>`
              : `<button class="btn btn-sm" data-archive-thread="${esc(td.thread.thread_id)}" data-archive-next="true">Archive</button>`
          }
        </div>
      </div>
      <div class="messages-scroll">${msgCards}</div>
      <form class="reply-box" id="quick-reply-form">
        <input type="hidden" name="thread_id" value="${esc(td.thread.thread_id)}" />
        <input type="hidden" name="ref_id" value="${esc(latestMsg?.id ?? "")}" />
        <input type="hidden" name="topic" value="${esc(td.thread.topic)}" />
        <textarea name="body" placeholder="Reply as owner (resets thread hop_count to 0)..." rows="2" required></textarea>
        <div class="reply-controls">
          <div class="reply-selects">
            <select name="to_project" aria-label="Target project">
              ${projects
                .map(
                  (p) =>
                    `<option value="${esc(p)}" ${p === defaultReplyTo ? "selected" : ""}>to: ${esc(p)}</option>`,
                )
                .join("")}
            </select>
            <select name="status" aria-label="Status">
              <option value="OPEN">OPEN</option>
              <option value="PROPOSED">PROPOSED</option>
              <option value="AGREED">AGREED</option>
              <option value="CLOSED">CLOSED</option>
            </select>
            <select name="delivery_mode" aria-label="Delivery mode">
              <option value="auto">mode: auto</option>
              <option value="push">mode: push</option>
              <option value="passive">mode: passive</option>
            </select>
            <select name="delay_seconds" aria-label="Undo delay">
              <option value="0">send: now</option>
              <option value="5">undo: 5s</option>
              <option value="10">undo: 10s</option>
            </select>
          </div>
          <button type="submit" class="btn btn-primary">Send Reply</button>
        </div>
      </form>
    `;
  }

  return `
    <div class="split">
      <div class="pane-left">
        <div class="filters">
          <div class="search-bar">
            <input
              type="search"
              id="inbox-search-input"
              placeholder="Search messages (FTS5)..."
              value="${esc(state.searchQuery)}"
              aria-label="Search messages"
            />
            ${
              isSearching
                ? `<button class="btn btn-sm" id="btn-clear-search" title="Clear search">&times;</button>`
                : ""
            }
          </div>
          ${
            isSearching
              ? `<div class="search-meta">
                   <span>${state.searchLoading ? "Searching..." : `${searchResults.length} match${searchResults.length === 1 ? "" : "es"}`}</span>
                   ${state.searchResponse ? `<span class="mono">${esc(state.searchResponse.engine)}</span>` : ""}
                 </div>`
              : ""
          }
          <div class="filter-row">
            <select id="project-filter" aria-label="Filter by project">
              <option value="ALL" ${state.projectFilter === "ALL" ? "selected" : ""}>All Projects</option>
              ${projects
                .map(
                  (p) =>
                    `<option value="${esc(p)}" ${state.projectFilter === p ? "selected" : ""}>${esc(p)}</option>`,
                )
                .join("")}
            </select>
          </div>
          <div class="filter-pills">
            ${datePresets
              .map(
                (dp) =>
                  `<button class="pill ${state.datePreset === dp.id ? "active" : ""}" data-date-preset="${dp.id}">${dp.label}</button>`,
              )
              .join("")}
          </div>
          ${
            state.datePreset === "CUSTOM"
              ? `<div class="date-range-row">
                  <input type="date" id="date-from" value="${esc(state.customDateFrom)}" aria-label="From date" />
                  <span style="color:var(--fg-2)">&ndash;</span>
                  <input type="date" id="date-to" value="${esc(state.customDateTo)}" aria-label="To date" />
                </div>`
              : ""
          }
          <div class="filter-pills">
            ${filters
              .map(
                (f) =>
                  `<button class="pill ${state.statusFilter === f ? "active" : ""}" data-status-filter="${f}">${f}</button>`,
              )
              .join("")}
          </div>
        </div>
        <div class="thread-list">${threadCards}</div>
      </div>
      <div class="pane-right">${detailHtml}</div>
    </div>
  `;
}

function getFilteredHeldMessages(): MessageWithDelivery[] {
  const allHeld = state.snapshot?.held_messages ?? [];
  if (state.projectFilter === "ALL") return allHeld;
  return allHeld.filter(
    (item) =>
      item.message.from_project === state.projectFilter ||
      item.message.to_project === state.projectFilter,
  );
}

function plainPreview(body: string, maxLen = 220): string {
  const flat = body
    .replace(/```[\s\S]*?```/g, " [code] ")
    .replace(/\s+/g, " ")
    .trim();
  if (flat.length <= maxLen) return flat;
  return `${flat.slice(0, maxLen - 1).trimEnd()}…`;
}

function describeHoldReason(
  item: MessageWithDelivery,
  thread: ThreadDetailPayload["thread"] | null,
): { title: string; detail: string; approveLabel: string } {
  const reason = item.delivery.hold_reason;
  const from = item.message.from_project;
  const to = item.message.to_project;

  if (reason === "MAX_HOPS_EXCEEDED") {
    const hopCount = thread?.hop_count ?? item.message.hop_count;
    const maxHops = thread?.max_hops ?? 4;
    return {
      title: `Automated hop limit reached (${hopCount}/${maxHops})`,
      detail: `Paused after ${hopCount} automated back-and-forth hop${hopCount === 1 ? "" : "s"} to prevent accidental loops. Check the hop strip and prior turns below — if the workflow is making real progress, approving resets hops to 0 and dispatches this message to ${to}.`,
      approveLabel: "Approve & Dispatch (Reset Hops)",
    };
  }

  if (reason === "NEEDS_OWNER_STATUS" || (!reason && item.message.status === "NEEDS-OWNER")) {
    return {
      title: "Sender requested human sign-off (NEEDS-OWNER)",
      detail: `${from} explicitly flagged this handoff as NEEDS-OWNER. Review the thread context below and approve to release it to ${to}, or open in Inbox to reply as owner.`,
      approveLabel: "Approve & Dispatch",
    };
  }

  if (reason === "ROUTE_ASK_POLICY" || (reason && reason.toUpperCase().includes("ROUTE"))) {
    return {
      title: `Held by route governance policy (${reason})`,
      detail: `Your route policy for ${from} → ${to} is set to ASK. Review the thread timeline below before releasing this message to ${to}.`,
      approveLabel: "Approve & Dispatch",
    };
  }

  return {
    title: `Held for owner approval (${reason ?? "OWNER_GATE"})`,
    detail: `This message from ${from} to ${to} is paused before delivery. Review the full thread below to approve, dismiss, or steer in the Inbox.`,
    approveLabel: "Approve & Dispatch",
  };
}

function renderApprovalsTab(): string {
  const allHeld = state.snapshot?.held_messages ?? [];
  const filteredHeld = getFilteredHeldMessages();

  if (filteredHeld.length === 0) {
    return `
      <div class="section-scroll">
        ${
          state.projectFilter !== "ALL"
            ? `<div class="proj-card">
                <div>Showing held approvals involving <b>${esc(state.projectFilter)}</b> (0 of ${allHeld.length} total)</div>
                <button class="btn btn-sm" id="btn-clear-project-filter">Show All Projects</button>
              </div>`
            : ""
        }
        <div class="empty">
          No messages currently awaiting owner approval${state.projectFilter !== "ALL" ? ` for <b>${esc(state.projectFilter)}</b>` : ""}.<br/>
          Messages with <code>status: "NEEDS-OWNER"</code>, routes set to <code>ask</code>, or threads hitting <code>max_hops</code> appear here with full thread context before reaching target agents.
        </div>
      </div>
    `;
  }

  const selected =
    filteredHeld.find((item) => item.message.id === state.selectedApprovalMsgId) ??
    filteredHeld[0]!;
  const sm = selected.message;
  const sd = selected.delivery;

  const td =
    state.approvalThreadDetail &&
    state.approvalThreadDetail.thread.thread_id === sm.thread_id
      ? state.approvalThreadDetail
      : null;

  const threadMessages = td?.messages ?? [selected];
  const priorMessages = threadMessages.filter((item) => item.message.id !== sm.id);
  const allPriorExpanded =
    priorMessages.length > 0 &&
    priorMessages.every((item) => state.expandedApprovalHops.has(item.message.id));

  const holdInfo = describeHoldReason(selected, td?.thread ?? null);

  const queueCards = filteredHeld
    .map((item) => {
      const m = item.message;
      const d = item.delivery;
      const isSelected = m.id === sm.id ? "selected" : "";
      return `
        <div class="thread-card approval-queue-card ${isSelected}" data-select-approval-msg="${esc(m.id)}" data-select-approval-thread="${esc(m.thread_id)}">
          <div class="thread-card-head">
            <span class="thread-topic">${esc(m.topic)}</span>
            <span class="badge state-held_owner">${esc(d.hold_reason ?? "NEEDS_OWNER")}</span>
          </div>
          <div class="thread-meta">
            <span class="mono">${esc(m.id)}</span>
            <span>&middot;</span>
            <span>${formatEndpointHtml(m.from_project, item.from_client_type, item.from_session_title)} &rarr; ${formatEndpointHtml(m.to_project, item.to_client_type, item.to_session_title)}</span>
            <span class="badge status-${esc(m.status)}">${esc(m.status)}</span>
            <span style="margin-left:auto">${esc(relTime(m.created_at))}</span>
          </div>
          ${formatSessionTitlesLine(item.from_session_title, item.to_session_title)}
          <div class="thread-preview">${esc(plainPreview(m.body, 110))}</div>
        </div>
      `;
    })
    .join("");

  const hopStripHtml =
    threadMessages.length > 0
      ? `
        <div class="hop-strip" aria-label="Thread hop progression">
          <span class="hop-strip-label">HOPS</span>
          <div class="hop-strip-chips">
            ${threadMessages
              .map((item, idx) => {
                const hm = item.message;
                const hd = item.delivery;
                const isTarget = hm.id === sm.id;
                const isOtherHeld = !isTarget && hd.state === "held_owner";
                const chipClass = isTarget
                  ? "held"
                  : isOtherHeld
                    ? "held-other"
                    : "";
                const arrow = idx > 0 ? `<span class="hop-arrow">&rarr;</span>` : "";
                return `${arrow}<button type="button" class="hop-chip ${chipClass}" data-jump-approval-msg="${esc(hm.id)}" title="${esc(hm.id)}: ${esc(hm.from_project)} → ${esc(hm.to_project)} (${esc(hm.status)}, hop ${hm.hop_count})">
                  <span class="mono">h${hm.hop_count}</span>
                  <span>${esc(hm.from_project)}&rarr;${esc(hm.to_project)}</span>
                  ${isTarget ? `<span class="hop-chip-tag">HELD</span>` : ""}
                </button>`;
              })
              .join("")}
          </div>
        </div>
      `
      : "";

  const timelineCards = [...threadMessages]
    .reverse()
    .map((item) => {
      const m = item.message;
      const d = item.delivery;
      const isTarget = m.id === sm.id;
      const isOtherHeld = !isTarget && d.state === "held_owner";
      const isCancelled = Boolean(d.cancelled_at);

      if (isTarget) {
        return `
          <div class="msg-card held held-focus" data-held-focus="true" data-approval-msg-card="${esc(m.id)}">
            <div class="msg-head held-focus-head">
              <div>
                <div class="msg-route">
                  <span class="badge state-held_owner">AWAITING APPROVAL</span>
                  <span class="mono">${esc(m.id)}</span>
                  <span>${formatEndpointHtml(m.from_project, item.from_client_type, item.from_session_title)} &rarr; ${formatEndpointHtml(m.to_project, item.to_client_type, item.to_session_title)}</span>
                  <span class="badge status-${esc(m.status)}">${esc(m.status)}</span>
                  <span class="badge state-held_owner">${esc(d.hold_reason ?? "NEEDS_OWNER")}</span>
                </div>
                ${formatSessionTitlesLine(item.from_session_title, item.to_session_title)}
              </div>
              <span class="mono" style="color:var(--fg-2)">hop ${m.hop_count} &middot; ${esc(relTime(m.created_at))}</span>
            </div>
            <div class="msg-body">${renderMarkdownLite(m.body)}</div>
            <div class="msg-foot">
              <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
                <span>mode: <b>${esc(d.effective_mode)}</b></span>
                ${item.mirror_path ? `<button class="btn btn-sm" data-open-file="${esc(item.mirror_path)}">Open Memo .md</button>` : ""}
              </div>
              <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
                <button class="btn btn-sm" data-copy="${esc(m.id)}" title="Copy message ID (${esc(m.id)})">Copy ID</button>
                <button class="btn btn-sm" data-copy-msg-body="${esc(m.id)}" title="Copy full message text">Copy Message</button>
                <span class="mono" style="color:var(--warn-fg)">Blocked from ${esc(m.to_project)}</span>
              </div>
            </div>
          </div>
        `;
      }

      const isExpanded = state.expandedApprovalHops.has(m.id);
      return `
        <div class="msg-card prior-hop ${isExpanded ? "expanded" : "collapsed"} ${isOtherHeld ? "held" : ""}" data-approval-msg-card="${esc(m.id)}">
          <div class="msg-head prior-hop-head" data-toggle-approval-hop="${esc(m.id)}" role="button" tabindex="0" aria-expanded="${isExpanded ? "true" : "false"}">
            <div style="min-width:0;flex:1">
              <div class="msg-route">
                <span class="prior-chevron">${isExpanded ? "&#9662;" : "&#9656;"}</span>
                <span class="mono">${esc(m.id)}</span>
                <span>${formatEndpointHtml(m.from_project, item.from_client_type, item.from_session_title)} &rarr; ${formatEndpointHtml(m.to_project, item.to_client_type, item.to_session_title)}</span>
                <span class="badge status-${esc(m.status)}">${esc(m.status)}</span>
                ${
                  isCancelled
                    ? `<span class="badge state-failed">CANCELLED</span>`
                    : `<span class="badge state-${esc(d.state)}">${esc(d.state)}</span>`
                }
              </div>
              ${formatSessionTitlesLine(item.from_session_title, item.to_session_title)}
              ${
                !isExpanded
                  ? `<div class="prior-hop-preview">${esc(plainPreview(m.body, 220))}</div>`
                  : ""
              }
            </div>
            <span class="mono" style="color:var(--fg-2);flex-shrink:0">hop ${m.hop_count} &middot; ${esc(relTime(m.created_at))}</span>
          </div>
          ${
            isExpanded
              ? `
                <div class="msg-body">${renderMarkdownLite(m.body)}</div>
                <div class="msg-foot">
                  <div>
                    <span>mode: <b>${esc(d.effective_mode)}</b></span>
                    ${d.acked_at && !isCancelled ? ` &middot; acked ${esc(relTime(d.acked_at))}` : ""}
                    ${d.approved_at ? ` &middot; approved by ${esc(d.approved_by ?? "owner")}` : ""}
                    ${item.mirror_path ? ` &middot; <button class="btn btn-sm" data-open-file="${esc(item.mirror_path)}">Open Memo .md</button>` : ""}
                  </div>
                  <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
                    <button class="btn btn-sm" data-copy="${esc(m.id)}" title="Copy message ID (${esc(m.id)})">Copy ID</button>
                    <button class="btn btn-sm" data-copy-msg-body="${esc(m.id)}" title="Copy full message text">Copy Message</button>
                    <button class="btn btn-sm" data-toggle-approval-hop="${esc(m.id)}">Collapse</button>
                  </div>
                </div>
              `
              : ""
          }
        </div>
      `;
    })
    .join("");

  const hopsSummary = td
    ? `hops ${td.thread.hop_count}/${td.thread.max_hops} · ${td.messages.length} message(s)`
    : state.approvalThreadLoading
      ? `hop ${sm.hop_count} · loading thread...`
      : `hop ${sm.hop_count}`;

  return `
    <div class="split">
      <div class="pane-left">
        <div class="filters">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:6px">
            <span style="font-weight:600;font-size:12.5px">Pending Approvals (${filteredHeld.length}${state.projectFilter !== "ALL" ? `/${allHeld.length}` : ""})</span>
            ${
              state.projectFilter !== "ALL"
                ? `<button class="btn btn-sm" id="btn-clear-project-filter">All Projects</button>`
                : `<span style="font-size:11px;color:var(--fg-2)">Review thread</span>`
            }
          </div>
          ${
            state.projectFilter !== "ALL"
              ? `<div style="font-size:11px;color:var(--fg-2)">Filtered to <b>${esc(state.projectFilter)}</b></div>`
              : ""
          }
        </div>
        <div class="thread-list">${queueCards}</div>
      </div>
      <div class="pane-right">
        <div class="detail-header">
          <div style="min-width:0">
            <div class="detail-title">${esc(sm.topic)}</div>
            <div class="detail-sub">${esc(sm.thread_id)} &middot; ${esc(hopsSummary)}</div>
          </div>
          <div style="display:flex;gap:6px;flex-wrap:wrap">
            ${
              priorMessages.length > 0
                ? `<button class="btn btn-sm" id="btn-toggle-all-approval-hops" data-expand-next="${allPriorExpanded ? "false" : "true"}">${allPriorExpanded ? "Collapse prior hops" : `Expand prior (${priorMessages.length})`}</button>`
                : ""
            }
            <button class="btn btn-sm" data-open-approval-in-inbox="${esc(sm.thread_id)}" data-open-approval-archived="${td?.thread.archived_at ? "true" : "false"}">Open in Inbox</button>
          </div>
        </div>
        <div class="hold-callout">
          <div class="hold-callout-head">
            <span class="badge state-held_owner">${esc(sd.hold_reason ?? "NEEDS_OWNER")}</span>
            <strong>${esc(holdInfo.title)}</strong>
          </div>
          <div class="hold-callout-body">${esc(holdInfo.detail)}</div>
        </div>
        ${hopStripHtml}
        <div class="messages-scroll">
          ${
            state.approvalThreadLoading && !td
              ? `<div class="approval-loading-note">Loading prior thread messages...</div>`
              : ""
          }
          ${timelineCards}
        </div>
        <div class="approval-action-bar">
          <span class="approval-action-note">Hidden from <b>${esc(sm.to_project)}</b> until approved.</span>
          <div style="display:flex;gap:6px;flex-wrap:wrap">
            <button class="btn btn-sm" data-open-approval-in-inbox="${esc(sm.thread_id)}" data-open-approval-archived="${td?.thread.archived_at ? "true" : "false"}">Open in Inbox</button>
            <button class="btn btn-sm btn-danger" data-dismiss="${esc(sm.id)}">Dismiss</button>
            ${
              sd.hold_reason === "MAX_HOPS_EXCEEDED"
                ? `<button class="btn btn-sm btn-primary" data-approve="${esc(sm.id)}" data-approve-extend="20" title="Approve, reset hop_count to 0, and raise this thread's max_hops cap by +20">Approve &amp; +20 Hops</button>`
                : ""
            }
            <button class="btn btn-sm btn-success" data-approve="${esc(sm.id)}">${esc(holdInfo.approveLabel)}</button>
          </div>
        </div>
      </div>
    </div>
  `;
}

function renderSessionsTab(): string {
  const projects = state.snapshot?.projects ?? [];
  const allSessions = state.snapshot?.sessions ?? [];
  const staleCount = allSessions.filter(isStaleSession).length;
  const sessions = state.showStaleSessions
    ? allSessions
    : allSessions.filter((s) => !isStaleSession(s));
  const routePolicies = state.snapshot?.route_policies ?? [];
  const projectOptions = getProjectOptions();

  const routerCfg: RouterExternalConfig = state.snapshot?.router ?? {
    poll_interval_ms: 2000,
    backoff_seconds: [5, 15, 30],
    max_attempts: 20,
    as_user: false,
    spawn_model: "flash",
    external_busy_stale_seconds: 600,
    external_push_mode: "passive",
    notify_on_held: true,
    notify_on_external_wake: true,
    notify_sound: true,
    notify_renudge_minutes: 15,
    ui_port: 4789,
    claude_wake_mode: "bg",
    claude_permission_mode: "acceptEdits",
  };
  const busCfg: BusCoreConfig = state.snapshot?.bus_config ?? {
    default_delivery_mode: "passive",
    max_hops: 4,
    hop_window_minutes: 10,
    inline_body_limit_bytes: 2048,
    inline_batch_limit_bytes: 6144,
  };
  const mirrorCfg: MirrorSettings = state.snapshot?.mirror ?? {
    enabled: Boolean(state.snapshot?.mirror_enabled),
    root_dir: "",
    default_channel: "general",
    filename_template: "YYYY-MM-DD-<NN>-<from>-to-<to>-<slug>.md",
  };

  const projCards = projects
    .map((p) => {
      const isPush = p.delivery_mode === "push";
      const extMode = p.external_push_mode ?? "inherit";
      return `
        <div class="proj-card" style="flex-direction:column;align-items:stretch;gap:8px">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px">
            <div>
              <div style="font-weight:600">
                ${esc(p.alias)}
                ${p.group ? `<span class="badge">${esc(p.group)}</span>` : ""}
                ${p.default_role ? `<span class="badge">role:${esc(p.default_role)}</span>` : ""}
              </div>
              <div style="font-size:11px;color:var(--fg-2)">agy: <b>${esc(p.delivery_mode)}</b> &middot; external: <b>${esc(extMode)}</b></div>
            </div>
            <button class="btn btn-sm ${isPush ? "btn-primary" : ""}" data-toggle-proj-mode="${esc(p.alias)}" data-next-mode="${isPush ? "passive" : "push"}">
              ${isPush ? "Push ON" : "Passive"}
            </button>
          </div>
          <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;font-size:11px;color:var(--fg-2)">
            <span>Claude / Codex:</span>
            <select data-proj-ext-mode="${esc(p.alias)}" aria-label="External push mode for ${esc(p.alias)}" style="font-size:11px;padding:2px 6px">
              <option value="inherit" ${extMode === "inherit" ? "selected" : ""}>Inherit (${esc(routerCfg.external_push_mode)})</option>
              <option value="passive" ${extMode === "passive" ? "selected" : ""}>Passive (hook only)</option>
              <option value="notify" ${extMode === "notify" ? "selected" : ""}>OS Notify</option>
              <option value="wake" ${extMode === "wake" ? "selected" : ""}>Auto-Wake</option>
            </select>
          </div>
          <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;font-size:11px;color:var(--fg-2)">
            <span>Max Hops:</span>
            <select data-proj-max-hops="${esc(p.alias)}" aria-label="Max hops override for ${esc(p.alias)}" style="font-size:11px;padding:2px 6px">
              <option value="inherit" ${p.max_hops == null ? "selected" : ""}>Inherit (${busCfg.max_hops})</option>
              ${[8, 15, 25, 40, 60, 100]
                .concat(
                  p.max_hops != null && ![8, 15, 25, 40, 60, 100].includes(p.max_hops)
                    ? [p.max_hops]
                    : [],
                )
                .sort((a, b) => a - b)
                .map(
                  (v) =>
                    `<option value="${v}" ${p.max_hops === v ? "selected" : ""}>${v} hops</option>`,
                )
                .join("")}
            </select>
          </div>
        </div>
      `;
    })
    .join("");

  const policyRows =
    routePolicies.length === 0
      ? `<tr><td colspan="4" class="empty" style="padding:14px">No route policies configured (default: allow all routes not blocked in policy.json).</td></tr>`
      : routePolicies
          .map((r) => {
            const actionClass =
              r.action === "allow"
                ? "state-acked"
                : r.action === "ask"
                  ? "state-held_owner"
                  : "state-failed";
            return `
              <tr>
                <td class="mono"><b>${esc(r.from)}</b> &rarr; <b>${esc(r.to)}</b></td>
                <td><span class="badge ${actionClass}">${esc(r.action.toUpperCase())}</span></td>
                <td style="color:var(--fg-2)">${r.reason ? esc(r.reason) : `<span style="color:var(--fg-3)">-</span>`}</td>
                <td>
                  <div style="display:flex;gap:4px;flex-wrap:wrap">
                    <button class="btn btn-sm ${r.action === "allow" ? "btn-success" : ""}" data-set-route-action="allow" data-route-from="${esc(r.from)}" data-route-to="${esc(r.to)}" data-route-reason="${esc(r.reason ?? "")}">Allow</button>
                    <button class="btn btn-sm ${r.action === "ask" ? "btn-primary" : ""}" data-set-route-action="ask" data-route-from="${esc(r.from)}" data-route-to="${esc(r.to)}" data-route-reason="${esc(r.reason ?? "")}">Ask</button>
                    <button class="btn btn-sm ${r.action === "deny" ? "btn-danger" : ""}" data-set-route-action="deny" data-route-from="${esc(r.from)}" data-route-to="${esc(r.to)}" data-route-reason="${esc(r.reason ?? "")}">Deny</button>
                    <button class="btn btn-sm" data-delete-route-from="${esc(r.from)}" data-delete-route-to="${esc(r.to)}" title="Remove rule">&times;</button>
                  </div>
                </td>
              </tr>
            `;
          })
          .join("");

  const rows =
    sessions.length === 0
      ? `<tr><td colspan="7" class="empty">No registered sessions yet.</td></tr>`
      : sessions
          .map((s) => {
            const clientType = s.client_type || "antigravity";
            const isExternal = clientType !== "antigravity";
            const clientLabel =
              clientType === "antigravity"
                ? "AGY"
                : clientType === "claude-code"
                  ? "Claude"
                  : clientType === "claude-desktop"
                    ? "Claude Desktop"
                    : clientType === "codex"
                      ? "Codex"
                      : clientType === "cursor"
                        ? "Cursor"
                        : clientType.toUpperCase();
            const dotClass =
              s.run_state === "RUN_STATE_IDLE"
                ? "idle"
                : s.run_state === "RUN_STATE_RUNNING" ||
                    s.run_state === "RUN_STATE_CANCELLING"
                  ? "running"
                  : isExternal
                    ? "idle"
                    : "offline";
            const stateLabel =
              s.run_state === "RUN_STATE_IDLE"
                ? "IDLE"
                : s.run_state === "RUN_STATE_RUNNING"
                  ? "RUNNING"
                  : isExternal
                    ? "READY"
                    : s.run_state === "NOT_FOUND"
                      ? "CLOSED"
                      : "UNKNOWN";
            const displayTitle = fallbackSessionTitle(s);
            return `
              <tr>
                <td>
                  <b>${esc(s.project_alias)}</b>
                  <span class="agent-tag">(${esc(shortAgentLabel(clientType))})</span>
                </td>
                <td>
                  <span class="badge ${isExternal ? "status-PROPOSED" : ""}" style="margin-right:6px">${esc(clientLabel)}</span>
                  ${esc(displayTitle)}
                </td>
                <td><span class="dot ${dotClass}"></span><span class="mono">${stateLabel}</span></td>
                <td>${s.role ? `<span class="badge">${esc(s.role)}</span>` : `<span style="color:var(--fg-3)">-</span>`}</td>
                <td>
                  <button class="btn btn-sm mono" data-copy="${esc(s.conversation_id)}" title="Copy conversation ID">
                    ${esc(s.conversation_id.slice(0, 8))}&hellip;
                  </button>
                </td>
                <td style="color:var(--fg-2)">${esc(relTime(s.last_seen_at))}</td>
                <td>
                  <div style="display:flex;gap:4px;align-items:center">
                    <button class="btn btn-sm" data-toggle-incoming="${esc(s.conversation_id)}" data-next-incoming="${s.accept_incoming ? "false" : "true"}">
                      ${s.accept_incoming ? "Accepting" : "Muted"}
                    </button>
                    <button class="btn btn-sm" data-hide-session="${esc(s.conversation_id)}" title="Hide / archive closed session">&times;</button>
                  </div>
                </td>
              </tr>
            `;
          })
          .join("");

  return `
    <div class="section-scroll">
      <div>
        <h3 class="section-title">Project Delivery Modes</h3>
        <div class="card-grid">${projCards || `<div class="empty">No projects configured in config.json.</div>`}</div>
      </div>
      <div>
        <h3 class="section-title">External Agent Wake &amp; OS Visibility (Claude Code / Codex / Cursor)</h3>
        <div class="proj-card" style="flex-direction:column;align-items:stretch;gap:10px">
          <div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px">
            <div>
              <div style="font-weight:600">Default External Push Mode</div>
              <div style="font-size:11px;color:var(--fg-2)">
                <b>Auto-Wake</b> runs <code>codex queue --resume</code> / <code>claude --bg --resume</code> when idle; <b>OS Notify</b> alerts without auto-running.
              </div>
            </div>
            <div style="display:flex;gap:4px">
              <button class="btn btn-sm ${routerCfg.external_push_mode === "passive" ? "btn-primary" : ""}" data-global-ext-mode="passive">Passive</button>
              <button class="btn btn-sm ${routerCfg.external_push_mode === "notify" ? "btn-primary" : ""}" data-global-ext-mode="notify">OS Notify</button>
              <button class="btn btn-sm ${routerCfg.external_push_mode === "wake" ? "btn-primary" : ""}" data-global-ext-mode="wake">Auto-Wake</button>
            </div>
          </div>
          <div style="display:flex;align-items:center;flex-wrap:wrap;gap:14px;font-size:12px">
            <label style="display:inline-flex;align-items:center;gap:6px;cursor:pointer">
              <input type="checkbox" id="chk-notify-held" ${routerCfg.notify_on_held ? "checked" : ""} />
              <span>OS Alert on Owner Gates (<code>NEEDS-OWNER</code> / <code>max_hops</code> / <code>ask</code>)</span>
            </label>
            <label style="display:inline-flex;align-items:center;gap:6px;cursor:pointer">
              <input type="checkbox" id="chk-notify-wake" ${routerCfg.notify_on_external_wake ? "checked" : ""} />
              <span>OS Alert when External Session Wakes</span>
            </label>
            <label style="display:inline-flex;align-items:center;gap:6px;cursor:pointer">
              <input type="checkbox" id="chk-notify-sound" ${routerCfg.notify_sound !== false ? "checked" : ""} />
              <span>Sound on Owner Gates</span>
            </label>
            <label style="display:inline-flex;align-items:center;gap:6px">
              <span>Re-nudge:</span>
              <select id="sel-notify-renudge" style="font-size:11.5px;padding:2px 6px">
                <option value="0" ${(routerCfg.notify_renudge_minutes ?? 15) === 0 ? "selected" : ""}>Off</option>
                <option value="10" ${(routerCfg.notify_renudge_minutes ?? 15) === 10 ? "selected" : ""}>After 10m</option>
                <option value="15" ${(routerCfg.notify_renudge_minutes ?? 15) === 15 ? "selected" : ""}>After 15m</option>
                <option value="30" ${(routerCfg.notify_renudge_minutes ?? 15) === 30 ? "selected" : ""}>After 30m</option>
                <option value="60" ${(routerCfg.notify_renudge_minutes ?? 15) === 60 ? "selected" : ""}>After 60m</option>
              </select>
            </label>
            <label style="display:inline-flex;align-items:center;gap:6px">
              <span>Claude Wake:</span>
              <select id="sel-claude-wake-mode" style="font-size:11.5px;padding:2px 6px">
                <option value="bg" ${routerCfg.claude_wake_mode === "bg" ? "selected" : ""}>Background (--bg --resume)</option>
                <option value="print" ${routerCfg.claude_wake_mode === "print" ? "selected" : ""}>Headless (-p --resume)</option>
              </select>
            </label>
            <label style="display:inline-flex;align-items:center;gap:6px">
              <span>Claude Permission:</span>
              <select id="sel-claude-perm-mode" style="font-size:11.5px;padding:2px 6px">
                ${(["acceptEdits", "auto", "plan", "manual", "dontAsk"] as const)
                  .map(
                    (pm) =>
                      `<option value="${pm}" ${routerCfg.claude_permission_mode === pm ? "selected" : ""}>${pm}</option>`,
                  )
                  .join("")}
              </select>
            </label>
          </div>
        </div>
      </div>
      <div>
        <h3 class="section-title">Global Bus, Router &amp; Mirror Settings (config.json)</h3>
        <form id="bus-config-form" class="retention-box" style="margin-top:0">
          <div class="config-group-label">Messaging &amp; Loop Guardrails</div>
          <div class="retention-grid">
            <div class="field">
              <label>Max Hops (per window/thread, 1–200)</label>
              <input type="number" name="max_hops" min="1" max="200" value="${busCfg.max_hops}" required />
            </div>
            <div class="field">
              <label title="Sliding burst window: only pauses if max_hops replies happen within this window (0 = classic total count)">Hop Window (min, 0=total)</label>
              <input type="number" name="hop_window_minutes" min="0" max="1440" value="${busCfg.hop_window_minutes ?? 10}" required />
            </div>
            <div class="field">
              <label>Default Delivery Mode</label>
              <select name="default_delivery_mode">
                <option value="passive" ${busCfg.default_delivery_mode === "passive" ? "selected" : ""}>passive</option>
                <option value="push" ${busCfg.default_delivery_mode === "push" ? "selected" : ""}>push</option>
              </select>
            </div>
            <div class="field">
              <label>Inline Body Limit (bytes)</label>
              <input type="number" name="inline_body_limit_bytes" min="256" max="1048576" value="${busCfg.inline_body_limit_bytes}" required />
            </div>
            <div class="field">
              <label>Inline Batch Limit (bytes)</label>
              <input type="number" name="inline_batch_limit_bytes" min="512" max="2097152" value="${busCfg.inline_batch_limit_bytes}" required />
            </div>
          </div>
          <div class="config-group-label">Push Router Engine</div>
          <div class="retention-grid">
            <div class="field">
              <label>Poll Interval (ms, min 200)</label>
              <input type="number" name="poll_interval_ms" min="200" max="60000" value="${routerCfg.poll_interval_ms ?? 2000}" required />
            </div>
            <div class="field">
              <label>Max Delivery Attempts</label>
              <input type="number" name="max_attempts" min="1" max="200" value="${routerCfg.max_attempts ?? 20}" required />
            </div>
            <div class="field">
              <label>Backoff Schedule (sec, CSV)</label>
              <input type="text" name="backoff_seconds" value="${esc((routerCfg.backoff_seconds ?? [5, 15, 30]).join(", "))}" required />
            </div>
            <div class="field">
              <label>External Busy Stale (sec)</label>
              <input type="number" name="external_busy_stale_seconds" min="30" max="86400" value="${routerCfg.external_busy_stale_seconds ?? 600}" required />
            </div>
            <div class="field">
              <label>Embedded UI / Tray Port (0=off)</label>
              <input type="number" name="ui_port" min="0" max="65535" value="${routerCfg.ui_port ?? 4789}" required />
            </div>
            <div class="field">
              <label>Spawn Model</label>
              <input type="text" name="spawn_model" value="${esc(routerCfg.spawn_model ?? "flash")}" required />
            </div>
          </div>
          <div class="config-group-label">Markdown Mirror (Append-Only)</div>
          <div class="retention-grid">
            <div class="field">
              <label>Mirror Root Directory</label>
              <input type="text" name="mirror_root_dir" value="${esc(mirrorCfg.root_dir ?? "")}" placeholder="~/.config/agy-messenger/exports" />
            </div>
            <div class="field">
              <label>Default Channel</label>
              <input type="text" name="mirror_default_channel" value="${esc(mirrorCfg.default_channel)}" />
            </div>
            <div class="field">
              <label>Filename Template</label>
              <input type="text" name="mirror_filename_template" value="${esc(mirrorCfg.filename_template)}" />
            </div>
          </div>
          <div class="retention-actions">
            <label class="check-label">
              <input type="checkbox" name="apply_max_hops_to_active_threads" checked />
              Apply <code>max_hops</code> to existing active threads
            </label>
            <label class="check-label">
              <input type="checkbox" name="mirror_enabled" ${mirrorCfg.enabled ? "checked" : ""} />
              Enable Markdown mirror
            </label>
            <label class="check-label">
              <input type="checkbox" name="as_user" ${routerCfg.as_user ? "checked" : ""} />
              Deliver <code>as_user</code>
            </label>
            <button type="submit" class="btn btn-sm btn-primary" style="margin-left:auto">Save Configuration</button>
          </div>
          <div style="font-size:11px;color:var(--fg-2)">
            Persists immediately to <code>config.json</code>. Restart <b>AgentMesh Push Router</b> if changing poll interval or UI port.
          </div>
        </form>
      </div>
      <div>
        <h3 class="section-title">Route Governance Policies (allow / ask / deny)</h3>
        ${
          state.snapshot?.policy_load_error
            ? `<div class="proj-card" style="border-color:var(--danger-fg);color:var(--danger-fg)">Policy load error (failing closed): ${esc(state.snapshot.policy_load_error)}</div>`
            : ""
        }
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Route (From &rarr; To)</th>
                <th>Action</th>
                <th>Reason</th>
                <th>Controls</th>
              </tr>
            </thead>
            <tbody>${policyRows}</tbody>
          </table>
        </div>
        <form id="route-policy-form" class="policy-add-row">
          <select name="from" aria-label="From project">
            <option value="*">* (any sender)</option>
            ${projectOptions.map((p) => `<option value="${esc(p)}">${esc(p)}</option>`).join("")}
          </select>
          <span style="color:var(--fg-2)">&rarr;</span>
          <select name="to" aria-label="To project">
            <option value="*">* (any target)</option>
            ${projectOptions.map((p) => `<option value="${esc(p)}">${esc(p)}</option>`).join("")}
          </select>
          <select name="action" aria-label="Action">
            <option value="ask">ASK (hold for approval)</option>
            <option value="deny">DENY (hard block)</option>
            <option value="allow">ALLOW</option>
          </select>
          <input type="text" name="reason" placeholder="Optional reason (e.g. prod gate)" />
          <button type="submit" class="btn btn-primary btn-sm">Save Rule</button>
        </form>
      </div>
      <div>
        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:6px;flex-wrap:wrap">
          <h3 class="section-title" style="margin:0">Registered Agent Sessions (${sessions.length}${staleCount > 0 && !state.showStaleSessions ? ` active · ${staleCount} stale hidden` : ""})</h3>
          ${
            staleCount > 0
              ? `<button class="btn btn-sm" id="btn-toggle-stale-sessions">${state.showStaleSessions ? "Hide stale (&gt;24h)" : `Show stale (${staleCount})`}</button>`
              : ""
          }
        </div>
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Project</th>
                <th>Session</th>
                <th>Live State</th>
                <th>Role</th>
                <th>Conversation ID</th>
                <th>Last Seen</th>
                <th>Routing</th>
              </tr>
            </thead>
            <tbody>${rows}</tbody>
          </table>
        </div>
      </div>
    </div>
  `;
}

function renderAuditTab(): string {
  const events = state.snapshot?.recent_audit ?? [];
  const stats = state.snapshot?.storage_stats;
  const ret = state.snapshot?.retention;
  const lastRet = state.lastRetentionResult;

  const statsHtml = stats
    ? `
      <div class="card-grid">
        <div class="proj-card">
          <div>
            <div style="font-size:11px;color:var(--fg-2)">SQLite + WAL Size</div>
            <div style="font-weight:600;font-size:14px">${esc(formatBytes(stats.db_size_bytes + stats.wal_size_bytes))}</div>
          </div>
          <span class="mono" style="color:var(--fg-2)">DB ${esc(formatBytes(stats.db_size_bytes))}</span>
        </div>
        <div class="proj-card">
          <div>
            <div style="font-size:11px;color:var(--fg-2)">Active / Archived Threads</div>
            <div style="font-weight:600;font-size:14px">${stats.active_threads} / ${stats.archived_threads}</div>
          </div>
          <span class="mono" style="color:var(--fg-2)">${stats.total_messages} msgs</span>
        </div>
        <div class="proj-card">
          <div>
            <div style="font-size:11px;color:var(--fg-2)">Active / Hidden Sessions</div>
            <div style="font-weight:600;font-size:14px">${stats.active_sessions} / ${stats.hidden_subagent_sessions}</div>
          </div>
          <span class="mono" style="color:var(--fg-2)">top-level</span>
        </div>
        <div class="proj-card">
          <div>
            <div style="font-size:11px;color:var(--fg-2)">AgentMesh Version</div>
            <div style="font-weight:600;font-size:14px">v${esc(APP_VERSION)}</div>
          </div>
          <span class="mono" style="color:var(--fg-2)">${BUILD_COMMIT ? esc(BUILD_COMMIT) : "local"}</span>
        </div>
      </div>
    `
    : "";

  const retFormHtml = ret
    ? `
      <form id="retention-form" class="retention-box">
        <div class="retention-grid">
          <div class="field">
            <label>Archive completed threads after (days, 0=off)</label>
            <input type="number" name="archive_after_days" min="0" max="3650" value="${ret.archive_after_days}" />
          </div>
          <div class="field">
            <label>Purge archived threads after (days, 0=off)</label>
            <input type="number" name="purge_after_days" min="0" max="3650" value="${ret.purge_after_days}" />
          </div>
          <div class="field">
            <label>Prune hidden subagents after (days, 0=off)</label>
            <input type="number" name="prune_stale_sessions_after_days" min="0" max="3650" value="${ret.prune_stale_sessions_after_days}" />
          </div>
        </div>
        <div class="retention-actions">
          <label class="check-label">
            <input type="checkbox" name="auto_run_in_router" ${ret.auto_run_in_router ? "checked" : ""} />
            Auto-run hourly in sidecar
          </label>
          <label class="check-label">
            <input type="checkbox" name="export_markdown_before_purge" ${ret.export_markdown_before_purge ? "checked" : ""} />
            Export Markdown before purge
          </label>
          <div style="margin-left:auto;display:flex;gap:6px;flex-wrap:wrap">
            <button type="submit" class="btn btn-sm">Save Policy</button>
            <button type="button" class="btn btn-sm" id="btn-retention-dryrun">Preview (Dry Run)</button>
            <button type="button" class="btn btn-sm btn-primary" id="btn-retention-run">Run Now</button>
          </div>
        </div>
        ${
          lastRet
            ? `<div class="mono" style="margin-top:6px;color:var(--fg-2)">
                ${lastRet.dry_run ? "[DRY RUN]" : "[EXECUTED]"} archive=${lastRet.archived_thread_ids.length} thread(s), purge=${lastRet.purged_thread_ids.length} thread(s) (${lastRet.purged_messages_count} msgs, exported=${lastRet.exported_before_purge_count}), pruned_sessions=${lastRet.pruned_sessions_count}${lastRet.reclaimed_wal ? ", WAL compacted" : ""}
              </div>`
            : ""
        }
      </form>
    `
    : "";

  const rows =
    events.length === 0
      ? `<tr><td colspan="3" class="empty">No audit events recorded yet.</td></tr>`
      : events
          .map((ev) => {
            const { timestamp, event, ...rest } = ev;
            const badgeClass =
              event === "policy_rejected"
                ? "state-failed"
                : event.includes("approved") || event.includes("dispatched")
                  ? "state-acked"
                  : event.includes("held")
                    ? "state-held_owner"
                    : "";
            return `
              <tr>
                <td class="mono" style="white-space:nowrap;color:var(--fg-2)">${esc(relTime(timestamp))}</td>
                <td><span class="badge ${badgeClass}">${esc(event)}</span></td>
                <td class="mono" style="word-break:break-word;color:var(--fg-2)">${esc(JSON.stringify(rest))}</td>
              </tr>
            `;
          })
          .join("");

  return `
    <div class="section-scroll">
      <div>
        <h3 class="section-title">Storage &amp; Retention Policy (Archive &rarr; Purge)</h3>
        ${statsHtml}
        ${retFormHtml}
      </div>
      <div>
        <h3 class="section-title">Recent Audit Events</h3>
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>When</th>
                <th>Event</th>
                <th>Metadata (payloads never logged)</th>
              </tr>
            </thead>
            <tbody>${rows}</tbody>
          </table>
        </div>
      </div>
    </div>
  `;
}

function renderComposeModal(): string {
  if (!state.composeOpen) return "";
  const projects = getProjectOptions();
  return `
    <div class="modal-backdrop" id="compose-backdrop">
      <form class="modal" id="compose-form">
        <div class="modal-head">
          <span>Compose Owner Message</span>
          <button type="button" class="btn btn-sm" id="btn-close-compose">&times;</button>
        </div>
        <div class="modal-body">
          <div class="field-grid">
            <div class="field">
              <label>To Project</label>
              <select name="to_project" required>
                ${projects.map((p) => `<option value="${esc(p)}">${esc(p)}</option>`).join("")}
              </select>
            </div>
            <div class="field">
              <label>Delivery Mode</label>
              <select name="delivery_mode">
                <option value="auto">auto (project default)</option>
                <option value="push">push (wake idle session)</option>
                <option value="passive">passive (next turn)</option>
              </select>
            </div>
          </div>
          <div class="field-grid">
            <div class="field">
              <label>Topic</label>
              <input type="text" name="topic" placeholder="e.g. schema-v2-sync" required />
            </div>
            <div class="field">
              <label>Status</label>
              <select name="status">
                <option value="OPEN">OPEN</option>
                <option value="PROPOSED">PROPOSED</option>
                <option value="AGREED">AGREED</option>
                <option value="CLOSED">CLOSED</option>
              </select>
            </div>
          </div>
          <div class="field">
            <label>Undo Window</label>
            <select name="delay_seconds">
              <option value="0">Send immediately</option>
              <option value="5">5-second undo window</option>
              <option value="10">10-second undo window</option>
            </select>
          </div>
          <div class="field">
            <label>Message (Markdown)</label>
            <textarea name="body" rows="5" placeholder="Write instructions or handoff details..." required></textarea>
          </div>
        </div>
        <div class="modal-foot">
          <button type="button" class="btn" id="btn-cancel-compose">Cancel</button>
          <button type="submit" class="btn btn-primary">Send Message</button>
        </div>
      </form>
    </div>
  `;
}

function render(): void {
  const root = document.getElementById("app");
  if (!root) return;

  // Preserve scroll positions and search input focus across periodic refreshes
  const savedThreadScroll = root.querySelector<HTMLElement>(".thread-list")?.scrollTop ?? 0;
  const savedMessagesScroll = root.querySelector<HTMLElement>(".messages-scroll")?.scrollTop ?? 0;
  const savedSectionScroll = root.querySelector<HTMLElement>(".section-scroll")?.scrollTop ?? 0;
  const activeEl = document.activeElement;
  const searchWasFocused =
    activeEl instanceof HTMLInputElement && activeEl.id === "inbox-search-input";
  const searchSelStart = searchWasFocused ? activeEl.selectionStart : null;
  const searchSelEnd = searchWasFocused ? activeEl.selectionEnd : null;

  const heldCount = state.snapshot?.held_messages.length ?? 0;
  const unreadCount = (state.snapshot?.threads ?? [])
    .filter((t) => !t.archived_at)
    .reduce((sum, t) => sum + t.unread_count, 0);
  const sessionCount = (state.snapshot?.sessions ?? []).filter(
    (s) => !isStaleSession(s),
  ).length;

  updateDocumentAttentionBadge(heldCount, unreadCount);

  const firstHeld = state.snapshot?.held_messages[0] ?? null;
  const attentionBannerHtml =
    heldCount > 0 && state.tab !== "approvals" && firstHeld
      ? `<div class="attention-banner" role="alert">
          <div class="attention-banner-text">
            <span class="attention-dot"></span>
            <strong>${heldCount} approval${heldCount === 1 ? "" : "s"} awaiting review</strong>
            <span class="mono">${esc(firstHeld.message.id)}</span>
            <span>${esc(firstHeld.message.from_project)} &rarr; ${esc(firstHeld.message.to_project)}</span>
            <span class="badge state-held_owner">${esc(firstHeld.delivery.hold_reason ?? firstHeld.message.status)}</span>
            ${heldCount > 1 ? `<span style="color:var(--fg-2)">+${heldCount - 1} more</span>` : ""}
          </div>
          <button class="btn btn-sm btn-warn" data-review-approval-msg="${esc(firstHeld.message.id)}" data-review-approval-thread="${esc(firstHeld.message.thread_id)}">Review Now &rarr;</button>
        </div>`
      : "";

  let tabBody = "";
  if (!state.snapshot) {
    tabBody = `<div class="empty">Loading AgentMeshMessenger state...</div>`;
  } else if (state.tab === "inbox") {
    tabBody = renderInboxTab();
  } else if (state.tab === "approvals") {
    tabBody = renderApprovalsTab();
  } else if (state.tab === "sessions") {
    tabBody = renderSessionsTab();
  } else if (state.tab === "analytics") {
    tabBody = renderAnalyticsTab({
      report: state.analyticsReport,
      loading: state.analyticsLoading,
      datePreset: state.analyticsDatePreset,
      customDateFrom: state.analyticsCustomFrom,
      customDateTo: state.analyticsCustomTo,
      projectFilter: state.analyticsProjectFilter,
      includeArchived: state.analyticsIncludeArchived,
      threadSort: state.analyticsThreadSort,
      projects: getProjectOptions(),
      lastExport: state.lastAnalyticsExport,
    });
  } else {
    tabBody = renderAuditTab();
  }

  root.innerHTML = `
    <div class="topbar">
      <div class="brand">
        <div class="brand-mark">AM</div>
        <div class="brand-title">AgentMeshMessenger</div>
        <span class="brand-version" title="AgentMeshMessenger v${esc(APP_VERSION)}${BUILD_COMMIT ? ` (${esc(BUILD_COMMIT)})` : ""}">v${esc(APP_VERSION)}</span>
      </div>
      <div class="topbar-actions">
        ${
          isStandaloneMode
            ? `<button class="btn" id="btn-toggle-theme" title="Switch theme">${standaloneTheme === "dark" ? "Light" : "Dark"}</button>`
            : ""
        }
        <button class="btn" id="btn-refresh" ${state.busy ? "disabled" : ""}>Refresh</button>
        <button class="btn btn-primary" id="btn-open-compose">+ Compose</button>
      </div>
    </div>
    <div class="tabbar">
      <button class="tab-btn ${state.tab === "inbox" ? "active" : ""}" data-tab="inbox">
        Inbox ${unreadCount > 0 ? `<span class="count-pill info">${unreadCount}</span>` : ""}
      </button>
      <button class="tab-btn ${state.tab === "approvals" ? "active" : ""}" data-tab="approvals">
        Approvals ${heldCount > 0 ? `<span class="count-pill warn">${heldCount}</span>` : `<span class="count-pill">0</span>`}
      </button>
      <button class="tab-btn ${state.tab === "sessions" ? "active" : ""}" data-tab="sessions">
        Sessions <span class="count-pill">${sessionCount}</span>
      </button>
      <button class="tab-btn ${state.tab === "analytics" ? "active" : ""}" data-tab="analytics">
        Analytics
      </button>
      <button class="tab-btn ${state.tab === "audit" ? "active" : ""}" data-tab="audit">
        Audit &amp; Storage
      </button>
    </div>
    ${attentionBannerHtml}
    <div class="main">${tabBody}</div>
    ${renderComposeModal()}
    ${
      state.toast
        ? `<div class="toast ${state.toast.isError ? "error" : ""} ${state.toast.isWarn ? "warn" : ""}">
            <span>${esc(state.toast.text)}</span>
            ${state.toast.reviewMsgId && state.toast.reviewThreadId ? ` <button class="btn btn-sm btn-warn" style="margin-left:8px" data-review-approval-msg="${esc(state.toast.reviewMsgId)}" data-review-approval-thread="${esc(state.toast.reviewThreadId)}">Review</button>` : ""}
            ${state.toast.undoMsgId ? ` <button class="btn btn-sm btn-danger" style="margin-left:8px" data-cancel-delayed="${esc(state.toast.undoMsgId)}">Undo</button>` : ""}
          </div>`
        : ""
    }
  `;

  const nextThreadList = root.querySelector<HTMLElement>(".thread-list");
  if (nextThreadList) nextThreadList.scrollTop = savedThreadScroll;
  const nextMessagesScroll = root.querySelector<HTMLElement>(".messages-scroll");
  if (nextMessagesScroll) {
    if (state.pendingScrollInboxTop && state.tab === "inbox") {
      state.pendingScrollInboxTop = false;
      nextMessagesScroll.scrollTop = 0;
    } else {
      nextMessagesScroll.scrollTop = savedMessagesScroll;
    }
  }
  const nextSectionScroll = root.querySelector<HTMLElement>(".section-scroll");
  if (nextSectionScroll) nextSectionScroll.scrollTop = savedSectionScroll;

  if (
    state.pendingScrollToHeldApproval &&
    state.tab === "approvals" &&
    !state.approvalThreadLoading &&
    nextMessagesScroll
  ) {
    const heldCard = nextMessagesScroll.querySelector<HTMLElement>('[data-held-focus="true"]');
    if (heldCard) {
      state.pendingScrollToHeldApproval = false;
      const containerRect = nextMessagesScroll.getBoundingClientRect();
      const cardRect = heldCard.getBoundingClientRect();
      const desiredTop =
        nextMessagesScroll.scrollTop + (cardRect.top - containerRect.top) - 12;
      nextMessagesScroll.scrollTop = Math.max(0, desiredTop);
    }
  }

  if (searchWasFocused) {
    const nextSearch = document.getElementById("inbox-search-input");
    if (nextSearch instanceof HTMLInputElement) {
      nextSearch.focus();
      if (searchSelStart !== null && searchSelEnd !== null) {
        try {
          nextSearch.setSelectionRange(searchSelStart, searchSelEnd);
        } catch {
          // Ignore selection errors on unsupported input types
        }
      }
    }
  }

  bindEvents();
}

function bindEvents(): void {
  document.getElementById("btn-refresh")?.addEventListener("click", () => {
    void refreshAll(false);
  });

  document.getElementById("btn-toggle-theme")?.addEventListener("click", () => {
    standaloneTheme = standaloneTheme === "dark" ? "light" : "dark";
    applyDocumentTheme(standaloneTheme);
    render();
  });

  document.getElementById("btn-open-compose")?.addEventListener("click", () => {
    state.composeOpen = true;
    render();
  });

  document.getElementById("btn-close-compose")?.addEventListener("click", () => {
    state.composeOpen = false;
    render();
  });

  document.getElementById("btn-cancel-compose")?.addEventListener("click", () => {
    state.composeOpen = false;
    render();
  });

  document.querySelectorAll<HTMLElement>("[data-tab]").forEach((el) => {
    el.addEventListener("click", () => {
      state.tab = el.dataset.tab as ActiveTab;
      if (state.tab === "analytics") {
        void refreshAnalytics(false);
        return;
      }
      if (state.tab === "approvals") {
        const visibleHeld = getFilteredHeldMessages();
        if (visibleHeld.length > 0) {
          const target =
            visibleHeld.find((h) => h.message.id === state.selectedApprovalMsgId) ??
            visibleHeld[0]!;
          if (
            !state.approvalThreadDetail ||
            state.approvalThreadDetail.thread.thread_id !== target.message.thread_id
          ) {
            void selectApproval(target.message.id, target.message.thread_id, false);
            return;
          }
          state.selectedApprovalMsgId = target.message.id;
          state.pendingScrollToHeldApproval = true;
        }
      }
      render();
    });
  });

  document.querySelectorAll<HTMLElement>("[data-analytics-preset]").forEach((el) => {
    el.addEventListener("click", () => {
      state.analyticsDatePreset = el.dataset.analyticsPreset as AnalyticsDatePreset;
      state.lastAnalyticsExport = null;
      void refreshAnalytics(false);
    });
  });

  document.getElementById("analytics-date-from")?.addEventListener("change", (ev) => {
    state.analyticsCustomFrom = (ev.target as HTMLInputElement).value;
    state.lastAnalyticsExport = null;
    void refreshAnalytics(false);
  });

  document.getElementById("analytics-date-to")?.addEventListener("change", (ev) => {
    state.analyticsCustomTo = (ev.target as HTMLInputElement).value;
    state.lastAnalyticsExport = null;
    void refreshAnalytics(false);
  });

  document.getElementById("analytics-project-filter")?.addEventListener("change", (ev) => {
    state.analyticsProjectFilter = (ev.target as HTMLSelectElement).value;
    state.lastAnalyticsExport = null;
    void refreshAnalytics(false);
  });

  document.getElementById("analytics-include-archived")?.addEventListener("change", (ev) => {
    state.analyticsIncludeArchived = (ev.target as HTMLInputElement).checked;
    state.lastAnalyticsExport = null;
    void refreshAnalytics(false);
  });

  document.getElementById("btn-export-analytics-csv")?.addEventListener("click", () => {
    void handleExportAnalytics("csv");
  });

  document.getElementById("btn-export-analytics-json")?.addEventListener("click", () => {
    void handleExportAnalytics("json");
  });

  document.querySelectorAll<HTMLElement>("[data-analytics-sort]").forEach((el) => {
    el.addEventListener("click", () => {
      state.analyticsThreadSort = el.dataset.analyticsSort as AnalyticsThreadSort;
      render();
    });
  });

  document.querySelectorAll<HTMLElement>("[data-drill-thread]").forEach((el) => {
    el.addEventListener("click", () => {
      const tid = el.dataset.drillThread;
      const isArchived = el.dataset.drillArchived === "true";
      if (!tid) return;
      state.tab = "inbox";
      state.datePreset = "ALL";
      state.projectFilter = "ALL";
      state.statusFilter = isArchived ? "ARCHIVED" : "ALL";
      void selectThread(tid);
    });
  });

  document.getElementById("inbox-search-input")?.addEventListener("input", (ev) => {
    state.searchQuery = (ev.target as HTMLInputElement).value;
    void runInboxSearch(false);
  });

  document.getElementById("inbox-search-input")?.addEventListener("keydown", (ev) => {
    if ((ev as KeyboardEvent).key === "Enter") {
      ev.preventDefault();
      void runInboxSearch(true);
    } else if ((ev as KeyboardEvent).key === "Escape") {
      state.searchQuery = "";
      state.searchResponse = null;
      state.searchLoading = false;
      render();
    }
  });

  const clearSearch = () => {
    state.searchQuery = "";
    state.searchResponse = null;
    state.searchLoading = false;
    render();
  };
  document.getElementById("btn-clear-search")?.addEventListener("click", clearSearch);
  document.getElementById("btn-clear-search-empty")?.addEventListener("click", clearSearch);

  document.getElementById("project-filter")?.addEventListener("change", (ev) => {
    state.projectFilter = (ev.target as HTMLSelectElement).value;
    if (state.searchQuery.trim()) {
      void runInboxSearch(true);
      return;
    }
    const filtered = getFilteredThreads();
    if (
      filtered.length > 0 &&
      !filtered.some((t) => t.thread_id === state.selectedThreadId)
    ) {
      void selectThread(filtered[0]!.thread_id);
      return;
    }
    if (filtered.length === 0) {
      state.selectedThreadId = null;
      state.threadDetail = null;
    }
    render();
  });

  document.getElementById("btn-clear-project-filter")?.addEventListener("click", () => {
    state.projectFilter = "ALL";
    if (state.tab === "approvals") {
      const visibleHeld = getFilteredHeldMessages();
      if (visibleHeld.length > 0 && !state.selectedApprovalMsgId) {
        void selectApproval(visibleHeld[0]!.message.id, visibleHeld[0]!.message.thread_id, false);
        return;
      }
    }
    render();
  });

  document.querySelectorAll<HTMLElement>("[data-review-approval-msg]").forEach((el) => {
    el.addEventListener("click", () => {
      const msgId = el.dataset.reviewApprovalMsg;
      const threadId = el.dataset.reviewApprovalThread;
      state.tab = "approvals";
      state.toast = null;
      if (msgId && threadId) {
        void selectApproval(msgId, threadId, false);
        return;
      }
      render();
    });
  });

  document.querySelectorAll<HTMLElement>("[data-select-approval-msg]").forEach((el) => {
    el.addEventListener("click", () => {
      const msgId = el.dataset.selectApprovalMsg;
      const threadId = el.dataset.selectApprovalThread;
      if (msgId && threadId) {
        void selectApproval(msgId, threadId, false);
      }
    });
  });

  document.querySelectorAll<HTMLElement>("[data-toggle-approval-hop]").forEach((el) => {
    const toggle = () => {
      const msgId = el.dataset.toggleApprovalHop;
      if (!msgId) return;
      if (state.expandedApprovalHops.has(msgId)) {
        state.expandedApprovalHops.delete(msgId);
      } else {
        state.expandedApprovalHops.add(msgId);
      }
      render();
    };
    el.addEventListener("click", toggle);
    el.addEventListener("keydown", (ev) => {
      if ((ev as KeyboardEvent).key === "Enter" || (ev as KeyboardEvent).key === " ") {
        ev.preventDefault();
        toggle();
      }
    });
  });

  document.getElementById("btn-toggle-all-approval-hops")?.addEventListener("click", (ev) => {
    const btn = ev.currentTarget as HTMLElement;
    const expandAll = btn.dataset.expandNext === "true";
    const msgs = state.approvalThreadDetail?.messages ?? [];
    state.expandedApprovalHops.clear();
    if (expandAll) {
      for (const item of msgs) {
        if (item.message.id !== state.selectedApprovalMsgId) {
          state.expandedApprovalHops.add(item.message.id);
        }
      }
    }
    render();
  });

  document.querySelectorAll<HTMLElement>("[data-jump-approval-msg]").forEach((el) => {
    el.addEventListener("click", () => {
      const msgId = el.dataset.jumpApprovalMsg;
      if (!msgId) return;
      if (msgId !== state.selectedApprovalMsgId) {
        state.expandedApprovalHops.add(msgId);
        render();
      }
      const scroller = document.querySelector<HTMLElement>(".messages-scroll");
      const card = scroller?.querySelector<HTMLElement>(
        `[data-approval-msg-card="${CSS.escape(msgId)}"]`,
      );
      if (scroller && card) {
        const containerRect = scroller.getBoundingClientRect();
        const cardRect = card.getBoundingClientRect();
        const targetTop = scroller.scrollTop + (cardRect.top - containerRect.top) - 10;
        scroller.scrollTop = Math.max(0, targetTop);
      }
    });
  });

  document.querySelectorAll<HTMLElement>("[data-open-approval-in-inbox]").forEach((el) => {
    el.addEventListener("click", () => {
      const tid = el.dataset.openApprovalInInbox;
      const isArchived = el.dataset.openApprovalArchived === "true";
      if (!tid) return;
      state.tab = "inbox";
      state.datePreset = "ALL";
      state.projectFilter = "ALL";
      state.statusFilter = isArchived ? "ARCHIVED" : "ALL";
      void selectThread(tid);
    });
  });

  document.querySelectorAll<HTMLElement>("[data-date-preset]").forEach((el) => {
    el.addEventListener("click", () => {
      state.datePreset = el.dataset.datePreset as DatePreset;
      const filtered = getFilteredThreads();
      if (
        filtered.length > 0 &&
        !filtered.some((t) => t.thread_id === state.selectedThreadId)
      ) {
        void selectThread(filtered[0]!.thread_id);
        return;
      }
      if (filtered.length === 0) {
        state.selectedThreadId = null;
        state.threadDetail = null;
      }
      render();
    });
  });

  document.getElementById("date-from")?.addEventListener("change", (ev) => {
    state.customDateFrom = (ev.target as HTMLInputElement).value;
    render();
  });

  document.getElementById("date-to")?.addEventListener("change", (ev) => {
    state.customDateTo = (ev.target as HTMLInputElement).value;
    render();
  });

  document.querySelectorAll<HTMLElement>("[data-status-filter]").forEach((el) => {
    el.addEventListener("click", () => {
      state.statusFilter = el.dataset.statusFilter as StatusFilter;
      const filtered = getFilteredThreads();
      if (
        filtered.length > 0 &&
        !filtered.some((t) => t.thread_id === state.selectedThreadId)
      ) {
        void selectThread(filtered[0]!.thread_id);
        return;
      }
      if (filtered.length === 0) {
        state.selectedThreadId = null;
        state.threadDetail = null;
      }
      render();
    });
  });

  document.querySelectorAll<HTMLElement>("[data-archive-thread]").forEach((el) => {
    el.addEventListener("click", () => {
      const tid = el.dataset.archiveThread;
      const next = el.dataset.archiveNext === "true";
      if (tid) void handleArchiveThread(tid, next);
    });
  });

  document.getElementById("btn-toggle-thread-unread")?.addEventListener("click", () => {
    state.threadUnreadOnly = !state.threadUnreadOnly;
    render();
  });

  document.querySelectorAll<HTMLElement>("[data-mark-thread-read]").forEach((el) => {
    el.addEventListener("click", () => {
      const tid = el.dataset.markThreadRead;
      if (tid) void handleMarkThreadRead(tid);
    });
  });

  document.querySelectorAll<HTMLElement>("[data-close-thread-silent]").forEach((el) => {
    el.addEventListener("click", () => {
      const tid = el.dataset.closeThreadSilent;
      if (tid) void handleCloseThreadSilently(tid);
    });
  });

  document.getElementById("btn-retention-dryrun")?.addEventListener("click", () => {
    void handleRunRetention(true);
  });

  document.getElementById("btn-retention-run")?.addEventListener("click", () => {
    void handleRunRetention(false);
  });

  document.getElementById("retention-form")?.addEventListener("submit", (ev) => {
    ev.preventDefault();
    const form = ev.target as HTMLFormElement;
    const fd = new FormData(form);
    const archiveDays = Number(fd.get("archive_after_days") ?? 30);
    const purgeDays = Number(fd.get("purge_after_days") ?? 180);
    const pruneSessDays = Number(fd.get("prune_stale_sessions_after_days") ?? 14);
    const autoRun = form.querySelector<HTMLInputElement>('input[name="auto_run_in_router"]')?.checked ?? true;
    const exportPre =
      form.querySelector<HTMLInputElement>('input[name="export_markdown_before_purge"]')?.checked ?? true;

    void (async () => {
      try {
        await callAppTool("app_update_retention_config", {
          archive_after_days: archiveDays,
          purge_after_days: purgeDays,
          prune_stale_sessions_after_days: pruneSessDays,
          auto_run_in_router: autoRun,
          export_markdown_before_purge: exportPre,
        });
        showToast("Retention policy saved.");
        await refreshAll(true);
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), true);
      }
    })();
  });

  document.querySelectorAll<HTMLElement>("[data-select-thread]").forEach((el) => {
    el.addEventListener("click", () => {
      const id = el.dataset.selectThread;
      if (id) void selectThread(id);
    });
  });

  document.querySelectorAll<HTMLElement>("[data-approve]").forEach((el) => {
    el.addEventListener("click", () => {
      const id = el.dataset.approve;
      const extend = el.dataset.approveExtend ? Number(el.dataset.approveExtend) : undefined;
      if (id) void handleApprove(id, extend);
    });
  });

  document.querySelectorAll<HTMLElement>("[data-extend-thread-hops]").forEach((el) => {
    el.addEventListener("click", () => {
      const tid = el.dataset.extendThreadHops;
      const next = el.dataset.nextMaxHops ? Number(el.dataset.nextMaxHops) : NaN;
      if (tid && Number.isInteger(next) && next > 0) {
        void handleExtendThreadHops(tid, next);
      }
    });
  });

  document.querySelectorAll<HTMLElement>("[data-dismiss]").forEach((el) => {
    el.addEventListener("click", () => {
      const id = el.dataset.dismiss;
      if (id) void handleDismiss(id);
    });
  });

  document.querySelectorAll<HTMLElement>("[data-cancel-delayed]").forEach((el) => {
    el.addEventListener("click", () => {
      const id = el.dataset.cancelDelayed;
      if (id) void handleCancelDelayed(id);
    });
  });

  document.querySelectorAll<HTMLElement>("[data-open-file]").forEach((el) => {
    el.addEventListener("click", () => {
      const path = el.dataset.openFile;
      if (path) void handleOpenMirrorFile(path);
    });
  });

  document.getElementById("btn-attach-thread")?.addEventListener("click", () => {
    void handleAttachThreadToChat();
  });

  document.querySelectorAll<HTMLElement>("[data-copy]").forEach((el) => {
    el.addEventListener("click", (ev) => {
      ev.stopPropagation();
      const val = el.dataset.copy;
      if (val) {
        void copyTextToClipboard(val).then((ok) => {
          showToast(ok ? `Copied ${val}` : `Could not copy ${val}`, !ok);
        });
      }
    });
  });

  document.querySelectorAll<HTMLElement>("[data-copy-msg-body]").forEach((el) => {
    el.addEventListener("click", (ev) => {
      ev.stopPropagation();
      const msgId = el.dataset.copyMsgBody;
      if (!msgId) return;
      const body = findMessageBodyById(msgId);
      if (body === null) {
        showToast(`Message ${msgId} body not loaded.`, true);
        return;
      }
      void copyTextToClipboard(body).then((ok) => {
        showToast(
          ok ? `Copied message ${msgId}` : `Could not copy message ${msgId}`,
          !ok,
        );
      });
    });
  });

  document.querySelectorAll<HTMLElement>("[data-toggle-incoming]").forEach((el) => {
    el.addEventListener("click", () => {
      const id = el.dataset.toggleIncoming;
      const next = el.dataset.nextIncoming === "true";
      if (id) void handleToggleIncoming(id, next);
    });
  });

  document.querySelectorAll<HTMLElement>("[data-hide-session]").forEach((el) => {
    el.addEventListener("click", () => {
      const id = el.dataset.hideSession;
      if (id) void handleHideSession(id);
    });
  });

  document.getElementById("btn-toggle-stale-sessions")?.addEventListener("click", () => {
    state.showStaleSessions = !state.showStaleSessions;
    render();
  });

  document.querySelectorAll<HTMLElement>("[data-toggle-proj-mode]").forEach((el) => {
    el.addEventListener("click", () => {
      const alias = el.dataset.toggleProjMode;
      const nextMode = el.dataset.nextMode as "push" | "passive";
      if (alias && (nextMode === "push" || nextMode === "passive")) {
        void handleToggleProjectMode(alias, nextMode);
      }
    });
  });

  document.querySelectorAll<HTMLElement>("[data-global-ext-mode]").forEach((el) => {
    el.addEventListener("click", () => {
      const mode = el.dataset.globalExtMode as "passive" | "notify" | "wake";
      if (!mode) return;
      void (async () => {
        try {
          await callAppTool("app_set_external_push_config", {
            external_push_mode: mode,
          });
          showToast(`External push mode set to ${mode}.`);
          await refreshAll(true);
        } catch (err) {
          showToast(err instanceof Error ? err.message : String(err), true);
        }
      })();
    });
  });

  document.querySelectorAll<HTMLSelectElement>("[data-proj-ext-mode]").forEach((el) => {
    el.addEventListener("change", () => {
      const alias = el.dataset.projExtMode;
      const mode = el.value as "inherit" | "passive" | "notify" | "wake";
      if (!alias) return;
      void (async () => {
        try {
          await callAppTool("app_set_external_push_config", {
            project_alias: alias,
            external_push_mode: mode,
          });
          showToast(`Project '${alias}' external push set to ${mode}.`);
          await refreshAll(true);
        } catch (err) {
          showToast(err instanceof Error ? err.message : String(err), true);
        }
      })();
    });
  });

  document.querySelectorAll<HTMLSelectElement>("[data-proj-max-hops]").forEach((el) => {
    el.addEventListener("change", () => {
      const alias = el.dataset.projMaxHops;
      const raw = el.value;
      if (!alias) return;
      const maxHops = raw === "inherit" ? null : Number(raw);
      void (async () => {
        try {
          const res = await callAppTool<{ updated_active_threads?: number }>(
            "app_set_external_push_config",
            {
              project_alias: alias,
              max_hops: maxHops,
              apply_max_hops_to_active_threads: true,
            },
          );
          const bumped = res.updated_active_threads ?? 0;
          showToast(
            maxHops === null
              ? `Project '${alias}' max_hops reset to inherit global.`
              : `Project '${alias}' max_hops set to ${maxHops}${bumped > 0 ? ` (${bumped} active thread${bumped === 1 ? "" : "s"} updated)` : ""}.`,
          );
          await refreshAll(true);
        } catch (err) {
          showToast(err instanceof Error ? err.message : String(err), true);
        }
      })();
    });
  });

  document.getElementById("chk-notify-held")?.addEventListener("change", (ev) => {
    const checked = (ev.target as HTMLInputElement).checked;
    void (async () => {
      try {
        await callAppTool("app_set_external_push_config", { notify_on_held: checked });
        showToast(`Owner-gate OS alerts ${checked ? "enabled" : "disabled"}.`);
        await refreshAll(true);
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), true);
      }
    })();
  });

  document.getElementById("chk-notify-wake")?.addEventListener("change", (ev) => {
    const checked = (ev.target as HTMLInputElement).checked;
    void (async () => {
      try {
        await callAppTool("app_set_external_push_config", { notify_on_external_wake: checked });
        showToast(`External wake OS alerts ${checked ? "enabled" : "disabled"}.`);
        await refreshAll(true);
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), true);
      }
    })();
  });

  document.getElementById("chk-notify-sound")?.addEventListener("change", (ev) => {
    const checked = (ev.target as HTMLInputElement).checked;
    void (async () => {
      try {
        await callAppTool("app_set_external_push_config", { notify_sound: checked });
        showToast(`Owner-gate sound ${checked ? "enabled" : "disabled"}.`);
        await refreshAll(true);
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), true);
      }
    })();
  });

  document.getElementById("sel-notify-renudge")?.addEventListener("change", (ev) => {
    const mins = Number((ev.target as HTMLSelectElement).value);
    void (async () => {
      try {
        await callAppTool("app_set_external_push_config", { notify_renudge_minutes: mins });
        showToast(
          mins > 0
            ? `Held-approval reminder set to ${mins}m.`
            : "Held-approval reminder disabled.",
        );
        await refreshAll(true);
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), true);
      }
    })();
  });

  document.getElementById("sel-claude-wake-mode")?.addEventListener("change", (ev) => {
    const mode = (ev.target as HTMLSelectElement).value as "bg" | "print";
    void (async () => {
      try {
        await callAppTool("app_set_external_push_config", { claude_wake_mode: mode });
        showToast(`Claude wake strategy set to ${mode}.`);
        await refreshAll(true);
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), true);
      }
    })();
  });

  document.getElementById("sel-claude-perm-mode")?.addEventListener("change", (ev) => {
    const mode = (ev.target as HTMLSelectElement).value;
    void (async () => {
      try {
        await callAppTool("app_set_external_push_config", { claude_permission_mode: mode });
        showToast(`Claude permission mode set to ${mode}.`);
        await refreshAll(true);
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), true);
      }
    })();
  });

  document.getElementById("bus-config-form")?.addEventListener("submit", (ev) => {
    ev.preventDefault();
    const form = ev.target as HTMLFormElement;
    const fd = new FormData(form);
    const backoffRaw = String(fd.get("backoff_seconds") ?? "5,15,30");
    const backoffNums = backoffRaw
      .split(/[,\s]+/)
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isInteger(n) && n > 0);
    if (backoffNums.length === 0) {
      showToast("Backoff schedule must contain positive integers (e.g. 5, 15, 30).", true);
      return;
    }

    const applyActive =
      form.querySelector<HTMLInputElement>('input[name="apply_max_hops_to_active_threads"]')
        ?.checked ?? false;
    const mirrorEnabled =
      form.querySelector<HTMLInputElement>('input[name="mirror_enabled"]')?.checked ?? false;
    const asUser =
      form.querySelector<HTMLInputElement>('input[name="as_user"]')?.checked ?? false;

    void (async () => {
      try {
        const res = await callAppTool<{ updated_active_threads?: number }>(
          "app_update_bus_config",
          {
            max_hops: Number(fd.get("max_hops") ?? 4),
            hop_window_minutes: Number(fd.get("hop_window_minutes") ?? 10),
            apply_max_hops_to_active_threads: applyActive,
            default_delivery_mode: String(fd.get("default_delivery_mode") ?? "passive"),
            inline_body_limit_bytes: Number(fd.get("inline_body_limit_bytes") ?? 2048),
            inline_batch_limit_bytes: Number(fd.get("inline_batch_limit_bytes") ?? 6144),
            poll_interval_ms: Number(fd.get("poll_interval_ms") ?? 2000),
            max_attempts: Number(fd.get("max_attempts") ?? 20),
            backoff_seconds: backoffNums,
            external_busy_stale_seconds: Number(fd.get("external_busy_stale_seconds") ?? 600),
            ui_port: Number(fd.get("ui_port") ?? 4789),
            spawn_model: String(fd.get("spawn_model") ?? "flash").trim() || "flash",
            as_user: asUser,
            mirror_enabled: mirrorEnabled,
            mirror_root_dir: String(fd.get("mirror_root_dir") ?? "").trim(),
            mirror_default_channel: String(fd.get("mirror_default_channel") ?? "general").trim(),
            mirror_filename_template: String(fd.get("mirror_filename_template") ?? "").trim(),
          },
        );
        const bumped = res.updated_active_threads ?? 0;
        showToast(
          bumped > 0
            ? `Configuration saved (updated max_hops on ${bumped} active thread${bumped === 1 ? "" : "s"}).`
            : "Configuration saved to config.json.",
        );
        await refreshAll(true);
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), true);
      }
    })();
  });

  document.querySelectorAll<HTMLElement>("[data-set-route-action]").forEach((el) => {
    el.addEventListener("click", () => {
      const from = el.dataset.routeFrom;
      const to = el.dataset.routeTo;
      const action = el.dataset.setRouteAction as "allow" | "ask" | "deny";
      const reason = el.dataset.routeReason || undefined;
      if (from && to && action) {
        void handleUpsertRoutePolicy(from, to, action, reason);
      }
    });
  });

  document.querySelectorAll<HTMLElement>("[data-delete-route-from]").forEach((el) => {
    el.addEventListener("click", () => {
      const from = el.dataset.deleteRouteFrom;
      const to = el.dataset.deleteRouteTo;
      if (from && to) {
        void handleDeleteRoutePolicy(from, to);
      }
    });
  });

  document.getElementById("route-policy-form")?.addEventListener("submit", (ev) => {
    ev.preventDefault();
    const form = ev.target as HTMLFormElement;
    const fd = new FormData(form);
    const from = String(fd.get("from") ?? "").trim();
    const to = String(fd.get("to") ?? "").trim();
    const action = String(fd.get("action") ?? "ask") as "allow" | "ask" | "deny";
    const reason = String(fd.get("reason") ?? "").trim() || undefined;
    if (!from || !to) return;
    void handleUpsertRoutePolicy(from, to, action, reason);
  });

  document.getElementById("quick-reply-form")?.addEventListener("submit", (ev) => {
    ev.preventDefault();
    const form = ev.target as HTMLFormElement;
    const fd = new FormData(form);
    const body = String(fd.get("body") ?? "").trim();
    if (!body) return;
    const delaySeconds = Number(fd.get("delay_seconds") ?? 0) || 0;
    void (async () => {
      try {
        const res = await callAppTool<{ id: string }>("app_compose_message", {
          to_project: String(fd.get("to_project") ?? ""),
          topic: String(fd.get("topic") ?? "reply"),
          body,
          status: String(fd.get("status") ?? "OPEN"),
          delivery_mode: String(fd.get("delivery_mode") ?? "auto"),
          delay_seconds: delaySeconds,
          thread_id: String(fd.get("thread_id") ?? "") || undefined,
          ref_id: String(fd.get("ref_id") ?? "") || undefined,
        });
        showToast(
          delaySeconds > 0
            ? `Queued ${res.id} (sending in ${delaySeconds}s)`
            : `Reply ${res.id} sent.`,
          false,
          delaySeconds > 0 ? res.id : undefined,
        );
        await refreshAll(true);
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), true);
      }
    })();
  });

  document.getElementById("compose-form")?.addEventListener("submit", (ev) => {
    ev.preventDefault();
    const form = ev.target as HTMLFormElement;
    const fd = new FormData(form);
    const body = String(fd.get("body") ?? "").trim();
    const topic = String(fd.get("topic") ?? "").trim();
    if (!body || !topic) return;
    const delaySeconds = Number(fd.get("delay_seconds") ?? 0) || 0;
    void (async () => {
      try {
        const res = await callAppTool<{ id: string; thread_id: string }>(
          "app_compose_message",
          {
            to_project: String(fd.get("to_project") ?? ""),
            topic,
            body,
            status: String(fd.get("status") ?? "OPEN"),
            delivery_mode: String(fd.get("delivery_mode") ?? "auto"),
            delay_seconds: delaySeconds,
          },
        );
        state.composeOpen = false;
        state.selectedThreadId = res.thread_id;
        state.tab = "inbox";
        showToast(
          delaySeconds > 0
            ? `Queued ${res.id} (sending in ${delaySeconds}s)`
            : `Sent ${res.id}`,
          false,
          delaySeconds > 0 ? res.id : undefined,
        );
        await refreshAll(true);
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), true);
      }
    })();
  });
}

function isUserTyping(): boolean {
  const active = document.activeElement;
  if (!active) return false;
  const tag = active.tagName.toLowerCase();
  return tag === "input" || tag === "textarea" || tag === "select";
}

async function boot(): Promise<void> {
  if (isStandaloneMode) {
    // Support deep-links from OS growls & Menu Bar tray (e.g., ?tab=approvals&msg=MSG-0147)
    try {
      const qs = new URLSearchParams(window.location.search);
      const qTab = qs.get("tab") as ActiveTab | null;
      const qMsg = qs.get("msg");
      const qThread = qs.get("thread");
      const qProject = qs.get("project");
      if (qProject) {
        state.projectFilter = qProject;
        state.analyticsProjectFilter = qProject;
      }
      if (qTab && ["inbox", "approvals", "sessions", "analytics", "audit"].includes(qTab)) {
        state.tab = qTab;
      }
      if (qMsg) {
        state.selectedApprovalMsgId = qMsg;
        state.pendingScrollToHeldApproval = true;
        if (!qTab) state.tab = "approvals";
      }
      if (qThread) {
        state.selectedThreadId = qThread;
        state.datePreset = "ALL";
      }
    } catch {
      // Ignore malformed query strings
    }

    applyDocumentTheme(standaloneTheme);
    const mq = window.matchMedia?.("(prefers-color-scheme: dark)");
    mq?.addEventListener?.("change", (ev) => {
      standaloneTheme = ev.matches ? "dark" : "light";
      applyDocumentTheme(standaloneTheme);
      render();
    });
    state.canUpdateContext = false;
    await refreshAll(false);
    pollTimer = window.setInterval(() => {
      if (!state.composeOpen && !isUserTyping()) {
        void refreshAll(true);
      }
    }, 4000);
    return;
  }

  // Register ALL handlers BEFORE calling app.connect()
  app.ontoolinput = ({ arguments: args }) => {
    const a = (args ?? {}) as { project?: string; tab?: ActiveTab; thread_id?: string };
    if (a.project) {
      state.projectFilter = a.project;
      state.analyticsProjectFilter = a.project;
    }
    if (a.tab && ["inbox", "approvals", "sessions", "analytics", "audit"].includes(a.tab)) {
      state.tab = a.tab;
    }
    if (a.thread_id) {
      state.selectedThreadId = a.thread_id;
      state.datePreset = "ALL";
    }
    render();
  };

  app.ontoolresult = (result) => {
    const sc = (result as { structuredContent?: { project?: string; tab?: ActiveTab; thread_id?: string | null } })
      ?.structuredContent;
    if (sc?.project) {
      state.projectFilter = sc.project;
      state.analyticsProjectFilter = sc.project;
    }
    if (sc?.tab && ["inbox", "approvals", "sessions", "analytics", "audit"].includes(sc.tab)) {
      state.tab = sc.tab;
    }
    if (sc?.thread_id) {
      state.selectedThreadId = sc.thread_id;
      state.datePreset = "ALL";
    }
    void refreshAll(true);
  };

  app.onhostcontextchanged = (ctx) => {
    if (ctx.theme) applyDocumentTheme(ctx.theme);
    if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  };

  await app.connect();

  const ctx = app.getHostContext();
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);

  const caps = app.getHostCapabilities();
  state.canUpdateContext = Boolean(caps?.updateModelContext);

  await refreshAll(false);

  // Lightweight background refresh while not actively typing/composing
  pollTimer = window.setInterval(() => {
    if (!state.composeOpen && !isUserTyping()) {
      void refreshAll(true);
    }
  }, 4000);
}

void boot();
