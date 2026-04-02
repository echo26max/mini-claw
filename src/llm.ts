// LLM Provider — wraps Anthropic SDK with tool use support
// Mirrors OpenClaw's Pi Agent runtime but simplified to a single provider

import Anthropic from "@anthropic-ai/sdk";

export interface Tool {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  execute: (params: Record<string, unknown>) => Promise<string>;
}

export interface LLMConfig {
  model: string;
  maxTokens: number;
  apiKey?: string;
}

const DEFAULT_LLM_CONFIG: LLMConfig = {
  model: "claude-sonnet-4-20250514",
  maxTokens: 4096,
};

export interface LLMProvider {
  complete(systemPrompt: string, userMessage: string): Promise<string>;
  completeWithTools(
    systemPrompt: string,
    messages: Array<{ role: "user" | "assistant"; content: string }>,
    tools: Tool[]
  ): Promise<{ response: string; toolCalls: ToolCallResult[] }>;
}

export interface ToolCallResult {
  toolName: string;
  input: Record<string, unknown>;
  output: string;
}

/** Retry with exponential backoff for transient errors (rate limit, network) */
async function withRetry<T>(
  fn: () => Promise<T>,
  maxRetries = 3,
  baseDelayMs = 1000
): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastError = err;
      // Only retry on transient errors
      const isRetryable =
        err instanceof Error &&
        (err.message.includes("429") ||
          err.message.includes("rate") ||
          err.message.includes("overloaded") ||
          err.message.includes("timeout") ||
          err.message.includes("ECONNRESET") ||
          err.message.includes("529"));
      if (!isRetryable || attempt === maxRetries) throw err;
      const delay = baseDelayMs * Math.pow(2, attempt);
      console.log(
        `[llm] Retryable error, attempt ${attempt + 1}/${maxRetries}, waiting ${delay}ms...`
      );
      await new Promise((r) => setTimeout(r, delay));
    }
  }
  throw lastError;
}

export class ClaudeLLM implements LLMProvider {
  private client: Anthropic;
  private config: LLMConfig;

  constructor(config?: Partial<LLMConfig>) {
    this.config = { ...DEFAULT_LLM_CONFIG, ...config };
    this.client = new Anthropic({ apiKey: this.config.apiKey });
  }

  async complete(systemPrompt: string, userMessage: string): Promise<string> {
    return withRetry(async () => {
      const response = await this.client.messages.create({
        model: this.config.model,
        max_tokens: this.config.maxTokens,
        system: systemPrompt,
        messages: [{ role: "user", content: userMessage }],
      });

      return response.content
        .filter((b) => b.type === "text")
        .map((b) => (b as Anthropic.TextBlock).text)
        .join("");
    });
  }

  async completeWithTools(
    systemPrompt: string,
    messages: Array<{ role: "user" | "assistant"; content: string }>,
    tools: Tool[]
  ): Promise<{ response: string; toolCalls: ToolCallResult[] }> {
    const anthropicTools: Anthropic.Messages.Tool[] = tools.map((t) => ({
      name: t.name,
      description: t.description,
      input_schema: t.parameters as Anthropic.Messages.Tool.InputSchema,
    }));

    const anthropicMessages: Anthropic.Messages.MessageParam[] = messages.map(
      (m) => ({ role: m.role, content: m.content })
    );

    const toolCalls: ToolCallResult[] = [];
    let finalResponse = "";

    // Agentic loop: keep calling until no more tool use
    let currentMessages = [...anthropicMessages];
    const maxIterations = 10;

    for (let i = 0; i < maxIterations; i++) {
      const response = await withRetry(() => this.client.messages.create({
        model: this.config.model,
        max_tokens: this.config.maxTokens,
        system: systemPrompt,
        messages: currentMessages,
        tools: anthropicTools.length > 0 ? anthropicTools : undefined,
      }));

      // Collect text blocks
      const textParts = response.content
        .filter((b) => b.type === "text")
        .map((b) => (b as Anthropic.TextBlock).text);

      // Check for tool use
      const toolUseBlocks = response.content.filter(
        (b) => b.type === "tool_use"
      ) as Anthropic.Messages.ToolUseBlock[];

      if (toolUseBlocks.length === 0) {
        finalResponse = textParts.join("");
        break;
      }

      // Execute tools and build tool results
      const toolResults: Anthropic.Messages.ToolResultBlockParam[] = [];

      for (const block of toolUseBlocks) {
        const tool = tools.find((t) => t.name === block.name);
        let output: string;

        if (tool) {
          try {
            output = await tool.execute(
              block.input as Record<string, unknown>
            );
          } catch (err) {
            output = `Error: ${err instanceof Error ? err.message : String(err)}`;
          }
        } else {
          output = `Error: Unknown tool '${block.name}'`;
        }

        toolCalls.push({
          toolName: block.name,
          input: block.input as Record<string, unknown>,
          output,
        });

        toolResults.push({
          type: "tool_result",
          tool_use_id: block.id,
          content: output,
        });
      }

      // Append assistant response + tool results for next iteration
      currentMessages.push({ role: "assistant", content: response.content as any });
      currentMessages.push({ role: "user", content: toolResults as any });

      // If stop reason is end_turn after tool use, we're done
      if (response.stop_reason === "end_turn") {
        finalResponse = textParts.join("");
        break;
      }
    }

    return { response: finalResponse, toolCalls };
  }
}
