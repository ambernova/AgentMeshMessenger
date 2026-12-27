import type { PreInvocationCheckResult } from "../core/bus.js";
import type { AppConfig, MessageWithDelivery } from "../core/types.js";

export interface HookStdinPayload {
  conversationId?: string;
  workspacePaths?: string[];
  transcriptPath?: string;
  artifactDirectoryPath?: string;
  modelName?: string;
  lastUserInput?: string;
  hookEventName?: string;
  cwd?: string;
  invocationNum?: number;
  initialNumSteps?: number;
}

export interface InjectSystemMessageStep {
  systemMessage: {
    systemMessage: string;
    metadata?: {
      user_markdown?: string;
    };
  };
}

export interface HookStdoutPayload {
  injectSteps?: InjectSystemMessageStep[];
}

export function readStdinJson<T>(): Promise<T> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    process.stdin.on("data", (chunk: Buffer | string) => {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
    });
    process.stdin.on("end", () => {
      try {
        const raw = Buffer.concat(chunks).toString("utf8").trim();
        if (!raw) {
          resolve({} as T);
          return;
        }
        resolve(JSON.parse(raw) as T);
      } catch (err) {
        reject(err);
      }
    });
    process.stdin.on("error", reject);
  });
}

function formatDeliverableMessages(
  items: MessageWithDelivery[],
  config: AppConfig,
): { modelText: string; userMarkdown: string } {
  const inlineLimit = config.inline_body_limit_bytes;
  const batchLimit = config.inline_batch_limit_bytes;

  const modelLines: string[] = [
    `[agy-messenger] You have ${items.length} new inter-project message${items.length === 1 ? "" : "s"}:`,
    "",
  ];
  const bannerLines: string[] = [
    `**agy-messenger** — ${items.length} new inter-project message${items.length === 1 ? "" : "s"} received:`,
  ];

  let batchBytesUsed = 0;

  for (const item of items) {
    const m = item.message;
    const bodyBytes = Buffer.byteLength(m.body, "utf8");
    const canInline =
      bodyBytes <= inlineLimit && batchBytesUsed + bodyBytes <= batchLimit;

    modelLines.push(
      `### ${m.id} | thread: ${m.thread_id} | from: ${m.from_project} | status: ${m.status} | topic: ${m.topic}`,
    );
    if (m.ref_id) {
      modelLines.push(`In-Reply-To: ${m.ref_id}`);
    }

    if (canInline) {
      batchBytesUsed += bodyBytes;
      modelLines.push(m.body.trimEnd());
    } else {
      const preview = m.body.trim().replace(/\s+/g, " ").slice(0, 220);
      modelLines.push(
        `Preview (${bodyBytes} bytes): ${preview}${m.body.length > 220 ? "..." : ""}`,
      );
      modelLines.push(
        `Body truncated for context budget. Call \`bus_read_thread\` with \`thread_or_msg_id: "${m.thread_id}"\` to read the full payload.`,
      );
    }
    modelLines.push("");

    bannerLines.push(
      `- \`${m.id}\` from **${m.from_project}** — *${m.topic}* (\`${m.status}\`, thread \`${m.thread_id}\`)`,
    );
  }

  const idsList = items.map((i) => `"${i.message.id}"`).join(", ");
  modelLines.push(
    `After reviewing/handling, call \`bus_ack\` with \`message_ids: [${idsList}]\` and your \`conversation_id\`.`,
  );

  return {
    modelText: modelLines.join("\n").trimEnd(),
    userMarkdown: bannerLines.join("\n"),
  };
}

function formatHeldBanner(
  held: PreInvocationCheckResult["held_messages"],
): string {
  const lines = [
    `**agy-messenger — Owner Approval Required (${held.length} held message${held.length === 1 ? "" : "s"})**`,
    `Held messages are not visible to the agent until you approve them:`,
  ];
  for (const h of held) {
    lines.push(
      `- \`${h.id}\` from **${h.from_project}** — *${h.topic}* (\`${h.status}\`, reason: \`${h.hold_reason ?? "NEEDS-OWNER"}\`) — run \`agy-messenger approve ${h.id}\``,
    );
  }
  return lines.join("\n");
}

export function buildHookOutput(
  result: PreInvocationCheckResult,
  config: AppConfig,
): HookStdoutPayload {
  const steps: InjectSystemMessageStep[] = [];

  if (result.needs_identity_injection) {
    steps.push({
      systemMessage: {
        systemMessage: `[agy-messenger] Session registered: project="${result.session.project_alias}", conversation_id="${result.session.conversation_id}". Pass conversation_id="${result.session.conversation_id}" when calling bus_send, bus_ack, or bus_register_session.`,
      },
    });
  }

  if (result.deliverable_messages.length > 0) {
    const { modelText, userMarkdown } = formatDeliverableMessages(
      result.deliverable_messages,
      config,
    );
    steps.push({
      systemMessage: {
        systemMessage: modelText,
        metadata: {
          user_markdown: userMarkdown,
        },
      },
    });
  }

  // Human-only banner for held_owner messages: empty systemMessage ensures the
  // target model never reads held content before owner approval.
  if (result.held_messages.length > 0) {
    steps.push({
      systemMessage: {
        systemMessage: "",
        metadata: {
          user_markdown: formatHeldBanner(result.held_messages),
        },
      },
    });
  }

  if (steps.length === 0) {
    return {};
  }
  return { injectSteps: steps };
}
