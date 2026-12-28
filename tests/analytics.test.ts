import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { MessageBus } from "../src/core/bus.js";
import { openBusDatabase } from "../src/core/db.js";
import type { AnalyticsExportResult, AnalyticsReport } from "../src/core/types.js";

const distDir = resolve(process.cwd(), "dist");
const mcpServerBin = join(distDir, "mcp-server.mjs");

describe("Analytics Engine, Reports & CSV/JSON Export", () => {
  let tempHome: string;

  beforeEach(() => {
    tempHome = mkdtempSync(join(tmpdir(), "agy-msg-analytics-"));
    writeFileSync(
      join(tempHome, "config.json"),
      JSON.stringify({
        default_delivery_mode: "push",
        max_hops: 4,
        projects: {
          "repo-a": { paths: ["/ws/repo-a"], delivery_mode: "push", allow_push: true },
          "repo-b": { paths: ["/ws/repo-b"], delivery_mode: "push", allow_push: true },
          "repo-c": { paths: ["/ws/repo-c"], delivery_mode: "passive", allow_push: false },
        },
      }),
    );
  });

  afterEach(() => {
    rmSync(tempHome, { recursive: true, force: true });
  });

  it("computes project volumes, flow matrix, stage latencies, completion time, autonomy rate, and reliability", () => {
    const bus = new MessageBus(tempHome);
    bus.registerOrTouchSession({ conversation_id: "conv-a", workspace_paths: ["/ws/repo-a"] });
    bus.registerOrTouchSession({ conversation_id: "conv-b", workspace_paths: ["/ws/repo-b"] });
    bus.registerOrTouchSession({ conversation_id: "conv-c", workspace_paths: ["/ws/repo-c"] });

    // Thread 1 (Autonomous): repo-a -> repo-b (PROPOSED), repo-b -> repo-a (AGREED)
    const m1 = bus.sendMessage({
      conversation_id: "conv-a",
      to_project: "repo-b",
      topic: "schema-sync",
      status: "PROPOSED",
      body: "Proposing schema v2",
    });
    bus.ackMessages({ conversation_id: "conv-b", message_ids: [m1.message.id] });

    const m2 = bus.sendMessage({
      conversation_id: "conv-b",
      to_project: "repo-a",
      topic: "schema-sync",
      thread_id: m1.message.thread_id,
      ref_id: m1.message.id,
      status: "AGREED",
      body: "Schema v2 agreed",
    });
    bus.ackMessages({ conversation_id: "conv-a", message_ids: [m2.message.id] });

    // Thread 2 (Owner-gated): repo-a -> repo-b (NEEDS-OWNER), approved, then repo-b -> repo-a (AGREED)
    const m3 = bus.sendMessage({
      conversation_id: "conv-a",
      to_project: "repo-b",
      topic: "prod-cutover",
      status: "NEEDS-OWNER",
      body: "Ready for prod cutover",
    });
    bus.approveOwnerGate(m3.message.id, "owner-cli");
    bus.ackMessages({ conversation_id: "conv-b", message_ids: [m3.message.id] });

    const m4 = bus.sendMessage({
      conversation_id: "conv-b",
      to_project: "repo-a",
      topic: "prod-cutover",
      thread_id: m3.message.thread_id,
      ref_id: m3.message.id,
      status: "AGREED",
      body: "Cutover complete",
    });
    bus.ackMessages({ conversation_id: "conv-a", message_ids: [m4.message.id] });

    // Thread 3 (Archived passive thread): repo-a -> repo-c (OPEN)
    const m5 = bus.sendMessage({
      conversation_id: "conv-a",
      to_project: "repo-c",
      topic: "old-notice",
      status: "OPEN",
      body: "Old passive notice",
    });
    bus.ackMessages({ conversation_id: "conv-c", message_ids: [m5.message.id] });
    bus.archiveThread(m5.message.thread_id, "owner-ui");
    bus.close();

    // Stamp deterministic lifecycle timestamps directly for exact latency verification
    const db = openBusDatabase(join(tempHome, "bus.sqlite"), { skipMigrations: true });
    // Disable immutability update trigger temporarily? Never! Only update `threads` & `deliveries`,
    // and use exact known offsets relative to m.created_at!
    const getCreated = (id: string) =>
      Date.parse(
        (db.prepare("SELECT created_at FROM messages WHERE id = ?").get(id) as { created_at: string })
          .created_at,
      );

    const t1 = getCreated(m1.message.id);
    const t2 = getCreated(m2.message.id);
    const t3 = getCreated(m3.message.id);
    const t4 = getCreated(m4.message.id);

    // m1: push dispatched in 10s (1 attempt), acked 20s later (total 30s)
    db.prepare(
      `UPDATE deliveries SET attempts = 1, dispatched_at = ?, acked_at = ? WHERE message_id = ?`,
    ).run(
      new Date(t1 + 10_000).toISOString(),
      new Date(t1 + 30_000).toISOString(),
      m1.message.id,
    );
    // m2: push retried (2 attempts), dispatched in 5s, acked 15s later (total 20s)
    db.prepare(
      `UPDATE deliveries SET attempts = 2, dispatched_at = ?, acked_at = ? WHERE message_id = ?`,
    ).run(
      new Date(t2 + 5_000).toISOString(),
      new Date(t2 + 20_000).toISOString(),
      m2.message.id,
    );
    // m3: owner approved after 60s, push dispatched 10s later (1 attempt), acked 30s later (total 100s)
    db.prepare(
      `UPDATE deliveries SET attempts = 1, approved_at = ?, dispatched_at = ?, acked_at = ? WHERE message_id = ?`,
    ).run(
      new Date(t3 + 60_000).toISOString(),
      new Date(t3 + 70_000).toISOString(),
      new Date(t3 + 100_000).toISOString(),
      m3.message.id,
    );
    // m4: dispatched in 4s (1 attempt), acked 6s later (total 10s)
    db.prepare(
      `UPDATE deliveries SET attempts = 1, dispatched_at = ?, acked_at = ? WHERE message_id = ?`,
    ).run(
      new Date(t4 + 4_000).toISOString(),
      new Date(t4 + 10_000).toISOString(),
      m4.message.id,
    );
    db.close();

    const bus2 = new MessageBus(tempHome);
    const full = bus2.getAnalytics({ include_archived: true });

    // Volumes & Threads
    assert.equal(full.kpis.total_messages, 5);
    assert.equal(full.kpis.total_threads, 3);
    assert.equal(full.kpis.completed_threads, 2);
    assert.equal(full.kpis.archived_threads, 1);
    assert.ok(full.kpis.completion_rate !== null);
    assert.equal(Number(full.kpis.completion_rate.toFixed(2)), 0.67);
    // 1 of 2 completed threads had no owner gate -> 50% autonomy rate
    assert.equal(full.kpis.autonomy_rate, 0.5);

    // Project volumes
    const volA = full.project_volumes.find((v) => v.project === "repo-a")!;
    assert.equal(volA.sent, 3);
    assert.equal(volA.received, 2);
    const volB = full.project_volumes.find((v) => v.project === "repo-b")!;
    assert.equal(volB.sent, 2);
    assert.equal(volB.received, 2);

    // Stage latency decomposition for repo-b (m1: 0/10s/20s; m3: 60s/10s/30s)
    const latB = full.latency_by_project.find((l) => l.project === "repo-b")!;
    assert.equal(latB.owner_wait_mean_ms, 60_000);
    assert.equal(latB.queue_wait_mean_ms, 10_000);
    assert.equal(latB.agent_work_mean_ms, 25_000);
    assert.equal(latB.end_to_end_ack.mean_ms, 65_000);

    // Pairwise flow matrix
    const aToB = full.flow_matrix.cells.find(
      (c) => c.from_project === "repo-a" && c.to_project === "repo-b",
    )!;
    assert.equal(aToB.message_count, 2);
    assert.equal(aToB.thread_count, 2);
    assert.equal(aToB.agreed_thread_count, 2);
    assert.equal(aToB.completion_rate, 1);

    // Reliability: 4 push messages (3 first-attempt, 1 retried), 1 passive message
    assert.equal(full.reliability.push_count, 4);
    assert.equal(full.reliability.passive_count, 1);
    assert.equal(full.reliability.first_attempt_push, 3);
    assert.equal(full.reliability.retried_push, 1);
    assert.equal(full.reliability.first_attempt_rate, 0.75);

    // Governance
    assert.equal(full.governance.owner_approvals, 1);
    assert.equal(full.kpis.owner_approval_wait.mean_ms, 60_000);

    // Exclude archived toggle drops Thread 3 (repo-c)
    const activeOnly = bus2.getAnalytics({ include_archived: false });
    assert.equal(activeOnly.kpis.total_messages, 4);
    assert.equal(activeOnly.kpis.total_threads, 2);
    assert.equal(activeOnly.kpis.completion_rate, 1);

    // Project filter scopes to repo-c only (only 1 message when archived included)
    const onlyC = bus2.getAnalytics({ project: "repo-c", include_archived: true });
    assert.equal(onlyC.kpis.total_messages, 1);

    // CSV & JSON export writes files under <homeDir>/exports/
    const csvExport = bus2.exportAnalytics({ include_archived: true }, "csv");
    assert.equal(csvExport.format, "csv");
    assert.ok(existsSync(csvExport.file_path));
    assert.ok(csvExport.content.includes("# Summary KPIs"));
    assert.ok(csvExport.content.includes("# Project Volumes"));
    assert.ok(csvExport.content.includes("schema-sync"));

    const jsonExport = bus2.exportAnalytics({ include_archived: true }, "json");
    assert.equal(jsonExport.format, "json");
    assert.ok(existsSync(jsonExport.file_path));
    const parsed = JSON.parse(readFileSync(jsonExport.file_path, "utf8")) as AnalyticsReport;
    assert.equal(parsed.kpis.total_messages, 5);
    bus2.close();
  });

  it("aligns half-hour timezone hourly buckets to 00:00 and measures non-zero duration for threads opening with AGREED", () => {
    const bus = new MessageBus(tempHome);
    bus.registerOrTouchSession({ conversation_id: "conv-a", workspace_paths: ["/ws/repo-a"] });
    bus.registerOrTouchSession({ conversation_id: "conv-b", workspace_paths: ["/ws/repo-b"] });

    // Single-message AGREED broadcast that gets acked later
    const m1 = bus.sendMessage({
      conversation_id: "conv-a",
      to_project: "repo-b",
      topic: "agreed-broadcast",
      status: "AGREED",
      body: "Sealed release broadcast",
    });
    bus.ackMessages({ conversation_id: "conv-b", message_ids: [m1.message.id] });
    bus.close();

    const db = openBusDatabase(join(tempHome, "bus.sqlite"), { skipMigrations: true });
    const createdMs = Date.parse(
      (
        db
          .prepare("SELECT created_at FROM messages WHERE id = ?")
          .get(m1.message.id) as { created_at: string }
      ).created_at,
    );
    db.prepare("UPDATE deliveries SET acked_at = ? WHERE message_id = ?").run(
      new Date(createdMs + 45_000).toISOString(),
      m1.message.id,
    );
    db.close();

    const bus2 = new MessageBus(tempHome);
    // IST (+05:30 -> getTimezoneOffset = -330): local midnight 2026-12-28 00:00 IST == 2026-12-27T18:30:00.000Z
    const istMidnightUtc = "2026-12-27T18:30:00.000Z";
    const istNoonUtc = "2026-12-28T06:30:00.000Z";
    const tzReport = bus2.getAnalytics({
      since: istMidnightUtc,
      until: istNoonUtc,
      tz_offset_minutes: -330,
    });
    assert.equal(tzReport.volume_over_time.granularity, "hour");
    assert.equal(tzReport.volume_over_time.buckets[0]?.label, "00:00");

    const allReport = bus2.getAnalytics({ include_archived: true });
    const broadcastThread = allReport.slowest_threads.find(
      (t) => t.topic === "agreed-broadcast",
    );
    assert.ok(broadcastThread);
    assert.equal(broadcastThread.duration_ms, 45_000);
    bus2.close();
  });

  it("exposes app_get_analytics and app_export_analytics as app-only MCP tools", async () => {
    const seed = new MessageBus(tempHome);
    seed.registerOrTouchSession({ conversation_id: "conv-a", workspace_paths: ["/ws/repo-a"] });
    seed.sendMessage({
      conversation_id: "conv-a",
      to_project: "repo-b",
      topic: "mcp-analytics-check",
      status: "AGREED",
      body: "Analytics MCP check",
    });
    seed.close();

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [mcpServerBin, "--data-dir", tempHome],
    });
    const client = new Client({ name: "analytics-test-client", version: "1.0.0" });
    await client.connect(transport);

    try {
      const reportRes = await client.callTool({
        name: "app_get_analytics",
        arguments: { include_archived: true, tz_offset_minutes: 0 },
      });
      assert.equal(reportRes.isError, undefined);
      const report = JSON.parse(
        (reportRes.content as Array<{ text: string }>)[0]!.text,
      ) as AnalyticsReport;
      assert.equal(report.kpis.total_messages, 1);
      assert.equal(report.kpis.completed_threads, 1);

      const exportRes = await client.callTool({
        name: "app_export_analytics",
        arguments: { format: "csv", include_archived: true },
      });
      assert.equal(exportRes.isError, undefined);
      const exported = JSON.parse(
        (exportRes.content as Array<{ text: string }>)[0]!.text,
      ) as AnalyticsExportResult;
      assert.equal(exported.format, "csv");
      assert.ok(existsSync(exported.file_path));
      assert.ok(exported.content.includes("mcp-analytics-check"));
    } finally {
      await client.close();
    }
  });
});
