import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { AuditEvent } from "./types.js";

export class AuditLogger {
  private readonly logPath: string;

  constructor(logPath: string) {
    this.logPath = logPath;
  }

  log(event: string, fields: Record<string, unknown> = {}): void {
    try {
      mkdirSync(dirname(this.logPath), { recursive: true, mode: 0o700 });
      const record: AuditEvent = {
        timestamp: new Date().toISOString(),
        event,
        ...fields,
      };
      appendFileSync(this.logPath, `${JSON.stringify(record)}\n`, {
        encoding: "utf8",
        mode: 0o600,
      });
    } catch {
      // Audit logging must never crash critical hook/bus operations
    }
  }
}
