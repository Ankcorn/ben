import { Agent, type AgentMessage, type AgentTool } from "@mariozechner/pi-agent-core";
import { getModel, type AssistantMessage, type Message } from "@mariozechner/pi-ai";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

const model = getModel("anthropic", "claude-sonnet-4-5");

export type ChatMode = "dm" | "group" | "admin";

export interface ChatSettings {
  enabled: boolean;
  name: string;
  tools: string[];
  readable_chats: string[];
  download_media?: boolean;
}

export interface InboundEvent {
  chatId: string;
  text: string;
  ts: string;
  senderName?: string;
}

export interface AgentStore {
  appendLog(chatId: string, record: Record<string, unknown>): Promise<void>;
}

export interface BENAgentConfig {
  chatId: string;
  mode: ChatMode;
  settings: ChatSettings;
  systemPrompt: string;
  tools: AgentTool<any>[];
  contextFile: string;
  store: AgentStore;
}

export class BENAgent {
  private readonly chatId: string;
  private readonly mode: ChatMode;
  private readonly settings: ChatSettings;
  private readonly store: AgentStore;
  private readonly contextFile: string;
  private readonly agent: Agent;

  private constructor(config: BENAgentConfig, agent: Agent) {
    this.chatId = config.chatId;
    this.mode = config.mode;
    this.settings = config.settings;
    this.store = config.store;
    this.contextFile = config.contextFile;
    this.agent = agent;
  }

  static async create(config: BENAgentConfig): Promise<BENAgent> {
    const messages = await loadContextMessages(config.contextFile);
    const tools = config.tools.map((tool) => wrapWithAuthorization(tool, config));

    const agent = new Agent({
      initialState: {
        model,
        systemPrompt: config.systemPrompt,
        tools,
        messages,
        thinkingLevel: "off",
      },
    });

    return new BENAgent(config, agent);
  }

  async run(event: InboundEvent): Promise<string> {
    const runId = `run_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

    await this.store.appendLog(this.chatId, {
      ts: event.ts,
      run_id: runId,
      type: "user_message",
      sender_name: event.senderName ?? null,
      text: event.text,
    });

    if (!this.settings.enabled) {
      const disabled = "This chat is currently disabled. Ask admin to enable it.";
      await this.store.appendLog(this.chatId, {
        ts: new Date().toISOString(),
        run_id: runId,
        type: "assistant_message",
        text: disabled,
      });
      return disabled;
    }

    try {
      await this.agent.prompt(event.text);
      await persistContextMessages(this.contextFile, this.agent.state.messages);
    } catch (error) {
      await this.store.appendLog(this.chatId, {
        ts: new Date().toISOString(),
        run_id: runId,
        type: "agent_error",
        error: error instanceof Error ? { message: error.message, name: error.name } : String(error),
      });
      throw error;
    }

    const finalText = extractLastAssistantText(this.agent.state.messages);

    await this.store.appendLog(this.chatId, {
      ts: new Date().toISOString(),
      run_id: runId,
      type: "assistant_message",
      text: finalText,
    });

    return finalText;
  }

  setSystemPrompt(prompt: string): void {
    this.agent.setSystemPrompt(prompt);
  }

  getMode(): ChatMode {
    return this.mode;
  }
}

function wrapWithAuthorization(tool: AgentTool<any>, config: BENAgentConfig): AgentTool<any> {
  return {
    ...tool,
    execute: async (toolCallId: string, args: any, signal?: AbortSignal, onUpdate?: any) => {
      const check = authorize(tool.name, args ?? {}, config);
      if (!check.ok) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ ok: false, error_code: check.errorCode, message: check.reason }),
            },
          ],
          details: { ok: false },
        } as any;
      }
      return tool.execute(toolCallId, args, signal, onUpdate);
    },
  };
}

function authorize(
  toolName: string,
  args: Record<string, unknown>,
  config: BENAgentConfig,
): { ok: true } | { ok: false; errorCode: string; reason: string } {
  const allowed = new Set(config.settings.tools);
  if (config.mode === "admin") allowed.add("admin_settings");

  if (!allowed.has(toolName)) {
    return { ok: false, errorCode: "tool_not_allowed", reason: `Tool '${toolName}' is not allowed in this chat.` };
  }

  if (toolName === "admin_settings" && config.mode !== "admin") {
    return { ok: false, errorCode: "admin_only_tool", reason: "Only admin chat can use admin_settings." };
  }

  if (toolName === "search_log" && config.mode !== "admin") {
    const target = typeof args.chat_id === "string" ? args.chat_id : config.chatId;
    const readable = new Set([config.chatId, ...config.settings.readable_chats]);
    if (!readable.has(target)) {
      return { ok: false, errorCode: "chat_scope_denied", reason: `Not allowed to read chat '${target}'.` };
    }
  }

  return { ok: true };
}

async function loadContextMessages(contextFile: string): Promise<Message[]> {
  await mkdir(dirname(contextFile), { recursive: true });

  try {
    const raw = await readFile(contextFile, "utf8");
    return raw
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean)
      .flatMap((line) => {
        try {
          const parsed = JSON.parse(line) as unknown;
          return isLlmMessage(parsed) ? [parsed] : [];
        } catch {
          return [];
        }
      });
  } catch {
    return [];
  }
}

async function persistContextMessages(contextFile: string, messages: AgentMessage[]): Promise<void> {
  await mkdir(dirname(contextFile), { recursive: true });

  const serializable = messages.filter(isLlmMessage);
  const content = serializable.map((message) => JSON.stringify(message)).join("\n");
  await writeFile(contextFile, content ? `${content}\n` : "", "utf8");
}

function isLlmMessage(value: unknown): value is Message {
  if (!value || typeof value !== "object") return false;
  const role = (value as { role?: unknown }).role;
  return role === "user" || role === "assistant" || role === "toolResult";
}

function extractLastAssistantText(messages: AgentMessage[]): string {
  const assistant = [...messages].reverse().find(isAssistantMessage);
  if (!assistant) return "I could not complete that request.";

  const text = assistant.content
    .flatMap((part) => (part.type === "text" && typeof part.text === "string" ? [part.text] : []))
    .join("\n")
    .trim();

  if (text) return text;
  if (assistant.errorMessage) return assistant.errorMessage;
  return "I could not complete that request.";
}

function isAssistantMessage(message: AgentMessage): message is AssistantMessage {
  return isLlmMessage(message) && message.role === "assistant";
}
