# mini-claw

Lightweight personal AI assistant inspired by [OpenClaw](https://github.com/openclaw/openclaw).

**v2** (branch: `v2`): Rewritten from zero with strict TDD using full Bun ecosystem (bun:sqlite, bun test). 57 tests, all written before implementation.

Built with TypeScript, bun:sqlite, and the Claude API. Supports Telegram as a messaging channel with task orchestration and cron scheduling.

## Architecture

```
Telegram ──→ Channel Adapter ──→ Gateway ──→ Context Engine ──→ Claude API
                                    │              │
                                    │         SQLite (transcripts)
                                    │
                              ┌─────┴─────┐
                              │           │
                         Task System   Cron Scheduler
                              │           │
                         SQLite (tasks)  SQLite (cron)
                              │
                         LLM Executor (tool use loop)

WebSocket Control Plane (ws://127.0.0.1:18789)
  ├── sessions.list / sessions.get
  ├── tasks.create / tasks.execute
  ├── flows.create / flows.execute
  └── cron.add / cron.list / cron.remove
```

### Core modules

| Module | What it does |
|--------|-------------|
| **Context Engine** | Stores conversation history in SQLite. Assembles context within token budget. Auto-compacts old messages into LLM-generated summaries. |
| **Task System** | Task registry with multi-index lookup. Flow orchestration (sequential task chains). LLM-powered executor with tool use. |
| **Gateway** | WebSocket server as control plane. Routes messages between channels and LLM. Per-session message queue for concurrency safety. |
| **Channels** | Pluggable adapter interface. Telegram implementation via grammY. |
| **Cron** | Persistent cron scheduler (SQLite-backed). Creates and executes tasks on schedule. |
| **LLM** | Claude API wrapper with agentic tool use loop and exponential backoff retry. |

## Quickstart

### Prerequisites

- Node.js 22+ or Bun
- An [Anthropic API key](https://console.anthropic.com/)
- A Telegram bot token (from [@BotFather](https://t.me/BotFather))

### Install & run

```bash
git clone https://github.com/echo26max/mini-claw.git
cd mini-claw
bun install

cp .env.example .env
# Edit .env — fill in your keys:
#   ANTHROPIC_API_KEY=sk-ant-...
#   TELEGRAM_BOT_TOKEN=123456:ABC-DEF
#   TELEGRAM_ALLOWED_USERS=your_telegram_user_id  (optional, comma-separated)

bun run dev
```

You should see:

```
🔧 Initializing mini-claw...
   Data dir: /path/to/mini-claw/data
   Telegram channel: enabled
✅ mini-claw is running
   Gateway: ws://127.0.0.1:18789
```

Now message your Telegram bot — it will respond using Claude.

### WebSocket API

Connect to `ws://127.0.0.1:18789` and send JSON messages:

```jsonc
// List sessions
{"action": "sessions.list"}

// Create a task
{"action": "tasks.create", "name": "summarize inbox", "description": "Read my latest emails and summarize them"}

// Execute a task
{"action": "tasks.execute", "taskId": "..."}

// Create a flow (sequential tasks)
{"action": "flows.create", "name": "morning routine", "tasks": [
  {"name": "check weather", "description": "Get today's weather forecast"},
  {"name": "plan day", "description": "Create a schedule based on my calendar"}
]}

// Execute a flow
{"action": "flows.execute", "flowId": "..."}

// Schedule a cron job
{"action": "cron.add", "name": "daily summary", "schedule": "0 9 * * *", "taskTemplate": {
  "name": "morning briefing",
  "description": "Summarize what happened overnight"
}}

// List cron jobs
{"action": "cron.list"}
```

## Configuration

All configuration via environment variables:

| Variable | Default | Description |
|----------|---------|-------------|
| `ANTHROPIC_API_KEY` | — | Required. Your Claude API key |
| `TELEGRAM_BOT_TOKEN` | — | Telegram bot token. Omit to disable Telegram |
| `TELEGRAM_ALLOWED_USERS` | — | Comma-separated Telegram user IDs. Empty = allow all |
| `GATEWAY_PORT` | `18789` | WebSocket server port |
| `DATA_DIR` | `./data` | Directory for SQLite databases |
| `LLM_MODEL` | `claude-sonnet-4-20250514` | Claude model to use |
| `TOKEN_BUDGET` | `100000` | Max tokens for assembled context |
| `SYSTEM_PROMPT` | (built-in) | Custom system prompt |

## Testing

```bash
bun test           # run once
bun test --watch   # watch mode
```

57 tests covering context engine, task registry, cron scheduler, and channel adapter. All written test-first (TDD).

## Project structure

```
mini-claw/
├── src/
│   ├── context-engine/
│   │   ├── types.ts          # Core types (Message, AssembleResult, CompactResult)
│   │   ├── store.ts          # SQLite transcript store
│   │   └── engine.ts         # Assemble + compact + ingest
│   ├── tasks/
│   │   ├── types.ts          # Task/Flow types and status lifecycle
│   │   ├── registry.ts       # Multi-index registry + SQLite persistence
│   │   └── executor.ts       # LLM-driven task execution
│   ├── channels/
│   │   ├── types.ts          # Channel adapter interface
│   │   └── telegram.ts       # Telegram implementation (grammY)
│   ├── llm.ts                # Claude SDK wrapper + retry + tool use
│   ├── cron.ts               # Persistent cron scheduler
│   ├── gateway.ts            # WebSocket control plane
│   └── index.ts              # Entry point
├── .env.example
├── package.json
├── tsconfig.json
└── vitest.config.ts
```

## License

MIT
