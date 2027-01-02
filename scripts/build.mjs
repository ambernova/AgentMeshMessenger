import { build } from "esbuild";
import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const rootDir = resolve(import.meta.dirname, "..");
const distDir = join(rootDir, "dist");
const pluginDistDir = join(distDir, "plugin");
const pluginBinDir = join(pluginDistDir, "bin");

const pkgJson = JSON.parse(readFileSync(join(rootDir, "package.json"), "utf8"));
const pkgVersion = typeof pkgJson.version === "string" ? pkgJson.version : "0.0.0";
let buildCommit = "";
try {
  buildCommit = execFileSync("git", ["rev-parse", "--short", "HEAD"], {
    cwd: rootDir,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  }).trim();
} catch {
  buildCommit = "";
}
const buildDefines = {
  __APP_VERSION__: JSON.stringify(pkgVersion),
  __BUILD_COMMIT__: JSON.stringify(buildCommit),
};

mkdirSync(distDir, { recursive: true });
mkdirSync(pluginBinDir, { recursive: true });

const commonConfig = {
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
  sourcemap: true,
  define: buildDefines,
  // Keep Node built-ins (including node:sqlite) external
  external: ["node:*"],
  banner: {
    js: [
      "#!/usr/bin/env node",
      "import { createRequire as __createRequire } from 'node:module';",
      "const require = __createRequire(import.meta.url);",
    ].join("\n"),
  },
};

const entrypoints = [
  { in: join(rootDir, "src/mcp/server.ts"), out: join(distDir, "mcp-server.mjs") },
  { in: join(rootDir, "src/hooks/session-start.ts"), out: join(distDir, "hook-session-start.mjs") },
  { in: join(rootDir, "src/hooks/pre-invocation.ts"), out: join(distDir, "hook-pre-invocation.mjs") },
  { in: join(rootDir, "src/hooks/claude-hook.ts"), out: join(distDir, "hook-claude.mjs") },
  { in: join(rootDir, "src/hooks/codex-hook.ts"), out: join(distDir, "hook-codex.mjs") },
  { in: join(rootDir, "src/router/daemon.ts"), out: join(distDir, "router.mjs") },
  { in: join(rootDir, "src/cli/index.ts"), out: join(distDir, "cli.mjs") },
];

for (const entry of entrypoints) {
  if (!existsSync(entry.in)) {
    continue;
  }
  await build({
    ...commonConfig,
    entryPoints: [entry.in],
    outfile: entry.out,
  });
  chmodSync(entry.out, 0o755);
}

// Build test files if present
const testsSrcDir = join(rootDir, "tests");
const testsDistDir = join(distDir, "tests");
if (existsSync(testsSrcDir)) {
  rmSync(testsDistDir, { recursive: true, force: true });
  mkdirSync(testsDistDir, { recursive: true });
  const testFiles = readdirSync(testsSrcDir)
    .filter((f) => f.endsWith(".test.ts"))
    .map((f) => join(testsSrcDir, f));
  if (testFiles.length > 0) {
    await build({
      bundle: true,
      platform: "node",
      target: "node22",
      format: "esm",
      sourcemap: true,
      external: ["node:*"],
      entryPoints: testFiles,
      outdir: testsDistDir,
      outExtension: { ".js": ".mjs" },
      banner: {
        js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);",
      },
    });
  }
}

// Build single-file MCP App HTML bundle (dist/inbox.html)
const uiEntry = join(rootDir, "src/ui/app.ts");
const uiCssPath = join(rootDir, "src/ui/styles.css");
const uiTemplatePath = join(rootDir, "src/ui/template.html");
if (existsSync(uiEntry) && existsSync(uiCssPath) && existsSync(uiTemplatePath)) {
  const uiBuild = await build({
    bundle: true,
    platform: "browser",
    target: "es2022",
    format: "esm",
    minify: true,
    write: false,
    define: buildDefines,
    entryPoints: [uiEntry],
  });
  const jsCode = uiBuild.outputFiles[0]?.text ?? "";
  const cssCode = readFileSync(uiCssPath, "utf8");
  const template = readFileSync(uiTemplatePath, "utf8");
  // Prevent accidental </script> termination in inline bundle
  const safeJs = jsCode.replace(/<\/script>/gi, "<\\/script>");
  const html = template
    .replace("/*__INLINE_CSS__*/", () => cssCode)
    .replace("/*__INLINE_JS__*/", () => safeJs);
  writeFileSync(join(distDir, "inbox.html"), html, "utf8");
}

function copyBinFiles(destBinDir, binFiles) {
  mkdirSync(destBinDir, { recursive: true });
  for (const binFile of binFiles) {
    const src = join(distDir, binFile);
    if (existsSync(src)) {
      const dest = join(destBinDir, binFile);
      cpSync(src, dest, { force: true });
      chmodSync(dest, 0o755);
    }
  }
  const inboxHtmlSrc = join(distDir, "inbox.html");
  if (existsSync(inboxHtmlSrc)) {
    cpSync(inboxHtmlSrc, join(destBinDir, "inbox.html"), { force: true });
  }
  const macosTraySrc = join(rootDir, "native", "macos", "AgentMeshTray.swift");
  if (existsSync(macosTraySrc)) {
    cpSync(macosTraySrc, join(destBinDir, "AgentMeshTray.swift"), { force: true });
  }
  // Expose lightweight CLI shims (`amm`, `agent-mesh-messenger`, `agy-messenger`) without duplicating the 1 MB bundle
  const cliSrc = join(distDir, "cli.mjs");
  if (existsSync(cliSrc)) {
    const shim = '#!/usr/bin/env node\nimport "./cli.mjs";\n';
    for (const alias of ["amm", "agent-mesh-messenger", "agy-messenger"]) {
      const cliNamed = join(destBinDir, alias);
      writeFileSync(cliNamed, shim, "utf8");
      chmodSync(cliNamed, 0o755);
    }
  }
}

const allPluginsDistDir = join(distDir, "plugins");
rmSync(allPluginsDistDir, { recursive: true, force: true });
mkdirSync(allPluginsDistDir, { recursive: true });

// 1. Antigravity plugin bundle (dist/plugin/ + dist/plugins/antigravity/)
const pluginSrcDir = join(rootDir, "plugin");
if (existsSync(pluginSrcDir)) {
  rmSync(pluginDistDir, { recursive: true, force: true });
  cpSync(pluginSrcDir, pluginDistDir, { recursive: true, force: true });
  copyBinFiles(pluginBinDir, [
    "mcp-server.mjs",
    "hook-session-start.mjs",
    "hook-pre-invocation.mjs",
    "hook-claude.mjs",
    "hook-codex.mjs",
    "router.mjs",
    "cli.mjs",
  ]);
  cpSync(pluginDistDir, join(allPluginsDistDir, "antigravity"), {
    recursive: true,
    force: true,
  });
}

// 2. Claude Code native plugin bundle (dist/plugins/claude-code/)
const claudeSrcDir = join(rootDir, "plugins", "claude-code");
if (existsSync(claudeSrcDir)) {
  const claudeDistDir = join(allPluginsDistDir, "claude-code");
  cpSync(claudeSrcDir, claudeDistDir, { recursive: true, force: true });
  copyBinFiles(join(claudeDistDir, "bin"), [
    "mcp-server.mjs",
    "hook-claude.mjs",
    "cli.mjs",
  ]);
}

// 3. OpenAI Codex CLI native plugin bundle (dist/plugins/codex/)
const codexSrcDir = join(rootDir, "plugins", "codex");
if (existsSync(codexSrcDir)) {
  const codexDistDir = join(allPluginsDistDir, "codex");
  cpSync(codexSrcDir, codexDistDir, { recursive: true, force: true });
  copyBinFiles(join(codexDistDir, "bin"), [
    "mcp-server.mjs",
    "hook-codex.mjs",
    "cli.mjs",
  ]);
  const codexLauncher = join(codexDistDir, "bin", "launch-codex-mcp");
  if (existsSync(codexLauncher)) {
    chmodSync(codexLauncher, 0o755);
  }
}

// 4. Local marketplace catalogs for `claude plugin marketplace add` & `codex plugin marketplace add`
const claudeMktDir = join(allPluginsDistDir, "claude-marketplace");
mkdirSync(join(claudeMktDir, ".claude-plugin"), { recursive: true });
cpSync(
  join(allPluginsDistDir, "claude-code"),
  join(claudeMktDir, "plugins", "agent-mesh-messenger"),
  { recursive: true, force: true },
);
writeFileSync(
  join(claudeMktDir, ".claude-plugin", "marketplace.json"),
  `${JSON.stringify(
    {
      name: "agent-mesh-messenger-local",
      description:
        "Local marketplace for AgentMeshMessenger — cross-agent local message bus for Antigravity, Claude Code, and Codex.",
      owner: {
        name: "AmberNova",
        url: "https://ambernova.ai",
      },
      plugins: [
        {
          name: "agent-mesh-messenger",
          source: "./plugins/agent-mesh-messenger",
          author: {
            name: "AmberNova",
            url: "https://ambernova.ai",
          },
          homepage: "https://ambernova.ai/products/agent-mesh-messenger/",
          repository: "https://github.com/ambernova/AgentMeshMessenger",
          description:
            "Local-first cross-agent message bus (Antigravity, Claude Code, Codex) with locked-down MCP tools, lifecycle hooks, governance gates, and workflow analytics.",
          version: pkgVersion,
        },
      ],
    },
    null,
    2,
  )}\n`,
  "utf8",
);

const codexMktDir = join(allPluginsDistDir, "codex-marketplace");
mkdirSync(join(codexMktDir, ".agents", "plugins"), { recursive: true });
cpSync(
  join(allPluginsDistDir, "codex"),
  join(codexMktDir, "plugins", "agent-mesh-messenger"),
  { recursive: true, force: true },
);
writeFileSync(
  join(codexMktDir, ".agents", "plugins", "marketplace.json"),
  `${JSON.stringify(
    {
      name: "agent-mesh-messenger-local",
      interface: {
        displayName: "AgentMeshMessenger Local",
      },
      plugins: [
        {
          name: "agent-mesh-messenger",
          source: {
            source: "local",
            path: "./plugins/agent-mesh-messenger",
          },
          policy: {
            installation: "AVAILABLE",
            authentication: "ON_INSTALL",
          },
          category: "productivity",
        },
      ],
    },
    null,
    2,
  )}\n`,
  "utf8",
);

console.log("Build completed successfully.");
