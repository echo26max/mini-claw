// Context Engine — assemble, compact, ingest
// Mirrors OpenClaw's context-engine pattern: assemble context within token budget,
// compact (summarize + prune) when threshold is exceeded.

import { v4 as uuid } from "uuid";
import { TranscriptStore } from "./store.js";
import {
  type AssembleResult,
  type CompactResult,
  type ContextEngineConfig,
  type IngestResult,
  type Message,
  DEFAULT_CONTEXT_CONFIG,
} from "./types.js";
import { type LLMProvider } from "../llm.js";

export class ContextEngine {
  private store: TranscriptStore;
  private config: ContextEngineConfig;
  private llm: LLMProvider;

  constructor(
    store: TranscriptStore,
    llm: LLMProvider,
    config?: Partial<ContextEngineConfig>
  ) {
    this.store = store;
    this.llm = llm;
    this.config = { ...DEFAULT_CONTEXT_CONFIG, ...config };
  }

  // ── Ingest: add a message to the transcript ──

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
    return {
      ingested: inserted,
      messageId: msg.id,
      duplicate: !inserted,
    };
  }

  // ── Assemble: build context within token budget ──

  assemble(sessionId: string, systemPrompt?: string): AssembleResult {
    const messages = this.store.getMessages(sessionId);
    if (messages.length === 0) {
      return { messages: [], estimatedTokens: 0, trimmedCount: 0 };
    }

    const budget = this.config.tokenBudget;
    const systemTokens = systemPrompt ? this.estimateTokens(systemPrompt) : 0;
    let available = budget - systemTokens;

    // Strategy: always keep summaries + most recent messages
    // Work backwards from newest, accumulating until budget is hit
    const selected: Message[] = [];
    let totalTokens = 0;
    let trimmedCount = 0;

    // First pass: collect summaries (they're compressed history, always include)
    const summaries = messages.filter((m) => m.isSummary);
    for (const s of summaries) {
      if (totalTokens + s.tokens <= available) {
        selected.push(s);
        totalTokens += s.tokens;
      }
    }

    // Second pass: add non-summary messages from newest to oldest
    const nonSummaries = messages.filter((m) => !m.isSummary);
    const reversed = [...nonSummaries].reverse();
    const toAdd: Message[] = [];

    for (const msg of reversed) {
      if (totalTokens + msg.tokens <= available) {
        toAdd.unshift(msg); // maintain chronological order
        totalTokens += msg.tokens;
      } else {
        trimmedCount++;
      }
    }

    // Merge: summaries first (chronological), then recent messages
    const assembled = [...selected, ...toAdd].sort(
      (a, b) => a.timestamp - b.timestamp
    );

    return {
      messages: assembled,
      estimatedTokens: totalTokens + systemTokens,
      trimmedCount,
      systemPromptAddition: summaries.length > 0
        ? `[Context includes ${summaries.length} summary block(s) from earlier conversation]`
        : undefined,
    };
  }

  // ── Compact: summarize old messages to free token space ──

  async compact(sessionId: string, force = false): Promise<CompactResult> {
    const totalTokens = this.store.getTotalTokens(sessionId);
    const threshold = this.config.tokenBudget * this.config.compactionThreshold;

    if (!force && totalTokens < threshold) {
      return {
        ok: true,
        compacted: false,
        reason: `Token count (${totalTokens}) below threshold (${Math.floor(threshold)})`,
        tokensBefore: totalTokens,
        tokensAfter: totalTokens,
      };
    }

    const messages = this.store.getMessages(sessionId);
    if (messages.length <= this.config.maxMessagesAfterCompact) {
      return {
        ok: true,
        compacted: false,
        reason: `Message count (${messages.length}) at or below limit`,
        tokensBefore: totalTokens,
        tokensAfter: totalTokens,
      };
    }

    // Split: compact the older half, keep the newer half
    const keepCount = this.config.maxMessagesAfterCompact;
    const toCompact = messages.slice(0, messages.length - keepCount);
    const firstKept = messages[messages.length - keepCount];

    if (toCompact.length === 0) {
      return {
        ok: true,
        compacted: false,
        reason: "No messages to compact",
        tokensBefore: totalTokens,
        tokensAfter: totalTokens,
      };
    }

    // Chunked summarization — avoid blowing LLM context limit
    // Split into chunks of ~20 messages, summarize each, then merge
    const CHUNK_SIZE = 20;
    const chunks: Message[][] = [];
    for (let i = 0; i < toCompact.length; i += CHUNK_SIZE) {
      chunks.push(toCompact.slice(i, i + CHUNK_SIZE));
    }

    const SUMMARIZE_SYSTEM =
      "You are a conversation summarizer. Produce a concise summary of the following conversation transcript. Preserve key facts, decisions, user preferences, and action items. Be factual and specific.";

    let summary: string;

    if (chunks.length === 1) {
      // Single chunk — direct summarization
      const transcript = chunks[0]
        .map((m) => `[${m.role}] ${m.content}`)
        .join("\n\n");
      summary = await this.llm.complete(
        SUMMARIZE_SYSTEM,
        `Summarize this conversation:\n\n${transcript}`
      );
    } else {
      // Multi-chunk — summarize each chunk, then merge summaries
      const chunkSummaries: string[] = [];
      for (const chunk of chunks) {
        const transcript = chunk
          .map((m) => `[${m.role}] ${m.content}`)
          .join("\n\n");
        const chunkSummary = await this.llm.complete(
          SUMMARIZE_SYSTEM,
          `Summarize this conversation segment:\n\n${transcript}`
        );
        chunkSummaries.push(chunkSummary);
      }
      // Merge all chunk summaries into one
      summary = await this.llm.complete(
        SUMMARIZE_SYSTEM,
        `Merge these ${chunkSummaries.length} conversation summaries into one cohesive summary:\n\n${chunkSummaries.map((s, i) => `--- Segment ${i + 1} ---\n${s}`).join("\n\n")}`
      );
    }

    const summaryMsg: Message = {
      id: uuid(),
      sessionId,
      role: "system",
      content: `[Conversation Summary]\n${summary}`,
      timestamp: toCompact[0].timestamp - 1, // Place before first kept message
      tokens: this.estimateTokens(summary),
      isSummary: true,
    };

    // Atomic: delete old messages + insert summary
    this.store.compactMessages(sessionId, firstKept.timestamp, summaryMsg);

    const tokensAfter = this.store.getTotalTokens(sessionId);
    return {
      ok: true,
      compacted: true,
      tokensBefore: totalTokens,
      tokensAfter,
      summary,
      firstKeptEntryId: firstKept.id,
    };
  }

  // ── Auto-compact: check and compact if needed ──

  async autoCompact(sessionId: string): Promise<CompactResult> {
    return this.compact(sessionId, false);
  }

  // ── Helpers ──

  /** Rough token estimate: ~4 chars per token for English, ~2 for CJK */
  private estimateTokens(text: string): number {
    // Simple heuristic — for production, use tiktoken
    const cjkChars = (text.match(/[\u4e00-\u9fff\u3040-\u309f\u30a0-\u30ff]/g) || []).length;
    const otherChars = text.length - cjkChars;
    return Math.ceil(cjkChars / 1.5 + otherChars / 4);
  }

  getSessionInfo(sessionId: string) {
    return this.store.getSession(sessionId);
  }

  listSessions() {
    return this.store.listSessions();
  }
}
