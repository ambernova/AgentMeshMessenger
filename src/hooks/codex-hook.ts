import { MessageBus } from "../core/bus.js";
import { buildHookOutput, readStdinJson } from "./format.js";

interface CodexHookStdinPayload {
  session_id?: string;
  thread_id?: string;
  conversation_id?: string;
  cwd?: string;
  hook_event_name?: string;
}

function parseDataDirArg(argv: string[]): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--data-dir" && argv[i + 1]) {
      return argv[i + 1];
    }
    if (arg?.startsWith("--data-dir=")) {
      return arg.slice("--data-dir=".length);
    }
  }
  return undefined;
}

async function main(): Promise<void> {
  try {
    const payload = await readStdinJson<CodexHookStdinPayload>();
    const rawSessionId =
      payload.session_id?.trim() ||
      payload.thread_id?.trim() ||
      payload.conversation_id?.trim();
    const cwd = payload.cwd?.trim() || process.cwd();
    const hookEventName = payload.hook_event_name?.trim() || "UserPromptSubmit";

    if (!rawSessionId) {
      process.stdout.write("{}\n");
      return;
    }

    const conversationId = rawSessionId.startsWith("codex-")
      ? rawSessionId
      : `codex-${rawSessionId}`;

    const dataDir = parseDataDirArg(process.argv.slice(2));
    const bus = new MessageBus(dataDir);
    try {
      const result = bus.collectForHookInjection(
        conversationId,
        cwd ? [cwd] : [],
        cwd,
        null,
        "codex",
      );
      const agyOutput = buildHookOutput(result, bus.getConfig());
      const additionalContext = (agyOutput.injectSteps ?? [])
        .map((step) => step.systemMessage.systemMessage)
        .filter((text) => text.trim().length > 0)
        .join("\n\n");
      if (!additionalContext) {
        process.stdout.write("{}\n");
        return;
      }

      process.stdout.write(
        `${JSON.stringify({
          hookSpecificOutput: {
            hookEventName,
            additionalContext,
          },
        })}\n`,
      );
    } finally {
      bus.close();
    }
  } catch {
    // Lifecycle hooks must always fail open
    process.stdout.write("{}\n");
  }
}

void main();
