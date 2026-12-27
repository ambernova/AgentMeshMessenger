---
description: Standing Antigravity rules, architecture invariants, and safety guardrails for agy-inter-project-messenger.
---

# GEMINI.md — `agy-inter-project-messenger`

## Project Mission
Build a clean, reusable, local-first inter-project messaging plugin for Google Antigravity so separate project sessions can exchange structured messages, maintain audit trails, and coordinate safely across repository boundaries.

## Standing Engineering Invariants

1. **Generic Core, Externalized Config:**
   - Keep the codebase generic and reusable across any multi-repo suite.
   - Never hardcode repo-specific names, workspace paths, secrets, proprietary data, or sensitive blocklist terms into source code or committed fixtures. Load project mappings, export directories, and content-policy rules from machine-local configuration (e.g., `~/.config/agy-messenger/` or `$PLUGIN_DATA`).

2. **Strict Workspace Boundary Respect:**
   - The messenger coordinates *communication* between project sessions; it must never edit files in sibling repositories on an agent's behalf or bypass Antigravity's workspace permissions/sandbox.

3. **Append-Only Auditability & Immutability:**
   - Sent messages are immutable records (edits/updates append new messages or status transitions; never mutate historical message bodies).
   - When Markdown mirroring is enabled, mirrored files are strictly append-only (never overwrite an existing memo file).

4. **Fail-Open, Fast Lifecycle Hooks:**
   - `SessionStart` and `PreInvocation` hooks run on the agent's critical path. Keep execution fast (<100 ms target) and strictly conform to Antigravity's camelCase protojson schema.
   - Always debounce `PreInvocation` on `invocationNum == 0` so unread notices are injected at most once per turn, never after every tool call.

5. **Governance & Loop Safety (Non-Negotiable):**
   - Messages with status `NEEDS-OWNER` must **never** trigger automatic push wake-up to another session; they remain held until explicitly approved by the human owner.
   - Active push delivery must enforce per-thread hop limits (`max_hops`), idempotent delivery tracking, and content-policy checks prior to persistence/dispatch.

6. **Git Discipline:**
   - Work in clean commits/branches; never commit local SQLite databases, logs, or machine-local configs containing user paths or secrets.

7. **Verify Before Declaring Done:**
   - Every phase requires automated unit and integration tests covering concurrent SQLite WAL access, hook JSON I/O contracts, policy filtering, hop-limit enforcement, and idempotent delivery.
