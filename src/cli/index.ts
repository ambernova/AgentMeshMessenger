import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { BusError, MessageBus } from "../core/bus.js";
import { DEFAULT_CONFIG } from "../core/config.js";
import { ensureMessengerDirs, expandTilde, getMessengerPaths } from "../core/paths.js";

interface ParsedArgs {
  command: string;
  positionals: string[];
  flags: Record<string, string | boolean>;
}

function parseArgs(argv: string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token) continue;
    if (token.startsWith("--")) {
      const eq = token.indexOf("=");
      if (eq !== -1) {
        flags[token.slice(2, eq)] = token.slice(eq + 1);
      } else {
        const key = token.slice(2);
        const next = argv[i + 1];
        if (next && !next.startsWith("--")) {
          flags[key] = next;
          i++;
        } else {
          flags[key] = true;
        }
      }
    } else {
      positionals.push(token);
    }
  }

  return {
    command: positionals[0] ?? "help",
    positionals: positionals.slice(1),
    flags,
  };
}

function getStringFlag(flags: Record<string, string | boolean>, key: string): string | undefined {
  const val = flags[key];
  return typeof val === "string" ? val : undefined;
}

function printHelp(): void {
  console.log(`agy-messenger — Owner CLI for Antigravity Inter-Project Messenger

Usage:
  agy-messenger <command> [options]

Commands:
  init [--force]                      Initialize ~/.config/agy-messenger config, policy & DB
  status                              Show bus status, session count, unread & held counts
  sessions [--project <alias>]        List registered Antigravity sessions
  inbox [--project <alias>] [--all]   Inspect inbox messages (owner view includes held_owner)
  read <MSG-ID | THR-ID>              Read full thread history (owner view, unredacted)
  approve <MSG-ID> [--by <name>]      Approve a held_owner message & reset thread hop_count
  export [--thread <ID>] [--output <dir>] [--channel <ch>]
                                      Export messages to append-only Markdown files
  install [--target <dir>] [--copy]   Install built plugin bundle into ~/.gemini/config/plugins/agy-messenger

Global Options:
  --data-dir <path>                   Override canonical data directory (or set AGY_MESSENGER_HOME)
  --json                              Output machine-readable JSON
`);
}

function runInit(dataDir: string | undefined, force: boolean, asJson: boolean): void {
  const paths = getMessengerPaths(dataDir);
  ensureMessengerDirs(paths);

  const created: string[] = [];
  if (force || !existsSync(paths.configPath)) {
    const templateConfig = {
      ...DEFAULT_CONFIG,
      projects: {
        "example-repo-a": {
          paths: ["/path/to/repo-a"],
          delivery_mode: "passive",
          allow_push: true,
          allow_spawn_conversation: false,
        },
      },
    };
    writeFileSync(paths.configPath, `${JSON.stringify(templateConfig, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    created.push(paths.configPath);
  }

  if (force || !existsSync(paths.policyPath)) {
    const templatePolicy = {
      max_body_bytes: 65536,
      blocked_patterns: [
        {
          id: "private-key-block",
          category: "SECRETS",
          pattern: "-----BEGIN [A-Z ]*PRIVATE KEY-----",
          reason: "Private key material is blocked by content policy.",
        },
      ],
      blocked_literals: [],
      blocked_path_prefixes: [],
      blocked_routes: [],
    };
    writeFileSync(paths.policyPath, `${JSON.stringify(templatePolicy, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    created.push(paths.policyPath);
  }

  const bus = new MessageBus(dataDir);
  bus.close();

  if (asJson) {
    console.log(JSON.stringify({ home: paths.homeDir, db: paths.dbPath, created }, null, 2));
  } else {
    console.log(`Initialized agy-messenger at ${paths.homeDir}`);
    console.log(`  SQLite DB: ${paths.dbPath}`);
    console.log(`  Config:    ${paths.configPath}`);
    console.log(`  Policy:    ${paths.policyPath}`);
    if (created.length > 0) {
      console.log(`  Created:   ${created.join(", ")}`);
    }
  }
}

function runInstall(flags: Record<string, string | boolean>, asJson: boolean): void {
  const scriptDir = dirname(resolve(process.argv[1] ?? "."));
  // Expect built plugin bundle at <dist>/plugin
  const sourceCandidates = [
    join(scriptDir, "plugin"),
    resolve(scriptDir, "..", "dist", "plugin"),
  ];
  const pluginSrc = sourceCandidates.find((p) => existsSync(join(p, "plugin.json")));
  if (!pluginSrc) {
    throw new BusError(
      "PLUGIN_BUILD_MISSING",
      "Built plugin bundle not found. Run `pnpm run build` first.",
    );
  }

  const targetFlag = getStringFlag(flags, "target");
  const targetDir = targetFlag
    ? resolve(expandTilde(targetFlag))
    : join(homedir(), ".gemini", "config", "plugins", "agy-messenger");
  const useCopy = Boolean(flags.copy);

  mkdirSync(dirname(targetDir), { recursive: true });

  if (existsSync(targetDir)) {
    const stat = lstatSync(targetDir);
    if (stat.isSymbolicLink() || useCopy) {
      rmSync(targetDir, { recursive: true, force: true });
    } else {
      rmSync(targetDir, { recursive: true, force: true });
    }
  } else {
    // Handle broken symlink case where existsSync is false but lstatSync succeeds
    try {
      lstatSync(targetDir);
      rmSync(targetDir, { recursive: true, force: true });
    } catch {
      // Nothing exists at targetDir
    }
  }

  if (useCopy) {
    cpSync(pluginSrc, targetDir, { recursive: true });
  } else {
    symlinkSync(pluginSrc, targetDir, "dir");
  }

  const mode = useCopy ? "copied" : "symlinked";
  if (asJson) {
    console.log(JSON.stringify({ mode, source: pluginSrc, target: targetDir }, null, 2));
  } else {
    console.log(`Installed agy-messenger plugin (${mode}):`);
    console.log(`  Source: ${pluginSrc}`);
    console.log(`  Target: ${targetDir}`);
    console.log("  Note:   Antigravity auto-discovers ~/.gemini/config/plugins/agy-messenger/ without editing config.json.");
  }
}

function main(): void {
  const { command, positionals, flags } = parseArgs(process.argv.slice(2));
  const dataDir = getStringFlag(flags, "data-dir");
  const asJson = Boolean(flags.json);

  try {
    if (command === "help" || command === "--help" || command === "-h") {
      printHelp();
      return;
    }

    if (command === "init") {
      runInit(dataDir, Boolean(flags.force), asJson);
      return;
    }

    if (command === "install") {
      runInstall(flags, asJson);
      return;
    }

    const bus = new MessageBus(dataDir);
    try {
      switch (command) {
        case "status": {
          const sessions = bus.listSessions();
          const inbox = bus.getInbox({
            unread_only: true,
            include_held: true,
            include_held_bodies: true,
            limit: 200,
          });
          const pendingCount = inbox.messages.filter(
            (m) => m.delivery.state === "pending" || m.delivery.state === "dispatched",
          ).length;
          const summary = {
            home: bus.paths.homeDir,
            db: bus.paths.dbPath,
            sessions_count: sessions.length,
            unread_deliverable_count: pendingCount,
            held_owner_count: inbox.held_count,
            held_messages: inbox.held_summaries,
          };
          if (asJson) {
            console.log(JSON.stringify(summary, null, 2));
          } else {
            console.log(`agy-messenger status (${summary.home})`);
            console.log(`  Sessions registered:  ${summary.sessions_count}`);
            console.log(`  Unread deliverable:   ${summary.unread_deliverable_count}`);
            console.log(`  Held (NEEDS-OWNER):   ${summary.held_owner_count}`);
            for (const h of summary.held_messages) {
              console.log(
                `    - ${h.id} (${h.from_project} -> ${h.to_project}) [${h.status} / ${h.hold_reason}] "${h.topic}"`,
              );
            }
          }
          break;
        }

        case "sessions": {
          const project = getStringFlag(flags, "project");
          const sessions = bus.listSessions(project);
          if (asJson) {
            console.log(JSON.stringify({ count: sessions.length, sessions }, null, 2));
          } else if (sessions.length === 0) {
            console.log("No registered sessions.");
          } else {
            for (const s of sessions) {
              console.log(
                `${s.project_alias.padEnd(20)} ${s.conversation_id}  role=${s.role ?? "-"}  accept=${s.accept_incoming}  last_seen=${s.last_seen_at}`,
              );
            }
          }
          break;
        }

        case "inbox": {
          const project = getStringFlag(flags, "project");
          const showAll = Boolean(flags.all);
          const result = bus.getInbox({
            project,
            unread_only: !showAll,
            include_held: true,
            include_held_bodies: true,
            limit: 200,
          });
          if (asJson) {
            console.log(JSON.stringify(result, null, 2));
          } else if (result.messages.length === 0) {
            console.log("Inbox is empty.");
          } else {
            for (const item of result.messages) {
              const m = item.message;
              const d = item.delivery;
              const holdTag = d.state === "held_owner" ? ` [HELD:${d.hold_reason}]` : "";
              console.log(
                `${m.id}  ${m.thread_id}  ${m.from_project} -> ${m.to_project}  [${m.status}/${d.state}]${holdTag}  "${m.topic}"`,
              );
            }
          }
          break;
        }

        case "read": {
          const target = positionals[0];
          if (!target) {
            throw new BusError("INVALID_INPUT", "Usage: agy-messenger read <MSG-ID | THR-ID>");
          }
          const result = bus.readThread({ thread_or_msg_id: target, is_owner: true });
          if (asJson) {
            console.log(JSON.stringify(result, null, 2));
          } else {
            console.log(
              `Thread ${result.thread.thread_id} — "${result.thread.topic}" (hops: ${result.thread.hop_count}/${result.thread.max_hops})`,
            );
            for (const item of result.messages) {
              const m = item.message;
              const d = item.delivery;
              console.log("\n" + "-".repeat(72));
              console.log(
                `${m.id} | ${m.from_project} -> ${m.to_project} | status=${m.status} | delivery=${d.state}${d.hold_reason ? ` (${d.hold_reason})` : ""} | hop=${m.hop_count} | ${m.created_at}`,
              );
              console.log("-".repeat(72));
              console.log(m.body);
            }
          }
          break;
        }

        case "approve": {
          const msgId = positionals[0];
          if (!msgId) {
            throw new BusError("INVALID_INPUT", "Usage: agy-messenger approve <MSG-ID> [--by <name>]");
          }
          const approvedBy = getStringFlag(flags, "by") ?? "owner-cli";
          const result = bus.approveOwnerGate(msgId, approvedBy);
          if (asJson) {
            console.log(JSON.stringify(result, null, 2));
          } else {
            console.log(
              `Approved ${result.message.id} (${result.message.from_project} -> ${result.message.to_project}).`,
            );
            console.log(
              `  Delivery state: ${result.delivery.state} | Thread ${result.thread.thread_id} hop_count reset to ${result.thread.hop_count}`,
            );
          }
          break;
        }

        case "export": {
          const result = bus.exportMarkdown({
            thread_id: getStringFlag(flags, "thread"),
            since: getStringFlag(flags, "since"),
            until: getStringFlag(flags, "until"),
            output_dir: getStringFlag(flags, "output"),
            channel: getStringFlag(flags, "channel"),
            is_owner: true,
          });
          if (asJson) {
            console.log(JSON.stringify(result, null, 2));
          } else {
            console.log(`Exported ${result.exported_count} message(s):`);
            for (const f of result.files) {
              console.log(`  ${f.message_id} -> ${f.file_path}`);
            }
          }
          break;
        }

        default:
          throw new BusError("UNKNOWN_COMMAND", `Unknown command '${command}'. Run 'agy-messenger help'.`);
      }
    } finally {
      bus.close();
    }
  } catch (err) {
    const code = err instanceof BusError ? err.code : "ERROR";
    const message = err instanceof Error ? err.message : String(err);
    if (asJson) {
      console.error(JSON.stringify({ error: code, message }, null, 2));
    } else {
      console.error(`[${code}] ${message}`);
    }
    process.exitCode = 1;
  }
}

main();
