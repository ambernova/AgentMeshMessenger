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
  // Ensure DB and schema migrations are initialized once at startup, then close
  // so every tool call opens a fresh short-lived connection with clean WAL visibility.
  const initBus = new MessageBus(dataDir);
  initBus.close();

  const server = createMessengerMcpServer(dataDir);
  const transport = new StdioServerTransport();

  process.on("SIGINT", () => process.exit(0));
  process.on("SIGTERM", () => process.exit(0));

  await server.connect(transport);
}

void main();
