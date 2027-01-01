import { MessageBus } from "../core/bus.js";
import { LiveAntigravityClient } from "../router/client.js";
import {
  buildHookOutput,
  readStdinJson,
  writeFdSync,
  type HookStdinPayload,
} from "./format.js";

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
    const payload = await readStdinJson<HookStdinPayload>();

    // Strict debounce: only run on turn start (invocationNum === 0), never on tool-call rounds.
    if (typeof payload.invocationNum === "number" && payload.invocationNum !== 0) {
      process.stdout.write("{}\n");
      return;
    }

    const conversationId = payload.conversationId?.trim();
    if (!conversationId) {
      process.stdout.write("{}\n");
      return;
    }

    const dataDir = parseDataDirArg(process.argv.slice(2));
    const bus = new MessageBus(dataDir);
    try {
      const existing = bus.getSession(conversationId);
      if (existing?.is_subagent) {
        process.stdout.write("{}\n");
        return;
      }

      // Skip registering ephemeral subagents on first sight when LS address is available
      let metaTitle: string | null = null;
      let metaRunState: string | null = null;
      if (!existing && process.env.ANTIGRAVITY_LS_ADDRESS) {
        const client = new LiveAntigravityClient();
        const meta = await client.getConversationMetadata(conversationId, 150);
        if (meta.parentConversationId) {
          process.stdout.write("{}\n");
          return;
        }
        metaTitle = meta.title;
        metaRunState = meta.runState !== "UNAVAILABLE" ? meta.runState : null;
      }

      const result = bus.collectForHookInjection(
        conversationId,
        Array.isArray(payload.workspacePaths) ? payload.workspacePaths : [],
        payload.cwd,
        payload.modelName ?? null,
      );
      if (metaTitle || metaRunState) {
        bus.updateSessionRuntimeMetadata(conversationId, {
          title: metaTitle,
          live_run_state: metaRunState,
        });
      }
      const output = buildHookOutput(result, bus.getConfig());
      try {
        writeFdSync(1, `${JSON.stringify(output)}\n`);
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
