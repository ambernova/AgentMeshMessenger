import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { MessageBus } from "../src/core/bus.js";
import type { AntigravityRuntimeClient } from "../src/router/client.js";
import { PushRouterEngine } from "../src/router/engine.js";

const distDir = resolve(process.cwd(), "dist");
const mcpServerBin = join(distDir, "mcp-server.mjs");
const claudeHookBin = join(distDir, "hook-claude.mjs");
const codexHookBin = join(distDir, "hook-codex.mjs");
const cliBin = join(distDir, "cli.mjs");

describe("Cross-Agent MCP Support (Claude Code / Codex <-> Antigravity)", () => {
  let tempHome: string;

  beforeEach(() => {
    tempHome = mkdtempSync(join(tmpdir(), "agy-msg-cross-agent-"));
    writeFileSync(
      join(tempHome, "config.json"),
      JSON.stringify({
        default_delivery_mode: "push",
        max_hops: 4,
        projects: {
          "repo-a": { paths: ["/ws/repo-a"], delivery_mode: "push", allow_push: true },
          "repo-b": { paths: ["/ws/repo-b"], delivery_mode: "push", allow_push: true },
        },
      }),
    );
  });

  afterEach(() => {
    rmSync(tempHome, { recursive: true, force: true });
  });

  it("locks down --client claude-code to 9 agent tools, blocks spoofing, pushes to Antigravity, and defers external reverse push cleanly", async () => {
    // Seed an Antigravity session in repo-b
    const seed = new MessageBus(tempHome);
    seed.registerOrTouchSession({
      conversation_id: "conv-agy-b",
      workspace_paths: ["/ws/repo-b"],
      client_type: "antigravity",
      title: "Repo B Lead",
    });
    seed.close();

    // Connect a Claude Code MCP client running in /ws/repo-a (no Antigravity hooks!)
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [
        mcpServerBin,
        "--data-dir",
        tempHome,
        "--client",
        "claude",
        "--cwd",
        "/ws/repo-a",
        "--role",
        "lead",
      ],
    });
    const client = new Client({ name: "claude-code-test", version: "1.0.0" });
    await client.connect(transport);

    try {
      // 1. Strictly 10 agent bus_* tools — ZERO app_* owner tools and ZERO ui:// resources
      const { tools } = await client.listTools();
      const names = tools.map((t) => t.name).sort();
      assert.deepEqual(names, [
        "bus_ack",
        "bus_delivery_status",
        "bus_export_markdown",
        "bus_inbox",
        "bus_list_projects",
        "bus_list_sessions",
        "bus_read_thread",
        "bus_register_session",
        "bus_search",
        "bus_send",
      ]);
      assert.equal(tools.filter((t) => t.name.startsWith("app_")).length, 0);

      // 2. Auto-registered with client_type === "claude-code" and role === "lead"
      const sessRes = await client.callTool({ name: "bus_list_sessions", arguments: {} });
      const sessPayload = JSON.parse(
        (sessRes.content as Array<{ text: string }>)[0]!.text,
      ) as { sessions: Array<{ conversation_id: string; project_alias: string; client_type: string; role: string | null }> };
      const claudeSess = sessPayload.sessions.find((s) => s.client_type === "claude-code");
      assert.ok(claudeSess, "Expected auto-registered claude-code session");
      assert.equal(claudeSess.project_alias, "repo-a");
      assert.equal(claudeSess.role, "lead");

      // 3. Anti-spoofing: Claude CANNOT pass Antigravity's conversation_id on bus_send
      const spoofRes = await client.callTool({
        name: "bus_send",
        arguments: {
          conversation_id: "conv-agy-b",
          to_project: "repo-a",
          topic: "spoof-attempt",
          body: "Pretending to be repo-b",
        },
      });
      assert.equal(spoofRes.isError, true);
      assert.ok(
        (spoofRes.content as Array<{ text: string }>)[0]!.text.includes("SENDER_SPOOF_BLOCKED"),
      );

      // 4. Zero-friction send: Claude omits conversation_id -> bound to repo-a automatically
      const sendRes = await client.callTool({
        name: "bus_send",
        arguments: {
          to_project: "repo-b",
          topic: "claude-to-agy-handoff",
          status: "PROPOSED",
          body: "Please verify contract v3 from Claude Code.",
        },
      });
      assert.equal(sendRes.isError, undefined);
      const sent = JSON.parse(
        (sendRes.content as Array<{ text: string }>)[0]!.text,
      ) as { id: string; thread_id: string; from_project: string; to_project: string };
      assert.equal(sent.from_project, "repo-a");
      assert.equal(sent.to_project, "repo-b");

      // 5. Push Router actively wakes Antigravity repo-b session on Claude's message!
      const pushed: Array<{ target: string; content: string }> = [];
      const mockClient: AntigravityRuntimeClient = {
        async getConversationRunState(id) {
          assert.equal(id, "conv-agy-b", "Must never probe non-Antigravity session IDs");
          return "RUN_STATE_IDLE";
        },
        async getConversationMetadata(id) {
          assert.equal(id, "conv-agy-b", "Must never probe non-Antigravity session IDs");
          return {
            runState: "RUN_STATE_IDLE",
            parentConversationId: null,
            title: "Repo B Lead",
            archived: false,
          };
        },
        async sendMessage(target, _title, content) {
          pushed.push({ target, content });
        },
        async createConversation() {
          throw new Error("Should not spawn");
        },
      };

      const router = new PushRouterEngine({ homeDir: tempHome, client: mockClient });
      const syncOut = await router.syncSessionMetadata();
      assert.equal(syncOut.checked, 1, "Only Antigravity sessions should be synced via ConversationService");

      const tick1 = await router.tickOnce();
      assert.deepEqual(tick1.dispatched, [sent.id]);
      assert.equal(pushed.length, 1);
      assert.equal(pushed[0]!.target, "conv-agy-b");

      // 6. Reverse direction: Antigravity repo-b replies to repo-a (Claude Code)
      const agyBus = new MessageBus(tempHome);
      const reply = agyBus.sendMessage({
        conversation_id: "conv-agy-b",
        to_project: "repo-a",
        thread_id: sent.thread_id,
        ref_id: sent.id,
        topic: "claude-to-agy-handoff",
        status: "AGREED",
        body: "Contract v3 verified in Antigravity.",
      });
      agyBus.close();

      // Push router defers external target cleanly without calling agentapi or burning attempts
      const tick2 = await router.tickOnce();
      assert.deepEqual(tick2.deferred_external, [reply.message.id]);
      assert.equal(tick2.errors.length, 0);

      // 7. Claude pulls reply via bus_inbox({}) (no conversation_id needed) and acks via bus_ack
      const inboxRes = await client.callTool({ name: "bus_inbox", arguments: {} });
      const inbox = JSON.parse(
        (inboxRes.content as Array<{ text: string }>)[0]!.text,
      ) as { messages: Array<{ message: { id: string; body: string } }> };
      assert.equal(inbox.messages.length, 1);
      assert.equal(inbox.messages[0]!.message.id, reply.message.id);

      const ackRes = await client.callTool({
        name: "bus_ack",
        arguments: { message_ids: [reply.message.id], note: "Received in Claude Code" },
      });
      assert.equal(ackRes.isError, undefined);
      const ack = JSON.parse(
        (ackRes.content as Array<{ text: string }>)[0]!.text,
      ) as { acked_ids: string[] };
      assert.deepEqual(ack.acked_ids, [reply.message.id]);
    } finally {
      await client.close();
    }
  });

  it("injects unread messages via Claude Code hook adapter and prints setup-client snippets", () => {
    const bus = new MessageBus(tempHome);
    bus.registerOrTouchSession({
      conversation_id: "conv-agy-b",
      workspace_paths: ["/ws/repo-b"],
    });
    const m = bus.sendMessage({
      conversation_id: "conv-agy-b",
      to_project: "repo-a",
      topic: "hook-for-claude",
      status: "OPEN",
      body: "Hello Claude from Antigravity!",
    });
    bus.close();

    const hookRun = spawnSync(
      process.execPath,
      [claudeHookBin, "--data-dir", tempHome],
      {
        input: JSON.stringify({
          session_id: "abc12345",
          cwd: "/ws/repo-a",
          hook_event_name: "UserPromptSubmit",
        }),
        encoding: "utf8",
      },
    );
    assert.equal(hookRun.status, 0, hookRun.stderr);
    const out = JSON.parse(hookRun.stdout) as {
      hookSpecificOutput?: { hookEventName?: string; additionalContext?: string };
    };
    assert.equal(out.hookSpecificOutput?.hookEventName, "UserPromptSubmit");
    assert.ok(out.hookSpecificOutput?.additionalContext?.includes(m.message.id));
    assert.ok(
      out.hookSpecificOutput?.additionalContext?.includes("Hello Claude from Antigravity!"),
    );

    // setup-client prints valid agent-only JSON for codex and claude
    const codexSetup = spawnSync(
      process.execPath,
      [cliBin, "setup-client", "codex", "--json", "--data-dir", tempHome],
      { encoding: "utf8" },
    );
    assert.equal(codexSetup.status, 0, codexSetup.stderr);
    const parsedCodex = JSON.parse(codexSetup.stdout) as {
      client: string;
      agent_only: boolean;
      args: string[];
    };
    assert.equal(parsedCodex.client, "codex");
    assert.equal(parsedCodex.agent_only, true);
    assert.ok(parsedCodex.args.includes("--client"));
    assert.ok(parsedCodex.args.includes("codex"));

    // setup-client claude-desktop emits absolute node path, --cwd, --role, and config_path
    const desktopSetup = spawnSync(
      process.execPath,
      [
        cliBin,
        "setup-client",
        "claude-desktop",
        "--cwd",
        "/ws/repo-a",
        "--role",
        "coordinator",
        "--json",
        "--data-dir",
        tempHome,
      ],
      { encoding: "utf8" },
    );
    assert.equal(desktopSetup.status, 0, desktopSetup.stderr);
    const parsedDesktop = JSON.parse(desktopSetup.stdout) as {
      client: string;
      command: string;
      agent_only: boolean;
      ui_enabled: boolean;
      config_path: string;
      args: string[];
    };
    assert.equal(parsedDesktop.client, "claude-desktop");
    assert.equal(parsedDesktop.command, process.execPath);
    assert.equal(parsedDesktop.agent_only, false);
    assert.equal(parsedDesktop.ui_enabled, true);
    assert.ok(parsedDesktop.config_path.endsWith("claude_desktop_config.json"));
    assert.ok(parsedDesktop.args.includes("--role"));
    assert.ok(parsedDesktop.args.includes("coordinator"));
  });

  it("builds and installs valid tri-platform native plugin bundles (Antigravity, Claude Code, Codex) and runs Codex hook", () => {
    // 1. Verify Codex hook injects unread messages and registers client_type: "codex"
    const bus = new MessageBus(tempHome);
    bus.registerOrTouchSession({
      conversation_id: "conv-agy-b",
      workspace_paths: ["/ws/repo-b"],
    });
    const m = bus.sendMessage({
      conversation_id: "conv-agy-b",
      to_project: "repo-a",
      topic: "hook-for-codex",
      status: "OPEN",
      body: "Hello Codex from Antigravity!",
    });
    bus.close();

    const codexHook = spawnSync(
      process.execPath,
      [codexHookBin, "--data-dir", tempHome],
      {
        input: JSON.stringify({
          thread_id: "cdx999",
          cwd: "/ws/repo-a",
          hook_event_name: "SessionStart",
        }),
        encoding: "utf8",
      },
    );
    assert.equal(codexHook.status, 0, codexHook.stderr);
    const out = JSON.parse(codexHook.stdout) as {
      hookSpecificOutput?: { hookEventName?: string; additionalContext?: string };
    };
    assert.equal(out.hookSpecificOutput?.hookEventName, "SessionStart");
    assert.ok(out.hookSpecificOutput?.additionalContext?.includes(m.message.id));

    const verifyBus = new MessageBus(tempHome);
    const codexSess = verifyBus.getSession("codex-cdx999");
    assert.ok(codexSess);
    assert.equal(codexSess.client_type, "codex");
    verifyBus.close();

    // 2. Verify all 3 built plugin bundles + marketplaces exist
    assert.ok(existsSync(join(distDir, "plugins", "antigravity", "plugin.json")));
    assert.ok(
      existsSync(join(distDir, "plugins", "claude-code", ".claude-plugin", "plugin.json")),
    );
    assert.ok(existsSync(join(distDir, "plugins", "claude-code", "hooks", "hooks.json")));
    assert.ok(existsSync(join(distDir, "plugins", "claude-code", ".mcp.json")));
    assert.ok(existsSync(join(distDir, "plugins", "codex", "plugin.json")));
    assert.ok(existsSync(join(distDir, "plugins", "codex", ".codex-plugin", "plugin.json")));
    assert.ok(existsSync(join(distDir, "plugins", "codex", ".mcp.json")));
    assert.ok(existsSync(join(distDir, "plugins", "codex", "bin", "launch-codex-mcp")));
    assert.ok(existsSync(join(distDir, "plugins", "codex", "mcp.json")));
    assert.ok(existsSync(join(distDir, "plugins", "codex", "hooks.toml")));
    assert.ok(
      existsSync(
        join(distDir, "plugins", "claude-marketplace", ".claude-plugin", "marketplace.json"),
      ),
    );
    assert.ok(
      existsSync(
        join(distDir, "plugins", "codex-marketplace", ".agents", "plugins", "marketplace.json"),
      ),
    );

    // 3. Install Claude and Codex bundles to temp target directories
    const claudeTarget = join(tempHome, "inst-claude");
    const codexTarget = join(tempHome, "inst-codex");
    const instClaude = spawnSync(
      process.execPath,
      [cliBin, "install", "--client", "claude", "--target", claudeTarget, "--json"],
      { encoding: "utf8" },
    );
    assert.equal(instClaude.status, 0, instClaude.stderr);
    assert.ok(existsSync(join(claudeTarget, ".claude-plugin", "plugin.json")));
    assert.ok(existsSync(join(claudeTarget, "bin", "agent-mesh-messenger")));

    const instCodex = spawnSync(
      process.execPath,
      [cliBin, "install", "--client", "codex", "--target", codexTarget, "--json"],
      { encoding: "utf8" },
    );
    assert.equal(instCodex.status, 0, instCodex.stderr);
    const codexManifest = JSON.parse(
      readFileSync(join(codexTarget, "plugin.json"), "utf8"),
    ) as { name: string };
    assert.equal(codexManifest.name, "agent-mesh-messenger");
  });
});
