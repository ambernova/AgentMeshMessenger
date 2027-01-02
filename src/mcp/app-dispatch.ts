import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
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

export function loadInboxHtml(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    process.env.AGY_MESSENGER_APP_HTML,
    join(here, "inbox.html"),
    join(here, "plugin", "bin", "inbox.html"),
    join(process.cwd(), "dist", "inbox.html"),
  ].filter((p): p is string => Boolean(p && p.trim().length > 0));

  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return readFileSync(candidate, "utf8");
    }
  }
  throw new BusError(
    "UI_BUNDLE_MISSING",
    "Unified Inbox HTML bundle (inbox.html) not found. Run `pnpm run build` first.",
  );
}

const APP_TOOL_SCHEMAS = {
  app_get_inbox_snapshot: z.object({}).strict().default({}),
  app_read_thread: z.object({
    thread_or_msg_id: z.string().min(1),
  }),
  app_approve_owner_gate: z.object({
    message_id: z.string().min(1),
    extend_max_hops: z.number().int().min(1).max(200).optional(),
  }),
  app_dismiss_held: z.object({
    message_id: z.string().min(1),
    reason: z.string().max(300).optional(),
  }),
  app_compose_message: z.object({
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
  }),
  app_cancel_delayed_message: z.object({
    message_id: z.string().min(1),
  }),
  app_toggle_session_incoming: z.object({
    conversation_id: z.string().min(1),
    accept_incoming: z.boolean().optional(),
    archived: z.boolean().optional(),
  }),
  app_set_project_delivery_mode: z.object({
    project_alias: z.string().min(1),
    delivery_mode: z.enum(["passive", "push"]),
  }),
  app_upsert_route_policy: z.object({
    from: z.string().min(1),
    to: z.string().min(1),
    action: z.enum(["allow", "ask", "deny"]),
    reason: z.string().max(200).optional(),
  }),
  app_delete_route_policy: z.object({
    from: z.string().min(1),
    to: z.string().min(1),
  }),
  app_archive_thread: z.object({
    thread_id: z.string().min(1),
    archived: z.boolean(),
  }),
  app_mark_thread_read: z.object({
    thread_id: z.string().min(1),
  }),
  app_set_thread_max_hops: z.object({
    thread_id: z.string().min(1),
    max_hops: z.number().int().min(1).max(200),
  }),
  app_close_thread_silently: z.object({
    thread_id: z.string().min(1),
    note: z.string().max(500).optional(),
    archive: z.boolean().optional().default(false),
  }),
  app_update_retention_config: z.object({
    archive_after_days: z.number().int().min(0).max(3650).optional(),
    purge_after_days: z.number().int().min(0).max(3650).optional(),
    prune_stale_sessions_after_days: z.number().int().min(0).max(3650).optional(),
    auto_run_in_router: z.boolean().optional(),
    export_markdown_before_purge: z.boolean().optional(),
  }),
  app_run_retention: z.object({
    dry_run: z.boolean().optional().default(true),
    archive_after_days: z.number().int().min(0).max(3650).optional(),
    purge_after_days: z.number().int().min(0).max(3650).optional(),
  }),
  app_get_analytics: z.object({
    since: z.string().min(1).optional(),
    until: z.string().min(1).optional(),
    project: z.string().min(1).optional(),
    include_archived: z.boolean().optional().default(true),
    tz_offset_minutes: z.number().int().min(-840).max(840).optional(),
  }),
  app_export_analytics: z.object({
    format: z.enum(["csv", "json"]),
    since: z.string().min(1).optional(),
    until: z.string().min(1).optional(),
    project: z.string().min(1).optional(),
    include_archived: z.boolean().optional().default(true),
    tz_offset_minutes: z.number().int().min(-840).max(840).optional(),
  }),
  app_search_messages: z.object({
    query: z.string().min(1).max(300),
    project: z.string().min(1).optional(),
    status: z.enum(MESSAGE_STATUSES).optional(),
    since: z.string().min(1).optional(),
    until: z.string().min(1).optional(),
    include_archived: z.boolean().optional().default(true),
    limit: z.number().int().min(1).max(100).optional().default(30),
  }),
  app_set_external_push_config: z.object({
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
  }),
  app_update_bus_config: z.object({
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
  }),
} as const;

export type AppToolName = keyof typeof APP_TOOL_SCHEMAS;

/**
 * Execute any of the 15 owner UI (`app_*`) tools against a short-lived WAL
 * connection (or an injected MessageBus instance). Used by the standalone
 * `agy-messenger ui` HTTP server so standalone browser mode matches MCP App
 * behavior identically.
 */
export async function executeAppTool(
  busOrHomeDir: MessageBus | string | undefined,
  toolName: string,
  rawArgs: unknown = {},
): Promise<unknown> {
  if (!Object.prototype.hasOwnProperty.call(APP_TOOL_SCHEMAS, toolName)) {
    throw new BusError("UNKNOWN_TOOL", `Unsupported UI tool: ${toolName}`);
  }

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

  const name = toolName as AppToolName;
  const parsedObj = rawArgs === null || rawArgs === undefined ? {} : rawArgs;

  switch (name) {
    case "app_get_inbox_snapshot": {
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

      return { ...base, sessions: sessionsWithState };
    }

    case "app_read_thread": {
      const args = APP_TOOL_SCHEMAS.app_read_thread.parse(parsedObj);
      return withBus((bus) =>
        bus.readThread({
          thread_or_msg_id: args.thread_or_msg_id,
          is_owner: true,
        }),
      );
    }

    case "app_approve_owner_gate": {
      const args = APP_TOOL_SCHEMAS.app_approve_owner_gate.parse(parsedObj);
      return withBus((bus) =>
        bus.approveOwnerGate(args.message_id, "owner-ui", {
          extend_max_hops: args.extend_max_hops,
        }),
      );
    }

    case "app_dismiss_held": {
      const args = APP_TOOL_SCHEMAS.app_dismiss_held.parse(parsedObj);
      return withBus((bus) =>
        bus.dismissHeldMessage(
          args.message_id,
          "owner-ui",
          args.reason ?? "Dismissed by owner in Inbox UI",
        ),
      );
    }

    case "app_compose_message": {
      const args = APP_TOOL_SCHEMAS.app_compose_message.parse(parsedObj);
      const result = withBus((bus) => bus.sendOwnerMessage(args));
      return {
        id: result.message.id,
        thread_id: result.message.thread_id,
        to_project: result.message.to_project,
        status: result.message.status,
        delivery_state: result.delivery.state,
        effective_mode: result.delivery.effective_mode,
        deliver_after: result.delivery.deliver_after,
        mirror_path: result.mirror_path,
      };
    }

    case "app_cancel_delayed_message": {
      const args = APP_TOOL_SCHEMAS.app_cancel_delayed_message.parse(parsedObj);
      return withBus((bus) => bus.cancelDelayedMessage(args.message_id, "owner-ui"));
    }

    case "app_toggle_session_incoming": {
      const args = APP_TOOL_SCHEMAS.app_toggle_session_incoming.parse(parsedObj);
      const session = withBus((bus) => {
        if (args.archived !== undefined) {
          return bus.archiveSession(args.conversation_id, args.archived);
        }
        return bus.updateSessionRegistration({
          conversation_id: args.conversation_id,
          accept_incoming: args.accept_incoming,
        });
      });
      return { session };
    }

    case "app_set_project_delivery_mode": {
      const args = APP_TOOL_SCHEMAS.app_set_project_delivery_mode.parse(parsedObj);
      const config = withBus((bus) =>
        bus.setProjectDeliveryMode(args.project_alias, args.delivery_mode),
      );
      return {
        project_alias: args.project_alias,
        delivery_mode: args.delivery_mode,
        projects: config.projects,
      };
    }

    case "app_upsert_route_policy": {
      const args = APP_TOOL_SCHEMAS.app_upsert_route_policy.parse(parsedObj);
      const rules = withBus((bus) => bus.upsertRoutePolicy(args));
      return { route_policies: rules };
    }

    case "app_delete_route_policy": {
      const args = APP_TOOL_SCHEMAS.app_delete_route_policy.parse(parsedObj);
      const rules = withBus((bus) => bus.deleteRoutePolicy(args.from, args.to));
      return { route_policies: rules };
    }

    case "app_archive_thread": {
      const args = APP_TOOL_SCHEMAS.app_archive_thread.parse(parsedObj);
      const thread = withBus((bus) =>
        args.archived
          ? bus.archiveThread(args.thread_id, "owner-ui")
          : bus.unarchiveThread(args.thread_id, "owner-ui"),
      );
      return { thread };
    }

    case "app_mark_thread_read": {
      const args = APP_TOOL_SCHEMAS.app_mark_thread_read.parse(parsedObj);
      return withBus((bus) => bus.markThreadRead(args.thread_id, "owner-ui"));
    }

    case "app_set_thread_max_hops": {
      const args = APP_TOOL_SCHEMAS.app_set_thread_max_hops.parse(parsedObj);
      const thread = withBus((bus) =>
        bus.setThreadMaxHops(args.thread_id, args.max_hops, "owner-ui"),
      );
      return { thread };
    }

    case "app_close_thread_silently": {
      const args = APP_TOOL_SCHEMAS.app_close_thread_silently.parse(parsedObj);
      const res = withBus((bus) =>
        bus.closeThreadSilently(args.thread_id, {
          closed_by: "owner-ui",
          note: args.note,
          archive: args.archive,
        }),
      );
      return {
        thread: res.thread,
        message_id: res.message.message.id,
        settled_pending_count: res.settled_pending_count,
      };
    }

    case "app_update_retention_config": {
      const args = APP_TOOL_SCHEMAS.app_update_retention_config.parse(parsedObj);
      const cfg = withBus((bus) => bus.updateRetentionConfig(args));
      return { retention: cfg.retention };
    }

    case "app_run_retention": {
      const args = APP_TOOL_SCHEMAS.app_run_retention.parse(parsedObj);
      return withBus((bus) => bus.runRetentionMaintenance(args));
    }

    case "app_get_analytics": {
      const args = APP_TOOL_SCHEMAS.app_get_analytics.parse(parsedObj);
      return withBus((bus) => bus.getAnalytics(args));
    }

    case "app_export_analytics": {
      const args = APP_TOOL_SCHEMAS.app_export_analytics.parse(parsedObj);
      const { format, ...query } = args;
      return withBus((bus) => bus.exportAnalytics(query, format));
    }

    case "app_search_messages": {
      const args = APP_TOOL_SCHEMAS.app_search_messages.parse(parsedObj);
      return withBus((bus) => bus.searchMessages({ ...args, is_owner: true }));
    }

    case "app_set_external_push_config": {
      const args = APP_TOOL_SCHEMAS.app_set_external_push_config.parse(parsedObj);
      return withBus((bus) => {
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
    }

    case "app_update_bus_config": {
      const args = APP_TOOL_SCHEMAS.app_update_bus_config.parse(parsedObj);
      return withBus((bus) => {
        const res = bus.updateBusConfig(args);
        return {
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
        };
      });
    }
  }
}
