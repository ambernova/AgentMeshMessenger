import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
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

  it("binds Claude MCP via CLAUDE_CODE_SESSION_ID across worktrees, isolates sessions without it, and enforces Findings 1-6", async () => {
    const home = makeTempHome();
    try {
      const mainRepoDir = join(home, "Protostar");
      const wtDir = join(mainRepoDir, ".claude", "worktrees", "notif-test");
      const senderDir = join(home, "agy-messenger");
      mkdirSync(wtDir, { recursive: true });
      mkdirSync(senderDir, { recursive: true });

      const claudeUuid = "34c36794-ff90-4d28-9765-326cc4c87a7a";
      const claudeConvId = `claude-${claudeUuid}`;
      const otherClaudeId = "claude-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

      const bus = new MessageBus(home);
      const sender = bus.registerOrTouchSession({
        conversation_id: "agy-sender-99",
        workspace_paths: [senderDir],
        cwd: senderDir,
        client_type: "antigravity",
      });
      // Hook registers native session in worktree cwd
      bus.registerOrTouchSession({
        conversation_id: claudeConvId,
        workspace_paths: [wtDir],
        cwd: wtDir,
        client_type: "claude-code",
        live_run_state: "RUN_STATE_IDLE",
      });
      bus.registerOrTouchSession({
        conversation_id: otherClaudeId,
        workspace_paths: [mainRepoDir],
        cwd: mainRepoDir,
        client_type: "claude-code",
        live_run_state: "RUN_STATE_IDLE",
      });

      const targeted = bus.sendMessage({
        conversation_id: sender.conversation_id,
        to_project: "protostar",
        to_conversation_id: claudeConvId,
        topic: "targeted-worktree-test",
        body: "Hello worktree Claude session!",
        delivery_mode: "push",
      });

      // Finding 2 (strict isolation): other session in same project MUST NOT see targeted mail
      const otherInbox = bus.getInbox({
        conversation_id: otherClaudeId,
        unread_only: true,
      });
      assert.equal(otherInbox.messages.length, 0);

      // Finding 5 + Condition #2 (recipient-scoped bus_ack with per-delivery ack_token):
      // 1. Non-recipient in same project without ack_token is blocked
      const unauthAck = bus.ackMessages({
        conversation_id: otherClaudeId,
        message_ids: [targeted.message.id],
      });
      assert.deepEqual(unauthAck.acked_ids, []);
      assert.deepEqual(unauthAck.unauthorized_ids, [targeted.message.id]);
      assert.equal(bus.getDeliveryStatus(targeted.message.id).delivery_state, "pending");

      // 2. When CLAUDE_CODE_SESSION_ID is absent, a synthetic MCP fallback connection can
      // acknowledge a message injected into its native hook session ONLY with the per-delivery
      // ack_token printed by the hook — never by folder matching and never cross-project.
      const synthFallbackId = "claude-code-25372650";
      bus.registerOrTouchSession({
        conversation_id: synthFallbackId,
        workspace_paths: [mainRepoDir],
        cwd: mainRepoDir,
        client_type: "claude-code",
      });
      const targetedForAckToken = bus.sendMessage({
        conversation_id: sender.conversation_id,
        to_project: "protostar",
        to_conversation_id: claudeConvId,
        topic: "synthetic-ack-token-test",
        body: "Verify synthetic MCP fallback ack via per-delivery ack_token.",
        delivery_mode: "push",
      });
      const injected = bus.collectForHookInjection(
        claudeConvId,
        [wtDir],
        wtDir,
        null,
        "claude-code",
        { exclusiveClaim: true, reactivateArchived: true },
      );
      assert.ok(injected.ack_token, "external hook injection must mint a per-delivery ack_token");
      // Without token -> blocked
      assert.deepEqual(
        bus.ackMessages({
          conversation_id: synthFallbackId,
          message_ids: [targetedForAckToken.message.id],
        }).unauthorized_ids,
        [targetedForAckToken.message.id],
      );
      // Wrong token from another session in same folder -> blocked
      assert.deepEqual(
        bus.ackMessages({
          conversation_id: otherClaudeId,
          message_ids: [targetedForAckToken.message.id],
          ack_token: "deadbeef0000",
        }).unauthorized_ids,
        [targetedForAckToken.message.id],
      );
      // Cross-project even WITH valid token -> blocked
      assert.deepEqual(
        bus.ackMessages({
          conversation_id: sender.conversation_id,
          message_ids: [targetedForAckToken.message.id],
          ack_token: injected.ack_token!,
        }).unauthorized_ids,
        [targetedForAckToken.message.id],
      );
      // Synthetic fallback in same project WITH valid ack_token -> succeeds!
      const validTokenAck = bus.ackMessages({
        conversation_id: synthFallbackId,
        message_ids: [targetedForAckToken.message.id],
        ack_token: injected.ack_token!,
      });
      assert.deepEqual(validTokenAck.acked_ids, [targetedForAckToken.message.id]);
      assert.deepEqual(validTokenAck.unauthorized_ids, []);

      // Finding 1 (SessionEnd -> SessionStart resume): SessionEnd archives & disables accept_incoming;
      // SessionStart reactivates it while preserving deliberate owner opt-out
      bus.archiveSession(claudeConvId, true);
      assert.equal(bus.getSession(claudeConvId)?.is_archived, true);
      assert.equal(bus.getSession(claudeConvId)?.accept_incoming, false);
      // Unarchive via archiveSession(..., false) restores accept_incoming
      bus.archiveSession(claudeConvId, false);
      assert.equal(bus.getSession(claudeConvId)?.accept_incoming, true);
      // Re-archive like SessionEnd, then let Claude SessionStart hook reactivate it
      bus.archiveSession(claudeConvId, true);
      bus.close();

      // Finding 2 (CLAUDE_CODE_SESSION_ID): MCP spawned in mainRepoDir binds directly to
      // worktree-registered claude-<uuid> WITHOUT clobbering its worktree cwd
      const cleanEnv = (extra: Record<string, string> = {}): Record<string, string> => {
        const out: Record<string, string> = {};
        for (const [k, v] of Object.entries(process.env)) {
          if (typeof v === "string") out[k] = v;
        }
        delete out.CLAUDE_CODE_SESSION_ID;
        return { ...out, ...extra };
      };
      const mcpBin = resolve(process.cwd(), "dist/mcp-server.mjs");
      const transport = new StdioClientTransport({
        command: "node",
        args: [mcpBin, "--client", "claude-code", "--cwd", mainRepoDir, "--data-dir", home],
        env: cleanEnv({ CLAUDE_CODE_SESSION_ID: claudeUuid }),
      });
      const client = new Client({ name: "claude-mcp-test", version: "1.0.0" });
      await client.connect(transport);
      try {
        // Both omitted conversation_id and explicit claude-<uuid> succeed
        const res1 = await client.callTool({ name: "bus_inbox", arguments: {} });
        const payload1 = JSON.parse(
          (res1.content as Array<{ text: string }>)[0]!.text,
        ) as { messages: Array<{ message: { id: string } }> };
        assert.equal(payload1.messages.length, 1);
        assert.equal(payload1.messages[0]!.message.id, targeted.message.id);

        const res2 = await client.callTool({
          name: "bus_inbox",
          arguments: { conversation_id: claudeConvId },
        });
        assert.equal(res2.isError, undefined);

        // Attempting to impersonate another session in same repo MUST fail with SENDER_SPOOF_BLOCKED
        const spoof = await client.callTool({
          name: "bus_inbox",
          arguments: { conversation_id: otherClaudeId },
        });
        assert.equal(spoof.isError, true);
        assert.ok(
          (spoof.content as Array<{ text: string }>)[0]!.text.includes("SENDER_SPOOF_BLOCKED"),
        );
      } finally {
        await client.close();
      }

      // Closing stdio must NOT archive the native session AND must preserve its worktree cwd
      const busAfter = new MessageBus(home);
      const sessAfter = busAfter.getSession(claudeConvId);
      assert.equal(sessAfter?.is_archived, false);
      assert.equal(sessAfter?.accept_incoming, true);
      assert.equal(sessAfter?.cwd, wtDir);

      // Without CLAUDE_CODE_SESSION_ID, MCP must fall back to an isolated synthetic ID (never hijacking otherClaudeId)
      const isoTransport = new StdioClientTransport({
        command: "node",
        args: [mcpBin, "--client", "claude-code", "--cwd", mainRepoDir, "--data-dir", home],
        env: cleanEnv(),
      });
      const isoClient = new Client({ name: "claude-iso-test", version: "1.0.0" });
      await isoClient.connect(isoTransport);
      try {
        const isoRes = await isoClient.callTool({ name: "bus_inbox", arguments: {} });
        const isoPayload = JSON.parse(
          (isoRes.content as Array<{ text: string }>)[0]!.text,
        ) as { messages: Array<{ message: { id: string } }> };
        assert.equal(isoPayload.messages.length, 0);
      } finally {
        await isoClient.close();
      }

      // Finding 4 (atomic single-recipient claim) & Finding 6 (dispatched state + rollback):
      const untargeted = busAfter.sendMessage({
        conversation_id: sender.conversation_id,
        to_project: "protostar",
        topic: "untargeted-claim-test",
        body: "Only one Claude session should claim this!",
        delivery_mode: "push",
      });
      const claim1 = busAfter.collectForHookInjection(
        claudeConvId,
        [wtDir],
        wtDir,
        null,
        "claude-code",
        { exclusiveClaim: true, reactivateArchived: true },
      );
      assert.ok(claim1.deliverable_messages.some((m) => m.message.id === untargeted.message.id));
      const statusAfterClaim = busAfter.getDeliveryStatus(untargeted.message.id);
      assert.equal(statusAfterClaim.delivery_state, "dispatched");
      assert.ok(statusAfterClaim.dispatched_at);
      assert.equal(statusAfterClaim.target_conversation_id, claudeConvId);

      // Second Claude session gets ZERO copies of the claimed untargeted message
      const claim2 = busAfter.collectForHookInjection(
        otherClaudeId,
        [mainRepoDir],
        mainRepoDir,
        null,
        "claude-code",
        { exclusiveClaim: true, reactivateArchived: true },
      );
      assert.equal(
        claim2.deliverable_messages.some((m) => m.message.id === untargeted.message.id),
        false,
      );

      // Finding 6 rollback: releasing claim restores pending, clears target_conversation_id, and allows re-delivery
      const untargetedClaimRecord = claim1.claimed_deliveries.find(
        (c) => c.message_id === untargeted.message.id,
      )!;
      busAfter.releaseHookDeliveryClaim(claudeConvId, [untargetedClaimRecord]);
      const statusRolledBack = busAfter.getDeliveryStatus(untargeted.message.id);
      assert.equal(statusRolledBack.delivery_state, "pending");
      assert.equal(statusRolledBack.dispatched_at, null);
      assert.equal(statusRolledBack.target_conversation_id, null);

      // Deliberate owner opt-out is preserved across SessionStart reactivation
      busAfter.updateSessionRegistration({
        conversation_id: otherClaudeId,
        accept_incoming: false,
      });
      busAfter.archiveSession(otherClaudeId, true);
      const reactivated = busAfter.registerOrTouchSession({
        conversation_id: otherClaudeId,
        workspace_paths: [mainRepoDir],
        cwd: mainRepoDir,
        client_type: "claude-code",
        reactivate_archived: true,
      });
      assert.equal(reactivated.is_archived, false);
      assert.equal(reactivated.accept_incoming, false);

      // Finding 3: LiveExternalDispatcher refuses claude-code CLI wake (never forks)
      const liveDisp = new LiveExternalDispatcher(home);
      await assert.rejects(
        () =>
          liveDisp.wakeSession({
            clientType: "claude-code",
            nativeSessionId: claudeUuid,
            conversationId: claudeConvId,
            cwd: wtDir,
            prompt: "test",
            claudeWakeMode: "bg",
            claudePermissionMode: "acceptEdits",
          }),
        /CLAUDE_CLI_WAKE_RETIRED/,
      );

      busAfter.close();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("wakes idle Claude sessions in-place via asyncRewake waiter (exit 2 + stderr), enforces single lease, and exits 0 on SessionEnd", async () => {
    const home = makeTempHome();
    try {
      const repoA = join(home, "repo-a");
      const repoB = join(home, "repo-b");
      mkdirSync(repoA, { recursive: true });
      mkdirSync(repoB, { recursive: true });

      const bus = new MessageBus(home);
      bus.setExternalPushMode("*", "wake");
      bus.registerOrTouchSession({
        conversation_id: "agy-sender-1",
        workspace_paths: [repoA],
        cwd: repoA,
        client_type: "antigravity",
      });
      bus.close();

      const claudeHook = resolve(process.cwd(), "dist/hook-claude.mjs");
      const uuid = "99999999-1111-4222-8333-444444444444";
      const convId = `claude-${uuid}`;

      const spawnWaiter = () =>
        spawn(
          process.execPath,
          [
            claudeHook,
            "--mode",
            "wake-waiter",
            "--event",
            "Stop",
            "--poll-ms",
            "40",
            "--heartbeat-ms",
            "100",
            "--initial-delay-ms",
            "10",
            "--max-runtime-ms",
            "15000",
            "--data-dir",
            home,
          ],
          { stdio: ["pipe", "pipe", "pipe"] },
        );

      const waitForLease = async (timeoutMs = 5000): Promise<boolean> => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          const checkBus = new MessageBus(home);
          const ok = checkBus.hasLiveWakeWaiter(convId);
          checkBus.close();
          if (ok) return true;
          await new Promise((r) => setTimeout(r, 30));
        }
        return false;
      };

      const children: Array<ReturnType<typeof spawn>> = [];
      try {
        // 1. Start waiter #1
        const waiter1 = spawnWaiter();
        children.push(waiter1);
        waiter1.stdin.end(
          JSON.stringify({ session_id: uuid, cwd: repoB, hook_event_name: "Stop" }),
        );
        assert.equal(await waitForLease(), true, "waiter #1 must acquire live wake lease");

        // 2. Start waiter #2 for the same session -> waiter #1 must be superseded and exit 0 silently
        const w1Exit = new Promise<{ code: number | null; stderr: string }>((res) => {
          let stderr = "";
          waiter1.stderr.on("data", (d) => (stderr += String(d)));
          waiter1.once("exit", (code) => res({ code, stderr }));
        });
        const waiter2 = spawnWaiter();
        children.push(waiter2);
        let w2Stderr = "";
        waiter2.stderr.on("data", (d) => (w2Stderr += String(d)));
        const w2Exit = new Promise<number | null>((res) => {
          waiter2.once("exit", (code) => res(code));
        });
        waiter2.stdin.end(
          JSON.stringify({ session_id: uuid, cwd: repoB, hook_event_name: "Stop" }),
        );

        const w1Result = await w1Exit;
        assert.equal(w1Result.code, 0, "superseded waiter #1 must exit 0 silently");
        // Node 22 emits ExperimentalWarning for node:sqlite on stderr; verify no AgentMesh wake payload was printed
        const w1FilteredStderr = w1Result.stderr
          .split(/\r?\n/)
          .filter(
            (line) =>
              line.trim().length > 0 &&
              !line.includes("ExperimentalWarning") &&
              !line.includes("--trace-warnings"),
          )
          .join("\n");
        assert.equal(w1FilteredStderr, "");

        // 3. Send NEEDS-OWNER (held) and explicitly passive messages -> MUST NOT wake waiter #2
        const sendBus = new MessageBus(home);
        sendBus.sendMessage({
          conversation_id: "agy-sender-1",
          to_project: "repo-b",
          to_conversation_id: convId,
          topic: "held-do-not-wake",
          body: "Secret held payload",
          status: "NEEDS-OWNER",
        });
        sendBus.sendMessage({
          conversation_id: "agy-sender-1",
          to_project: "repo-b",
          to_conversation_id: convId,
          topic: "passive-do-not-wake",
          body: "Explicitly passive payload",
          delivery_mode: "passive",
        });
        sendBus.close();
        await new Promise((r) => setTimeout(r, 180));
        assert.equal(waiter2.exitCode, null, "held/passive messages must never wake waiter");

        // 4. Send normal deliverable message -> waiter #2 MUST exit 2 with safety-prefixed stderr!
        const wakeBus = new MessageBus(home);
        const wakeMsg = wakeBus.sendMessage({
          conversation_id: "agy-sender-1",
          to_project: "repo-b",
          to_conversation_id: convId,
          topic: "live-wake-payload",
          body: "Please run verification suite.",
          status: "OPEN",
        });
        wakeBus.close();

        const w2Code = await w2Exit;
        assert.equal(w2Code, 2, "waiter #2 must exit with code 2 to wake Claude");
        assert.ok(w2Stderr.includes("NOT from the human user"));
        assert.ok(w2Stderr.includes(wakeMsg.message.id));
        assert.ok(w2Stderr.includes("Please run verification suite."));

        const verifyBus = new MessageBus(home);
        assert.equal(verifyBus.getDeliveryStatus(wakeMsg.message.id).delivery_state, "dispatched");
        assert.equal(verifyBus.hasLiveWakeWaiter(convId), false);
        verifyBus.close();

        // 5. Start waiter #3, wait for lease acquisition, then send SessionEnd -> waiter #3 exits 0 cleanly
        const waiter3 = spawnWaiter();
        children.push(waiter3);
        const w3Exit = new Promise<number | null>((res) => {
          waiter3.once("exit", (code) => res(code));
        });
        waiter3.stdin.end(
          JSON.stringify({ session_id: uuid, cwd: repoB, hook_event_name: "Stop" }),
        );
        assert.equal(await waitForLease(), true, "waiter #3 must acquire live wake lease");

        const endRes = spawnSync(
          process.execPath,
          [claudeHook, "--event", "SessionEnd", "--data-dir", home],
          {
            input: JSON.stringify({ session_id: uuid, cwd: repoB, hook_event_name: "SessionEnd" }),
            encoding: "utf8",
          },
        );
        assert.equal(endRes.status, 0);
        const w3Code = await w3Exit;
        assert.equal(w3Code, 0, "SessionEnd must terminate running waiter cleanly with exit 0");
      } finally {
        for (const c of children) {
          if (c.exitCode === null) {
            try {
              c.kill("SIGTERM");
            } catch {
              // ignore
            }
          }
        }
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("delivers, wakes, lists in inbox, and acks explicit target_conversation_id messages across project_alias renames", () => {
    const home = makeTempHome();
    try {
      const senderDir = join(home, "agy-messenger");
      const oldAliasDir = join(home, "kg360-ui-ux-recovery-ccf3ea");
      const renamedDir = join(home, "Protostar", ".claude", "worktrees", "kg360-ui-ux-recovery-ccf3ea");
      mkdirSync(senderDir, { recursive: true });
      mkdirSync(oldAliasDir, { recursive: true });
      mkdirSync(renamedDir, { recursive: true });

      const bus = new MessageBus(home);
      bus.setExternalPushMode("*", "notify");
      bus.setExternalPushMode("protostar", "wake");

      const sender = bus.registerOrTouchSession({
        conversation_id: "agy-sender-alias",
        workspace_paths: [senderDir],
        cwd: senderDir,
        client_type: "antigravity",
      });
      const targetId = "claude-5b6ff1e2-51b1-455b-9aad-017f27d3e417";
      // Initially registered under old worktree basename alias
      const initialSess = bus.registerOrTouchSession({
        conversation_id: targetId,
        workspace_paths: [oldAliasDir],
        cwd: oldAliasDir,
        client_type: "claude-code",
        live_run_state: "RUN_STATE_IDLE",
      });
      assert.equal(initialSess.project_alias, "kg360-ui-ux-recovery-ccf3ea");

      // Send explicit-target message under old alias + untargeted message under old alias
      const explicitMsg = bus.sendMessage({
        conversation_id: sender.conversation_id,
        to_project: "kg360-ui-ux-recovery-ccf3ea",
        to_conversation_id: targetId,
        topic: "explicit-survives-alias-rename",
        body: "Must still reach claude-5b6ff1e2 after alias changes to protostar.",
        delivery_mode: "push",
      });
      const untargetedOld = bus.sendMessage({
        conversation_id: sender.conversation_id,
        to_project: "kg360-ui-ux-recovery-ccf3ea",
        topic: "untargeted-old-alias",
        body: "Untargeted old-project message should stay scoped to old alias.",
        delivery_mode: "push",
      });

      // Now session's alias reconciles to 'protostar'
      const renamedSess = bus.registerOrTouchSession({
        conversation_id: targetId,
        workspace_paths: [renamedDir],
        cwd: renamedDir,
        client_type: "claude-code",
        live_run_state: "RUN_STATE_IDLE",
      });
      assert.equal(renamedSess.project_alias, "protostar");

      // 1. getInbox(conversation_id) includes explicitMsg (and excludes untargetedOld)
      const inbox = bus.getInbox({ conversation_id: targetId, unread_only: true });
      assert.deepEqual(
        inbox.messages.map((m) => m.message.id),
        [explicitMsg.message.id],
      );

      // 2. Push candidate lookup and listExternalPendingDeliveries find the live renamed session
      const pendingExt = bus.listExternalPendingDeliveries();
      const foundExt = pendingExt.find((m) => m.message.id === explicitMsg.message.id);
      assert.ok(foundExt, "listExternalPendingDeliveries must include explicit target after alias rename");
      const candidates = bus.getPushCandidateSessions(foundExt);
      assert.deepEqual(
        candidates.map((s) => s.conversation_id),
        [targetId],
      );

      // 3. Wake waiter claims explicitMsg under the session's current 'protostar' wake mode
      const claimed = bus.claimDeliverableForWakeWaiter(targetId);
      assert.ok(claimed);
      assert.deepEqual(
        claimed.messages.map((m) => m.message.id),
        [explicitMsg.message.id],
      );
      assert.equal(bus.getDeliveryStatus(explicitMsg.message.id).delivery_state, "dispatched");
      assert.equal(bus.getDeliveryStatus(untargetedOld.message.id).delivery_state, "pending");

      // 4. Target session can ack explicitMsg directly even though d.to_project was old alias
      const ackRes = bus.ackMessages({
        conversation_id: targetId,
        message_ids: [explicitMsg.message.id],
      });
      assert.deepEqual(ackRes.acked_ids, [explicitMsg.message.id]);
      assert.deepEqual(ackRes.unauthorized_ids, []);

      // 5. Same for collectForHookInjection on a second explicit message after rename
      const explicitMsg2 = bus.sendMessage({
        conversation_id: sender.conversation_id,
        to_project: "kg360-ui-ux-recovery-ccf3ea",
        to_conversation_id: targetId,
        topic: "explicit-hook-after-rename",
        body: "Hook injection must also survive alias rename.",
        delivery_mode: "push",
      });
      const hookInjected = bus.collectForHookInjection(
        targetId,
        [renamedDir],
        renamedDir,
        null,
        "claude-code",
        { exclusiveClaim: true, reactivateArchived: true },
      );
      assert.deepEqual(
        hookInjected.deliverable_messages.map((m) => m.message.id),
        [explicitMsg2.message.id],
      );
      bus.close();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
