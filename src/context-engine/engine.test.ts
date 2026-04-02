import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { existsSync, unlinkSync } from "node:fs";
import { TranscriptStore } from "./store.js";
import { ContextEngine } from "./engine.js";
import type { LLMProvider } from "../llm.js";

const TEST_DB = "/tmp/mini-claw-engine-test.db";

function mockLLM(response = "This is a summary."): LLMProvider {
  return {
    complete: vi.fn().mockResolvedValue(response),
    completeWithTools: vi.fn().mockResolvedValue({ response, toolCalls: [] }),
  };
}

describe("ContextEngine", () => {
  let store: TranscriptStore;
  let llm: ReturnType<typeof mockLLM>;
  let engine: ContextEngine;

  beforeEach(() => {
    if (existsSync(TEST_DB)) unlinkSync(TEST_DB);
    store = new TranscriptStore(TEST_DB);
    llm = mockLLM();
    engine = new ContextEngine(store, llm, {
      tokenBudget: 1000,
      compactionThreshold: 0.8,
      maxMessagesAfterCompact: 5,
    });
  });

  afterEach(() => {
    store.close();
    if (existsSync(TEST_DB)) unlinkSync(TEST_DB);
  });

  // ── Ingest ──

  describe("ingest", () => {
    it("creates session and stores message", () => {
      const result = engine.ingest("s1", "user", "hello");
      expect(result.ingested).toBe(true);
      expect(result.duplicate).toBe(false);

      const info = engine.getSessionInfo("s1");
      expect(info).not.toBeNull();
      expect(info!.messageCount).toBe(1);
    });

    it("stores metadata", () => {
      engine.ingest("s1", "user", "hi", { source: "telegram" });
      const msgs = store.getMessages("s1");
      expect(msgs[0].metadata).toEqual({ source: "telegram" });
    });

    it("estimates tokens for content", () => {
      engine.ingest("s1", "user", "hello world"); // ~3 tokens
      const msgs = store.getMessages("s1");
      expect(msgs[0].tokens).toBeGreaterThan(0);
    });
  });

  // ── Assemble ──

  describe("assemble", () => {
    it("returns empty for nonexistent session", () => {
      const result = engine.assemble("nope");
      expect(result.messages).toHaveLength(0);
      expect(result.estimatedTokens).toBe(0);
    });

    it("returns all messages when within budget", () => {
      engine.ingest("s1", "user", "hello");
      engine.ingest("s1", "assistant", "hi there");

      const result = engine.assemble("s1");
      expect(result.messages).toHaveLength(2);
      expect(result.trimmedCount).toBe(0);
    });

    it("trims old messages when over budget", () => {
      // Use a tiny budget
      const tinyEngine = new ContextEngine(store, llm, {
        tokenBudget: 20,
        compactionThreshold: 0.8,
        maxMessagesAfterCompact: 5,
      });

      tinyEngine.ingest("s1", "user", "a".repeat(100)); // ~25 tokens
      tinyEngine.ingest("s1", "assistant", "b".repeat(100)); // ~25 tokens
      tinyEngine.ingest("s1", "user", "short"); // ~2 tokens

      const result = tinyEngine.assemble("s1");
      // Should keep at least the newest message
      expect(result.trimmedCount).toBeGreaterThan(0);
      expect(result.messages.length).toBeLessThan(3);
    });

    it("always includes summaries first", () => {
      // Manually insert a summary
      store.ensureSession("s1");
      store.insertMessage({
        id: "sum-1",
        sessionId: "s1",
        role: "system",
        content: "[Summary] prior context",
        timestamp: 1,
        tokens: 5,
        isSummary: true,
      });

      engine.ingest("s1", "user", "new message");

      const result = engine.assemble("s1");
      expect(result.messages[0].isSummary).toBe(true);
      expect(result.systemPromptAddition).toContain("summary block");
    });

    it("accounts for system prompt tokens in budget", () => {
      const tinyEngine = new ContextEngine(store, llm, {
        tokenBudget: 30,
        compactionThreshold: 0.8,
        maxMessagesAfterCompact: 5,
      });

      tinyEngine.ingest("s1", "user", "a".repeat(80));
      tinyEngine.ingest("s1", "user", "b".repeat(80));

      const withPrompt = tinyEngine.assemble("s1", "a".repeat(40));
      const withoutPrompt = tinyEngine.assemble("s1");

      // With a large system prompt, fewer messages should fit
      expect(withPrompt.messages.length).toBeLessThanOrEqual(
        withoutPrompt.messages.length
      );
    });
  });

  // ── Compact ──

  describe("compact", () => {
    it("skips when below threshold", async () => {
      engine.ingest("s1", "user", "hello");
      const result = await engine.compact("s1");
      expect(result.compacted).toBe(false);
      expect(result.reason).toContain("below threshold");
    });

    it("skips when message count is low", async () => {
      // Force compact but with few messages
      engine.ingest("s1", "user", "hello");
      const result = await engine.compact("s1", true);
      expect(result.compacted).toBe(false);
      expect(result.reason).toContain("at or below limit");
    });

    it("compacts when forced with enough messages", async () => {
      // Use an engine with very small maxMessagesAfterCompact
      const smallEngine = new ContextEngine(store, llm, {
        tokenBudget: 100_000,
        compactionThreshold: 0.8,
        maxMessagesAfterCompact: 3,
      });

      // Insert 8 messages with distinct timestamps
      for (let i = 0; i < 8; i++) {
        store.ensureSession("s1");
        store.insertMessage({
          id: `compact-msg-${i}`,
          sessionId: "s1",
          role: "user",
          content: `message number ${i} with content`,
          timestamp: 1000 + i * 100,
          tokens: 10,
          isSummary: false,
        });
      }

      const beforeCount = store.getMessageCount("s1");
      expect(beforeCount).toBe(8);

      const result = await smallEngine.compact("s1", true);

      expect(result.compacted).toBe(true);
      expect(result.summary).toBe("This is a summary.");
      expect(llm.complete).toHaveBeenCalled();

      const afterCount = store.getMessageCount("s1");
      // Should have kept 3 recent + 1 summary = 4
      expect(afterCount).toBeLessThanOrEqual(4);
      expect(afterCount).toBeLessThan(beforeCount);
    });

    it("autoCompact only triggers above threshold", async () => {
      engine.ingest("s1", "user", "small message");
      const result = await engine.autoCompact("s1");
      expect(result.compacted).toBe(false);
    });
  });

  // ── Session info ──

  describe("session management", () => {
    it("getSessionInfo returns session details", () => {
      engine.ingest("s1", "user", "hello");
      const info = engine.getSessionInfo("s1");
      expect(info).not.toBeNull();
      expect(info!.messageCount).toBe(1);
      expect(info!.estimatedTokens).toBeGreaterThan(0);
    });

    it("listSessions returns all sessions", () => {
      engine.ingest("s1", "user", "hello");
      engine.ingest("s2", "user", "world");
      const sessions = engine.listSessions();
      expect(sessions).toHaveLength(2);
    });
  });
});
