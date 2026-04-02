import Anthropic from "@anthropic-ai/sdk";

export interface LLMProvider {
  complete(systemPrompt: string, userMessage: string): Promise<string>;
  completeWithTools(
    systemPrompt: string,
    messages: Array<{ role: "user" | "assistant"; content: string }>,
    tools: Tool[]
  ): Promise<{ response: string; toolCalls: ToolCallResult[] }>;
}

export interface Tool {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  execute: (params: Record<string, unknown>) => Promise<string>;
}

export interface ToolCallResult {
  toolName: string;
  input: Record<string, unknown>;
  output: string;
}

async function withRetry<T>(fn: () => Promise<T>, maxRetries = 3, baseMs = 1000): Promise<T> {
  let last: unknown;
  for (let i = 0; i <= maxRetries; i++) {
    try { return await fn(); }
    catch (err) {
      last = err;
      const msg = err instanceof Error ? err.message : "";
      const retryable = /429|rate|overloaded|timeout|ECONNRESET|529/.test(msg);
      if (!retryable || i === maxRetries) throw err;
      await new Promise((r) => setTimeout(r, baseMs * Math.pow(2, i)));
    }
  }
  throw last;
}

export class ClaudeLLM implements LLMProvider {
  private client: Anthropic;
  private model: string;
  private maxTokens: number;

  constructor(opts?: { apiKey?: string; model?: string; maxTokens?: number }) {
    this.client = new Anthropic({ apiKey: opts?.apiKey });
    this.model = opts?.model ?? "claude-sonnet-4-20250514";
    this.maxTokens = opts?.maxTokens ?? 4096;
  }

  async complete(systemPrompt: string, userMessage: string): Promise<string> {
    return withRetry(async () => {
      const r = await this.client.messages.create({
        model: this.model, max_tokens: this.maxTokens, system: systemPrompt,
        messages: [{ role: "user", content: userMessage }],
      });
      return r.content.filter((b) => b.type === "text").map((b) => (b as Anthropic.TextBlock).text).join("");
    });
  }

  async completeWithTools(
    systemPrompt: string,
    messages: Array<{ role: "user" | "assistant"; content: string }>,
    tools: Tool[]
  ): Promise<{ response: string; toolCalls: ToolCallResult[] }> {
    const anthropicTools: Anthropic.Messages.Tool[] = tools.map((t) => ({
      name: t.name, description: t.description,
      input_schema: t.parameters as Anthropic.Messages.Tool.InputSchema,
    }));
    const toolCalls: ToolCallResult[] = [];
    let currentMessages: Anthropic.Messages.MessageParam[] = messages.map((m) => ({ role: m.role, content: m.content }));
    let finalResponse = "";

    for (let i = 0; i < 10; i++) {
      const response = await withRetry(() => this.client.messages.create({
        model: this.model, max_tokens: this.maxTokens, system: systemPrompt,
        messages: currentMessages,
        tools: anthropicTools.length > 0 ? anthropicTools : undefined,
      }));

      const textParts = response.content.filter((b) => b.type === "text").map((b) => (b as Anthropic.TextBlock).text);
      const toolUses = response.content.filter((b) => b.type === "tool_use") as Anthropic.Messages.ToolUseBlock[];

      if (toolUses.length === 0) { finalResponse = textParts.join(""); break; }

      const results: Anthropic.Messages.ToolResultBlockParam[] = [];
      for (const block of toolUses) {
        const tool = tools.find((t) => t.name === block.name);
        let output: string;
        try { output = tool ? await tool.execute(block.input as Record<string, unknown>) : `Unknown tool: ${block.name}`; }
        catch (err) { output = `Error: ${err instanceof Error ? err.message : String(err)}`; }
        toolCalls.push({ toolName: block.name, input: block.input as Record<string, unknown>, output });
        results.push({ type: "tool_result", tool_use_id: block.id, content: output });
      }

      currentMessages.push({ role: "assistant", content: response.content as any });
      currentMessages.push({ role: "user", content: results as any });
      if (response.stop_reason === "end_turn") { finalResponse = textParts.join(""); break; }
    }

    return { response: finalResponse, toolCalls };
  }
}
