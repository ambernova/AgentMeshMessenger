import { MessageBus } from "../core/bus.js";
import { buildHookOutput, readStdinJson, type HookStdinPayload } from "./format.js";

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
      const result = bus.collectForHookInjection(
        conversationId,
        Array.isArray(payload.workspacePaths) ? payload.workspacePaths : [],
        payload.cwd,
        payload.modelName ?? null,
      );
      const output = buildHookOutput(result, bus.getConfig());
      process.stdout.write(`${JSON.stringify(output)}\n`);
    } finally {
      bus.close();
    }
  } catch {
    // Lifecycle hooks must always fail open
    process.stdout.write("{}\n");
  }
}

void main();
