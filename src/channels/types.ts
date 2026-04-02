// Channel abstraction — mirrors OpenClaw's multi-channel inbox

export interface InboundMessage {
  /** Unique message ID from the channel */
  channelMessageId: string;
  /** Channel identifier (e.g., "telegram", "discord") */
  channelType: string;
  /** Chat/conversation ID within the channel */
  chatId: string;
  /** Sender identifier */
  senderId: string;
  /** Sender display name */
  senderName: string;
  /** Message text content */
  text: string;
  /** Timestamp */
  timestamp: number;
  /** Optional: reply-to message ID */
  replyTo?: string;
  /** Channel-specific metadata */
  metadata?: Record<string, unknown>;
}

export interface OutboundMessage {
  chatId: string;
  text: string;
  replyTo?: string;
  metadata?: Record<string, unknown>;
}

export type MessageHandler = (message: InboundMessage) => Promise<void>;

/** Channel adapter interface — implement for each messaging platform */
export interface Channel {
  readonly type: string;
  readonly name: string;

  /** Start the channel (connect, listen for messages) */
  start(handler: MessageHandler): Promise<void>;

  /** Send a message through the channel */
  send(message: OutboundMessage): Promise<void>;

  /** Stop the channel */
  stop(): Promise<void>;
}
