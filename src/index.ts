import qrcode from "qrcode-terminal";
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { WhatsAppClient, type WhatsAppInboundMessage } from "./whatsapp.js";

interface ChatSettings {
  enabled: boolean;
  name: string;
  tools: string[];
  readable_chats: string[];
  download_media: boolean;
  is_group?: boolean;
  last_sender_id?: string;
  last_sender_name?: string;
}

const DEFAULT_SETTINGS: ChatSettings = {
  enabled: false,
  name: "Unknown Chat",
  tools: [],
  readable_chats: [],
  download_media: false,
};

class FileStore {
  private readonly chatsRoot: string;
  private readonly settingsCache = new Map<string, ChatSettings>();
  private readonly memoryCache = new Map<string, string>();

  constructor(private readonly workspaceRoot: string) {
    this.chatsRoot = join(workspaceRoot, "chats");
  }

  getWorkspaceRoot(): string {
    return this.workspaceRoot;
  }

  getChatDir(chatId: string): string {
    return join(this.chatsRoot, chatId);
  }

  private getSettingsPath(chatId: string): string {
    return join(this.getChatDir(chatId), "settings.json");
  }

  async loadSettings(chatId: string): Promise<ChatSettings> {
    const cached = this.settingsCache.get(chatId);
    if (cached) return cached;

    const chatDir = this.getChatDir(chatId);
    await mkdir(chatDir, { recursive: true });

    const settingsPath = this.getSettingsPath(chatId);
    let settings = { ...DEFAULT_SETTINGS, name: chatId };

    try {
      const raw = await readFile(settingsPath, "utf8");
      settings = { ...settings, ...(JSON.parse(raw) as Partial<ChatSettings>) };
    } catch {
      await writeFile(settingsPath, `${JSON.stringify(settings, null, 2)}\n`, "utf8");
    }

    this.settingsCache.set(chatId, settings);
    return settings;
  }

  async updateSettings(chatId: string, patch: Partial<ChatSettings>): Promise<ChatSettings> {
    const current = await this.loadSettings(chatId);
    const next = { ...current, ...patch };
    const settingsPath = this.getSettingsPath(chatId);

    await writeFile(settingsPath, `${JSON.stringify(next, null, 2)}\n`, "utf8");
    this.settingsCache.set(chatId, next);
    return next;
  }

  async loadMemory(chatId: string): Promise<string> {
    const cached = this.memoryCache.get(chatId);
    if (cached !== undefined) return cached;

    const chatDir = this.getChatDir(chatId);
    await mkdir(chatDir, { recursive: true });

    const memoryPath = join(chatDir, "MEMORY.md");
    let memory = "";

    try {
      memory = await readFile(memoryPath, "utf8");
    } catch {
      await writeFile(memoryPath, "", "utf8");
    }

    this.memoryCache.set(chatId, memory);
    return memory;
  }

  async appendLog(chatId: string, record: Record<string, unknown>): Promise<void> {
    const chatDir = this.getChatDir(chatId);
    await mkdir(chatDir, { recursive: true });

    const logPath = join(chatDir, "log.jsonl");
    await appendFile(logPath, `${JSON.stringify(record)}\n`, "utf8");
  }
}

function toLogRecord(message: WhatsAppInboundMessage): Record<string, unknown> {
  return {
    ts: message.timestamp,
    message_id: message.messageId,
    chat_id: message.chatId,
    sender_id: message.senderId,
    sender_name: message.senderName,
    is_group: message.isGroup,
    from_me: message.fromMe,
    content_type: message.contentType,
    text: message.text,
    attachments: message.attachments,
  };
}

async function bootstrap(): Promise<void> {
  const workspaceRoot = process.env.WORKSPACE_ROOT || join(process.cwd(), "workspace");
  const authDir = process.env.WHATSAPP_AUTH_DIR || join(workspaceRoot, "auth");

  await mkdir(workspaceRoot, { recursive: true });

  const store = new FileStore(workspaceRoot);
  const client = new WhatsAppClient({
    authDir,
    logger: console,
    onQr: (qr) => {
      console.info("Scan this QR with WhatsApp Linked Devices:");
      qrcode.generate(qr, { small: true });
    },
    onReady: () => console.info(`WhatsApp is ready (workspace: ${store.getWorkspaceRoot()})`),
    resolveMediaDir: async ({ chatId }) => {
      const settings = await store.loadSettings(chatId);
      if (!settings.download_media) return undefined;
      return join(store.getChatDir(chatId), "attachments");
    },
    onMessage: async (message) => {
      try {
        await store.loadMemory(message.chatId);
        await store.updateSettings(message.chatId, {
          is_group: message.isGroup,
          last_sender_id: message.senderId || undefined,
          last_sender_name: message.senderName,
        });
        await store.appendLog(message.chatId, toLogRecord(message));
      } catch (error) {
        console.error("Failed to process inbound message", {
          chat_id: message.chatId,
          message_id: message.messageId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    },
  });

  await client.start();
}

const isMain = process.argv[1]
  ? import.meta.url === pathToFileURL(process.argv[1]).href
  : false;

if (isMain) {
  bootstrap().catch((error) => {
    console.error("Fatal startup error", error);
    process.exit(1);
  });
}

export { FileStore, bootstrap };
