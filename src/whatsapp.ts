import makeWASocket, {
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  getContentType,
  isJidGroup,
  jidNormalizedUser,
  normalizeMessageContent,
  useMultiFileAuthState,
  type WAMessage,
  type WASocket,
} from "baileys";
import { mkdir, writeFile } from "node:fs/promises";
import { extname, join } from "node:path";

export interface WhatsAppClientOptions {
  authDir: string;
  mediaDir?: string;
  resolveMediaDir?: (ctx: WhatsAppMediaContext) => string | undefined | Promise<string | undefined>;
  logger?: Pick<Console, "info" | "warn" | "error">;
  onQr?: (qr: string) => void;
  onReady?: () => void;
  onMessage: (event: WhatsAppInboundMessage) => Promise<void> | void;
}

export interface WhatsAppMediaContext {
  chatId: string;
  messageId: string;
  senderId: string;
  isGroup: boolean;
  contentType?: string;
}

export interface WhatsAppInboundAttachment {
  mimeType: string;
  fileName: string;
  filePath: string;
}

export interface WhatsAppInboundMessage {
  chatId: string;
  messageId: string;
  senderId: string;
  senderName?: string;
  isGroup: boolean;
  fromMe: boolean;
  timestamp: string;
  text: string;
  contentType?: string;
  raw: WAMessage;
  attachments: WhatsAppInboundAttachment[];
}

export class WhatsAppClient {
  private socket: WASocket | null = null;
  private isStarting = false;

  constructor(private readonly options: WhatsAppClientOptions) {}

  async start(): Promise<void> {
    if (this.socket || this.isStarting) return;
    this.isStarting = true;

    const { state, saveCreds } = await useMultiFileAuthState(this.options.authDir);
    const { version } = await fetchLatestBaileysVersion();

    const socket = makeWASocket({
      auth: state,
      version,
      markOnlineOnConnect: false,
      syncFullHistory: false,
    });

    socket.ev.on("creds.update", saveCreds);

    socket.ev.on("connection.update", async (update) => {
      if (update.qr) {
        this.options.onQr?.(update.qr);
      }

      if (update.connection === "open") {
        this.options.logger?.info("WhatsApp connected");
        this.options.onReady?.();
      }

      if (update.connection === "close") {
        this.socket = null;
        const error = update.lastDisconnect?.error as any;
        const statusCode = error?.output?.statusCode;
        const shouldReconnect = statusCode !== DisconnectReason.loggedOut;

        if (shouldReconnect) {
          this.options.logger?.warn("WhatsApp disconnected, reconnecting", {
            statusCode,
            error: error instanceof Error ? { message: error.message, name: error.name } : String(error),
          });
          this.isStarting = false;
          await this.start();
          return;
        }

        this.options.logger?.warn("WhatsApp logged out; remove authDir and relink", {
          statusCode,
        });
      }
    });

    socket.ev.on("messages.upsert", async (upsert) => {
      if (upsert.type !== "notify") return;

      for (const message of upsert.messages) {
        if (!message.message) continue;
        if (!message.key.remoteJid) continue;

        try {
          const event = await this.toInboundMessage(socket, message);
          if (!event) continue;
          await this.options.onMessage(event);
        } catch (error) {
          this.options.logger?.error("Failed to process inbound WhatsApp message", {
            chat_id: message.key.remoteJid,
            message_id: message.key.id,
            error: error instanceof Error ? { message: error.message, name: error.name } : String(error),
          });
        }
      }
    });

    this.socket = socket;
    this.isStarting = false;
  }

  async sendText(chatId: string, text: string): Promise<void> {
    if (!this.socket) throw new Error("WhatsApp socket not connected");
    await this.socket.sendMessage(chatId, { text });
  }

  async setTyping(chatId: string, typing: boolean): Promise<void> {
    if (!this.socket) return;
    await this.socket.sendPresenceUpdate(typing ? "composing" : "paused", chatId);
  }

  async stop(): Promise<void> {
    if (!this.socket) return;
    this.socket.end(undefined);
    this.socket = null;
    this.isStarting = false;
  }

  private async toInboundMessage(socket: WASocket, message: WAMessage): Promise<WhatsAppInboundMessage | null> {
    const chatId = message.key.remoteJid;
    if (!chatId) return null;

    const isGroup = Boolean(isJidGroup(chatId));
    const rawSenderId = message.key.participant ?? message.key.remoteJid ?? socket.user?.id;
    const senderId = rawSenderId ? jidNormalizedUser(rawSenderId) : "";
    const normalizedContent = normalizeMessageContent(message.message);
    const contentType = getContentType(normalizedContent) ?? undefined;
    const text = extractText(normalizedContent, contentType);
    const messageId = message.key.id || `${Date.now()}`;
    const mediaDir = await this.resolveMediaDir({
      chatId,
      messageId,
      senderId,
      isGroup,
      contentType,
    });
    const attachments = await this.extractAttachments(socket, message, contentType, mediaDir);

    return {
      chatId,
      messageId,
      senderId,
      senderName: message.pushName || undefined,
      isGroup,
      fromMe: Boolean(message.key.fromMe),
      timestamp: toIsoTimestamp(message.messageTimestamp),
      text,
      contentType,
      raw: message,
      attachments,
    };
  }

  private async extractAttachments(
    socket: WASocket,
    message: WAMessage,
    contentType?: string,
    mediaDir?: string,
  ): Promise<WhatsAppInboundAttachment[]> {
    const mediaTypes = new Set([
      "imageMessage",
      "videoMessage",
      "audioMessage",
      "documentMessage",
      "stickerMessage",
    ]);

    if (!contentType || !mediaTypes.has(contentType)) return [];
    if (!mediaDir) return [];

    await mkdir(mediaDir, { recursive: true });

    let buffer: Buffer;
    try {
      buffer = await downloadMediaMessage(
        message,
        "buffer",
        {},
        {
          logger: undefined as any,
          reuploadRequest: socket.updateMediaMessage,
        },
      );
    } catch (error) {
      this.options.logger?.error("Failed to download WhatsApp media", {
        chat_id: message.key.remoteJid,
        message_id: message.key.id,
        content_type: contentType,
        error: error instanceof Error ? { message: error.message, name: error.name } : String(error),
      });
      return [];
    }

    const inner = normalizeMessageContent(message.message) as any;
    const media = inner?.[contentType] ?? {};
    const mimeType = typeof media.mimetype === "string" ? media.mimetype : "application/octet-stream";
    const fileName = pickFileName(contentType, media.fileName, mimeType);
    const filePath = join(mediaDir, fileName);

    await writeFile(filePath, buffer);

    return [{ mimeType, fileName, filePath }];
  }

  private async resolveMediaDir(ctx: WhatsAppMediaContext): Promise<string | undefined> {
    if (this.options.resolveMediaDir) {
      return this.options.resolveMediaDir(ctx);
    }
    return this.options.mediaDir;
  }
}

function extractText(content: any, contentType?: string): string {
  if (!content) return "";

  const byType = extractTextByContentType(content, contentType);
  if (byType) return byType;

  return extractTextDeep(content);
}

function extractTextByContentType(content: any, contentType?: string): string {
  if (!content || !contentType) return "";
  if (contentType === "conversation") return content.conversation || "";
  if (contentType === "extendedTextMessage") return content.extendedTextMessage?.text || "";
  if (contentType === "imageMessage") return content.imageMessage?.caption || "";
  if (contentType === "videoMessage") return content.videoMessage?.caption || "";
  if (contentType === "documentMessage") return content.documentMessage?.caption || "";
  if (contentType === "buttonsResponseMessage") return content.buttonsResponseMessage?.selectedDisplayText || "";
  if (contentType === "listResponseMessage") {
    return content.listResponseMessage?.title || content.listResponseMessage?.description || "";
  }
  if (contentType === "templateButtonReplyMessage") {
    return content.templateButtonReplyMessage?.selectedDisplayText || "";
  }
  return "";
}

function extractTextDeep(value: unknown, depth = 0): string {
  if (depth > 6 || value == null) return "";
  if (typeof value === "string") return value;
  if (typeof value !== "object") return "";

  if (Array.isArray(value)) {
    for (const item of value) {
      const text = extractTextDeep(item, depth + 1);
      if (text) return text;
    }
    return "";
  }

  const obj = value as Record<string, unknown>;
  const directKeys = [
    "text",
    "caption",
    "conversation",
    "contentText",
    "selectedDisplayText",
    "title",
    "description",
  ];

  for (const key of directKeys) {
    const candidate = obj[key];
    if (typeof candidate === "string" && candidate.trim()) {
      return candidate;
    }
  }

  for (const nested of Object.values(obj)) {
    const text = extractTextDeep(nested, depth + 1);
    if (text) return text;
  }

  return "";
}

function toIsoTimestamp(messageTs: unknown): string {
  if (typeof messageTs === "number") return new Date(messageTs * 1000).toISOString();
  if (typeof messageTs === "string") return new Date(Number(messageTs) * 1000).toISOString();
  if (messageTs && typeof messageTs === "object" && "toNumber" in messageTs) {
    const seconds = (messageTs as { toNumber: () => number }).toNumber();
    return new Date(seconds * 1000).toISOString();
  }
  return new Date().toISOString();
}

function pickFileName(contentType: string, providedName: unknown, mimeType: string): string {
  if (typeof providedName === "string" && providedName.trim()) {
    return sanitizeFileName(providedName);
  }

  const ext = extensionFromMime(mimeType);
  return `${contentType}-${Date.now()}${ext}`;
}

function extensionFromMime(mimeType: string): string {
  const map: Record<string, string> = {
    "image/jpeg": ".jpg",
    "image/png": ".png",
    "image/webp": ".webp",
    "video/mp4": ".mp4",
    "audio/ogg": ".ogg",
    "audio/mpeg": ".mp3",
    "application/pdf": ".pdf",
  };

  const mapped = map[mimeType.toLowerCase()];
  if (mapped) return mapped;

  const ext = extname(mimeType);
  return ext || ".bin";
}

function sanitizeFileName(value: string): string {
  return value.replace(/[^a-zA-Z0-9._-]/g, "_");
}
