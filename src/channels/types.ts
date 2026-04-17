export interface InboundMessage {
  channelMessageId: string;
  channelType: string;
  chatId: string;
  senderId: string;
  senderName: string;
  text: string;
  timestamp: number;
  replyTo?: string;
  metadata?: Record<string, unknown>;
}

export interface OutboundMessage {
  chatId: string;
  text: string;
  replyTo?: string;
}

export type MessageHandler = (message: InboundMessage) => Promise<void>;

export interface Channel {
  readonly type: string;
  start(handler: MessageHandler): Promise<void>;
  send(message: OutboundMessage): Promise<void>;
  stop(): Promise<void>;
}
