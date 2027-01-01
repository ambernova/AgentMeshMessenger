import { randomBytes } from "node:crypto";
import { resolve } from "node:path";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { MessageBus } from "../core/bus.js";
import { createMessengerMcpServer } from "./tools.js";

interface ServerCliArgs {
  dataDir?: string;
  agentOnly: boolean;
  enableUi: boolean;
  clientType?: string;
  cwd?: string;
  sessionId?: string;
  role?: string;
  title?: string;
}

function normalizeClientType(raw: string): string {
  const lower = raw.trim().toLowerCase();
  if (lower === "claude" || lower === "claude-code" || lower === "claudecode") {
    return "claude-code";
  }
  if (lower === "codex" || lower === "codex-cli" || lower === "openai-codex") {
    return "codex";
  }
  if (lower === "agy" || lower === "antigravity") {
    return "antigravity";
  }
  return lower || "mcp";
}

function formatClientDisplayName(clientType: string): string {
  switch (clientType) {
    case "claude-code":
      return "Claude Code";
    case "claude-desktop":
      return "Claude Desktop";
    case "codex":
      return "Codex";
    case "cursor":
      return "Cursor";
    case "gemini-cli":
      return "Gemini CLI";
    default:
      return clientType.toUpperCase();
  }
}

function parseServerArgs(argv: string[]): ServerCliArgs {
  const out: ServerCliArgs = { agentOnly: false, enableUi: false };
  const getVal = (i: number, flag: string): [string | undefined, number] => {
    const token = argv[i] ?? "";
    const prefix = `${flag}=`;
    if (token.startsWith(prefix)) {
      return [token.slice(prefix.length), i];
    }
    if (token === flag && argv[i + 1] && !argv[i + 1]!.startsWith("--")) {
      return [argv[i + 1], i + 1];
    }
    return [undefined, i];
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? "";
    if (arg === "--agent-only") {
      out.agentOnly = true;
      continue;
    }
    if (arg === "--enable-ui") {
      out.enableUi = true;
      continue;
    }
    for (const [flag, key] of [
      ["--data-dir", "dataDir"],
      ["--client", "clientType"],
      ["--cwd", "cwd"],
      ["--session-id", "sessionId"],
      ["--role", "role"],
      ["--title", "title"],
    ] as const) {
      if (arg === flag || arg.startsWith(`${flag}=`)) {
        const [val, nextIdx] = getVal(i, flag);
        if (val) {
          out[key] = val;
        }
        i = nextIdx;
        break;
      }
    }
  }

  return out;
}

async function main(): Promise<void> {
  const args = parseServerArgs(process.argv.slice(2));
  const normalizedClient = args.clientType
    ? normalizeClientType(args.clientType)
    : undefined;
  const isExternalClient = Boolean(
    normalizedClient && normalizedClient !== "antigravity",
  );
  // External CLI hosts default to agentOnly so models can never invoke owner app_* tools.
  // SEP-1865 UI hosts (Claude Desktop, or desktop clients opted in with --enable-ui) can
  // expose ui:// + visibility:["app"] safely while still binding sender conversation_id.
  const sep1865UiHost = normalizedClient === "claude-desktop" || args.enableUi;
  const agentOnly = args.agentOnly || (isExternalClient && !sep1865UiHost);

  // Ensure DB and schema migrations are initialized once at startup.
  const initBus = new MessageBus(args.dataDir);
  let boundConversationId: string | undefined;
  let boundToExplicitNative = false;
  try {
    if (isExternalClient || args.agentOnly) {
      const clientType = normalizedClient ?? "mcp";
      const resolvedCwd = resolve(args.cwd ?? process.cwd());
      const envClaudeRaw =
        clientType === "claude-code"
          ? process.env.CLAUDE_CODE_SESSION_ID?.trim()
          : undefined;
      const envClaudeId = envClaudeRaw
        ? envClaudeRaw.startsWith("claude-")
          ? envClaudeRaw
          : `claude-${envClaudeRaw}`
        : undefined;
      const explicitSessionId = args.sessionId?.trim() || envClaudeId;

      if (explicitSessionId) {
        boundToExplicitNative = true;
        // If hooks already registered this exact native session (potentially in a git
        // worktree cwd while MCP spawned in the main repo), touch without clobbering cwd.
        const touched = initBus.touchExistingSession(explicitSessionId);
        if (touched) {
          boundConversationId = touched.conversation_id;
        } else {
          const session = initBus.registerOrTouchSession({
            conversation_id: explicitSessionId,
            workspace_paths: [resolvedCwd],
            cwd: resolvedCwd,
            client_type: clientType,
            role: args.role ?? null,
            title:
              args.title ??
              `${formatClientDisplayName(clientType)} (${resolvedCwd.split(/[\\/]/).filter(Boolean).pop() ?? "workspace"})`,
            reactivate_archived: true,
          });
          boundConversationId = session.conversation_id;
        }
      } else {
        // Strict isolated fallback: never guess or bind to another session by cwd.
        const sessionId = `${clientType}-${randomBytes(4).toString("hex")}`;
        const session = initBus.registerOrTouchSession({
          conversation_id: sessionId,
          workspace_paths: [resolvedCwd],
          cwd: resolvedCwd,
          client_type: clientType,
          role: args.role ?? null,
          title:
            args.title ??
            `${formatClientDisplayName(clientType)} (${resolvedCwd.split(/[\\/]/).filter(Boolean).pop() ?? "workspace"})`,
        });
        boundConversationId = session.conversation_id;
      }
    }
  } finally {
    initBus.close();
  }

  const server = createMessengerMcpServer(args.dataDir, {
    agentOnly,
    boundConversationId,
    clientType: normalizedClient,
  });
  const transport = new StdioServerTransport();

  // Archive ephemeral synthetic external sessions cleanly when the MCP client closes stdio
  const isSyntheticEphemeral = Boolean(
    boundConversationId && !boundToExplicitNative,
  );
  let cleanedUp = false;
  const archiveSyntheticOnExit = () => {
    if (cleanedUp || !isSyntheticEphemeral || !boundConversationId) return;
    cleanedUp = true;
    try {
      const cleanupBus = new MessageBus(args.dataDir, { skipMigrations: true });
      try {
        cleanupBus.archiveSession(boundConversationId, true);
      } finally {
        cleanupBus.close();
      }
    } catch {
      // Best-effort cleanup on exit
    }
  };

  transport.onclose = () => {
    archiveSyntheticOnExit();
  };
  process.stdin.once("end", archiveSyntheticOnExit);
  process.on("SIGINT", () => {
    archiveSyntheticOnExit();
    process.exit(0);
  });
  process.on("SIGTERM", () => {
    archiveSyntheticOnExit();
    process.exit(0);
  });

  await server.connect(transport);
}

void main();
