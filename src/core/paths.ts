import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export interface MessengerPaths {
  homeDir: string;
  dbPath: string;
  configPath: string;
  policyPath: string;
  logsDir: string;
  auditLogPath: string;
}

export function resolveMessengerHome(explicitDir?: string): string {
  if (explicitDir && explicitDir.trim().length > 0) {
    return resolve(expandTilde(explicitDir.trim()));
  }
  const envHome = process.env.AGY_MESSENGER_HOME;
  if (envHome && envHome.trim().length > 0) {
    return resolve(expandTilde(envHome.trim()));
  }
  return join(homedir(), ".config", "agy-messenger");
}

export function expandTilde(inputPath: string): string {
  if (inputPath === "~") {
    return homedir();
  }
  if (inputPath.startsWith("~/") || inputPath.startsWith("~\\")) {
    return join(homedir(), inputPath.slice(2));
  }
  return inputPath;
}

export function getMessengerPaths(explicitDir?: string): MessengerPaths {
  const homeDir = resolveMessengerHome(explicitDir);
  const logsDir = join(homeDir, "logs");
  return {
    homeDir,
    dbPath: join(homeDir, "bus.sqlite"),
    configPath: join(homeDir, "config.json"),
    policyPath: join(homeDir, "policy.json"),
    logsDir,
    auditLogPath: join(logsDir, "audit.jsonl"),
  };
}

export function ensureMessengerDirs(paths: MessengerPaths): void {
  mkdirSync(paths.homeDir, { recursive: true, mode: 0o700 });
  mkdirSync(paths.logsDir, { recursive: true, mode: 0o700 });
}
