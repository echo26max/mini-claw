// mini-claw — Lightweight personal AI assistant
// Inspired by OpenClaw's architecture: Gateway + Context Engine + Task System + Channels

import { existsSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";

import { TranscriptStore } from "./context-engine/store.js";
import { ContextEngine } from "./context-engine/engine.js";
import { ClaudeLLM } from "./llm.js";
import { TaskRegistry } from "./tasks/registry.js";
import { Gateway } from "./gateway.js";
import { TelegramChannel } from "./channels/telegram.js";
import { type Tool } from "./llm.js";

// ── Config from env ──

const DATA_DIR = resolve(process.env.DATA_DIR ?? "./data");
const GATEWAY_PORT = Number(process.env.GATEWAY_PORT ?? 18789);
const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY;
const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const TELEGRAM_ALLOWED_USERS = process.env.TELEGRAM_ALLOWED_USERS
  ?.split(",")
  .map(Number)
  .filter(Boolean);

// ── Ensure data directory ──

if (!existsSync(DATA_DIR)) {
  mkdirSync(DATA_DIR, { recursive: true });
}

// ── Built-in tools ──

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
    execute: async () => {
      const sessions = gateway.contextEngine.listSessions();
      return JSON.stringify(sessions, null, 2);
    },
  },
  {
    name: "list_tasks",
    description: "List all tasks and their status",
    parameters: { type: "object", properties: {}, required: [] },
    execute: async () => {
      const tasks = gateway.taskRegistry.listTasks();
      return JSON.stringify(
        tasks.map((t) => ({
          id: t.taskId,
          name: t.name,
          status: t.status,
          result: t.result,
        })),
        null,
        2
      );
    },
  },
  {
    name: "create_task",
    description: "Create a new background task",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string", description: "Task name" },
        description: { type: "string", description: "What the task should do" },
      },
      required: ["name", "description"],
    },
    execute: async (params) => {
      const task = gateway.taskRegistry.createTask({
        name: params.name as string,
        description: params.description as string,
      });
      return `Task created: ${task.taskId} (${task.name})`;
    },
  },
  {
    name: "list_cron_jobs",
    description: "List all scheduled cron jobs",
    parameters: { type: "object", properties: {}, required: [] },
    execute: async () => {
      const jobs = gateway.cronScheduler.listJobs();
      return JSON.stringify(
        jobs.map((j) => ({
          id: j.jobId,
          name: j.name,
          schedule: j.schedule,
          enabled: j.enabled,
          runCount: j.runCount,
        })),
        null,
        2
      );
    },
  },
];

// ── Initialize components ──

console.log("🔧 Initializing mini-claw...");
console.log(`   Data dir: ${DATA_DIR}`);

const llm = new ClaudeLLM({
  apiKey: ANTHROPIC_API_KEY,
  model: process.env.LLM_MODEL ?? "claude-sonnet-4-20250514",
});

const transcriptStore = new TranscriptStore(resolve(DATA_DIR, "transcripts.db"));
const contextEngine = new ContextEngine(transcriptStore, llm, {
  tokenBudget: Number(process.env.TOKEN_BUDGET ?? 100_000),
});

const taskRegistry = new TaskRegistry(resolve(DATA_DIR, "tasks.db"));

const gateway = new Gateway({
  contextEngine,
  taskRegistry,
  llm,
  tools: builtinTools,
  cronDbPath: resolve(DATA_DIR, "cron.db"),
  systemPrompt:
    process.env.SYSTEM_PROMPT ??
    "You are a helpful personal AI assistant named MiniClaw. Be concise, accurate, and helpful. You can manage tasks, schedule jobs, and remember conversation context across sessions.",
});

// ── Register channels ──

if (TELEGRAM_BOT_TOKEN) {
  const telegram = new TelegramChannel(TELEGRAM_BOT_TOKEN, TELEGRAM_ALLOWED_USERS);
  gateway.registerChannel(telegram);
  console.log("   Telegram channel: enabled");
} else {
  console.log("   Telegram channel: disabled (no TELEGRAM_BOT_TOKEN)");
}

// ── Start ──

gateway.start(GATEWAY_PORT).then(() => {
  console.log(`\n✅ mini-claw is running`);
  console.log(`   Gateway: ws://127.0.0.1:${GATEWAY_PORT}`);
  console.log(`   Send a message via Telegram or connect via WebSocket\n`);
});

// ── Graceful shutdown ──

const shutdown = async () => {
  console.log("\n⏹ Shutting down...");
  await gateway.stop();
  gateway.cronScheduler.close();
  transcriptStore.close();
  taskRegistry.close();
  process.exit(0);
};

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
