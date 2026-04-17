import { describe, it, expect, beforeEach, afterEach, mock } from "bun:test";
import { existsSync, unlinkSync } from "node:fs";
import { TranscriptStore } from "./store";
import { ContextEngine } from "./engine";
import type { LLMProvider } from "../llm";

let TEST_DB: string;

function stubLLM(response = "This is a summary."): LLMProvider {
  return {
    complete: mock(() => Promise.resolve(response)) as any,
    completeWithTools: mock(() => Promise.resolve({ response, toolCalls: [] })) as any,
  };
}

describe("ContextEngine", () => {
  let store: TranscriptStore;
  let llm: LLMProvider;
  let engine: ContextEngine;

  beforeEach(() => {
    TEST_DB = `/tmp/mini-claw-v2-engine-${Date.now()}-${Math.random().toString(36).slice(2)}.db`;
    store = new TranscriptStore(TEST_DB);
    llm = stubLLM();
    engine = new ContextEngine(store, llm, {
      tokenBudget: 1000,
      compactionThreshold: 0.8,
      maxMessagesAfterCompact: 3,
    });
  });

  afterEach(() => {
    store.close();
    for (const s of ["", "-wal", "-shm"]) {
      const f = TEST_DB + s;
      if (existsSync(f)) unlinkSync(f);
    }
  });

  describe("ingest", () => {
    it("creates session and stores message", () => {
      const r = engine.ingest("s1", "user", "hello");
      expect(r.ingested).toBe(true);
      expect(r.duplicate).toBe(false);
      expect(engine.getSessionInfo("s1")!.messageCount).toBe(1);
    });

    it("stores metadata", () => {
      engine.ingest("s1", "user", "hi", { source: "telegram" });
      const msgs = store.getMessages("s1");
      expect(msgs[0].metadata).toEqual({ source: "telegram" });
    });

    it("estimates tokens", () => {
      engine.ingest("s1", "user", "hello world");
      expect(store.getMessages("s1")[0].tokens).toBeGreaterThan(0);
    });
  });

  describe("assemble", () => {
    it("returns empty for nonexistent session", () => {
      const r = engine.assemble("nope");
      expect(r.messages).toHaveLength(0);
      expect(r.estimatedTokens).toBe(0);
    });

    it("returns all messages when within budget", () => {
      engine.ingest("s1", "user", "hello");
      engine.ingest("s1", "assistant", "hi");
      const r = engine.assemble("s1");
      expect(r.messages).toHaveLength(2);
      expect(r.trimmedCount).toBe(0);
    });

    it("trims old messages when over budget", () => {
      const tiny = new ContextEngine(store, llm, {
        tokenBudget: 20,
        compactionThreshold: 0.8,
        maxMessagesAfterCompact: 3,
      });
      tiny.ingest("s1", "user", "a".repeat(100));
      tiny.ingest("s1", "assistant", "b".repeat(100));
      tiny.ingest("s1", "user", "short");
      const r = tiny.assemble("s1");
      expect(r.trimmedCount).toBeGreaterThan(0);
    });

    it("always includes summaries first", () => {
      store.ensureSession("s1");
      store.insertMessage({
        id: "sum-1", sessionId: "s1", role: "system",
        content: "[Summary]", timestamp: 1, tokens: 5, isSummary: true,
      });
      engine.ingest("s1", "user", "new");
      const r = engine.assemble("s1");
      expect(r.messages[0].isSummary).toBe(true);
      expect(r.systemPromptAddition).toContain("summary");
    });
  });

  describe("compact", () => {
    it("skips when below threshold", async () => {
      engine.ingest("s1", "user", "hello");
      const r = await engine.compact("s1");
      expect(r.compacted).toBe(false);
    });

    it("skips when message count is low", async () => {
      engine.ingest("s1", "user", "hello");
      const r = await engine.compact("s1", true);
      expect(r.compacted).toBe(false);
    });

    it("compacts with enough messages", async () => {
      store.ensureSession("s1");
      for (let i = 0; i < 8; i++) {
        store.insertMessage({
          id: `cm-${i}`, sessionId: "s1", role: "user",
          content: `msg ${i}`, timestamp: 1000 + i * 100, tokens: 10, isSummary: false,
        });
      }
      const before = store.getMessageCount("s1");
      const r = await engine.compact("s1", true);
      expect(r.compacted).toBe(true);
      expect(r.summary).toBe("This is a summary.");
      expect(store.getMessageCount("s1")).toBeLessThan(before);
    });

    it("autoCompact only triggers above threshold", async () => {
      engine.ingest("s1", "user", "small");
      const r = await engine.autoCompact("s1");
      expect(r.compacted).toBe(false);
    });
  });

  describe("sessions", () => {
    it("listSessions returns all", () => {
      engine.ingest("s1", "user", "a");
      engine.ingest("s2", "user", "b");
      expect(engine.listSessions()).toHaveLength(2);
    });
  });
});
