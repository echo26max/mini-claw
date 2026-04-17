import { Bot } from "grammy";
import type { Channel, InboundMessage, OutboundMessage, MessageHandler } from "./types";

export class TelegramChannel implements Channel {
  readonly type = "telegram";
  private bot: Bot;
  private allowlist: Set<number>;

  constructor(token: string, allowedUserIds?: number[]) {
    this.bot = new Bot(token);
    this.allowlist = new Set(allowedUserIds ?? []);
  }

  async start(handler: MessageHandler): Promise<void> {
    this.bot.on("message:text", async (ctx) => {
      if (this.allowlist.size > 0 && !this.allowlist.has(ctx.from.id)) return;
      const msg: InboundMessage = {
        channelMessageId: String(ctx.message.message_id),
        channelType: "telegram",
        chatId: String(ctx.chat.id),
        senderId: String(ctx.from.id),
        senderName: ctx.from.username ?? [ctx.from.first_name, ctx.from.last_name].filter(Boolean).join(" "),
        text: ctx.message.text,
        timestamp: ctx.message.date * 1000,
        replyTo: ctx.message.reply_to_message ? String(ctx.message.reply_to_message.message_id) : undefined,
        metadata: { chatType: ctx.chat.type },
      };
      await handler(msg);
    });
    this.bot.start({ onStart: () => console.log("[telegram] Bot started") });
  }

  async send(message: OutboundMessage): Promise<void> {
    for (const chunk of TelegramChannel.chunkText(message.text, 4000)) {
      await this.bot.api.sendMessage(Number(message.chatId), chunk,
        message.replyTo ? { reply_to_message_id: Number(message.replyTo) } as any : undefined
      );
    }
  }

  async stop(): Promise<void> {
    await this.bot.stop();
  }

  static chunkText(text: string, maxLen: number): string[] {
    if (text.length <= maxLen) return [text];
    const chunks: string[] = [];
    let remaining = text;
    while (remaining.length > 0) {
      let breakAt = remaining.lastIndexOf("\n", maxLen);
      if (breakAt <= 0) breakAt = maxLen;
      chunks.push(remaining.slice(0, breakAt));
      remaining = remaining.slice(breakAt).trimStart();
    }
    return chunks;
  }
}
