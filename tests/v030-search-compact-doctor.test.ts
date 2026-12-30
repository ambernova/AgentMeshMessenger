import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { runDoctorReport } from "../src/cli/doctor.js";
import { MessageBus } from "../src/core/bus.js";
import { executeAppTool } from "../src/mcp/app-dispatch.js";

const tempDirs: string[] = [];

function makeTempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), "agy-v030-"));
  tempDirs.push(dir);
  writeFileSync(
    join(dir, "config.json"),
    JSON.stringify({
      default_delivery_mode: "passive",
      max_hops: 4,
      projects: {
        "repo-a": { paths: ["/ws/repo-a"], delivery_mode: "passive" },
        "repo-b": { paths: ["/ws/repo-b"], delivery_mode: "passive" },
      },
      mirror: { enabled: false },
    }),
  );
  writeFileSync(
    join(dir, "policy.json"),
    JSON.stringify({
      blocked_patterns: [],
      blocked_literals: [],
      blocked_routes: [],
    }),
  );
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("v0.3.0: FTS5 Search, Compact Thread Digest, and Doctor Diagnostics", () => {
  it("indexes messages in SQLite FTS5, handles punctuation safely, preserves purge parity, and blocks held-body oracle searches", async () => {
    const home = makeTempHome();
    const bus = new MessageBus(home);

    try {
      bus.registerOrTouchSession({
        conversation_id: "conv-a",
        workspace_paths: ["/ws/repo-a"],
        cwd: "/ws/repo-a",
      });
      bus.registerOrTouchSession({
        conversation_id: "conv-b",
        workspace_paths: ["/ws/repo-b"],
        cwd: "/ws/repo-b",
      });

      const m1 = bus.sendMessage({
        conversation_id: "conv-a",
        to_project: "repo-b",
        topic: "schema-v3-rollout",
        body: "Migrating `src/auth/v3` endpoints to deterministic JSON schema validation.",
        status: "PROPOSED",
      });

      const held = bus.sendMessage({
        conversation_id: "conv-a",
        to_project: "repo-b",
        topic: "prod-release-gate",
        body: "Top secret launch codename ORION-OMEGA-999 awaiting owner approval.",
        status: "NEEDS-OWNER",
      });

      // 1. Standard FTS5 keyword & prefix search
      const ftsRes = bus.searchMessages({
        query: "deterministic schema*",
        caller_conversation_id: "conv-b",
        is_owner: false,
      });
      assert.equal(ftsRes.engine, "fts5");
      assert.equal(ftsRes.count, 1);
      assert.equal(ftsRes.results[0]!.message_id, m1.message.id);
      assert.ok(ftsRes.results[0]!.snippet.includes("«"));

      // 2. Punctuation-heavy query (slashes, hyphens) falls back safely without syntax error
      const punctRes = bus.searchMessages({
        query: "src/auth/v3",
        caller_conversation_id: "conv-b",
        is_owner: false,
      });
      assert.equal(punctRes.count, 1);
      assert.equal(punctRes.results[0]!.message_id, m1.message.id);

      // 3. Critical security invariant: non-sender agent CANNOT oracle-search inside held NEEDS-OWNER body
      const oracleRes = bus.searchMessages({
        query: "ORION-OMEGA-999",
        caller_conversation_id: "conv-b",
        is_owner: false,
      });
      assert.equal(oracleRes.count, 0);

      // 4. Original sender CAN search their own held message, and Owner UI (`app_search_messages`) CAN see it
      const senderRes = bus.searchMessages({
        query: "ORION-OMEGA-999",
        caller_conversation_id: "conv-a",
        is_owner: false,
      });
      assert.equal(senderRes.count, 1);
      assert.equal(senderRes.results[0]!.message_id, held.message.id);

      const ownerAppRes = (await executeAppTool(bus, "app_search_messages", {
        query: "ORION-OMEGA-999",
      })) as { count: number; results: Array<{ message_id: string }> };
      assert.equal(ownerAppRes.count, 1);
      assert.equal(ownerAppRes.results[0]!.message_id, held.message.id);

      // 5. Retention purge trigger keeps messages_fts in exact sync
      bus.ackMessages({
        conversation_id: "conv-b",
        message_ids: [m1.message.id],
      });
      bus.archiveThread(m1.message.thread_id, "owner");
      // Backdate archived_at so purge removes it
      bus.db
        .prepare("UPDATE threads SET archived_at = '2020-01-01T00:00:00.000Z' WHERE thread_id = ?")
        .run(m1.message.thread_id);
      const purged = bus.runRetentionMaintenance({
        dry_run: false,
        archive_after_days: 0,
        purge_after_days: 1,
      });
      assert.equal(purged.purged_messages_count, 1);

      const afterPurge = bus.searchMessages({
        query: "deterministic",
        is_owner: true,
      });
      assert.equal(afterPurge.count, 0);

      // Doctor confirms 100% FTS5 parity after purge
      const doc = runDoctorReport(home);
      const dbCheck = doc.checks.find((c) => c.id === "database");
      assert.equal(dbCheck?.status, "PASS");
      assert.equal(dbCheck?.details?.messages_count, dbCheck?.details?.fts_count);
    } finally {
      bus.close();
    }
  });

  it("compacts earlier hops with bus_read_thread(compact: true) while keeping the latest message full and held bodies redacted", () => {
    const home = makeTempHome();
    const bus = new MessageBus(home);

    try {
      bus.registerOrTouchSession({
        conversation_id: "conv-a",
        workspace_paths: ["/ws/repo-a"],
        cwd: "/ws/repo-a",
      });
      bus.registerOrTouchSession({
        conversation_id: "conv-b",
        workspace_paths: ["/ws/repo-b"],
        cwd: "/ws/repo-b",
      });

      const longBody =
        "## Architecture Proposal\n" +
        "### Wire Contract\n" +
        "Detailed payload ".repeat(60) +
        "TAIL_MARKER_ONLY_IN_FULL";

      const m1 = bus.sendMessage({
        conversation_id: "conv-a",
        to_project: "repo-b",
        topic: "long-design-thread",
        body: longBody,
        status: "PROPOSED",
      });

      const m2 = bus.sendMessage({
        conversation_id: "conv-b",
        to_project: "repo-a",
        topic: "long-design-thread",
        ref_id: m1.message.id,
        body: "Looks great! LATEST_FULL_BODY_MARKER verified.",
        status: "AGREED",
      });

      const m3Held = bus.sendMessage({
        conversation_id: "conv-a",
        to_project: "repo-b",
        topic: "long-design-thread",
        ref_id: m2.message.id,
        body: "SENSITIVE_HELD_FINAL_HOP",
        status: "NEEDS-OWNER",
      });

      // Owner compact read: m1 compacted, m2 short (unchanged), m3 latest full
      const ownerCompact = bus.readThread({
        thread_or_msg_id: m1.message.thread_id,
        is_owner: true,
        compact: true,
      });
      assert.equal(ownerCompact.compact, true);
      assert.deepEqual(ownerCompact.participants, ["repo-a", "repo-b"]);
      assert.equal(ownerCompact.total_messages, 3);
      assert.equal(ownerCompact.status_timeline?.length, 3);
      assert.ok((ownerCompact.approx_saved_bytes ?? 0) > 400);

      // Earlier long message compacted with section headings preserved
      assert.equal(ownerCompact.messages[0]!.compacted, true);
      assert.ok(ownerCompact.messages[0]!.message.body.includes("Architecture Proposal"));
      assert.ok(!ownerCompact.messages[0]!.message.body.includes("TAIL_MARKER_ONLY_IN_FULL"));
      assert.ok((ownerCompact.messages[0]!.omitted_bytes ?? 0) > 400);

      // Latest message preserved in full for owner
      assert.equal(ownerCompact.messages[2]!.compacted, undefined);
      assert.equal(ownerCompact.messages[2]!.message.body, "SENSITIVE_HELD_FINAL_HOP");

      // Non-sender agent compact read still redacts held message even as latest
      const agentCompact = bus.readThread({
        thread_or_msg_id: m3Held.message.id,
        caller_conversation_id: "conv-b",
        is_owner: false,
        compact: true,
      });
      assert.equal(agentCompact.messages[2]!.redacted_held, true);
      assert.ok(!agentCompact.messages[2]!.message.body.includes("SENSITIVE_HELD_FINAL_HOP"));
    } finally {
      bus.close();
    }
  });

  it("exposes bus_search and compact bus_read_thread over Stdio MCP and verifies doctor CLI pass/fail exit codes", async () => {
    const home = makeTempHome();
    const bus = new MessageBus(home);
    bus.registerOrTouchSession({
      conversation_id: "conv-a",
      workspace_paths: ["/ws/repo-a"],
      cwd: "/ws/repo-a",
    });
    const m1 = bus.sendMessage({
      conversation_id: "conv-a",
      to_project: "repo-b",
      topic: "mcp-fts-smoke",
      body: "Full text search verification token QUANTUM_BANANA_42.",
      status: "OPEN",
    });
    bus.close();

    // 1. Test over real Stdio MCP server
    const serverPath = resolve("dist/mcp-server.mjs");
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverPath, "--data-dir", home],
    });
    const client = new Client({ name: "v030-mcp-test", version: "1.0.0" });
    await client.connect(transport);
    try {
      const searchRes = await client.callTool({
        name: "bus_search",
        arguments: { query: "QUANTUM_BANANA_42" },
      });
      const parsedSearch = JSON.parse(
        (searchRes.content as Array<{ text: string }>)[0]!.text,
      ) as { engine: string; count: number; results: Array<{ message_id: string }> };
      assert.equal(parsedSearch.engine, "fts5");
      assert.equal(parsedSearch.count, 1);
      assert.equal(parsedSearch.results[0]!.message_id, m1.message.id);

      const compactRes = await client.callTool({
        name: "bus_read_thread",
        arguments: { thread_or_msg_id: m1.message.thread_id, compact: true },
      });
      const parsedCompact = JSON.parse(
        (compactRes.content as Array<{ text: string }>)[0]!.text,
      ) as { compact: boolean; total_messages: number };
      assert.equal(parsedCompact.compact, true);
      assert.equal(parsedCompact.total_messages, 1);
    } finally {
      await client.close();
    }

    // 2. Test `doctor --json` & `search --json` CLI on healthy DB
    const cliPath = resolve("dist/cli.mjs");
    const doctorOut = execFileSync(
      process.execPath,
      [cliPath, "doctor", "--data-dir", home, "--json"],
      { encoding: "utf8" },
    );
    const doctorJson = JSON.parse(doctorOut) as {
      ok: boolean;
      checks: Array<{ id: string; status: string }>;
    };
    assert.equal(doctorJson.ok, true);
    assert.equal(doctorJson.checks.find((c) => c.id === "runtime")?.status, "PASS");
    assert.equal(doctorJson.checks.find((c) => c.id === "database")?.status, "PASS");
    assert.equal(doctorJson.checks.find((c) => c.id === "policy")?.status, "PASS");

    const cliSearchOut = execFileSync(
      process.execPath,
      [cliPath, "search", "QUANTUM_BANANA_42", "--data-dir", home, "--json"],
      { encoding: "utf8" },
    );
    const cliSearchJson = JSON.parse(cliSearchOut) as { count: number };
    assert.equal(cliSearchJson.count, 1);

    // 3. Corrupt policy.json -> `doctor` must FAIL and exit non-zero (fail-closed)
    writeFileSync(join(home, "policy.json"), "{ invalid json");
    let failedExit = false;
    try {
      execFileSync(
        process.execPath,
        [cliPath, "doctor", "--data-dir", home, "--json"],
        { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
      );
    } catch (err) {
      failedExit = true;
      const stdout = String((err as { stdout?: Buffer | string }).stdout ?? "");
      const parsed = JSON.parse(stdout) as {
        ok: boolean;
        checks: Array<{ id: string; status: string }>;
      };
      assert.equal(parsed.ok, false);
      assert.equal(parsed.checks.find((c) => c.id === "policy")?.status, "FAIL");
    }
    assert.equal(failedExit, true, "doctor must exit non-zero when policy.json is malformed");
  });
});
