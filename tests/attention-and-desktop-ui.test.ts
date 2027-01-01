import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { createStandaloneUiHandler } from "../src/cli/ui-server.js";
import { DEFAULT_CONFIG, resolveProjectAlias } from "../src/core/config.js";
import { MessageBus } from "../src/core/bus.js";
import type { AntigravityRuntimeClient } from "../src/router/client.js";
import { PushRouterEngine } from "../src/router/engine.js";
import {
  LiveExternalDispatcher,
  type ExternalDispatcher,
  type ExternalWakeRequest,
  type OsNotificationRequest,
} from "../src/router/external.js";

function makeTempHome(): string {
  return mkdtempSync(join(tmpdir(), "agy-attention-test-"));
}

const fakeAgyClient: AntigravityRuntimeClient = {
  async getConversationRunState() {
    return "RUN_STATE_IDLE";
  },
  async sendMessage() {},
  async createConversation() {
    return "spawned-conv";
  },
};

describe("Attention Indicators, Tier-1 Growls, Tray API & Claude/Codex Desktop UI", () => {
  it("exposes openai/ui + SEP-1865 UI on claude-desktop while keeping claude-code locked down", async () => {
    const home = makeTempHome();
    try {
      const repoA = join(home, "repo-a");
      const mcpBin = resolve(process.cwd(), "dist/mcp-server.mjs");

      const transportDesktop = new StdioClientTransport({
        command: "node",
        args: [mcpBin, "--client", "claude-desktop", "--cwd", repoA, "--data-dir", home],
      });
      const clientDesktop = new Client({ name: "test-desktop", version: "1.0.0" });
      await clientDesktop.connect(transportDesktop);
      try {
        const toolsRes = await clientDesktop.listTools();
        const openInbox = toolsRes.tools.find((t) => t.name === "bus_open_inbox");
        assert.ok(openInbox, "claude-desktop should expose bus_open_inbox");
        const meta = openInbox._meta as Record<string, unknown> | undefined;
        assert.ok(meta?.["com.google.antigravity/ui"], "should preserve antigravity UI entrypoints");
        assert.ok(meta?.["openai/ui"], "should declare openai/ui global+thread entrypoints");
      } finally {
        await clientDesktop.close();
      }

      const transportCode = new StdioClientTransport({
        command: "node",
        args: [mcpBin, "--client", "claude-code", "--cwd", repoA, "--data-dir", home],
      });
      const clientCode = new Client({ name: "test-code", version: "1.0.0" });
      await clientCode.connect(transportCode);
      try {
        const toolsRes = await clientCode.listTools();
        const names = toolsRes.tools.map((t) => t.name);
        assert.equal(names.includes("bus_open_inbox"), false);
        assert.equal(names.some((n) => n.startsWith("app_")), false);
      } finally {
        await clientCode.close();
      }

      const html = readFileSync(resolve(process.cwd(), "dist/inbox.html"), "utf8");
      assert.ok(html.includes("availableDisplayModes"));
      assert.ok(html.includes("attention-banner"));
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("fires Tier-1 critical growls with deep-link URLs, one-time re-nudge, and silent Tier-2 wakes", async () => {
    const home = makeTempHome();
    try {
      const bus = new MessageBus(home);
      bus.updateRouterNotificationConfig({
        external_push_mode: "wake",
        notify_on_held: true,
        notify_on_external_wake: true,
        notify_sound: true,
        notify_renudge_minutes: 15,
      });

      const sender = bus.registerOrTouchSession({
        conversation_id: "agy-sender-1",
        workspace_paths: ["/tmp/alpha"],
        cwd: "/tmp/alpha",
        client_type: "antigravity",
      });
      bus.registerOrTouchSession({
        conversation_id: "codex-11111111-2222-3333-4444-555555555555",
        workspace_paths: ["/tmp/beta"],
        cwd: "/tmp/beta",
        client_type: "codex",
        live_run_state: "RUN_STATE_IDLE",
      });

      // 1. Send a held NEEDS-OWNER message (Tier-1 critical)
      const heldSent = bus.sendMessage({
        conversation_id: sender.conversation_id,
        to_project: "beta",
        topic: "prod-release-approval",
        body: "Secret approval body",
        status: "NEEDS-OWNER",
      });

      // 2. Send a normal message to wake Codex (Tier-2 silent)
      const wakeSent = bus.sendMessage({
        conversation_id: sender.conversation_id,
        to_project: "beta",
        topic: "routine-sync",
        body: "Please run tests.",
        status: "OPEN",
        delivery_mode: "push",
      });

      const notifications: OsNotificationRequest[] = [];
      const wakes: ExternalWakeRequest[] = [];
      const mockDispatcher: ExternalDispatcher = {
        async wakeSession(req) {
          wakes.push(req);
          return { method: "mock-codex" };
        },
        async sendOsNotification(req) {
          notifications.push(req);
          return true;
        },
      };

      const engine = new PushRouterEngine({
        homeDir: home,
        client: fakeAgyClient,
        externalDispatcher: mockDispatcher,
        uiBaseUrl: "http://127.0.0.1:4789",
      });

      await engine.tickOnce();

      assert.equal(wakes.length, 1);
      const heldNotif = notifications.find((n) => n.body.includes(heldSent.message.id));
      assert.ok(heldNotif, "should fire Tier-1 notification for held approval");
      assert.equal(heldNotif.urgency, "critical");
      assert.equal(heldNotif.sound, true);
      assert.equal(
        heldNotif.openUrl,
        `http://127.0.0.1:4789/?tab=approvals&msg=${heldSent.message.id}`,
      );

      const wakeNotif = notifications.find((n) => n.subtitle.includes(wakeSent.message.id));
      assert.ok(wakeNotif, "should fire Tier-2 notification for external wake");
      assert.equal(wakeNotif.urgency, "normal");
      assert.equal(wakeNotif.sound, false);

      // Re-tick immediately: should NOT re-notify
      notifications.length = 0;
      await engine.tickOnce();
      assert.equal(notifications.length, 0);

      // Backdate initial receipt by 20 minutes -> should trigger exactly ONE re-nudge
      const pastIso = new Date(Date.now() - 20 * 60_000).toISOString();
      (bus as unknown as { db: { prepare: (sql: string) => { run: (...a: unknown[]) => void } } }).db
        .prepare("UPDATE notification_receipts SET notified_at = ? WHERE message_id = ? AND kind = 'held_owner'")
        .run(pastIso, heldSent.message.id);

      await engine.tickOnce();
      assert.equal(notifications.length, 1);
      assert.match(notifications[0]!.title, /Reminder/i);
      assert.equal(notifications[0]!.urgency, "critical");

      // Re-tick again: re-nudge must not repeat
      notifications.length = 0;
      await engine.tickOnce();
      assert.equal(notifications.length, 0);

      bus.close();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("authenticates /api/tray-status without leaking held bodies and injects CLI hook attention hint", async () => {
    const home = makeTempHome();
    try {
      const bus = new MessageBus(home);
      const repoA = join(home, "alpha");
      const repoB = join(home, "beta");
      writeFileSync(
        bus.paths.configPath,
        JSON.stringify(
          {
            ...bus.getConfig(),
            projects: {
              alpha: { paths: [repoA], delivery_mode: "passive" },
              beta: { paths: [repoB], delivery_mode: "passive" },
            },
          },
          null,
          2,
        ),
      );

      const sender = bus.registerOrTouchSession({
        conversation_id: "agy-alpha-1",
        workspace_paths: [repoA],
        cwd: repoA,
      });
      const held = bus.sendMessage({
        conversation_id: sender.conversation_id,
        to_project: "beta",
        topic: "gate-review-topic",
        body: "TOP_SECRET_HELD_BODY_SHOULD_NOT_LEAK",
        status: "NEEDS-OWNER",
      });
      bus.close();

      const { token, handle } = createStandaloneUiHandler({
        homeDir: home,
        getPort: () => 4789,
      });

      const unauth = await handle({
        method: "GET",
        url: "/api/tray-status",
        headers: {},
      });
      assert.equal(unauth.status, 403);

      const auth = await handle({
        method: "GET",
        url: "/api/tray-status",
        headers: { "x-agy-token": token },
      });
      assert.equal(auth.status, 200);
      assert.equal(auth.body.includes("TOP_SECRET_HELD_BODY_SHOULD_NOT_LEAK"), false);
      const payload = JSON.parse(auth.body) as {
        ok: boolean;
        held_count: number;
        held_items: Array<{ id: string; hold_reason: string; topic: string }>;
      };
      assert.equal(payload.ok, true);
      assert.equal(payload.held_count, 1);
      assert.equal(payload.held_items[0]!.id, held.message.id);
      assert.equal(payload.held_items[0]!.topic, "gate-review-topic");

      // Verify Claude hook injects metadata-only attention hint without leaking held body
      const hookRes = spawnSync(
        "node",
        [resolve(process.cwd(), "dist/hook-claude.mjs"), "--data-dir", home],
        {
          input: JSON.stringify({
            session_id: "bbbbbbbb-1111-2222-3333-444444444444",
            cwd: repoB,
            hook_event_name: "UserPromptSubmit",
          }),
          encoding: "utf8",
        },
      );
      assert.equal(hookRes.status, 0);
      assert.ok(hookRes.stdout.includes("[AgentMesh Attention]"));
      assert.ok(hookRes.stdout.includes(held.message.id));
      assert.equal(hookRes.stdout.includes("TOP_SECRET_HELD_BODY_SHOULD_NOT_LEAK"), false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("hides Claude/Codex subagents, archives SessionEnd, deduplicates synthetic MCP rows, and cleans stale external zombies", () => {
    const home = makeTempHome();
    try {
      const repoDir = join(home, "real-repo");
      const bus = new MessageBus(home);

      // 1. Synthetic MCP bridge row created for claude-code in repoDir
      bus.registerOrTouchSession({
        conversation_id: "claude-code-deadbeef",
        workspace_paths: [repoDir],
        cwd: repoDir,
        client_type: "claude-code",
      });
      // 2. Real Claude UUID registers for same (client_type, cwd) -> synthetic row auto-archived
      bus.registerOrTouchSession({
        conversation_id: "claude-aaaaaaaa-1111-2222-3333-444444444444",
        workspace_paths: [repoDir],
        cwd: repoDir,
        client_type: "claude-code",
      });
      assert.deepEqual(
        bus.listSessions().map((s) => s.conversation_id),
        ["claude-aaaaaaaa-1111-2222-3333-444444444444"],
      );

      // 3. Stale NOT_FOUND external row & stale synthetic row get cleaned by cleanupStaleExternalSessions
      bus.registerOrTouchSession({
        conversation_id: "codex-11223344",
        workspace_paths: ["/tmp/other"],
        cwd: "/tmp/other",
        client_type: "codex",
        live_run_state: "NOT_FOUND",
      });
      bus.registerOrTouchSession({
        conversation_id: "agy-live-session",
        workspace_paths: [repoDir],
        cwd: repoDir,
        client_type: "antigravity",
      });
      const cleaned = bus.cleanupStaleExternalSessions({ syntheticMaxAgeMinutes: 0 });
      assert.equal(cleaned.archived_not_found, 1);
      assert.equal(
        bus.listSessions().some((s) => s.conversation_id === "codex-11223344"),
        false,
      );
      assert.equal(
        bus.listSessions().some((s) => s.conversation_id === "agy-live-session"),
        true,
      );
      bus.close();

      // 4. Claude hook with agent_id is hidden as a subagent; SessionEnd archives the main session
      const subRes = spawnSync(
        "node",
        [resolve(process.cwd(), "dist/hook-claude.mjs"), "--data-dir", home],
        {
          input: JSON.stringify({
            session_id: "cccccccc-1111-2222-3333-444444444444",
            agent_id: "subagent-42",
            cwd: repoDir,
            hook_event_name: "SessionStart",
          }),
          encoding: "utf8",
        },
      );
      assert.equal(subRes.status, 0);

      const endRes = spawnSync(
        "node",
        [resolve(process.cwd(), "dist/hook-claude.mjs"), "--data-dir", home],
        {
          input: JSON.stringify({
            session_id: "aaaaaaaa-1111-2222-3333-444444444444",
            cwd: repoDir,
            hook_event_name: "SessionEnd",
          }),
          encoding: "utf8",
        },
      );
      assert.equal(endRes.status, 0);

      const verifyBus = new MessageBus(home);
      const visibleIds = verifyBus.listSessions().map((s) => s.conversation_id);
      assert.deepEqual(visibleIds, ["agy-live-session"]);
      verifyBus.close();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("routes macOS notifications into AgentMeshTray queue instead of osascript when tray heartbeat is fresh", async () => {
    if (process.platform !== "darwin") return;
    const home = makeTempHome();
    try {
      writeFileSync(
        join(home, "tray-heartbeat.json"),
        JSON.stringify({ pid: process.pid, updated_at_ms: Date.now() }),
      );
      const dispatcher = new LiveExternalDispatcher(home);
      const ok = await dispatcher.sendOsNotification({
        title: "AgentMesh — Approval Needed",
        subtitle: "alpha → beta (MAX_HOPS_EXCEEDED)",
        body: "MSG-0099: test",
        urgency: "critical",
        sound: true,
        openUrl: "http://127.0.0.1:4789/?tab=approvals&msg=MSG-0099",
        group: "agentmesh-held-MSG-0099",
        msgId: "MSG-0099",
        category: "OWNER_APPROVAL",
      });
      assert.equal(ok, true);
      const files = readdirSync(join(home, "tray-notifications")).filter((f) =>
        f.endsWith(".json"),
      );
      assert.equal(files.length, 1);
      const queued = JSON.parse(
        readFileSync(join(home, "tray-notifications", files[0]!), "utf8"),
      ) as { open_url: string; msg_id: string; category: string; sound: boolean };
      assert.equal(queued.open_url, "http://127.0.0.1:4789/?tab=approvals&msg=MSG-0099");
      assert.equal(queued.msg_id, "MSG-0099");
      assert.equal(queued.category, "OWNER_APPROVAL");
      assert.equal(queued.sound, true);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("resolves git worktrees (.claude/worktrees and external .git pointer) to parent repo alias and cleans orphan helper sessions", () => {
    const home = makeTempHome();
    try {
      // 1. Embedded .claude/worktrees/<name> resolves to parent repo basename
      const embeddedWt = join(home, "MyApp", ".claude", "worktrees", "feature-auth-123");
      assert.equal(resolveProjectAlias([embeddedWt], embeddedWt, DEFAULT_CONFIG), "myapp");

      // 2. External git worktree with `.git` file pointing to parent repo resolves to parent repo
      const extWt = join(home, "worktrees", "codex-branch-xyz");
      mkdirSync(extWt, { recursive: true });
      writeFileSync(
        join(extWt, ".git"),
        `gitdir: ${join(home, "MyApp", ".git", "worktrees", "codex-branch-xyz")}\n`,
      );
      assert.equal(resolveProjectAlias([extWt], extWt, DEFAULT_CONFIG), "myapp");

      // 3. Orphan <5s helper session gets cleaned while long-lived session survives
      const bus = new MessageBus(home);
      const longLived = bus.registerOrTouchSession({
        conversation_id: "claude-11111111-1111-1111-1111-111111111111",
        workspace_paths: [extWt],
        cwd: extWt,
        client_type: "claude-code",
        live_run_state: "RUN_STATE_RUNNING",
      });
      assert.equal(longLived.project_alias, "myapp");

      bus.registerOrTouchSession({
        conversation_id: "claude-22222222-2222-2222-2222-222222222222",
        workspace_paths: [extWt],
        cwd: extWt,
        client_type: "claude-code",
        live_run_state: "RUN_STATE_RUNNING",
      });

      // Make longLived started 1h ago (active) and orphan started+last_seen 5m ago (200ms lifetime)
      const oneHourAgo = new Date(Date.now() - 3600_000).toISOString();
      const fiveMinAgoStart = new Date(Date.now() - 300_200).toISOString();
      const fiveMinAgoEnd = new Date(Date.now() - 300_000).toISOString();
      const rawDb = (
        bus as unknown as {
          db: { prepare: (sql: string) => { run: (...a: unknown[]) => void } };
        }
      ).db;
      rawDb
        .prepare("UPDATE sessions SET started_at = ? WHERE conversation_id = ?")
        .run(oneHourAgo, "claude-11111111-1111-1111-1111-111111111111");
      rawDb
        .prepare("UPDATE sessions SET started_at = ?, last_seen_at = ? WHERE conversation_id = ?")
        .run(fiveMinAgoStart, fiveMinAgoEnd, "claude-22222222-2222-2222-2222-222222222222");

      const cleaned = bus.cleanupStaleExternalSessions({ orphanMinAgeMinutes: 2 });
      assert.equal(cleaned.archived_orphans, 1);
      assert.deepEqual(
        bus.listSessions().map((s) => s.conversation_id),
        ["claude-11111111-1111-1111-1111-111111111111"],
      );
      bus.close();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("never hides targeted messages from synthetic MCP callers in same workspace and keeps external wakes hook-injectable", async () => {
    const home = makeTempHome();
    try {
      const wtDir = join(home, "Protostar", ".claude", "worktrees", "notif-test");
      const senderDir = join(home, "agy-messenger");
      mkdirSync(wtDir, { recursive: true });
      mkdirSync(senderDir, { recursive: true });

      const bus = new MessageBus(home);
      const sender = bus.registerOrTouchSession({
        conversation_id: "agy-sender-99",
        workspace_paths: [senderDir],
        cwd: senderDir,
        client_type: "antigravity",
      });
      const nativeClaude = bus.registerOrTouchSession({
        conversation_id: "claude-34c36794-ff90-4d28-9765-326cc4c87a7a",
        workspace_paths: [wtDir],
        cwd: wtDir,
        client_type: "claude-code",
        live_run_state: "RUN_STATE_IDLE",
      });
      // Simulate an MCP stdio server that started before the hook and got a synthetic ID
      const synthClaude = bus.registerOrTouchSession({
        conversation_id: "claude-code-a95d4005",
        workspace_paths: [wtDir],
        cwd: wtDir,
        client_type: "claude-code",
      });

      const sent = bus.sendMessage({
        conversation_id: sender.conversation_id,
        to_project: "protostar",
        to_conversation_id: nativeClaude.conversation_id,
        topic: "targeted-test",
        body: "Hello targeted Claude session!",
        delivery_mode: "push",
      });

      // 1. Even a synthetic MCP session in the same (client_type, cwd) sees the targeted message
      const synthInbox = bus.getInbox({
        conversation_id: synthClaude.conversation_id,
        unread_only: true,
      });
      assert.equal(synthInbox.messages.length, 1);
      assert.equal(synthInbox.messages[0]!.message.id, sent.message.id);

      // 2. Marking an external wake dispatched with suppressHookInjection=false still allows hook injection
      const marked = bus.markDeliveryDispatched(
        sent.message.id,
        nativeClaude.conversation_id,
        sent.delivery.idempotency_key,
        false,
      );
      assert.equal(marked, true);
      const hookCheck = bus.collectForHookInjection(
        nativeClaude.conversation_id,
        [wtDir],
        wtDir,
        null,
        "claude-code",
      );
      assert.equal(hookCheck.deliverable_messages.length, 1);
      assert.equal(hookCheck.deliverable_messages[0]!.message.id, sent.message.id);

      // 3. A newly started Claude Code MCP server in wtDir binds directly to the existing native UUID
      assert.equal(
        bus.findActiveNativeSessionForWorkspace("claude-code", wtDir)?.conversation_id,
        nativeClaude.conversation_id,
      );
      bus.close();

      const mcpBin = resolve(process.cwd(), "dist/mcp-server.mjs");
      const transport = new StdioClientTransport({
        command: "node",
        args: [mcpBin, "--client", "claude-code", "--cwd", wtDir, "--data-dir", home],
      });
      const client = new Client({ name: "claude-mcp-test", version: "1.0.0" });
      await client.connect(transport);
      try {
        const res = await client.callTool({ name: "bus_inbox", arguments: {} });
        const payload = JSON.parse(
          (res.content as Array<{ text: string }>)[0]!.text,
        ) as { messages: Array<{ message: { id: string } }> };
        assert.equal(payload.messages.length, 1);
        assert.equal(payload.messages[0]!.message.id, sent.message.id);
      } finally {
        await client.close();
      }

      // Closing stdio must NOT archive the user's real native session!
      const verifyBus = new MessageBus(home);
      assert.equal(
        verifyBus.getSession(nativeClaude.conversation_id)?.is_archived,
        false,
      );
      verifyBus.close();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
