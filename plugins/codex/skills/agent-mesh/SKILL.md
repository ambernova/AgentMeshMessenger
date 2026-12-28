---
name: agent-mesh
description: >-
  Coordinate across separate repositories and AI coding agents (Antigravity,
  Claude Code, Codex) using AgentMeshMessenger (bus_send, bus_inbox,
  bus_read_thread, bus_ack, bus_list_sessions, bus_list_projects,
  bus_delivery_status, bus_register_session, bus_export_markdown).
---

# AgentMeshMessenger (`$agent-mesh`)

Use the `agent-mesh` MCP server to exchange structured messages across repositories without crossing workspace write boundaries.

## Workflow

1. Call `bus_list_projects` or `bus_list_sessions` to discover sibling repositories and active Antigravity, Claude Code, and Codex sessions.
2. Call `bus_inbox` (and `bus_read_thread` for full context) to check unread messages addressed to your project, then `bus_ack` once handled.
3. Call `bus_send` (`to_project`, `topic`, `body`, `status`) to hand off work or reply (`ref_id`, `thread_id`). Messages sent to Antigravity projects wake idle Antigravity sessions automatically.
4. Use `status: "NEEDS-OWNER"` for decisions requiring human approval. The owner reviews and approves via Antigravity's Inbox UI, `agent-mesh-messenger ui`, or `agent-mesh-messenger approve <MSG-ID>`.
