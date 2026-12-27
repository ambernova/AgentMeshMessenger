import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { MessageBus } from "../core/bus.js";
import { createMessengerMcpServer } from "./tools.js";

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
  const dataDir = parseDataDirArg(process.argv.slice(2));
  const bus = new MessageBus(dataDir);
  const server = createMessengerMcpServer(bus);
  const transport = new StdioServerTransport();

  const cleanup = () => {
    try {
      bus.close();
    } catch {
      // ignore
    }
  };
  process.on("SIGINT", () => {
    cleanup();
    process.exit(0);
  });
  process.on("SIGTERM", () => {
    cleanup();
    process.exit(0);
  });

  await server.connect(transport);
}

void main();
