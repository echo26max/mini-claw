// Minimal types needed for tests to compile

export interface Message {
  id: string;
  sessionId: string;
  role: "user" | "assistant" | "system";
  content: string;
  timestamp: number;
  tokens: number;
  isSummary: boolean;
  metadata?: Record<string, unknown>;
}

export interface SessionInfo {
  sessionId: string;
  createdAt: number;
  lastActiveAt: number;
  messageCount: number;
  estimatedTokens: number;
}
