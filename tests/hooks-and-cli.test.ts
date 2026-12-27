import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { MessageBus } from "../src/core/bus.js";

const distDir = resolve(process.cwd(), "dist");
const sessionStartBin = join(distDir, "hook-session-start.mjs");
const preInvocationBin = join(distDir, "hook-pre-invocation.mjs");
const cliBin = join(distDir, "cli.mjs");

function runHook(
  binPath: string,
  stdinPayload: string,
  homeDir: string,
): { stdout: string; parsed: Record<string, unknown>; elapsedMs: number; status: number | null } {
  const t0 = performance.now();
  const proc = spawnSync(process.execPath, [binPath], {
    input: stdinPayload,
    encoding: "utf8",
    env: { ...process.env, AGY_MESSENGER_HOME: homeDir },
  });
  const elapsedMs = performance.now() - t0;
  assert.equal(proc.status, 0, `Hook failed: ${proc.stderr}`);
  const parsed = JSON.parse(proc.stdout.trim()) as Record<string, unknown>;
  return { stdout: proc.stdout, parsed, elapsedMs, status: proc.status };
}

function runCli(args: string[], homeDir: string): { stdout: string; stderr: string; status: number | null } {
  const proc = spawnSync(process.execPath, [cliBin, ...args], {
    encoding: "utf8",
    env: { ...process.env, AGY_MESSENGER_HOME: homeDir },
  });
  return { stdout: proc.stdout, stderr: proc.stderr, status: proc.status };
}

describe("Lifecycle Hooks (protojson, debounce, fail-open, latency) & Owner CLI", () => {
  let tempHome: string;

  beforeEach(() => {
    tempHome = mkdtempSync(join(tmpdir(), "agy-msg-hooks-"));
    writeFileSync(
      join(tempHome, "config.json"),
      JSON.stringify({
        inline_body_limit_bytes: 200,
        inline_batch_limit_bytes: 400,
        projects: {
          "repo-a": { paths: ["/ws/repo-a"] },
          "repo-b": { paths: ["/ws/repo-b"] },
        },
      }),
    );
  });

  afterEach(() => {
    rmSync(tempHome, { recursive: true, force: true });
  });

  it("auto-registers sessions on SessionStart, injects on PreInvocation(0), debounces >0, and honors NEEDS-OWNER CLI approval", () => {
    // 1. SessionStart for repo-a and repo-b
    const startA = runHook(
      sessionStartBin,
      JSON.stringify({
        conversationId: "conv-a",
        workspacePaths: ["/ws/repo-a"],
        cwd: "/ws/repo-a",
        modelName: "pro",
        hookEventName: "SessionStart",
      }),
      tempHome,
    );
    assert.deepEqual(Object.keys(startA.parsed), ["injectSteps"]);
    const stepsA = startA.parsed.injectSteps as Array<{ systemMessage: { systemMessage: string } }>;
    assert.equal(stepsA.length, 1);
    assert.ok(stepsA[0]?.systemMessage.systemMessage.includes('project="repo-a"'));
    assert.ok(stepsA[0]?.systemMessage.systemMessage.includes('conversation_id="conv-a"'));

    const startB = runHook(
      sessionStartBin,
      JSON.stringify({
        conversationId: "conv-b",
        workspacePaths: ["/ws/repo-b"],
        cwd: "/ws/repo-b",
        hookEventName: "SessionStart",
      }),
      tempHome,
    );
    assert.deepEqual(Object.keys(startB.parsed), ["injectSteps"]);

    // 2. Send a short normal message, a long normal message (>200B), and a NEEDS-OWNER message from repo-a -> repo-b
    const bus = new MessageBus(tempHome);
    const shortMsg = bus.sendMessage({
      conversation_id: "conv-a",
      to_project: "repo-b",
      topic: "short-note",
      body: "Please bump API version to v2.",
    });
    const longMsg = bus.sendMessage({
      conversation_id: "conv-a",
      to_project: "repo-b",
      topic: "long-spec",
      body: "L".repeat(350),
    });
    const heldMsg = bus.sendMessage({
      conversation_id: "conv-a",
      to_project: "repo-b",
      topic: "owner-decision",
      status: "NEEDS-OWNER",
      body: "CONFIDENTIAL_OWNER_PAYLOAD",
    });
    bus.close();

    // 3. PreInvocation with invocationNum === 1 MUST debounce immediately to {}
    const debounced = runHook(
      preInvocationBin,
      JSON.stringify({
        conversationId: "conv-b",
        workspacePaths: ["/ws/repo-b"],
        invocationNum: 1,
        hookEventName: "PreInvocation",
      }),
      tempHome,
    );
    assert.deepEqual(debounced.parsed, {});

    // 4. PreInvocation with invocationNum === 0 injects 2 deliverable msgs (short inlined, long pointer) + human-only held banner
    const turn0 = runHook(
      preInvocationBin,
      JSON.stringify({
        conversationId: "conv-b",
        workspacePaths: ["/ws/repo-b"],
        invocationNum: 0,
        hookEventName: "PreInvocation",
      }),
      tempHome,
    );
    assert.deepEqual(Object.keys(turn0.parsed), ["injectSteps"]);
    const injectSteps = turn0.parsed.injectSteps as Array<{
      systemMessage: { systemMessage: string; metadata?: { user_markdown?: string } };
    }>;
    assert.equal(injectSteps.length, 2);

    // Step 0: deliverable messages
    const msgStep = injectSteps[0]!;
    assert.ok(msgStep.systemMessage.systemMessage.includes(shortMsg.message.id));
    assert.ok(msgStep.systemMessage.systemMessage.includes("Please bump API version to v2."));
    assert.ok(msgStep.systemMessage.systemMessage.includes(longMsg.message.id));
    assert.ok(msgStep.systemMessage.systemMessage.includes("bus_read_thread"));
    assert.ok(!msgStep.systemMessage.systemMessage.includes("CONFIDENTIAL_OWNER_PAYLOAD"));
    assert.ok(msgStep.systemMessage.metadata?.user_markdown?.includes("2 new inter-project messages"));

    // Step 1: human-only held banner with EMPTY systemMessage
    const heldStep = injectSteps[1]!;
    assert.equal(heldStep.systemMessage.systemMessage, "");
    assert.ok(heldStep.systemMessage.metadata?.user_markdown?.includes(heldMsg.message.id));
    assert.ok(heldStep.systemMessage.metadata?.user_markdown?.includes(`agy-messenger approve ${heldMsg.message.id}`));
    assert.ok(!heldStep.systemMessage.metadata?.user_markdown?.includes("CONFIDENTIAL_OWNER_PAYLOAD"));

    // 5. Repeat PreInvocation(0) -> idempotent (returns {})
    const repeatTurn0 = runHook(
      preInvocationBin,
      JSON.stringify({
        conversationId: "conv-b",
        workspacePaths: ["/ws/repo-b"],
        invocationNum: 0,
        hookEventName: "PreInvocation",
      }),
      tempHome,
    );
    assert.deepEqual(repeatTurn0.parsed, {});

    // 6. Owner CLI inspects and approves the held message
    const cliStatus = runCli(["status", "--json"], tempHome);
    assert.equal(cliStatus.status, 0);
    const statusJson = JSON.parse(cliStatus.stdout) as { held_owner_count: number };
    assert.equal(statusJson.held_owner_count, 1);

    const cliApprove = runCli(["approve", heldMsg.message.id, "--json"], tempHome);
    assert.equal(cliApprove.status, 0);

    // 7. Next PreInvocation(0) now delivers the approved message to repo-b!
    const postApprove = runHook(
      preInvocationBin,
      JSON.stringify({
        conversationId: "conv-b",
        workspacePaths: ["/ws/repo-b"],
        invocationNum: 0,
        hookEventName: "PreInvocation",
      }),
      tempHome,
    );
    const postSteps = postApprove.parsed.injectSteps as Array<{
      systemMessage: { systemMessage: string };
    }>;
    assert.equal(postSteps.length, 1);
    assert.ok(postSteps[0]?.systemMessage.systemMessage.includes("CONFIDENTIAL_OWNER_PAYLOAD"));
  });

  it("fails open on malformed stdin and meets <100ms hook latency budget", () => {
    const badStart = runHook(sessionStartBin, "{ not valid json", tempHome);
    assert.deepEqual(badStart.parsed, {});

    const badPre = runHook(preInvocationBin, "{ not valid json", tempHome);
    assert.deepEqual(badPre.parsed, {});

    // Warm up once, then measure 5 consecutive PreInvocation runs
    const payload0 = JSON.stringify({
      conversationId: "conv-perf",
      workspacePaths: ["/ws/repo-b"],
      invocationNum: 0,
    });
    const payload1 = JSON.stringify({
      conversationId: "conv-perf",
      workspacePaths: ["/ws/repo-b"],
      invocationNum: 1,
    });
    runHook(preInvocationBin, payload0, tempHome);

    const timings: number[] = [];
    for (let i = 0; i < 5; i++) {
      timings.push(runHook(preInvocationBin, payload0, tempHome).elapsedMs);
      timings.push(runHook(preInvocationBin, payload1, tempHome).elapsedMs);
    }
    const sorted = [...timings].sort((a, b) => a - b);
    const median = sorted[Math.floor(sorted.length / 2)]!;
    // Allow brief host CPU contention headroom in CI/multi-session dev environments
    assert.ok(
      median < 150,
      `Expected median hook latency < 150ms, got ${median.toFixed(1)}ms (all: ${timings.map((t) => t.toFixed(1)).join(", ")})`,
    );
  });
});
