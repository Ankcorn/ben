# Chat Memory Notes

## User Goal
- Build a minimal agent named B.E.N. (Bio-Electronic Navigator), inspired by pi-mom, running in a k3s homelab on Raspberry Pi hardware.

## Architecture Intent
- Messaging platform target is WhatsApp via Baileys.
- Access control should be allowlisted/whitelisted phone numbers.
- User likes the idea of group chats as shared collaboration spaces.
- This is for user, girlfriend, and a few friends, so strict enterprise multi-tenancy is not required.

## Session/Isolation Decisions Discussed
- Recommended and accepted direction: session boundary should be per WhatsApp chat.
  - DM chat -> private session.
  - Group chat -> shared collaborative session.
- Recommended hybrid isolation model for simplicity:
  - Shared tools/skills runtime.
  - Separate per-chat context and memory.

## Data Model Clarifications
- `log.jsonl` vs `context.jsonl` distinction was clarified:
  - `log.jsonl` = append-only source-of-truth history.
  - `context.jsonl` = working LLM context that can be compacted/summarized.
- User explicitly asked to note file structure for storing messages.

## Planned File Structure (captured in plan.md)
- `/workspace/chats/<chatId>/log.jsonl`
- `/workspace/chats/<chatId>/context.jsonl`
- `/workspace/chats/<chatId>/attachments/`
- `/workspace/chats/<chatId>/MEMORY.md`

## Mom Internals Reviewed During Chat
- Two-queue concept:
  - Per-channel job queue (one run at a time per channel).
  - Per-run outbound message queue to keep UI updates/tool logs ordered.
- Run definition:
  - One full handling cycle for an incoming message/event.
  - Can include multiple model calls and tool calls; not equal to one API call.
- Events/cron flow:
  - Event JSON -> watcher -> cron callback -> synthetic platform event -> normal handler pipeline -> model prompt.
- Artifacts server concept:
  - Express static files + chokidar watcher + WebSocket live reload + Cloudflare tunnel.
- Sandbox model in mom:
  - Docker executor wraps commands with `docker exec ... sh -c ...`.
  - Workspace path mapped into container (`/workspace`).

## Kubernetes/Homelab Guidance Discussed
- In k3s, sandboxing would be adapted from Docker exec to pod/container boundaries.
- One-off pod startup is usually fast when images are local/cached; slower on cold pulls.
- With local Zot registry on Pi homelab, expected startup is acceptable if images stay small and warm/cached.

## User Preference on Planning Style
- User requested minimal planning docs: only add what user asks, no extra scope.

## Deep Mom Notes (Code-Level)

### Core Concepts to Recreate
- Dual-history architecture:
  - `log.jsonl` is append-only source of truth.
  - `context.jsonl` is model-facing session state and may be compacted.
  - Older history remains recoverable by searching log.
- Two-level queueing:
  - Channel queue serializes runs (one run at a time per channel/chat).
  - Per-run outbound queue serializes UI/tool updates to avoid out-of-order platform messages.
- Filesystem as control plane:
  - `skills/` for capabilities.
  - `events/*.json` for wakeups/scheduling.
  - `MEMORY.md` for durable behavior/preferences.

### Context Management Details in Mom
- Before each run, mom syncs unseen user messages from `log.jsonl` into session/context.
- Deduping is done with normalized user message text (strips timestamp prefix and attachment section for comparison).
- `AgentSession` handles retries and compaction boundaries; mom reports those lifecycle events.
- Mom reloads memory + skills every run, then rebuilds system prompt with fresh users/channels/skills/memory.

### Run Lifecycle (Mom Terminology)
- A run is one full handling cycle for one incoming trigger (message or scheduled event).
- A run can include multiple tool calls and multiple model calls.
- Start/end and tool lifecycle are surfaced through subscribed session events.

### Events/Cron in Mom
- Event files are JSON in `events/` with `immediate`, `one-shot`, or `periodic` types.
- `periodic` uses `croner` with explicit timezone.
- On trigger, watcher creates synthetic chat text: `[EVENT:filename:type:scheduleInfo] text`.
- Synthetic event is enqueued into normal message pipeline (same as user-triggered handling).
- Immediate/one-shot are deleted after enqueue; periodic persists until file deletion.
- Queue cap protection exists (max queue depth per channel) to avoid event overload.

### Slack-Specific Rendering Pattern (Portable Idea)
- Main message kept concise and progressively updated.
- Detailed tool args/results go to thread.
- Final assistant text replaces main message.
- Special `[SILENT]` response deletes transient status output (used for no-op periodic checks).

### Sandbox Execution in Mom
- Sandbox abstraction chooses host executor or Docker executor.
- Docker mode wraps commands with `docker exec <container> sh -c '<escaped>'`.
- Workspace path is translated to `/workspace` in container mode.
- Safety is boundary-based (container isolation), with mounted workspace still intentionally accessible.

### Artifacts Server Notes
- Docs describe optional artifacts server setup (not core runtime):
  - Express static host for files.
  - Chokidar recursive watch.
  - WebSocket broadcast reloads.
  - HTML injection for live-reload script when `?ws=true` is present.
  - Cloudflare Tunnel exposes localhost publicly.

### Relevant Mom Source Files Reviewed
- `mom/src/agent.ts`
- `mom/src/context.ts`
- `mom/src/main.ts`
- `mom/src/slack.ts`
- `mom/src/events.ts`
- `mom/src/store.ts`
- `mom/src/sandbox.ts`
- `mom/src/tools/bash.ts`
- `mom/docs/artifacts-server.md`
