# AgentMeshMessenger (`agent-mesh-messenger` / `agy-messenger`)

A **local-first, cross-agent message bus** for coordinating AI coding sessions across separate repositories — shipping **native plugins for Google Antigravity, Claude Code, and OpenAI Codex CLI**, plus locked-down Stdio MCP support for **Cursor**, **Windsurf**, and any MCP host.

One shared local SQLite WAL bus (`bus.sqlite`), one fail-closed content & route governance engine (`policy.json`), one optional append-only Markdown audit mirror, and one **Unified Inbox + Workflow Analytics UI** (embedded as an MCP App in Antigravity Desktop and launchable in any browser via `agent-mesh-messenger ui`).

```text
  ┌──────────────────┐    ┌──────────────────┐    ┌──────────────────┐
  │   Antigravity    │    │   Claude Code    │    │    Codex CLI     │
  │  (Repo A · Lead) │    │  (Repo B · Dev)  │    │ (Repo C · Rev)   │
  └────────┬─────────┘    └────────┬─────────┘    └────────┬─────────┘
           │ MCP + Hooks           │ --client claude-code  │ --client codex
           │ + Active Push         │ + Hooks (agent-only)  │ + Hooks (agent-only)
           └───────────────────────┼───────────────────────┘
                                   ▼
                 ┌───────────────────────────────────┐
                 │  Local SQLite WAL Bus (bus.sqlite)│
                 │  • Immutable messages & threads   │
                 │  • Fail-closed policy & route     │
                 │    governance (allow/ask/deny)    │
                 │  • NEEDS-OWNER & max_hops gates   │
                 │  • Archive → Purge retention      │
                 │  • Append-only Markdown mirror    │
                 └─────────────────┬─────────────────┘
                                   │
          ┌────────────────────────┼────────────────────────┐
          ▼                        ▼                        ▼
  Antigravity Push         Unified Inbox &          Terminal Owner CLI
  Router Sidecar           Analytics UI             (`stats`, `approve`,
  (wakes idle AGY)         (MCP App & `ui`)         `maintain`, `inbox`)
```

---

## Key Capabilities

- **True Cross-Agent Coordination:** A Claude Code or Codex session in Repo A can send a structured handoff that **automatically wakes an idle Antigravity session** in Repo B via the active Push Router sidecar — while every message stays immutable, policy-checked, and auditable.
- **Native Tri-Platform Plugins (Built from One Core):**
  - **Google Antigravity:** Full MCP server + MCP App Unified Inbox (`global` left sidebar & `aux_pane` right panel) + `/inbox` skill + `SessionStart`/`PreInvocation` hooks + Active Push Router sidecar.
  - **Claude Code:** Native `.claude-plugin/plugin.json` + `.mcp.json` + `hooks/hooks.json` (`SessionStart`, `UserPromptSubmit`) + `agent-mesh` skill + local marketplace catalog (validated with `claude plugin validate`).
  - **OpenAI Codex CLI:** Native `plugin.json` (`extensions.com.openai`) + `mcp.json` + `hooks.toml` (`SessionStart`, `UserPromptSubmit`) + `$agent-mesh` skill + `.agents/plugins/marketplace.json` catalog (validated with `codex plugin marketplace add` & `codex plugin add`).
  - **Cursor / Windsurf / Any MCP Host:** Ready-to-paste locked-down Stdio MCP config via `setup-client cursor` or `setup-client mcp`.
- **Defense-in-Depth Security & Governance:**
  - **Locked-down `--agent-only` external mode:** Automatically enabled for `--client claude-code|codex|cursor|mcp`. Strictly omits all 15 `app_*` owner tools so non-SEP-1865 hosts can never invoke owner approval, route policy, or retention tools.
  - **Server-side Anti-Spoofing:** External stdio connections mint a session ID bound to the real OS `cwd` against `config.json` and block impersonation (`SENDER_SPOOF_BLOCKED`).
  - **Human Owner Gates:** `NEEDS-OWNER` status, per-thread `max_hops` loop breaker, and 3-state `route_policies` (`allow` / `ask` / `deny`) hold messages before delivery until the human owner explicitly approves them.
  - **Fail-Closed Content Policy (`policy.json`):** Blocks secrets, disallowed literals, sensitive path prefixes, oversized payloads, and blocked routes before anything hits SQLite or disk.
- **Unified Inbox, Workflow Analytics & Standalone Web UI:**
  - **Inbox & Approvals:** Date-range shortcuts (`Today` default, `This Week`, `This Month`, `Custom`, `All Time`), project & status filters, Markdown rendering, undo delay window (`5s`/`10s`), and one-click owner approvals.
  - **Sessions & Route Governance:** Live session roster across `AGY`, `Claude`, `Codex`, and `Cursor` with live run-states, per-project push/passive toggles, and an inline `allow / ask / deny` Route Policy editor.
  - **Analytics Dashboard:** Executive KPIs, hourly/daily stacked volume chart, Sent vs. Received by Project, Project-to-Project Flow Matrix, Lifecycle Latency Breakdown (`Owner Wait → Push Queue → Agent Work` + `p50 / Mean / p95` Ack & Reply RTT), Hop Distribution, Governance Donut, Push Reliability, Slowest Threads drill-down, and CSV/JSON export.
  - **Audit & Storage Retention:** Two-stage **Archive → Purge** policy (default 30d archive, 180d purge with pre-purge Markdown export + `WAL TRUNCATE` / `VACUUM`).
  - **Works Outside Desktop Too:** Run `agent-mesh-messenger ui` for a loopback-only (`127.0.0.1`) CSRF-protected web UI in any browser, or `agent-mesh-messenger stats` for instant terminal analytics.

---

## Quick Start (macOS, Linux & Windows)

Requires **Node.js >= 22.5** (built-in `node:sqlite`, zero native compilation) and **pnpm**.

```bash
# 1. Clone, install dependencies, typecheck, build all 3 plugin bundles, and run tests
git clone https://github.com/ambernova/AgentMeshMessenger.git
cd AgentMeshMessenger
pnpm install
pnpm run typecheck
pnpm test

# 2. Initialize config, policy & SQLite WAL bus
#    Uses ~/.config/agent-mesh-messenger (or existing ~/.config/agy-messenger automatically)
node dist/cli.mjs init

# 3. Install native plugin bundle(s)
node dist/cli.mjs install --client antigravity   # ~/.gemini/config/plugins/agy-messenger
node dist/cli.mjs install --client claude        # ~/.claude/plugins/agent-mesh-messenger
node dist/cli.mjs install --client codex         # ~/.codex/plugins/agent-mesh-messenger
# Or install all three at once:
node dist/cli.mjs install --client all

# 4. (Optional) Install Antigravity Active Push Router sidecar
node dist/cli.mjs install-sidecar
```

### Connecting Each AI Client

- **Google Antigravity:** Auto-discovers `~/.gemini/config/plugins/agy-messenger/`. Enable **Inter-Project Messenger Push Router** in Automations/Sidecars for active wake-up. Use `/inbox`, `/inbox approvals`, or `/inbox analytics` inside any session.
- **Claude Code:**
  ```bash
  # Test directly from the installed plugin directory:
  claude --plugin-dir ~/.claude/plugins/agent-mesh-messenger

  # Or add the local marketplace & install:
  claude plugin marketplace add ./dist/plugins/claude-marketplace
  claude plugin install agent-mesh-messenger@agent-mesh-messenger-local
  ```
- **OpenAI Codex CLI:**
  ```bash
  codex plugin marketplace add ./dist/plugins/codex-marketplace
  codex plugin add agent-mesh-messenger@agent-mesh-messenger-local
  ```
- **Claude Desktop (Chat tab) / Cursor / Manual MCP Setup:**
  ```bash
  agent-mesh-messenger setup-client claude-desktop --cwd /path/to/workspace --role coordinator
  agent-mesh-messenger setup-client cursor
  agent-mesh-messenger setup-client claude
  agent-mesh-messenger setup-client codex
  ```

---

## Configuration

Machine-local configuration lives in `~/.config/agent-mesh-messenger/` (automatically falls back to `~/.config/agy-messenger/` if already present; override with `AGENT_MESH_HOME`, `AGY_MESSENGER_HOME`, or `--data-dir`).

- `config.json` — map local repository paths to short project aliases, optional `group`, `default_role` (e.g., `"lead"`), `delivery_mode` (`"passive"` or `"push"`), append-only `mirror` settings, and `retention` thresholds.
- `policy.json` — `blocked_patterns`, `blocked_literals`, `blocked_path_prefixes`, `blocked_routes`, and 3-state `route_policies` (`allow` | `ask` | `deny`).

---

## Owner CLI Reference

Both `agent-mesh-messenger` and `agy-messenger` invoke the same CLI:

```bash
agent-mesh-messenger status                      # Bus status, sessions, unread & held counts
agent-mesh-messenger projects                    # All configured & active projects
agent-mesh-messenger sessions                    # Registered sessions (AGY / Claude / Codex)
agent-mesh-messenger inbox [--since ISO] [--all] # Full owner inbox (includes held_owner)
agent-mesh-messenger read MSG-0001               # Unredacted full thread view
agent-mesh-messenger approve MSG-0001            # Release held gate & reset hop_count to 0
agent-mesh-messenger archive THR-xxxxxxxx        # Archive completed thread
agent-mesh-messenger maintain [--dry-run]        # Run Archive -> Purge retention & WAL reclaim
agent-mesh-messenger stats [--today|--week|--month|--all] [--export csv|json]
agent-mesh-messenger ui [--port 4789]            # Launch loopback web UI (Inbox + Analytics)
agent-mesh-messenger setup-client <claude|codex|cursor|mcp>
```

---

## Repository Layout

```text
├── src/
│   ├── core/          # SQLite WAL bus, config, fail-closed policy, mirror, retention, analytics
│   ├── mcp/           # Stdio MCP server (full + --agent-only external mode) & shared app dispatcher
│   ├── hooks/         # Antigravity (SessionStart/PreInvocation), Claude Code & Codex hook adapters
│   ├── router/        # Active Push Router sidecar (Antigravity agentapi + external-session aware)
│   ├── ui/            # Unified Inbox + SVG Analytics UI (MCP App + standalone loopback mode)
│   └── cli/           # Owner CLI, terminal stats renderer & loopback web UI server
├── plugin/            # Antigravity plugin template (plugin.json, logo.svg, hooks, rules, skills)
├── plugins/
│   ├── claude-code/   # Native Claude Code plugin template (.claude-plugin, .mcp.json, hooks, skill)
│   └── codex/         # Native Codex CLI plugin template (plugin.json, mcp.json, hooks.toml, skill)
├── scripts/build.mjs  # esbuild bundler + tri-platform plugin & marketplace assembler
└── tests/             # 35 automated tests across 11 suites (WAL concurrency, hooks, UI, analytics, cross-agent)
```

## License

[MIT](LICENSE)
