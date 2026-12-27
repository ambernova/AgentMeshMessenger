# Antigravity Inter-Project Messenger (`agy-inter-project-messenger`)

A native inter-project messaging layer for **Google Antigravity** that lets independent Antigravity sessions running across separate repositories exchange structured messages, track threads, enforce governance gates, and wake target sessions automatically—without manual copy-pasting or triggering *"check memos"* commands.

## Why This Exists

Coordinating work across multiple independent repositories (each with its own Antigravity workspace and single-repo write boundary) via shared file-drop directories quickly becomes error-prone:
- Users have to manually switch sessions and prompt each agent to check for new memos.
- Thread state, unread status, acknowledgments, and human approval gates (`NEEDS-OWNER`) are hard to track across flat Markdown files.
- Cross-workspace file access adds friction against per-workspace sandboxes.

`agy-inter-project-messenger` replaces ad-hoc file-drop coordination with a **global Antigravity plugin** combining:
1. **Shared Local MCP Message Bus** (SQLite WAL + optional append-only Markdown audit mirror)
2. **Lifecycle Hooks (`SessionStart` / `PreInvocation`)** for automatic session registration and zero-friction passive inbox injection
3. **Background Sidecar Push Router** (`agentapi` + `ConversationService`) for opt-in active wake-up of target project sessions with loop and governance guardrails
4. **Optional MCP App UI** (`global` sidebar / `aux_pane`) for a unified cross-project inbox and one-click approval control plane

## Repository Layout

```text
agy-inter-project-messenger/
├── README.md
├── GEMINI.md                        # Standing project rules & invariants for Antigravity sessions
└── docs/
    └── SCOPE_AND_REQUIREMENTS.md    # Full project scope, architecture, platform contracts & phased roadmap
```

## Getting Started (For the Next Antigravity Session)

1. Read [docs/SCOPE_AND_REQUIREMENTS.md](docs/SCOPE_AND_REQUIREMENTS.md) end-to-end.
2. Confirm the **Open Design Decisions** in Section 8 with the user (runtime stack, transport, sidecar delivery defaults, Markdown mirror path).
3. Start with **Phase 1** (Core SQLite Bus + MCP Server + `SessionStart`/`PreInvocation` hooks + policy filter + tests) before adding Phase 2 (active push sidecar) and Phase 3 (MCP App sidebar UI).
