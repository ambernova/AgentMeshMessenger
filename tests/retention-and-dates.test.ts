import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { BusError, MessageBus } from "../src/core/bus.js";

describe("Retention (Archive -> Purge), Storage Stats & Date Filtering", () => {
  let tempHome: string;
  let bus: MessageBus;

  beforeEach(() => {
    tempHome = mkdtempSync(join(tmpdir(), "agy-msg-ret-"));
    writeFileSync(
      join(tempHome, "config.json"),
      JSON.stringify({
        projects: {
          "repo-a": { paths: ["/ws/repo-a"] },
          "repo-b": { paths: ["/ws/repo-b"] },
        },
        retention: {
          archive_after_days: 30,
          purge_after_days: 90,
          auto_run_in_router: true,
          export_markdown_before_purge: true,
          prune_stale_sessions_after_days: 14,
        },
      }),
    );
    bus = new MessageBus(tempHome);
    bus.registerOrTouchSession({ conversation_id: "conv-a", workspace_paths: ["/ws/repo-a"] });
    bus.registerOrTouchSession({ conversation_id: "conv-b", workspace_paths: ["/ws/repo-b"] });
  });

  afterEach(() => {
    bus.close();
    rmSync(tempHome, { recursive: true, force: true });
  });

  it("filters inbox and threads by ISO date range (since / until)", () => {
    const m1 = bus.sendMessage({
      conversation_id: "conv-a",
      to_project: "repo-b",
      topic: "old-msg",
      body: "from last month",
    });
    const m2 = bus.sendMessage({
      conversation_id: "conv-a",
      to_project: "repo-b",
      topic: "today-msg",
      body: "from today",
    });

    // Backdate m1's thread/message timestamps (using retention_purge_guard is NOT needed for threads,
    // and we only filter threads by updated_at here; test inbox since/until with exact boundary)
    bus.db
      .prepare("UPDATE threads SET updated_at = ? WHERE thread_id = ?")
      .run("2026-01-10T00:00:00.000Z", m1.message.thread_id);
    bus.db
      .prepare("UPDATE threads SET updated_at = ? WHERE thread_id = ?")
      .run("2026-12-28T09:00:00.000Z", m2.message.thread_id);

    const decOnly = bus.listThreadSummaries(50, {
      since: "2026-12-01T00:00:00.000Z",
      until: "2026-12-31T23:59:59.999Z",
    });
    assert.deepEqual(
      decOnly.map((t) => t.thread_id),
      [m2.message.thread_id],
    );

    const janOnly = bus.listThreadSummaries(50, {
      since: "2026-01-01T00:00:00.000Z",
      until: "2026-01-31T23:59:59.999Z",
    });
    assert.deepEqual(
      janOnly.map((t) => t.thread_id),
      [m1.message.thread_id],
    );
  });

  it("archives only fully-acked old threads, protects pending/held threads, and unarchives on reply", () => {
    const doneMsg = bus.sendMessage({
      conversation_id: "conv-a",
      to_project: "repo-b",
      topic: "completed",
      body: "All done",
    });
    bus.ackMessages({ conversation_id: "conv-b", message_ids: [doneMsg.message.id] });

    const pendingMsg = bus.sendMessage({
      conversation_id: "conv-a",
      to_project: "repo-b",
      topic: "still-open",
      body: "Unacked pending",
    });

    const heldMsg = bus.sendMessage({
      conversation_id: "conv-a",
      to_project: "repo-b",
      topic: "held-gate",
      status: "NEEDS-OWNER",
      body: "Awaiting owner",
    });

    // Manual archive MUST reject thread with held_owner messages
    assert.throws(
      () => bus.archiveThread(heldMsg.message.thread_id),
      (err: unknown) => err instanceof BusError && err.code === "THREAD_HAS_HELD_MESSAGES",
    );

    // Backdate all 3 threads to 45 days ago
    const oldTs = "2026-11-01T00:00:00.000Z";
    for (const tid of [
      doneMsg.message.thread_id,
      pendingMsg.message.thread_id,
      heldMsg.message.thread_id,
    ]) {
      bus.db.prepare("UPDATE threads SET updated_at = ? WHERE thread_id = ?").run(oldTs, tid);
    }

    const nowIso = "2026-12-28T00:00:00.000Z";
    const dry = bus.runRetentionMaintenance({ dry_run: true, now_iso: nowIso });
    assert.deepEqual(dry.archived_thread_ids, [doneMsg.message.thread_id]);
    assert.equal(bus.listThreadSummaries(50, { onlyArchived: true }).length, 0);

    const exec = bus.runRetentionMaintenance({ dry_run: false, now_iso: nowIso });
    assert.deepEqual(exec.archived_thread_ids, [doneMsg.message.thread_id]);
    assert.equal(bus.listThreadSummaries(50, { onlyArchived: true }).length, 1);
    assert.equal(bus.listThreadSummaries(50, { includeArchived: false }).length, 2);

    // Posting a reply to the archived thread automatically unarchives it
    bus.sendMessage({
      conversation_id: "conv-b",
      to_project: "repo-a",
      topic: "completed",
      ref_id: doneMsg.message.id,
      body: "Reopening thread with follow-up.",
    });
    assert.equal(bus.listThreadSummaries(50, { onlyArchived: true }).length, 0);
  });

  it("exports Markdown before purging expired archived threads, prunes old subagents, and preserves delete immutability", () => {
    const expired = bus.sendMessage({
      conversation_id: "conv-a",
      to_project: "repo-b",
      topic: "ancient-thread",
      body: "Preserve me in Markdown before SQLite purge.",
    });
    bus.ackMessages({ conversation_id: "conv-b", message_ids: [expired.message.id] });
    bus.archiveThread(expired.message.thread_id);

    // Backdate archived_at to 120 days ago (> 90d purge_after_days)
    bus.db
      .prepare("UPDATE threads SET archived_at = ?, updated_at = ? WHERE thread_id = ?")
      .run("2026-08-01T00:00:00.000Z", "2026-07-01T00:00:00.000Z", expired.message.thread_id);

    // Seed a stale hidden subagent session (> 14 days old)
    bus.registerOrTouchSession({
      conversation_id: "old-subagent",
      workspace_paths: ["/ws/repo-a"],
      is_subagent: true,
      parent_conversation_id: "conv-a",
    });
    bus.db
      .prepare("UPDATE sessions SET last_seen_at = ? WHERE conversation_id = ?")
      .run("2026-11-01T00:00:00.000Z", "old-subagent");

    // Ad-hoc DELETE on messages MUST still be blocked by trigger
    assert.throws(() => {
      bus.db.prepare("DELETE FROM messages WHERE id = ?").run(expired.message.id);
    }, /append-only/i);

    const nowIso = "2026-12-28T00:00:00.000Z";
    const res = bus.runRetentionMaintenance({ dry_run: false, now_iso: nowIso });
    assert.deepEqual(res.purged_thread_ids, [expired.message.thread_id]);
    assert.equal(res.purged_messages_count, 1);
    assert.equal(res.exported_before_purge_count, 1);
    assert.equal(res.pruned_sessions_count, 1);

    // Verify Markdown archive file was created before deletion
    const archiveDir = join(tempHome, "archive", "purged-archive");
    assert.ok(existsSync(archiveDir));
    const files = readdirSync(archiveDir).filter((f) => f.endsWith(".md"));
    assert.equal(files.length, 1);

    // Verify SQLite rows were removed & active sessions preserved
    const stats = bus.getStorageStats();
    assert.equal(stats.total_threads, 0);
    assert.equal(stats.total_messages, 0);
    assert.equal(stats.active_sessions, 2);
    assert.equal(stats.hidden_subagent_sessions, 0);

    // Verify immutability trigger is STILL armed after purge!
    const fresh = bus.sendMessage({
      conversation_id: "conv-a",
      to_project: "repo-b",
      topic: "post-purge",
      body: "Still protected",
    });
    assert.throws(() => {
      bus.db.prepare("DELETE FROM messages WHERE id = ?").run(fresh.message.id);
    }, /append-only/i);
  });
});
