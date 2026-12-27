import { closeSync, constants, mkdirSync, openSync, writeSync } from "node:fs";
import { join, resolve } from "node:path";
import type { AppConfig, MessageRecord } from "./types.js";

function sanitizeSegment(value: string, fallback: string): string {
  const clean = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/\.{2,}/g, "-")
    .replace(/^-+|-+$/g, "");
  return clean.length > 0 ? clean.slice(0, 48) : fallback;
}

function escapeYamlScalar(value: string): string {
  if (/^[a-zA-Z0-9._:/-]+$/.test(value)) {
    return value;
  }
  return JSON.stringify(value);
}

export function renderMarkdownMemo(message: MessageRecord): string {
  const lines = [
    "---",
    `id: ${escapeYamlScalar(message.id)}`,
    `thread_id: ${escapeYamlScalar(message.thread_id)}`,
    ...(message.ref_id ? [`ref_id: ${escapeYamlScalar(message.ref_id)}`] : []),
    `from_project: ${escapeYamlScalar(message.from_project)}`,
    `from_conversation_id: ${escapeYamlScalar(message.from_conversation_id)}`,
    `to_project: ${escapeYamlScalar(message.to_project)}`,
    ...(message.to_conversation_id
      ? [`to_conversation_id: ${escapeYamlScalar(message.to_conversation_id)}`]
      : []),
    ...(message.to_role ? [`to_role: ${escapeYamlScalar(message.to_role)}`] : []),
    `topic: ${escapeYamlScalar(message.topic)}`,
    `status: ${escapeYamlScalar(message.status)}`,
    `hop_count: ${message.hop_count}`,
    `created_at: ${escapeYamlScalar(message.created_at)}`,
    "---",
    "",
    `# ${message.id}: ${message.topic}`,
    "",
    message.body.trimEnd(),
    "",
  ];
  return lines.join("\n");
}

function resolveChannel(message: MessageRecord, config: AppConfig): string {
  const map = config.mirror.channel_map ?? {};
  const mapped =
    map[message.to_project] ??
    map[message.from_project] ??
    config.projects[message.to_project]?.default_channel ??
    config.mirror.default_channel ??
    "general";
  return sanitizeSegment(mapped, "general");
}

export interface MirrorWriteOptions {
  rootDir: string;
  channel?: string;
}

/**
 * Append-only Markdown writer using O_CREAT | O_EXCL so an existing memo file
 * is never overwritten, even under concurrent calls.
 */
export function writeAppendOnlyMarkdown(
  message: MessageRecord,
  config: AppConfig,
  override?: MirrorWriteOptions,
): string {
  const rootDir = resolve(override?.rootDir ?? config.mirror.root_dir ?? "");
  if (!rootDir) {
    throw new Error("Markdown mirror root_dir is not configured.");
  }

  const channel = sanitizeSegment(
    override?.channel ?? resolveChannel(message, config),
    "general",
  );
  const targetDir = join(rootDir, channel);
  mkdirSync(targetDir, { recursive: true });

  const datePart = message.created_at.slice(0, 10); // YYYY-MM-DD
  const fromSlug = sanitizeSegment(message.from_project, "from");
  const toSlug = sanitizeSegment(message.to_project, "to");
  const topicSlug = sanitizeSegment(message.topic, "memo");
  const content = renderMarkdownMemo(message);

  for (let seq = 1; seq <= 9999; seq++) {
    const nn = String(seq).padStart(2, "0");
    const filename = `${datePart}-${nn}-${fromSlug}-to-${toSlug}-${topicSlug}.md`;
    const filePath = join(targetDir, filename);
    try {
      const fd = openSync(
        filePath,
        constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY,
        0o644,
      );
      try {
        writeSync(fd, content, 0, "utf8");
      } finally {
        closeSync(fd);
      }
      return filePath;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "EEXIST") {
        continue;
      }
      throw err;
    }
  }

  throw new Error(`Exceeded max sequence slots (9999) for ${datePart} in ${targetDir}`);
}
