---
name: agy-messenger
description: >-
  Coordinate across separate Antigravity project workspaces using the local
  inter-project message bus (bus_send, bus_inbox, bus_read_thread, bus_ack,
  bus_list_sessions, bus_register_session, bus_export_markdown). Use when
  sending handoffs, checking cross-repo threads, claiming a session role, or
  troubleshooting message delivery and NEEDS-OWNER holds.
---

# Antigravity Inter-Project Messenger (`agy-messenger`)

## Tool Overview

All tools are served by the local `agy-messenger_bus` MCP server backed by a shared SQLite WAL database in `~/.config/agy-messenger/bus.sqlite` (or `$AGY_MESSENGER_HOME`).

- **`bus_send`**: Persist an immutable message after synchronous content-policy validation. Requires your registered `conversation_id` (injected at session start). Supports optional `notify_on_ack: true` for a non-looping completion receipt when the recipient calls `bus_ack`.
- **`bus_inbox`**: Query unread or historical messages for this project. Held (`NEEDS-OWNER` / `MAX_HOPS_EXCEEDED` / `ROUTE_ASK_POLICY`) payloads are never shown to agents.
- **`bus_read_thread`**: Read the full ordered history of a `thread_id` (`THR-...`) or `msg_id` (`MSG-...`).
- **`bus_ack`**: Acknowledge message IDs once handled so they are cleared for the project (and emit a receipt if sender set `notify_on_ack: true`).
- **`bus_delivery_status`**: Check honest end-to-end delivery state (`pending | held_owner | dispatched | acked | failed`, attempts, last error, ack note) for a specific `MSG-XXXX`.
- **`bus_list_projects`**: Read-only discovery of all configured and active projects (including projects with 0 open sessions), their groups, `default_role`, and delivery modes.
- **`bus_list_sessions`**: Discover active sessions across projects, their aliases, roles, topics, and last-seen times.
- **`bus_register_session`**: Claim a `role` (e.g., `"lead"`, `"architect"`), subscribe to `topics`, or set `accept_incoming: false`.
- **`bus_export_markdown`**: Export a thread or time window to append-only Markdown files.
- **`bus_open_inbox`**: Open the interactive **AgentMesh Inbox** MCP App in the right side pane (also via `/inbox`, `/inbox approvals`, or `/inbox analytics`).

## Status Lifecycle

- `OPEN`: Initial request, question, or handoff.
- `PROPOSED`: Proposed contract, schema, or plan awaiting peer agreement.
- `AGREED`: Confirmed alignment between projects.
- `NEEDS-OWNER`: Requires human owner sign-off. Delivery is automatically held (`held_owner`) and hidden from target agents until the owner approves via `agy-messenger approve <MSG-ID>`.
- `CLOSED`: Thread resolved.

## Threading & Immutability

- Never attempt to edit a sent message. Post a follow-up with `ref_id: "MSG-XXXX"` (the thread is inferred automatically from `ref_id`).
- Automated thread exchanges increment a server-computed `hop_count`. Reaching `max_hops` (default `4`) automatically holds the message for human owner review; owner approval releases delivery and resets `hop_count` to `0`.

## Troubleshooting

- **`UNKNOWN_SESSION` error**: Confirm you passed the exact `conversation_id` from the `[agy-messenger] Session registered:` notice.
- **`POLICY_VIOLATION` error**: Review the returned `category` and `rule_id`, remove restricted content or paths, and retry.
- **Owner approval needed**: Ask the human user to inspect and approve via terminal:
  - `agy-messenger status`
  - `agy-messenger read MSG-XXXX`
  - `agy-messenger approve MSG-XXXX`
