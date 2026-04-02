import { describe, it, expect } from "vitest";
import { TelegramChannel } from "./telegram.js";

// Test the pure function parts of TelegramChannel without needing a bot token

describe("TelegramChannel", () => {
  describe("chunkText", () => {
    // Access private method via prototype for testing
    const channel = Object.create(TelegramChannel.prototype) as any;

    it("returns single chunk for short text", () => {
      const result = channel.chunkText("hello world", 100);
      expect(result).toEqual(["hello world"]);
    });

    it("splits at newline boundary", () => {
      const text = "line1\nline2\nline3\nline4";
      const result = channel.chunkText(text, 12);
      expect(result.length).toBeGreaterThan(1);
      // Each chunk should be within limit
      for (const chunk of result) {
        expect(chunk.length).toBeLessThanOrEqual(12);
      }
    });

    it("splits at maxLen when no newline available", () => {
      const text = "a".repeat(100);
      const result = channel.chunkText(text, 30);
      expect(result.length).toBeGreaterThan(1);
      expect(result[0].length).toBeLessThanOrEqual(30);
    });

    it("handles empty string", () => {
      const result = channel.chunkText("", 100);
      expect(result).toEqual([""]);
    });

    it("handles exact boundary", () => {
      const text = "exactly10!";
      const result = channel.chunkText(text, 10);
      expect(result).toEqual(["exactly10!"]);
    });
  });
});
