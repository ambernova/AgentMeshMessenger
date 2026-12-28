import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { BusError, MessageBus } from "../src/core/bus.js";
import {
  DEFAULT_CONFIG,
  isPathWithinPrefix,
  normalizePath,
  resolveProjectAlias,
} from "../src/core/config.js";
import type { AntigravityRuntimeClient, ConversationRunState } from "../src/router/client.js";
import { PushRouterEngine } from "../src/router/engine.js";

class MockClient implements AntigravityRuntimeClient {
  runStates = new Map<string, ConversationRunState>();
  sent: Array<{ conversationId: string; title: string; content: string }> = [];

  async getConversationRunState(conversationId: string): Promise<ConversationRunState> {
    return this.runStates.get(conversationId) ?? "NOT_FOUND";
  }

  async sendMessage(conversationId: string, title: string, content: string): Promise<void> {
    this.sent.push({ conversationId, title, content });
  }

  async createConversation(): Promise<string> {
    return "spawned-1";
  }
}

describe("Orchestration Features (#1-#5) & Windows Cross-Platform Support", () => {
  let tempHome: string;

  beforeEach(() => {
    tempHome = mkdtempSync(join(tmpdir(), "agy-msg-orch-"));
    writeFileSync(
      join(tempHome, "config.json"),
      JSON.stringify(
        {
          default_delivery_mode: "passive",
          max_hops: 4,
          projects: {
            "repo-a": {
              paths: ["/ws/repo-a"],
              delivery_mode: "push",
              allow_push: true,
              default_role: "lead",
              group: "core",
            },
            "repo-b": {
              paths: ["/ws/repo-b"],
              delivery_mode: "push",
              allow_push: true,
              default_role: "lead",
              group: "core",
            },
            "repo-empty": {
              paths: ["/ws/repo-empty"],
              delivery_mode: "passive",
              allow_push: false,
              group: "infra",
            },
            "repo-prod": {
              paths: ["/ws/repo-prod"],
              delivery_mode: "push",
              allow_push: true,
              group: "infra",
            },
          },
        },
        null,
        2,
      ),
    );
    writeFileSync(
      join(tempHome, "policy.json"),
      JSON.stringify(
        {
          max_body_bytes: 65536,
          route_policies: [
            { from: "repo-a", to: "repo-prod", action: "ask", reason: "PROD_APPROVAL_REQUIRED" },
            { from: "repo-b", to: "repo-prod", action: "deny", reason: "PROD_DENIED_FOR_B" },
            { from: "*", to: "*", action: "allow" },
          ],
        },
        null,
        2,
      ),
    );
  });

  afterEach(() => {
    rmSync(tempHome, { recursive: true, force: true });
  });

  it("Feature #1: prefers project default_role (lead) over newer scratch sessions in Push Router", async () => {
    const bus = new MessageBus(tempHome);
    bus.registerOrTouchSession({ conversation_id: "conv-a", workspace_paths: ["/ws/repo-a"] });
    // Register lead session first (older last_seen_at)
    bus.registerOrTouchSession({ conversation_id: "conv-b-lead", workspace_paths: ["/ws/repo-b"] });
    bus.updateSessionRegistration({ conversation_id: "conv-b-lead", role: "lead" });
    // Register scratch session second (newer last_seen_at!)
    bus.registerOrTouchSession({ conversation_id: "conv-b-scratch", workspace_paths: ["/ws/repo-b"] });

    const sent = bus.sendMessage({
      conversation_id: "conv-a",
      to_project: "repo-b",
      topic: "lead-routing-test",
      body: "Route to lead even though scratch is newer.",
    });
    bus.close();

    const client = new MockClient();
    client.runStates.set("conv-b-lead", "RUN_STATE_IDLE");
    client.runStates.set("conv-b-scratch", "RUN_STATE_IDLE");

    const engine = new PushRouterEngine({ homeDir: tempHome, client });
    const tick = await engine.tickOnce();
    assert.deepEqual(tick.dispatched, [sent.message.id]);
    assert.equal(client.sent[0]?.conversationId, "conv-b-lead");
  });

  it("Feature #2: bus.listProjects discovers configured empty projects, active sessions, roles, and groups", () => {
    const bus = new MessageBus(tempHome);
    bus.registerOrTouchSession({ conversation_id: "conv-a", workspace_paths: ["/ws/repo-a"] });
    bus.updateSessionRegistration({ conversation_id: "conv-a", role: "lead" });
    bus.registerOrTouchSession({ conversation_id: "conv-dyn", workspace_paths: ["/ws/unconfigured-repo"] });

    const all = bus.listProjects();
    const empty = all.find((p) => p.alias === "repo-empty");
    assert.ok(empty);
    assert.equal(empty.configured, true);
    assert.equal(empty.active_sessions_count, 0);
    assert.equal(empty.group, "infra");

    const repoA = all.find((p) => p.alias === "repo-a");
    assert.ok(repoA);
    assert.equal(repoA.default_role, "lead");
    assert.deepEqual(repoA.roles, ["lead"]);
    assert.equal(repoA.active_sessions_count, 1);

    const dyn = all.find((p) => p.alias === "unconfigured-repo");
    assert.ok(dyn);
    assert.equal(dyn.configured, false);

    const coreOnly = bus.listProjects("core");
    assert.deepEqual(coreOnly.map((p) => p.alias), ["repo-a", "repo-b"]);
    bus.close();
  });

  it("Feature #3: enforces three-state route_policies (allow / ask -> held_owner / deny -> hard block)", async () => {
    const bus = new MessageBus(tempHome);
    bus.registerOrTouchSession({ conversation_id: "conv-a", workspace_paths: ["/ws/repo-a"] });
    bus.registerOrTouchSession({ conversation_id: "conv-b", workspace_paths: ["/ws/repo-b"] });
    bus.registerOrTouchSession({ conversation_id: "conv-prod", workspace_paths: ["/ws/repo-prod"] });

    // DENY: repo-b -> repo-prod hard blocks before SQLite write
    assert.throws(
      () =>
        bus.sendMessage({
          conversation_id: "conv-b",
          to_project: "repo-prod",
          topic: "deploy",
          body: "Attempt denied route",
        }),
      (err: unknown) => err instanceof BusError && err.code === "POLICY_VIOLATION",
    );

    // ASK: repo-a -> repo-prod persists as held_owner with custom ask reason
    const askMsg = bus.sendMessage({
      conversation_id: "conv-a",
      to_project: "repo-prod",
      topic: "deploy",
      body: "Needs owner sign-off per route_policies",
    });
    assert.equal(askMsg.delivery.state, "held_owner");
    assert.equal(askMsg.delivery.hold_reason, "PROD_APPROVAL_REQUIRED");

    // ALLOW: repo-a -> repo-b delivers immediately as pending
    const allowMsg = bus.sendMessage({
      conversation_id: "conv-a",
      to_project: "repo-b",
      topic: "sync",
      body: "Allowed route",
    });
    assert.equal(allowMsg.delivery.state, "pending");
    bus.close();

    // Verify Push Router does NOT push the ask-held message until approved
    const client = new MockClient();
    client.runStates.set("conv-b", "RUN_STATE_IDLE");
    client.runStates.set("conv-prod", "RUN_STATE_IDLE");
    const engine = new PushRouterEngine({ homeDir: tempHome, client });
    const t1 = await engine.tickOnce();
    assert.deepEqual(t1.dispatched, [allowMsg.message.id]);

    // Owner approves askMsg -> now dispatches!
    const approveBus = new MessageBus(tempHome);
    approveBus.approveOwnerGate(askMsg.message.id, "owner-ui");
    approveBus.close();

    const t2 = await engine.tickOnce();
    assert.deepEqual(t2.dispatched, [askMsg.message.id]);
  });

  it("Feature #4: exposes honest delivery_status and emits non-looping notify_on_ack receipts", () => {
    const bus = new MessageBus(tempHome);
    bus.registerOrTouchSession({ conversation_id: "conv-a", workspace_paths: ["/ws/repo-a"] });
    bus.registerOrTouchSession({ conversation_id: "conv-b", workspace_paths: ["/ws/repo-b"] });

    const sent = bus.sendMessage({
      conversation_id: "conv-a",
      to_project: "repo-b",
      topic: "contract-check",
      body: "Please verify contract.",
      notify_on_ack: true,
    });
    assert.equal(sent.delivery.notify_on_ack, true);

    const statusBefore = bus.getDeliveryStatus(sent.message.id);
    assert.equal(statusBefore.delivery_state, "pending");
    assert.equal(statusBefore.notify_on_ack, true);

    const ackRes = bus.ackMessages({
      conversation_id: "conv-b",
      message_ids: [sent.message.id],
      note: "All checks green!",
    });
    assert.deepEqual(ackRes.acked_ids, [sent.message.id]);
    assert.equal(ackRes.notification_message_ids.length, 1);

    const notifId = ackRes.notification_message_ids[0]!;
    const statusAfter = bus.getDeliveryStatus(sent.message.id);
    assert.equal(statusAfter.delivery_state, "acked");
    assert.equal(statusAfter.ack_note, "All checks green!");

    const notifStatus = bus.getDeliveryStatus(notifId);
    assert.equal(notifStatus.to_project, "repo-a");
    assert.equal(notifStatus.target_conversation_id, "conv-a");
    assert.equal(notifStatus.notify_on_ack, false); // prevents infinite ack loops!
    assert.equal(notifStatus.hop_count, 0);

    // Acking the notification MUST NOT generate another notification
    const ackNotif = bus.ackMessages({
      conversation_id: "conv-a",
      message_ids: [notifId],
    });
    assert.equal(ackNotif.notification_message_ids.length, 0);
    bus.close();
  });

  it("Feature #5: holds delayed owner messages during undo window and supports cancellation before delivery", async () => {
    const bus = new MessageBus(tempHome);
    bus.registerOrTouchSession({ conversation_id: "conv-b", workspace_paths: ["/ws/repo-b"] });

    const delayedCancel = bus.sendOwnerMessage({
      to_project: "repo-b",
      topic: "oops-typo",
      body: "Cancel me during undo window",
      delivery_mode: "push",
      delay_seconds: 10,
    });
    const delayedSend = bus.sendOwnerMessage({
      to_project: "repo-b",
      topic: "good-msg",
      body: "Deliver me after undo window",
      delivery_mode: "push",
      delay_seconds: 10,
    });
    assert.ok(delayedCancel.delivery.deliver_after);

    // During undo window: hidden from agent inbox, PreInvocation, and Push Router
    assert.equal(bus.getInbox({ project: "repo-b", include_held_bodies: false }).messages.length, 0);
    assert.equal(bus.collectForHookInjection("conv-b", ["/ws/repo-b"]).deliverable_messages.length, 0);

    // Cancel the first one during the undo window
    const cancelled = bus.cancelDelayedMessage(delayedCancel.message.id, "owner-ui");
    assert.equal(cancelled.delivery.state, "acked");
    assert.ok(cancelled.delivery.cancelled_at);
    assert.equal(cancelled.delivery.hold_reason, "CANCELLED_BY_OWNER");
    bus.close();

    // Immediately: Push Router dispatches neither
    const client = new MockClient();
    client.runStates.set("conv-b", "RUN_STATE_IDLE");
    const engine = new PushRouterEngine({ homeDir: tempHome, client });
    const tNow = await engine.tickOnce();
    assert.equal(tNow.dispatched.length, 0);

    // After 15 seconds: ONLY delayedSend dispatches; delayedCancel stays cancelled!
    const futureIso = new Date(Date.now() + 15_000).toISOString();
    const tLater = await engine.tickOnce(futureIso);
    assert.deepEqual(tLater.dispatched, [delayedSend.message.id]);
    assert.equal(client.sent.length, 1);
    assert.ok(client.sent[0]?.content.includes("Deliver me after undo window"));
  });

  it("Windows support: normalizes drive paths, case-insensitive prefixes, mixed slashes, and basename fallback", () => {
    assert.equal(normalizePath("C:\\Users\\Dev\\RepoA\\"), "C:\\Users\\Dev\\RepoA");
    assert.equal(normalizePath("C:/Users/Dev/RepoA/"), "C:\\Users\\Dev\\RepoA");
    assert.equal(normalizePath("C:\\"), "C:\\");

    assert.equal(
      isPathWithinPrefix("c:\\users\\dev\\repoa\\src\\index.ts", "C:\\Users\\Dev\\RepoA"),
      true,
    );
    assert.equal(
      isPathWithinPrefix("C:\\Users\\Dev\\RepoA-Extra", "C:\\Users\\Dev\\RepoA"),
      false,
    );

    const winConfig = {
      ...DEFAULT_CONFIG,
      projects: {
        "win-app": { paths: [normalizePath("C:\\Users\\Dev\\Projects\\WinApp")] },
        "win-sub": { paths: [normalizePath("C:\\Users\\Dev\\Projects\\WinApp\\packages\\api")] },
      },
    };
    assert.equal(
      resolveProjectAlias(["c:/users/dev/projects/winapp/src"], undefined, winConfig),
      "win-app",
    );
    assert.equal(
      resolveProjectAlias(["C:\\Users\\Dev\\Projects\\WinApp\\packages\\api\\v1"], undefined, winConfig),
      "win-sub",
    );
    assert.equal(
      resolveProjectAlias(["D:\\Workspaces\\My New Tool\\"], undefined, winConfig),
      "my-new-tool",
    );
  });

  it("syncSessionMetadata hides subagent children and syncs live session titles and run states", async () => {
    const bus = new MessageBus(tempHome);
    bus.registerOrTouchSession({ conversation_id: "top-lead", workspace_paths: ["/ws/repo-a"] });
    bus.registerOrTouchSession({ conversation_id: "child-subagent", workspace_paths: ["/ws/repo-a"] });
    assert.equal(bus.listSessions().length, 2);
    bus.close();

    const metaClient: AntigravityRuntimeClient = {
      async getConversationRunState(id) {
        return id === "top-lead" ? "RUN_STATE_RUNNING" : "RUN_STATE_IDLE";
      },
      async getConversationMetadata(id) {
        if (id === "child-subagent") {
          return {
            runState: "RUN_STATE_IDLE",
            parentConversationId: "top-lead",
            title: null,
            archived: false,
          };
        }
        return {
          runState: "RUN_STATE_RUNNING",
          parentConversationId: null,
          title: "Repo A Lead Session",
          archived: false,
        };
      },
      async sendMessage() {},
      async createConversation() {
        return "spawned-1";
      },
    };

    const engine = new PushRouterEngine({ homeDir: tempHome, client: metaClient });
    const synced = await engine.syncSessionMetadata();
    assert.equal(synced.checked, 2);
    assert.equal(synced.subagents_hidden, 1);

    const verify = new MessageBus(tempHome);
    const visible = verify.listSessions();
    assert.equal(visible.length, 1);
    assert.equal(visible[0]?.conversation_id, "top-lead");
    assert.equal(visible[0]?.title, "Repo A Lead Session");
    assert.equal(visible[0]?.live_run_state, "RUN_STATE_RUNNING");
    verify.close();
  });
});
