import { existsSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { TranscriptStore } from "./context-engine/store";
import { ContextEngine } from "./context-engine/engine";
import { ClaudeLLM, type Tool } from "./llm";
import { TaskRegistry } from "./tasks/registry";
import { Gateway } from "./gateway";
import { TelegramChannel } from "./channels/telegram";

const DATA_DIR = resolve(process.env.DATA_DIR ?? "./data");
const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY;
const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const TELEGRAM_ALLOWED_USERS = process.env.TELEGRAM_ALLOWED_USERS?.split(",").map(Number).filter(Boolean);

// Fail fast
if (!ANTHROPIC_API_KEY) {
  console.error("ERROR: ANTHROPIC_API_KEY is required");
  process.exit(1);
}

if (!existsSync(DATA_DIR)) mkdirSync(DATA_DIR, { recursive: true });

const llm = new ClaudeLLM({
  apiKey: ANTHROPIC_API_KEY,
  model: process.env.LLM_MODEL ?? "claude-sonnet-4-20250514",
});

const transcriptStore = new TranscriptStore(resolve(DATA_DIR, "transcripts.db"));
const contextEngine = new ContextEngine(transcriptStore, llm, {
  tokenBudget: Number(process.env.TOKEN_BUDGET ?? 100_000),
});
const taskRegistry = new TaskRegistry(resolve(DATA_DIR, "tasks.db"));

const builtinTools: Tool[] = [
  {
    name: "current_time",
    description: "Get the current date and time",
    parameters: { type: "object", properties: {}, required: [] },
    execute: async () => new Date().toISOString(),
  },
  {
    name: "list_sessions",
    description: "List all active conversation sessions",
    parameters: { type: "object", properties: {}, required: [] },
    execute: async () => JSON.stringify(gateway.contextEngine.listSessions(), null, 2),
  },
  {
    name: "list_tasks",
    description: "List all tasks and their status",
    parameters: { type: "object", properties: {}, required: [] },
    execute: async () => JSON.stringify(
      gateway.taskRegistry.listTasks().map((t) => ({ id: t.taskId, name: t.name, status: t.status, result: t.result })), null, 2),
  },
];

const gateway = new Gateway({
  contextEngine,
  taskRegistry,
  llm,
  tools: builtinTools,
  cronDbPath: resolve(DATA_DIR, "cron.db"),
  systemPrompt: process.env.SYSTEM_PROMPT ??
    "You are a helpful personal AI assistant named MiniClaw. Be concise, accurate, and helpful.",
});

if (TELEGRAM_BOT_TOKEN) {
  gateway.registerChannel(new TelegramChannel(TELEGRAM_BOT_TOKEN, TELEGRAM_ALLOWED_USERS));
  console.log("   Telegram: enabled");
} else {
  console.log("   Telegram: disabled (no TELEGRAM_BOT_TOKEN)");
}

gateway.start().then(() => {
  console.log(`\n✅ mini-claw v2 is running\n   Data: ${DATA_DIR}\n`);
});

const shutdown = async () => {
  console.log("\nShutting down...");
  await gateway.stop();
  transcriptStore.close();
  taskRegistry.close();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
