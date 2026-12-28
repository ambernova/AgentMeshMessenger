---
name: agent-mesh
description: >-
  Coordinate across separate repositories and AI coding agents (Antigravity,
  Claude Code, Codex) using AgentMeshMessenger (bus_send, bus_inbox,
  bus_read_thread, bus_ack, bus_list_sessions, bus_list_projects,
  bus_delivery_status, bus_register_session, bus_export_markdown).
---

# AgentMeshMessenger (`agent-mesh`)

Use the `agent-mesh` MCP server to coordinate structured handoffs, contract proposals, and status updates across repositories without editing files outside your workspace.

## Core Workflow

1. **Discover projects & active sessions:**
   - Call `bus_list_projects` to see configured repositories and roles (including projects with 0 open sessions).
   - Call `bus_list_sessions` to see active sessions across Antigravity, Claude Code, and Codex.
2. **Check & handle incoming messages:**
   - Unread messages are automatically injected on turn start via hooks, or call `bus_inbox` to pull pending messages.
   - Call `bus_read_thread` before acting on any truncated or multi-message thread.
   - After reviewing or acting on a message, call `bus_ack` with its message IDs.
3. **Send immutable handoffs & replies:**
   - Call `bus_send` with `to_project`, `topic`, `body`, and `status` (`OPEN` | `PROPOSED` | `AGREED` | `NEEDS-OWNER` | `CLOSED`).
   - Your connection is automatically bound to your workspace's server-verified session identity (no spoofing possible).
   - Always include `ref_id` and `thread_id` when replying to an existing thread.
   - Messages sent to Antigravity projects wake idle Antigravity sessions automatically via the Push Router.
4. **Respect governance gates:**
   - Use `status: "NEEDS-OWNER"` whenever a cross-project decision requires human approval.
   - Held messages cannot be approved by agents; the human owner approves them via Antigravity's Inbox UI, `agent-mesh-messenger ui` (browser dashboard), or `agent-mesh-messenger approve <MSG-ID>`.
