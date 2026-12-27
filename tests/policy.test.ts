import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { BusError, MessageBus } from "../src/core/bus.js";

describe("Content Policy Engine (fail-closed, zero leakage)", () => {
  let tempHome: string;
  let mirrorDir: string;
  let bus: MessageBus;

  beforeEach(() => {
    tempHome = mkdtempSync(join(tmpdir(), "agy-msg-policy-"));
    mirrorDir = join(tempHome, "mirror");
    writeFileSync(
      join(tempHome, "config.json"),
      JSON.stringify({
        mirror: { enabled: true, root_dir: mirrorDir },
      }),
    );
    writeFileSync(
      join(tempHome, "policy.json"),
      JSON.stringify(
        {
          max_body_bytes: 512,
          blocked_patterns: [
            {
              id: "secret-token",
              category: "SECRETS",
              pattern: "TOK_[A-Z0-9]{8,}",
              reason: "Token-like credential pattern blocked.",
            },
          ],
          blocked_literals: [
            {
              id: "restricted-codename",
              category: "QUARANTINE",
              value: "super-secret-codename",
              reason: "Restricted literal blocked.",
            },
          ],
          blocked_path_prefixes: ["/private/vault/"],
          blocked_routes: [
            {
              from: "repo-a",
              to: "repo-blocked",
              reason: "Direct messages from repo-a to repo-blocked are prohibited.",
            },
          ],
        },
        null,
        2,
      ),
    );
    bus = new MessageBus(tempHome);
    bus.registerOrTouchSession({
      conversation_id: "conv-a",
      workspace_paths: ["/tmp/repo-a"],
    });
  });

  afterEach(() => {
    bus.close();
    rmSync(tempHome, { recursive: true, force: true });
  });

  it("blocks pattern, literal, path prefix, size, and route violations before DB/mirror write without echoing secrets", () => {
    const cases = [
      {
        label: "regex secret",
        to_project: "repo-b",
        body: "Use key TOK_ABCD12345678 in prod.",
        secret: "TOK_ABCD12345678",
        expectedCategory: "SECRETS",
      },
      {
        label: "literal",
        to_project: "repo-b",
        body: "Mentioning SUPER-SECRET-CODENAME here.",
        secret: "SUPER-SECRET-CODENAME",
        expectedCategory: "QUARANTINE",
      },
      {
        label: "path prefix",
        to_project: "repo-b",
        body: "Check /private/vault/keys.pem",
        secret: "/private/vault/keys.pem",
        expectedCategory: "BLOCKED_PATH_PREFIX",
      },
      {
        label: "oversized body",
        to_project: "repo-b",
        body: "x".repeat(600),
        secret: "",
        expectedCategory: "MAX_BODY_BYTES",
      },
      {
        label: "blocked route",
        to_project: "repo-blocked",
        body: "Benign payload on blocked route.",
        secret: "",
        expectedCategory: "ROUTE_BLOCKED",
      },
    ];

    for (const c of cases) {
      assert.throws(
        () =>
          bus.sendMessage({
            conversation_id: "conv-a",
            to_project: c.to_project,
            topic: "policy-test",
            body: c.body,
          }),
        (err: unknown) => {
          assert.ok(err instanceof BusError, `Expected BusError for ${c.label}`);
          assert.equal(err.code, "POLICY_VIOLATION");
          assert.ok(err.message.includes(c.expectedCategory));
          if (c.secret) {
            assert.ok(
              !err.message.includes(c.secret),
              `Error message leaked secret for ${c.label}`,
            );
          }
          return true;
        },
      );
    }

    // Confirm NOTHING was written to SQLite or mirror directory
    const countRow = bus.db.prepare("SELECT COUNT(*) AS c FROM messages").get() as { c: number };
    assert.equal(countRow.c, 0);
    assert.equal(existsSync(mirrorDir), false);

    // Confirm audit log recorded rejections with ZERO secret leakage
    const auditText = readFileSync(bus.paths.auditLogPath, "utf8");
    assert.ok(auditText.includes("policy_rejected"));
    assert.ok(!auditText.includes("TOK_ABCD12345678"));
    assert.ok(!auditText.includes("SUPER-SECRET-CODENAME"));
    assert.ok(!auditText.includes("/private/vault/keys.pem"));
  });

  it("fails closed when policy.json is malformed JSON", () => {
    writeFileSync(join(tempHome, "policy.json"), "{ invalid json");
    assert.throws(
      () =>
        bus.sendMessage({
          conversation_id: "conv-a",
          to_project: "repo-b",
          topic: "test",
          body: "Normal message",
        }),
      (err: unknown) =>
        err instanceof BusError &&
        err.code === "POLICY_VIOLATION" &&
        err.message.includes("POLICY_CONFIG_ERROR"),
    );
  });
});
