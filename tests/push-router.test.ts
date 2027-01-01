import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { MessageBus } from "../src/core/bus.js";
import type { AntigravityRuntimeClient, ConversationRunState } from "../src/router/client.js";
import { PushRouterEngine } from "../src/router/engine.js";

class MockRuntimeClient implements AntigravityRuntimeClient {
  runStates = new Map<string, ConversationRunState>();
  sent: Array<{ conversationId: string; title: string; content: string; asUser?: boolean }> = [];
  spawned: Array<{ projectId: string; title: string; prompt: string; model?: string; id: string }> = [];
  failNextSend: Error | null = null;

  async getConversationRunState(conversationId: string): Promise<ConversationRunState> {
    return this.runStates.get(conversationId) ?? "NOT_FOUND";
  }

  async sendMessage(
    conversationId: string,
    title: string,
    content: string,
    options?: { asUser?: boolean },
  ): Promise<void> {
    if (this.failNextSend) {
      const err = this.failNextSend;
      this.failNextSend = null;
      throw err;
    }
    this.sent.push({ conversationId, title, content, asUser: options?.asUser });
  }

  async createConversation(
    projectId: string,
    title: string,
    prompt: string,
    model?: string,
  ): Promise<string> {
    const id = `spawned-${this.spawned.length + 1}`;
    this.spawned.push({ projectId, title, prompt, model, id });
    this.runStates.set(id, "RUN_STATE_RUNNING");
    return id;
  }
}

describe("Phase 2 Active Push Sidecar Router", () => {
  let tempHome: string;

  beforeEach(() => {
    tempHome = mkdtempSync(join(tmpdir(), "agy-msg-router-"));
    writeFileSync(
      join(tempHome, "config.json"),
      JSON.stringify(
        {
          default_delivery_mode: "passive",
          max_hops: 3,
          projects: {
            "repo-a": { paths: ["/ws/repo-a"], delivery_mode: "push", allow_push: true },
            "repo-b": { paths: ["/ws/repo-b"], delivery_mode: "push", allow_push: true },
            "repo-spawn": {
              paths: ["/ws/repo-spawn"],
              delivery_mode: "push",
              allow_push: true,
              allow_spawn_conversation: true,
              project_id: "proj-spawn-uuid",
            },
          },
          router: {
            poll_interval_ms: 500,
            backoff_seconds: [5, 15, 30],
            max_attempts: 2,
            as_user: false,
            spawn_model: "flash",
          },
        },
        null,
        2,
      ),
    );
  });

  afterEach(() => {
    rmSync(tempHome, { recursive: true, force: true });
  });

  it("wakes an idle target session once, suppresses PreInvocation double-injection, and is idempotent across restarts", async () => {
    const bus = new MessageBus(tempHome);
    bus.registerOrTouchSession({ conversation_id: "conv-a", workspace_paths: ["/ws/repo-a"] });
    bus.registerOrTouchSession({ conversation_id: "conv-b", workspace_paths: ["/ws/repo-b"] });
    const sent = bus.sendMessage({
      conversation_id: "conv-a",
      to_project: "repo-b",
      topic: "wake-test",
      body: "Please review PR #42.",
    });
    assert.equal(sent.delivery.effective_mode, "push");
    bus.close();

    const client = new MockRuntimeClient();
    client.runStates.set("conv-b", "RUN_STATE_IDLE");

    const engine1 = new PushRouterEngine({ homeDir: tempHome, client });
    const tick1 = await engine1.tickOnce();
    assert.deepEqual(tick1.dispatched, [sent.message.id]);
    assert.equal(client.sent.length, 1);
    assert.equal(client.sent[0]?.conversationId, "conv-b");
    assert.ok(client.sent[0]?.content.includes("Please review PR #42."));
    assert.ok(client.sent[0]?.content.includes("bus_ack"));

    // Simulate sidecar restart -> second engine must NOT re-dispatch!
    const engine2 = new PushRouterEngine({ homeDir: tempHome, client });
    const tick2 = await engine2.tickOnce();
    assert.equal(tick2.checked, 0);
    assert.equal(tick2.dispatched.length, 0);
    assert.equal(client.sent.length, 1);

    // PreInvocation on woken conv-b must NOT double-inject the same message
    const verifyBus = new MessageBus(tempHome);
    const hookRes = verifyBus.collectForHookInjection("conv-b", ["/ws/repo-b"]);
    assert.equal(hookRes.deliverable_messages.length, 0);
    verifyBus.close();
  });

  it("defers when target session is RUN_STATE_RUNNING and dispatches once idle", async () => {
    const bus = new MessageBus(tempHome);
    bus.registerOrTouchSession({ conversation_id: "conv-a", workspace_paths: ["/ws/repo-a"] });
    bus.registerOrTouchSession({ conversation_id: "conv-b", workspace_paths: ["/ws/repo-b"] });
    const sent = bus.sendMessage({
      conversation_id: "conv-a",
      to_project: "repo-b",
      topic: "busy-check",
      body: "Wait until idle.",
    });
    bus.close();

    const client = new MockRuntimeClient();
    client.runStates.set("conv-b", "RUN_STATE_RUNNING");
    const engine = new PushRouterEngine({ homeDir: tempHome, client });

    const tBusy = await engine.tickOnce();
    assert.deepEqual(tBusy.deferred_busy, [sent.message.id]);
    assert.equal(client.sent.length, 0);

    // Immediate tick before backoff window expires should skip
    const tEarly = await engine.tickOnce();
    assert.equal(tEarly.checked, 0);

    // Once target is idle and backoff window elapsed -> dispatches cleanly
    client.runStates.set("conv-b", "RUN_STATE_IDLE");
    const futureIso = new Date(Date.now() + 10_000).toISOString();
    const tIdle = await engine.tickOnce(futureIso);
    assert.deepEqual(tIdle.dispatched, [sent.message.id]);
    assert.equal(client.sent.length, 1);
  });

  it("never pushes NEEDS-OWNER or max_hops held messages until owner approves", async () => {
    const bus = new MessageBus(tempHome);
    bus.registerOrTouchSession({ conversation_id: "conv-a", workspace_paths: ["/ws/repo-a"] });
    bus.registerOrTouchSession({ conversation_id: "conv-b", workspace_paths: ["/ws/repo-b"] });

    const heldOwner = bus.sendMessage({
      conversation_id: "conv-a",
      to_project: "repo-b",
      topic: "approval-gate",
      status: "NEEDS-OWNER",
      body: "Requires owner approval.",
    });
    assert.equal(heldOwner.delivery.state, "held_owner");

    // Exhaust max_hops = 3 (hops 0, 1, 2 allowed; hop 3 held)
    const m0 = bus.sendMessage({ conversation_id: "conv-a", to_project: "repo-b", topic: "loop", body: "0" });
    const m1 = bus.sendMessage({ conversation_id: "conv-b", to_project: "repo-a", topic: "loop", ref_id: m0.message.id, body: "1" });
    const m2 = bus.sendMessage({ conversation_id: "conv-a", to_project: "repo-b", topic: "loop", ref_id: m1.message.id, body: "2" });
    const m3 = bus.sendMessage({ conversation_id: "conv-b", to_project: "repo-a", topic: "loop", ref_id: m2.message.id, body: "3" });
    assert.equal(m3.delivery.state, "held_owner");
    assert.equal(m3.delivery.hold_reason, "MAX_HOPS_EXCEEDED");

    // Ack m0/m1/m2 by their respective recipients so only held items exist
    bus.ackMessages({ conversation_id: "conv-b", message_ids: [m0.message.id, m2.message.id] });
    bus.ackMessages({ conversation_id: "conv-a", message_ids: [m1.message.id] });
    bus.close();

    const client = new MockRuntimeClient();
    client.runStates.set("conv-a", "RUN_STATE_IDLE");
    client.runStates.set("conv-b", "RUN_STATE_IDLE");
    const engine = new PushRouterEngine({ homeDir: tempHome, client });

    const tickHeld = await engine.tickOnce();
    assert.equal(tickHeld.dispatched.length, 0);
    assert.equal(client.sent.length, 0);

    // Owner approves NEEDS-OWNER -> now dispatches!
    const approveBus = new MessageBus(tempHome);
    approveBus.approveOwnerGate(heldOwner.message.id, "owner-test");
    approveBus.close();

    const tickAfterApprove = await engine.tickOnce();
    assert.deepEqual(tickAfterApprove.dispatched, [heldOwner.message.id]);
    assert.equal(client.sent.length, 1);
  });

  it("handles missing sessions (defer vs opt-in spawn) and stale NOT_FOUND fallback", async () => {
    const bus = new MessageBus(tempHome);
    bus.registerOrTouchSession({ conversation_id: "conv-a", workspace_paths: ["/ws/repo-a"] });
    // Two sessions in repo-b: newer one is stale (NOT_FOUND), older one is live IDLE
    bus.registerOrTouchSession({ conversation_id: "conv-b-live", workspace_paths: ["/ws/repo-b"] });
    bus.registerOrTouchSession({ conversation_id: "conv-b-stale", workspace_paths: ["/ws/repo-b"] });

    const fallbackMsg = bus.sendMessage({
      conversation_id: "conv-a",
      to_project: "repo-b",
      topic: "fallback",
      body: "Find live session.",
    });

    const spawnMsg = bus.sendMessage({
      conversation_id: "conv-a",
      to_project: "repo-spawn",
      topic: "spawn-me",
      body: "Bootstrap repo-spawn session.",
    });
    bus.close();

    const client = new MockRuntimeClient();
    client.runStates.set("conv-b-stale", "NOT_FOUND");
    client.runStates.set("conv-b-live", "RUN_STATE_IDLE");

    const engine = new PushRouterEngine({ homeDir: tempHome, client });
    const tick = await engine.tickOnce();
    assert.deepEqual(tick.dispatched.sort(), [fallbackMsg.message.id, spawnMsg.message.id].sort());
    assert.equal(client.sent.length, 1);
    assert.equal(client.sent[0]?.conversationId, "conv-b-live");
    assert.equal(client.spawned.length, 1);
    assert.equal(client.spawned[0]?.projectId, "proj-spawn-uuid");
  });

  it("installs sidecar manifest and executable router via CLI install-sidecar", () => {
    const sidecarTarget = join(tempHome, "sidecars", "agy-messenger-router");
    const cliBin = resolve(process.cwd(), "dist", "cli.mjs");
    const proc = spawnSync(
      process.execPath,
      [cliBin, "install-sidecar", "--target", sidecarTarget, "--data-dir", tempHome, "--json"],
      { encoding: "utf8" },
    );
    assert.equal(proc.status, 0, proc.stderr);
    assert.ok(existsSync(join(sidecarTarget, "router.mjs")));
    const manifest = JSON.parse(readFileSync(join(sidecarTarget, "sidecar.json"), "utf8")) as {
      command: string;
      args: string[];
      restart_policy: string;
      sandbox: { read_write_paths: string[] };
    };
    assert.equal(manifest.command, "node");
    assert.equal(manifest.args[0], join(sidecarTarget, "router.mjs"));
    assert.equal(manifest.restart_policy, "always");
    assert.deepEqual(manifest.sandbox.read_write_paths, [tempHome]);
  });
});
