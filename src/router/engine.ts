import { watch, type FSWatcher } from "node:fs";
import { MessageBus } from "../core/bus.js";
import type { AppConfig, MessageWithDelivery } from "../core/types.js";
import type { AntigravityRuntimeClient } from "./client.js";

export interface TickOutcome {
  checked: number;
  dispatched: string[];
  held: string[];
  deferred_busy: string[];
  deferred_external: string[];
  deferred_no_session: string[];
  errors: Array<{ message_id: string; error: string }>;
}

export function formatPushEnvelope(
  item: MessageWithDelivery,
  targetConversationId: string,
  config: AppConfig,
): { title: string; content: string } {
  const m = item.message;
  const title = `agy-messenger: ${m.from_project} -> ${m.to_project} (${m.topic})`;
  const bodyBytes = Buffer.byteLength(m.body, "utf8");
  const canInline = bodyBytes <= config.inline_body_limit_bytes;

  const lines: string[] = [
    `[agy-messenger:push msg=${m.id} thread=${m.thread_id} from=${m.from_project} status=${m.status}]`,
    "",
    `New inter-project message **${m.id}** from **${m.from_project}** (topic: \`${m.topic}\`, status: \`${m.status}\`, thread: \`${m.thread_id}\`):`,
  ];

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
    onLog?: (line: string) => void;
  }) {
    this.homeDir = options.homeDir;
    this.client = options.client;
    this.onLog = options.onLog;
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
  async syncSessionMetadata(): Promise<{ checked: number; subagents_hidden: number; archived_hidden: number }> {
    const result = { checked: 0, subagents_hidden: 0, archived_hidden: 0 };
    if (!this.client.getConversationMetadata) {
      return result;
    }
    const bus = new MessageBus(this.homeDir);
    try {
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
        bus.updateSessionRuntimeMetadata(s.conversation_id, {
          title: meta.title,
          live_run_state: meta.runState,
          is_subagent: isSubagent,
          parent_conversation_id: meta.parentConversationId,
          is_archived: meta.archived,
        });
        if (isSubagent) result.subagents_hidden++;
        if (meta.archived) result.archived_hidden++;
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
      held: [],
      deferred_busy: [],
      deferred_external: [],
      deferred_no_session: [],
      errors: [],
    };

    // Open fresh SQLite connection per tick so WAL checkpoints cleanly
    const bus = new MessageBus(this.homeDir);
    try {
      const config = bus.getConfig();
      const eligible = bus.listPushEligibleDeliveries(nowIso);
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

        // External MCP clients (Claude Code, Codex, Cursor, etc.) cannot be woken via
        // Antigravity's agentapi; keep the delivery pending cleanly for their hook/pull
        // without burning push retry attempts or spawning an Antigravity conversation.
        if (externalCandidates.length > 0) {
          outcome.deferred_external.push(msg.id);
          continue;
        }

        // No live candidate session found for target project
        const projCfg = config.projects[del.to_project];
        if (projCfg?.allow_spawn_conversation && projCfg.project_id) {
          try {
            const placeholderConv = "<new-session>";
            const envelope = formatPushEnvelope(item, placeholderConv, config);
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
