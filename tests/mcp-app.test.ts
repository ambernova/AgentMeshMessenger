import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { MessageBus } from "../src/core/bus.js";

const distDir = resolve(process.cwd(), "dist");
const mcpServerBin = join(distDir, "mcp-server.mjs");

describe("Phase 3 MCP App Unified Inbox UI", () => {
  let tempHome: string;

  beforeEach(() => {
    tempHome = mkdtempSync(join(tmpdir(), "agy-msg-ui-"));
    writeFileSync(
      join(tempHome, "config.json"),
      JSON.stringify({
        default_delivery_mode: "passive",
        max_hops: 4,
        projects: {
          "repo-a": { paths: ["/ws/repo-a"], delivery_mode: "passive", allow_push: true },
          "repo-b": { paths: ["/ws/repo-b"], delivery_mode: "push", allow_push: true },
        },
      }),
    );
  });

  afterEach(() => {
    rmSync(tempHome, { recursive: true, force: true });
  });

  it("serves self-contained ui://agy-messenger/inbox.html resource, exposes global+aux_pane entrypoints, and gates owner actions to visibility:['app']", async () => {
    const seed = new MessageBus(tempHome);
    seed.registerOrTouchSession({ conversation_id: "conv-a", workspace_paths: ["/ws/repo-a"] });
    seed.registerOrTouchSession({ conversation_id: "conv-b", workspace_paths: ["/ws/repo-b"] });
    const held1 = seed.sendMessage({
      conversation_id: "conv-a",
      to_project: "repo-b",
      topic: "approve-me",
      status: "NEEDS-OWNER",
      body: "HELD_BODY_APPROVE_SECRET",
    });
    const held2 = seed.sendMessage({
      conversation_id: "conv-a",
      to_project: "repo-b",
      topic: "dismiss-me",
      status: "NEEDS-OWNER",
      body: "HELD_BODY_DISMISS_SECRET",
    });
    seed.close();

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [mcpServerBin, "--data-dir", tempHome],
    });
    const client = new Client({ name: "ui-test-client", version: "1.0.0" });
    await client.connect(transport);

    try {
      // 1. Verify UI resource registration and self-contained HTML bundle
      const { resources } = await client.listResources();
      const inboxRes = resources.find((r) => r.uri === "ui://agy-messenger/inbox.html");
      assert.ok(inboxRes, "Expected ui://agy-messenger/inbox.html resource");
      assert.equal(inboxRes.mimeType, "text/html;profile=mcp-app");

      const readRes = await client.readResource({ uri: "ui://agy-messenger/inbox.html" });
      const html = (readRes.contents[0] as { text?: string })?.text ?? "";
      assert.ok(html.includes("<!DOCTYPE html>"));
      assert.ok(html.includes("AgentMeshMessenger"));
      assert.ok(Buffer.byteLength(html, "utf8") < 10 * 1024 * 1024);

      // 2. Verify entrypoint tool metadata & `{}` launch safety (no held bodies leaked to trajectory)
      const { tools } = await client.listTools();
      const openTool = tools.find((t) => t.name === "bus_open_inbox");
      assert.ok(openTool);
      assert.equal(
        (openTool._meta?.ui as { resourceUri?: string })?.resourceUri,
        "ui://agy-messenger/inbox.html",
      );
      const entrypoints = (
        openTool._meta?.["com.google.antigravity/ui"] as {
          entrypoints?: Array<{ type: string; title?: string }>;
        }
      )?.entrypoints;
      assert.ok(entrypoints?.some((e) => e.type === "global"));
      assert.ok(entrypoints?.some((e) => e.type === "aux_pane"));

      // Verify all app_* tools strictly have visibility: ["app"]
      const appTools = tools.filter((t) => t.name.startsWith("app_"));
      assert.equal(appTools.length, 21);
      assert.ok(appTools.some((t) => t.name === "app_search_messages"));
      assert.ok(appTools.some((t) => t.name === "app_set_external_push_config"));
      assert.ok(appTools.some((t) => t.name === "app_update_bus_config"));
      assert.ok(appTools.some((t) => t.name === "app_mark_thread_read"));
      assert.ok(appTools.some((t) => t.name === "app_set_thread_max_hops"));
      assert.ok(appTools.some((t) => t.name === "app_close_thread_silently"));
      for (const t of appTools) {
        assert.deepEqual(
          (t._meta?.ui as { visibility?: string[] })?.visibility,
          ["app"],
          `Tool ${t.name} must be strictly visibility: ["app"]`,
        );
      }

      const openRes = await client.callTool({ name: "bus_open_inbox", arguments: {} });
      assert.equal(openRes.isError, undefined);
      const openText = (openRes.content as Array<{ text: string }>)[0]!.text;
      assert.ok(!openText.includes("HELD_BODY_APPROVE_SECRET"));
      assert.ok(!openText.includes("HELD_BODY_DISMISS_SECRET"));
      const openJson = JSON.parse(openText) as { counts: { held_owner: number } };
      assert.equal(openJson.counts.held_owner, 2);

      // 3. App-only snapshot sees unredacted held messages
      const snapRes = await client.callTool({ name: "app_get_inbox_snapshot", arguments: {} });
      const snap = JSON.parse(
        (snapRes.content as Array<{ text: string }>)[0]!.text,
      ) as {
        bus_config?: { max_hops: number; default_delivery_mode: string };
        held_messages: Array<{ message: { id: string; body: string } }>;
        projects: Array<{ alias: string; delivery_mode: string }>;
      };
      assert.equal(snap.held_messages.length, 2);
      assert.equal(snap.bus_config?.max_hops, 4);

      // Update global config via app_update_bus_config (including bumping active threads)
      const cfgUpdateRes = await client.callTool({
        name: "app_update_bus_config",
        arguments: {
          max_hops: 8,
          apply_max_hops_to_active_threads: true,
          poll_interval_ms: 1500,
          backoff_seconds: [5, 10, 20],
        },
      });
      assert.equal(cfgUpdateRes.isError, undefined);
      const cfgUpdated = JSON.parse(
        (cfgUpdateRes.content as Array<{ text: string }>)[0]!.text,
      ) as {
        bus_config: { max_hops: number };
        router: { poll_interval_ms: number; backoff_seconds: number[] };
        updated_active_threads: number;
      };
      assert.equal(cfgUpdated.bus_config.max_hops, 8);
      assert.equal(cfgUpdated.router.poll_interval_ms, 1500);
      assert.deepEqual(cfgUpdated.router.backoff_seconds, [5, 10, 20]);
      assert.equal(cfgUpdated.updated_active_threads, 2);
      assert.ok(snap.held_messages.some((m) => m.message.body === "HELD_BODY_APPROVE_SECRET"));

      // 4. Approve held1 via app_approve_owner_gate -> transitions to pending & resets hop_count
      const approveRes = await client.callTool({
        name: "app_approve_owner_gate",
        arguments: { message_id: held1.message.id },
      });
      assert.equal(approveRes.isError, undefined);
      const approved = JSON.parse(
        (approveRes.content as Array<{ text: string }>)[0]!.text,
      ) as { delivery: { state: string; approved_by: string }; thread: { hop_count: number } };
      assert.equal(approved.delivery.state, "pending");
      assert.equal(approved.delivery.approved_by, "owner-ui");
      assert.equal(approved.thread.hop_count, 0);

      // 5. Dismiss held2 via app_dismiss_held -> transitions to acked/DISMISSED_BY_OWNER
      const dismissRes = await client.callTool({
        name: "app_dismiss_held",
        arguments: { message_id: held2.message.id },
      });
      assert.equal(dismissRes.isError, undefined);
      const dismissed = JSON.parse(
        (dismissRes.content as Array<{ text: string }>)[0]!.text,
      ) as { delivery: { state: string; hold_reason: string } };
      assert.equal(dismissed.delivery.state, "acked");
      assert.equal(dismissed.delivery.hold_reason, "DISMISSED_BY_OWNER");

      // 6. Owner quick-compose via app_compose_message
      const composeRes = await client.callTool({
        name: "app_compose_message",
        arguments: {
          to_project: "repo-b",
          topic: "owner-broadcast",
          body: "Please prioritize release v1.",
          status: "OPEN",
          delivery_mode: "push",
        },
      });
      assert.equal(composeRes.isError, undefined);
      const composed = JSON.parse(
        (composeRes.content as Array<{ text: string }>)[0]!.text,
      ) as { id: string; thread_id: string; delivery_state: string; effective_mode: string };
      assert.equal(composed.delivery_state, "pending");
      assert.equal(composed.effective_mode, "push");

      // 6b. Close thread silently -> settles pending delivery & appends pre-acked CLOSED record (zero unread for target)
      const silentCloseRes = await client.callTool({
        name: "app_close_thread_silently",
        arguments: { thread_id: composed.thread_id },
      });
      assert.equal(silentCloseRes.isError, undefined);
      const silentClosed = JSON.parse(
        (silentCloseRes.content as Array<{ text: string }>)[0]!.text,
      ) as { message_id: string; settled_pending_count: number; thread: { hop_count: number } };
      assert.equal(silentClosed.settled_pending_count, 1);
      assert.equal(silentClosed.thread.hop_count, 0);

      const repoBInboxAfterClose = await client.callTool({
        name: "bus_inbox",
        arguments: { conversation_id: "conv-b", unread_only: true },
      });
      const inboxPayload = JSON.parse(
        (repoBInboxAfterClose.content as Array<{ text: string }>)[0]!.text,
      ) as { messages: Array<{ message: { thread_id: string } }> };
      assert.equal(
        inboxPayload.messages.some((m) => m.message.thread_id === composed.thread_id),
        false,
        "Silently closed thread must not leave any unread/notifiable messages for target agent",
      );

      // 7. Toggle project delivery mode & session incoming flag
      const modeRes = await client.callTool({
        name: "app_set_project_delivery_mode",
        arguments: { project_alias: "repo-a", delivery_mode: "push" },
      });
      assert.equal(modeRes.isError, undefined);

      const toggleRes = await client.callTool({
        name: "app_toggle_session_incoming",
        arguments: { conversation_id: "conv-b", accept_incoming: false },
      });
      assert.equal(toggleRes.isError, undefined);
      const toggled = JSON.parse(
        (toggleRes.content as Array<{ text: string }>)[0]!.text,
      ) as { session: { accept_incoming: boolean } };
      assert.equal(toggled.session.accept_incoming, false);

      // 8. Route Policies UI management (app_upsert_route_policy + app_delete_route_policy)
      const upsertRes = await client.callTool({
        name: "app_upsert_route_policy",
        arguments: {
          from: "repo-a",
          to: "repo-b",
          action: "ask",
          reason: "UI_GATE_TEST",
        },
      });
      assert.equal(upsertRes.isError, undefined);

      const askSend = await client.callTool({
        name: "bus_send",
        arguments: {
          conversation_id: "conv-a",
          to_project: "repo-b",
          topic: "gated-by-ui",
          body: "Should be held by UI ask rule.",
        },
      });
      const askPayload = JSON.parse(
        (askSend.content as Array<{ text: string }>)[0]!.text,
      ) as { delivery_state: string; hold_reason: string };
      assert.equal(askPayload.delivery_state, "held_owner");
      assert.equal(askPayload.hold_reason, "UI_GATE_TEST");

      const delPolicyRes = await client.callTool({
        name: "app_delete_route_policy",
        arguments: { from: "repo-a", to: "repo-b" },
      });
      assert.equal(delPolicyRes.isError, undefined);
    } finally {
      await client.close();
    }
  });
});
