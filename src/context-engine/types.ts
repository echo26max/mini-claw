// Context Engine types — mirrors OpenClaw's assemble/compact/ingest model

export interface Message {
  id: string;
  sessionId: string;
  role: "user" | "assistant" | "system";
  content: string;
  timestamp: number;
  /** Token count estimate for this message */
  tokens: number;
  /** Whether this message is a compaction summary replacing older messages */
  isSummary: boolean;
  /** Metadata: channel source, tool calls, etc. */
  metadata?: Record<string, unknown>;
}

export interface AssembleResult {
  messages: Message[];
  estimatedTokens: number;
  /** System prompt addition from context engine (e.g., memory recall) */
  systemPromptAddition?: string;
  /** Number of messages that were excluded due to budget */
  trimmedCount: number;
}

export interface CompactResult {
  ok: boolean;
  compacted: boolean;
  reason?: string;
  tokensBefore: number;
  tokensAfter: number;
  /** Summary text that replaced the compacted messages */
  summary?: string;
  /** ID of the first message kept (everything before was compacted) */
  firstKeptEntryId?: string;
}

export interface IngestResult {
  ingested: boolean;
  messageId: string;
  /** Duplicate detected */
  duplicate?: boolean;
}

export interface SessionInfo {
  sessionId: string;
  createdAt: number;
  lastActiveAt: number;
  messageCount: number;
  estimatedTokens: number;
}

export interface ContextEngineConfig {
  /** Max tokens for assembled context (default: 100000) */
  tokenBudget: number;
  /** When to trigger compaction as ratio of budget (default: 0.8) */
  compactionThreshold: number;
  /** Model to use for compaction summaries */
  compactionModel: string;
  /** Max messages to keep after compaction */
  maxMessagesAfterCompact: number;
}

export const DEFAULT_CONTEXT_CONFIG: ContextEngineConfig = {
  tokenBudget: 100_000,
  compactionThreshold: 0.8,
  compactionModel: "claude-sonnet-4-20250514",
  maxMessagesAfterCompact: 50,
};
