import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { BusError, MessageBus } from "../src/core/bus.js";
import { resolveEffectiveDeliveryMode, resolveProjectAlias } from "../src/core/config.js";
import { executeAppTool } from "../src/mcp/app-dispatch.js";

describe("Core MessageBus, routing, immutability, governance & mirror", () => {
  let tempHome: string;
  let mirrorDir: string;
  let bus: MessageBus;

  beforeEach(() => {
    tempHome = mkdtempSync(join(tmpdir(), "agy-msg-core-"));
    mirrorDir = join(tempHome, "mirror");
    writeFileSync(
      join(tempHome, "config.json"),
      JSON.stringify(
        {
          default_delivery_mode: "passive",
          max_hops: 4,
          projects: {
            "repo-a": { paths: ["/workspaces/suite/repo-a"], delivery_mode: "passive" },
            "repo-b": { paths: ["/workspaces/suite/repo-b"], delivery_mode: "push", allow_push: true },
            "repo-c": { paths: ["/workspaces/suite/repo-c"], allow_push: false },
            "repo-a-sub": { paths: ["/workspaces/suite/repo-a/subpackage"] },
          },
          mirror: {
            enabled: true,
            root_dir: mirrorDir,
            default_channel: "exchange",
          },
        },
        null,
        2,
      ),
    );
    bus = new MessageBus(tempHome);
  });

  afterEach(() => {
    bus.close();
    rmSync(tempHome, { recursive: true, force: true });
  });

  it("resolves project aliases by longest prefix and falls back to basename", () => {
    const cfg = bus.getConfig();
    assert.equal(resolveProjectAlias(["/workspaces/suite/repo-a"], undefined, cfg), "repo-a");
    assert.equal(
      resolveProjectAlias(["/workspaces/suite/repo-a/subpackage/src"], undefined, cfg),
      "repo-a-sub",
    );
    assert.equal(resolveProjectAlias(["/tmp/My Cool Repo"], undefined, cfg), "my-cool-repo");

    assert.equal(resolveEffectiveDeliveryMode("auto", "repo-a", cfg), "passive");
    assert.equal(resolveEffectiveDeliveryMode("auto", "repo-b", cfg), "push");
    assert.equal(resolveEffectiveDeliveryMode("push", "repo-c", cfg), "passive");
  });

  it("prevents sender spoofing and enforces database-level message immutability", () => {
    assert.throws(
      () =>
        bus.sendMessage({
          conversation_id: "unregistered-conv",
          to_project: "repo-b",
          topic: "test",
          body: "hello",
        }),
      (err: unknown) => err instanceof BusError && err.code === "UNKNOWN_SESSION",
    );

    bus.registerOrTouchSession({
      conversation_id: "conv-a1",
      workspace_paths: ["/workspaces/suite/repo-a"],
    });

    const sent = bus.sendMessage({
      conversation_id: "conv-a1",
      to_project: "repo-b",
      topic: "schema-sync",
      body: "Please update contract v2.",
    });

    assert.equal(sent.message.id, "MSG-0001");
    assert.equal(sent.message.from_project, "repo-a");
    assert.equal(sent.delivery.state, "pending");
    assert.equal(sent.delivery.effective_mode, "push"); // repo-b opted into push

    // Verify SQLite triggers block UPDATE and DELETE on messages
    assert.throws(() => {
      bus.db.prepare("UPDATE messages SET body = 'tampered' WHERE id = ?").run("MSG-0001");
    }, /immutable/i);

    assert.throws(() => {
      bus.db.prepare("DELETE FROM messages WHERE id = ?").run("MSG-0001");
    }, /append-only/i);
  });

  it("supports project-wide passive inbox across multiple sessions until first ack", () => {
    bus.registerOrTouchSession({
      conversation_id: "conv-a1",
      workspace_paths: ["/workspaces/suite/repo-a"],
    });
    bus.registerOrTouchSession({
      conversation_id: "conv-b1",
      workspace_paths: ["/workspaces/suite/repo-b"],
    });
    bus.registerOrTouchSession({
      conversation_id: "conv-b2",
      workspace_paths: ["/workspaces/suite/repo-b"],
    });

    const sent = bus.sendMessage({
      conversation_id: "conv-a1",
      to_project: "repo-b",
      topic: "handoff",
      body: "Ready for integration tests.",
    });

    // Both B1 and B2 get injected once while unacked
    const b1First = bus.collectForHookInjection("conv-b1", ["/workspaces/suite/repo-b"]);
    assert.equal(b1First.deliverable_messages.length, 1);
    assert.equal(b1First.deliverable_messages[0]?.message.id, sent.message.id);

    // B1 does NOT get re-injected on next turn
    const b1Second = bus.collectForHookInjection("conv-b1", ["/workspaces/suite/repo-b"]);
    assert.equal(b1Second.deliverable_messages.length, 0);

    // B2 still sees it while unacked
    const b2First = bus.collectForHookInjection("conv-b2", ["/workspaces/suite/repo-b"]);
    assert.equal(b2First.deliverable_messages.length, 1);

    // B1 acks -> inbox is now empty for project
    const ack = bus.ackMessages({
      conversation_id: "conv-b1",
      message_ids: [sent.message.id],
      note: "Handled in PR #12",
    });
    assert.deepEqual(ack.acked_ids, [sent.message.id]);

    const inboxAfterAck = bus.getInbox({ project: "repo-b", unread_only: true });
    assert.equal(inboxAfterAck.messages.length, 0);
  });

  it("enforces NEEDS-OWNER hold, server-side hop_count limit, and owner CLI approval reset", () => {
    bus.registerOrTouchSession({
      conversation_id: "conv-a1",
      workspace_paths: ["/workspaces/suite/repo-a"],
    });
    bus.registerOrTouchSession({
      conversation_id: "conv-b1",
      workspace_paths: ["/workspaces/suite/repo-b"],
    });

    // 1. NEEDS-OWNER message is held and hidden from target agent
    const needsOwner = bus.sendMessage({
      conversation_id: "conv-a1",
      to_project: "repo-b",
      topic: "breaking-change",
      status: "NEEDS-OWNER",
      body: "Secret unapproved migration plan.",
    });
    assert.equal(needsOwner.delivery.state, "held_owner");
    assert.equal(needsOwner.delivery.hold_reason, "NEEDS_OWNER_STATUS");

    const agentInbox = bus.getInbox({
      conversation_id: "conv-b1",
      include_held: true,
      include_held_bodies: false,
    });
    assert.equal(agentInbox.messages.length, 0);
    assert.equal(agentInbox.held_count, 1);

    const agentThread = bus.readThread({
      thread_or_msg_id: needsOwner.message.id,
      caller_conversation_id: "conv-b1",
      is_owner: false,
    });
    assert.equal(agentThread.messages[0]?.redacted_held, true);
    assert.ok(!agentThread.messages[0]?.message.body.includes("Secret unapproved"));

    // Target agent cannot ack held_owner
    const ackAttempt = bus.ackMessages({
      conversation_id: "conv-b1",
      message_ids: [needsOwner.message.id],
    });
    assert.deepEqual(ackAttempt.held_ids, [needsOwner.message.id]);
    assert.deepEqual(ackAttempt.acked_ids, []);

    // Owner approves -> transitions to pending and becomes deliverable
    const approved = bus.approveOwnerGate(needsOwner.message.id, "owner-test");
    assert.equal(approved.delivery.state, "pending");
    assert.equal(approved.thread.hop_count, 0);

    const afterApproval = bus.collectForHookInjection("conv-b1", ["/workspaces/suite/repo-b"]);
    assert.equal(afterApproval.deliverable_messages.length, 1);
    assert.equal(afterApproval.deliverable_messages[0]?.message.id, needsOwner.message.id);

    // 2. Automated thread hop_count limit (max_hops = 4): hops 0, 1, 2, 3 pass; hop 4 holds
    const m0 = bus.sendMessage({
      conversation_id: "conv-a1",
      to_project: "repo-b",
      topic: "ping-pong",
      body: "hop 0",
    });
    assert.equal(m0.message.hop_count, 0);
    assert.equal(m0.delivery.state, "pending");

    let lastId = m0.message.id;
    for (let expectedHop = 1; expectedHop <= 3; expectedHop++) {
      const reply = bus.sendMessage({
        conversation_id: expectedHop % 2 === 1 ? "conv-b1" : "conv-a1",
        to_project: expectedHop % 2 === 1 ? "repo-a" : "repo-b",
        topic: "ping-pong",
        ref_id: lastId,
        body: `hop ${expectedHop}`,
      });
      assert.equal(reply.message.hop_count, expectedHop);
      assert.equal(reply.delivery.state, "pending");
      lastId = reply.message.id;
    }

    const hop4 = bus.sendMessage({
      conversation_id: "conv-a1",
      to_project: "repo-b",
      topic: "ping-pong",
      ref_id: lastId,
      body: "hop 4 should hold",
    });
    assert.equal(hop4.message.hop_count, 4);
    assert.equal(hop4.delivery.state, "held_owner");
    assert.equal(hop4.delivery.hold_reason, "MAX_HOPS_EXCEEDED");

    // Approving resets hop_count to 0
    const resetRes = bus.approveOwnerGate(hop4.message.id, "owner-test");
    assert.equal(resetRes.delivery.state, "pending");
    assert.equal(resetRes.thread.hop_count, 0);
  });

  it("writes append-only Markdown mirror files without overwriting collisions", () => {
    bus.registerOrTouchSession({
      conversation_id: "conv-a1",
      workspace_paths: ["/workspaces/suite/repo-a"],
    });

    const first = bus.sendMessage({
      conversation_id: "conv-a1",
      to_project: "repo-b",
      topic: "same-topic",
      body: "First memo body",
    });
    const second = bus.sendMessage({
      conversation_id: "conv-a1",
      to_project: "repo-b",
      topic: "same-topic",
      body: "Second memo body",
    });

    assert.ok(first.mirror_path);
    assert.ok(second.mirror_path);
    assert.notEqual(first.mirror_path, second.mirror_path);
    assert.ok(first.mirror_path.includes("-01-repo-a-to-repo-b-same-topic.md"));
    assert.ok(second.mirror_path.includes("-02-repo-a-to-repo-b-same-topic.md"));

    const firstContent = readFileSync(first.mirror_path, "utf8");
    const secondContent = readFileSync(second.mirror_path, "utf8");
    assert.ok(firstContent.includes("First memo body"));
    assert.ok(secondContent.includes("Second memo body"));
  });

  it("implicitly acks prior received messages on reply without swallowing unseen concurrent mail, and supports owner markThreadRead", () => {
    bus.registerOrTouchSession({
      conversation_id: "conv-a1",
      workspace_paths: ["/workspaces/suite/repo-a"],
    });
    bus.registerOrTouchSession({
      conversation_id: "conv-b1",
      workspace_paths: ["/workspaces/suite/repo-b"],
    });

    const m1 = bus.sendMessage({
      conversation_id: "conv-a1",
      to_project: "repo-b",
      to_conversation_id: "conv-b1",
      topic: "multi-turn-ack",
      body: "First request",
    });
    const m2 = bus.sendMessage({
      conversation_id: "conv-a1",
      to_project: "repo-b",
      to_conversation_id: "conv-b1",
      thread_id: m1.message.thread_id,
      ref_id: m1.message.id,
      topic: "multi-turn-ack",
      body: "Second follow-up (injected)",
    });
    // Inject m1 & m2 into conv-b1
    bus.collectForHookInjection("conv-b1", ["/workspaces/suite/repo-b"]);

    // Brand-new concurrent message arrives AFTER conv-b1 started replying (NOT injected yet)
    const m3Unseen = bus.sendMessage({
      conversation_id: "conv-a1",
      to_project: "repo-b",
      to_conversation_id: "conv-b1",
      thread_id: m1.message.thread_id,
      ref_id: m1.message.id,
      topic: "multi-turn-ack",
      body: "Third concurrent message not yet seen by B",
    });

    // conv-b1 replies referencing m1 -> m1 & m2 (received) are implicitly acked, while m3Unseen stays pending!
    const reply = bus.sendMessage({
      conversation_id: "conv-b1",
      to_project: "repo-a",
      to_conversation_id: "conv-a1",
      ref_id: m1.message.id,
      topic: "multi-turn-ack",
      status: "AGREED",
      body: "Done!",
    });

    const st1 = bus.getDeliveryStatus(m1.message.id);
    const st2 = bus.getDeliveryStatus(m2.message.id);
    const st3 = bus.getDeliveryStatus(m3Unseen.message.id);
    assert.equal(st1.delivery_state, "acked");
    assert.equal(st1.ack_note, `Implicitly acknowledged by reply ${reply.message.id}`);
    assert.equal(st2.delivery_state, "acked");
    assert.equal(st3.delivery_state, "pending");

    // Owner markThreadRead clears remaining non-held unread messages silently (m3Unseen + reply)
    // while leaving any held_owner message untouched
    const held = bus.sendMessage({
      conversation_id: "conv-a1",
      to_project: "repo-b",
      thread_id: m1.message.thread_id,
      topic: "multi-turn-ack",
      status: "NEEDS-OWNER",
      body: "Needs owner approval",
    });
    const marked = bus.markThreadRead(m1.message.thread_id, "owner-ui");
    assert.equal(marked.marked_read_count, 2);
    assert.equal(marked.remaining_held_count, 1);
    assert.equal(bus.getDeliveryStatus(m3Unseen.message.id).delivery_state, "acked");
    assert.equal(bus.getDeliveryStatus(held.message.id).delivery_state, "held_owner");

    // Trailing notify_on_ack receipt on a CLOSED thread preserves CLOSED status
    const openNotify = bus.sendMessage({
      conversation_id: "conv-a1",
      to_project: "repo-b",
      to_conversation_id: "conv-b1",
      topic: "close-preserves-status",
      body: "Please close this thread.",
      notify_on_ack: true,
    });
    bus.sendMessage({
      conversation_id: "conv-b1",
      to_project: "repo-a",
      to_conversation_id: "conv-a1",
      ref_id: openNotify.message.id,
      topic: "close-preserves-status",
      status: "CLOSED",
      body: "Closing now.",
    });
    // Explicitly send another notify_on_ack message on a fresh closed thread where ack happens after CLOSED
    const req2 = bus.sendMessage({
      conversation_id: "conv-a1",
      to_project: "repo-b",
      to_conversation_id: "conv-b1",
      topic: "close-then-ack",
      body: "Close then ack.",
      notify_on_ack: true,
    });
    bus.sendMessage({
      conversation_id: "conv-b1",
      to_project: "repo-a",
      to_conversation_id: "conv-a1",
      thread_id: req2.message.thread_id,
      topic: "close-then-ack",
      status: "CLOSED",
      body: "Done and closed.",
    });
    const ackAfterClose = bus.ackMessages({
      conversation_id: "conv-b1",
      message_ids: [req2.message.id],
    });
    assert.equal(ackAfterClose.notification_message_ids.length, 1);
    const closedThreadSummary = bus
      .listThreadSummaries(200)
      .find((t) => t.thread_id === req2.message.thread_id);
    assert.equal(closedThreadSummary?.latest_status, "CLOSED");
  });

  it("supports sliding hop burst window, quiet-gap decay, per-thread +20 extend, and per-project max_hops overrides", async () => {
    bus.registerOrTouchSession({
      conversation_id: "conv-a1",
      workspace_paths: ["/workspaces/suite/repo-a"],
    });
    bus.registerOrTouchSession({
      conversation_id: "conv-b1",
      workspace_paths: ["/workspaces/suite/repo-b"],
    });
    bus.registerOrTouchSession({
      conversation_id: "conv-c1",
      workspace_paths: ["/workspaces/suite/repo-c"],
    });

    // 1. Sliding burst window (default hop_window_minutes = 10, max_hops = 4):
    // Send 4 messages at T0..T0+3s, then simulate a 15-minute quiet gap before the next reply
    const t0 = Date.now() - 20 * 60_000;
    const at = (offsetSec: number) => new Date(t0 + offsetSec * 1000).toISOString();

    const m0 = bus.sendMessage({
      conversation_id: "conv-a1",
      to_project: "repo-b",
      topic: "sliding-window-test",
      body: "Initial",
      now_iso: at(0),
    });
    const m1 = bus.sendMessage({
      conversation_id: "conv-b1",
      to_project: "repo-a",
      ref_id: m0.message.id,
      topic: "sliding-window-test",
      body: "Hop 1",
      now_iso: at(1),
    });
    const m2 = bus.sendMessage({
      conversation_id: "conv-a1",
      to_project: "repo-b",
      ref_id: m1.message.id,
      topic: "sliding-window-test",
      body: "Hop 2",
      now_iso: at(2),
    });
    const m3 = bus.sendMessage({
      conversation_id: "conv-b1",
      to_project: "repo-a",
      ref_id: m2.message.id,
      topic: "sliding-window-test",
      body: "Hop 3",
      now_iso: at(3),
    });
    assert.equal(m3.message.hop_count, 3);
    assert.equal(m3.delivery.state, "pending");

    // Next reply 15 minutes later (outside hop_window_minutes = 10) decays back to hop 1 (NOT held!)
    // AND still implicitly acks m3
    const m4AfterGap = bus.sendMessage({
      conversation_id: "conv-a1",
      to_project: "repo-b",
      ref_id: m3.message.id,
      topic: "sliding-window-test",
      body: "Resuming after 15m of real coding",
      now_iso: at(15 * 60 + 5),
    });
    assert.equal(m4AfterGap.message.hop_count, 1);
    assert.equal(m4AfterGap.delivery.state, "pending");
    assert.equal(bus.getDeliveryStatus(m3.message.id).delivery_state, "acked");

    // Now fire a rapid burst inside the window -> trips MAX_HOPS_EXCEEDED on hop 4
    const b2 = bus.sendMessage({
      conversation_id: "conv-b1",
      to_project: "repo-a",
      ref_id: m4AfterGap.message.id,
      topic: "sliding-window-test",
      body: "Burst 2",
      now_iso: at(15 * 60 + 10),
    });
    const b3 = bus.sendMessage({
      conversation_id: "conv-a1",
      to_project: "repo-b",
      ref_id: b2.message.id,
      topic: "sliding-window-test",
      body: "Burst 3",
      now_iso: at(15 * 60 + 15),
    });
    const b4Held = bus.sendMessage({
      conversation_id: "conv-b1",
      to_project: "repo-a",
      ref_id: b3.message.id,
      topic: "sliding-window-test",
      body: "Burst 4 -> held",
      now_iso: at(15 * 60 + 20),
    });
    assert.equal(b4Held.message.hop_count, 4);
    assert.equal(b4Held.delivery.state, "held_owner");
    assert.equal(b4Held.delivery.hold_reason, "MAX_HOPS_EXCEEDED");

    // 2. Approve & +20 Hops via app_approve_owner_gate raises thread max_hops from 4 -> 24 and resets hop_count
    const approved = (await executeAppTool(tempHome, "app_approve_owner_gate", {
      message_id: b4Held.message.id,
      extend_max_hops: 20,
    })) as { thread: { hop_count: number; max_hops: number }; delivery: { state: string } };
    assert.equal(approved.delivery.state, "pending");
    assert.equal(approved.thread.hop_count, 0);
    assert.equal(approved.thread.max_hops, 24);

    // Direct per-thread cap update via app_set_thread_max_hops leaves global max_hops (4) untouched
    const threadRaised = (await executeAppTool(tempHome, "app_set_thread_max_hops", {
      thread_id: m0.message.thread_id,
      max_hops: 35,
    })) as { thread: { max_hops: number } };
    assert.equal(threadRaised.thread.max_hops, 35);
    assert.equal(bus.getConfig().max_hops, 4);

    // 3. Per-project max_hops override (repo-b = 25) applies to new & active threads involving repo-b,
    // while leaving unrelated projects (repo-a <-> repo-c) at global default (4)
    const projRes = (await executeAppTool(tempHome, "app_set_external_push_config", {
      project_alias: "repo-b",
      max_hops: 25,
      apply_max_hops_to_active_threads: true,
    })) as { projects: Record<string, { max_hops?: number }>; updated_active_threads: number };
    assert.equal(projRes.projects["repo-b"]?.max_hops, 25);
    assert.ok(projRes.updated_active_threads >= 1);

    const newRepoBThread = bus.sendMessage({
      conversation_id: "conv-a1",
      to_project: "repo-b",
      topic: "repo-b-override",
      body: "Should inherit repo-b max_hops = 25",
    });
    assert.equal(bus.getThread(newRepoBThread.message.thread_id)?.max_hops, 25);

    const unrelatedThread = bus.sendMessage({
      conversation_id: "conv-a1",
      to_project: "repo-c",
      topic: "global-default-thread",
      body: "Should inherit global max_hops = 4",
    });
    assert.equal(bus.getThread(unrelatedThread.message.thread_id)?.max_hops, 4);

    // 4. Setting hop_window_minutes = 0 restores classic total counter (no quiet-gap decay)
    await executeAppTool(tempHome, "app_update_bus_config", {
      hop_window_minutes: 0,
    });
    assert.equal(bus.getConfig().hop_window_minutes, 0);
    const c1 = bus.sendMessage({
      conversation_id: "conv-c1",
      to_project: "repo-a",
      ref_id: unrelatedThread.message.id,
      topic: "global-default-thread",
      body: "c1",
      now_iso: at(0),
    });
    const c2 = bus.sendMessage({
      conversation_id: "conv-a1",
      to_project: "repo-c",
      ref_id: c1.message.id,
      topic: "global-default-thread",
      body: "c2",
      now_iso: at(1),
    });
    const c3 = bus.sendMessage({
      conversation_id: "conv-c1",
      to_project: "repo-a",
      ref_id: c2.message.id,
      topic: "global-default-thread",
      body: "c3",
      now_iso: at(2),
    });
    const c4Held = bus.sendMessage({
      conversation_id: "conv-a1",
      to_project: "repo-c",
      ref_id: c3.message.id,
      topic: "global-default-thread",
      body: "c4 -> held even after gap when hop_window_minutes=0",
      now_iso: at(19 * 60),
    });
    assert.equal(c4Held.delivery.state, "held_owner");
    assert.equal(c4Held.delivery.hold_reason, "MAX_HOPS_EXCEEDED");
  });
});
