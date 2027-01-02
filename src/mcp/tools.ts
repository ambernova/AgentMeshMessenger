import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { BusError, MessageBus } from "../core/bus.js";
import {
  CLAUDE_PERMISSION_MODES,
  CLAUDE_WAKE_MODES,
  DELIVERY_MODES,
  EXTERNAL_PUSH_MODES,
  MESSAGE_STATUSES,
} from "../core/types.js";
import { LiveAntigravityClient } from "../router/client.js";

export const INBOX_APP_URI = "ui://agy-messenger/inbox.html";
export const INBOX_APP_MIME = "text/html;profile=mcp-app";

const APP_ONLY_META = {
  ui: { visibility: ["app"] },
};

const INBOX_ENTRYPOINT_META = {
  ui: { resourceUri: INBOX_APP_URI },
  "com.google.antigravity/ui": {
    entrypoints: [
      {
        type: "aux_pane",
        title: "AgentMesh Inbox",
        hideFloatingComposer: true,
      },
      {
        type: "global",
        title: "AgentMesh Inbox",
      },
    ],
  },
  "openai/ui": {
    entrypoints: [
      { type: "global" },
      { type: "thread" },
    ],
  },
};

function loadInboxHtml(): string {
  const candidates = [
    process.env.AGY_MESSENGER_APP_HTML,
    join(dirname(fileURLToPath(import.meta.url)), "inbox.html"),
    join(process.cwd(), "dist", "inbox.html"),
  ].filter((p): p is string => Boolean(p && p.trim().length > 0));

  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return readFileSync(candidate, "utf8");
    }
  }
  throw new Error(
    "Unified Inbox HTML bundle (inbox.html) not found. Run `pnpm run build` first.",
  );
}

function formatError(err: unknown) {
  if (err instanceof BusError) {
    return {
      isError: true,
      content: [
        {
          type: "text" as const,
          text: JSON.stringify(
            {
              error: err.code,
              message: err.message,
              ...(err.details ? { details: err.details } : {}),
            },
            null,
            2,
          ),
        },
      ],
    };
  }
  const message = err instanceof Error ? err.message : String(err);
  return {
    isError: true,
    content: [
      {
        type: "text" as const,
        text: JSON.stringify({ error: "INTERNAL_ERROR", message }, null, 2),
      },
    ],
  };
}

function formatSuccess(payload: object) {
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(payload, null, 2),
      },
    ],
    structuredContent: payload as Record<string, unknown>,
  };
}

export interface MessengerMcpServerOptions {
  /** Omit all app_* owner tools, bus_open_inbox, and ui:// resource (mandatory for non-SEP-1865 hosts like Claude Code / Codex). */
  agentOnly?: boolean;
  /** Server-bound conversation_id for single-workspace external stdio MCP clients (auto-registered from cwd). */
  boundConversationId?: string;
  /** Client label (e.g., 'antigravity', 'claude-code', 'codex', 'cursor', 'mcp'). */
  clientType?: string;
}

export function createMessengerMcpServer(
  busOrHomeDir?: MessageBus | string,
  options: MessengerMcpServerOptions = {},
): McpServer {
  const server = new McpServer({
    name: "agy-messenger-bus",
    version: "0.5.1",
  });

  const boundId = options.boundConversationId;
  const requiredConvIdSchema = boundId
    ? z
        .string()
        .min(1)
        .optional()
        .describe(
          "Optional caller session ID (auto-bound to this MCP connection's server-verified session).",
        )
    : z
        .string()
        .min(1)
        .describe("Caller's Antigravity conversation_id (injected by SessionStart/PreInvocation).");

  function resolveCallerConversationId(requestedId: string | undefined): string {
    if (boundId) {
      if (requestedId && requestedId !== boundId) {
        throw new BusError(
          "SENDER_SPOOF_BLOCKED",
          `This external MCP connection (${options.clientType ?? "mcp"}) is bound to session '${boundId}' and cannot impersonate '${requestedId}'.`,
        );
      }
      return boundId;
    }
    if (!requestedId) {
      throw new BusError("INVALID_INPUT", "conversation_id is required.");
    }
    return requestedId;
  }

  function resolveOptionalConversationId(requestedId: string | undefined): string | undefined {
    if (boundId) {
      if (requestedId && requestedId !== boundId) {
        throw new BusError(
          "SENDER_SPOOF_BLOCKED",
          `This external MCP connection (${options.clientType ?? "mcp"}) is bound to session '${boundId}' and cannot impersonate '${requestedId}'.`,
        );
      }
      return boundId;
    }
    return requestedId;
  }

  // Open a fresh SQLite handle per tool call when given a dataDir (or undefined),
  // avoiding long-lived WAL/shm snapshots and allowing clean WAL checkpoints.
  function withBus<T>(fn: (bus: MessageBus) => T): T {
    if (busOrHomeDir instanceof MessageBus) {
      return fn(busOrHomeDir);
    }
    const bus = new MessageBus(busOrHomeDir, { skipMigrations: true });
    try {
      return fn(bus);
    } finally {
      bus.close();
    }
  }

  server.tool(
    "bus_send",
    "Send an immutable inter-project message after validating schema and content policy. Uses the caller's server-verified session identity so from_project cannot be spoofed.",
    {
      conversation_id: requiredConvIdSchema,
      to_project: z.string().min(1).describe("Target project alias (e.g., 'repo-b')."),
      topic: z.string().min(1).max(160).describe("Short subject or slug for the message."),
      body: z.string().min(1).describe("Markdown message payload."),
      status: z
        .enum(MESSAGE_STATUSES)
        .optional()
        .default("OPEN")
        .describe("Lifecycle status: OPEN | PROPOSED | AGREED | NEEDS-OWNER | CLOSED."),
      thread_id: z
        .string()
        .min(1)
        .optional()
        .describe("Existing thread_id to append to; omit to start a new thread."),
      ref_id: z
        .string()
        .min(1)
        .optional()
        .describe("Parent message ID (e.g., MSG-0001) being replied to."),
      to_conversation_id: z
        .string()
        .min(1)
        .optional()
        .describe("Optional explicit target conversation_id for disambiguation."),
      to_role: z
        .string()
        .min(1)
        .optional()
        .describe("Optional target session role claim (e.g., 'release-pipeline')."),
      delivery_mode: z
        .enum(DELIVERY_MODES)
        .optional()
        .default("auto")
        .describe("Delivery preference: auto (default) | passive | push."),
      notify_on_ack: z
        .boolean()
        .optional()
        .default(false)
        .describe("When true, automatically sends a non-looping completion receipt back to the sender when the recipient calls bus_ack."),
    },
    async (args) => {
      try {
        const callerId = resolveCallerConversationId(args.conversation_id);
        const result = withBus((bus) =>
          bus.sendMessage({ ...args, conversation_id: callerId }),
        );
        return formatSuccess({
          id: result.message.id,
          thread_id: result.message.thread_id,
          from_project: result.message.from_project,
          to_project: result.message.to_project,
          topic: result.message.topic,
          status: result.message.status,
          hop_count: result.message.hop_count,
          delivery_state: result.delivery.state,
          effective_mode: result.delivery.effective_mode,
          notify_on_ack: result.delivery.notify_on_ack,
          hold_reason: result.delivery.hold_reason,
          mirror_path: result.mirror_path,
          created_at: result.message.created_at,
        });
      } catch (err) {
        return formatError(err);
      }
    },
  );

  server.tool(
    "bus_inbox",
    "Fetch unread or filtered messages addressed to the current project/session. Held (NEEDS-OWNER / MAX_HOPS) message bodies are never exposed to agents until approved by the human owner.",
    {
      conversation_id: z
        .string()
        .min(1)
        .optional()
        .describe("Caller's conversation_id to resolve project and role."),
      project: z
        .string()
        .min(1)
        .optional()
        .describe("Explicit project alias (optional if conversation_id is provided)."),
      status: z.enum(MESSAGE_STATUSES).optional().describe("Filter by message status."),
      topic: z.string().min(1).optional().describe("Filter by exact topic."),
      since: z.string().min(1).optional().describe("Optional ISO 8601 UTC lower bound on created_at."),
      until: z.string().min(1).optional().describe("Optional ISO 8601 UTC upper bound on created_at."),
      unread_only: z
        .boolean()
        .optional()
        .default(true)
        .describe("When true (default), excludes already-acked messages."),
      include_held: z
        .boolean()
        .optional()
        .default(false)
        .describe("Include metadata-only summaries (no bodies) of held_owner messages."),
      limit: z.number().int().min(1).max(200).optional().default(50),
    },
    async (args) => {
      try {
        const callerId = resolveOptionalConversationId(args.conversation_id);
        const result = withBus((bus) =>
          bus.getInbox({
            ...args,
            conversation_id: callerId,
            include_held_bodies: false,
          }),
        );
        return formatSuccess(result);
      } catch (err) {
        return formatError(err);
      }
    },
  );

  server.tool(
    "bus_read_thread",
    "Retrieve the ordered message history for a thread_id or message ID (e.g., MSG-0001). Held messages are redacted for non-sender agents until owner approval. Pass compact: true for a token-saving digest (compacts earlier messages into concise previews while keeping the latest message in full).",
    {
      thread_or_msg_id: z
        .string()
        .min(1)
        .describe("Thread ID (THR-...) or any message ID (MSG-...) in the thread."),
      conversation_id: z
        .string()
        .min(1)
        .optional()
        .describe("Optional caller conversation_id."),
      compact: z
        .boolean()
        .optional()
        .default(false)
        .describe("When true, returns participants, status timeline, concise previews of earlier hops, and the full latest message to save context tokens."),
    },
    async (args) => {
      try {
        const callerId = resolveOptionalConversationId(args.conversation_id);
        const result = withBus((bus) =>
          bus.readThread({
            thread_or_msg_id: args.thread_or_msg_id,
            caller_conversation_id: callerId,
            is_owner: false,
            compact: args.compact,
          }),
        );
        return formatSuccess(result);
      } catch (err) {
        return formatError(err);
      }
    },
  );

  server.tool(
    "bus_search",
    "Full-text search (SQLite FTS5) across active and archived inter-project messages by keyword, phrase, or prefix. Held messages awaiting owner approval are excluded for non-sender agents.",
    {
      query: z
        .string()
        .min(1)
        .max(300)
        .describe("Search query (keywords, \"quoted phrase\", or prefix*)."),
      conversation_id: z
        .string()
        .min(1)
        .optional()
        .describe("Optional caller conversation_id."),
      project: z
        .string()
        .min(1)
        .optional()
        .describe("Optional project alias filter (matches either sender or recipient)."),
      status: z
        .enum(MESSAGE_STATUSES)
        .optional()
        .describe("Optional message status filter."),
      since: z
        .string()
        .min(1)
        .optional()
        .describe("Optional ISO 8601 UTC lower bound on created_at."),
      until: z
        .string()
        .min(1)
        .optional()
        .describe("Optional ISO 8601 UTC upper bound on created_at."),
      include_archived: z
        .boolean()
        .optional()
        .default(true)
        .describe("Include archived threads in search results (default true)."),
      limit: z
        .number()
        .int()
        .min(1)
        .max(100)
        .optional()
        .default(20)
        .describe("Maximum results to return (default 20, max 100)."),
    },
    async (args) => {
      try {
        const callerId = resolveOptionalConversationId(args.conversation_id);
        const result = withBus((bus) =>
          bus.searchMessages({
            query: args.query,
            project: args.project,
            status: args.status,
            since: args.since,
            until: args.until,
            include_archived: args.include_archived,
            limit: args.limit,
            caller_conversation_id: callerId,
            is_owner: false,
          }),
        );
        return formatSuccess(result);
      } catch (err) {
        return formatError(err);
      }
    },
  );

  server.tool(
    "bus_ack",
    "Acknowledge one or more delivered messages so lifecycle hooks do not re-inject them and other sessions know they are handled.",
    {
      conversation_id: requiredConvIdSchema,
      message_ids: z
        .array(z.string().min(1))
        .min(1)
        .describe("List of message IDs (e.g., ['MSG-0001']) to acknowledge."),
      note: z
        .string()
        .max(500)
        .optional()
        .describe("Optional short acknowledgment note."),
      ack_token: z
        .string()
        .min(1)
        .max(128)
        .optional()
        .describe(
          "Optional per-delivery receipt token printed by lifecycle/wake hooks, allowing a synthetic MCP fallback connection to acknowledge its own delivered messages safely without folder matching.",
        ),
    },
    async (args) => {
      try {
        const callerId = resolveCallerConversationId(args.conversation_id);
        const result = withBus((bus) =>
          bus.ackMessages({ ...args, conversation_id: callerId }),
        );
        return formatSuccess(result);
      } catch (err) {
        return formatError(err);
      }
    },
  );

  server.tool(
    "bus_list_sessions",
    "List registered Antigravity sessions across projects with aliases, roles, topics, and last-seen timestamps.",
    {
      project: z
        .string()
        .min(1)
        .optional()
        .describe("Optional project alias filter."),
    },
    async (args) => {
      try {
        const sessions = withBus((bus) => bus.listSessions(args.project));
        return formatSuccess({ count: sessions.length, sessions });
      } catch (err) {
        return formatError(err);
      }
    },
  );

  server.tool(
    "bus_list_projects",
    "Read-only project discovery: list all configured and active projects (including projects with 0 open sessions), their aliases, groups, default_role, delivery_mode, active session counts, and unread/held counts.",
    {
      group: z
        .string()
        .min(1)
        .optional()
        .describe("Optional project group filter."),
    },
    async (args) => {
      try {
        const projects = withBus((bus) => bus.listProjects(args.group));
        return formatSuccess({ count: projects.length, projects });
      } catch (err) {
        return formatError(err);
      }
    },
  );

  server.tool(
    "bus_delivery_status",
    "Inspect honest end-to-end delivery status for a specific message ID (state, attempts, next_attempt_at, dispatched_at, acked_at, ack_note, hold_reason, last_error).",
    {
      message_id: z
        .string()
        .min(1)
        .describe("Message ID (e.g., MSG-0001)."),
    },
    async (args) => {
      try {
        const status = withBus((bus) => bus.getDeliveryStatus(args.message_id));
        return formatSuccess(status);
      } catch (err) {
        return formatError(err);
      }
    },
  );

  server.tool(
    "bus_register_session",
    "Attach a role or subscribed topics to the current session, or toggle accept_incoming routing.",
    {
      conversation_id: requiredConvIdSchema,
      role: z
        .string()
        .nullable()
        .optional()
        .describe("Optional role label (e.g., 'release-pipeline'); pass null to clear."),
      topics: z
        .array(z.string().min(1))
        .optional()
        .describe("Optional list of subscribed topics."),
      accept_incoming: z
        .boolean()
        .optional()
        .describe("Set false to opt this session out of incoming passive/push routing."),
    },
    async (args) => {
      try {
        const callerId = resolveCallerConversationId(args.conversation_id);
        const session = withBus((bus) =>
          bus.updateSessionRegistration({ ...args, conversation_id: callerId }),
        );
        return formatSuccess({ session });
      } catch (err) {
        return formatError(err);
      }
    },
  );

  server.tool(
    "bus_export_markdown",
    "Export a thread or time range to append-only Markdown files (excludes held_owner messages).",
    {
      thread_id: z.string().min(1).optional().describe("Export only this thread_id."),
      since: z.string().min(1).optional().describe("ISO 8601 UTC lower bound."),
      until: z.string().min(1).optional().describe("ISO 8601 UTC upper bound."),
      output_dir: z
        .string()
        .min(1)
        .optional()
        .describe("Target root directory (defaults to mirror.root_dir in config.json)."),
      channel: z.string().min(1).optional().describe("Optional channel subdirectory."),
    },
    async (args) => {
      try {
        const result = withBus((bus) =>
          bus.exportMarkdown({ ...args, is_owner: false }),
        );
        return formatSuccess(result as unknown as Record<string, unknown>);
      } catch (err) {
        return formatError(err);
      }
    },
  );

  // In --agent-only / external MCP client mode (Claude Code, Codex, Cursor, etc.),
  // strictly omit the UI resource and all 15 app_* owner tools so hosts without
  // SEP-1865 visibility:["app"] filtering can never expose owner governance gates to models.
  if (options.agentOnly) {
    return server;
  }

  // ---------------------------------------------------------------------------
  // Phase 3: MCP App Unified Inbox UI Resource + Entrypoint + App-Only Tools
  // ---------------------------------------------------------------------------

  server.registerResource(
    "inter-project-inbox-ui",
    INBOX_APP_URI,
    {
      title: "AgentMesh Inbox",
      description:
        "Unified cross-agent inbox, NEEDS-OWNER approval queue, session roster, route policies, and workflow analytics UI.",
      mimeType: INBOX_APP_MIME,
      _meta: {
        ui: {
          prefersBorder: false,
        },
      },
    },
    async () => ({
      contents: [
        {
          uri: INBOX_APP_URI,
          mimeType: INBOX_APP_MIME,
          text: loadInboxHtml(),
        },
      ],
    }),
  );

  // Model-visible + UI entrypoint tool (all arguments optional for `{}` launches).
  // Never includes held_owner bodies in its CallToolResult so models never read them.
  server.registerTool(
    "bus_open_inbox",
    {
      title: "AgentMesh Inbox",
      description:
        "Open the interactive AgentMesh Inbox UI in the side pane or global sidebar, optionally scoped to messages from and to a specific project.",
      inputSchema: {
        project: z
          .string()
          .min(1)
          .optional()
          .describe("Optional initial project alias filter (shows threads from and to this project)."),
        conversation_id: z
          .string()
          .min(1)
          .optional()
          .describe("Optional caller conversation_id to auto-resolve the current project alias when project is omitted."),
        tab: z
          .enum(["inbox", "approvals", "sessions", "analytics", "audit"])
          .optional()
          .describe("Optional initial tab to open."),
        thread_id: z
          .string()
          .min(1)
          .optional()
          .describe("Optional initial thread_id to focus."),
      },
      _meta: INBOX_ENTRYPOINT_META,
    },
    async (args) => {
      try {
        const summary = withBus((bus) => {
          let resolvedProject = args.project?.trim() || "";
          if (!resolvedProject && args.conversation_id) {
            resolvedProject = bus.getSession(args.conversation_id)?.project_alias ?? "";
          }
          const allThreads = bus.listThreadSummaries(100);
          const threads = resolvedProject
            ? allThreads.filter((t) => t.participants.includes(resolvedProject))
            : allThreads;
          const sessions = bus.listSessions(resolvedProject || undefined);
          const unreadCount = threads.reduce((acc, t) => acc + t.unread_count, 0);
          const heldCount = threads.reduce((acc, t) => acc + t.held_count, 0);
          return {
            opened: true,
            project: resolvedProject || "ALL",
            tab: args.tab ?? "inbox",
            thread_id: args.thread_id ?? null,
            counts: {
              threads: threads.length,
              unread: unreadCount,
              held_owner: heldCount,
              sessions: sessions.length,
            },
          };
        });
        return formatSuccess(summary);
      } catch (err) {
        return formatError(err);
      }
    },
  );

  // App-only tools (visibility: ["app"]) — hidden from LLMs, callable only by the Inbox UI
  server.registerTool(
    "app_get_inbox_snapshot",
    {
      title: "Get Owner Inbox Snapshot",
      description: "App-only: Fetch full cross-project threads, held approvals, sessions, and audit log.",
      inputSchema: {},
      _meta: APP_ONLY_META,
    },
    async () => {
      try {
        const base = withBus((bus) => {
          const cfg = bus.getConfig();
          const threads = bus.listThreadSummaries(100);
          const inboxAll = bus.getInbox({
            unread_only: true,
            include_held: true,
            include_held_bodies: true,
            limit: 200,
          });
          const heldMessages = inboxAll.messages.filter(
            (m) => m.delivery.state === "held_owner",
          );
          const sessions = bus.listSessions();
          const projects = Object.entries(cfg.projects)
            .map(([alias, proj]) => ({
              alias,
              group: proj.group ?? null,
              default_role: proj.default_role ?? null,
              delivery_mode: proj.delivery_mode ?? cfg.default_delivery_mode,
              external_push_mode: proj.external_push_mode ?? null,
              max_hops: proj.max_hops ?? null,
              allow_push: proj.allow_push !== false,
              allow_spawn_conversation: Boolean(proj.allow_spawn_conversation),
            }))
            .sort((a, b) => a.alias.localeCompare(b.alias));
          const recentAudit = bus.readRecentAuditEvents(50);
          const policyInfo = bus.getRoutePolicies();
          const storageStats = bus.getStorageStats();
          return {
            home_dir: bus.paths.homeDir,
            mirror_enabled: cfg.mirror.enabled,
            bus_config: {
              default_delivery_mode: cfg.default_delivery_mode,
              max_hops: cfg.max_hops,
              hop_window_minutes: cfg.hop_window_minutes,
              inline_body_limit_bytes: cfg.inline_body_limit_bytes,
              inline_batch_limit_bytes: cfg.inline_batch_limit_bytes,
            },
            mirror: cfg.mirror,
            router: cfg.router,
            retention: cfg.retention,
            storage_stats: storageStats,
            threads,
            held_messages: heldMessages,
            sessions,
            projects,
            route_policies: policyInfo.route_policies,
            policy_load_error: policyInfo.load_error,
            recent_audit: recentAudit,
          };
        });

        // Probe live runState when LS env is present; otherwise use cached live_run_state synced by the sidecar
        const runtimeClient = new LiveAntigravityClient();
        const sessionsWithState = await Promise.all(
          base.sessions.map(async (s, idx) => {
            const probed =
              idx < 20 && (!s.client_type || s.client_type === "antigravity")
                ? await runtimeClient.getConversationRunState(s.conversation_id)
                : "UNAVAILABLE";
            const runState =
              probed !== "UNAVAILABLE"
                ? probed
                : s.live_run_state ?? "UNAVAILABLE";
            return {
              ...s,
              run_state: runState,
            };
          }),
        );

        return formatSuccess({
          ...base,
          sessions: sessionsWithState,
        });
      } catch (err) {
        return formatError(err);
      }
    },
  );

  server.registerTool(
    "app_read_thread",
    {
      title: "Read Full Thread (Owner)",
      description: "App-only: Retrieve full unredacted thread history for the owner Inbox UI.",
      inputSchema: {
        thread_or_msg_id: z.string().min(1),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const result = withBus((bus) =>
          bus.readThread({
            thread_or_msg_id: args.thread_or_msg_id,
            is_owner: true,
          }),
        );
        return formatSuccess(result as unknown as Record<string, unknown>);
      } catch (err) {
        return formatError(err);
      }
    },
  );

  server.registerTool(
    "app_approve_owner_gate",
    {
      title: "Approve Held Message (Owner)",
      description:
        "App-only: Approve a NEEDS-OWNER or MAX_HOPS held message, reset thread hop_count, and optionally extend thread max_hops.",
      inputSchema: {
        message_id: z.string().min(1),
        extend_max_hops: z.number().int().min(1).max(200).optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const result = withBus((bus) =>
          bus.approveOwnerGate(args.message_id, "owner-ui", {
            extend_max_hops: args.extend_max_hops,
          }),
        );
        return formatSuccess(result as unknown as Record<string, unknown>);
      } catch (err) {
        return formatError(err);
      }
    },
  );

  server.registerTool(
    "app_dismiss_held",
    {
      title: "Dismiss Held Message (Owner)",
      description: "App-only: Dismiss a held_owner message without delivering it to the target agent.",
      inputSchema: {
        message_id: z.string().min(1),
        reason: z.string().max(300).optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const result = withBus((bus) =>
          bus.dismissHeldMessage(
            args.message_id,
            "owner-ui",
            args.reason ?? "Dismissed by owner in Inbox UI",
          ),
        );
        return formatSuccess(result as unknown as Record<string, unknown>);
      } catch (err) {
        return formatError(err);
      }
    },
  );

  server.registerTool(
    "app_compose_message",
    {
      title: "Compose Owner Message",
      description: "App-only: Send a message or thread reply originated by the human owner, with optional undo delay_seconds.",
      inputSchema: {
        to_project: z.string().min(1),
        topic: z.string().min(1).max(160),
        body: z.string().min(1),
        status: z.enum(MESSAGE_STATUSES).optional().default("OPEN"),
        delivery_mode: z.enum(DELIVERY_MODES).optional().default("auto"),
        thread_id: z.string().min(1).optional(),
        ref_id: z.string().min(1).optional(),
        to_conversation_id: z.string().min(1).optional(),
        to_role: z.string().min(1).optional(),
        delay_seconds: z.number().int().min(0).max(60).optional().default(0),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const result = withBus((bus) => bus.sendOwnerMessage(args));
        return formatSuccess({
          id: result.message.id,
          thread_id: result.message.thread_id,
          to_project: result.message.to_project,
          status: result.message.status,
          delivery_state: result.delivery.state,
          effective_mode: result.delivery.effective_mode,
          deliver_after: result.delivery.deliver_after,
          mirror_path: result.mirror_path,
        });
      } catch (err) {
        return formatError(err);
      }
    },
  );

  server.registerTool(
    "app_cancel_delayed_message",
    {
      title: "Cancel Delayed Owner Message",
      description: "App-only: Undo/cancel a pending owner message during its delay window before delivery.",
      inputSchema: {
        message_id: z.string().min(1),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const result = withBus((bus) =>
          bus.cancelDelayedMessage(args.message_id, "owner-ui"),
        );
        return formatSuccess(result);
      } catch (err) {
        return formatError(err);
      }
    },
  );

  server.registerTool(
    "app_toggle_session_incoming",
    {
      title: "Toggle Session Incoming Routing",
      description: "App-only: Toggle accept_incoming or archive/hide a registered session.",
      inputSchema: {
        conversation_id: z.string().min(1),
        accept_incoming: z.boolean().optional(),
        archived: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const session = withBus((bus) => {
          if (args.archived !== undefined) {
            return bus.archiveSession(args.conversation_id, args.archived);
          }
          return bus.updateSessionRegistration({
            conversation_id: args.conversation_id,
            accept_incoming: args.accept_incoming,
          });
        });
        return formatSuccess({ session });
      } catch (err) {
        return formatError(err);
      }
    },
  );

  server.registerTool(
    "app_set_project_delivery_mode",
    {
      title: "Set Project Delivery Mode",
      description: "App-only: Toggle a project between passive and push delivery in config.json.",
      inputSchema: {
        project_alias: z.string().min(1),
        delivery_mode: z.enum(["passive", "push"]),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const config = withBus((bus) =>
          bus.setProjectDeliveryMode(args.project_alias, args.delivery_mode),
        );
        return formatSuccess({
          project_alias: args.project_alias,
          delivery_mode: args.delivery_mode,
          projects: config.projects,
        });
      } catch (err) {
        return formatError(err);
      }
    },
  );

  server.registerTool(
    "app_upsert_route_policy",
    {
      title: "Upsert Route Policy (Owner)",
      description: "App-only: Add or update an allow / ask / deny route policy rule in policy.json.",
      inputSchema: {
        from: z.string().min(1),
        to: z.string().min(1),
        action: z.enum(["allow", "ask", "deny"]),
        reason: z.string().max(200).optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const rules = withBus((bus) => bus.upsertRoutePolicy(args));
        return formatSuccess({ route_policies: rules });
      } catch (err) {
        return formatError(err);
      }
    },
  );

  server.registerTool(
    "app_delete_route_policy",
    {
      title: "Delete Route Policy (Owner)",
      description: "App-only: Remove a route policy rule from policy.json.",
      inputSchema: {
        from: z.string().min(1),
        to: z.string().min(1),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const rules = withBus((bus) => bus.deleteRoutePolicy(args.from, args.to));
        return formatSuccess({ route_policies: rules });
      } catch (err) {
        return formatError(err);
      }
    },
  );

  server.registerTool(
    "app_archive_thread",
    {
      title: "Archive or Unarchive Thread (Owner)",
      description: "App-only: Archive a completed thread out of the active Inbox or restore an archived thread.",
      inputSchema: {
        thread_id: z.string().min(1),
        archived: z.boolean(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const thread = withBus((bus) =>
          args.archived
            ? bus.archiveThread(args.thread_id, "owner-ui")
            : bus.unarchiveThread(args.thread_id, "owner-ui"),
        );
        return formatSuccess({ thread });
      } catch (err) {
        return formatError(err);
      }
    },
  );

  server.registerTool(
    "app_mark_thread_read",
    {
      title: "Mark Thread Read (Owner)",
      description:
        "App-only: Silently mark all non-held unread deliveries in a thread as acked without appending a message or waking any agent.",
      inputSchema: {
        thread_id: z.string().min(1),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const res = withBus((bus) => bus.markThreadRead(args.thread_id, "owner-ui"));
        return formatSuccess(res);
      } catch (err) {
        return formatError(err);
      }
    },
  );

  server.registerTool(
    "app_set_thread_max_hops",
    {
      title: "Set Thread Max Hops (Owner)",
      description:
        "App-only: Update max_hops for a specific thread (1..200) without changing the global default.",
      inputSchema: {
        thread_id: z.string().min(1),
        max_hops: z.number().int().min(1).max(200),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const thread = withBus((bus) =>
          bus.setThreadMaxHops(args.thread_id, args.max_hops, "owner-ui"),
        );
        return formatSuccess({ thread });
      } catch (err) {
        return formatError(err);
      }
    },
  );

  server.registerTool(
    "app_close_thread_silently",
    {
      title: "Close Thread Silently (Owner)",
      description:
        "App-only: Append an immutable pre-acked CLOSED record and settle any pending deliveries on the thread without notifying or waking any agent.",
      inputSchema: {
        thread_id: z.string().min(1),
        note: z.string().max(500).optional(),
        archive: z.boolean().optional().default(false),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const res = withBus((bus) =>
          bus.closeThreadSilently(args.thread_id, {
            closed_by: "owner-ui",
            note: args.note,
            archive: args.archive,
          }),
        );
        return formatSuccess({
          thread: res.thread,
          message_id: res.message.message.id,
          settled_pending_count: res.settled_pending_count,
        });
      } catch (err) {
        return formatError(err);
      }
    },
  );

  server.registerTool(
    "app_update_retention_config",
    {
      title: "Update Retention Policy (Owner)",
      description: "App-only: Update archive_after_days, purge_after_days, and retention options in config.json.",
      inputSchema: {
        archive_after_days: z.number().int().min(0).max(3650).optional(),
        purge_after_days: z.number().int().min(0).max(3650).optional(),
        prune_stale_sessions_after_days: z.number().int().min(0).max(3650).optional(),
        auto_run_in_router: z.boolean().optional(),
        export_markdown_before_purge: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const cfg = withBus((bus) => bus.updateRetentionConfig(args));
        return formatSuccess({ retention: cfg.retention });
      } catch (err) {
        return formatError(err);
      }
    },
  );

  server.registerTool(
    "app_run_retention",
    {
      title: "Run Retention Maintenance (Owner)",
      description: "App-only: Preview (dry_run) or execute thread archival, expired-archive purge, and WAL compaction.",
      inputSchema: {
        dry_run: z.boolean().optional().default(true),
        archive_after_days: z.number().int().min(0).max(3650).optional(),
        purge_after_days: z.number().int().min(0).max(3650).optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const result = withBus((bus) => bus.runRetentionMaintenance(args));
        return formatSuccess(result);
      } catch (err) {
        return formatError(err);
      }
    },
  );

  server.registerTool(
    "app_get_analytics",
    {
      title: "Get Workflow Analytics (Owner)",
      description:
        "App-only: Compute project message volumes, time-series activity, pairwise flow matrix, lifecycle latency decomposition, governance health, push reliability, and slowest threads.",
      inputSchema: {
        since: z.string().min(1).optional(),
        until: z.string().min(1).optional(),
        project: z.string().min(1).optional(),
        include_archived: z.boolean().optional().default(true),
        tz_offset_minutes: z.number().int().min(-840).max(840).optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const report = withBus((bus) => bus.getAnalytics(args));
        return formatSuccess(report);
      } catch (err) {
        return formatError(err);
      }
    },
  );

  server.registerTool(
    "app_export_analytics",
    {
      title: "Export Workflow Analytics (Owner)",
      description:
        "App-only: Export the current analytics report as CSV or JSON into ~/.config/agy-messenger/exports/ and return the file path and payload.",
      inputSchema: {
        format: z.enum(["csv", "json"]),
        since: z.string().min(1).optional(),
        until: z.string().min(1).optional(),
        project: z.string().min(1).optional(),
        include_archived: z.boolean().optional().default(true),
        tz_offset_minutes: z.number().int().min(-840).max(840).optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const { format, ...query } = args;
        const exported = withBus((bus) => bus.exportAnalytics(query, format));
        return formatSuccess(exported);
      } catch (err) {
        return formatError(err);
      }
    },
  );

  server.registerTool(
    "app_search_messages",
    {
      title: "Search Messages (Owner FTS5)",
      description:
        "App-only: Full-text FTS5 search across all active, archived, and held messages for the Unified Inbox UI.",
      inputSchema: {
        query: z.string().min(1).max(300),
        project: z.string().min(1).optional(),
        status: z.enum(MESSAGE_STATUSES).optional(),
        since: z.string().min(1).optional(),
        until: z.string().min(1).optional(),
        include_archived: z.boolean().optional().default(true),
        limit: z.number().int().min(1).max(100).optional().default(30),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const result = withBus((bus) =>
          bus.searchMessages({
            ...args,
            is_owner: true,
          }),
        );
        return formatSuccess(result);
      } catch (err) {
        return formatError(err);
      }
    },
  );

  server.registerTool(
    "app_set_external_push_config",
    {
      title: "Configure External Agent Wake & OS Notifications (Owner)",
      description:
        "App-only: Configure passive / notify / wake mode for external Claude Code & Codex sessions (globally or per project) plus owner-gate OS notifications.",
      inputSchema: {
        project_alias: z.string().min(1).optional(),
        external_push_mode: z.enum([...EXTERNAL_PUSH_MODES, "inherit"]).optional(),
        max_hops: z.number().int().min(1).max(200).nullable().optional(),
        apply_max_hops_to_active_threads: z.boolean().optional(),
        notify_on_held: z.boolean().optional(),
        notify_on_external_wake: z.boolean().optional(),
        notify_sound: z.boolean().optional(),
        notify_renudge_minutes: z.number().int().min(0).max(1440).optional(),
        ui_port: z.number().int().min(0).max(65535).optional(),
        claude_wake_mode: z.enum(CLAUDE_WAKE_MODES).optional(),
        claude_permission_mode: z.enum(CLAUDE_PERMISSION_MODES).optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const result = withBus((bus) => {
          let cfg = bus.getConfig();
          let updatedActiveThreads = 0;
          if (args.project_alias && args.project_alias !== "*") {
            if (args.external_push_mode) {
              cfg = bus.setExternalPushMode(
                args.project_alias,
                args.external_push_mode === "inherit" ? null : args.external_push_mode,
              );
            }
            if (args.max_hops !== undefined) {
              const res = bus.setProjectMaxHops(
                args.project_alias,
                args.max_hops,
                Boolean(args.apply_max_hops_to_active_threads),
              );
              cfg = res.config;
              updatedActiveThreads = res.updated_active_threads;
            }
          } else {
            cfg = bus.updateRouterNotificationConfig({
              external_push_mode:
                args.external_push_mode && args.external_push_mode !== "inherit"
                  ? args.external_push_mode
                  : undefined,
              notify_on_held: args.notify_on_held,
              notify_on_external_wake: args.notify_on_external_wake,
              notify_sound: args.notify_sound,
              notify_renudge_minutes: args.notify_renudge_minutes,
              ui_port: args.ui_port,
              claude_wake_mode: args.claude_wake_mode,
              claude_permission_mode: args.claude_permission_mode,
            });
          }
          return {
            router: cfg.router,
            projects: cfg.projects,
            updated_active_threads: updatedActiveThreads,
          };
        });
        return formatSuccess(result);
      } catch (err) {
        return formatError(err);
      }
    },
  );

  server.registerTool(
    "app_update_bus_config",
    {
      title: "Update Global Bus, Router & Mirror Config (Owner)",
      description:
        "App-only: Update top-level config.json settings (max_hops, hop_window_minutes, default_delivery_mode, inline limits, router polling/backoff/port, and Markdown mirror settings).",
      inputSchema: {
        default_delivery_mode: z.enum(["passive", "push"]).optional(),
        max_hops: z.number().int().min(1).max(200).optional(),
        hop_window_minutes: z.number().int().min(0).max(1440).optional(),
        apply_max_hops_to_active_threads: z.boolean().optional(),
        inline_body_limit_bytes: z.number().int().min(256).max(1_048_576).optional(),
        inline_batch_limit_bytes: z.number().int().min(512).max(2_097_152).optional(),
        poll_interval_ms: z.number().int().min(200).max(60_000).optional(),
        max_attempts: z.number().int().min(1).max(200).optional(),
        backoff_seconds: z.array(z.number().int().min(1).max(3600)).min(1).optional(),
        as_user: z.boolean().optional(),
        spawn_model: z.string().min(1).max(120).optional(),
        external_busy_stale_seconds: z.number().int().min(30).max(86_400).optional(),
        ui_port: z.number().int().min(0).max(65535).optional(),
        external_push_mode: z.enum(EXTERNAL_PUSH_MODES).optional(),
        notify_on_held: z.boolean().optional(),
        notify_on_external_wake: z.boolean().optional(),
        notify_sound: z.boolean().optional(),
        notify_renudge_minutes: z.number().int().min(0).max(1440).optional(),
        claude_wake_mode: z.enum(CLAUDE_WAKE_MODES).optional(),
        claude_permission_mode: z.enum(CLAUDE_PERMISSION_MODES).optional(),
        mirror_enabled: z.boolean().optional(),
        mirror_root_dir: z.string().max(500).optional(),
        mirror_default_channel: z.string().max(120).optional(),
        mirror_filename_template: z.string().max(200).optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const res = withBus((bus) => bus.updateBusConfig(args));
        return formatSuccess({
          bus_config: {
            default_delivery_mode: res.config.default_delivery_mode,
            max_hops: res.config.max_hops,
            hop_window_minutes: res.config.hop_window_minutes,
            inline_body_limit_bytes: res.config.inline_body_limit_bytes,
            inline_batch_limit_bytes: res.config.inline_batch_limit_bytes,
          },
          mirror: res.config.mirror,
          router: res.config.router,
          updated_active_threads: res.updated_active_threads,
        });
      } catch (err) {
        return formatError(err);
      }
    },
  );

  return server;
}
