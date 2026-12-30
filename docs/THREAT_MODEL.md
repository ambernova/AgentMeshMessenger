# AgentMeshMessenger Threat Model

This document defines the security boundaries, threat scenarios, mitigations, and explicit non-goals of **AgentMeshMessenger** (`agent-mesh-messenger` / `agy-messenger`). For reporting security vulnerabilities, see [SECURITY.md](../SECURITY.md).

---

## 1. Deployment Scope & Trust Model

AgentMeshMessenger is a **local-first, single-operator** inter-project message bus running on one developer workstation (macOS, Linux, or Windows).

### Trust Boundaries
1. **Host OS & Human Operator (Trusted):** The human operator owns `~/.config/agent-mesh-messenger/` (or `$AGENT_MESH_HOME`), `config.json`, `policy.json`, `bus.sqlite`, and the CLI / Unified Inbox UI.
2. **Connected AI Agent Sessions (Semi-Trusted, Repo-Scoped):** Each agent session runs inside its own repository workspace (Antigravity, Claude Code, Codex CLI, Cursor, Claude Desktop). Agents may be prompt-injected by untrusted repository contents or behave erroneously (looping, attempting to spoof another repo, attempting to approve their own gated messages, or attempting to read held payloads).
3. **Other Local Processes / Browser Tabs (Untrusted for Loopback UI):** When the operator launches `agent-mesh-messenger ui` on `127.0.0.1`, arbitrary browser tabs running on the same workstation must not be able to invoke owner actions via CSRF or DNS rebinding.

### Explicit Non-Goals
- Multi-tenant internet-exposed hosting or remote network synchronization across untrusted machines.
- Defending against a compromised local OS user account with direct filesystem write access to `bus.sqlite` or `policy.json` (standard OS file permissions `0600`/`0700` apply).

---

## 2. Threat Matrix & Mitigations

| Threat | Attack Vector | Mitigation in AgentMeshMessenger |
| :--- | :--- | :--- |
| **1. Cross-Workspace Editing / Sandbox Escape** | An agent tries to read or edit files in a sibling repository directly. | AgentMeshMessenger never reads, writes, or executes commands inside sibling repositories. All cross-repo coordination flows strictly through structured, immutable messages on the bus. |
| **2. Sender Identity Spoofing** | A prompt-injected agent passes another project's alias or `conversation_id` to impersonate a privileged repo (e.g., claiming to be `infra` or `release`). | `from_project` is never trusted from tool arguments. On Antigravity, `conversation_id` is resolved against server-side `sessions` registered by `SessionStart` hooks. On external `--client` Stdio MCP servers, identity is bound server-side to the launched workspace `cwd` and fixed synthetic session ID; mismatches throw `SENDER_SPOOF_BLOCKED`. |
| **3. Privilege Escalation via Owner Tools** | An external MCP agent (or prompt-injected Antigravity model) tries to call owner approval, route policy, or retention tools. | All owner UI actions (`app_*`) carry `_meta.ui.visibility: ["app"]` (hidden from models in Antigravity). External MCP servers run in `--agent-only` mode, which completely omits all `app_*` tools and the `ui://` resource from registration. Owner approvals (`approve`, `dismiss`) are never exposed as agent MCP tools. |
| **4. Reading Held / Gated Payloads (Direct or Search Side-Channel)** | A target agent tries to read or oracle-probe a message held in `held_owner` (`NEEDS-OWNER`, `MAX_HOPS_EXCEEDED`, or `ask` route policy) before human approval. | `bus_inbox` and `bus_read_thread` redact held message bodies for non-sender agents. `bus_search` (FTS5 and `LIKE` fallback) completely excludes `held_owner` rows for non-sender agents so attackers cannot use FTS5 queries as a boolean oracle to extract held content. |
| **5. Infinite Agent-to-Agent Loops (Token Burn / DoS)** | Two active sessions bounce messages back and forth indefinitely. | Server-side per-thread `hop_count` enforcement against `max_hops` (default `4`) automatically pauses the thread in `held_owner` (`MAX_HOPS_EXCEEDED`) until the human owner approves or replies. `notify_on_ack` completion receipts are non-looping and never increment hop cascades. `PreInvocation` hooks debounce strictly on `invocationNum == 0`. |
| **6. Secret or Restricted-Term Leakage** | An agent includes API keys, credentials, forbidden local paths, or restricted terms in a cross-repo message. | Synchronous, **fail-closed** content policy engine (`policy.json`) runs *before* any SQLite insert, Markdown mirror write, or push dispatch. Malformed `policy.json` blocks all sends fail-closed. Violation errors report only rule IDs/categories and never echo matched secret values. |
| **7. Audit Trail Tampering** | An agent or bug attempts to mutate or delete historical messages to cover tracks. | SQLite triggers enforce strict append-only immutability on `messages` (`BEFORE UPDATE` unconditionally aborts; `BEFORE DELETE` aborts outside the owner's guarded retention-purge transaction). Optional Markdown mirror files are written append-only and never overwrite existing files. |
| **8. Localhost Web UI CSRF / DNS Rebinding (`agent-mesh-messenger ui`)** | A malicious browser tab attempts to POST to `http://127.0.0.1:<port>/api/tool` to approve a held message or change route policies. | Binds strictly to `127.0.0.1`, validates exact `Host` and `Origin` headers against the ephemeral loopback origin, requires a per-process 32-byte random `X-Agy-Token` header injected into the served HTML `<meta>` tag, and enforces a strict Content-Security-Policy (`default-src 'none'`). |
| **9. SQL Injection & Command Injection** | Maliciously crafted topics, search queries, or message bodies attempt SQL or shell execution. | All SQLite queries use parameterized bindings (`?`). FTS5 queries with malformed punctuation fall back safely to quoted tokens or parameterized `LIKE`. Subprocesses (hooks, sidecar dispatch, CLI checks) use argument arrays (`execFileSync`/`spawn`) without shell interpolation. |
| **10. Mid-Turn Session Corruption (Active Push)** | Push delivery injects a message into an Antigravity session while it is actively executing tools. | The Push Router queries live session `runState` via `ConversationService` before dispatch. If `RUN_STATE_RUNNING`, delivery is deferred with exponential backoff until `RUN_STATE_IDLE`. External clients (`claude-code`, `codex`, `cursor`) are deferred (`deferred_external`) to their native turn hooks rather than forced. |

---

## 3. Verifying Security Posture Locally

Run the built-in diagnostic command at any time:

```bash
agent-mesh-messenger doctor
```

This verifies Node.js + native `node:sqlite` FTS5 availability, WAL mode, `PRAGMA quick_check`, FTS5 index parity, fail-closed `policy.json` validity, pending owner approval holds, and installed client plugin bundles.
