import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, it } from "node:test";
import { MessageBus } from "../src/core/bus.js";
import { executeAppTool } from "../src/mcp/app-dispatch.js";
import type { AntigravityRuntimeClient } from "../src/router/client.js";
import { formatPushEnvelope, PushRouterEngine } from "../src/router/engine.js";
import {
  extractNativeSessionId,
  isExternalSessionBusy,
  type ExternalDispatcher,
  type ExternalWakeRequest,
  type ExternalWakeResult,
  type OsNotificationRequest,
} from "../src/router/external.js";

const tempDirs: string[] = [];

function makeTempHome(routerOverrides: Record<string, unknown> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "agy-v040-"));
  tempDirs.push(dir);
  writeFileSync(
    join(dir, "config.json"),
    JSON.stringify({
      default_delivery_mode: "passive",
      max_hops: 4,
      projects: {
        "repo-codex": { paths: ["/ws/repo-codex"], delivery_mode: "passive" },
        "repo-claude": { paths: ["/ws/repo-claude"], delivery_mode: "passive" },
        "repo-cursor": { paths: ["/ws/repo-cursor"], delivery_mode: "passive" },
      },
      mirror: { enabled: false },
      router: {
        poll_interval_ms: 500,
        backoff_seconds: [1, 2, 5],
        max_attempts: 5,
        as_user: false,
        spawn_model: "flash",
        external_push_mode: "wake",
        notify_on_held: true,
        notify_on_external_wake: true,
        claude_wake_mode: "bg",
        claude_permission_mode: "acceptEdits",
        external_busy_stale_seconds: 600,
        ...routerOverrides,
      },
    }),
  );
  writeFileSync(
    join(dir, "policy.json"),
    JSON.stringify({ blocked_patterns: [], blocked_literals: [], blocked_routes: [] }),
  );
  return dir;
}

class MockRuntimeClient implements AntigravityRuntimeClient {
  async getConversationRunState(): Promise<"NOT_FOUND"> {
    return "NOT_FOUND";
  }
  async sendMessage(): Promise<void> {
    throw new Error("Should not call Antigravity sendMessage for external sessions");
  }
  async createConversation(): Promise<string> {
    throw new Error("Should not spawn Antigravity session");
  }
}

class MockExternalDispatcher implements ExternalDispatcher {
  readonly wakes: ExternalWakeRequest[] = [];
  readonly notifications: OsNotificationRequest[] = [];
  failNextWake = false;

  async wakeSession(req: ExternalWakeRequest): Promise<ExternalWakeResult> {
    this.wakes.push(req);
    if (this.failNextWake) {
      this.failNextWake = false;
      throw new Error("simulated cli wake failure");
    }
    return { method: `mock-${req.clientType}-wake` };
  }

  async sendOsNotification(req: OsNotificationRequest): Promise<boolean> {
    this.notifications.push(req);
    return true;
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("v0.4.0: Autonomous External Wake (Claude Code & Codex), Stop Idle Hooks & OS Visibility", () => {
  it("extracts native UUIDs accurately and tracks Stop/UserPromptSubmit idle-busy transitions via hooks", () => {
    const home = makeTempHome();
    const claudeHook = resolve("dist/hook-claude.mjs");
    const codexHook = resolve("dist/hook-codex.mjs");
    const claudeUuid = "d18d31c6-0e14-4474-bfbe-99c18a9c0046";
    const codexUuid = "01a2b02a-1962-7393-820b-4f30fdee7264";

    // 1. Claude UserPromptSubmit -> RUN_STATE_RUNNING
    execFileSync(process.execPath, [claudeHook, "--data-dir", home], {
      input: JSON.stringify({
        session_id: claudeUuid,
        cwd: "/ws/repo-claude",
        hook_event_name: "UserPromptSubmit",
      }),
      encoding: "utf8",
    });

    const bus = new MessageBus(home);
    try {
      const runningSess = bus.getSession(`claude-${claudeUuid}`);
      assert.ok(runningSess);
      assert.equal(runningSess.live_run_state, "RUN_STATE_RUNNING");
      assert.equal(extractNativeSessionId(runningSess), claudeUuid);
      assert.equal(isExternalSessionBusy(runningSess, Date.now(), 600), true);
      // Stale busy safety valve: 15 minutes later treated as idle
      assert.equal(
        isExternalSessionBusy(runningSess, Date.now() + 900_000, 600),
        false,
      );
    } finally {
      bus.close();
    }

    // 2. Claude Stop hook -> RUN_STATE_IDLE
    execFileSync(
      process.execPath,
      [claudeHook, "--data-dir", home, "--event", "Stop"],
      {
        input: JSON.stringify({
          session_id: claudeUuid,
          cwd: "/ws/repo-claude",
        }),
        encoding: "utf8",
      },
    );

    // 3. Codex SessionStart -> RUN_STATE_IDLE, UserPromptSubmit -> RUNNING, Stop -> IDLE
    execFileSync(process.execPath, [codexHook, "--data-dir", home], {
      input: JSON.stringify({
        session_id: codexUuid,
        cwd: "/ws/repo-codex",
        hook_event_name: "UserPromptSubmit",
      }),
      encoding: "utf8",
    });
    execFileSync(
      process.execPath,
      [codexHook, "--data-dir", home, "--event", "Stop"],
      {
        input: JSON.stringify({
          session_id: codexUuid,
          cwd: "/ws/repo-codex",
        }),
        encoding: "utf8",
      },
    );

    const bus2 = new MessageBus(home);
    try {
      const claudeIdle = bus2.getSession(`claude-${claudeUuid}`);
      assert.equal(claudeIdle?.live_run_state, "RUN_STATE_IDLE");
      assert.equal(isExternalSessionBusy(claudeIdle!, Date.now(), 600), false);

      const codexIdle = bus2.getSession(`codex-${codexUuid}`);
      assert.equal(codexIdle?.live_run_state, "RUN_STATE_IDLE");
      assert.equal(extractNativeSessionId(codexIdle!), codexUuid);

      // Synthetic fallback ID must return null (not wakeable directly)
      const synth = bus2.registerOrTouchSession({
        conversation_id: "codex-a9fee382",
        workspace_paths: ["/ws/repo-codex"],
        cwd: "/ws/repo-codex",
        client_type: "codex",
      });
      assert.equal(extractNativeSessionId(synth), null);
    } finally {
      bus2.close();
    }
  });

  it("defers busy Codex session without burning retries then auto-wakes once idle, and yields/notifies safely for Claude Code without CLI forks", async () => {
    const home = makeTempHome({ external_push_mode: "wake" });
    const claudeUuid = "5b6ff1e2-51b1-455b-9aad-017f27d3e417";
    const codexUuid = "01a2c8ab-98e9-75f2-b6aa-6f9f4a19ebd6";

    const bus = new MessageBus(home);
    bus.registerOrTouchSession({
      conversation_id: `codex-${codexUuid}`,
      workspace_paths: ["/ws/repo-codex"],
      cwd: "/ws/repo-codex",
      client_type: "codex",
      live_run_state: "RUN_STATE_RUNNING",
    });
    bus.registerOrTouchSession({
      conversation_id: `claude-${claudeUuid}`,
      workspace_paths: ["/ws/repo-claude"],
      cwd: "/ws/repo-claude",
      client_type: "claude-code",
      live_run_state: "RUN_STATE_IDLE",
    });

    const sentToCodex = bus.sendMessage({
      conversation_id: `claude-${claudeUuid}`,
      to_project: "repo-codex",
      topic: "api-v4-contract",
      body: "Updated response schema in commit abc1234. Please update client types.",
      status: "OPEN",
    });
    const sentToClaude = bus.sendMessage({
      conversation_id: `codex-${codexUuid}`,
      to_project: "repo-claude",
      topic: "claude-no-fork-test",
      body: "Without a live asyncRewake waiter, router must notify instead of spawning CLI copies.",
      status: "OPEN",
    });
    bus.close();

    const ext = new MockExternalDispatcher();
    const router = new PushRouterEngine({
      homeDir: home,
      client: new MockRuntimeClient(),
      externalDispatcher: ext,
    });

    // Tick 1: Codex is busy -> deferred with 0 attempts burned; Claude has no live waiter -> safe 1-time OS notify (zero CLI wakes)
    const t1 = await router.tickOnce();
    assert.deepEqual(t1.deferred_busy, [sentToCodex.message.id]);
    assert.deepEqual(t1.notified_external, [sentToClaude.message.id]);
    assert.equal(ext.wakes.length, 0);

    const busMid = new MessageBus(home);
    const statusMid = busMid.getDeliveryStatus(sentToCodex.message.id);
    assert.equal(statusMid.attempts, 0);
    assert.equal(statusMid.last_error, "TARGET_BUSY_RUNNING");
    // Simulate Stop hook marking Codex idle
    busMid.updateSessionRuntimeMetadata(`codex-${codexUuid}`, {
      live_run_state: "RUN_STATE_IDLE",
    });
    busMid.close();

    // Tick 2 (after backoff): wakes Codex automatically with exact native UUID
    const futureIso = new Date(Date.now() + 5_000).toISOString();
    const t2 = await router.tickOnce(futureIso);
    assert.deepEqual(t2.woken_external, [sentToCodex.message.id]);
    assert.deepEqual(t2.dispatched, [sentToCodex.message.id]);
    assert.equal(ext.wakes.length, 1);
    assert.equal(ext.wakes[0]!.clientType, "codex");
    assert.equal(ext.wakes[0]!.nativeSessionId, codexUuid);
    assert.ok(ext.wakes[0]!.prompt.includes(sentToCodex.message.id));
    assert.ok(ext.notifications.some((n) => n.title.includes("Woke codex")));

    // Tick 3: idempotent — already dispatched / notified, zero duplicate wakes or notifications
    const notifCountBefore = ext.notifications.length;
    const t3 = await router.tickOnce(new Date(Date.now() + 10_000).toISOString());
    assert.equal(t3.woken_external.length, 0);
    assert.equal(ext.wakes.length, 1);
    assert.equal(ext.notifications.length, notifCountBefore);
  });

  it("never wakes NEEDS-OWNER held messages, fires one-time Owner Approval OS alert, and falls back to OS notify for non-wakeable clients", async () => {
    const home = makeTempHome({
      external_push_mode: "wake",
      notify_on_held: true,
    });
    const claudeUuid = "11111111-2222-4333-8444-555555555555";
    const codexUuid = "01a2b02a-1962-7393-820b-4f30fdee7264";

    const bus = new MessageBus(home);
    bus.registerOrTouchSession({
      conversation_id: `codex-${codexUuid}`,
      workspace_paths: ["/ws/repo-codex"],
      cwd: "/ws/repo-codex",
      client_type: "codex",
      live_run_state: "RUN_STATE_IDLE",
    });
    bus.registerOrTouchSession({
      conversation_id: `claude-${claudeUuid}`,
      workspace_paths: ["/ws/repo-claude"],
      cwd: "/ws/repo-claude",
      client_type: "claude-code",
      live_run_state: "RUN_STATE_IDLE",
    });
    // Cursor has no native CLI wake -> should fall back to 1-time OS notification
    bus.registerOrTouchSession({
      conversation_id: "ext-cursor-abc12345",
      workspace_paths: ["/ws/repo-cursor"],
      cwd: "/ws/repo-cursor",
      client_type: "cursor",
      live_run_state: "RUN_STATE_IDLE",
    });

    const held = bus.sendMessage({
      conversation_id: `codex-${codexUuid}`,
      to_project: "repo-claude",
      topic: "prod-db-migration",
      body: "Requires owner sign-off before running.",
      status: "NEEDS-OWNER",
    });

    const cursorMsg = bus.sendMessage({
      conversation_id: `codex-${codexUuid}`,
      to_project: "repo-cursor",
      topic: "ui-copy-update",
      body: "Please update pricing banner.",
      status: "OPEN",
    });
    bus.close();

    const ext = new MockExternalDispatcher();
    const router = new PushRouterEngine({
      homeDir: home,
      client: new MockRuntimeClient(),
      externalDispatcher: ext,
    });

    const t1 = await router.tickOnce();
    assert.equal(ext.wakes.length, 0, "NEEDS-OWNER and Cursor must never invoke wakeSession");
    assert.deepEqual(t1.notified_held, [held.message.id]);
    assert.deepEqual(t1.notified_external, [cursorMsg.message.id]);
    assert.equal(ext.notifications.length, 2);
    assert.ok(ext.notifications.some((n) => n.title.includes("Owner Approval Needed")));
    assert.ok(ext.notifications.some((n) => n.title.includes("Message Waiting")));

    // Second tick must NOT re-notify either message (deduped via notification_receipts)
    const t2 = await router.tickOnce();
    assert.equal(t2.notified_held.length, 0);
    assert.equal(t2.notified_external.length, 0);
    assert.equal(ext.notifications.length, 2);
  });

  it("supports CLI external-push and app_set_external_push_config persistence", async () => {
    const home = makeTempHome({ external_push_mode: "passive" });
    const cliPath = resolve("dist/cli.mjs");

    // 1. CLI global update
    const out = execFileSync(
      process.execPath,
      [
        cliPath,
        "external-push",
        "wake",
        "--notify-held",
        "on",
        "--claude-mode",
        "print",
        "--data-dir",
        home,
        "--json",
      ],
      { encoding: "utf8" },
    );
    const parsed = JSON.parse(out) as {
      router: { external_push_mode: string; notify_on_held: boolean; claude_wake_mode: string };
    };
    assert.equal(parsed.router.external_push_mode, "wake");
    assert.equal(parsed.router.notify_on_held, true);
    assert.equal(parsed.router.claude_wake_mode, "print");

    // 2. App tool per-project override + inherit reset
    const res1 = (await executeAppTool(home, "app_set_external_push_config", {
      project_alias: "repo-claude",
      external_push_mode: "notify",
    })) as { projects: Record<string, { external_push_mode?: string }> };
    assert.equal(res1.projects["repo-claude"]?.external_push_mode, "notify");

    const res2 = (await executeAppTool(home, "app_set_external_push_config", {
      project_alias: "repo-claude",
      external_push_mode: "inherit",
    })) as { projects: Record<string, { external_push_mode?: string }> };
    assert.equal(res2.projects["repo-claude"]?.external_push_mode, undefined);
  });

  it("enriches thread summaries, thread detail, inbox, and search results with sender/receiver client_type and session titles", () => {
    const home = makeTempHome();
    const bus = new MessageBus(home);
    try {
      bus.registerOrTouchSession({
        conversation_id: "codex-01a2b02a-1962-7393-820b-4f30fdee7264",
        workspace_paths: ["/ws/repo-codex"],
        cwd: "/ws/repo-codex",
        client_type: "codex",
        title: "Codex (Protostar)",
      });
      bus.registerOrTouchSession({
        conversation_id: "claude-d18d31c6-0e14-4474-bfbe-99c18a9c0046",
        workspace_paths: ["/ws/repo-claude"],
        cwd: "/ws/repo-claude",
        client_type: "claude-code",
        title: "Claude Code (Auth Engine)",
      });

      const sent = bus.sendMessage({
        conversation_id: "codex-01a2b02a-1962-7393-820b-4f30fdee7264",
        to_project: "repo-claude",
        topic: "endpoint-display-test",
        body: "Verifying agent and session title metadata.",
        status: "OPEN",
      });

      const summaries = bus.listThreadSummaries(10);
      assert.equal(summaries[0]!.latest_from_client, "codex");
      assert.equal(summaries[0]!.latest_from_title, "Codex (Protostar)");
      assert.equal(summaries[0]!.latest_to_client, "claude-code");
      assert.equal(summaries[0]!.latest_to_title, "Claude Code (Auth Engine)");

      const detail = bus.readThread({
        thread_or_msg_id: sent.message.thread_id,
        is_owner: true,
      });
      assert.equal(detail.messages[0]!.from_client_type, "codex");
      assert.equal(detail.messages[0]!.from_session_title, "Codex (Protostar)");
      assert.equal(detail.messages[0]!.to_client_type, "claude-code");
      assert.equal(detail.messages[0]!.to_session_title, "Claude Code (Auth Engine)");

      const search = bus.searchMessages({
        query: "metadata",
        is_owner: true,
      });
      assert.equal(search.count, 1);
      assert.equal(search.results[0]!.from_client_type, "codex");
      assert.equal(search.results[0]!.to_client_type, "claude-code");
      assert.equal(search.results[0]!.to_session_title, "Claude Code (Auth Engine)");

      const envelope = formatPushEnvelope(
        detail.messages[0]!,
        "claude-d18d31c6-0e14-4474-bfbe-99c18a9c0046",
        bus.getConfig(),
      );
      assert.equal(
        envelope.title,
        `AgentMesh [${sent.message.id}]: repo-codex (codex) -> repo-claude (claude) (endpoint-display-test)`,
      );
      assert.ok(envelope.content.includes("Sessions: Codex (Protostar) -> Claude Code (Auth Engine)"));
    } finally {
      bus.close();
    }
  });
});
