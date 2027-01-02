import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, join, posix, resolve, win32 } from "node:path";
import { expandTilde } from "./paths.js";
import type {
  AppConfig,
  ClaudePermissionMode,
  ClaudeWakeMode,
  DeliveryMode,
  EffectiveDeliveryMode,
  ExternalPushMode,
  ProjectConfig,
} from "./types.js";

export const DEFAULT_CONFIG: AppConfig = {
  default_delivery_mode: "passive",
  max_hops: 4,
  hop_window_minutes: 10,
  inline_body_limit_bytes: 2048,
  inline_batch_limit_bytes: 6144,
  projects: {},
  mirror: {
    enabled: false,
    default_channel: "general",
    filename_template: "YYYY-MM-DD-<NN>-<from>-to-<to>-<slug>.md",
  },
  router: {
    poll_interval_ms: 2000,
    backoff_seconds: [5, 15, 30],
    max_attempts: 20,
    as_user: false,
    spawn_model: "flash",
    external_push_mode: "passive",
    notify_on_held: true,
    notify_on_external_wake: true,
    notify_sound: true,
    notify_renudge_minutes: 15,
    ui_port: 4789,
    claude_wake_mode: "bg",
    claude_permission_mode: "acceptEdits",
    external_busy_stale_seconds: 600,
  },
  retention: {
    archive_after_days: 30,
    purge_after_days: 180,
    auto_run_in_router: true,
    export_markdown_before_purge: true,
    prune_stale_sessions_after_days: 14,
  },
};

export function loadConfig(configPath: string): AppConfig {
  if (!existsSync(configPath)) {
    return structuredClone(DEFAULT_CONFIG);
  }
  const raw = readFileSync(configPath, "utf8");
  const parsed = JSON.parse(raw) as Partial<AppConfig>;

  const defaultMode: EffectiveDeliveryMode =
    parsed.default_delivery_mode === "push" ? "push" : "passive";

  const projects: Record<string, ProjectConfig> = {};
  if (parsed.projects && typeof parsed.projects === "object") {
    for (const [alias, proj] of Object.entries(parsed.projects)) {
      if (!proj || typeof proj !== "object") continue;
      projects[alias] = {
        paths: Array.isArray(proj.paths) ? proj.paths.map((p) => normalizePath(p)) : [],
        delivery_mode: proj.delivery_mode === "push" || proj.delivery_mode === "passive"
          ? proj.delivery_mode
          : undefined,
        external_push_mode:
          proj.external_push_mode === "passive" ||
          proj.external_push_mode === "notify" ||
          proj.external_push_mode === "wake"
            ? proj.external_push_mode
            : undefined,
        max_hops:
          typeof proj.max_hops === "number" &&
          Number.isInteger(proj.max_hops) &&
          proj.max_hops >= 1 &&
          proj.max_hops <= 200
            ? proj.max_hops
            : undefined,
        allow_push: typeof proj.allow_push === "boolean" ? proj.allow_push : undefined,
        allow_spawn_conversation:
          typeof proj.allow_spawn_conversation === "boolean"
            ? proj.allow_spawn_conversation
            : false,
        project_id: typeof proj.project_id === "string" ? proj.project_id : undefined,
        default_channel:
          typeof proj.default_channel === "string" ? proj.default_channel : undefined,
        default_role:
          typeof proj.default_role === "string" && proj.default_role.trim().length > 0
            ? proj.default_role.trim()
            : undefined,
        group:
          typeof proj.group === "string" && proj.group.trim().length > 0
            ? proj.group.trim()
            : undefined,
      };
    }
  }

  return {
    default_delivery_mode: defaultMode,
    max_hops:
      typeof parsed.max_hops === "number" && Number.isInteger(parsed.max_hops) && parsed.max_hops > 0
        ? parsed.max_hops
        : DEFAULT_CONFIG.max_hops,
    hop_window_minutes:
      typeof parsed.hop_window_minutes === "number" &&
      Number.isInteger(parsed.hop_window_minutes) &&
      parsed.hop_window_minutes >= 0 &&
      parsed.hop_window_minutes <= 1440
        ? parsed.hop_window_minutes
        : DEFAULT_CONFIG.hop_window_minutes,
    inline_body_limit_bytes:
      typeof parsed.inline_body_limit_bytes === "number" && parsed.inline_body_limit_bytes > 0
        ? parsed.inline_body_limit_bytes
        : DEFAULT_CONFIG.inline_body_limit_bytes,
    inline_batch_limit_bytes:
      typeof parsed.inline_batch_limit_bytes === "number" && parsed.inline_batch_limit_bytes > 0
        ? parsed.inline_batch_limit_bytes
        : DEFAULT_CONFIG.inline_batch_limit_bytes,
    projects,
    mirror: {
      enabled: Boolean(parsed.mirror?.enabled),
      root_dir: parsed.mirror?.root_dir
        ? normalizePath(parsed.mirror.root_dir)
        : undefined,
      default_channel: parsed.mirror?.default_channel ?? DEFAULT_CONFIG.mirror.default_channel,
      channel_map: parsed.mirror?.channel_map ?? {},
      filename_template:
        parsed.mirror?.filename_template ?? DEFAULT_CONFIG.mirror.filename_template,
    },
    router: {
      poll_interval_ms:
        typeof parsed.router?.poll_interval_ms === "number" &&
        parsed.router.poll_interval_ms >= 200
          ? parsed.router.poll_interval_ms
          : DEFAULT_CONFIG.router.poll_interval_ms,
      backoff_seconds:
        Array.isArray(parsed.router?.backoff_seconds) &&
        parsed.router.backoff_seconds.length > 0 &&
        parsed.router.backoff_seconds.every((n) => typeof n === "number" && n > 0)
          ? parsed.router.backoff_seconds
          : [...DEFAULT_CONFIG.router.backoff_seconds],
      max_attempts:
        typeof parsed.router?.max_attempts === "number" &&
        Number.isInteger(parsed.router.max_attempts) &&
        parsed.router.max_attempts > 0
          ? parsed.router.max_attempts
          : DEFAULT_CONFIG.router.max_attempts,
      as_user: Boolean(parsed.router?.as_user),
      spawn_model:
        typeof parsed.router?.spawn_model === "string" && parsed.router.spawn_model.trim()
          ? parsed.router.spawn_model.trim()
          : DEFAULT_CONFIG.router.spawn_model,
      external_push_mode: parseExternalPushMode(
        parsed.router?.external_push_mode,
        DEFAULT_CONFIG.router.external_push_mode,
      ),
      notify_on_held:
        typeof parsed.router?.notify_on_held === "boolean"
          ? parsed.router.notify_on_held
          : DEFAULT_CONFIG.router.notify_on_held,
      notify_on_external_wake:
        typeof parsed.router?.notify_on_external_wake === "boolean"
          ? parsed.router.notify_on_external_wake
          : DEFAULT_CONFIG.router.notify_on_external_wake,
      notify_sound:
        typeof parsed.router?.notify_sound === "boolean"
          ? parsed.router.notify_sound
          : DEFAULT_CONFIG.router.notify_sound,
      notify_renudge_minutes:
        typeof parsed.router?.notify_renudge_minutes === "number" &&
        Number.isInteger(parsed.router.notify_renudge_minutes) &&
        parsed.router.notify_renudge_minutes >= 0
          ? parsed.router.notify_renudge_minutes
          : DEFAULT_CONFIG.router.notify_renudge_minutes,
      ui_port:
        typeof parsed.router?.ui_port === "number" &&
        Number.isInteger(parsed.router.ui_port) &&
        parsed.router.ui_port >= 0 &&
        parsed.router.ui_port <= 65535
          ? parsed.router.ui_port
          : DEFAULT_CONFIG.router.ui_port,
      claude_wake_mode: parseClaudeWakeMode(
        parsed.router?.claude_wake_mode,
        DEFAULT_CONFIG.router.claude_wake_mode,
      ),
      claude_permission_mode: parseClaudePermissionMode(
        parsed.router?.claude_permission_mode,
        DEFAULT_CONFIG.router.claude_permission_mode,
      ),
      external_busy_stale_seconds:
        typeof parsed.router?.external_busy_stale_seconds === "number" &&
        Number.isInteger(parsed.router.external_busy_stale_seconds) &&
        parsed.router.external_busy_stale_seconds >= 30
          ? parsed.router.external_busy_stale_seconds
          : DEFAULT_CONFIG.router.external_busy_stale_seconds,
    },
    retention: {
      archive_after_days:
        typeof parsed.retention?.archive_after_days === "number" &&
        Number.isInteger(parsed.retention.archive_after_days) &&
        parsed.retention.archive_after_days >= 0
          ? parsed.retention.archive_after_days
          : DEFAULT_CONFIG.retention.archive_after_days,
      purge_after_days:
        typeof parsed.retention?.purge_after_days === "number" &&
        Number.isInteger(parsed.retention.purge_after_days) &&
        parsed.retention.purge_after_days >= 0
          ? parsed.retention.purge_after_days
          : DEFAULT_CONFIG.retention.purge_after_days,
      auto_run_in_router:
        typeof parsed.retention?.auto_run_in_router === "boolean"
          ? parsed.retention.auto_run_in_router
          : DEFAULT_CONFIG.retention.auto_run_in_router,
      export_markdown_before_purge:
        typeof parsed.retention?.export_markdown_before_purge === "boolean"
          ? parsed.retention.export_markdown_before_purge
          : DEFAULT_CONFIG.retention.export_markdown_before_purge,
      prune_stale_sessions_after_days:
        typeof parsed.retention?.prune_stale_sessions_after_days === "number" &&
        Number.isInteger(parsed.retention.prune_stale_sessions_after_days) &&
        parsed.retention.prune_stale_sessions_after_days >= 0
          ? parsed.retention.prune_stale_sessions_after_days
          : DEFAULT_CONFIG.retention.prune_stale_sessions_after_days,
    },
  };
}

export function isWindowsStylePath(inputPath: string): boolean {
  return /^[a-zA-Z]:[\\/]/.test(inputPath) || inputPath.startsWith("\\\\");
}

/**
 * Cross-platform path normalizer supporting POSIX and Windows paths cleanly.
 */
export function normalizePath(inputPath: string): string {
  const expanded = expandTilde(inputPath.trim());
  if (isWindowsStylePath(expanded)) {
    const normalized = win32.normalize(expanded);
    // Preserve drive roots like "C:\" while stripping trailing separators elsewhere
    if (/^[a-zA-Z]:\\$/.test(normalized)) {
      return normalized;
    }
    return normalized.replace(/[\\]+$/, "");
  }
  const resolved = process.platform === "win32" ? win32.resolve(expanded) : resolve(expanded);
  if (/^[a-zA-Z]:\\$/.test(resolved) || resolved === "/") {
    return resolved;
  }
  return resolved.replace(/[\\/]+$/, "");
}

export function isPathWithinPrefix(candidate: string, prefix: string): boolean {
  const winMode =
    process.platform === "win32" ||
    isWindowsStylePath(candidate) ||
    isWindowsStylePath(prefix);

  if (winMode) {
    const c = candidate.replace(/\//g, "\\").toLowerCase();
    const p = prefix.replace(/\//g, "\\").toLowerCase();
    if (c === p) return true;
    const sepPrefix = p.endsWith("\\") ? p : `${p}\\`;
    return c.startsWith(sepPrefix);
  }

  if (candidate === prefix) return true;
  const sepPrefix = prefix.endsWith("/") ? prefix : `${prefix}/`;
  return candidate.startsWith(sepPrefix);
}

function crossPlatformBasename(p: string): string {
  if (isWindowsStylePath(p)) {
    return win32.basename(p);
  }
  return p.includes("/") ? posix.basename(p) : basename(p);
}

/**
 * If `dirPath` is a git worktree (e.g. `<repo>/.claude/worktrees/<branch>`,
 * `<repo>/.codex/worktrees/<branch>`, or an external `git worktree add` directory
 * whose `.git` file points to `<repo>/.git/worktrees/<name>`), return `<repo>`.
 */
export function resolveWorktreeMainRepo(dirPath: string): string | null {
  const normalized = normalizePath(dirPath);
  // 1. Embedded .claude/worktrees/<name> or .codex/worktrees/<name>
  const embeddedMatch = normalized.match(
    /^(.+?)[\\/]\.(?:claude|codex)[\\/]worktrees[\\/][^\\/]+(?:[\\/].*)?$/i,
  );
  if (embeddedMatch?.[1]) {
    return normalizePath(embeddedMatch[1]);
  }

  // 2. Standard git worktree: `.git` is a file containing `gitdir: <repo>/.git/worktrees/<name>`
  try {
    const gitMarker = join(normalized, ".git");
    if (existsSync(gitMarker) && statSync(gitMarker).isFile()) {
      const text = readFileSync(gitMarker, "utf8");
      const gitdirMatch = text.match(/^gitdir:\s*(.+)$/im);
      if (gitdirMatch?.[1]) {
        const rawGitDir = gitdirMatch[1].trim();
        const absGitDir = normalizePath(
          rawGitDir.startsWith("/") || isWindowsStylePath(rawGitDir)
            ? rawGitDir
            : resolve(normalized, rawGitDir),
        );
        const mainMatch = absGitDir.match(
          /^(.+?)[\\/]\.git[\\/]worktrees[\\/][^\\/]+[\\/]?$/i,
        );
        if (mainMatch?.[1]) {
          return normalizePath(mainMatch[1]);
        }
      }
    }
  } catch {
    // Best-effort filesystem check; never fail alias resolution
  }

  return null;
}

export function slugifyAlias(name: string): string {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug.length > 0 ? slug : "unknown";
}

/**
 * Resolve a canonical project alias from workspacePaths and cwd using
 * longest-prefix matching against config.projects (including git worktree
 * parent repositories), falling back to the main repo's basename.
 */
export function resolveProjectAlias(
  workspacePaths: string[],
  cwd: string | undefined,
  config: AppConfig,
): string {
  const rawCandidates = [
    ...workspacePaths.filter((p) => typeof p === "string" && p.trim().length > 0),
    ...(cwd && cwd.trim().length > 0 ? [cwd] : []),
  ].map((p) => normalizePath(p));

  const expandedCandidates: string[] = [];
  for (const c of rawCandidates) {
    expandedCandidates.push(c);
    const mainRepo = resolveWorktreeMainRepo(c);
    if (mainRepo && mainRepo !== c) {
      expandedCandidates.push(mainRepo);
    }
  }

  let bestAlias: string | null = null;
  let bestPrefixLen = -1;

  for (const candidate of expandedCandidates) {
    for (const [alias, proj] of Object.entries(config.projects)) {
      for (const prefix of proj.paths) {
        if (isPathWithinPrefix(candidate, prefix)) {
          if (prefix.length > bestPrefixLen) {
            bestPrefixLen = prefix.length;
            bestAlias = alias;
          }
        }
      }
    }
  }

  if (bestAlias) {
    return bestAlias;
  }

  const primary = rawCandidates[0];
  if (!primary) {
    return "unknown";
  }
  const canonicalPrimary = resolveWorktreeMainRepo(primary) ?? primary;
  return slugifyAlias(crossPlatformBasename(canonicalPrimary));
}

export function resolveExternalPushMode(
  toProject: string,
  config: AppConfig,
): ExternalPushMode {
  const proj = config.projects[toProject];
  if (proj?.external_push_mode) {
    return proj.external_push_mode;
  }
  return config.router.external_push_mode;
}

function parseExternalPushMode(
  raw: unknown,
  fallback: ExternalPushMode,
): ExternalPushMode {
  if (raw === "passive" || raw === "notify" || raw === "wake") {
    return raw;
  }
  return fallback;
}

function parseClaudeWakeMode(
  raw: unknown,
  fallback: ClaudeWakeMode,
): ClaudeWakeMode {
  if (raw === "bg" || raw === "print") {
    return raw;
  }
  return fallback;
}

function parseClaudePermissionMode(
  raw: unknown,
  fallback: ClaudePermissionMode,
): ClaudePermissionMode {
  if (
    raw === "acceptEdits" ||
    raw === "auto" ||
    raw === "plan" ||
    raw === "manual" ||
    raw === "dontAsk"
  ) {
    return raw;
  }
  return fallback;
}

export function resolveProjectMaxHops(
  toProject: string,
  fromProject: string,
  config: AppConfig,
): number {
  const toOverride = config.projects[toProject]?.max_hops;
  if (typeof toOverride === "number" && Number.isInteger(toOverride) && toOverride >= 1) {
    return toOverride;
  }
  const fromOverride = config.projects[fromProject]?.max_hops;
  if (typeof fromOverride === "number" && Number.isInteger(fromOverride) && fromOverride >= 1) {
    return fromOverride;
  }
  return config.max_hops;
}

export function resolveEffectiveDeliveryMode(
  requested: DeliveryMode,
  targetProject: string,
  config: AppConfig,
): EffectiveDeliveryMode {
  const targetCfg = config.projects[targetProject];
  const pushAllowed = targetCfg?.allow_push !== false;

  if (requested === "passive") {
    return "passive";
  }
  if (requested === "push") {
    return pushAllowed ? "push" : "passive";
  }

  // requested === "auto"
  const preferred = targetCfg?.delivery_mode ?? config.default_delivery_mode;
  if (preferred === "push" && pushAllowed) {
    return "push";
  }
  return "passive";
}
