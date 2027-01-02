import { spawn } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { BusError, MessageBus } from "../core/bus.js";
import { DEFAULT_CONFIG } from "../core/config.js";
import { ensureMessengerDirs, expandTilde, getMessengerPaths } from "../core/paths.js";
import { LiveAntigravityClient } from "../router/client.js";
import { PushRouterEngine } from "../router/engine.js";
import { formatDoctorReport, runDoctorReport } from "./doctor.js";
import { formatTerminalAnalytics } from "./stats.js";
import {
  getTrayStatusSummary,
  installMacosTray,
  startMacosTray,
  stopMacosTray,
  uninstallMacosTray,
} from "./tray.js";
import { startStandaloneUiServer } from "./ui-server.js";

interface ParsedArgs {
  command: string;
  positionals: string[];
  flags: Record<string, string | boolean>;
}

function parseArgs(argv: string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token) continue;
    if (token.startsWith("--")) {
      const eq = token.indexOf("=");
      if (eq !== -1) {
        flags[token.slice(2, eq)] = token.slice(eq + 1);
      } else {
        const key = token.slice(2);
        const next = argv[i + 1];
        if (next && !next.startsWith("--")) {
          flags[key] = next;
          i++;
        } else {
          flags[key] = true;
        }
      }
    } else {
      positionals.push(token);
    }
  }

  return {
    command: positionals[0] ?? "help",
    positionals: positionals.slice(1),
    flags,
  };
}

function getStringFlag(flags: Record<string, string | boolean>, key: string): string | undefined {
  const val = flags[key];
  return typeof val === "string" ? val : undefined;
}

declare const __APP_VERSION__: string | undefined;
declare const __BUILD_COMMIT__: string | undefined;

const CLI_VERSION =
  typeof __APP_VERSION__ === "string" && __APP_VERSION__ ? __APP_VERSION__ : "0.5.1";
const CLI_COMMIT = typeof __BUILD_COMMIT__ === "string" ? __BUILD_COMMIT__ : "";

function printHelp(): void {
  console.log(`AgentMeshMessenger v${CLI_VERSION} (amm / agent-mesh-messenger / agy-messenger) — Local-first cross-agent message bus

Usage:
  amm <command> [options]

Commands:
  init [--force]                      Initialize config, policy & SQLite WAL bus
  doctor                              Run health, SQLite FTS5 parity, policy & plugin diagnostics
  status                              Show bus status, session count, unread & held counts
  projects [--group <name>]           List all configured & active projects (including empty ones)
  sessions [--project <alias>]        List registered sessions (Antigravity, Claude Code, Codex, MCP)
  inbox [--project <alias>] [--since <ISO>] [--until <ISO>] [--all]
                                      Inspect inbox messages (owner view includes held_owner)
  search <query> [--project <alias>] [--limit <N>] [--no-archived]
                                      Full-text search (SQLite FTS5) across active & archived messages
  read <MSG-ID | THR-ID> [--compact]  Read thread history (owner view; --compact summarizes earlier hops)
  approve <MSG-ID> [--by <name>]      Approve a held_owner message & reset thread hop_count
  close <THR-ID> [--note <text>] [--archive]
                                      Close a thread silently (marks CLOSED & acked, sends no agent alert)
  archive <THR-ID>                    Archive a completed thread out of active inbox
  unarchive <THR-ID>                  Restore an archived thread back to active inbox
  maintain [--dry-run] [--archive-days <N>] [--purge-days <N>]
                                      Run archive & purge retention policy and reclaim WAL space
  stats [--today|--week|--month|--all] [--since <ISO>] [--until <ISO>] [--project <alias>] [--no-archived] [--export <csv|json>]
                                      Show workflow analytics, latency breakdown & bars in terminal
  ui [--port <port>] [--no-open]      Launch local loopback web UI (127.0.0.1) for Inbox & Analytics
  tray <install|start|stop|uninstall|status> [--no-login]
                                      Manage macOS Menu Bar attention indicator & clickable growls
  setup-client <claude|claude-desktop|codex|cursor|mcp> [--cwd <dir>] [--role <role>] [--enable-ui]
                                      Print MCP config snippet (Claude Desktop enables SEP-1865 side-panel UI)
  external-push <passive|notify|wake|inherit> [--project <alias>] [--notify-held on|off] [--notify-wake on|off] [--sound on|off] [--renudge <min>] [--ui-port <port>] [--claude-mode bg|print]
                                      Configure autonomous external wake (Claude Code / Codex) & OS notifications
  export [--thread <ID>] [--output <dir>] [--channel <ch>]
                                      Export messages to append-only Markdown files
  install [--client antigravity|claude|codex|all] [--target <dir>] [--symlink]
                                      Install built native plugin bundle(s) for Antigravity, Claude Code, and/or Codex
  install-sidecar [--target <dir>]     Install Antigravity active push router sidecar
  push-once                           Run a single push-router tick against pending push deliveries
  sync-sessions                       Sync live runState/titles from ConversationService & hide subagent children
  version                             Print AgentMeshMessenger version and build commit

Global Options:
  --data-dir <path>                   Override canonical data directory (or set AGENT_MESH_HOME / AGY_MESSENGER_HOME)
  --json                              Output machine-readable JSON
  -v, --version                       Print version and exit
`);
}

function runInit(dataDir: string | undefined, force: boolean, asJson: boolean): void {
  const paths = getMessengerPaths(dataDir);
  ensureMessengerDirs(paths);

  const created: string[] = [];
  if (force || !existsSync(paths.configPath)) {
    const templateConfig = {
      ...DEFAULT_CONFIG,
      projects: {
        "example-repo-a": {
          paths: ["/path/to/repo-a"],
          delivery_mode: "passive",
          allow_push: true,
          allow_spawn_conversation: false,
        },
      },
    };
    writeFileSync(paths.configPath, `${JSON.stringify(templateConfig, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    created.push(paths.configPath);
  }

  if (force || !existsSync(paths.policyPath)) {
    const templatePolicy = {
      max_body_bytes: 65536,
      blocked_patterns: [
        {
          id: "private-key-block",
          category: "SECRETS",
          pattern: "-----BEGIN [A-Z ]*PRIVATE KEY-----",
          reason: "Private key material is blocked by content policy.",
        },
      ],
      blocked_literals: [],
      blocked_path_prefixes: [],
      blocked_routes: [],
    };
    writeFileSync(paths.policyPath, `${JSON.stringify(templatePolicy, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    created.push(paths.policyPath);
  }

  const bus = new MessageBus(dataDir);
  bus.close();

  if (asJson) {
    console.log(JSON.stringify({ home: paths.homeDir, db: paths.dbPath, created }, null, 2));
  } else {
    console.log(`Initialized agy-messenger at ${paths.homeDir}`);
    console.log(`  SQLite DB: ${paths.dbPath}`);
    console.log(`  Config:    ${paths.configPath}`);
    console.log(`  Policy:    ${paths.policyPath}`);
    if (created.length > 0) {
      console.log(`  Created:   ${created.join(", ")}`);
    }
  }
}

type InstallClientTarget = "antigravity" | "claude" | "codex";

function syncClaudeInstalledCache(pluginSrc: string): string[] {
  const synced: string[] = [];
  const registryPath = join(homedir(), ".claude", "plugins", "installed_plugins.json");
  if (!existsSync(registryPath)) return synced;
  try {
    const raw = JSON.parse(readFileSync(registryPath, "utf8")) as {
      plugins?: Record<string, Array<{ installPath?: string }>>;
    };
    const plugins = raw.plugins ?? {};
    for (const [key, entries] of Object.entries(plugins)) {
      if (!key.startsWith("agent-mesh-messenger@") || !Array.isArray(entries)) {
        continue;
      }
      for (const entry of entries) {
        const p = entry?.installPath?.trim();
        if (p && existsSync(p)) {
          cpSync(pluginSrc, p, { recursive: true, force: true });
          synced.push(p);
        }
      }
    }
  } catch {
    // Best-effort cache sync; never fail install if Claude registry is absent/custom
  }
  return synced;
}

function syncCodexInstalledCache(pluginSrc: string): string[] {
  const synced: string[] = [];
  const cacheRoot = join(homedir(), ".codex", "plugins", "cache");
  if (!existsSync(cacheRoot)) return synced;
  try {
    for (const mktName of readdirSync(cacheRoot)) {
      const pluginDir = join(cacheRoot, mktName, "agent-mesh-messenger");
      if (!existsSync(pluginDir)) continue;
      for (const verName of readdirSync(pluginDir)) {
        const verDir = join(pluginDir, verName);
        if (existsSync(verDir)) {
          cpSync(pluginSrc, verDir, { recursive: true, force: true });
          synced.push(verDir);
        }
      }
    }
  } catch {
    // Best-effort cache sync; never fail install if Codex cache is absent/custom
  }
  return synced;
}

function installSinglePlugin(
  client: InstallClientTarget,
  scriptDir: string,
  targetFlag: string | undefined,
  useSymlink: boolean,
): { client: InstallClientTarget; mode: string; source: string; target: string; cache_synced?: string[]; note: string } {
  const candidatesByClient: Record<InstallClientTarget, { paths: string[]; marker: string; defaultTarget: string; note: string }> = {
    antigravity: {
      paths: [
        join(scriptDir, "plugins", "antigravity"),
        join(scriptDir, "plugin"),
        resolve(scriptDir, "..", "dist", "plugins", "antigravity"),
        resolve(scriptDir, "..", "dist", "plugin"),
      ],
      marker: "plugin.json",
      defaultTarget: join(homedir(), ".gemini", "config", "plugins", "agy-messenger"),
      note: "Antigravity auto-discovers ~/.gemini/config/plugins/agy-messenger/ without editing config.json.",
    },
    claude: {
      paths: [
        join(scriptDir, "plugins", "claude-code"),
        resolve(scriptDir, "..", "dist", "plugins", "claude-code"),
      ],
      marker: join(".claude-plugin", "plugin.json"),
      defaultTarget: join(homedir(), ".claude", "plugins", "agent-mesh-messenger"),
      note: "Load in Claude Code with `claude --plugin-dir ~/.claude/plugins/agent-mesh-messenger` or add the local marketplace via `claude plugin marketplace add`.",
    },
    codex: {
      paths: [
        join(scriptDir, "plugins", "codex"),
        resolve(scriptDir, "..", "dist", "plugins", "codex"),
      ],
      marker: "plugin.json",
      defaultTarget: join(homedir(), ".codex", "plugins", "agent-mesh-messenger"),
      note: "Use with Codex CLI via `codex plugin marketplace add <repo>/dist/plugins/codex-marketplace` or `agent-mesh-messenger setup-client codex`.",
    },
  };

  const spec = candidatesByClient[client];
  const pluginSrc = spec.paths.find((p) => existsSync(join(p, spec.marker)));
  if (!pluginSrc) {
    throw new BusError(
      "PLUGIN_BUILD_MISSING",
      `Built ${client} plugin bundle not found. Run \`pnpm run build\` first.`,
    );
  }

  const targetDir = targetFlag
    ? resolve(expandTilde(targetFlag))
    : spec.defaultTarget;

  mkdirSync(dirname(targetDir), { recursive: true });

  // Remove any existing installation or broken symlink before writing
  try {
    lstatSync(targetDir);
    rmSync(targetDir, { recursive: true, force: true });
  } catch {
    // Nothing exists at targetDir
  }

  if (useSymlink) {
    symlinkSync(pluginSrc, targetDir, process.platform === "win32" ? "junction" : "dir");
  } else {
    cpSync(pluginSrc, targetDir, { recursive: true });
  }

  const cacheSynced =
    !targetFlag && client === "claude"
      ? syncClaudeInstalledCache(pluginSrc)
      : !targetFlag && client === "codex"
        ? syncCodexInstalledCache(pluginSrc)
        : [];

  return {
    client,
    mode: useSymlink ? "symlinked" : "copied",
    source: pluginSrc,
    target: targetDir,
    ...(cacheSynced.length > 0 ? { cache_synced: cacheSynced } : {}),
    note: spec.note,
  };
}

function getCliScriptDir(): string {
  return dirname(fileURLToPath(import.meta.url));
}

function runInstall(flags: Record<string, string | boolean>, asJson: boolean): void {
  const scriptDir = getCliScriptDir();
  const clientFlag = (getStringFlag(flags, "client") ?? "antigravity").trim().toLowerCase();
  const targetFlag = getStringFlag(flags, "target");
  const useSymlink = Boolean(flags.symlink) && !Boolean(flags.copy);

  let clients: InstallClientTarget[];
  if (clientFlag === "all") {
    clients = ["antigravity", "claude", "codex"];
  } else if (clientFlag === "antigravity" || clientFlag === "agy") {
    clients = ["antigravity"];
  } else if (clientFlag === "claude" || clientFlag === "claude-code") {
    clients = ["claude"];
  } else if (clientFlag === "codex" || clientFlag === "codex-cli") {
    clients = ["codex"];
  } else {
    throw new BusError(
      "INVALID_INPUT",
      `Unknown --client '${clientFlag}'. Use antigravity, claude, codex, or all.`,
    );
  }

  if (clients.length > 1 && targetFlag) {
    throw new BusError(
      "INVALID_INPUT",
      "--target cannot be combined with --client all.",
    );
  }

  const results = clients.map((c) =>
    installSinglePlugin(c, scriptDir, targetFlag, useSymlink),
  );

  if (asJson) {
    console.log(
      JSON.stringify(
        results.length === 1 ? results[0] : { installed: results },
        null,
        2,
      ),
    );
  } else {
    for (const r of results) {
      console.log(`Installed AgentMeshMessenger ${r.client} plugin (${r.mode}):`);
      console.log(`  Source: ${r.source}`);
      console.log(`  Target: ${r.target}`);
      if (r.cache_synced && r.cache_synced.length > 0) {
        console.log(`  Cache:  ${r.cache_synced.join(", ")}`);
      }
      console.log(`  Note:   ${r.note}`);
    }
  }
}

function runInstallSidecar(
  flags: Record<string, string | boolean>,
  dataDir: string | undefined,
  asJson: boolean,
): void {
  const scriptDir = getCliScriptDir();
  const routerCandidates = [
    join(scriptDir, "router.mjs"),
    resolve(scriptDir, "..", "dist", "router.mjs"),
    join(scriptDir, "plugin", "bin", "router.mjs"),
  ];
  const routerSrc = routerCandidates.find((p) => existsSync(p));
  if (!routerSrc) {
    throw new BusError(
      "ROUTER_BUILD_MISSING",
      "Built router.mjs not found. Run `pnpm run build` first.",
    );
  }

  const targetFlag = getStringFlag(flags, "target");
  const sidecarDir = targetFlag
    ? resolve(expandTilde(targetFlag))
    : join(homedir(), ".gemini", "config", "sidecars", "agy-messenger-router");
  mkdirSync(sidecarDir, { recursive: true });

  const routerDest = join(sidecarDir, "router.mjs");
  cpSync(routerSrc, routerDest, { force: true });
  chmodSync(routerDest, 0o755);

  const inboxHtmlSrc = [
    join(dirname(routerSrc), "inbox.html"),
    join(scriptDir, "inbox.html"),
    resolve(scriptDir, "..", "dist", "inbox.html"),
  ].find((p) => existsSync(p));
  if (inboxHtmlSrc) {
    cpSync(inboxHtmlSrc, join(sidecarDir, "inbox.html"), { force: true });
  }

  const paths = getMessengerPaths(dataDir);
  const sidecarManifest = {
    command: "node",
    args: [routerDest],
    restart_policy: "always",
    display_name: "AgentMesh Push Router",
    description:
      "Watches ~/.config/agy-messenger/bus.sqlite and wakes idle target project sessions via agentapi send-message while enforcing NEEDS-OWNER and max_hops guardrails.",
    sandbox: {
      read_write_paths: [paths.homeDir],
    },
    agent_permissions: {
      allows_user_interactions: false,
    },
  };

  const manifestPath = join(sidecarDir, "sidecar.json");
  writeFileSync(manifestPath, `${JSON.stringify(sidecarManifest, null, 2)}\n`, "utf8");

  if (asJson) {
    console.log(
      JSON.stringify({ sidecarDir, manifestPath, routerDest, dataDir: paths.homeDir }, null, 2),
    );
  } else {
    console.log("Installed agy-messenger-router sidecar:");
    console.log(`  Sidecar:  ${sidecarDir}`);
    console.log(`  Manifest: ${manifestPath}`);
    console.log(`  Data dir: ${paths.homeDir}`);
    console.log(
      "  Note:     New sidecars start DISABLED; enable 'AgentMesh Push Router' in Antigravity Automations/Sidecars.",
    );
  }
}

function openUrlInBrowser(url: string): void {
  try {
    if (process.platform === "darwin") {
      spawn("open", [url], { detached: true, stdio: "ignore" }).unref();
    } else if (process.platform === "win32") {
      spawn("cmd", ["/c", "start", "", url], { detached: true, stdio: "ignore" }).unref();
    } else {
      spawn("xdg-open", [url], { detached: true, stdio: "ignore" }).unref();
    }
  } catch {
    // Non-fatal in headless/SSH terminals
  }
}

function resolveStatsWindow(flags: Record<string, string | boolean>): {
  since?: string;
  until?: string;
  label: string;
} {
  const rawSince = getStringFlag(flags, "since");
  const rawUntil = getStringFlag(flags, "until");
  if (rawSince || rawUntil) {
    const since =
      rawSince && /^\d{4}-\d{2}-\d{2}$/.test(rawSince)
        ? new Date(`${rawSince}T00:00:00`).toISOString()
        : rawSince;
    const until =
      rawUntil && /^\d{4}-\d{2}-\d{2}$/.test(rawUntil)
        ? new Date(`${rawUntil}T23:59:59.999`).toISOString()
        : rawUntil;
    return {
      since,
      until,
      label: `${rawSince ?? "start"} .. ${rawUntil ?? "now"}`,
    };
  }
  if (flags.all) {
    return { label: "All Time" };
  }
  const now = new Date();
  if (flags.month) {
    const start = new Date(now.getFullYear(), now.getMonth(), 1);
    return { since: start.toISOString(), label: "This Month" };
  }
  if (flags.week) {
    const day = now.getDay();
    const diffToMon = (day + 6) % 7;
    const start = new Date(
      now.getFullYear(),
      now.getMonth(),
      now.getDate() - diffToMon,
    );
    return { since: start.toISOString(), label: "This Week" };
  }
  // Default: Today
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  return { since: start.toISOString(), label: "Today" };
}

async function runUiServer(
  flags: Record<string, string | boolean>,
  dataDir: string | undefined,
  asJson: boolean,
): Promise<void> {
  const portFlag = getStringFlag(flags, "port");
  const explicitPort = portFlag !== undefined ? Number(portFlag) : undefined;
  if (
    explicitPort !== undefined &&
    (!Number.isInteger(explicitPort) || explicitPort < 0 || explicitPort > 65535)
  ) {
    throw new BusError("INVALID_INPUT", `Invalid --port value: ${portFlag}`);
  }

  let handle;
  try {
    handle = await startStandaloneUiServer({
      homeDir: dataDir,
      port: explicitPort ?? 4789,
    });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "EADDRINUSE" && explicitPort === undefined) {
      handle = await startStandaloneUiServer({ homeDir: dataDir, port: 0 });
    } else {
      throw err;
    }
  }

  const paths = getMessengerPaths(dataDir);
  const uiMetaPath = join(paths.homeDir, "router-ui.json");
  let wroteUiMeta = false;
  if (!existsSync(uiMetaPath)) {
    try {
      writeFileSync(
        uiMetaPath,
        `${JSON.stringify(
          {
            url: handle.url,
            port: handle.port,
            token: handle.token,
            pid: process.pid,
            started_at: new Date().toISOString(),
          },
          null,
          2,
        )}\n`,
        { encoding: "utf8", mode: 0o600 },
      );
      wroteUiMeta = true;
    } catch {
      // Non-fatal
    }
  }

  if (asJson) {
    console.log(JSON.stringify({ url: handle.url, port: handle.port }));
  } else {
    console.log(`AgentMeshMessenger UI running at ${handle.url}`);
    console.log("  Bound to loopback only (127.0.0.1) with per-session CSRF token.");
    console.log("  Press Ctrl+C to stop.");
  }

  if (!flags["no-open"]) {
    openUrlInBrowser(handle.url);
  }

  await new Promise<void>((resolveStop) => {
    const shutdown = () => {
      if (wroteUiMeta) {
        try {
          rmSync(uiMetaPath, { force: true });
        } catch {
          // Ignore cleanup errors
        }
      }
      void handle.close().finally(() => resolveStop());
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
  });
}

function runSetupClient(
  targetRaw: string | undefined,
  flags: Record<string, string | boolean>,
  dataDir: string | undefined,
  asJson: boolean,
): void {
  const target = (targetRaw ?? "").trim().toLowerCase();
  const validTargets = new Set([
    "claude",
    "claude-code",
    "claude-desktop",
    "codex",
    "cursor",
    "mcp",
  ]);
  if (!validTargets.has(target)) {
    throw new BusError(
      "INVALID_INPUT",
      "Usage: agent-mesh-messenger setup-client <claude|claude-desktop|codex|cursor|mcp> [--cwd <dir>] [--role <role>]",
    );
  }

  const pluginBinDir = join(homedir(), ".gemini", "config", "plugins", "agy-messenger", "bin");
  const claudePluginBinDir = join(
    homedir(),
    ".claude",
    "plugins",
    "agent-mesh-messenger",
    "bin",
  );
  const scriptDir = getCliScriptDir();
  const mcpServerPath =
    target === "claude-desktop" && existsSync(join(claudePluginBinDir, "mcp-server.mjs"))
      ? join(claudePluginBinDir, "mcp-server.mjs")
      : existsSync(join(pluginBinDir, "mcp-server.mjs"))
        ? join(pluginBinDir, "mcp-server.mjs")
        : join(scriptDir, "mcp-server.mjs");
  const codexPluginBinDir = join(
    homedir(),
    ".codex",
    "plugins",
    "agent-mesh-messenger",
    "bin",
  );
  const claudeHookPath = existsSync(join(pluginBinDir, "hook-claude.mjs"))
    ? join(pluginBinDir, "hook-claude.mjs")
    : join(scriptDir, "hook-claude.mjs");
  const codexHookPath = existsSync(join(codexPluginBinDir, "hook-codex.mjs"))
    ? join(codexPluginBinDir, "hook-codex.mjs")
    : existsSync(join(pluginBinDir, "hook-codex.mjs"))
      ? join(pluginBinDir, "hook-codex.mjs")
      : join(scriptDir, "hook-codex.mjs");

  const normalizedClient =
    target === "claude" || target === "claude-code" ? "claude-code" : target;
  const serverArgs = [mcpServerPath, "--client", normalizedClient];

  const cwdFlag = getStringFlag(flags, "cwd");
  const roleFlag = getStringFlag(flags, "role");
  if (cwdFlag) {
    serverArgs.push("--cwd", resolve(expandTilde(cwdFlag)));
  } else if (normalizedClient === "claude-desktop") {
    serverArgs.push("--cwd", process.cwd());
  }
  if (roleFlag) {
    serverArgs.push("--role", roleFlag);
  } else if (normalizedClient === "claude-desktop") {
    serverArgs.push("--role", "coordinator");
  }
  if (dataDir) {
    serverArgs.push("--data-dir", resolve(expandTilde(dataDir)));
  }
  if (flags["enable-ui"]) {
    serverArgs.push("--enable-ui");
  }
  const hasUiEnabled = normalizedClient === "claude-desktop" || Boolean(flags["enable-ui"]);

  // GUI desktop apps launched from Finder/Start Menu may lack Homebrew/nvm PATH;
  // use the absolute node executable path for claude-desktop.
  const nodeCommand =
    normalizedClient === "claude-desktop" ? process.execPath : "node";

  const claudeDesktopConfigPath =
    process.platform === "darwin"
      ? join(
          homedir(),
          "Library",
          "Application Support",
          "Claude",
          "claude_desktop_config.json",
        )
      : process.platform === "win32"
        ? join(
            process.env.APPDATA ?? join(homedir(), "AppData", "Roaming"),
            "Claude",
            "claude_desktop_config.json",
          )
        : join(homedir(), ".config", "Claude", "claude_desktop_config.json");

  if (asJson) {
    console.log(
      JSON.stringify(
        {
          client: normalizedClient,
          command: nodeCommand,
          args: serverArgs,
          agent_only: !hasUiEnabled,
          ui_enabled: hasUiEnabled,
          ...(normalizedClient === "claude-code"
            ? { hook_command: `node ${claudeHookPath}` }
            : {}),
          ...(normalizedClient === "claude-desktop"
            ? {
                config_path: claudeDesktopConfigPath,
                mcpServers: {
                  "agent-mesh": {
                    command: nodeCommand,
                    args: serverArgs,
                  },
                },
              }
            : {}),
        },
        null,
        2,
      ),
    );
    return;
  }

  console.log(
    hasUiEnabled
      ? `Setup snippet for ${normalizedClient} (SEP-1865 MCP App UI enabled — supports inline, side-panel & fullscreen Inbox):\n`
      : `Setup snippet for ${normalizedClient} (locked-down --agent-only mode, no owner app_* tools):\n`,
  );
  if (normalizedClient === "claude-desktop") {
    console.log(
      `Add to Claude Desktop config (${claudeDesktopConfigPath}):\n(Open via Claude Desktop -> Settings -> Developer -> Edit Config)\n`,
    );
    console.log(
      JSON.stringify(
        {
          mcpServers: {
            "agent-mesh": {
              command: nodeCommand,
              args: serverArgs,
            },
          },
        },
        null,
        2,
      ),
    );
    console.log(
      "\nTip: Pass --cwd /path/to/repo --role coordinator to bind Claude Desktop Chat to a specific project or coordinator workspace.",
    );
  } else if (normalizedClient === "claude-code") {
    console.log("1) Register MCP server via Claude Code CLI:");
    console.log(
      `   claude mcp add --scope user agent-mesh -- node ${serverArgs.map((a) => (a.includes(" ") ? JSON.stringify(a) : a)).join(" ")}`,
    );
    console.log("\n2) Optional: auto-inject unread messages on Claude Code turns (~/.claude/settings.json):");
    console.log(
      JSON.stringify(
        {
          hooks: {
            SessionStart: [
              { hooks: [{ type: "command", command: `node ${claudeHookPath}` }] },
            ],
            UserPromptSubmit: [
              { hooks: [{ type: "command", command: `node ${claudeHookPath}` }] },
            ],
          },
        },
        null,
        2,
      ),
    );
  } else if (normalizedClient === "codex") {
    console.log("1) Register MCP server via Codex CLI:");
    console.log(
      `   codex mcp add agent-mesh -- node ${serverArgs.map((a) => (a.includes(" ") ? JSON.stringify(a) : a)).join(" ")}`,
    );
    console.log("\n   Or add to ~/.codex/config.toml:");
    console.log(`[mcp_servers.agent-mesh]`);
    console.log(`command = "node"`);
    console.log(`args = ${JSON.stringify(serverArgs)}`);
    console.log("\n2) Recommended: enable lifecycle & Stop idle hooks in ~/.codex/hooks.json (then trust via /hooks in Codex):");
    console.log(
      JSON.stringify(
        {
          hooks: {
            SessionStart: [
              { hooks: [{ type: "command", command: `node ${codexHookPath}` }] },
            ],
            UserPromptSubmit: [
              { hooks: [{ type: "command", command: `node ${codexHookPath}` }] },
            ],
            Stop: [
              { hooks: [{ type: "command", command: `node ${codexHookPath} --event Stop` }] },
            ],
          },
        },
        null,
        2,
      ),
    );
  } else {
    console.log("Add to your MCP client configuration (e.g., .cursor/mcp.json or mcp.json):");
    console.log(
      JSON.stringify(
        {
          mcpServers: {
            "agent-mesh": {
              command: "node",
              args: serverArgs,
            },
          },
        },
        null,
        2,
      ),
    );
  }
  console.log("\nNotes:");
  console.log("  - Messages sent to Antigravity projects wake idle Antigravity sessions via the Push Router.");
  console.log("  - Owner approvals, Route Policies & Analytics remain gated to Antigravity Desktop or `agent-mesh-messenger ui`.");
}

async function main(): Promise<void> {
  const { command, positionals, flags } = parseArgs(process.argv.slice(2));
  const dataDir = getStringFlag(flags, "data-dir");
  const asJson = Boolean(flags.json);

  try {
    if (
      Boolean(flags.version) ||
      command === "version" ||
      command === "-v" ||
      command === "--version"
    ) {
      if (asJson) {
        console.log(
          JSON.stringify(
            { name: "agent-mesh-messenger", bin: "amm", version: CLI_VERSION, commit: CLI_COMMIT || null },
            null,
            2,
          ),
        );
      } else {
        console.log(
          `agent-mesh-messenger v${CLI_VERSION}${CLI_COMMIT ? ` (${CLI_COMMIT})` : ""}`,
        );
      }
      return;
    }

    if (Boolean(flags.help) || command === "help" || command === "--help" || command === "-h") {
      printHelp();
      return;
    }

    if (command === "init") {
      runInit(dataDir, Boolean(flags.force), asJson);
      return;
    }

    if (command === "doctor") {
      const report = runDoctorReport(dataDir);
      if (asJson) {
        console.log(JSON.stringify(report, null, 2));
      } else {
        console.log(formatDoctorReport(report));
      }
      if (!report.ok) {
        process.exit(1);
      }
      return;
    }

    if (command === "install") {
      runInstall(flags, asJson);
      return;
    }

    if (command === "install-sidecar") {
      runInstallSidecar(flags, dataDir, asJson);
      return;
    }

    if (command === "push-once") {
      const engine = new PushRouterEngine({
        homeDir: dataDir,
        client: new LiveAntigravityClient(),
      });
      const outcome = await engine.tickOnce();
      console.log(JSON.stringify(outcome, null, 2));
      return;
    }

    if (command === "sync-sessions") {
      const engine = new PushRouterEngine({
        homeDir: dataDir,
        client: new LiveAntigravityClient(),
      });
      const outcome = await engine.syncSessionMetadata();
      console.log(JSON.stringify(outcome, null, 2));
      return;
    }

    if (command === "ui") {
      await runUiServer(flags, dataDir, asJson);
      return;
    }

    if (command === "tray") {
      const action = (positionals[0] ?? "status").toLowerCase();
      if (action === "install") {
        const res = installMacosTray({
          dataDir,
          enableLaunchAgent: !Boolean(flags["no-login"]),
          startNow: !Boolean(flags["no-start"]),
        });
        if (asJson) {
          console.log(JSON.stringify(res, null, 2));
        } else {
          console.log(`Built macOS Menu Bar companion: ${res.appBundleDir}`);
          if (res.launchAgentPath) {
            console.log(`Login LaunchAgent installed:   ${res.launchAgentPath}`);
          }
          console.log(
            res.started
              ? "AgentMesh Tray started — look for the AgentMeshMessenger icon in your macOS menu bar."
              : "Run `agent-mesh-messenger tray start` to launch it.",
          );
        }
        return;
      }
      if (action === "start") {
        startMacosTray(dataDir);
        const status = getTrayStatusSummary(dataDir);
        console.log(
          asJson
            ? JSON.stringify(status, null, 2)
            : "AgentMesh Tray started — look for the AgentMeshMessenger icon in your macOS menu bar.",
        );
        return;
      }
      if (action === "stop") {
        const stopped = stopMacosTray();
        console.log(
          asJson
            ? JSON.stringify({ stopped }, null, 2)
            : stopped
              ? "Stopped AgentMesh Tray."
              : "AgentMesh Tray was not running.",
        );
        return;
      }
      if (action === "uninstall") {
        uninstallMacosTray(dataDir);
        console.log(
          asJson
            ? JSON.stringify({ uninstalled: true }, null, 2)
            : "Uninstalled AgentMesh Tray and removed LaunchAgent.",
        );
        return;
      }
      if (action === "status") {
        const status = getTrayStatusSummary(dataDir);
        if (asJson) {
          console.log(JSON.stringify(status, null, 2));
        } else {
          console.log("AgentMesh Menu Bar Tray status:");
          console.log(`  Platform:          ${status.platform}`);
          console.log(`  Installed:         ${status.installed ? "yes" : "no"} (${status.app_bundle})`);
          console.log(`  Running:           ${status.running ? "yes" : "no"}`);
          console.log(`  Router UI server:  ${status.router_ui_active ? status.router_ui_url : "offline"}`);
        }
        return;
      }
      throw new BusError(
        "INVALID_INPUT",
        "Usage: agent-mesh-messenger tray <install|start|stop|uninstall|status> [--no-login]",
      );
    }

    if (command === "setup-client") {
      runSetupClient(positionals[0], flags, dataDir, asJson);
      return;
    }

    const bus = new MessageBus(dataDir);
    try {
      switch (command) {
        case "status": {
          const sessions = bus.listSessions();
          const inbox = bus.getInbox({
            unread_only: true,
            include_held: true,
            include_held_bodies: true,
            limit: 200,
          });
          const pendingCount = inbox.messages.filter(
            (m) => m.delivery.state === "pending" || m.delivery.state === "dispatched",
          ).length;
          const summary = {
            home: bus.paths.homeDir,
            db: bus.paths.dbPath,
            sessions_count: sessions.length,
            unread_deliverable_count: pendingCount,
            held_owner_count: inbox.held_count,
            held_messages: inbox.held_summaries,
          };
          if (asJson) {
            console.log(JSON.stringify(summary, null, 2));
          } else {
            console.log(`agy-messenger status (${summary.home})`);
            console.log(`  Sessions registered:  ${summary.sessions_count}`);
            console.log(`  Unread deliverable:   ${summary.unread_deliverable_count}`);
            console.log(`  Held (NEEDS-OWNER):   ${summary.held_owner_count}`);
            for (const h of summary.held_messages) {
              console.log(
                `    - ${h.id} (${h.from_project} -> ${h.to_project}) [${h.status} / ${h.hold_reason}] "${h.topic}"`,
              );
            }
          }
          break;
        }

        case "projects": {
          const group = getStringFlag(flags, "group");
          const projects = bus.listProjects(group);
          if (asJson) {
            console.log(JSON.stringify({ count: projects.length, projects }, null, 2));
          } else if (projects.length === 0) {
            console.log("No projects configured or registered.");
          } else {
            for (const p of projects) {
              const grp = p.group ? `[${p.group}] ` : "";
              const defRole = p.default_role ? ` default_role=${p.default_role}` : "";
              console.log(
                `${(grp + p.alias).padEnd(26)} mode=${p.delivery_mode.padEnd(7)} sessions=${p.active_sessions_count} unread=${p.unread_count} held=${p.held_count}${defRole}`,
              );
            }
          }
          break;
        }

        case "sessions": {
          const project = getStringFlag(flags, "project");
          const sessions = bus.listSessions(project);
          if (asJson) {
            console.log(JSON.stringify({ count: sessions.length, sessions }, null, 2));
          } else if (sessions.length === 0) {
            console.log("No registered sessions.");
          } else {
            for (const s of sessions) {
              console.log(
                `${s.project_alias.padEnd(20)} ${s.conversation_id}  role=${s.role ?? "-"}  accept=${s.accept_incoming}  last_seen=${s.last_seen_at}`,
              );
            }
          }
          break;
        }

        case "inbox": {
          const project = getStringFlag(flags, "project");
          const since = getStringFlag(flags, "since");
          const until = getStringFlag(flags, "until");
          const showAll = Boolean(flags.all);
          const result = bus.getInbox({
            project,
            since,
            until,
            unread_only: !showAll,
            include_held: true,
            include_held_bodies: true,
            limit: 200,
          });
          if (asJson) {
            console.log(JSON.stringify(result, null, 2));
          } else if (result.messages.length === 0) {
            console.log("Inbox is empty.");
          } else {
            for (const item of result.messages) {
              const m = item.message;
              const d = item.delivery;
              const holdTag = d.state === "held_owner" ? ` [HELD:${d.hold_reason}]` : "";
              console.log(
                `${m.id}  ${m.thread_id}  ${m.from_project} -> ${m.to_project}  [${m.status}/${d.state}]${holdTag}  "${m.topic}"`,
              );
            }
          }
          break;
        }

        case "search": {
          const query = positionals.join(" ").trim();
          if (!query) {
            throw new BusError(
              "INVALID_INPUT",
              "Usage: agent-mesh-messenger search <query> [--project <alias>] [--limit <N>] [--no-archived]",
            );
          }
          const project = getStringFlag(flags, "project");
          const limitStr = getStringFlag(flags, "limit");
          const limit = limitStr !== undefined ? Number(limitStr) : 20;
          const result = bus.searchMessages({
            query,
            project,
            include_archived: !Boolean(flags["no-archived"]),
            limit: Number.isFinite(limit) ? limit : 20,
            is_owner: true,
          });
          if (asJson) {
            console.log(JSON.stringify(result, null, 2));
          } else if (result.results.length === 0) {
            console.log(`No messages matching "${result.query}".`);
          } else {
            console.log(
              `Found ${result.count} match(es) via ${result.engine.toUpperCase()} for "${result.query}":`,
            );
            for (const r of result.results) {
              const tags = [
                r.status,
                r.delivery_state === "held_owner" ? "HELD" : null,
                r.archived_at ? "ARCHIVED" : null,
              ]
                .filter(Boolean)
                .join("/");
              console.log(
                `  ${r.message_id}  ${r.thread_id}  ${r.from_project} -> ${r.to_project}  [${tags}]  "${r.topic}"`,
              );
              console.log(`    ${r.snippet}`);
            }
          }
          break;
        }

        case "read": {
          const target = positionals[0];
          if (!target) {
            throw new BusError("INVALID_INPUT", "Usage: agy-messenger read <MSG-ID | THR-ID> [--compact]");
          }
          const compact = Boolean(flags.compact);
          const result = bus.readThread({
            thread_or_msg_id: target,
            is_owner: true,
            compact,
          });
          if (asJson) {
            console.log(JSON.stringify(result, null, 2));
          } else {
            console.log(
              `Thread ${result.thread.thread_id} — "${result.thread.topic}" (hops: ${result.thread.hop_count}/${result.thread.max_hops}${compact ? `, compact saved ~${result.approx_saved_bytes ?? 0}B` : ""})`,
            );
            for (const item of result.messages) {
              const m = item.message;
              const d = item.delivery;
              console.log("\n" + "-".repeat(72));
              console.log(
                `${m.id} | ${m.from_project} -> ${m.to_project} | status=${m.status} | delivery=${d.state}${d.hold_reason ? ` (${d.hold_reason})` : ""} | hop=${m.hop_count}${item.compacted ? " | compacted" : ""} | ${m.created_at}`,
              );
              console.log("-".repeat(72));
              console.log(m.body);
            }
          }
          break;
        }

        case "approve": {
          const msgId = positionals[0];
          if (!msgId) {
            throw new BusError("INVALID_INPUT", "Usage: amm approve <MSG-ID> [--by <name>] [--extend <N>]");
          }
          const approvedBy = getStringFlag(flags, "by") ?? "owner-cli";
          const extendRaw = getStringFlag(flags, "extend");
          const extendMaxHops = extendRaw ? Number(extendRaw) : undefined;
          const result = bus.approveOwnerGate(msgId, approvedBy, {
            extend_max_hops: extendMaxHops,
          });
          if (asJson) {
            console.log(JSON.stringify(result, null, 2));
          } else {
            console.log(
              `Approved ${result.message.id} (${result.message.from_project} -> ${result.message.to_project}).`,
            );
            console.log(
              `  Delivery state: ${result.delivery.state} | Thread ${result.thread.thread_id} hop_count reset to ${result.thread.hop_count}/${result.thread.max_hops}`,
            );
          }
          break;
        }

        case "close": {
          const threadId = positionals[0];
          if (!threadId) {
            throw new BusError(
              "INVALID_INPUT",
              "Usage: agent-mesh-messenger close <THR-ID> [--note <text>] [--archive]",
            );
          }
          const res = bus.closeThreadSilently(threadId, {
            closed_by: "owner-cli",
            note: getStringFlag(flags, "note"),
            archive: Boolean(flags.archive),
          });
          if (asJson) {
            console.log(
              JSON.stringify(
                {
                  thread_id: res.thread.thread_id,
                  message_id: res.message.message.id,
                  archived_at: res.thread.archived_at,
                  settled_pending_count: res.settled_pending_count,
                },
                null,
                2,
              ),
            );
          } else {
            console.log(
              `Closed thread ${res.thread.thread_id} silently via ${res.message.message.id} (no agent notified; settled ${res.settled_pending_count} pending delivery/deliveries).`,
            );
          }
          break;
        }

        case "archive": {
          const threadId = positionals[0];
          if (!threadId) {
            throw new BusError("INVALID_INPUT", "Usage: agy-messenger archive <THR-ID>");
          }
          const res = bus.archiveThread(threadId, "owner-cli");
          if (asJson) {
            console.log(JSON.stringify(res, null, 2));
          } else {
            console.log(`Archived thread ${res.thread_id} at ${res.archived_at}.`);
          }
          break;
        }

        case "unarchive": {
          const threadId = positionals[0];
          if (!threadId) {
            throw new BusError("INVALID_INPUT", "Usage: agy-messenger unarchive <THR-ID>");
          }
          const res = bus.unarchiveThread(threadId, "owner-cli");
          if (asJson) {
            console.log(JSON.stringify(res, null, 2));
          } else {
            console.log(`Unarchived thread ${res.thread_id}.`);
          }
          break;
        }

        case "maintain": {
          const dryRun = Boolean(flags["dry-run"]);
          const archiveDaysStr = getStringFlag(flags, "archive-days");
          const purgeDaysStr = getStringFlag(flags, "purge-days");
          const res = bus.runRetentionMaintenance({
            dry_run: dryRun,
            archive_after_days: archiveDaysStr !== undefined ? Number(archiveDaysStr) : undefined,
            purge_after_days: purgeDaysStr !== undefined ? Number(purgeDaysStr) : undefined,
          });
          if (asJson) {
            console.log(JSON.stringify(res, null, 2));
          } else {
            console.log(`Retention maintenance${dryRun ? " (DRY RUN)" : ""}:`);
            console.log(`  Threads to archive / archived: ${res.archived_thread_ids.length}`);
            console.log(`  Threads to purge / purged:     ${res.purged_thread_ids.length} (${res.purged_messages_count} messages)`);
            console.log(`  Markdown exported pre-purge:   ${res.exported_before_purge_count}`);
            console.log(`  Stale hidden sessions pruned:  ${res.pruned_sessions_count}`);
            console.log(`  WAL/DB space reclaimed:        ${res.reclaimed_wal}`);
          }
          break;
        }

        case "stats": {
          const { since, until, label } = resolveStatsWindow(flags);
          const project = getStringFlag(flags, "project");
          const includeArchived = !Boolean(flags["no-archived"]);
          const query = {
            since,
            until,
            project,
            include_archived: includeArchived,
            tz_offset_minutes: new Date().getTimezoneOffset(),
          };
          const exportFmt = getStringFlag(flags, "export");
          if (exportFmt) {
            if (exportFmt !== "csv" && exportFmt !== "json") {
              throw new BusError(
                "INVALID_INPUT",
                "Invalid --export format. Use --export csv or --export json.",
              );
            }
            const exported = bus.exportAnalytics(query, exportFmt);
            if (asJson) {
              console.log(
                JSON.stringify(
                  {
                    file_path: exported.file_path,
                    filename: exported.filename,
                    format: exported.format,
                    bytes: exported.bytes,
                  },
                  null,
                  2,
                ),
              );
            } else {
              console.log(
                `Exported ${exported.format.toUpperCase()} analytics (${exported.bytes} bytes) -> ${exported.file_path}`,
              );
            }
            break;
          }

          const report = bus.getAnalytics(query);
          if (asJson) {
            console.log(JSON.stringify(report, null, 2));
          } else {
            console.log(formatTerminalAnalytics(report, label));
          }
          break;
        }

        case "export": {
          const result = bus.exportMarkdown({
            thread_id: getStringFlag(flags, "thread"),
            since: getStringFlag(flags, "since"),
            until: getStringFlag(flags, "until"),
            output_dir: getStringFlag(flags, "output"),
            channel: getStringFlag(flags, "channel"),
            is_owner: true,
          });
          if (asJson) {
            console.log(JSON.stringify(result, null, 2));
          } else {
            console.log(`Exported ${result.exported_count} message(s):`);
            for (const f of result.files) {
              console.log(`  ${f.message_id} -> ${f.file_path}`);
            }
          }
          break;
        }

        case "external-push": {
          const modeArg = positionals[0]?.trim().toLowerCase();
          const project = getStringFlag(flags, "project");
          const notifyHeldFlag = getStringFlag(flags, "notify-held");
          const notifyWakeFlag = getStringFlag(flags, "notify-wake");
          const soundFlag = getStringFlag(flags, "sound");
          const renudgeFlag = getStringFlag(flags, "renudge");
          const uiPortFlag = getStringFlag(flags, "ui-port");
          const claudeModeFlag = getStringFlag(flags, "claude-mode");

          if (
            modeArg &&
            modeArg !== "passive" &&
            modeArg !== "notify" &&
            modeArg !== "wake" &&
            modeArg !== "inherit"
          ) {
            throw new BusError(
              "INVALID_INPUT",
              "Usage: agent-mesh-messenger external-push <passive|notify|wake|inherit> [--project <alias>] [--notify-held on|off] [--notify-wake on|off] [--claude-mode bg|print]",
            );
          }
          if (claudeModeFlag && claudeModeFlag !== "bg" && claudeModeFlag !== "print") {
            throw new BusError("INVALID_INPUT", "Invalid --claude-mode. Use 'bg' or 'print'.");
          }

          let cfg = bus.getConfig();
          if (project) {
            if (!modeArg) {
              throw new BusError("INVALID_INPUT", "Specify mode (passive|notify|wake|inherit) with --project.");
            }
            cfg = bus.setExternalPushMode(
              project,
              modeArg === "inherit" ? null : (modeArg as "passive" | "notify" | "wake"),
            );
          } else {
            cfg = bus.updateRouterNotificationConfig({
              external_push_mode:
                modeArg && modeArg !== "inherit"
                  ? (modeArg as "passive" | "notify" | "wake")
                  : undefined,
              notify_on_held:
                notifyHeldFlag !== undefined
                  ? notifyHeldFlag === "on" || notifyHeldFlag === "true"
                  : undefined,
              notify_on_external_wake:
                notifyWakeFlag !== undefined
                  ? notifyWakeFlag === "on" || notifyWakeFlag === "true"
                  : undefined,
              notify_sound:
                soundFlag !== undefined
                  ? soundFlag === "on" || soundFlag === "true"
                  : undefined,
              notify_renudge_minutes:
                renudgeFlag !== undefined ? Number(renudgeFlag) : undefined,
              ui_port:
                uiPortFlag !== undefined ? Number(uiPortFlag) : undefined,
              claude_wake_mode: claudeModeFlag as "bg" | "print" | undefined,
            });
          }

          if (asJson) {
            console.log(JSON.stringify({ router: cfg.router, project: project ?? "*" }, null, 2));
          } else {
            console.log("External push & notification settings:");
            console.log(`  Global external_push_mode: ${cfg.router.external_push_mode}`);
            console.log(`  Claude wake mode:          ${cfg.router.claude_wake_mode} (permission: ${cfg.router.claude_permission_mode})`);
            console.log(`  Notify on held gates:      ${cfg.router.notify_on_held ? "ON" : "OFF"}`);
            console.log(`  Notify on external wake:   ${cfg.router.notify_on_external_wake ? "ON" : "OFF"}`);
            console.log(`  Tier-1 alert sound:        ${cfg.router.notify_sound ? "ON" : "OFF"}`);
            console.log(`  Held approval re-nudge:    ${cfg.router.notify_renudge_minutes > 0 ? `${cfg.router.notify_renudge_minutes}m` : "OFF"}`);
            console.log(`  Router UI/tray port:       ${cfg.router.ui_port > 0 ? `127.0.0.1:${cfg.router.ui_port}` : "OFF"}`);
            if (project) {
              console.log(
                `  Project '${project}' override: ${cfg.projects[project]?.external_push_mode ?? "inherit"}`,
              );
            }
          }
          break;
        }

        default:
          throw new BusError("UNKNOWN_COMMAND", `Unknown command '${command}'. Run 'amm help'.`);
      }
    } finally {
      bus.close();
    }
  } catch (err) {
    const code = err instanceof BusError ? err.code : "ERROR";
    const message = err instanceof Error ? err.message : String(err);
    if (asJson) {
      console.error(JSON.stringify({ error: code, message }, null, 2));
    } else {
      console.error(`[${code}] ${message}`);
    }
    process.exitCode = 1;
  }
}

void main();
