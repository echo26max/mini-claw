// LLM Provider interface — implementation comes later (Step 7)
export interface LLMProvider {
  complete(systemPrompt: string, userMessage: string): Promise<string>;
}
