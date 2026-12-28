---
name: inbox
description: >-
  Open the Inter-Project Messenger Inbox in the right side pane filtered to
  messages from and to the current project. Supports optional arguments like
  "approvals", "sessions", "audit", or "all".
---

# Open Project Inbox (`/inbox`)

Immediately open the **Inter-Project Inbox** MCP App in the right side pane scoped to the current workspace's project alias.

## Steps

1. Determine the current session's `conversation_id` and `project` alias from the injected `[agy-messenger] Session registered: project="...", conversation_id="..."` notice (if missing, call `bus_list_sessions` to look up the current workspace).
2. Inspect any user argument after `/inbox`:
   - *(no argument)* → call `bus_open_inbox` with `project: "<current-project>"`, `conversation_id: "<current-conversation-id>"`, `tab: "inbox"`.
   - `all` → call `bus_open_inbox` with `tab: "inbox"` (omitting `project` to show all projects).
   - `approvals` → call `bus_open_inbox` with `project: "<current-project>"`, `tab: "approvals"`.
   - `sessions` → call `bus_open_inbox` with `project: "<current-project>"`, `tab: "sessions"`.
   - `analytics` → call `bus_open_inbox` with `project: "<current-project>"`, `tab: "analytics"`.
   - `audit` → call `bus_open_inbox` with `project: "<current-project>"`, `tab: "audit"`.
3. Reply in **1–2 concise sentences** summarizing the returned counts (threads, unread, held approvals) and letting the user know the **Inter-Project Inbox** side pane is open. Do not attempt to approve held messages yourself.
