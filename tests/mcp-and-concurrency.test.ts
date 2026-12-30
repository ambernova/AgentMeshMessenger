import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { MessageBus } from "../src/core/bus.js";

const distDir = resolve(process.cwd(), "dist");
const mcpServerBin = join(distDir, "mcp-server.mjs");

describe("MCP Server Stdio Integration & Concurrent SQLite WAL Stress", () => {
  let tempHome: string;

  beforeEach(() => {
    tempHome = mkdtempSync(join(tmpdir(), "agy-msg-mcp-"));
  });

  afterEach(() => {
    rmSync(tempHome, { recursive: true, force: true });
  });

  it("exposes exact 7 Phase 1 tools (no owner approve tool) and completes full send/inbox/read/ack flow over Stdio", async () => {
    // Seed two registered sessions
    const seedBus = new MessageBus(tempHome);
    seedBus.registerOrTouchSession({
      conversation_id: "conv-alpha",
      workspace_paths: ["/tmp/alpha"],
    });
    seedBus.registerOrTouchSession({
      conversation_id: "conv-beta",
      workspace_paths: ["/tmp/beta"],
    });
    seedBus.close();

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [mcpServerBin, "--data-dir", tempHome],
    });
    const client = new Client({ name: "test-client", version: "1.0.0" });
    await client.connect(transport);

    try {
      const { tools } = await client.listTools();
      const modelVisibleTools = tools
        .filter((t) => {
          const vis = (t._meta?.ui as { visibility?: string[] } | undefined)?.visibility;
          return !vis || vis.includes("model");
        })
        .map((t) => t.name)
        .sort();

      assert.deepEqual(modelVisibleTools, [
        "bus_ack",
        "bus_delivery_status",
        "bus_export_markdown",
        "bus_inbox",
        "bus_list_projects",
        "bus_list_sessions",
        "bus_open_inbox",
        "bus_read_thread",
        "bus_register_session",
        "bus_search",
        "bus_send",
      ]);
      // Critical security invariant: NO owner approval/dismiss/compose/cancel/search tools visible to models
      assert.ok(!modelVisibleTools.includes("bus_approve_owner_gate"));
      assert.ok(!modelVisibleTools.includes("app_approve_owner_gate"));
      assert.ok(!modelVisibleTools.includes("app_search_messages"));
      assert.ok(!modelVisibleTools.includes("app_dismiss_held"));
      assert.ok(!modelVisibleTools.includes("app_compose_message"));
      assert.ok(!modelVisibleTools.includes("app_cancel_delayed_message"));
      assert.ok(!modelVisibleTools.includes("app_upsert_route_policy"));
      assert.ok(!modelVisibleTools.includes("app_delete_route_policy"));
      assert.ok(!modelVisibleTools.includes("app_archive_thread"));
      assert.ok(!modelVisibleTools.includes("app_update_retention_config"));
      assert.ok(!modelVisibleTools.includes("app_run_retention"));

      // Register role on beta
      const regRes = await client.callTool({
        name: "bus_register_session",
        arguments: {
          conversation_id: "conv-beta",
          role: "release-pipeline",
          topics: ["schema-v2"],
        },
      });
      assert.equal(regRes.isError, undefined);

      // Send message from alpha -> beta
      const sendRes = await client.callTool({
        name: "bus_send",
        arguments: {
          conversation_id: "conv-alpha",
          to_project: "beta",
          to_role: "release-pipeline",
          topic: "schema-v2",
          status: "PROPOSED",
          body: "Proposal for v2 wire format.",
        },
      });
      assert.equal(sendRes.isError, undefined);
      const sentPayload = JSON.parse(
        (sendRes.content as Array<{ text: string }>)[0]!.text,
      ) as { id: string; thread_id: string; from_project: string };
      assert.equal(sentPayload.id, "MSG-0001");
      assert.equal(sentPayload.from_project, "alpha");

      // Read inbox from beta
      const inboxRes = await client.callTool({
        name: "bus_inbox",
        arguments: { conversation_id: "conv-beta" },
      });
      const inboxPayload = JSON.parse(
        (inboxRes.content as Array<{ text: string }>)[0]!.text,
      ) as { messages: Array<{ message: { id: string } }> };
      assert.equal(inboxPayload.messages.length, 1);
      assert.equal(inboxPayload.messages[0]?.message.id, "MSG-0001");

      // Read full thread
      const threadRes = await client.callTool({
        name: "bus_read_thread",
        arguments: { thread_or_msg_id: sentPayload.thread_id, conversation_id: "conv-beta" },
      });
      const threadPayload = JSON.parse(
        (threadRes.content as Array<{ text: string }>)[0]!.text,
      ) as { messages: Array<{ message: { body: string } }> };
      assert.equal(threadPayload.messages[0]?.message.body, "Proposal for v2 wire format.");

      // Ack message
      const ackRes = await client.callTool({
        name: "bus_ack",
        arguments: { conversation_id: "conv-beta", message_ids: ["MSG-0001"] },
      });
      const ackPayload = JSON.parse(
        (ackRes.content as Array<{ text: string }>)[0]!.text,
      ) as { acked_ids: string[] };
      assert.deepEqual(ackPayload.acked_ids, ["MSG-0001"]);
    } finally {
      await client.close();
    }
  });

  it("handles 12 concurrent writer/reader processes in SQLite WAL mode with zero SQLITE_BUSY errors", async () => {
    // Initialize DB upfront
    const initBus = new MessageBus(tempHome);
    initBus.close();

    const workerScript = `
      import { DatabaseSync } from "node:sqlite";
      const dbPath = process.env.TEST_DB;
      const workerId = process.env.WORKER_ID;
      const db = new DatabaseSync(dbPath);
      db.exec("PRAGMA busy_timeout = 5000;");
      db.exec("PRAGMA journal_mode = WAL;");
      db.exec("PRAGMA foreign_keys = ON;");
      const now = new Date().toISOString();
      db.exec("BEGIN IMMEDIATE;");
      db.prepare(\`INSERT OR REPLACE INTO sessions (
        conversation_id, project_alias, workspace_paths_json, cwd, model_name,
        role, topics_json, accept_incoming, identity_injected_at, started_at, last_seen_at
      ) VALUES (?, ?, '[]', '/tmp', NULL, NULL, '[]', 1, NULL, ?, ?)\`)
        .run("conv-" + workerId, "proj-" + workerId, now, now);
      db.exec("COMMIT;");

      for (let i = 0; i < 5; i++) {
        db.exec("BEGIN IMMEDIATE;");
        const threadId = "THR-" + workerId + "-" + i;
        db.prepare(\`INSERT INTO threads (thread_id, topic, created_by_project, hop_count, max_hops, created_at, updated_at)
          VALUES (?, 'stress', ?, 0, 4, ?, ?)\`)
          .run(threadId, "proj-" + workerId, now, now);
        const nextSeq = db.prepare("SELECT COALESCE(MAX(seq), 0) + 1 AS s FROM messages").get().s;
        const msgId = "MSG-" + String(nextSeq).padStart(4, "0");
        db.prepare(\`INSERT INTO messages (
          seq, id, thread_id, ref_id, from_project, from_conversation_id,
          to_project, to_conversation_id, to_role, topic, status, body, hop_count, created_at
        ) VALUES (?, ?, ?, NULL, ?, ?, 'target', NULL, NULL, 'stress', 'OPEN', 'payload', 0, ?)\`)
          .run(nextSeq, msgId, threadId, "proj-" + workerId, "conv-" + workerId, now);
        db.exec("COMMIT;");
      }
      db.close();
    `;

    const dbPath = join(tempHome, "bus.sqlite");
    const workers = Array.from({ length: 12 }, (_, idx) => {
      return new Promise<void>((resolvePromise, rejectPromise) => {
        const child = spawn(
          process.execPath,
          ["--input-type=module", "-e", workerScript],
          {
            env: { ...process.env, TEST_DB: dbPath, WORKER_ID: String(idx) },
            stdio: ["ignore", "pipe", "pipe"],
          },
        );
        let stderr = "";
        child.stderr.on("data", (d: Buffer) => {
          stderr += d.toString("utf8");
        });
        child.on("close", (code) => {
          if (code === 0) {
            resolvePromise();
          } else {
            rejectPromise(new Error(`Worker ${idx} failed (${code}): ${stderr}`));
          }
        });
      });
    });

    await Promise.all(workers);

    const verifyBus = new MessageBus(tempHome);
    const totalRow = verifyBus.db.prepare("SELECT COUNT(*) AS c FROM messages").get() as { c: number };
    const distinctRow = verifyBus.db
      .prepare("SELECT COUNT(DISTINCT id) AS c FROM messages")
      .get() as { c: number };
    verifyBus.close();

    assert.equal(totalRow.c, 60);
    assert.equal(distinctRow.c, 60);
  });
});
