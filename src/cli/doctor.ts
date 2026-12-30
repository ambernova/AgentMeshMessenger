import { accessSync, constants, existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { loadConfig } from "../core/config.js";
import {
  getSchemaVersion,
  hasMessagesFts,
  LATEST_SCHEMA_VERSION,
  openBusDatabase,
} from "../core/db.js";
import { expandTilde, getMessengerPaths } from "../core/paths.js";
import { loadPolicy } from "../core/policy.js";

export type DoctorCheckStatus = "PASS" | "WARN" | "FAIL";

export interface DoctorCheck {
  id: string;
  label: string;
  status: DoctorCheckStatus;
  summary: string;
  details?: Record<string, unknown>;
}

export interface DoctorReport {
  ok: boolean;
  generated_at: string;
  home_dir: string;
  checks: DoctorCheck[];
  summary: {
    pass: number;
    warn: number;
    fail: number;
  };
}

function parseNodeVersion(raw: string): [number, number, number] {
  const cleaned = raw.replace(/^v/, "");
  const parts = cleaned.split(".").map((n) => Number.parseInt(n, 10) || 0);
  return [parts[0] ?? 0, parts[1] ?? 0, parts[2] ?? 0];
}

function checkRuntime(): DoctorCheck {
  const [major, minor, patch] = parseNodeVersion(process.version);
  const meetsMin = major > 22 || (major === 22 && minor >= 5);
  let fts5Ok = false;
  let sqliteError: string | null = null;
  try {
    const mem = new DatabaseSync(":memory:");
    try {
      mem.exec("CREATE VIRTUAL TABLE _doc_fts USING fts5(x);");
      fts5Ok = true;
    } finally {
      mem.close();
    }
  } catch (err) {
    sqliteError = err instanceof Error ? err.message : String(err);
  }

  if (!meetsMin || sqliteError) {
    return {
      id: "runtime",
      label: "Node.js & SQLite FTS5",
      status: "FAIL",
      summary: !meetsMin
        ? `Node ${process.version} is below required >=22.5.0`
        : `node:sqlite / FTS5 check failed: ${sqliteError}`,
      details: {
        node_version: `${major}.${minor}.${patch}`,
        meets_min_version: meetsMin,
        fts5_available: fts5Ok,
      },
    };
  }

  return {
    id: "runtime",
    label: "Node.js & SQLite FTS5",
    status: "PASS",
    summary: `Node ${process.version} with native node:sqlite + FTS5`,
    details: {
      node_version: process.version,
      platform: process.platform,
      fts5_available: fts5Ok,
    },
  };
}

function checkDatabase(dbPath: string): DoctorCheck {
  if (!existsSync(dbPath)) {
    return {
      id: "database",
      label: "SQLite Bus & FTS5 Parity",
      status: "WARN",
      summary: `Database not initialized yet (${dbPath}). Run \`agent-mesh-messenger init\`.`,
      details: { db_path: dbPath, exists: false },
    };
  }

  let db: DatabaseSync | null = null;
  try {
    db = openBusDatabase(dbPath, { skipMigrations: true });
    const modeRow = db.prepare("PRAGMA journal_mode;").get() as
      | { journal_mode: string }
      | undefined;
    const journalMode = (modeRow?.journal_mode ?? "unknown").toLowerCase();
    const quickCheckRow = db.prepare("PRAGMA quick_check;").get() as
      | { quick_check: string }
      | undefined;
    const integrityOk = quickCheckRow?.quick_check === "ok";
    const schemaVersion = getSchemaVersion(db);
    const ftsExists = hasMessagesFts(db);

    const msgCount = (
      db.prepare("SELECT COUNT(*) AS c FROM messages").get() as { c: number }
    ).c;
    let ftsCount: number | null = null;
    if (ftsExists) {
      ftsCount = (
        db.prepare("SELECT COUNT(*) AS c FROM messages_fts").get() as {
          c: number;
        }
      ).c;
    }

    const dbBytes = statSync(dbPath).size;
    const walPath = `${dbPath}-wal`;
    const walBytes = existsSync(walPath) ? statSync(walPath).size : 0;

    if (!integrityOk) {
      return {
        id: "database",
        label: "SQLite Bus & FTS5 Parity",
        status: "FAIL",
        summary: `PRAGMA quick_check failed: ${quickCheckRow?.quick_check ?? "unknown"}`,
        details: { db_path: dbPath, journal_mode: journalMode, schema_version: schemaVersion },
      };
    }

    const ftsParityOk = ftsExists && ftsCount === msgCount;
    const needsMigration = schemaVersion < LATEST_SCHEMA_VERSION;
    if (needsMigration || !ftsParityOk || journalMode !== "wal") {
      const reasons: string[] = [];
      if (journalMode !== "wal") reasons.push(`journal_mode=${journalMode}`);
      if (needsMigration) reasons.push(`schema v${schemaVersion} < v${LATEST_SCHEMA_VERSION}`);
      if (!ftsExists) reasons.push("messages_fts missing");
      else if (ftsCount !== msgCount) reasons.push(`FTS parity ${ftsCount}/${msgCount}`);
      return {
        id: "database",
        label: "SQLite Bus & FTS5 Parity",
        status: "WARN",
        summary: `DB healthy (${msgCount} msgs) — ${reasons.join(", ")}`,
        details: {
          db_path: dbPath,
          journal_mode: journalMode,
          schema_version: schemaVersion,
          latest_schema_version: LATEST_SCHEMA_VERSION,
          messages_count: msgCount,
          fts_count: ftsCount,
          db_bytes: dbBytes,
          wal_bytes: walBytes,
        },
      };
    }

    return {
      id: "database",
      label: "SQLite Bus & FTS5 Parity",
      status: "PASS",
      summary: `WAL active · schema v${schemaVersion} · ${msgCount} msg(s) · FTS5 100% synced · ${(dbBytes / 1024).toFixed(1)} KB`,
      details: {
        db_path: dbPath,
        journal_mode: journalMode,
        schema_version: schemaVersion,
        messages_count: msgCount,
        fts_count: ftsCount,
        db_bytes: dbBytes,
        wal_bytes: walBytes,
      },
    };
  } catch (err) {
    return {
      id: "database",
      label: "SQLite Bus & FTS5 Parity",
      status: "FAIL",
      summary: `Failed to inspect database: ${err instanceof Error ? err.message : String(err)}`,
      details: { db_path: dbPath },
    };
  } finally {
    db?.close();
  }
}

function checkConfigAndMirror(configPath: string): DoctorCheck {
  if (existsSync(configPath)) {
    try {
      JSON.parse(readFileSync(configPath, "utf8"));
    } catch (err) {
      return {
        id: "config",
        label: "Config & Markdown Mirror",
        status: "FAIL",
        summary: `config.json is malformed JSON: ${err instanceof Error ? err.message : String(err)}`,
        details: { config_path: configPath },
      };
    }
  }

  const config = loadConfig(configPath);
  const projectCount = Object.keys(config.projects).length;
  let mirrorWritable: boolean | null = null;
  if (config.mirror.enabled) {
    const rootDir = config.mirror.root_dir
      ? expandTilde(config.mirror.root_dir)
      : "";
    if (!rootDir) {
      return {
        id: "config",
        label: "Config & Markdown Mirror",
        status: "WARN",
        summary: `mirror.enabled=true but mirror.root_dir is empty (${projectCount} project(s) configured)`,
        details: { config_path: configPath, project_count: projectCount, mirror_enabled: true },
      };
    }
    try {
      if (existsSync(rootDir)) {
        accessSync(rootDir, constants.W_OK);
        mirrorWritable = true;
      } else {
        mirrorWritable = false;
      }
    } catch {
      mirrorWritable = false;
    }
    if (mirrorWritable === false) {
      return {
        id: "config",
        label: "Config & Markdown Mirror",
        status: "WARN",
        summary: `Mirror directory not writable or missing: ${rootDir}`,
        details: { config_path: configPath, project_count: projectCount, mirror_root: rootDir },
      };
    }
  }

  return {
    id: "config",
    label: "Config & Markdown Mirror",
    status: "PASS",
    summary: `${projectCount} project(s) · default=${config.default_delivery_mode} · max_hops=${config.max_hops} · mirror=${config.mirror.enabled ? "on" : "off"}`,
    details: {
      config_path: configPath,
      exists: existsSync(configPath),
      project_count: projectCount,
      default_delivery_mode: config.default_delivery_mode,
      max_hops: config.max_hops,
      mirror_enabled: config.mirror.enabled,
      mirror_writable: mirrorWritable,
    },
  };
}

function checkPolicy(policyPath: string): DoctorCheck {
  const loaded = loadPolicy(policyPath);
  if (loaded.loadError) {
    return {
      id: "policy",
      label: "Content & Route Policy (Fail-Closed)",
      status: "FAIL",
      summary: `policy.json failed to parse (sends will fail closed): ${loaded.loadError}`,
      details: { policy_path: policyPath, fail_closed: true },
    };
  }
  const p = loaded.config ?? {};
  const patterns = p.blocked_patterns?.length ?? 0;
  const literals = p.blocked_literals?.length ?? 0;
  const routes =
    (p.route_policies?.length ?? 0) +
    (p.blocked_routes?.length ?? 0) +
    (p.ask_routes?.length ?? 0) +
    (p.allowed_routes?.length ?? 0);

  return {
    id: "policy",
    label: "Content & Route Policy (Fail-Closed)",
    status: "PASS",
    summary: existsSync(policyPath)
      ? `Valid policy.json · ${patterns} pattern(s) · ${literals} literal(s) · ${routes} route rule(s)`
      : "No policy.json yet (defaults active; run `init` to scaffold)",
    details: {
      policy_path: policyPath,
      exists: existsSync(policyPath),
      blocked_patterns: patterns,
      blocked_literals: literals,
      route_rules: routes,
    },
  };
}

function checkGovernanceQueue(dbPath: string): DoctorCheck {
  if (!existsSync(dbPath)) {
    return {
      id: "governance",
      label: "Sessions & Owner Approval Queue",
      status: "PASS",
      summary: "No database yet (0 sessions, 0 held messages)",
    };
  }
  let db: DatabaseSync | null = null;
  try {
    db = openBusDatabase(dbPath, { skipMigrations: true });
    const activeSessions = (
      db
        .prepare(
          "SELECT COUNT(*) AS c FROM sessions WHERE is_subagent = 0 AND is_archived = 0",
        )
        .get() as { c: number }
    ).c;
    const heldCount = (
      db
        .prepare("SELECT COUNT(*) AS c FROM deliveries WHERE state = 'held_owner'")
        .get() as { c: number }
    ).c;
    const pendingPush = (
      db
        .prepare(
          "SELECT COUNT(*) AS c FROM deliveries WHERE effective_mode = 'push' AND state = 'pending'",
        )
        .get() as { c: number }
    ).c;

    return {
      id: "governance",
      label: "Sessions & Owner Approval Queue",
      status: heldCount > 0 ? "WARN" : "PASS",
      summary:
        heldCount > 0
          ? `${activeSessions} active session(s) · ${heldCount} held message(s) awaiting owner approval · ${pendingPush} queued push`
          : `${activeSessions} active session(s) · 0 held messages · ${pendingPush} queued push`,
      details: {
        active_sessions: activeSessions,
        held_messages: heldCount,
        pending_push: pendingPush,
      },
    };
  } catch (err) {
    return {
      id: "governance",
      label: "Sessions & Owner Approval Queue",
      status: "WARN",
      summary: `Could not query sessions/deliveries: ${err instanceof Error ? err.message : String(err)}`,
    };
  } finally {
    db?.close();
  }
}

function checkPlugins(): DoctorCheck {
  const home = homedir();
  const targets = {
    antigravity: existsSync(
      join(home, ".gemini", "config", "plugins", "agy-messenger", "plugin.json"),
    ),
    antigravity_sidecar: existsSync(
      join(home, ".gemini", "config", "sidecars", "agy-messenger-router", "sidecar.json"),
    ),
    claude_code: existsSync(
      join(home, ".claude", "plugins", "agent-mesh-messenger", ".claude-plugin", "plugin.json"),
    ),
    codex: existsSync(
      join(home, ".codex", "plugins", "agent-mesh-messenger", "plugin.json"),
    ),
  };

  const installedList = Object.entries(targets)
    .filter(([, ok]) => ok)
    .map(([k]) => k);

  return {
    id: "plugins",
    label: "Installed Client Plugins & Sidecar",
    status: installedList.length > 0 ? "PASS" : "WARN",
    summary:
      installedList.length > 0
        ? `Installed: ${installedList.join(", ")}`
        : "No client plugins installed yet (run `agent-mesh-messenger install --client all`)",
    details: targets,
  };
}

export function runDoctorReport(dataDir?: string): DoctorReport {
  const paths = getMessengerPaths(dataDir);
  const checks: DoctorCheck[] = [
    checkRuntime(),
    checkDatabase(paths.dbPath),
    checkConfigAndMirror(paths.configPath),
    checkPolicy(paths.policyPath),
    checkGovernanceQueue(paths.dbPath),
    checkPlugins(),
  ];

  const summary = {
    pass: checks.filter((c) => c.status === "PASS").length,
    warn: checks.filter((c) => c.status === "WARN").length,
    fail: checks.filter((c) => c.status === "FAIL").length,
  };

  return {
    ok: summary.fail === 0,
    generated_at: new Date().toISOString(),
    home_dir: paths.homeDir,
    checks,
    summary,
  };
}

export function formatDoctorReport(report: DoctorReport): string {
  const lines: string[] = [
    `AgentMeshMessenger Doctor — ${report.ok ? "HEALTHY" : "ISSUES FOUND"}`,
    `Home: ${report.home_dir}`,
    "",
  ];
  for (const c of report.checks) {
    const icon = c.status === "PASS" ? "✔" : c.status === "WARN" ? "!" : "✘";
    lines.push(`  [${icon} ${c.status}] ${c.label}`);
    lines.push(`           ${c.summary}`);
  }
  lines.push("");
  lines.push(
    `Summary: ${report.summary.pass} passed, ${report.summary.warn} warning(s), ${report.summary.fail} failed`,
  );
  return lines.join("\n");
}
