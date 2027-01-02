import { execFileSync, spawn } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getMessengerPaths } from "../core/paths.js";

const BUNDLE_ID = "ai.ambernova.agentmesh.tray";

function findTraySwiftSource(): string | null {
  const cliDir = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(cliDir, "../native/macos/AgentMeshTray.swift"),
    resolve(cliDir, "../../native/macos/AgentMeshTray.swift"),
    resolve(cliDir, "AgentMeshTray.swift"),
    resolve(process.cwd(), "native/macos/AgentMeshTray.swift"),
  ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return null;
}

export function getTrayPaths(dataDir?: string): {
  homeDir: string;
  appBundleDir: string;
  binaryPath: string;
  infoPlistPath: string;
  launchAgentPath: string;
  routerUiMetaPath: string;
} {
  const { homeDir } = getMessengerPaths(dataDir);
  const appBundleDir = join(homeDir, "bin", "AgentMeshTray.app");
  const binaryPath = join(appBundleDir, "Contents", "MacOS", "AgentMeshTray");
  const infoPlistPath = join(appBundleDir, "Contents", "Info.plist");
  const launchAgentPath = join(
    homedir(),
    "Library",
    "LaunchAgents",
    `${BUNDLE_ID}.plist`,
  );
  const routerUiMetaPath = join(homeDir, "router-ui.json");
  return {
    homeDir,
    appBundleDir,
    binaryPath,
    infoPlistPath,
    launchAgentPath,
    routerUiMetaPath,
  };
}

function findTrayLogoPng(): string | null {
  const cliDir = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(cliDir, "plugins/codex/assets/logo.png"),
    resolve(cliDir, "../dist/plugins/codex/assets/logo.png"),
    resolve(cliDir, "../assets/logo.png"),
    resolve(cliDir, "../../plugins/codex/assets/logo.png"),
    resolve(process.cwd(), "plugins/codex/assets/logo.png"),
  ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return null;
}

function installTrayIcons(appBundleDir: string): boolean {
  const logoPng = findTrayLogoPng();
  if (!logoPng) return false;
  const resourcesDir = join(appBundleDir, "Contents", "Resources");
  mkdirSync(resourcesDir, { recursive: true });
  cpSync(logoPng, join(resourcesDir, "amm-logo.png"), { force: true });

  // Build multi-resolution AppIcon.icns so macOS Notification Center banners also show the AMM logo
  const iconsetDir = join(tmpdir(), `agentmesh-tray-${process.pid}.iconset`);
  try {
    rmSync(iconsetDir, { recursive: true, force: true });
    mkdirSync(iconsetDir, { recursive: true });
    const sizes: Array<[number, string]> = [
      [16, "icon_16x16.png"],
      [32, "icon_16x16@2x.png"],
      [32, "icon_32x32.png"],
      [64, "icon_32x32@2x.png"],
      [128, "icon_128x128.png"],
      [256, "icon_128x128@2x.png"],
      [256, "icon_256x256.png"],
      [512, "icon_256x256@2x.png"],
      [512, "icon_512x512.png"],
    ];
    for (const [px, name] of sizes) {
      execFileSync(
        "sips",
        ["-z", String(px), String(px), logoPng, "--out", join(iconsetDir, name)],
        { stdio: "pipe" },
      );
    }
    execFileSync(
      "iconutil",
      ["-c", "icns", iconsetDir, "-o", join(resourcesDir, "AppIcon.icns")],
      { stdio: "pipe" },
    );
  } catch {
    // Non-fatal: menu bar still loads amm-logo.png cleanly
  } finally {
    rmSync(iconsetDir, { recursive: true, force: true });
  }
  return true;
}

function buildInfoPlist(): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleExecutable</key>
  <string>AgentMeshTray</string>
  <key>CFBundleIdentifier</key>
  <string>${BUNDLE_ID}</string>
  <key>CFBundleName</key>
  <string>AgentMeshMessenger</string>
  <key>CFBundleDisplayName</key>
  <string>AgentMeshMessenger</string>
  <key>CFBundleIconFile</key>
  <string>AppIcon</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>0.5.0</string>
  <key>CFBundleVersion</key>
  <string>1</string>
  <key>LSUIElement</key>
  <true/>
</dict>
</plist>
`;
}

function buildLaunchAgentPlist(binaryPath: string, homeDir: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${BUNDLE_ID}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${binaryPath}</string>
    <string>--data-dir</string>
    <string>${homeDir}</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <false/>
</dict>
</plist>
`;
}

export function isTrayRunning(): boolean {
  if (process.platform !== "darwin") return false;
  try {
    execFileSync("pgrep", ["-x", "AgentMeshTray"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

export function stopMacosTray(): boolean {
  if (process.platform !== "darwin") return false;
  try {
    execFileSync("pkill", ["-x", "AgentMeshTray"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

export function installMacosTray(options: {
  dataDir?: string;
  enableLaunchAgent?: boolean;
  startNow?: boolean;
} = {}): {
  appBundleDir: string;
  binaryPath: string;
  launchAgentPath: string | null;
  started: boolean;
} {
  if (process.platform !== "darwin") {
    throw new Error(
      "The native Menu Bar tray is currently macOS-only. On Linux/Windows, run `agent-mesh-messenger ui` to open the standalone Inbox dashboard with tab badge alerts.",
    );
  }
  const swiftSrc = findTraySwiftSource();
  if (!swiftSrc) {
    throw new Error(
      "Could not locate native/macos/AgentMeshTray.swift. Run from a full AgentMeshMessenger install or repo checkout.",
    );
  }

  const paths = getTrayPaths(options.dataDir);
  mkdirSync(dirname(paths.binaryPath), { recursive: true });
  writeFileSync(paths.infoPlistPath, buildInfoPlist(), "utf8");
  installTrayIcons(paths.appBundleDir);

  // Stop any running instance before replacing the binary
  stopMacosTray();

  execFileSync(
    "swiftc",
    [
      "-O",
      "-framework",
      "AppKit",
      "-framework",
      "UserNotifications",
      swiftSrc,
      "-o",
      paths.binaryPath,
    ],
    { stdio: "pipe" },
  );
  chmodSync(paths.binaryPath, 0o755);

  // Ad-hoc sign the .app bundle so macOS UNUserNotificationCenter accepts clickable notifications
  try {
    execFileSync("codesign", ["--force", "--deep", "--sign", "-", paths.appBundleDir], {
      stdio: "pipe",
    });
  } catch {
    // Non-fatal if codesign is unavailable
  }

  let launchAgentPath: string | null = null;
  if (options.enableLaunchAgent !== false) {
    mkdirSync(dirname(paths.launchAgentPath), { recursive: true });
    writeFileSync(
      paths.launchAgentPath,
      buildLaunchAgentPlist(paths.binaryPath, paths.homeDir),
      "utf8",
    );
    launchAgentPath = paths.launchAgentPath;
  }

  let started = false;
  if (options.startNow !== false) {
    startMacosTray(options.dataDir);
    started = true;
  }

  return {
    appBundleDir: paths.appBundleDir,
    binaryPath: paths.binaryPath,
    launchAgentPath,
    started,
  };
}

export function startMacosTray(dataDir?: string): void {
  if (process.platform !== "darwin") {
    throw new Error("macOS Menu Bar tray is only available on macOS.");
  }
  const paths = getTrayPaths(dataDir);
  if (!existsSync(paths.binaryPath)) {
    throw new Error(
      "AgentMeshTray is not built yet. Run `agent-mesh-messenger tray install` first.",
    );
  }
  if (isTrayRunning()) {
    return;
  }
  const child = spawn("open", ["-a", paths.appBundleDir, "--args", "--data-dir", paths.homeDir], {
    detached: true,
    stdio: "ignore",
  });
  child.unref();
}

export function uninstallMacosTray(dataDir?: string): void {
  const paths = getTrayPaths(dataDir);
  stopMacosTray();
  if (existsSync(paths.launchAgentPath)) {
    rmSync(paths.launchAgentPath, { force: true });
  }
  if (existsSync(paths.appBundleDir)) {
    rmSync(paths.appBundleDir, { recursive: true, force: true });
  }
}

export function getTrayStatusSummary(dataDir?: string): {
  platform: string;
  installed: boolean;
  running: boolean;
  router_ui_active: boolean;
  router_ui_url: string | null;
  app_bundle: string;
} {
  const paths = getTrayPaths(dataDir);
  let routerUiUrl: string | null = null;
  if (existsSync(paths.routerUiMetaPath)) {
    try {
      const meta = JSON.parse(readFileSync(paths.routerUiMetaPath, "utf8")) as {
        url?: string;
      };
      if (meta.url) routerUiUrl = meta.url;
    } catch {
      // Ignore malformed runtime metadata
    }
  }
  return {
    platform: process.platform,
    installed: existsSync(paths.binaryPath),
    running: isTrayRunning(),
    router_ui_active: Boolean(routerUiUrl),
    router_ui_url: routerUiUrl,
    app_bundle: paths.appBundleDir,
  };
}
