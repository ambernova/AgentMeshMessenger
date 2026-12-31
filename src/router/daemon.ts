import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startStandaloneUiServer, type StandaloneUiServerHandle } from "../cli/ui-server.js";
import { MessageBus } from "../core/bus.js";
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

  if (once) {
    const engine = new PushRouterEngine({
      homeDir: dataDir,
      client,
      onLog: (line) => process.stderr.write(`${line}\n`),
    });
    const outcome = await engine.tickOnce();
    process.stdout.write(`${JSON.stringify(outcome, null, 2)}\n`);
    return;
  }

  // Start optional persistent loopback UI & tray status server (fail-open if port already bound)
  let uiHandle: StandaloneUiServerHandle | null = null;
  let uiMetaPath: string | null = null;
  try {
    const initBus = new MessageBus(dataDir);
    const uiPort = initBus.getConfig().router.ui_port ?? 4789;
    const homeDir = initBus.paths.homeDir;
    initBus.close();

    if (uiPort > 0) {
      uiHandle = await startStandaloneUiServer({ homeDir: dataDir, port: uiPort });
      uiMetaPath = join(homeDir, "router-ui.json");
      writeFileSync(
        uiMetaPath,
        `${JSON.stringify(
          {
            url: uiHandle.url,
            port: uiHandle.port,
            token: uiHandle.token,
            pid: process.pid,
            started_at: new Date().toISOString(),
          },
          null,
          2,
        )}\n`,
        { encoding: "utf8", mode: 0o600 },
      );
      process.stderr.write(
        `[agy-messenger-router] ${new Date().toISOString()} Persistent UI & tray server listening at ${uiHandle.url}\n`,
      );
    }
  } catch (err) {
    process.stderr.write(
      `[agy-messenger-router] ${new Date().toISOString()} Skipping embedded UI server: ${err instanceof Error ? err.message : String(err)}\n`,
    );
  }

  const engine = new PushRouterEngine({
    homeDir: dataDir,
    client,
    uiBaseUrl: uiHandle?.url,
    onLog: (line) => process.stderr.write(`${line}\n`),
  });

  engine.start();

  const shutdown = () => {
    engine.stop();
    if (uiMetaPath) {
      try {
        rmSync(uiMetaPath, { force: true });
      } catch {
        // Ignore cleanup errors
      }
    }
    if (uiHandle) {
      void uiHandle.close().finally(() => process.exit(0));
    } else {
      process.exit(0);
    }
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

void main();
