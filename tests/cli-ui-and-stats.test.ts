import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
  createStandaloneUiHandler,
  startStandaloneUiServer,
} from "../src/cli/ui-server.js";
import { MessageBus } from "../src/core/bus.js";
import type { AnalyticsReport } from "../src/core/types.js";

const distDir = resolve(process.cwd(), "dist");
const cliBin = join(distDir, "cli.mjs");

describe("CLI Analytics (`stats`) & Standalone Loopback Web UI (`ui`)", () => {
  let tempHome: string;

  beforeEach(() => {
    tempHome = mkdtempSync(join(tmpdir(), "agy-msg-cli-ui-"));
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

    const bus = new MessageBus(tempHome);
    bus.registerOrTouchSession({ conversation_id: "conv-a", workspace_paths: ["/ws/repo-a"] });
    bus.registerOrTouchSession({ conversation_id: "conv-b", workspace_paths: ["/ws/repo-b"] });

    const m1 = bus.sendMessage({
      conversation_id: "conv-a",
      to_project: "repo-b",
      topic: "cli-stats-workflow",
      status: "PROPOSED",
      body: "Proposal from repo-a",
    });
    bus.ackMessages({ conversation_id: "conv-b", message_ids: [m1.message.id] });
    const m2 = bus.sendMessage({
      conversation_id: "conv-b",
      to_project: "repo-a",
      topic: "cli-stats-workflow",
      thread_id: m1.message.thread_id,
      ref_id: m1.message.id,
      status: "AGREED",
      body: "Agreed by repo-b",
    });
    bus.ackMessages({ conversation_id: "conv-a", message_ids: [m2.message.id] });

    // Seed one NEEDS-OWNER message to verify owner approval over standalone UI API
    bus.sendMessage({
      conversation_id: "conv-a",
      to_project: "repo-b",
      topic: "needs-approval-standalone",
      status: "NEEDS-OWNER",
      body: "Owner gate check",
    });
    bus.close();
  });

  afterEach(() => {
    rmSync(tempHome, { recursive: true, force: true });
  });

  it("runs `agy-messenger stats` in terminal, JSON, and CSV export modes", () => {
    // 1. Human-readable terminal output
    const textRun = spawnSync(
      process.execPath,
      [cliBin, "stats", "--all", "--data-dir", tempHome],
      { encoding: "utf8" },
    );
    assert.equal(textRun.status, 0, textRun.stderr);
    assert.ok(textRun.stdout.includes("agy-messenger analytics — All Time"));
    assert.ok(textRun.stdout.includes("Messages by Project"));
    assert.ok(textRun.stdout.includes("Workflow Latency by Project"));
    assert.ok(textRun.stdout.includes("cli-stats-workflow"));

    // 2. Machine-readable --json output
    const jsonRun = spawnSync(
      process.execPath,
      [cliBin, "stats", "--all", "--json", "--data-dir", tempHome],
      { encoding: "utf8" },
    );
    assert.equal(jsonRun.status, 0, jsonRun.stderr);
    const parsed = JSON.parse(jsonRun.stdout) as AnalyticsReport;
    assert.equal(parsed.kpis.total_messages, 3);
    assert.equal(parsed.kpis.completed_threads, 1);

    // 3. --export csv writes file and outputs path
    const exportRun = spawnSync(
      process.execPath,
      [cliBin, "stats", "--all", "--export", "csv", "--json", "--data-dir", tempHome],
      { encoding: "utf8" },
    );
    assert.equal(exportRun.status, 0, exportRun.stderr);
    const exported = JSON.parse(exportRun.stdout) as {
      file_path: string;
      format: string;
      bytes: number;
    };
    assert.equal(exported.format, "csv");
    assert.ok(exported.bytes > 0);
    assert.ok(existsSync(exported.file_path));
  });

  it("enforces CSRF token & origin checks and serves Inbox, Approvals, and Analytics via standalone UI handler", async () => {
    const port = 4789;
    const { token, handle } = createStandaloneUiHandler({
      homeDir: tempHome,
      getPort: () => port,
    });

    // 1. GET / injects standalone session token and sets security headers
    const htmlRes = await handle({ method: "GET", url: "/", headers: {} });
    assert.equal(htmlRes.status, 200);
    assert.equal(htmlRes.headers["X-Frame-Options"], "DENY");
    assert.ok(htmlRes.body.includes(`name="agy-standalone-token" content="${token}"`));
    assert.ok(htmlRes.body.includes("Inter-Project Messenger"));

    // 2. Missing token rejected with 403
    const noToken = await handle({
      method: "POST",
      url: "/api/tool",
      headers: { "content-type": "application/json" },
      bodyText: JSON.stringify({ name: "app_get_inbox_snapshot", arguments: {} }),
    });
    assert.equal(noToken.status, 403);

    // 3. Cross-origin rejected even with valid token
    const badOrigin = await handle({
      method: "POST",
      url: "/api/tool",
      headers: {
        "content-type": "application/json",
        "x-agy-token": token,
        origin: "https://evil.example",
      },
      bodyText: JSON.stringify({ name: "app_get_inbox_snapshot", arguments: {} }),
    });
    assert.equal(badOrigin.status, 403);

    // 4. Valid same-origin authenticated requests work end-to-end
    const snapRes = await handle({
      method: "POST",
      url: "/api/tool",
      headers: {
        "content-type": "application/json",
        "x-agy-token": token,
        origin: `http://127.0.0.1:${port}`,
      },
      bodyText: JSON.stringify({ name: "app_get_inbox_snapshot", arguments: {} }),
    });
    assert.equal(snapRes.status, 200);
    const snap = JSON.parse(snapRes.body) as {
      ok: boolean;
      result: { held_messages: Array<{ message: { id: string } }> };
    };
    assert.equal(snap.ok, true);
    assert.equal(snap.result.held_messages.length, 1);

    const heldId = snap.result.held_messages[0]!.message.id;
    const approveRes = await handle({
      method: "POST",
      url: "/api/tool",
      headers: { "x-agy-token": token },
      bodyText: JSON.stringify({
        name: "app_approve_owner_gate",
        arguments: { message_id: heldId },
      }),
    });
    assert.equal(approveRes.status, 200);
    const approved = JSON.parse(approveRes.body) as {
      ok: boolean;
      result: { delivery: { state: string } };
    };
    assert.equal(approved.ok, true);
    assert.equal(approved.result.delivery.state, "pending");

    const analyticsRes = await handle({
      method: "POST",
      url: "/api/tool",
      headers: { "x-agy-token": token },
      bodyText: JSON.stringify({
        name: "app_get_analytics",
        arguments: { include_archived: true },
      }),
    });
    assert.equal(analyticsRes.status, 200);
    const analytics = JSON.parse(analyticsRes.body) as {
      ok: boolean;
      result: AnalyticsReport;
    };
    assert.equal(analytics.ok, true);
    assert.equal(analytics.result.kpis.total_messages, 3);

    // 5. Verify loopback TCP server binds cleanly on 127.0.0.1 and shuts down cleanly
    let handleServer;
    try {
      handleServer = await startStandaloneUiServer({ homeDir: tempHome, port: 0 });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "EPERM" || code === "EACCES") return;
      throw err;
    }
    try {
      assert.ok(handleServer.url.startsWith("http://127.0.0.1:"));
      assert.ok(handleServer.port > 0);
    } finally {
      await handleServer.close();
    }
  });
});
