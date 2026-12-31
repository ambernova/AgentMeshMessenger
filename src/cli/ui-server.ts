import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { BusError, MessageBus } from "../core/bus.js";
import { executeAppTool, loadInboxHtml } from "../mcp/app-dispatch.js";

export interface StandaloneUiServerOptions {
  homeDir?: string;
  port?: number;
}

export interface StandaloneUiServerHandle {
  url: string;
  port: number;
  token: string;
  server: Server;
  close: () => Promise<void>;
}

export interface StandaloneHttpRequest {
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  bodyText?: string;
}

export interface StandaloneHttpResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}

const MAX_BODY_BYTES = 512 * 1024;

function safeTokenEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function isAllowedOrigin(origin: string | undefined, port: number): boolean {
  if (!origin) return true;
  return (
    origin === `http://127.0.0.1:${port}` ||
    origin === `http://localhost:${port}`
  );
}

function jsonResponse(status: number, payload: unknown): StandaloneHttpResponse {
  return {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
    body: JSON.stringify(payload),
  };
}

function getHeader(
  headers: Record<string, string | string[] | undefined>,
  name: string,
): string | undefined {
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) {
      return Array.isArray(v) ? v[0] : v;
    }
  }
  return undefined;
}

export function createStandaloneUiHandler(options: {
  homeDir?: string;
  token?: string;
  getPort: () => number;
}): {
  token: string;
  handle: (req: StandaloneHttpRequest) => Promise<StandaloneHttpResponse>;
} {
  const token = options.token ?? randomBytes(32).toString("hex");

  const handle = async (req: StandaloneHttpRequest): Promise<StandaloneHttpResponse> => {
    const port = options.getPort();
    try {
      const url = new URL(req.url || "/", `http://127.0.0.1:${port}`);

      if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
        const rawHtml = loadInboxHtml();
        const metaTag = `<meta name="agy-standalone-token" content="${token}" />`;
        const injectedHtml = rawHtml.includes("</head>")
          ? rawHtml.replace("</head>", `  ${metaTag}\n</head>`)
          : `${metaTag}\n${rawHtml}`;

        return {
          status: 200,
          headers: {
            "Content-Type": "text/html; charset=utf-8",
            "Cache-Control": "no-store",
            "X-Frame-Options": "DENY",
            "X-Content-Type-Options": "nosniff",
            "Content-Security-Policy":
              "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data: blob:; font-src 'self' data:;",
          },
          body: injectedHtml,
        };
      }

      if (req.method === "GET" && url.pathname === "/api/health") {
        return jsonResponse(200, { ok: true, mode: "standalone-ui" });
      }

      if (req.method === "GET" && url.pathname === "/api/tray-status") {
        const headerToken = getHeader(req.headers, "x-agy-token") ?? "";
        if (!headerToken || !safeTokenEquals(headerToken, token)) {
          return jsonResponse(403, {
            ok: false,
            error: "INVALID_TOKEN",
            message: "Missing or invalid UI session token.",
          });
        }
        const bus = new MessageBus(options.homeDir, { skipMigrations: true });
        try {
          const threads = bus.listThreadSummaries(100).filter((t) => !t.archived_at);
          const unreadCount = threads.reduce((acc, t) => acc + t.unread_count, 0);
          const heldItems = bus.listHeldSummaries(undefined, 50);
          const sessions = bus.listSessions();
          const idleCount = sessions.filter(
            (s) => s.live_run_state === "RUN_STATE_IDLE" || s.client_type !== "antigravity",
          ).length;
          const runningCount = sessions.filter(
            (s) => s.live_run_state === "RUN_STATE_RUNNING",
          ).length;
          return jsonResponse(200, {
            ok: true,
            ui_url: `http://127.0.0.1:${port}`,
            held_count: heldItems.length,
            unread_count: unreadCount,
            session_count: sessions.length,
            idle_sessions: idleCount,
            running_sessions: runningCount,
            held_items: heldItems.map((item) => ({
              id: item.id,
              thread_id: item.thread_id,
              from_project: item.from_project,
              to_project: item.to_project,
              from_client: item.from_client_type,
              to_client: item.to_client_type,
              topic: item.topic,
              status: item.status,
              hold_reason: item.hold_reason,
              created_at: item.created_at,
            })),
          });
        } finally {
          bus.close();
        }
      }

      if (req.method === "POST" && url.pathname === "/api/tool") {
        const origin = getHeader(req.headers, "origin");
        if (!isAllowedOrigin(origin, port)) {
          return jsonResponse(403, {
            ok: false,
            error: "FORBIDDEN_ORIGIN",
            message: "Cross-origin requests are rejected.",
          });
        }

        const headerToken = getHeader(req.headers, "x-agy-token") ?? "";
        if (!headerToken || !safeTokenEquals(headerToken, token)) {
          return jsonResponse(403, {
            ok: false,
            error: "INVALID_TOKEN",
            message: "Missing or invalid UI session token.",
          });
        }

        const text = (req.bodyText ?? "").trim();
        let parsed: { name?: unknown; arguments?: unknown } = {};
        if (text) {
          try {
            parsed = JSON.parse(text) as { name?: unknown; arguments?: unknown };
          } catch {
            throw new BusError("INVALID_JSON", "Request body must be valid JSON.");
          }
        }

        if (typeof parsed.name !== "string" || !parsed.name) {
          return jsonResponse(400, {
            ok: false,
            error: "INVALID_INPUT",
            message: "Tool name is required.",
          });
        }

        const result = await executeAppTool(
          options.homeDir,
          parsed.name,
          parsed.arguments ?? {},
        );
        return jsonResponse(200, { ok: true, result });
      }

      return jsonResponse(404, {
        ok: false,
        error: "NOT_FOUND",
        message: "Route not found.",
      });
    } catch (err) {
      if (err instanceof BusError) {
        const status =
          err.code === "NOT_FOUND"
            ? 404
            : err.code === "PAYLOAD_TOO_LARGE"
              ? 413
              : 400;
        return jsonResponse(status, {
          ok: false,
          error: err.code,
          message: err.message,
          ...(err.details ? { details: err.details } : {}),
        });
      }
      const message = err instanceof Error ? err.message : String(err);
      return jsonResponse(500, {
        ok: false,
        error: "INTERNAL_ERROR",
        message,
      });
    }
  };

  return { token, handle };
}

async function readBodyText(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_BODY_BYTES) {
      throw new BusError("PAYLOAD_TOO_LARGE", "Request body exceeds 512 KiB limit.");
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export async function startStandaloneUiServer(
  options: StandaloneUiServerOptions = {},
): Promise<StandaloneUiServerHandle> {
  // Ensure DB & migrations are initialized once on startup
  const initBus = new MessageBus(options.homeDir);
  initBus.close();

  const requestedPort = options.port ?? 4789;
  let boundPort = requestedPort;
  const { token, handle } = createStandaloneUiHandler({
    homeDir: options.homeDir,
    getPort: () => boundPort,
  });

  const server = createServer(async (req, res) => {
    try {
      const bodyText =
        req.method === "POST" || req.method === "PUT"
          ? await readBodyText(req)
          : undefined;
      const out = await handle({
        method: req.method ?? "GET",
        url: req.url ?? "/",
        headers: req.headers,
        bodyText,
      });
      res.writeHead(out.status, out.headers);
      res.end(out.body);
    } catch (err) {
      const status =
        err instanceof BusError && err.code === "PAYLOAD_TOO_LARGE" ? 413 : 500;
      const out = jsonResponse(status, {
        ok: false,
        error: err instanceof BusError ? err.code : "INTERNAL_ERROR",
        message: err instanceof Error ? err.message : String(err),
      });
      res.writeHead(out.status, out.headers);
      res.end(out.body);
    }
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(requestedPort, "127.0.0.1", () => {
      server.removeListener("error", rejectListen);
      resolveListen();
    });
  });

  const addr = server.address() as AddressInfo | null;
  boundPort = addr?.port ?? requestedPort;
  const boundUrl = `http://127.0.0.1:${boundPort}`;

  return {
    url: boundUrl,
    port: boundPort,
    token,
    server,
    close: () =>
      new Promise<void>((resolveClose, rejectClose) => {
        server.close((err) => {
          if (err) rejectClose(err);
          else resolveClose();
        });
      }),
  };
}
