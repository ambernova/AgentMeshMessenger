import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { BusError, MessageBus } from "../core/bus.js";
import { DELIVERY_MODES, MESSAGE_STATUSES } from "../core/types.js";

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

function formatSuccess(payload: unknown) {
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(payload, null, 2),
      },
    ],
  };
}

export function createMessengerMcpServer(
  busOrHomeDir?: MessageBus | string,
): McpServer {
  const server = new McpServer({
    name: "agy-messenger-bus",
    version: "0.1.0",
  });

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
    "Send an immutable inter-project message after validating schema and content policy. Requires the caller's registered conversation_id (injected at session start) so from_project is verified server-side.",
    {
      conversation_id: z
        .string()
        .min(1)
        .describe("Caller's Antigravity conversation_id (injected by SessionStart/PreInvocation)."),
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
    },
    async (args) => {
      try {
        const result = withBus((bus) => bus.sendMessage(args));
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
        const result = withBus((bus) =>
          bus.getInbox({
            ...args,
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
    "Retrieve the ordered message history for a thread_id or message ID (e.g., MSG-0001). Held messages are redacted for non-sender agents until owner approval.",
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
    },
    async (args) => {
      try {
        const result = withBus((bus) =>
          bus.readThread({
            thread_or_msg_id: args.thread_or_msg_id,
            caller_conversation_id: args.conversation_id,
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
      conversation_id: z
        .string()
        .min(1)
        .describe("Caller's registered conversation_id."),
      message_ids: z
        .array(z.string().min(1))
        .min(1)
        .describe("List of message IDs (e.g., ['MSG-0001']) to acknowledge."),
      note: z
        .string()
        .max(500)
        .optional()
        .describe("Optional short acknowledgment note."),
    },
    async (args) => {
      try {
        const result = withBus((bus) => bus.ackMessages(args));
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
    "bus_register_session",
    "Attach a role or subscribed topics to the current session, or toggle accept_incoming routing.",
    {
      conversation_id: z
        .string()
        .min(1)
        .describe("Caller's registered conversation_id."),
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
        const session = withBus((bus) => bus.updateSessionRegistration(args));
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
        return formatSuccess(result);
      } catch (err) {
        return formatError(err);
      }
    },
  );

  return server;
}
