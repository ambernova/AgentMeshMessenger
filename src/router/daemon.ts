import { LiveAntigravityClient } from "./client.js";
import { PushRouterEngine } from "./engine.js";

function parseArgs(argv: string[]): { dataDir?: string; once: boolean } {
  let dataDir: string | undefined;
  let once = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--once") {
      once = true;
    } else if (arg === "--data-dir" && argv[i + 1]) {
      dataDir = argv[i + 1];
      i++;
    } else if (arg?.startsWith("--data-dir=")) {
      dataDir = arg.slice("--data-dir=".length);
    }
  }
  return { dataDir, once };
}

async function main(): Promise<void> {
  const { dataDir, once } = parseArgs(process.argv.slice(2));
  const client = new LiveAntigravityClient();
  const engine = new PushRouterEngine({
    homeDir: dataDir,
    client,
    onLog: (line) => process.stderr.write(`${line}\n`),
  });

  if (once) {
    const outcome = await engine.tickOnce();
    process.stdout.write(`${JSON.stringify(outcome, null, 2)}\n`);
    return;
  }

  engine.start();

  const shutdown = () => {
    engine.stop();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

void main();
