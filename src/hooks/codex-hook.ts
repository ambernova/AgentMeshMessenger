import { basename } from "node:path";
import { AuditLogger } from "../core/audit.js";
import { MessageBus } from "../core/bus.js";
import { getMessengerPaths } from "../core/paths.js";
import { buildHookOutput, readStdinJson, writeFdSync } from "./format.js";

interface CodexHookStdinPayload {
  session_id?: string;
  thread_id?: string;
  conversation_id?: string;
  turn_id?: string;
  timestamp?: string;
  cwd?: string;
  hook_event_name?: string;
  agent_id?: string;
  parent_session_id?: string;
  parent_thread_id?: string;
  is_subagent?: boolean;
}

function parseCliArgs(argv: string[]): { dataDir?: string; eventOverride?: string } {
  let dataDir: string | undefined;
  let eventOverride: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--data-dir" && argv[i + 1]) {
      dataDir = argv[++i];
    } else if (arg?.startsWith("--data-dir=")) {
      dataDir = arg.slice("--data-dir=".length);
    } else if (arg === "--event" && argv[i + 1]) {
      eventOverride = argv[++i];
    } else if (arg?.startsWith("--event=")) {
      eventOverride = arg.slice("--event=".length);
    }
  }
  return { dataDir, eventOverride };
}

async function main(): Promise<void> {
  const { dataDir, eventOverride } = parseCliArgs(process.argv.slice(2));
  let hookEventName = eventOverride || "UserPromptSubmit";
  let rawSessionIdForAudit: string | null = null;
  try {
    const payload = await readStdinJson<CodexHookStdinPayload>();
    const rawSessionId =
      payload.session_id?.trim() ||
      payload.thread_id?.trim() ||
      payload.conversation_id?.trim();
    rawSessionIdForAudit = rawSessionId ?? null;
    const cwd = payload.cwd?.trim() || process.cwd();
    hookEventName =
      payload.hook_event_name?.trim() || eventOverride || "UserPromptSubmit";
    const turnId = payload.turn_id?.trim() || null;
    const eventAt =
      payload.timestamp?.trim() && !Number.isNaN(Date.parse(payload.timestamp.trim()))
        ? new Date(Date.parse(payload.timestamp.trim())).toISOString()
        : new Date().toISOString();

    if (!rawSessionId) {
      process.stdout.write("{}\n");
      return;
    }

    const prefixedDefault = rawSessionId.startsWith("codex-")
      ? rawSessionId
      : `codex-${rawSessionId}`;

    const parentId =
      payload.parent_session_id?.trim() || payload.parent_thread_id?.trim() || null;
    const isSubagent = Boolean(
      payload.is_subagent || payload.agent_id?.trim() || parentId,
    );

    const bus = new MessageBus(dataDir);
    // Preserve existing bare-UUID or codex-prefixed session rows without creating duplicates
    const existingResolved = bus.resolveCodexSessionId(rawSessionId, "codex");
    const conversationId = bus.getSession(existingResolved)
      ? existingResolved
      : prefixedDefault;
    const defaultTitle = cwd ? `Codex (${basename(cwd)})` : "Codex";
    try {
      // SessionEnd: archive closed session so it leaves the active Sessions roster
      if (hookEventName === "SessionEnd") {
        const reg = bus.registerOrTouchSession({
          conversation_id: conversationId,
          workspace_paths: cwd ? [cwd] : [],
          cwd,
          client_type: "codex",
          title: defaultTitle,
          is_subagent: isSubagent,
          parent_conversation_id: parentId,
          live_run_state: "NOT_FOUND",
          live_state_at: eventAt,
          live_turn_id: turnId,
        });
        bus.archiveSession(reg.conversation_id, true);
        process.stdout.write("{}\n");
        return;
      }

      // Stop hook: mark Codex session IDLE so the Push Router can immediately dispatch queued messages
      if (hookEventName === "Stop") {
        bus.registerOrTouchSession({
          conversation_id: conversationId,
          workspace_paths: cwd ? [cwd] : [],
          cwd,
          client_type: "codex",
          title: defaultTitle,
          is_subagent: isSubagent,
          parent_conversation_id: parentId,
          live_run_state: "RUN_STATE_IDLE",
          live_state_at: eventAt,
          live_turn_id: turnId,
          reactivate_archived: true,
        });
        process.stdout.write("{}\n");
        return;
      }

      const liveState =
        hookEventName === "SessionStart"
          ? "RUN_STATE_IDLE"
          : "RUN_STATE_RUNNING";
      const reg = bus.registerOrTouchSession({
        conversation_id: conversationId,
        workspace_paths: cwd ? [cwd] : [],
        cwd,
        client_type: "codex",
        title: defaultTitle,
        is_subagent: isSubagent,
        parent_conversation_id: parentId,
        live_run_state: liveState,
        live_state_at: eventAt,
        live_turn_id: turnId,
        reactivate_archived: true,
      });

      const result = bus.collectForHookInjection(
        reg.conversation_id,
        cwd ? [cwd] : [],
        cwd,
        null,
        "codex",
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
      } catch (writeErr) {
        bus.releaseHookDeliveryClaim(
          result.session.conversation_id,
          result.claimed_deliveries,
          result.held_messages.map((h) => h.id),
        );
        bus.audit.log("codex_hook_error", {
          hook_event_name: hookEventName,
          conversation_id: result.session.conversation_id,
          stage: "stdout_write",
          error_code:
            (writeErr as NodeJS.ErrnoException)?.code ?? "WRITE_FAILED",
        });
      }
    } finally {
      bus.close();
    }
  } catch (err) {
    // Log metadata-only callback failure (zero prompt or message bodies) and fail open
    try {
      const paths = getMessengerPaths(dataDir);
      const audit = new AuditLogger(paths.auditLogPath);
      audit.log("codex_hook_error", {
        hook_event_name: hookEventName,
        session_id: rawSessionIdForAudit,
        stage: "hook_main",
        error_code:
          (err as NodeJS.ErrnoException)?.code ??
          (err instanceof Error ? err.name : "UNKNOWN_ERROR"),
      });
    } catch {
      // Never block fail-open exit
    }
    process.stdout.write("{}\n");
  }
}

void main();
