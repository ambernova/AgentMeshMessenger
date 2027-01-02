import { watch, type FSWatcher } from "node:fs";
import { MessageBus } from "../core/bus.js";
import { resolveExternalPushMode } from "../core/config.js";
import type { AppConfig, MessageWithDelivery, SessionRecord } from "../core/types.js";
import type { AntigravityRuntimeClient } from "./client.js";
import {
  extractNativeSessionId,
  isExternalSessionBusy,
  LiveExternalDispatcher,
  type ExternalDispatcher,
} from "./external.js";

export interface TickOutcome {
  checked: number;
  dispatched: string[];
  woken_external: string[];
  notified_external: string[];
  notified_held: string[];
  held: string[];
  deferred_busy: string[];
  deferred_external: string[];
  deferred_no_session: string[];
  errors: Array<{ message_id: string; error: string }>;
}

function shortAgentTag(clientType: string | null | undefined): string {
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

function formatEndpointText(
  project: string,
  clientType: string | null | undefined,
): string {
  const tag = shortAgentTag(clientType);
  return tag ? `${project} (${tag})` : project;
}

export function formatPushEnvelope(
  item: MessageWithDelivery,
  targetConversationId: string,
  config: AppConfig,
  targetSession?: Pick<SessionRecord, "client_type" | "title">,
): { title: string; content: string } {
  const m = item.message;
  const fromClient = item.from_client_type ?? null;
  const toClient = targetSession?.client_type ?? item.to_client_type ?? null;
  const fromTitle = item.from_session_title ?? null;
  const toTitle = targetSession?.title ?? item.to_session_title ?? null;

  const fromLabel = formatEndpointText(m.from_project, fromClient);
  const toLabel = formatEndpointText(m.to_project, toClient);

  const title = `AgentMesh [${m.id}]: ${fromLabel} -> ${toLabel} (${m.topic})`;
  const bodyBytes = Buffer.byteLength(m.body, "utf8");
  const canInline = bodyBytes <= config.inline_body_limit_bytes;

  const lines: string[] = [
    `[agy-messenger:push msg=${m.id} thread=${m.thread_id} from=${fromLabel} to=${toLabel} status=${m.status}]`,
    "",
    `New inter-project message **${m.id}** — **${fromLabel}** -> **${toLabel}** (topic: \`${m.topic}\`, status: \`${m.status}\`, thread: \`${m.thread_id}\`):`,
  ];

  if (fromTitle || toTitle) {
    lines.push(`Sessions: ${fromTitle ?? "—"} -> ${toTitle ?? "—"}`);
  }
  if (m.ref_id) {
    lines.push(`In-Reply-To: \`${m.ref_id}\``);
  }
  lines.push("");

  if (canInline) {
    lines.push(m.body.trimEnd());
  } else {
    const preview = m.body.trim().replace(/\s+/g, " ").slice(0, 260);
    lines.push(
      `Preview (${bodyBytes} bytes): ${preview}${m.body.length > 260 ? "..." : ""}`,
    );
    lines.push(
      `Call \`bus_read_thread(thread_or_msg_id: "${m.thread_id}", conversation_id: "${targetConversationId}")\` to read the full payload.`,
    );
  }

  lines.push(
    "",
    `Please review and act on this message within your repository's write boundary. Reply via \`bus_send\` with \`ref_id: "${m.id}"\` if a response is needed, and acknowledge with \`bus_ack(conversation_id: "${targetConversationId}", message_ids: ["${m.id}"])\`.`,
  );

  return { title, content: lines.join("\n") };
}

export class PushRouterEngine {
  private readonly homeDir?: string;
  private readonly client: AntigravityRuntimeClient;
  private readonly externalDispatcher: ExternalDispatcher;
  private readonly uiBaseUrl?: string;
  private readonly onLog?: (line: string) => void;
  private runningTick = false;
  private pendingWake = false;
  private pollTimer: NodeJS.Timeout | null = null;
  private debounceTimer: NodeJS.Timeout | null = null;
  private watcher: FSWatcher | null = null;
  private stopped = false;
  private lastSessionSyncMs = 0;
  private lastRetentionRunMs = 0;

  constructor(options: {
    homeDir?: string;
    client: AntigravityRuntimeClient;
    externalDispatcher?: ExternalDispatcher;
    uiBaseUrl?: string;
    onLog?: (line: string) => void;
  }) {
    this.homeDir = options.homeDir;
    this.client = options.client;
    this.externalDispatcher =
      options.externalDispatcher ?? new LiveExternalDispatcher(options.homeDir);
    this.uiBaseUrl = options.uiBaseUrl;
    this.onLog = options.onLog;
  }

  private buildUiUrl(params: Record<string, string>): string | undefined {
    if (!this.uiBaseUrl) return undefined;
    const qs = new URLSearchParams(params).toString();
    return `${this.uiBaseUrl.replace(/\/$/, "")}/?${qs}`;
  }

  private log(msg: string): void {
    this.onLog?.(`[agy-messenger-router] ${new Date().toISOString()} ${msg}`);
  }

  private getBackoffSeconds(attempts: number, config: AppConfig): number {
    const schedule = config.router.backoff_seconds;
    const idx = Math.min(Math.max(attempts, 0), schedule.length - 1);
    return schedule[idx] ?? 15;
  }

  /**
   * Syncs live runState, title, archived status, and subagent classification
   * from ConversationService into SQLite so the Inbox UI shows real states
   * and child subagents are filtered out automatically.
   */
  async syncSessionMetadata(): Promise<{
    checked: number;
    subagents_hidden: number;
    archived_hidden: number;
    external_cleaned: number;
  }> {
    const result = {
      checked: 0,
      subagents_hidden: 0,
      archived_hidden: 0,
      external_cleaned: 0,
    };
    const bus = new MessageBus(this.homeDir);
    try {
      const extClean = bus.cleanupStaleExternalSessions();
      result.external_cleaned =
        extClean.archived_synthetic +
        extClean.archived_not_found +
        extClean.archived_missing_cwd +
        extClean.archived_orphans;

      if (!this.client.getConversationMetadata) {
        return result;
      }
      const sessions = bus.listSessions(undefined, {
        includeSubagents: false,
        includeArchived: false,
      });
      for (const s of sessions) {
        if (s.client_type && s.client_type !== "antigravity") {
          continue;
        }
        result.checked++;
        const meta = await this.client.getConversationMetadata(s.conversation_id);
        if (meta.runState === "UNAVAILABLE") {
          continue;
        }
        const isSubagent = Boolean(meta.parentConversationId);
        const isArchived = Boolean(meta.archived || meta.runState === "NOT_FOUND");
        bus.updateSessionRuntimeMetadata(s.conversation_id, {
          title: meta.title,
          live_run_state: meta.runState,
          is_subagent: isSubagent,
          parent_conversation_id: meta.parentConversationId,
          is_archived: isArchived,
        });
        if (isSubagent) result.subagents_hidden++;
        if (isArchived) result.archived_hidden++;
      }
    } finally {
      bus.close();
    }
    return result;
  }

  async tickOnce(nowIso = new Date().toISOString()): Promise<TickOutcome> {
    const outcome: TickOutcome = {
      checked: 0,
      dispatched: [],
      woken_external: [],
      notified_external: [],
      notified_held: [],
      held: [],
      deferred_busy: [],
      deferred_external: [],
      deferred_no_session: [],
      errors: [],
    };
    const nowMs = Date.parse(nowIso) || Date.now();

    // Open fresh SQLite connection per tick so WAL checkpoints cleanly
    const bus = new MessageBus(this.homeDir);
    try {
      const config = bus.getConfig();
      const pushEligible = bus.listPushEligibleDeliveries(nowIso);
      const extEligible = bus.listExternalPendingDeliveries(nowIso);
      const seenIds = new Set<string>();
      const eligible: MessageWithDelivery[] = [];
      for (const item of [...pushEligible, ...extEligible]) {
        if (!seenIds.has(item.message.id)) {
          seenIds.add(item.message.id);
          eligible.push(item);
        }
      }
      eligible.sort((a, b) => a.message.seq - b.message.seq);
      outcome.checked = eligible.length;

      for (const item of eligible) {
        const msg = item.message;
        const del = item.delivery;

        // Defense-in-depth Governance Gate 1: unapproved NEEDS-OWNER must NEVER auto-push
        if (msg.status === "NEEDS-OWNER" && !del.approved_at) {
          bus.transitionDeliveryToHeld(msg.id, "NEEDS_OWNER_STATUS");
          outcome.held.push(msg.id);
          this.log(`Held ${msg.id} (NEEDS_OWNER_STATUS)`);
          continue;
        }

        // Defense-in-depth Governance Gate 2: unapproved max_hops must NEVER auto-push
        const thread = bus.getThread(msg.thread_id);
        const maxHops = thread?.max_hops ?? config.max_hops;
        if (msg.hop_count >= maxHops && !del.approved_at) {
          bus.transitionDeliveryToHeld(msg.id, "MAX_HOPS_EXCEEDED");
          outcome.held.push(msg.id);
          this.log(`Held ${msg.id} (MAX_HOPS_EXCEEDED: ${msg.hop_count} >= ${maxHops})`);
          continue;
        }

        const candidates = bus.getPushCandidateSessions(item);
        const agyCandidates = candidates.filter(
          (c) => !c.client_type || c.client_type === "antigravity",
        );
        const externalCandidates = candidates.filter(
          (c) => c.client_type && c.client_type !== "antigravity",
        );
        let dispatchedTarget: string | null = null;
        let sawBusy = false;
        let sawUnavailable = false;

        for (const candidate of agyCandidates) {
          const meta = this.client.getConversationMetadata
            ? await this.client.getConversationMetadata(candidate.conversation_id)
            : {
                runState: await this.client.getConversationRunState(
                  candidate.conversation_id,
                ),
                parentConversationId: null,
                title: null,
                archived: false,
              };

          if (meta.runState !== "UNAVAILABLE") {
            const isSub = Boolean(meta.parentConversationId);
            bus.updateSessionRuntimeMetadata(candidate.conversation_id, {
              title: meta.title,
              live_run_state: meta.runState,
              is_subagent: isSub,
              parent_conversation_id: meta.parentConversationId,
              is_archived: meta.archived,
            });
            if (isSub || meta.archived) {
              continue;
            }
          }

          const runState = meta.runState;

          if (runState === "RUN_STATE_IDLE") {
            const envelope = formatPushEnvelope(
              item,
              candidate.conversation_id,
              config,
              {
                client_type: candidate.client_type,
                title: meta.title ?? candidate.title,
              },
            );
            try {
              await this.client.sendMessage(
                candidate.conversation_id,
                envelope.title,
                envelope.content,
                { asUser: config.router.as_user },
              );
              const marked = bus.markDeliveryDispatched(
                msg.id,
                candidate.conversation_id,
                del.idempotency_key,
              );
              if (marked) {
                bus.audit.log("push_dispatched", {
                  message_id: msg.id,
                  thread_id: msg.thread_id,
                  to_project: del.to_project,
                  target_conversation_id: candidate.conversation_id,
                  idempotency_key: del.idempotency_key,
                });
                outcome.dispatched.push(msg.id);
                this.log(
                  `Dispatched ${msg.id} (${msg.from_project} -> ${del.to_project}) to idle session ${candidate.conversation_id}`,
                );
              }
              dispatchedTarget = candidate.conversation_id;
              break;
            } catch (err) {
              const errMsg = err instanceof Error ? err.message : String(err);
              const delay = this.getBackoffSeconds(del.attempts, config);
              const retry = bus.scheduleDeliveryRetry(
                msg.id,
                delay,
                `DISPATCH_ERROR: ${errMsg}`,
                config.router.max_attempts,
                true,
              );
              bus.audit.log("push_dispatch_error", {
                message_id: msg.id,
                to_project: del.to_project,
                target_conversation_id: candidate.conversation_id,
                attempts: retry.attempts,
                next_state: retry.state,
                error: errMsg,
              });
              outcome.errors.push({ message_id: msg.id, error: errMsg });
              this.log(`Error dispatching ${msg.id}: ${errMsg} (next_state=${retry.state})`);
              dispatchedTarget = "handled-error";
              break;
            }
          } else if (
            runState === "RUN_STATE_RUNNING" ||
            runState === "RUN_STATE_CANCELLING"
          ) {
            sawBusy = true;
            // Respect single-target ordering: don't fall through to a different
            // session if the primary target is simply busy mid-turn.
            break;
          } else if (runState === "NOT_FOUND") {
            // Stale session in DB — try next candidate
            continue;
          } else {
            sawUnavailable = true;
            break;
          }
        }

        if (dispatchedTarget) {
          continue;
        }

        if (sawBusy) {
          const delay = this.getBackoffSeconds(del.attempts, config);
          bus.scheduleDeliveryRetry(
            msg.id,
            delay,
            "TARGET_BUSY_RUNNING",
            config.router.max_attempts,
            false,
          );
          bus.audit.log("push_deferred_busy", {
            message_id: msg.id,
            to_project: del.to_project,
            delay_seconds: delay,
          });
          outcome.deferred_busy.push(msg.id);
          continue;
        }

        if (sawUnavailable) {
          const delay = this.getBackoffSeconds(del.attempts, config);
          bus.scheduleDeliveryRetry(
            msg.id,
            delay,
            "LS_UNAVAILABLE",
            config.router.max_attempts,
            false,
          );
          outcome.errors.push({
            message_id: msg.id,
            error: "Language server unavailable",
          });
          continue;
        }

        // External MCP clients (Claude Code, Codex, Cursor, etc.):
        // Respect per-project / global external_push_mode: passive | notify | wake
        if (externalCandidates.length > 0) {
          // Prefer sessions with a live asyncRewake waiter, then sessions with a real native UUID
          const sortedExternal = [...externalCandidates].sort((a, b) => {
            const aWaiter = bus.hasLiveWakeWaiter(a.conversation_id) ? 1 : 0;
            const bWaiter = bus.hasLiveWakeWaiter(b.conversation_id) ? 1 : 0;
            if (aWaiter !== bWaiter) return bWaiter - aWaiter;
            const aNative = extractNativeSessionId(a) ? 1 : 0;
            const bNative = extractNativeSessionId(b) ? 1 : 0;
            if (aNative !== bNative) return bNative - aNative;
            return b.last_seen_at.localeCompare(a.last_seen_at);
          });
          const target = sortedExternal[0]!;
          const extMode = resolveExternalPushMode(
            target.project_alias || del.to_project,
            config,
          );
          if (extMode === "passive") {
            outcome.deferred_external.push(msg.id);
            continue;
          }
          const nativeId = extractNativeSessionId(target);
          const hasLiveWaiter = bus.hasLiveWakeWaiter(target.conversation_id);

          // When a live `asyncRewake` waiter is listening for this session in wake mode,
          // yield delivery to the in-place hook waiter (no OS banner spam, no CLI fork).
          if (extMode === "wake" && hasLiveWaiter) {
            outcome.deferred_external.push(msg.id);
            continue;
          }

          // Claude Code sessions without a live asyncRewake waiter fall back cleanly to
          // one-time OS notification instead of spawning fork-prone `claude --bg`/`-p` copies.
          const claudeWithoutWaiter =
            target.client_type === "claude-code" && !hasLiveWaiter;

          if (extMode === "notify" || !nativeId || claudeWithoutWaiter) {
            if (!bus.hasNotificationReceipt(msg.id, "external_notify")) {
              await this.externalDispatcher.sendOsNotification({
                title: "AgentMeshMessenger — Message Waiting",
                subtitle: `${msg.from_project} → ${del.to_project} (${target.client_type})`,
                body: `${msg.id}: ${msg.topic}`,
                urgency: "normal",
                sound: false,
                openUrl: this.buildUiUrl({ tab: "inbox", thread: msg.thread_id }),
                group: `agentmesh-msg-${msg.id}`,
              });
              bus.recordNotificationReceipt(msg.id, "external_notify");
              bus.audit.log("external_notified", {
                message_id: msg.id,
                to_project: del.to_project,
                client_type: target.client_type,
                target_conversation_id: target.conversation_id,
                reason: !nativeId
                  ? "NO_NATIVE_SESSION_ID"
                  : claudeWithoutWaiter && extMode === "wake"
                    ? "NO_LIVE_CLAUDE_WAITER"
                    : "NOTIFY_MODE",
              });
              outcome.notified_external.push(msg.id);
            }
            outcome.deferred_external.push(msg.id);
            continue;
          }

          // extMode === "wake" with verified native session UUID
          const targetCwd = target.cwd || target.workspace_paths[0] || "";
          let targetIsBusy = isExternalSessionBusy(
            target,
            nowMs,
            config.router.external_busy_stale_seconds,
          );

          // Live turn-status reconciliation (e.g. Codex thread_history_1.sqlite):
          // Catch genuinely active turns AND clear stale RUN_STATE_RUNNING immediately on confirmed idle.
          if (this.externalDispatcher.probeSessionStatus) {
            try {
              const probe = await this.externalDispatcher.probeSessionStatus({
                clientType: target.client_type,
                nativeSessionId: nativeId,
                conversationId: target.conversation_id,
                cwd: targetCwd,
              });
              if (probe?.state === "running") {
                const probeEventAt = probe.started_at ?? new Date(nowMs).toISOString();
                bus.updateSessionRuntimeMetadata(target.conversation_id, {
                  live_run_state: "RUN_STATE_RUNNING",
                  live_state_at: probeEventAt,
                  live_turn_id: probe.turn_id ?? null,
                });
                targetIsBusy = true;
              } else if (probe?.state === "idle" && targetIsBusy) {
                const stateStamp =
                  target.live_state_updated_at ?? target.last_seen_at;
                const stateUpdatedMs = Date.parse(stateStamp);
                const completedMs = probe.completed_at
                  ? Date.parse(probe.completed_at)
                  : NaN;
                const WAKE_BOOT_GRACE_MS = 15_000;
                const completedAfterMark =
                  !Number.isNaN(completedMs) &&
                  (Number.isNaN(stateUpdatedMs) ||
                    completedMs >= stateUpdatedMs - 1000);
                const pastWakeGrace =
                  !Number.isNaN(stateUpdatedMs) &&
                  nowMs - stateUpdatedMs >= WAKE_BOOT_GRACE_MS;

                if (completedAfterMark || pastWakeGrace) {
                  const reconciledAt =
                    !Number.isNaN(completedMs) &&
                    (Number.isNaN(stateUpdatedMs) ||
                      completedMs >= stateUpdatedMs)
                      ? probe.completed_at!
                      : new Date(nowMs).toISOString();
                  bus.updateSessionRuntimeMetadata(target.conversation_id, {
                    live_run_state: "RUN_STATE_IDLE",
                    live_state_at: reconciledAt,
                    live_turn_id: probe.turn_id ?? null,
                  });
                  bus.audit.log("external_state_reconciled_idle", {
                    message_id: msg.id,
                    to_project: del.to_project,
                    client_type: target.client_type,
                    target_conversation_id: target.conversation_id,
                    native_session_id: nativeId,
                    turn_id: probe.turn_id ?? null,
                    source: probe.source,
                  });
                  targetIsBusy = false;
                }
              }
            } catch (probeErr) {
              bus.audit.log("external_status_probe_error", {
                message_id: msg.id,
                client_type: target.client_type,
                target_conversation_id: target.conversation_id,
                error_code:
                  (probeErr as NodeJS.ErrnoException)?.code ??
                  (probeErr instanceof Error ? probeErr.name : "PROBE_ERROR"),
              });
            }
          }

          if (targetIsBusy) {
            const delay = this.getBackoffSeconds(del.attempts, config);
            bus.scheduleDeliveryRetry(
              msg.id,
              delay,
              "TARGET_BUSY_RUNNING",
              config.router.max_attempts,
              false,
            );
            bus.audit.log("external_push_deferred_busy", {
              message_id: msg.id,
              to_project: del.to_project,
              client_type: target.client_type,
              target_conversation_id: target.conversation_id,
              delay_seconds: delay,
            });
            outcome.deferred_busy.push(msg.id);
            continue;
          }

          // Re-verify delivery wasn't acknowledged concurrently during status probing
          const latestStatus = bus.getDeliveryStatus(msg.id);
          if (
            !latestStatus ||
            latestStatus.delivery_state !== "pending" ||
            latestStatus.cancelled_at
          ) {
            continue;
          }

          const envelope = formatPushEnvelope(
            item,
            target.conversation_id,
            config,
            target,
          );
          const wakeStartedAt = new Date().toISOString();
          try {
            const wakeRes = await this.externalDispatcher.wakeSession({
              clientType: target.client_type,
              nativeSessionId: nativeId,
              conversationId: target.conversation_id,
              cwd: targetCwd,
              prompt: envelope.content,
              claudeWakeMode: config.router.claude_wake_mode,
              claudePermissionMode: config.router.claude_permission_mode,
            });
            const marked = bus.markDeliveryDispatched(
              msg.id,
              target.conversation_id,
              del.idempotency_key,
              false,
            );
            bus.updateSessionRuntimeMetadata(target.conversation_id, {
              live_run_state: "RUN_STATE_RUNNING",
              live_state_at: wakeStartedAt,
              live_turn_id: null,
            });
            if (marked) {
              bus.audit.log("external_push_dispatched", {
                message_id: msg.id,
                thread_id: msg.thread_id,
                to_project: del.to_project,
                client_type: target.client_type,
                target_conversation_id: target.conversation_id,
                native_session_id: nativeId,
                method: wakeRes.method,
              });
              outcome.dispatched.push(msg.id);
              outcome.woken_external.push(msg.id);
              this.log(
                `Woke ${target.client_type} session ${nativeId} for ${msg.id} (${msg.from_project} -> ${del.to_project}) via ${wakeRes.method}`,
              );
              if (
                config.router.notify_on_external_wake &&
                !bus.hasNotificationReceipt(msg.id, "external_notify")
              ) {
                await this.externalDispatcher.sendOsNotification({
                  title: `AgentMeshMessenger — Woke ${target.client_type}`,
                  subtitle: `${msg.from_project} → ${del.to_project} (${msg.id})`,
                  body: msg.topic,
                  urgency: "normal",
                  sound: false,
                  openUrl: this.buildUiUrl({ tab: "inbox", thread: msg.thread_id }),
                  group: `agentmesh-wake-${msg.id}`,
                });
                bus.recordNotificationReceipt(msg.id, "external_notify");
                outcome.notified_external.push(msg.id);
              }
            }
          } catch (err) {
            const errMsg = err instanceof Error ? err.message : String(err);
            const delay = this.getBackoffSeconds(del.attempts, config);
            const retry = bus.scheduleDeliveryRetry(
              msg.id,
              delay,
              `EXTERNAL_WAKE_ERROR: ${errMsg}`,
              config.router.max_attempts,
              true,
            );
            bus.audit.log("external_push_error", {
              message_id: msg.id,
              to_project: del.to_project,
              client_type: target.client_type,
              target_conversation_id: target.conversation_id,
              attempts: retry.attempts,
              next_state: retry.state,
              error: errMsg,
            });
            outcome.errors.push({ message_id: msg.id, error: errMsg });
            this.log(
              `Error waking ${target.client_type} for ${msg.id}: ${errMsg} (next_state=${retry.state})`,
            );
            // Fallback OS notification so operator still has instant visibility
            if (!bus.hasNotificationReceipt(msg.id, "external_notify")) {
              await this.externalDispatcher.sendOsNotification({
                title: `AgentMeshMessenger — Action Needed (${target.client_type})`,
                subtitle: `${msg.from_project} → ${del.to_project} (${msg.id})`,
                body: `Auto-wake failed; open session for: ${msg.topic}`,
                urgency: "critical",
                sound: config.router.notify_sound,
                openUrl: this.buildUiUrl({ tab: "inbox", thread: msg.thread_id }),
                group: `agentmesh-err-${msg.id}`,
              });
              bus.recordNotificationReceipt(msg.id, "external_notify");
              outcome.notified_external.push(msg.id);
            }
          }
          continue;
        }

        // No live candidate session found for target project
        const projCfg = config.projects[del.to_project];
        if (projCfg?.allow_spawn_conversation && projCfg.project_id) {
          try {
            const placeholderConv = "<new-session>";
            const envelope = formatPushEnvelope(item, placeholderConv, config, {
              client_type: "antigravity",
              title: null,
            });
            const spawnedId = await this.client.createConversation(
              projCfg.project_id,
              envelope.title,
              envelope.content,
              config.router.spawn_model,
            );
            bus.registerOrTouchSession({
              conversation_id: spawnedId,
              workspace_paths: projCfg.paths,
              cwd: projCfg.paths[0] ?? "",
              model_name: config.router.spawn_model,
            });
            const marked = bus.markDeliveryDispatched(
              msg.id,
              spawnedId,
              del.idempotency_key,
            );
            if (marked) {
              bus.audit.log("push_spawned_and_dispatched", {
                message_id: msg.id,
                to_project: del.to_project,
                target_conversation_id: spawnedId,
              });
              outcome.dispatched.push(msg.id);
              this.log(
                `Spawned new session ${spawnedId} for ${del.to_project} to deliver ${msg.id}`,
              );
            }
          } catch (err) {
            const errMsg = err instanceof Error ? err.message : String(err);
            const delay = this.getBackoffSeconds(del.attempts, config);
            bus.scheduleDeliveryRetry(
              msg.id,
              delay,
              `SPAWN_ERROR: ${errMsg}`,
              config.router.max_attempts,
              true,
            );
            outcome.errors.push({ message_id: msg.id, error: errMsg });
          }
          continue;
        }

        // Leave pending for passive pickup (calm backoff, never fail)
        const quietDelay =
          config.router.backoff_seconds[config.router.backoff_seconds.length - 1] ?? 30;
        bus.scheduleDeliveryRetry(
          msg.id,
          quietDelay,
          "NO_ACTIVE_SESSION",
          config.router.max_attempts,
          false,
        );
        outcome.deferred_no_session.push(msg.id);
      }

      // Instant OS Visibility: Tier-1 alert for any newly held owner-gate messages
      if (config.router.notify_on_held) {
        const unnotifiedHeld = bus.listUnnotifiedHeldDeliveries();
        for (const heldItem of unnotifiedHeld) {
          const hm = heldItem.message;
          const hd = heldItem.delivery;
          await this.externalDispatcher.sendOsNotification({
            title: "AgentMeshMessenger — Owner Approval Needed",
            subtitle: `${hm.from_project} → ${hm.to_project} (${hd.hold_reason ?? hm.status})`,
            body: `${hm.id}: ${hm.topic}`,
            urgency: "critical",
            sound: config.router.notify_sound,
            openUrl: this.buildUiUrl({ tab: "approvals", msg: hm.id }),
            group: `agentmesh-held-${hm.id}`,
            msgId: hm.id,
            category: "OWNER_APPROVAL",
          });
          bus.recordNotificationReceipt(hm.id, "held_owner");
          bus.audit.log("owner_gate_notified", {
            message_id: hm.id,
            thread_id: hm.thread_id,
            from_project: hm.from_project,
            to_project: hm.to_project,
            hold_reason: hd.hold_reason,
          });
          outcome.notified_held.push(hm.id);
        }

        // One-time gentle re-nudge if a held approval stays unreviewed past notify_renudge_minutes
        const renudgeMins = config.router.notify_renudge_minutes ?? 15;
        if (renudgeMins > 0) {
          const overdueHeld = bus.listHeldDeliveriesNeedingRenudge(renudgeMins);
          for (const heldItem of overdueHeld) {
            const hm = heldItem.message;
            const hd = heldItem.delivery;
            await this.externalDispatcher.sendOsNotification({
              title: "AgentMeshMessenger — Approval Reminder",
              subtitle: `Still waiting (${renudgeMins}m+): ${hm.from_project} → ${hm.to_project} (${hd.hold_reason ?? hm.status})`,
              body: `${hm.id}: ${hm.topic}`,
              urgency: "critical",
              sound: config.router.notify_sound,
              openUrl: this.buildUiUrl({ tab: "approvals", msg: hm.id }),
              group: `agentmesh-held-${hm.id}`,
              msgId: hm.id,
              category: "OWNER_APPROVAL",
            });
            bus.recordNotificationReceipt(hm.id, "held_owner_renudge");
            bus.audit.log("owner_gate_renudged", {
              message_id: hm.id,
              thread_id: hm.thread_id,
              renudge_minutes: renudgeMins,
              hold_reason: hd.hold_reason,
            });
            outcome.notified_held.push(hm.id);
          }
        }
      }
    } finally {
      bus.close();
    }

    return outcome;
  }

  private async runSerializedTick(): Promise<void> {
    if (this.stopped) return;
    if (this.runningTick) {
      this.pendingWake = true;
      return;
    }
    this.runningTick = true;
    try {
      await this.tickOnce();
      const nowMs = Date.now();
      if (nowMs - this.lastSessionSyncMs >= 10_000) {
        this.lastSessionSyncMs = nowMs;
        await this.syncSessionMetadata();
      }
      // Run hourly retention archival & purge maintenance when enabled in config.json
      if (nowMs - this.lastRetentionRunMs >= 3_600_000) {
        this.lastRetentionRunMs = nowMs;
        const retBus = new MessageBus(this.homeDir);
        try {
          if (retBus.getConfig().retention.auto_run_in_router) {
            const retRes = retBus.runRetentionMaintenance({ dry_run: false });
            if (
              retRes.archived_thread_ids.length > 0 ||
              retRes.purged_thread_ids.length > 0 ||
              retRes.pruned_sessions_count > 0
            ) {
              this.log(
                `Retention pass: archived=${retRes.archived_thread_ids.length} purged_threads=${retRes.purged_thread_ids.length} pruned_sessions=${retRes.pruned_sessions_count}`,
              );
            }
          }
        } finally {
          retBus.close();
        }
      }
    } catch (err) {
      this.log(`Tick error: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      this.runningTick = false;
      if (this.pendingWake && !this.stopped) {
        this.pendingWake = false;
        void this.runSerializedTick();
      }
    }
  }

  start(): void {
    this.stopped = false;
    const initBus = new MessageBus(this.homeDir);
    const homeDir = initBus.paths.homeDir;
    const pollMs = initBus.getConfig().router.poll_interval_ms;
    initBus.close();

    this.log(`Started push router watching ${homeDir} (poll=${pollMs}ms)`);

    // Immediate initial tick
    void this.runSerializedTick();

    // Watch home directory for SQLite WAL writes for near-instant delivery
    try {
      this.watcher = watch(homeDir, (_eventType, filename) => {
        if (
          filename &&
          (filename.startsWith("bus.sqlite") || filename === "config.json")
        ) {
          if (this.debounceTimer) clearTimeout(this.debounceTimer);
          this.debounceTimer = setTimeout(() => {
            void this.runSerializedTick();
          }, 150);
        }
      });
      this.watcher.on("error", () => {
        // Fallback polling timer remains active
      });
    } catch {
      // Fallback polling timer remains active
    }

    this.pollTimer = setInterval(() => {
      void this.runSerializedTick();
    }, pollMs);
  }

  stop(): void {
    this.stopped = true;
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    if (this.watcher) {
      this.watcher.close();
      this.watcher = null;
    }
    this.log("Stopped push router.");
  }
}
