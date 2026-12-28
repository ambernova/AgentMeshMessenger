# Antigravity Inter-Project Messenger (`agy-inter-project-messenger`)

A native inter-project messaging layer for **Google Antigravity** that lets independent Antigravity sessions running across separate repositories exchange structured messages, track threads, enforce governance gates, and wake target sessions automatically—without manual copy-pasting or triggering *"check memos"* commands.

## Why This Exists

Coordinating work across multiple independent repositories (each with its own Antigravity workspace and single-repo write boundary) via shared file-drop directories quickly becomes error-prone:
- Users have to manually switch sessions and prompt each agent to check for new memos.
- Thread state, unread status, acknowledgments, and human approval gates (`NEEDS-OWNER`) are hard to track across flat Markdown files.
- Cross-workspace file access adds friction against per-workspace sandboxes.

`agy-inter-project-messenger` replaces ad-hoc file-drop coordination with a **global Antigravity plugin** combining:
1. **Shared Local MCP Message Bus** (Node 26 built-in `node:sqlite` WAL + optional append-only Markdown audit mirror)
2. **Lifecycle Hooks (`SessionStart` / `PreInvocation`)** for automatic session registration and zero-friction passive inbox injection
3. **Owner CLI (`agy-messenger`)** for inspecting held messages and releasing `NEEDS-OWNER` / `MAX_HOPS` gates
4. **Phase 2: Background Sidecar Push Router** (`agy-messenger-router` using `agentapi send-message` + `ConversationService`) for opt-in active wake-up of idle target sessions with backoff and governance guardrails
5. **Phase 3: MCP App Unified Inbox UI** (`ui://agy-messenger/inbox.html` in the **global** left sidebar and **aux_pane** side pane) with app-only (`visibility: ["app"]`) owner approvals, live session roster, quick-compose, and audit log viewer

## Repository Layout

```text
agy-inter-project-messenger/
├── GEMINI.md                        # Standing project rules & invariants for Antigravity sessions
├── docs/
│   └── SCOPE_AND_REQUIREMENTS.md    # Full project scope, architecture, locked decisions & roadmap
├── src/
│   ├── core/                        # SQLite WAL bus, config, fail-closed policy engine, mirror, audit
│   ├── mcp/                         # Stdio MCP server (7 model tools; no model-visible approve tool)
│   ├── hooks/                       # Fast bundled SessionStart & PreInvocation lifecycle hooks
│   ├── router/                      # Phase 2 active push sidecar router (agentapi + ConversationService)
│   ├── ui/                          # Phase 3 MCP App Unified Inbox UI (bundled into single-file inbox.html)
│   └── cli/                         # Human owner CLI (init, status, inbox, read, approve, install, install-sidecar)
├── plugin/                          # Global Antigravity plugin manifests, rules & skill
│   ├── plugin.json
│   ├── mcp_config.json
│   ├── hooks.json
│   ├── rules/AGENTS.md
│   └── skills/agy-messenger/SKILL.md
├── scripts/build.mjs                # esbuild bundler + dist/plugin/ bundle assembler
└── tests/                           # Unit, policy, hook, MCP Stdio & WAL concurrency test suites
```

## Quick Start (macOS, Linux & Windows)

Requires **Node.js >= 22.5** (built-in `node:sqlite`) and **pnpm**. Works across macOS, Linux, and Windows (native path normalization, `file:///` URIs, Windows `agentapi.exe` support, and copy-based plugin install with no admin symlink privileges required).

```bash
# 1. Install dependencies, typecheck, build, and run tests
pnpm install
pnpm run typecheck
pnpm test

# 2. Initialize ~/.config/agy-messenger/ (config.json, policy.json, bus.sqlite)
node dist/cli.mjs init

# 3. Install the built plugin into ~/.gemini/config/plugins/agy-messenger/
pnpm run install:plugin

# 4. (Phase 2 — Optional) Install the active push sidecar into ~/.gemini/config/sidecars/agy-messenger-router/
pnpm run install:sidecar
```

Edit `~/.config/agy-messenger/config.json` (`%USERPROFILE%\.config\agy-messenger\config.json` on Windows, or override with `AGY_MESSENGER_HOME`) to map your local repository paths to short project aliases, set optional `default_role` (e.g. `"lead"`) and `group` labels, and optionally enable append-only Markdown mirroring. Configure machine-local rules (including 3-state `route_policies`: `allow` / `ask` / `deny`) in `policy.json`.

### Slash Commands & Owner CLI

Inside any Antigravity conversation:
- `/inbox` — open the **Inter-Project Inbox** right side pane scoped to messages from and to the current project.
- `/inbox approvals` — jump straight to pending `NEEDS-OWNER` / `MAX_HOPS` / `ROUTE_ASK_POLICY` approvals.

From any terminal:

```bash
node dist/cli.mjs status               # Sessions, unread count, and held NEEDS-OWNER items
node dist/cli.mjs projects             # All configured & active projects (including empty ones)
node dist/cli.mjs sessions             # Active Antigravity sessions across projects
node dist/cli.mjs inbox                # Full owner inbox (including held messages)
node dist/cli.mjs read MSG-0001        # Unredacted full thread view
node dist/cli.mjs approve MSG-0001     # Release held message & reset thread hop_count to 0
node dist/cli.mjs export --output DIR  # Append-only Markdown export
```
