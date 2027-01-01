<p align="center">
  <img src="plugin/logo.svg" width="84" height="84" alt="AgentMeshMessenger logo" />
</p>

<h1 align="center">AgentMeshMessenger</h1>

<p align="center">
  <strong>Local-first, cross-agent message bus for AI coding sessions across separate repositories.</strong><br/>
  Native plugins for <b>Google Antigravity</b>, <b>Claude Code</b>, and <b>OpenAI Codex CLI</b> — plus locked-down Stdio MCP support for <b>Cursor</b>, <b>Claude Desktop</b>, and any MCP host.
</p>

<p align="center">
  <a href="https://github.com/ambernova/AgentMeshMessenger/actions/workflows/ci.yml">
    <img src="https://github.com/ambernova/AgentMeshMessenger/actions/workflows/ci.yml/badge.svg" alt="CI" />
  </a>
  <img src="https://img.shields.io/badge/node-%3E%3D22.5-339933?logo=node.js&logoColor=white" alt="Node.js >= 22.5" />
  <img src="https://img.shields.io/badge/platforms-macOS%20%C2%B7%20Linux%20%C2%B7%20Windows-blue" alt="macOS · Linux · Windows" />
  <img src="https://img.shields.io/badge/MCP-Antigravity%20%C2%B7%20Claude%20%C2%B7%20Codex%20%C2%B7%20Cursor-6366f1" alt="MCP Compatible" />
  <a href="LICENSE">
    <img src="https://img.shields.io/badge/license-MIT-green" alt="MIT License" />
  </a>
  <a href="https://www.tensorblock.co/mcp/servers/github-ambernova-agentmeshmessenger-260ea842"><img src="https://mcp-index.tensorblock.co/v1/servers/github-ambernova-agentmeshmessenger-260ea842/badge.svg" alt="Indexed on TensorBlock MCP Index" /></a>
</p>

---

**AgentMeshMessenger** (`agent-mesh-messenger` / `agy-messenger`) replaces brittle manual copy-pasting and ad-hoc file drops when orchestrating multiple AI agents across independent repositories.

All connected agents share one local **SQLite WAL message bus** (`bus.sqlite`), one **fail-closed content & route governance engine** (`policy.json`), an optional **append-only Markdown audit mirror**, and one **Unified Inbox + Workflow Analytics UI** (embedded natively as an MCP App in Antigravity Desktop and launchable in any browser via `agent-mesh-messenger ui`).

## Visual Tour

### Unified Inbox & Owner Approvals
Date-range filters (`Today` default, `This Week`, `This Month`, `Custom`, `All Time`), project & status filters, Markdown rendering, undo delay windows (`5s`/`10s`), and one-click `NEEDS-OWNER` approvals.

![AgentMeshMessenger Unified Inbox](docs/screenshots/inbox.png)

### Workflow Analytics & Latency Bottleneck Decomposition
Built-in zero-dependency SVG charts showing hourly/daily volume, Sent vs. Received by project, lifecycle stage decomposition (**Owner Approval Wait → Push Queue → Agent Handling Time** + `p50 / Mean / p95` Ack & Reply RTT), pairwise Flow Matrix, Hop Distribution, Governance Donut, Push Reliability, Slowest Threads drill-down, and CSV/JSON export.

![AgentMeshMessenger Workflow Analytics](docs/screenshots/analytics.png)

### Cross-Agent Sessions & Route Governance (`allow / ask / deny`)
Live session roster across **Antigravity (`AGY`)**, **Claude Code (`Claude`)**, **Codex (`Codex`)**, and **Cursor**, with per-project push/passive delivery controls and an inline 3-state Route Policy editor.

![AgentMeshMessenger Sessions and Route Governance](docs/screenshots/sessions.png)

---

## Architecture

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
  Router Sidecar           Analytics UI             (`amm stats`, `amm approve`,
  (wakes idle AGY)         (MCP App & `amm ui`)     `amm maintain`, `amm inbox`)
```

---

## Workflow State Machines

AgentMeshMessenger separates immutable conversation records from mutable delivery, thread retention, and session/waiter lifecycles:

### Delivery Lifecycle (`deliveries.state`)

```mermaid
stateDiagram-v2
    [*] --> PolicyCheck: sendMessage
    PolicyCheck --> Rejected: policy=deny (not persisted)
    Rejected --> [*]

    PolicyCheck --> held_owner: NEEDS-OWNER / hop >= max_hops / route=ask
    PolicyCheck --> pending: allowed & under hop cap

    held_owner --> pending: owner Approve (resets hop_count=0)
    held_owner --> failed: owner Dismiss

    pending --> pending: busy defer / retry backoff
    pending --> dispatched: Push Router / Codex wake / Claude asyncRewake / hook inject
    pending --> acked: bus_ack / implicit reply-ack / Mark Read / Close Silently
    pending --> failed: Undo Send cancel / max_attempts exhausted

    dispatched --> pending: hook write-error rollback
    dispatched --> acked: bus_ack / implicit reply-ack / Mark Read / Close Silently

    acked --> [*]
    failed --> [*]
```

### Thread & Session Lifecycles (`threads`, `sessions`, `wake_waiters`)

```mermaid
flowchart LR
    subgraph Thread ["Thread Lifecycle (threads)"]
        A["active (hops 0..max_hops)"] -->|"all acked + archive"| B["archived"]
        B -->|"new reply / unarchive"| A
        B -->|"retention purge (exports .md first)"| C["purged"]
    end

    subgraph Session ["Session & Wake Waiter (sessions + wake_waiters)"]
        S1["RUN_STATE_IDLE (waiter leased 24h)"] -->|"UserPromptSubmit / wake exit 2"| S2["RUN_STATE_RUNNING"]
        S2 -->|"Stop hook (new waiter lease)"| S1
        S1 -->|"SessionEnd / NOT_FOUND"| S3["archived (lease cleared)"]
        S3 -->|"SessionStart (unless owner_opt_out)"| S1
    end
```

- **Message Status (`messages.status`, immutable):** Append-only progression across `OPEN`, `PROPOSED`, `AGREED`, `NEEDS-OWNER`, and `CLOSED`. SQLite triggers block `UPDATE` and unguarded `DELETE` on `messages`.
- **Delivery State (`deliveries.state`):** Tracks `pending`, `held_owner`, `dispatched`, `acked` (explicit `bus_ack`, race-safe implicit ack-on-reply, owner **Mark Read**, or **Close Silently**), and `failed`.
- **Thread Retention (`threads`):** Tracks `hop_count` (reset on owner approval/reply) and `archived_at` (archive only when all deliveries are acked; auto-unarchives on new reply; exports Markdown before purge).
- **Session & Wake Waiter (`sessions` + `wake_waiters`):** Tracks live idle/running states, subagent filtering, `SessionEnd` archival vs. deliberate `owner_opt_out`, and single-lease Claude Code `asyncRewake: true` waiters with automatic OS banner fallback (`AgentMeshTray`).

---

## Platform Support Matrix

| Client | Integration | Delivery | Governance & UI |
| :--- | :--- | :--- | :--- |
| **Google Antigravity** (Desktop & CLI) | Native plugin (`plugin.json`, MCP, `SessionStart`/`PreInvocation` hooks, `/inbox` skill) | **Active Push Sidecar** + Passive Hooks | Embedded MCP App UI (sidebar + side pane) + `ui` / `stats` CLI |
| **Claude Code** (CLI, Desktop Code tab, IDE) | Native plugin (`.claude-plugin/plugin.json`, `.mcp.json`, `SessionStart`/`UserPromptSubmit`/`Stop`/`SessionEnd` hooks, `agent-mesh` skill) | **In-Place `asyncRewake` Wake** + Passive Hooks *(zero CLI forks; 24h idle window with OS banner fallback)* | Locked-down `--agent-only` tools · Exact `CLAUDE_CODE_SESSION_ID` binding · Owner UI via `ui` / AGY |
| **OpenAI Codex** (CLI & Desktop App) | Native plugin (`plugin.json`, `mcp.json`, `hooks.toml`, `$agent-mesh` skill) | Passive Hooks + Pull *(Any → AGY gets Active Push!)* | Locked-down `--agent-only` tools · Owner UI via `ui` / AGY |
| **Claude Desktop (Chat) / Cursor / MCP** | Locked-down Stdio MCP (`setup-client <target>`) | Pull (`bus_inbox`) *(Any → AGY gets Active Push!)* | Locked-down `--agent-only` tools · Owner UI via `ui` / AGY |

---

## Security & Governance Guardrails

- **Locked-Down `--agent-only` Mode:** Automatically enforced for `--client claude-code|codex|cursor|mcp`. Strictly omits all 20 `app_*` owner tools so hosts without SEP-1865 `visibility: ["app"]` filtering can never invoke owner approval, route policy, or retention tools.
- **Server-Side Anti-Spoofing & Recipient-Scoped Acks:** Claude Code binds directly to `claude-${CLAUDE_CODE_SESSION_ID}` (falling back strictly to an isolated synthetic ID with per-delivery `ack_token` receipts — never guessing across sessions by folder) and rejects impersonation (`SENDER_SPOOF_BLOCKED`) or unauthorized acknowledgments (`unauthorized_ids`).
- **Human-in-the-Loop Gates:** Messages with `status: "NEEDS-OWNER"`, threads reaching `max_hops`, and routes matched by `route_policies: ask` are held before delivery and redacted from target agents until approved by the human owner.
- **Fail-Closed Content Policy (`policy.json`):** Blocks secrets, disallowed literals, sensitive path prefixes, oversized bodies, and `deny` routes prior to persistence or mirroring.
- **Immutable Audit Trail:** SQLite triggers block `UPDATE` on `messages` and restrict `DELETE` exclusively to guarded owner retention purges (with optional pre-purge Markdown archival).
- **Loopback-Only Web UI:** `amm ui` binds strictly to `127.0.0.1` with a per-session 32-byte CSRF token, strict `Origin` checks, and `X-Frame-Options: DENY`.

---

## Quick Start (macOS, Linux & Windows)

Requires **Node.js >= 22.5** (built-in `node:sqlite`, zero native addons).

### Option A: Install Globally via npm (Recommended)

```bash
npm install -g agent-mesh-messenger

# Run anywhere with the short `amm` CLI (aliases: `agent-mesh-messenger`, `agy-messenger`)
amm --version
amm init
amm install --client all
amm install-sidecar        # Optional: Antigravity Active Push Router sidecar
amm approve MSG-0001       # Approve held owner-gate messages
amm ui                     # Open local Inbox & Analytics dashboard
```

### Option B: Build from Source

Requires **pnpm**.

```bash
# 1. Clone, install dependencies, typecheck, build all 3 plugin bundles, and run tests
git clone https://github.com/ambernova/AgentMeshMessenger.git
cd AgentMeshMessenger
pnpm install
pnpm run typecheck
pnpm test

# 2. Initialize config, policy & SQLite WAL bus
#    Defaults to ~/.config/agent-mesh-messenger (or reuses existing ~/.config/agy-messenger)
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

### Connecting Each Client

- **Google Antigravity:** Auto-discovers `~/.gemini/config/plugins/agy-messenger/`. Enable **AgentMesh Push Router** in Automations/Sidecars for active wake-up. Use `/inbox`, `/inbox approvals`, or `/inbox analytics` inside any conversation.
- **Claude Code (CLI & Desktop Code tab):**
  ```bash
  claude plugin marketplace add ./dist/plugins/claude-marketplace
  claude plugin install agent-mesh-messenger@agent-mesh-messenger-local
  ```
  - **Autonomous Wake (`asyncRewake`):** When `external_push_mode` is set to `wake` (globally or per-project), Claude Code's `SessionStart` and `Stop` hooks run a single leased background waiter (`timeout: 86400`, 24 hours) that wakes the idle session in place via exit code `2` with no duplicate CLI forks. **Known limit:** a session left idle for more than 24 hours stops listening until its next turn; whenever no live waiter is active, the Push Router automatically falls back to a native OS notification banner (`AgentMeshTray` on macOS).
  - **Reload note:** `/reload-plugins` updates hooks, but restarting Claude Desktop (or starting a new session) is required to restart an already-running MCP server process.
- **OpenAI Codex (CLI & Desktop App):**
  ```bash
  codex plugin marketplace add ./dist/plugins/codex-marketplace
  codex plugin add agent-mesh-messenger@agent-mesh-messenger-local
  ```
- **Claude Desktop (Chat tab) / Cursor / Generic MCP:**
  ```bash
  agent-mesh-messenger setup-client claude-desktop --cwd /path/to/workspace --role coordinator
  agent-mesh-messenger setup-client cursor
  agent-mesh-messenger setup-client mcp
  ```

---

## Owner CLI Reference

Both `agent-mesh-messenger` and `agy-messenger` invoke the same CLI:

```bash
agent-mesh-messenger doctor                      # Verify Node/FTS5, WAL integrity, policy.json & plugins
agent-mesh-messenger status                      # Bus status, sessions, unread & held counts
agent-mesh-messenger projects                    # All configured & active projects
agent-mesh-messenger sessions                    # Registered sessions (AGY / Claude / Codex)
agent-mesh-messenger inbox [--since ISO] [--all] # Full owner inbox (includes held_owner)
agent-mesh-messenger search <query> [--project]  # Full-text SQLite FTS5 search across active & archived threads
agent-mesh-messenger read MSG-0001 [--compact]   # Unredacted thread view (--compact summarizes earlier hops)
agent-mesh-messenger approve MSG-0001            # Release held gate & reset hop_count to 0
agent-mesh-messenger archive THR-xxxxxxxx        # Archive completed thread
agent-mesh-messenger maintain [--dry-run]        # Run Archive -> Purge retention & WAL reclaim
agent-mesh-messenger stats [--today|--week|--month|--all] [--export csv|json]
agent-mesh-messenger ui [--port 4789]            # Launch loopback web UI (Inbox + Analytics)
agent-mesh-messenger tray <install|start|stop|status> # Native macOS Menu Bar attention badge & clickable growls
agent-mesh-messenger external-push <passive|notify|wake> [--project <alias>] [--notify-held on|off] [--sound on|off] [--renudge <min>]
agent-mesh-messenger setup-client <claude|claude-desktop|codex|cursor|mcp> [--enable-ui]
```

> **Security & Threat Model:** See [docs/THREAT_MODEL.md](docs/THREAT_MODEL.md) for trust boundaries, anti-spoofing, `--agent-only` lockdown, fail-closed `policy.json`, held-message search exclusion, and loopback CSRF defenses.

---

## Repository Layout

```text
├── .github/workflows/ci.yml   # Cross-platform CI (macOS, Linux, Windows)
├── src/
│   ├── core/                  # SQLite WAL bus, config, fail-closed policy, mirror, retention, analytics
│   ├── mcp/                   # Stdio MCP server (full + --agent-only external mode) & shared app dispatcher
│   ├── hooks/                 # Antigravity (SessionStart/PreInvocation), Claude Code & Codex hook adapters
│   ├── router/                # Active Push Router sidecar (Antigravity agentapi + external-session aware)
│   ├── ui/                    # Unified Inbox + SVG Analytics UI (MCP App + standalone loopback mode)
│   └── cli/                   # Owner CLI, terminal stats renderer & loopback web UI server
├── plugin/                    # Antigravity plugin template (plugin.json, logo.svg, hooks, rules, skills)
├── plugins/
│   ├── claude-code/           # Native Claude Code plugin template (.claude-plugin, .mcp.json, hooks, skill)
│   └── codex/                 # Native Codex CLI plugin template (plugin.json, mcp.json, hooks.toml, skill)
├── docs/
│   ├── THREAT_MODEL.md        # Trust boundaries, threat matrix & security mitigations
│   └── screenshots/           # Synthetic demo screenshots (Inbox, Analytics, Sessions)
├── native/macos/              # Zero-dependency Swift macOS Menu Bar companion (NSStatusItem + clickable growls)
├── scripts/build.mjs          # esbuild bundler + tri-platform plugin & marketplace assembler
└── tests/                     # 46 automated tests across 14 suites
```

## License

[MIT](LICENSE)
