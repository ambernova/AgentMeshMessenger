import { build } from "esbuild";
import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const rootDir = resolve(import.meta.dirname, "..");
const distDir = join(rootDir, "dist");
const pluginDistDir = join(distDir, "plugin");
const pluginBinDir = join(pluginDistDir, "bin");

mkdirSync(distDir, { recursive: true });
mkdirSync(pluginBinDir, { recursive: true });

const commonConfig = {
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
  sourcemap: true,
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

// Assemble self-contained plugin bundle under dist/plugin/
const pluginSrcDir = join(rootDir, "plugin");
if (existsSync(pluginSrcDir)) {
  rmSync(pluginDistDir, { recursive: true, force: true });
  cpSync(pluginSrcDir, pluginDistDir, { recursive: true, force: true });
  mkdirSync(pluginBinDir, { recursive: true });
  for (const binFile of ["mcp-server.mjs", "hook-session-start.mjs", "hook-pre-invocation.mjs", "hook-claude.mjs", "router.mjs", "cli.mjs"]) {
    const src = join(distDir, binFile);
    if (existsSync(src)) {
      const dest = join(pluginBinDir, binFile);
      cpSync(src, dest, { force: true });
      chmodSync(dest, 0o755);
    }
  }
  const inboxHtmlSrc = join(distDir, "inbox.html");
  if (existsSync(inboxHtmlSrc)) {
    cpSync(inboxHtmlSrc, join(pluginBinDir, "inbox.html"), { force: true });
  }
  // Also expose executable `agy-messenger` command in plugin bin/ (auto-added to PATH)
  const cliSrc = join(distDir, "cli.mjs");
  if (existsSync(cliSrc)) {
    const cliNamed = join(pluginBinDir, "agy-messenger");
    cpSync(cliSrc, cliNamed, { force: true });
    chmodSync(cliNamed, 0o755);
  }
}

console.log("Build completed successfully.");
