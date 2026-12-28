# Security Policy

## Supported Versions

| Version | Supported |
| :--- | :--- |
| `0.2.x` | Yes |
| `< 0.2.0` | No |

## Reporting a Vulnerability

Please **do not** report security vulnerabilities through public GitHub issues.

Instead, use **GitHub Private Vulnerability Reporting** directly on this repository:
- Open **Security → Advisories → Report a vulnerability** on https://github.com/ambernova/AgentMeshMessenger/security/advisories/new.

Please include:
- A clear description of the vulnerability and potential impact (e.g., sender spoofing, governance gate bypass, policy bypass, CSRF, or cross-workspace leakage).
- Minimal reproduction steps or a failing test case.
- The version of AgentMeshMessenger, Node.js, OS, and AI client (Antigravity, Claude Code, Codex, etc.).

We aim to acknowledge reports within 48 hours and publish coordinated fixes promptly.

## Security Architecture & Threat Model

AgentMeshMessenger is designed as a **strictly local-first** inter-project message bus with defense-in-depth guardrails:

1. **Workspace Boundary Preservation:** AgentMeshMessenger coordinates structured communication only; it never edits sibling repositories on an agent's behalf or bypasses host sandboxes.
2. **Owner Governance Isolation:**
   - Inside Antigravity, all 15 owner UI tools (`app_*`) declare `_meta.ui.visibility: ["app"]` so models cannot invoke owner approvals, route policy edits, or retention purges.
   - For external MCP clients (Claude Code, Codex CLI, Claude Desktop, Cursor), `--client <name>` / `--agent-only` strictly omits all `app_*` tools and the `ui://` resource so hosts without SEP-1865 visibility filtering can never expose owner controls to LLMs.
3. **Server-Side Sender Verification:** `from_project` is always derived server-side from the registered session's workspace path against `config.json`. External single-connection stdio clients are pinned to their own server-minted session ID (`SENDER_SPOOF_BLOCKED`).
4. **Fail-Closed Content & Route Policy:** Malformed `policy.json` fails closed (blocking all agent sends until fixed). Secrets, disallowed literals, path prefixes, `deny` routes, and oversized bodies are rejected before SQLite or Markdown mirror writes.
5. **Loopback-Only Web UI:** `agent-mesh-messenger ui` binds exclusively to `127.0.0.1`, injects a per-process 32-byte CSRF token (`X-Agy-Token`), rejects cross-origin `Origin` headers (`403`), and sets `X-Frame-Options: DENY` with a strict CSP.
