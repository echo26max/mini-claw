// Telegram channel adapter — uses grammY
// Mirrors OpenClaw's channel model: receives messages, bridges to gateway

import { Bot } from "grammy";
import {
  type Channel,
  type InboundMessage,
  type OutboundMessage,
  type MessageHandler,
} from "./types.js";

export class TelegramChannel implements Channel {
  readonly type = "telegram";
  readonly name = "Telegram";

  private bot: Bot;
  private handler?: MessageHandler;
  /** Allowed user IDs — empty means allow all */
  private allowlist: Set<number>;

  constructor(token: string, allowedUserIds?: number[]) {
    this.bot = new Bot(token);
    this.allowlist = new Set(allowedUserIds ?? []);
  }

  async start(handler: MessageHandler): Promise<void> {
    this.handler = handler;

    this.bot.on("message:text", async (ctx) => {
      const userId = ctx.from.id;

      // Access control: if allowlist is set, only accept from allowed users
      if (this.allowlist.size > 0 && !this.allowlist.has(userId)) {
        await ctx.reply("⛔ Access denied. Your user ID is not in the allowlist.");
        return;
      }

      const message: InboundMessage = {
        channelMessageId: String(ctx.message.message_id),
        channelType: "telegram",
        chatId: String(ctx.chat.id),
        senderId: String(userId),
        senderName:
          ctx.from.username ??
          [ctx.from.first_name, ctx.from.last_name].filter(Boolean).join(" "),
        text: ctx.message.text,
        timestamp: ctx.message.date * 1000,
        replyTo: ctx.message.reply_to_message
          ? String(ctx.message.reply_to_message.message_id)
          : undefined,
        metadata: {
          chatType: ctx.chat.type,
          languageCode: ctx.from.language_code,
        },
      };

      await handler(message);
    });

    // Start polling
    this.bot.start({
      onStart: () => console.log("[telegram] Bot started polling"),
    });
  }

  async send(message: OutboundMessage): Promise<void> {
    const opts: Record<string, unknown> = {};
    if (message.replyTo) {
      opts.reply_to_message_id = Number(message.replyTo);
    }

    // Telegram has 4096 char limit per message — chunk if needed
    const chunks = this.chunkText(message.text, 4000);
    for (const chunk of chunks) {
      await this.bot.api.sendMessage(Number(message.chatId), chunk, opts);
    }
  }

  async stop(): Promise<void> {
    await this.bot.stop();
    console.log("[telegram] Bot stopped");
  }

  private chunkText(text: string, maxLen: number): string[] {
    if (text.length <= maxLen) return [text];
    const chunks: string[] = [];
    let remaining = text;
    while (remaining.length > 0) {
      // Try to break at newline
      let breakAt = remaining.lastIndexOf("\n", maxLen);
      if (breakAt <= 0) breakAt = maxLen;
      chunks.push(remaining.slice(0, breakAt));
      remaining = remaining.slice(breakAt).trimStart();
    }
    return chunks;
  }
}
