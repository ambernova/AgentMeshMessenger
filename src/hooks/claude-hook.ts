import { randomBytes } from "node:crypto";
import { statSync } from "node:fs";
import { basename } from "node:path";
import { MessageBus } from "../core/bus.js";
import { getMessengerPaths } from "../core/paths.js";
import {
  buildHookOutput,
  formatWakeStderrMessage,
  readStdinJson,
  writeFdSync,
} from "./format.js";

interface ClaudeHookStdinPayload {
  session_id?: string;
  cwd?: string;
  hook_event_name?: string;
  agent_id?: string;
  agent_type?: string;
  parent_session_id?: string;
  transcript_path?: string;
  is_subagent?: boolean;
}

interface ParsedArgs {
  dataDir?: string;
  eventOverride?: string;
  mode?: string;
  pollMs: number;
  heartbeatMs: number;
  initialDelayMs?: number;
  maxRuntimeMs?: number;
}

function parseCliArgs(argv: string[]): ParsedArgs {
  const out: ParsedArgs = {
    pollMs: 1500,
    heartbeatMs: 10_000,
  };
  const readNum = (raw: string | undefined, fallback: number): number => {
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--data-dir" && argv[i + 1]) {
      out.dataDir = argv[++i];
    } else if (arg?.startsWith("--data-dir=")) {
      out.dataDir = arg.slice("--data-dir=".length);
    } else if (arg === "--event" && argv[i + 1]) {
      out.eventOverride = argv[++i];
    } else if (arg?.startsWith("--event=")) {
      out.eventOverride = arg.slice("--event=".length);
    } else if (arg === "--mode" && argv[i + 1]) {
      out.mode = argv[++i];
    } else if (arg?.startsWith("--mode=")) {
      out.mode = arg.slice("--mode=".length);
    } else if (arg === "--poll-ms" && argv[i + 1]) {
      out.pollMs = readNum(argv[++i], out.pollMs);
    } else if (arg?.startsWith("--poll-ms=")) {
      out.pollMs = readNum(arg.slice("--poll-ms=".length), out.pollMs);
    } else if (arg === "--heartbeat-ms" && argv[i + 1]) {
      out.heartbeatMs = readNum(argv[++i], out.heartbeatMs);
    } else if (arg?.startsWith("--heartbeat-ms=")) {
      out.heartbeatMs = readNum(arg.slice("--heartbeat-ms=".length), out.heartbeatMs);
    } else if (arg === "--initial-delay-ms" && argv[i + 1]) {
      out.initialDelayMs = readNum(argv[++i], 0);
    } else if (arg?.startsWith("--initial-delay-ms=")) {
      out.initialDelayMs = readNum(arg.slice("--initial-delay-ms=".length), 0);
    } else if (arg === "--max-runtime-ms" && argv[i + 1]) {
      out.maxRuntimeMs = readNum(argv[++i], 0);
    } else if (arg?.startsWith("--max-runtime-ms=")) {
      out.maxRuntimeMs = readNum(arg.slice("--max-runtime-ms=".length), 0);
    }
  }
  return out;
}

function getDbMtimeStamp(dbPath: string): string {
  const parts: string[] = [];
  for (const p of [dbPath, `${dbPath}-wal`]) {
    try {
      const st = statSync(p);
      parts.push(`${st.mtimeMs}:${st.size}`);
    } catch {
      parts.push("missing");
    }
  }
  return parts.join("|");
}

function isParentAlive(initialPpid: number): boolean {
  if (initialPpid <= 1) return true;
  // On POSIX, reparenting to PID 1 (launchd/init) indicates the spawning Claude process exited
  if (process.platform !== "win32" && process.ppid === 1) {
    return false;
  }
  try {
    process.kill(initialPpid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return code !== "ESRCH";
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function runWakeWaiter(
  conversationId: string,
  cwd: string,
  hookEventName: string,
  args: ParsedArgs,
): Promise<void> {
  const leaseToken = randomBytes(8).toString("hex");
  const initialPpid = process.ppid;
  const startedAt = Date.now();
  const { dbPath } = getMessengerPaths(args.dataDir);
  const defaultTitle = cwd ? `Claude Code (${basename(cwd)})` : "Claude Code";

  // Check session state and claim the single-waiter lease.
  // Never resurrect a session that SessionEnd already archived while this async hook was starting.
  const initBus = new MessageBus(args.dataDir);
  try {
    const existing = initBus.getSession(conversationId);
    if (existing && (existing.is_archived || existing.is_subagent)) {
      process.exit(0);
      return;
    }
    if (!existing) {
      initBus.registerOrTouchSession({
        conversation_id: conversationId,
        workspace_paths: cwd ? [cwd] : [],
        cwd,
        client_type: "claude-code",
        title: defaultTitle,
        live_run_state: "RUN_STATE_IDLE",
      });
    }
    initBus.acquireWakeLease(conversationId, process.pid, leaseToken);
  } finally {
    initBus.close();
  }

  let shuttingDown = false;
  const releaseAndExit = (code: number) => {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      const cleanupBus = new MessageBus(args.dataDir, { skipMigrations: true });
      try {
        cleanupBus.releaseWakeLease(conversationId, leaseToken);
      } finally {
        cleanupBus.close();
      }
    } catch {
      // Best-effort lease release on shutdown
    }
    process.exit(code);
  };

  process.once("SIGINT", () => releaseAndExit(0));
  process.once("SIGTERM", () => releaseAndExit(0));

  // Let synchronous SessionStart hook claim first if starting alongside SessionStart
  const settleMs =
    args.initialDelayMs !== undefined
      ? args.initialDelayMs
      : hookEventName === "SessionStart"
        ? 1200
        : 200;
  if (settleMs > 0) {
    await sleep(settleMs);
  }

  let lastHeartbeatAt = Date.now();
  let lastDbStamp = "";
  let firstCheck = true;

  while (!shuttingDown) {
    if (args.maxRuntimeMs && Date.now() - startedAt >= args.maxRuntimeMs) {
      releaseAndExit(0);
      return;
    }

    if (!isParentAlive(initialPpid)) {
      releaseAndExit(0);
      return;
    }

    const nowMs = Date.now();
    const heartbeatDue = nowMs - lastHeartbeatAt >= args.heartbeatMs;
    const currentStamp = getDbMtimeStamp(dbPath);
    const dbChanged = firstCheck || currentStamp !== lastDbStamp;

    if (heartbeatDue || dbChanged) {
      firstCheck = false;
      lastDbStamp = currentStamp;

      let bus: MessageBus | null = null;
      try {
        bus = new MessageBus(args.dataDir, { skipMigrations: true });

        // Always verify our lease is still active before claiming any message
        const stillOwner = bus.refreshWakeLease(conversationId, leaseToken);
        if (!stillOwner) {
          bus.close();
          process.exit(0);
          return;
        }
        lastHeartbeatAt = nowMs;

        const claimed = bus.claimDeliverableForWakeWaiter(conversationId);
        if (claimed && claimed.messages.length > 0) {
          const wakeText = formatWakeStderrMessage(
            claimed.messages,
            bus.getConfig(),
            {
              client_type: claimed.session.client_type,
              title: claimed.session.title,
            },
            claimed.ack_token,
          );
          try {
            writeFdSync(2, wakeText);
          } catch {
            // Output pipe closed before Claude received the wake — roll back claim cleanly
            bus.releaseHookDeliveryClaim(conversationId, claimed.claimed);
            bus.releaseWakeLease(conversationId, leaseToken);
            bus.close();
            process.exit(0);
            return;
          }
          // Release lease before waking Claude; next Stop hook will spawn a fresh waiter
          bus.releaseWakeLease(conversationId, leaseToken);
          bus.close();
          process.exit(2);
          return;
        }
      } catch {
        // Transient SQLite busy / I/O error: retry on next poll tick
      } finally {
        try {
          bus?.close();
        } catch {
          // Ignore close errors
        }
      }
    }

    await sleep(args.pollMs);
  }
}

async function main(): Promise<void> {
  const args = parseCliArgs(process.argv.slice(2));
  try {
    const payload = await readStdinJson<ClaudeHookStdinPayload>();
    const rawSessionId = payload.session_id?.trim();
    const cwd = payload.cwd?.trim() || process.cwd();
    const hookEventName =
      payload.hook_event_name?.trim() || args.eventOverride || "UserPromptSubmit";

    if (!rawSessionId) {
      if (args.mode === "wake-waiter") {
        process.exit(0);
      }
      process.stdout.write("{}\n");
      return;
    }

    const conversationId = rawSessionId.startsWith("claude-")
      ? rawSessionId
      : `claude-${rawSessionId}`;

    const isSubagent = Boolean(
      payload.is_subagent ||
        payload.agent_id?.trim() ||
        payload.parent_session_id?.trim() ||
        (payload.transcript_path && /[\\/]subagents[\\/]/i.test(payload.transcript_path)),
    );

    if (args.mode === "wake-waiter") {
      if (isSubagent) {
        process.exit(0);
      }
      await runWakeWaiter(conversationId, cwd, hookEventName, args);
      return;
    }

    const bus = new MessageBus(args.dataDir);
    const defaultTitle = cwd ? `Claude Code (${basename(cwd)})` : "Claude Code";
    try {
      // SessionEnd: archive closed session and invalidate any running wake waiter lease
      if (hookEventName === "SessionEnd") {
        bus.registerOrTouchSession({
          conversation_id: conversationId,
          workspace_paths: cwd ? [cwd] : [],
          cwd,
          client_type: "claude-code",
          title: defaultTitle,
          is_subagent: isSubagent,
          parent_conversation_id: payload.parent_session_id?.trim() || null,
          live_run_state: "NOT_FOUND",
        });
        bus.archiveSession(conversationId, true);
        process.stdout.write("{}\n");
        return;
      }

      // Stop hook: mark Claude Code session IDLE so the wake waiter / Push Router can act
      if (hookEventName === "Stop") {
        bus.registerOrTouchSession({
          conversation_id: conversationId,
          workspace_paths: cwd ? [cwd] : [],
          cwd,
          client_type: "claude-code",
          title: defaultTitle,
          is_subagent: isSubagent,
          parent_conversation_id: payload.parent_session_id?.trim() || null,
          live_run_state: "RUN_STATE_IDLE",
          reactivate_archived: true,
        });
        process.stdout.write("{}\n");
        return;
      }

      const liveState =
        hookEventName === "SessionStart"
          ? "RUN_STATE_IDLE"
          : "RUN_STATE_RUNNING";
      bus.registerOrTouchSession({
        conversation_id: conversationId,
        workspace_paths: cwd ? [cwd] : [],
        cwd,
        client_type: "claude-code",
        title: defaultTitle,
        is_subagent: isSubagent,
        parent_conversation_id: payload.parent_session_id?.trim() || null,
        live_run_state: liveState,
        reactivate_archived: true,
      });

      const result = bus.collectForHookInjection(
        conversationId,
        cwd ? [cwd] : [],
        cwd,
        null,
        "claude-code",
        { exclusiveClaim: true, reactivateArchived: true },
      );
      const agyOutput = buildHookOutput(result, bus.getConfig());
      const parts = (agyOutput.injectSteps ?? [])
        .map((step) => step.systemMessage.systemMessage)
        .filter((text) => text.trim().length > 0);

      // Metadata-only attention hint if any owner approval is held for this project
      if (hookEventName === "UserPromptSubmit") {
        const heldForProject = bus.listHeldSummaries(result.session.project_alias, 20);
        if (heldForProject.length > 0) {
          const summary = heldForProject
            .slice(0, 3)
            .map(
              (h) =>
                `${h.id} (${h.from_project}->${h.to_project}: ${h.hold_reason})`,
            )
            .join(", ");
          parts.push(
            `[AgentMesh Attention] ${heldForProject.length} message(s) awaiting human owner approval: ${summary}. Inform the user they can review/approve in AgentMesh Inbox or run \`amm ui\` / \`amm approve <MSG-ID>\`.`,
          );
        }
      }

      const additionalContext = parts.join("\n\n");
      const outJson = additionalContext
        ? `${JSON.stringify({
            hookSpecificOutput: {
              hookEventName,
              additionalContext,
            },
          })}\n`
        : "{}\n";

      try {
        writeFdSync(1, outJson);
      } catch {
        bus.releaseHookDeliveryClaim(
          conversationId,
          result.claimed_deliveries,
          result.held_messages.map((h) => h.id),
        );
      }
    } finally {
      bus.close();
    }
  } catch {
    // Lifecycle hooks must always fail open
    if (args.mode === "wake-waiter") {
      process.exit(0);
    }
    try {
      process.stdout.write("{}\n");
    } catch {
      // Ignore stdout errors on fail-open
    }
  }
}

void main();
