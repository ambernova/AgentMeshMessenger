import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export type ConversationRunState =
  | "RUN_STATE_IDLE"
  | "RUN_STATE_RUNNING"
  | "RUN_STATE_CANCELLING"
  | "NOT_FOUND"
  | "UNAVAILABLE";

export interface SendPushOptions {
  asUser?: boolean;
}

export interface AntigravityRuntimeClient {
  getConversationRunState(conversationId: string): Promise<ConversationRunState>;
  sendMessage(
    conversationId: string,
    title: string,
    content: string,
    options?: SendPushOptions,
  ): Promise<void>;
  createConversation(
    projectId: string,
    title: string,
    prompt: string,
    model?: string,
  ): Promise<string>;
}

export class LiveAntigravityClient implements AntigravityRuntimeClient {
  private readonly agentapiBin: string;

  constructor(agentapiBin = "agentapi") {
    this.agentapiBin = agentapiBin;
  }

  private getLsConfig(): { address: string; csrfToken: string } | null {
    const address = process.env.ANTIGRAVITY_LS_ADDRESS?.trim();
    const csrfToken = process.env.ANTIGRAVITY_CSRF_TOKEN?.trim() ?? "";
    if (!address) {
      return null;
    }
    return { address, csrfToken };
  }

  async getConversationRunState(
    conversationId: string,
  ): Promise<ConversationRunState> {
    const ls = this.getLsConfig();
    if (!ls) {
      return "UNAVAILABLE";
    }
    try {
      const resp = await fetch(
        `http://${ls.address}/product.v1.ConversationService/GetConversation`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Connect-Protocol-Version": "1",
            "x-antigravity-csrf-token": ls.csrfToken,
          },
          body: JSON.stringify({ conversationId }),
          signal: AbortSignal.timeout(5000),
        },
      );

      if (resp.status === 404) {
        return "NOT_FOUND";
      }
      if (!resp.ok) {
        const text = await resp.text().catch(() => "");
        if (text.toLowerCase().includes("not_found") || text.toLowerCase().includes("not found")) {
          return "NOT_FOUND";
        }
        return "UNAVAILABLE";
      }

      const data = (await resp.json()) as {
        state?: { runState?: string };
      };
      const runState = data.state?.runState;
      if (
        runState === "RUN_STATE_IDLE" ||
        runState === "RUN_STATE_RUNNING" ||
        runState === "RUN_STATE_CANCELLING"
      ) {
        return runState;
      }
      return "RUN_STATE_IDLE";
    } catch {
      return "UNAVAILABLE";
    }
  }

  async sendMessage(
    conversationId: string,
    title: string,
    content: string,
    options?: SendPushOptions,
  ): Promise<void> {
    const args = ["send-message", `--title=${title}`];
    if (options?.asUser) {
      args.push("--as-user");
    }
    args.push(conversationId, content);

    try {
      await execFileAsync(this.agentapiBin, args, {
        timeout: 15000,
        maxBuffer: 1024 * 1024,
        windowsHide: true,
      });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (process.platform === "win32" && code === "ENOENT" && !this.agentapiBin.endsWith(".exe")) {
        await execFileAsync(`${this.agentapiBin}.exe`, args, {
          timeout: 15000,
          maxBuffer: 1024 * 1024,
          windowsHide: true,
        });
        return;
      }
      throw err;
    }
  }

  async createConversation(
    projectId: string,
    title: string,
    prompt: string,
    model = "flash",
  ): Promise<string> {
    const ls = this.getLsConfig();
    if (!ls) {
      throw new Error("ANTIGRAVITY_LS_ADDRESS is not set; cannot spawn conversation.");
    }
    const resp = await fetch(
      `http://${ls.address}/product.v1.ConversationService/CreateConversation`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Connect-Protocol-Version": "1",
          "x-antigravity-csrf-token": ls.csrfToken,
        },
        body: JSON.stringify({
          projectId,
          title,
          model,
          tags: ["agy-messenger-push"],
          prompt: [{ text: prompt }],
        }),
        signal: AbortSignal.timeout(10000),
      },
    );
    if (!resp.ok) {
      const errText = await resp.text().catch(() => resp.statusText);
      throw new Error(`CreateConversation failed (${resp.status}): ${errText}`);
    }
    const data = (await resp.json()) as { conversation?: { id?: string } };
    const id = data.conversation?.id;
    if (!id) {
      throw new Error("CreateConversation returned no conversation.id.");
    }
    return id;
  }
}
