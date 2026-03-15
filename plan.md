Building B.E.N. (Bio-Electronic Navigator), an agent inspired by mom, to run in my k3's home lab

WhatsApp powered using Baileys. Access control is managed per-chat via the `settings.json` file.

Session & Access Control:
- Default behavior: All WhatsApp chats (DMs or Groups) automatically provision a folder at `/workspace/chats/<chatId>`.
- Inside this folder, a `settings.json` file dictates behavior:
  - `enabled` (boolean): Whether the agent is allowed to interact with this chat.
  - `name` (string): Human-readable name of the chat or user (enriched by Baileys contact info or manually set) to give the LLM context of who it is speaking with.
  - `tools` (array): What specific tools the agent can use in this chat.
  - `readable_chats` (array): Other `chatId`s the agent is permitted to read/search from within this session to gain extra context.
  - `download_media` (boolean, optional): Whether inbound media in this chat should be downloaded to disk.
- DMs are private sessions, group chats are shared collaborative sessions.
- **Admin Chat / "God Mode"**: A specific `chatId` is passed to the container via environment variable (`ADMIN_CHAT_ID`). In this specific chat, the agent:
  - Has automatic access to search/read *all* other `chatId` contexts by default.
  - Has access to an exclusive `admin_settings` tool, allowing it to dynamically edit the `settings.json` of *other* chats (e.g., flipping `"enabled": true` for a new group, or adding a tool to a friend's chat).

Message storage file structure:
- /workspace/chats/<chatId>/log.jsonl (source-of-truth message history)
- /workspace/chats/<chatId>/context.jsonl (LLM context and tool results)
- /workspace/chats/<chatId>/attachments/ (downloaded media/files)
- /workspace/chats/<chatId>/MEMORY.md (chat-specific memory)
- /workspace/chats/<chatId>/settings.json (Per-chat configuration, active tools, and allowlist rules)

State Persistence (k3s):
- V1 will use the default k3s Local Path Provisioner.
- The `/workspace` directory will be mounted as a PersistentVolumeClaim (PVC) tied to the node.

Queueing Architecture (Two-level queueing):
- **Per-Channel Inbound Queue**: Ensures only one agent "run" executes at a time per WhatsApp chat. Achieved by managing an in-memory async queue (e.g., `p-queue` with concurrency 1) keyed by the WhatsApp `chatId`. This prevents overlapping processing and race conditions for the same conversation.
- **Per-Run Outbound Queue**: Serializes outgoing UI updates, tool execution logs, and final messages. Achieved by pushing updates to a sequential outbound queue that awaits the completion of each WhatsApp API send operation before processing the next, guaranteeing strict chronological order.

WhatsApp UI / UX:
- **State Representation**: Intermediate agent states (e.g., "Thinking...", "Running tool...") are represented seamlessly to the user via the native WhatsApp "typing..." indicator, avoiding spammy intermediate text messages.
- **Final Delivery**: The actual text payload and results are sent as a single, finalized WhatsApp message once the run completes.

Context Management & Compaction:
- `log.jsonl` acts as the immutable, append-only source of truth for all chat events.
- `context.jsonl` is the active working set passed to the LLM. 
- For V1, the system will use a simple sliding window (e.g., tailing the last N messages or tokens) for the active `context.jsonl` to prevent context length exhaustion.
- *Note:* If the underlying LLM platform (e.g., Anthropic's prompt caching or a specific API) handles deep contexts efficiently, aggressive compaction may be deferred.

Agent Capabilities (Tools):
- **Chat History Search (`search_log`)**: Based on the `mom` architecture, this tool performs a brute-force grep/filter across the append-only `log.jsonl` file. It accepts parameters (e.g., `query` string, `limit`, `date_range`) to return relevant historical messages that have fallen out of the active sliding window of `context.jsonl`.
- **Memory Management (`update_memory`)**: A tool allowing the agent to read and write directly to the `MEMORY.md` file for durable, cross-session behavior/preference tracking (e.g., "The user prefers concise answers").
- **Admin Settings Management (`admin_settings`)**: An exclusive tool available *only* to the `ADMIN_CHAT_ID` session. It allows the agent to dynamically edit the `settings.json` of any chat, enabling/disabling access, assigning names, or granting new tools.

Tool Access Control & Runtime Enforcement:
- Tools are assigned dynamically per chat via `settings.json` (`tools` array), so each chat can run with a different allowed toolset.
- The model prompt includes allowed tools for guidance, but access control is enforced programmatically at tool-dispatch time.
- At run start, the runtime loads `settings.tools` and constructs a per-run `allowedTools` set.
- On every tool call request:
  - If tool is not in `allowedTools`, the runtime rejects the call with a structured `tool_not_allowed` error result.
  - If tool is allowed, execution proceeds normally.
- `admin_settings` requires a hard runtime check `chatId === ADMIN_CHAT_ID` even if misconfigured in another chat's `settings.json`.
- `search_log` must enforce chat scope:
  - Non-admin chats may only read their own chat plus `readable_chats` entries.
  - Admin chat may read/search all chats by default.
- This creates defense in depth: prompt-level policy + hard runtime authorization.

Tech Stack & File Structure (V1):
- **Language**: TypeScript (Node.js)
- **WhatsApp Library**: `Baileys`
- **LLM SDK**: Official Anthropic SDK (e.g., `@anthropic-ai/sdk`)
- **Queueing**: `p-queue` (for in-memory async concurrency control)

Proposed Core Structure:
- `src/index.ts` : The main entry point, initializes components and wires up event listeners.
- `src/whatsapp.ts` : Wrapper around the Baileys library (connection lifecycle, sending typing indicators, formatting outgoing messages).
- `src/tools/*.ts` : Individual files for each agent tool (e.g., `search_log.ts`, `update_memory.ts`, `admin_settings.ts`).
- `src/persistence/*.ts` : File system interaction logic (e.g., `logs.ts`, `context.ts`, `settings.ts`) handling the reading/writing of the `/workspace` JSONL and Markdown files.
