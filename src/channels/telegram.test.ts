import { describe, it, expect } from "bun:test";
import { TelegramChannel } from "./telegram";

describe("TelegramChannel.chunkText", () => {
  it("returns single chunk for short text", () => {
    expect(TelegramChannel.chunkText("hello", 100)).toEqual(["hello"]);
  });

  it("splits at newline boundary", () => {
    const text = "line1\nline2\nline3\nline4";
    const chunks = TelegramChannel.chunkText(text, 12);
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) expect(c.length).toBeLessThanOrEqual(12);
  });

  it("splits at maxLen when no newline", () => {
    const text = "a".repeat(100);
    const chunks = TelegramChannel.chunkText(text, 30);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks[0].length).toBeLessThanOrEqual(30);
  });

  it("handles empty string", () => {
    expect(TelegramChannel.chunkText("", 100)).toEqual([""]);
  });

  it("handles exact boundary", () => {
    expect(TelegramChannel.chunkText("exactly10!", 10)).toEqual(["exactly10!"]);
  });
});
