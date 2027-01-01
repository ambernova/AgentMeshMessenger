import { basename } from "node:path";
import { MessageBus } from "../core/bus.js";
import { buildHookOutput, readStdinJson, writeFdSync } from "./format.js";

interface CodexHookStdinPayload {
  session_id?: string;
  thread_id?: string;
  conversation_id?: string;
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
  try {
    const payload = await readStdinJson<CodexHookStdinPayload>();
    const { dataDir, eventOverride } = parseCliArgs(process.argv.slice(2));
    const rawSessionId =
      payload.session_id?.trim() ||
      payload.thread_id?.trim() ||
      payload.conversation_id?.trim();
    const cwd = payload.cwd?.trim() || process.cwd();
    const hookEventName =
      payload.hook_event_name?.trim() || eventOverride || "UserPromptSubmit";

    if (!rawSessionId) {
      process.stdout.write("{}\n");
      return;
    }

    const conversationId = rawSessionId.startsWith("codex-")
      ? rawSessionId
      : `codex-${rawSessionId}`;

    const parentId =
      payload.parent_session_id?.trim() || payload.parent_thread_id?.trim() || null;
    const isSubagent = Boolean(
      payload.is_subagent || payload.agent_id?.trim() || parentId,
    );

    const bus = new MessageBus(dataDir);
    const defaultTitle = cwd ? `Codex (${basename(cwd)})` : "Codex";
    try {
      // SessionEnd: archive closed session so it leaves the active Sessions roster
      if (hookEventName === "SessionEnd") {
        bus.registerOrTouchSession({
          conversation_id: conversationId,
          workspace_paths: cwd ? [cwd] : [],
          cwd,
          client_type: "codex",
          title: defaultTitle,
          is_subagent: isSubagent,
          parent_conversation_id: parentId,
          live_run_state: "NOT_FOUND",
        });
        bus.archiveSession(conversationId, true);
        process.stdout.write("{}\n");
        return;
      }

      // Stop hook: mark Codex session IDLE so the Push Router can safely queue/resume it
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
        client_type: "codex",
        title: defaultTitle,
        is_subagent: isSubagent,
        parent_conversation_id: parentId,
        live_run_state: liveState,
        reactivate_archived: true,
      });

      const result = bus.collectForHookInjection(
        conversationId,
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
    process.stdout.write("{}\n");
  }
}

void main();
