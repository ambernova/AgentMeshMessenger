# Project Scope & Requirements: Antigravity Inter-Project Messenger

**Project:** `agy-inter-project-messenger`
**Status:** Initialized — Ready for Design Review & Phase 1 Implementation
**Target Platform:** Google Antigravity (App, CLI, IDE)

---

## 1. Problem Statement

When working across multiple independent repositories in separate Antigravity sessions (each bound to its own workspace with single-repo write ownership), cross-project coordination currently relies on a shared out-of-repo file-drop directory (e.g., numbered Markdown memos in `suite-exchange/`).

This workflow creates severe friction:
1. **Manual Relay & Context Switching:** The user must switch to another project's session and explicitly prompt it to check for new memos.
2. **No Delivery or Read State:** Agents have to scan directories and infer which memos are unread, already handled, awaiting human sign-off (`NEEDS-OWNER`), or superseded.
3. **No Live Session Addressing:** A session in Project A has no structured way to discover which conversation(s) are open in Project B or push a follow-up directly to the right session.
4. **Cross-Workspace Friction:** Reading/writing out-of-repo directories from inside per-workspace sandboxes creates repetitive permission prompts and brittle shell commands.
5. **Manual Policy Compliance:** Schema headers, append-only conventions, and content/quarantine restrictions are enforced only by prompt instructions rather than deterministic validation.

---

## 2. Goals & Non-Goals

### Goals
- **Eliminate manual "check memo" triggers** across separate Antigravity project sessions.
- **Provide a single global Antigravity plugin** (`~/.gemini/config/plugins/agy-messenger/`) so every project session automatically participates with zero per-repo code changes.
- **Support two delivery modes:**
  1. **Passive auto-inject** (zero surprise wakes; unread messages are injected automatically when a session starts or begins a user turn).
  2. **Active push wake-up** (opt-in background sidecar wakes an idle target session via Antigravity's native `agentapi` / `ConversationService`).
- **Enforce governance & safety deterministically** (immutable messages, configurable content-policy/quarantine filter, `NEEDS-OWNER` human approval hold, anti-loop hop limits).
- **Maintain optional backward compatibility** with append-only Markdown memo folders (e.g., `suite-exchange/`) for human readability and external archival.
- **Provide an optional unified Inbox UI** right inside Antigravity via an MCP App (`global` sidebar and `aux_pane`).

### Non-Goals
- **Not a replacement for `/swarm` or `invoke_subagent`** within a single repository/conversation tree.
- **Not a cross-repo file editor:** Sessions still edit only their own repository.
- **Not a remote cloud service:** Strictly local-first on the developer's machine (loopback / local SQLite).
- **Not tied to any single product suite:** Generic core with configurable project registries and policy rules.

---

## 3. High-Level Architecture

The system is structured as four composable layers packaged into one Antigravity plugin (plus an optional user-enabled sidecar for Layer 3):

```text
┌─────────────────────────────────────────────────────────────────────────┐
│  Antigravity Project Sessions (Repo A, Repo B, Repo C ...)              │
│   ├─ MCP Client ────────────────────────┐                               │
│   └─ Hooks (SessionStart/PreInvocation) ┼──► Fast local CLI / SQLite    │
└─────────────────────────────────────────┼───────────────────────────────┘
                                          ▼
┌─────────────────────────────────────────────────────────────────────────┐
│  Layer 1: Local MCP Server + Shared SQLite Store (WAL Mode)             │
│   • Sessions registry (project alias ↔ conversationId, role, last_seen) │
│   • Threads & immutable messages + per-recipient delivery state         │
│   • Deterministic schema validator + configurable content-policy filter │
│   • Optional append-only Markdown mirror writer                         │
└─────────────────────────────────────────┬───────────────────────────────┘
                                          │ (watches pending deliveries)
                                          ▼
┌─────────────────────────────────────────────────────────────────────────┐
│  Layer 3 (Opt-in): Background Sidecar Push Router                       │
│   • Checks NEEDS-OWNER gate & thread max_hops guardrail                 │
│   • Checks target runState via ConversationService/GetConversation      │
│   • Dispatches via `agentapi send-message <conversationId> "..."`       │
│   • Optional fallback: `ConversationService/CreateConversation`         │
└─────────────────────────────────────────────────────────────────────────┘

┌─────────────────────────────────────────────────────────────────────────┐
│  Layer 4 (Optional): MCP App UI (`ui://agy-messenger/inbox.html`)       │
│   • Global sidebar & aux_pane entrypoints                               │
│   • Thread list, active sessions, NEEDS-OWNER approve/reject buttons    │
│   • Direct `conversation://<id>` links into each project session        │
└─────────────────────────────────────────────────────────────────────────┘
```

---

## 4. Functional Requirements

### FR-1: Project Registry & Workspace Resolution
- Maintain a machine-local config file (e.g., `$PLUGIN_DATA/config.json` or `~/.config/agy-messenger/config.json`) mapping canonical workspace paths (or glob/prefix rules) to short project aliases (e.g., `/path/to/repo-a` → `repo-a`).
- Support fallback derivation from the workspace basename if a repo is not explicitly listed in config.
- Support optional default channels/topics and per-project delivery preferences (`passive` vs `push`).

### FR-2: Automatic Session Registration & Multi-Session Routing
- On `SessionStart`, automatically record `(conversationId, projectId/alias, workspacePaths, cwd, modelName, startedAt, lastSeenAt)` in SQLite.
- On `PreInvocation`, refresh `lastSeenAt` so the bus knows which session is most recently active.
- Expose an MCP tool `bus_register_session` so an agent (or user) can attach an explicit **role/topic claim** (e.g., `role: "release-pipeline"`, `topics: ["schema-v2"]`) or mark a session as non-routable (`accept_incoming: false`).
- **Multi-session disambiguation** when a target project has >1 open sessions:
  1. Explicit `target_conversation_id` if specified by sender.
  2. Active session claiming the message's `topic` or `role`.
  3. Most recently active session for that project (configurable: deliver to latest vs broadcast to project inbox so any session in that project sees it on next turn).

### FR-3: Structured Thread & Message Model
Every message persisted on the bus must have:
- `id`: monotonic sequence / UUID + human-readable short ID (e.g., `MSG-0042`)
- `thread_id`: groups related messages and replies
- `ref_id`: optional parent message ID being replied to
- `from_project` & `from_conversation_id`
- `to_project` (and optional `to_conversation_id` or `to_role`)
- `topic`: short slug/subject
- `status`: enum `OPEN | PROPOSED | AGREED | NEEDS-OWNER | CLOSED`
- `body`: Markdown payload
- `hop_count`: integer tracking automated agent-to-agent exchanges in the thread (reset to `0` on human approval/intervention)
- `created_at`: RFC 3339 UTC timestamp
- **Immutability:** Message bodies are never edited in place. Corrections or agreements are posted as new replies referencing `ref_id`.
- **Per-recipient delivery state:** `pending | held_owner | injected | dispatched | acked | failed` with timestamps and delivery metadata.

### FR-4: MCP Tool Surface
The local MCP server exposes clean, minimal tools to every session:
1. `bus_send`: Validate schema + content policy, persist message, optionally mirror Markdown, enqueue delivery. Supports `to_project`, `topic`, `body`, `status`, optional `thread_id`, `ref_id`, `to_conversation_id`, `delivery_mode` (`auto | passive | push`).
2. `bus_inbox`: Fetch unread/pending messages for the current project (or specified project), filterable by `status`, `topic`, `unread_only`.
3. `bus_read_thread`: Retrieve full ordered history of a `thread_id` (or `msg_id`).
4. `bus_ack`: Mark one or more messages as `acked` (with optional short note) so hooks do not re-inject them.
5. `bus_list_sessions`: List known sessions across projects, their aliases, roles/topics, last-seen timestamps, and (when available) live run state.
6. `bus_register_session`: Update the current session's role, subscribed topics, or `accept_incoming` flag.
7. `bus_approve_owner_gate` *(optional/app-scoped or owner-confirmed)*: Release a `NEEDS-OWNER` held message for delivery and reset `hop_count`.
8. `bus_export_markdown`: Export a thread or date range to append-only Markdown files on demand.

### FR-5: Passive Delivery via Lifecycle Hooks
- **`SessionStart` hook:**
  - Registers the session in SQLite using `conversationId` and `workspacePaths` from stdin.
  - Queries unread messages (`pending` / `held_owner` summary) addressed to this project/session.
  - If unread items exist, injects a concise `systemMessage` listing them (and marks them `injected` or tracks per-conversation injection cursor so they aren't repeated endlessly).
- **`PreInvocation` hook:**
  - **MUST check `invocationNum === 0`** and return `{}` immediately for `invocationNum > 0` to avoid injecting on intermediate tool-call iterations.
  - Checks SQLite for newly arrived messages since this conversation's last injection cursor.
  - Injects a compact `systemMessage` with message IDs, sender, topic, status, and body (or summary + instruction to call `bus_read_thread` for long payloads), plus optional `metadata.user_markdown` so the user sees a clean inline notification banner.
  - Target latency: **< 100 ms** per invocation; fail-open (`{}` on any error) so it never blocks a conversation.

### FR-6: Active Push Delivery via Background Sidecar (Phase 2)
- Implemented as an opt-in Antigravity sidecar (`restart_policy: "always"`).
- Watches SQLite for `pending` deliveries eligible for push (`delivery_mode != "passive"` and `status != "NEEDS-OWNER"`).
- Before dispatching:
  1. Verifies `hop_count < max_hops` (default e.g. `4`). If exceeded, transitions delivery to `held_owner` with reason `MAX_HOPS_EXCEEDED`.
  2. Resolves target `conversationId`.
  3. Queries `ConversationService/GetConversation` to inspect `state.runState`:
     - If `RUN_STATE_RUNNING`: wait/backoff briefly or queue cleanly rather than colliding mid-step (configurable behavior).
     - If `RUN_STATE_IDLE`: dispatch immediately.
     - If conversation no longer exists / none registered: either leave as `pending` for passive pickup, or (if explicitly enabled per project) spawn a new conversation via `ConversationService/CreateConversation` using the project's `projectId`.
  4. Sends prompt via `agentapi send-message <conversationId> "<formatted-envelope>"` and records `dispatched` with an idempotency key so restarts never double-deliver.

### FR-7: Governance, Content Policy & Markdown Mirror
- **Content-Policy / Quarantine Filter:**
  - Configured via a machine-local policy file (outside this repo) defining forbidden regexes, literal substrings, or path prefixes, plus max payload size.
  - Evaluated synchronously inside `bus_send` **before** writing to SQLite or Markdown. Violations return a structured error explaining *which rule category* failed without echoing sensitive content.
- **`NEEDS-OWNER` Gate:**
  - Messages with `status: "NEEDS-OWNER"` are persisted and visible in inbox/UI, and flagged to the user, but **never** auto-dispatched via active push until explicitly approved by the owner.
- **Optional Append-Only Markdown Mirror:**
  - Configurable target directory (e.g., `/path/to/suite-exchange/<channel>/`) and filename template (`YYYY-MM-DD-<NN>-<from>-to-<to>-<slug>.md`).
  - Uses atomic exclusive file creation (`O_CREAT | O_EXCL` / sequence counter lock) so existing files are never overwritten.

### FR-8: Unified Inbox MCP App UI (Phase 3)
- Served from the same MCP server as a self-contained single-HTML resource (`ui://agy-messenger/inbox.html`, MIME `text/html;profile=mcp-app`) using `@modelcontextprotocol/ext-apps`.
- Registered with both `global` (left sidebar) and `aux_pane` (side pane) entrypoints.
- Features:
  - Live thread list with filters (`ALL`, `UNREAD`, `OPEN`, `NEEDS-OWNER`, `AGREED`).
  - Active session roster across projects with clickable `conversation://<id>` links.
  - One-click **Approve & Dispatch** / **Hold** actions for `NEEDS-OWNER` messages (exposed via `visibility: ["app"]` app-only MCP tools so agents cannot self-approve owner gates!).
  - Quick-compose box allowing the user to drop a manual message into any project's queue from the sidebar.

---

## 5. Non-Functional Requirements

- **Concurrency & Durability:** SQLite in `WAL` mode with `busy_timeout >= 5000ms` so concurrent MCP servers, hooks, and the sidecar never hit `SQLITE_BUSY` failures.
- **Latency:** Hook scripts complete in `< 100 ms` (p95); MCP tool calls complete in `< 200 ms`.
- **Zero External Network Dependencies:** Fully offline/local; no cloud telemetry, no external broker required.
- **Portability:** Cleanly works on macOS (primary) and Linux with minimal runtime dependencies.
- **Observability:** Structured JSONL log file in `$PLUGIN_DATA/logs/` recording deliveries, policy rejections, hop-limit holds, and sidecar dispatch outcomes (never logging restricted payloads).

---

## 6. Antigravity Platform Integration Reference

Key Antigravity platform contracts that the implementation must adhere to:

### 6.1 Global Plugin Layout
Installable under `~/.gemini/config/plugins/agy-messenger/` (or symlinked during development):
```text
agy-messenger/
├── plugin.json         # {"name": "agy-messenger", ...}
├── mcp_config.json     # MCP server definition (Stdio or Streamable HTTP)
├── hooks.json          # MUST be at plugin root (not nested under hooks/)
├── rules/
│   └── AGENTS.md       # Short behavioral rule teaching agents when/how to use bus tools
└── skills/
    └── agy-messenger/
        └── SKILL.md    # Detailed usage & troubleshooting skill
```
- Command hooks shipped in a plugin receive `PLUGIN_ROOT` and `PLUGIN_DATA` environment variables, with working directory set to the plugin folder.

### 6.2 Lifecycle Hook Contract (`hooks.json`)
- **Strict protojson camelCase** on both stdin and stdout. Unrecognized stdout keys cause deserialization failure (hooks fail open and log an error).
- **Stdin common fields:** `conversationId`, `workspacePaths`, `transcriptPath`, `artifactDirectoryPath`, `modelName`, `lastUserInput`, `hookEventName`, `cwd`.
- **`PreInvocation` additional stdin fields:** `invocationNum` (0 at turn start, increments per tool round), `initialNumSteps`.
- **Stdout injection shape:**
  ```json
  {
    "injectSteps": [
      {
        "systemMessage": {
          "systemMessage": "Text seen by the model",
          "metadata": {
            "user_markdown": "Optional inline markdown rendered to the user"
          }
        }
      }
    ]
  }
  ```
- Hooks execute synchronously and block the turn loop; no async hooks exist.

### 6.3 Sidecar, `agentapi`, & `ConversationService`
- **Sidecar config location:** `~/.gemini/config/sidecars/agy-messenger-router/sidecar.json` (new sidecars start **DISABLED**; the user enables them explicitly).
- **`agentapi` (on PATH inside sidecars):**
  - `agentapi send-message <conversation_id> "<prompt>"`
  - `agentapi new-conversation "<prompt>"`
- **`ConversationService` (Connect HTTP+JSON on loopback):**
  - URL: `http://$ANTIGRAVITY_LS_ADDRESS/product.v1.ConversationService/<Method>`
  - Required headers:
    - `Content-Type: application/json`
    - `Connect-Protocol-Version: 1`
    - `x-antigravity-csrf-token: $ANTIGRAVITY_CSRF_TOKEN`
  - Methods: `CreateConversation` (accepts `projectId`, `title`, `tags`, `model`, `prompt`), `ListConversations`, `GetConversation` (returns `state.runState`: `RUN_STATE_IDLE | RUN_STATE_RUNNING | RUN_STATE_CANCELLING`), `UpdateConversation`, `DeleteConversation`.

### 6.4 MCP App Rules (Phase 3)
- Resource URI must start with `ui://` with MIME `text/html;profile=mcp-app`.
- Single self-contained HTML document (default CSP blocks external scripts unless declared in `_meta.ui.csp`).
- Entrypoint launches invoke the tool with `{}` — all tool arguments on entrypoint tools must be optional.
- Owner-only actions (such as approving `NEEDS-OWNER` gates) should use `meta: { ui: { visibility: ["app"] } }` so the model cannot see or invoke them.
- Keep trajectory `CallToolResult` payloads well under the 1 MiB cap (fetch large thread bodies via app-only tools).

---

## 7. Phased Roadmap & Acceptance Criteria

### Phase 1 — Core Bus, MCP Server, Hooks & Governance *(MVP)*
**Deliverables:**
- SQLite schema + migration runner (WAL mode).
- Config loader (`config.json`) + content-policy filter (`policy.json`).
- Optional append-only Markdown mirror module.
- MCP server exposing `bus_send`, `bus_inbox`, `bus_read_thread`, `bus_ack`, `bus_list_sessions`, `bus_register_session`, `bus_export_markdown`.
- `SessionStart` and `PreInvocation` hook scripts + `hooks.json` + `plugin.json` + `rules/AGENTS.md`.
- Install/link script (`install.sh` or CLI command) to wire plugin into `~/.gemini/config/plugins/agy-messenger/`.

**Acceptance Criteria:**
- [ ] Opening sessions in two separate repos auto-registers both sessions with distinct project aliases.
- [ ] Sending a message from Session A via `bus_send` persists to SQLite (and mirrors to Markdown when configured).
- [ ] Starting the next user turn in Session B automatically injects the unread message via `PreInvocation` without the user typing "check memos", and does **not** re-inject on `invocationNum > 0`.
- [ ] Policy-violating messages are rejected before hitting SQLite or disk.
- [ ] `NEEDS-OWNER` messages are clearly flagged and never marked auto-dispatchable.
- [ ] Unit + integration tests pass, including concurrent read/write tests and hook latency < 100 ms.

### Phase 2 — Active Push Sidecar Router
**Deliverables:**
- Daemon router process + `sidecar.json` template (with least-privilege `agent_permissions`).
- `ConversationService/GetConversation` runState probe + `agentapi send-message` dispatcher.
- Per-thread `max_hops` enforcement, retry/backoff, and idempotent dispatch tracking.
- Optional `CreateConversation` spawn-on-demand mode when no target session is open.

**Acceptance Criteria:**
- [ ] With sidecar enabled, a `bus_send` from Repo A wakes an idle Repo B session automatically without user intervention.
- [ ] If Repo B is `RUN_STATE_RUNNING`, the router queues/retries cleanly rather than colliding or dropping the message.
- [ ] `NEEDS-OWNER` messages and threads exceeding `max_hops` transition to `held_owner` and do **not** wake the target session.
- [ ] Restarting the sidecar never duplicate-delivers already dispatched messages.

### Phase 3 — MCP App Inbox UI & Owner Approval Workflow
**Deliverables:**
- Single-HTML MCP App (`ui://agy-messenger/inbox.html`) with `global` sidebar + `aux_pane` entrypoints.
- App-only (`visibility: ["app"]`) approval/hold/compose tools so only the human user can release `NEEDS-OWNER` gates.

**Acceptance Criteria:**
- [ ] Sidebar opens cleanly with `{}` entrypoint call and displays live threads, unread badges, and active sessions.
- [ ] Clicking **Approve** on a `NEEDS-OWNER` message releases it for delivery and resets thread `hop_count`.
- [ ] Agents cannot call `bus_approve_owner_gate` directly.

---

## 8. Locked Design Decisions (Confirmed)

1. **Implementation Stack:** **TypeScript + Node 26+** using built-in `node:sqlite` (`DatabaseSync`), `pnpm`, and `esbuild` single-file bundles (zero native addon compilation, ~55 ms hook cold start, unified toolchain across Phases 1–3).
2. **MCP Transport:** **Stdio MCP server (`agy-messenger_bus`) sharing SQLite WAL** in Phase 1; Phase 2 sidecar shares the same SQLite WAL database directly.
3. **Canonical Data & Config Directory:** Single user-owned directory `~/.config/agy-messenger/` (overridable via `AGY_MESSENGER_HOME` or `--data-dir`) shared across MCP server, hooks, owner CLI, and Phase 2 sidecar to prevent split-brain databases.
4. **Caller Identity:** `SessionStart` (and `PreInvocation` fallback for pre-existing sessions) registers the session and injects a 1-line identity (`conversation_id`, `project`). Write/session MCP tools require `conversation_id`, and the server derives authoritative `from_project` from SQLite.
5. **Multi-Session Routing:** Project-wide passive inbox tracked per session via `injection_receipts` until one session calls `bus_ack`; Phase 2 active push targets a single session (`explicit to_conversation_id` > matching `topic`/`role` > most-recently-seen).
6. **Default Delivery Mode:** `delivery_mode="auto"`, resolving to `passive` globally unless a target project explicitly opts into `push` in `config.json`.
7. **Passive Injection UX:** Hybrid inline + pointer (`<= 2 KB` per message, `<= 6 KB` batch inline; longer bodies point to `bus_read_thread`), plus compact `metadata.user_markdown` banner.
8. **`NEEDS-OWNER` & `hop_count` Governance:** `hop_count` is server-computed (default `max_hops = 4`). Held messages (`NEEDS-OWNER` or `max_hops` exceeded) are **not** sent to the target model—`PreInvocation` renders a human-only `metadata.user_markdown` banner (empty `systemMessage`), and approval happens only via the owner CLI (`agy-messenger approve <MSG-ID>`) in Phases 1–2 or app-only (`visibility: ["app"]`) UI tool in Phase 3.
9. **Content Policy (`policy.json`):** Hard-block before persistence supporting `max_body_bytes`, named regex patterns, literal substrings, restricted path prefixes, and optional project-pair route rules. Audit logs record rule ID/category only—never matched payloads.
10. **Markdown Mirror:** Optional auto-mirror on `bus_send` (clean start; disabled until configured in `config.json`) using atomic `O_CREAT | O_EXCL` writes with YAML frontmatter; legacy memo importer deferred to a follow-up CLI command.
11. **Phase 2 Busy/Missing Session Handling:** Queue + backoff retry when target is `RUN_STATE_RUNNING`; leave `pending` for passive pickup if no session is open unless `allow_spawn_conversation: true` is explicitly configured per project.
