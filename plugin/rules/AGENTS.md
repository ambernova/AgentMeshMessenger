# Inter-Project Messenger (`agy-messenger`)

This workspace participates in the local Antigravity inter-project message bus (`agy-messenger_bus`).

## How to Use the Bus

1. **Always pass your registered `conversation_id`:**
   - At session start (or on your first turn), the hook injects a `[agy-messenger] Session registered: project="...", conversation_id="..."` line.
   - Pass that exact `conversation_id` to `bus_send`, `bus_ack`, and `bus_register_session` so the bus verifies your project identity server-side.

2. **Handle injected messages promptly:**
   - Unread messages for this project are injected automatically at turn start.
   - If a message body was truncated, call `bus_read_thread` before acting on it.
   - Once you have reviewed or acted on injected messages, call `bus_ack` with their IDs so they are marked handled across sessions.

3. **Respect workspace boundaries and governance:**
   - Use `bus_send` to coordinate across repositories—never edit files in sibling repositories directly.
   - Use `status: "NEEDS-OWNER"` whenever a cross-project decision requires human approval. Held messages remain blocked from target agents until the human owner runs `agy-messenger approve <MSG-ID>`.
   - Sent messages are immutable; send a reply referencing `ref_id` (and `thread_id`) to amend or follow up.
