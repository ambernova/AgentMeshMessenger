import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { getMessengerPaths } from "../core/paths.js";
import type {
  ClaudePermissionMode,
  ClaudeWakeMode,
  SessionRecord,
} from "../core/types.js";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface ExternalWakeRequest {
  clientType: string;
  nativeSessionId: string;
  conversationId: string;
  cwd: string;
  prompt: string;
  claudeWakeMode: ClaudeWakeMode;
  claudePermissionMode: ClaudePermissionMode;
}

export interface ExternalWakeResult {
  method: string;
  output?: string;
}

export interface OsNotificationRequest {
  title: string;
  subtitle: string;
  body: string;
  /** Tier-1 ('critical') plays sound & requests high priority; Tier-2 ('normal') is silent/subtle. */
  urgency?: "critical" | "normal";
  /** Play notification sound when urgency === 'critical' (default true). */
  sound?: boolean;
  /** Optional deep-link URL opened when clicking the notification (supported by AgentMeshTray & terminal-notifier). */
  openUrl?: string;
  /** Optional deduplication group ID for notification banners. */
  group?: string;
  /** Optional message ID for native inline Approve/Review actions in AgentMeshTray. */
  msgId?: string;
  /** Optional notification category ('OWNER_APPROVAL' enables inline Approve button on macOS). */
  category?: "OWNER_APPROVAL" | "INFO";
}

export interface LiveExternalTurnStatus {
  state: "running" | "idle" | "unknown";
  turn_id?: string | null;
  started_at?: string | null;
  completed_at?: string | null;
  source: string;
}

export interface ExternalStatusProbeRequest {
  clientType: string;
  nativeSessionId: string;
  conversationId: string;
  cwd?: string;
}

export interface ExternalDispatcher {
  wakeSession(req: ExternalWakeRequest): Promise<ExternalWakeResult>;
  sendOsNotification(req: OsNotificationRequest): Promise<boolean>;
  probeSessionStatus?(
    req: ExternalStatusProbeRequest,
  ): Promise<LiveExternalTurnStatus | null>;
}

/**
 * Extracts a native Claude Code or Codex session UUID from our stored
 * conversation_id (e.g., "claude-<uuid>", "codex-<uuid>", or raw "<uuid>").
 * Returns null for synthetic fallback IDs like "codex-a9fee382" or Cursor.
 */
export function extractNativeSessionId(session: SessionRecord): string | null {
  const raw = session.conversation_id.trim();
  if (!raw) return null;
  if (session.client_type === "claude-code") {
    const stripped = raw.startsWith("claude-") ? raw.slice("claude-".length) : raw;
    return UUID_RE.test(stripped) ? stripped : null;
  }
  if (session.client_type === "codex") {
    const stripped = raw.startsWith("codex-") ? raw.slice("codex-".length) : raw;
    return UUID_RE.test(stripped) ? stripped : null;
  }
  return null;
}

/**
 * Returns true if an external session is actively mid-turn (hook-reported
 * RUN_STATE_RUNNING) and that state has not gone stale (e.g. from a crash
 * before Stop fired).
 */
export function isExternalSessionBusy(
  session: SessionRecord,
  nowMs: number,
  staleSeconds: number,
): boolean {
  if (
    session.live_run_state !== "RUN_STATE_RUNNING" &&
    session.live_run_state !== "RUN_STATE_CANCELLING"
  ) {
    return false;
  }
  const stamp = session.live_state_updated_at ?? session.last_seen_at;
  const stampMs = Date.parse(stamp);
  if (Number.isNaN(stampMs)) {
    return false;
  }
  return nowMs - stampMs < staleSeconds * 1000;
}

function execFileAsync(
  command: string,
  args: string[],
  options: { cwd?: string; timeoutMs?: number },
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolvePromise, reject) => {
    execFile(
      command,
      args,
      {
        cwd: options.cwd && existsSync(options.cwd) ? options.cwd : undefined,
        timeout: options.timeoutMs ?? 20_000,
        maxBuffer: 1024 * 1024,
        env: process.env,
      },
      (err, stdout, stderr) => {
        if (err) {
          const detail = (stderr || stdout || err.message).trim();
          reject(new Error(`${command} failed: ${detail}`));
          return;
        }
        resolvePromise({ stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
      },
    );
  });
}

function spawnDetached(
  command: string,
  args: string[],
  cwd?: string,
): Promise<void> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, {
      cwd: cwd && existsSync(cwd) ? cwd : undefined,
      detached: true,
      stdio: "ignore",
      env: process.env,
    });
    let settled = false;
    child.once("error", (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
    child.once("spawn", () => {
      if (!settled) {
        settled = true;
        child.unref();
        resolvePromise();
      }
    });
  });
}

export function epochToIso(raw: number | string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null;
  const num = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(num) || num <= 0) return null;
  // Codex stores unix seconds; defensively accept ms if > 1e12
  const ms = num > 1e12 ? num : num * 1000;
  return new Date(ms).toISOString();
}

export function probeCodexThreadHistoryStatus(
  nativeSessionId: string,
  codexHomeDir?: string,
): LiveExternalTurnStatus | null {
  const baseDir =
    codexHomeDir?.trim() ||
    process.env.AGY_CODEX_HOME?.trim() ||
    process.env.CODEX_HOME?.trim() ||
    join(homedir(), ".codex");
  const historyDbPath = join(baseDir, "thread_history_1.sqlite");
  if (!existsSync(historyDbPath)) {
    return null;
  }
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(historyDbPath, { readOnly: true });
    const row = db
      .prepare(
        `SELECT turn_id, status, started_at, completed_at
         FROM thread_turns
         WHERE thread_id = ?
         ORDER BY rollout_ordinal DESC
         LIMIT 1`,
      )
      .get(nativeSessionId) as
      | {
          turn_id?: string | null;
          status?: string | null;
          started_at?: number | null;
          completed_at?: number | null;
        }
      | undefined;
    if (!row || !row.status) {
      return null;
    }
    const status = String(row.status);
    if (status === "inProgress") {
      return {
        state: "running",
        turn_id: row.turn_id ?? null,
        started_at: epochToIso(row.started_at),
        completed_at: null,
        source: "codex-thread-history",
      };
    }
    if (
      status === "completed" ||
      status === "failed" ||
      status === "interrupted"
    ) {
      return {
        state: "idle",
        turn_id: row.turn_id ?? null,
        started_at: epochToIso(row.started_at),
        completed_at: epochToIso(row.completed_at),
        source: "codex-thread-history",
      };
    }
    return {
      state: "unknown",
      turn_id: row.turn_id ?? null,
      started_at: epochToIso(row.started_at),
      completed_at: epochToIso(row.completed_at),
      source: "codex-thread-history",
    };
  } catch {
    return null;
  } finally {
    try {
      db?.close();
    } catch {
      // ignore close error
    }
  }
}

export class LiveExternalDispatcher implements ExternalDispatcher {
  private readonly homeDir?: string;

  constructor(homeDir?: string) {
    this.homeDir = homeDir;
  }

  async probeSessionStatus(
    req: ExternalStatusProbeRequest,
  ): Promise<LiveExternalTurnStatus | null> {
    if (req.clientType === "codex" && req.nativeSessionId) {
      return probeCodexThreadHistoryStatus(req.nativeSessionId);
    }
    return null;
  }

  private tryEnqueueMacosTrayNotification(payload: {
    id: string;
    title: string;
    subtitle: string;
    body: string;
    urgency: "critical" | "normal";
    sound: boolean;
    open_url?: string;
    msg_id?: string;
    category?: string;
  }): boolean {
    try {
      const { homeDir } = getMessengerPaths(this.homeDir);
      const hbPath = join(homeDir, "tray-heartbeat.json");
      if (!existsSync(hbPath)) return false;
      const hb = JSON.parse(readFileSync(hbPath, "utf8")) as {
        updated_at_ms?: number;
      };
      if (
        typeof hb.updated_at_ms !== "number" ||
        Date.now() - hb.updated_at_ms > 20_000
      ) {
        return false;
      }

      const queueDir = join(homeDir, "tray-notifications");
      mkdirSync(queueDir, { recursive: true });
      const baseName = `${Date.now()}-${randomBytes(4).toString("hex")}`;
      const tmpPath = join(queueDir, `.${baseName}.tmp`);
      const finalPath = join(queueDir, `${baseName}.json`);
      writeFileSync(tmpPath, `${JSON.stringify(payload)}\n`, {
        encoding: "utf8",
        mode: 0o600,
      });
      renameSync(tmpPath, finalPath);
      return true;
    } catch {
      return false;
    }
  }

  async wakeSession(req: ExternalWakeRequest): Promise<ExternalWakeResult> {
    if (req.clientType === "codex") {
      // Primary: native `codex queue --thread <uuid> --message <prompt> --resume`
      const queueArgs = [
        "queue",
        "--thread",
        req.nativeSessionId,
        "--message",
        req.prompt,
        "--resume",
      ];
      if (req.cwd && existsSync(req.cwd)) {
        queueArgs.push("-C", req.cwd);
      }
      try {
        const res = await execFileAsync("codex", queueArgs, {
          cwd: req.cwd,
          timeoutMs: 25_000,
        });
        return {
          method: "codex-queue-resume",
          output: res.stdout.trim().slice(0, 300),
        };
      } catch (queueErr) {
        // Fallback: detached `codex exec resume <uuid> <prompt>`
        try {
          await spawnDetached(
            "codex",
            ["exec", "resume", req.nativeSessionId, req.prompt],
            req.cwd,
          );
          return {
            method: "codex-exec-resume",
            output: `fallback after queue error: ${queueErr instanceof Error ? queueErr.message : String(queueErr)}`.slice(0, 300),
          };
        } catch (execErr) {
          throw new Error(
            `Codex wake failed (queue: ${queueErr instanceof Error ? queueErr.message : String(queueErr)}; exec resume: ${execErr instanceof Error ? execErr.message : String(execErr)})`,
          );
        }
      }
    }

    if (req.clientType === "claude-code") {
      // Never spawn `claude --bg --resume` or `claude -p --resume` against an open
      // Claude Desktop / CLI session (it forks competing copies and can collide with edits).
      // Claude Code autonomous wake is handled in-place by the `asyncRewake: true` hook waiter.
      throw new Error(
        `CLAUDE_CLI_WAKE_RETIRED: Claude Code wake uses the native asyncRewake hook waiter rather than spawning claude CLI copies (session ${req.nativeSessionId}).`,
      );
    }

    throw new Error(
      `Unsupported external client for auto-wake: '${req.clientType}'`,
    );
  }

  async sendOsNotification(req: OsNotificationRequest): Promise<boolean> {
    if (process.env.AGY_DISABLE_OS_NOTIFY === "1") {
      return false;
    }
    const clean = (s: string, max: number) =>
      s.replace(/[\r\n]+/g, " ").trim().slice(0, max);
    const title = clean(req.title, 100);
    const subtitle = clean(req.subtitle, 120);
    const body = clean(req.body, 200);
    const isCritical = req.urgency === "critical";
    const playSound = isCritical && req.sound !== false;
    const openUrl =
      req.openUrl && /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?\//i.test(req.openUrl)
        ? req.openUrl
        : undefined;

    try {
      if (process.platform === "darwin") {
        // 1. Best path: route through native AgentMeshTray.app (clickable UNUserNotificationCenter,
        //    never opens Script Editor, supports inline Review / Approve buttons)
        const queued = this.tryEnqueueMacosTrayNotification({
          id: clean(req.group || `agentmesh-${Date.now()}-${randomBytes(3).toString("hex")}`, 80),
          title,
          subtitle,
          body,
          urgency: isCritical ? "critical" : "normal",
          sound: playSound,
          open_url: openUrl,
          msg_id: req.msgId,
          category: req.category,
        });
        if (queued) {
          return true;
        }
        if (process.execArgv.includes("--test")) {
          return false;
        }
        // 2. Fallback: terminal-notifier when installed (also clickable, never opens Script Editor)
        if (openUrl) {
          try {
            const tnArgs = [
              "-title",
              title,
              "-subtitle",
              subtitle,
              "-message",
              body,
              "-open",
              openUrl,
            ];
            if (req.group) {
              tnArgs.push("-group", clean(req.group, 80));
            }
            if (playSound) {
              tnArgs.push("-sound", "Glass");
            }
            await execFileAsync("terminal-notifier", tnArgs, { timeoutMs: 5_000 });
            return true;
          } catch {
            // Fall through to built-in osascript when terminal-notifier is not installed
          }
        }
        // 3. Last resort when neither AgentMeshTray nor terminal-notifier is running
        const script = playSound
          ? 'on run argv\ndisplay notification (item 1 of argv) with title (item 2 of argv) subtitle (item 3 of argv) sound name "Glass"\nend run'
          : "on run argv\ndisplay notification (item 1 of argv) with title (item 2 of argv) subtitle (item 3 of argv)\nend run";
        await execFileAsync(
          "osascript",
          ["-e", script, body, title, subtitle],
          { timeoutMs: 5_000 },
        );
        return true;
      }
      if (process.execArgv.includes("--test")) {
        return false;
      }
      if (process.platform === "linux") {
        const nsArgs = [
          ...(isCritical ? ["-u", "critical"] : ["-u", "normal"]),
          title,
          `${subtitle ? `${subtitle}\n` : ""}${body}`,
        ];
        await execFileAsync("notify-send", nsArgs, { timeoutMs: 5_000 });
        return true;
      }
      return false;
    } catch {
      // OS notifications are strictly best-effort and must never disrupt the router
      return false;
    }
  }
}
