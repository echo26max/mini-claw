import { v4 as uuid } from "uuid";
import { TranscriptStore } from "./store";
import type { Message, SessionInfo } from "./types";
import type { LLMProvider } from "../llm";

export interface ContextEngineConfig {
  tokenBudget: number;
  compactionThreshold: number;
  compactionModel?: string;
  maxMessagesAfterCompact: number;
}

const DEFAULTS: ContextEngineConfig = {
  tokenBudget: 100_000,
  compactionThreshold: 0.8,
  maxMessagesAfterCompact: 50,
};

export interface AssembleResult {
  messages: Message[];
  estimatedTokens: number;
  systemPromptAddition?: string;
  trimmedCount: number;
}

export interface CompactResult {
  ok: boolean;
  compacted: boolean;
  reason?: string;
  tokensBefore: number;
  tokensAfter: number;
  summary?: string;
  firstKeptEntryId?: string;
}

export interface IngestResult {
  ingested: boolean;
  messageId: string;
  duplicate: boolean;
}

export class ContextEngine {
  private store: TranscriptStore;
  private config: ContextEngineConfig;
  private llm: LLMProvider;

  constructor(store: TranscriptStore, llm: LLMProvider, config?: Partial<ContextEngineConfig>) {
    this.store = store;
    this.llm = llm;
    this.config = { ...DEFAULTS, ...config };
  }

  ingest(
    sessionId: string,
    role: "user" | "assistant" | "system",
    content: string,
    metadata?: Record<string, unknown>
  ): IngestResult {
    this.store.ensureSession(sessionId);
    const msg: Message = {
      id: uuid(),
      sessionId,
      role,
      content,
      timestamp: Date.now(),
      tokens: this.estimateTokens(content),
      isSummary: false,
      metadata,
    };
    const inserted = this.store.insertMessage(msg);
    return { ingested: inserted, messageId: msg.id, duplicate: !inserted };
  }

  assemble(sessionId: string, systemPrompt?: string): AssembleResult {
    const messages = this.store.getMessages(sessionId);
    if (messages.length === 0) {
      return { messages: [], estimatedTokens: 0, trimmedCount: 0 };
    }

    const systemTokens = systemPrompt ? this.estimateTokens(systemPrompt) : 0;
    const available = this.config.tokenBudget - systemTokens;

    const selected: Message[] = [];
    let totalTokens = 0;
    let trimmedCount = 0;

    // First: summaries (always include)
    for (const m of messages.filter((m) => m.isSummary)) {
      if (totalTokens + m.tokens <= available) {
        selected.push(m);
        totalTokens += m.tokens;
      }
    }

    // Second: non-summaries from newest to oldest
    const nonSummaries = messages.filter((m) => !m.isSummary);
    const toAdd: Message[] = [];
    for (const msg of [...nonSummaries].reverse()) {
      if (totalTokens + msg.tokens <= available) {
        toAdd.unshift(msg);
        totalTokens += msg.tokens;
      } else {
        trimmedCount++;
      }
    }

    const assembled = [...selected, ...toAdd].sort((a, b) => a.timestamp - b.timestamp);

    return {
      messages: assembled,
      estimatedTokens: totalTokens + systemTokens,
      trimmedCount,
      systemPromptAddition: selected.some((m) => m.isSummary)
        ? `[Context includes ${selected.filter((m) => m.isSummary).length} summary block(s)]`
        : undefined,
    };
  }

  async compact(sessionId: string, force = false): Promise<CompactResult> {
    const totalTokens = this.store.getTotalTokens(sessionId);
    const threshold = this.config.tokenBudget * this.config.compactionThreshold;

    if (!force && totalTokens < threshold) {
      return { ok: true, compacted: false, reason: "Below threshold", tokensBefore: totalTokens, tokensAfter: totalTokens };
    }

    const messages = this.store.getMessages(sessionId);
    if (messages.length <= this.config.maxMessagesAfterCompact) {
      return { ok: true, compacted: false, reason: "Message count at or below limit", tokensBefore: totalTokens, tokensAfter: totalTokens };
    }

    const keepCount = this.config.maxMessagesAfterCompact;
    const toCompact = messages.slice(0, messages.length - keepCount);
    const firstKept = messages[messages.length - keepCount];

    if (toCompact.length === 0) {
      return { ok: true, compacted: false, reason: "Nothing to compact", tokensBefore: totalTokens, tokensAfter: totalTokens };
    }

    // Chunked summarization
    const CHUNK_SIZE = 20;
    const SYSTEM = "You are a conversation summarizer. Preserve key facts, decisions, preferences, and action items. Be concise and specific.";
    const chunks: Message[][] = [];
    for (let i = 0; i < toCompact.length; i += CHUNK_SIZE) {
      chunks.push(toCompact.slice(i, i + CHUNK_SIZE));
    }

    let summary: string;
    if (chunks.length === 1) {
      const transcript = chunks[0].map((m) => `[${m.role}] ${m.content}`).join("\n\n");
      summary = await this.llm.complete(SYSTEM, `Summarize:\n\n${transcript}`);
    } else {
      const chunkSummaries: string[] = [];
      for (const chunk of chunks) {
        const transcript = chunk.map((m) => `[${m.role}] ${m.content}`).join("\n\n");
        chunkSummaries.push(await this.llm.complete(SYSTEM, `Summarize segment:\n\n${transcript}`));
      }
      summary = await this.llm.complete(SYSTEM, `Merge summaries:\n\n${chunkSummaries.join("\n\n---\n\n")}`);
    }

    const summaryMsg: Message = {
      id: uuid(),
      sessionId,
      role: "system",
      content: `[Conversation Summary]\n${summary}`,
      timestamp: toCompact[0].timestamp - 1,
      tokens: this.estimateTokens(summary),
      isSummary: true,
    };

    this.store.compactMessages(sessionId, firstKept.timestamp, summaryMsg);
    const tokensAfter = this.store.getTotalTokens(sessionId);

    return { ok: true, compacted: true, tokensBefore: totalTokens, tokensAfter, summary, firstKeptEntryId: firstKept.id };
  }

  async autoCompact(sessionId: string): Promise<CompactResult> {
    return this.compact(sessionId, false);
  }

  private estimateTokens(text: string): number {
    const cjk = (text.match(/[\u4e00-\u9fff\u3040-\u309f\u30a0-\u30ff]/g) || []).length;
    return Math.ceil(cjk / 1.5 + (text.length - cjk) / 4);
  }

  getSessionInfo(sessionId: string): SessionInfo | null {
    return this.store.getSession(sessionId);
  }

  listSessions(): SessionInfo[] {
    return this.store.listSessions();
  }
}
