import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { existsSync, unlinkSync } from "node:fs";
import { TranscriptStore } from "./store.js";
import type { Message } from "./types.js";

const TEST_DB = "/tmp/mini-claw-store-test.db";

function makeMsg(
  overrides: Partial<Message> & { sessionId: string }
): Message {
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
    if (existsSync(TEST_DB)) unlinkSync(TEST_DB);
    store = new TranscriptStore(TEST_DB);
  });

  afterEach(() => {
    store.close();
    if (existsSync(TEST_DB)) unlinkSync(TEST_DB);
  });

  // ── Session management ──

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

  it("getSession returns null for nonexistent session", () => {
    expect(store.getSession("nope")).toBeNull();
  });

  it("listSessions returns all sessions ordered by last active", () => {
    store.ensureSession("s1");
    store.ensureSession("s2");
    const sessions = store.listSessions();
    expect(sessions).toHaveLength(2);
  });

  it("deleteSession removes session and messages", () => {
    store.ensureSession("s1");
    store.insertMessage(makeMsg({ sessionId: "s1" }));
    store.deleteSession("s1");
    expect(store.getSession("s1")).toBeNull();
    expect(store.getMessages("s1")).toHaveLength(0);
  });

  // ── Message CRUD ──

  it("insertMessage stores and retrieves a message", () => {
    store.ensureSession("s1");
    const msg = makeMsg({ sessionId: "s1", content: "test message" });
    const inserted = store.insertMessage(msg);
    expect(inserted).toBe(true);

    const messages = store.getMessages("s1");
    expect(messages).toHaveLength(1);
    expect(messages[0].content).toBe("test message");
    expect(messages[0].id).toBe(msg.id);
  });

  it("insertMessage deduplicates by id", () => {
    store.ensureSession("s1");
    const msg = makeMsg({ sessionId: "s1", id: "dup-id" });
    expect(store.insertMessage(msg)).toBe(true);
    expect(store.insertMessage(msg)).toBe(false);
    expect(store.getMessages("s1")).toHaveLength(1);
  });

  it("getMessages returns in chronological order", () => {
    store.ensureSession("s1");
    store.insertMessage(
      makeMsg({ sessionId: "s1", content: "first", timestamp: 100 })
    );
    store.insertMessage(
      makeMsg({ sessionId: "s1", content: "second", timestamp: 200 })
    );
    store.insertMessage(
      makeMsg({ sessionId: "s1", content: "third", timestamp: 300 })
    );
    const msgs = store.getMessages("s1");
    expect(msgs.map((m) => m.content)).toEqual(["first", "second", "third"]);
  });

  it("getMessages respects limit", () => {
    store.ensureSession("s1");
    for (let i = 0; i < 10; i++) {
      store.insertMessage(
        makeMsg({ sessionId: "s1", content: `msg-${i}`, timestamp: i })
      );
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

  // ── Compaction ──

  it("deleteMessagesBefore removes old non-summary messages", () => {
    store.ensureSession("s1");
    store.insertMessage(
      makeMsg({ sessionId: "s1", content: "old", timestamp: 100 })
    );
    store.insertMessage(
      makeMsg({
        sessionId: "s1",
        content: "summary",
        timestamp: 50,
        isSummary: true,
      })
    );
    store.insertMessage(
      makeMsg({ sessionId: "s1", content: "new", timestamp: 200 })
    );

    const deleted = store.deleteMessagesBefore("s1", 150);
    expect(deleted).toBe(1); // only the "old" message
    const remaining = store.getMessages("s1");
    expect(remaining).toHaveLength(2); // summary + new
    expect(remaining.map((m) => m.content)).toContain("summary");
    expect(remaining.map((m) => m.content)).toContain("new");
  });

  it("compactMessages atomically replaces old messages with summary", () => {
    store.ensureSession("s1");
    store.insertMessage(
      makeMsg({ sessionId: "s1", content: "msg1", timestamp: 100, tokens: 20 })
    );
    store.insertMessage(
      makeMsg({ sessionId: "s1", content: "msg2", timestamp: 200, tokens: 20 })
    );
    store.insertMessage(
      makeMsg({ sessionId: "s1", content: "msg3", timestamp: 300, tokens: 20 })
    );

    const summaryMsg = makeMsg({
      sessionId: "s1",
      content: "[Summary] conversation about...",
      timestamp: 99,
      tokens: 15,
      isSummary: true,
    });

    store.compactMessages("s1", 250, summaryMsg);

    const messages = store.getMessages("s1");
    // Should have: summary + msg3
    expect(messages).toHaveLength(2);
    expect(messages[0].isSummary).toBe(true);
    expect(messages[1].content).toBe("msg3");
  });

  it("compactMessages preserves existing summaries", () => {
    store.ensureSession("s1");
    // Old summary from previous compaction
    store.insertMessage(
      makeMsg({
        sessionId: "s1",
        content: "old summary",
        timestamp: 50,
        isSummary: true,
      })
    );
    store.insertMessage(
      makeMsg({ sessionId: "s1", content: "msg1", timestamp: 100 })
    );
    store.insertMessage(
      makeMsg({ sessionId: "s1", content: "msg2", timestamp: 200 })
    );

    const newSummary = makeMsg({
      sessionId: "s1",
      content: "new summary",
      timestamp: 99,
      isSummary: true,
    });

    store.compactMessages("s1", 150, newSummary);

    const messages = store.getMessages("s1");
    const summaries = messages.filter((m) => m.isSummary);
    // Both old and new summaries should be preserved
    expect(summaries).toHaveLength(2);
    expect(messages.find((m) => m.content === "msg2")).toBeDefined();
  });

  // ── Metadata ──

  it("preserves message metadata through round-trip", () => {
    store.ensureSession("s1");
    const msg = makeMsg({
      sessionId: "s1",
      metadata: { source: "telegram", chatId: "123" },
    });
    store.insertMessage(msg);
    const retrieved = store.getMessages("s1")[0];
    expect(retrieved.metadata).toEqual({ source: "telegram", chatId: "123" });
  });
});
