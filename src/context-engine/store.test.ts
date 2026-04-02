import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { existsSync, unlinkSync } from "node:fs";
import { TranscriptStore } from "./store";
import type { Message } from "./types";

// Use unique DB per test to avoid WAL file conflicts between beforeEach/afterEach
let TEST_DB: string;

function makeMsg(overrides: Partial<Message> & { sessionId: string }): Message {
  return {
    id: `msg-${Math.random().toString(36).slice(2)}`,
    role: "user",
    content: "hello",
    timestamp: Date.now(),
    tokens: 10,
    isSummary: false,
    ...overrides,
  };
}

describe("TranscriptStore", () => {
  let store: TranscriptStore;

  beforeEach(() => {
    TEST_DB = `/tmp/mini-claw-v2-store-${Date.now()}-${Math.random().toString(36).slice(2)}.db`;
    store = new TranscriptStore(TEST_DB);
  });

  afterEach(() => {
    store.close();
    for (const suffix of ["", "-wal", "-shm"]) {
      const f = TEST_DB + suffix;
      if (existsSync(f)) unlinkSync(f);
    }
  });

  // ── Sessions ──

  describe("sessions", () => {
    it("ensureSession creates a new session", () => {
      store.ensureSession("s1");
      const info = store.getSession("s1");
      expect(info).not.toBeNull();
      expect(info!.sessionId).toBe("s1");
      expect(info!.messageCount).toBe(0);
    });

    it("ensureSession is idempotent", () => {
      store.ensureSession("s1");
      const first = store.getSession("s1")!;
      store.ensureSession("s1");
      const second = store.getSession("s1")!;
      expect(second.createdAt).toBe(first.createdAt);
    });

    it("getSession returns null for nonexistent", () => {
      expect(store.getSession("nope")).toBeNull();
    });

    it("listSessions returns all sessions", () => {
      store.ensureSession("s1");
      store.ensureSession("s2");
      expect(store.listSessions()).toHaveLength(2);
    });

    it("deleteSession removes session and its messages", () => {
      store.ensureSession("s1");
      store.insertMessage(makeMsg({ sessionId: "s1" }));
      store.deleteSession("s1");
      expect(store.getSession("s1")).toBeNull();
      expect(store.getMessages("s1")).toHaveLength(0);
    });
  });

  // ── Messages ──

  describe("messages", () => {
    it("insertMessage stores and retrieves", () => {
      store.ensureSession("s1");
      const msg = makeMsg({ sessionId: "s1", content: "test" });
      expect(store.insertMessage(msg)).toBe(true);
      const msgs = store.getMessages("s1");
      expect(msgs).toHaveLength(1);
      expect(msgs[0].content).toBe("test");
    });

    it("deduplicates by id", () => {
      store.ensureSession("s1");
      const msg = makeMsg({ sessionId: "s1", id: "dup" });
      expect(store.insertMessage(msg)).toBe(true);
      expect(store.insertMessage(msg)).toBe(false);
      expect(store.getMessages("s1")).toHaveLength(1);
    });

    it("returns in chronological order", () => {
      store.ensureSession("s1");
      store.insertMessage(makeMsg({ sessionId: "s1", content: "first", timestamp: 100 }));
      store.insertMessage(makeMsg({ sessionId: "s1", content: "second", timestamp: 200 }));
      store.insertMessage(makeMsg({ sessionId: "s1", content: "third", timestamp: 300 }));
      expect(store.getMessages("s1").map((m) => m.content)).toEqual(["first", "second", "third"]);
    });

    it("respects limit", () => {
      store.ensureSession("s1");
      for (let i = 0; i < 10; i++) {
        store.insertMessage(makeMsg({ sessionId: "s1", timestamp: i }));
      }
      expect(store.getMessages("s1", 3)).toHaveLength(3);
    });

    it("getMessageCount returns correct count", () => {
      store.ensureSession("s1");
      expect(store.getMessageCount("s1")).toBe(0);
      store.insertMessage(makeMsg({ sessionId: "s1" }));
      store.insertMessage(makeMsg({ sessionId: "s1" }));
      expect(store.getMessageCount("s1")).toBe(2);
    });

    it("getTotalTokens sums tokens", () => {
      store.ensureSession("s1");
      store.insertMessage(makeMsg({ sessionId: "s1", tokens: 50 }));
      store.insertMessage(makeMsg({ sessionId: "s1", tokens: 30 }));
      expect(store.getTotalTokens("s1")).toBe(80);
    });

    it("preserves metadata through round-trip", () => {
      store.ensureSession("s1");
      store.insertMessage(makeMsg({ sessionId: "s1", metadata: { source: "telegram" } }));
      expect(store.getMessages("s1")[0].metadata).toEqual({ source: "telegram" });
    });
  });

  // ── Compaction ──

  describe("compaction", () => {
    it("deleteMessagesBefore removes old non-summary messages only", () => {
      store.ensureSession("s1");
      store.insertMessage(makeMsg({ sessionId: "s1", content: "old", timestamp: 100 }));
      store.insertMessage(makeMsg({ sessionId: "s1", content: "summary", timestamp: 50, isSummary: true }));
      store.insertMessage(makeMsg({ sessionId: "s1", content: "new", timestamp: 200 }));
      const deleted = store.deleteMessagesBefore("s1", 150);
      expect(deleted).toBe(1);
      const remaining = store.getMessages("s1");
      expect(remaining).toHaveLength(2);
      expect(remaining.map((m) => m.content)).toContain("summary");
      expect(remaining.map((m) => m.content)).toContain("new");
    });

    it("compactMessages atomically replaces old with summary", () => {
      store.ensureSession("s1");
      store.insertMessage(makeMsg({ sessionId: "s1", content: "msg1", timestamp: 100 }));
      store.insertMessage(makeMsg({ sessionId: "s1", content: "msg2", timestamp: 200 }));
      store.insertMessage(makeMsg({ sessionId: "s1", content: "msg3", timestamp: 300 }));

      const summary = makeMsg({
        sessionId: "s1",
        content: "[Summary]",
        timestamp: 99,
        isSummary: true,
      });
      store.compactMessages("s1", 250, summary);

      const msgs = store.getMessages("s1");
      expect(msgs).toHaveLength(2);
      expect(msgs[0].isSummary).toBe(true);
      expect(msgs[1].content).toBe("msg3");
    });

    it("compactMessages preserves existing summaries", () => {
      store.ensureSession("s1");
      store.insertMessage(makeMsg({ sessionId: "s1", content: "old-summary", timestamp: 50, isSummary: true }));
      store.insertMessage(makeMsg({ sessionId: "s1", content: "msg1", timestamp: 100 }));
      store.insertMessage(makeMsg({ sessionId: "s1", content: "msg2", timestamp: 200 }));

      const newSummary = makeMsg({ sessionId: "s1", content: "new-summary", timestamp: 99, isSummary: true });
      store.compactMessages("s1", 150, newSummary);

      const summaries = store.getMessages("s1").filter((m) => m.isSummary);
      expect(summaries).toHaveLength(2);
    });
  });
});
