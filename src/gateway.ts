// Gateway — WebSocket control plane
// Mirrors OpenClaw's Gateway: session lifecycle, channel routing, event streaming, API

import { WebSocketServer, WebSocket } from "ws";
import { v4 as uuid } from "uuid";
import { ContextEngine } from "./context-engine/engine.js";
import { TaskRegistry } from "./tasks/registry.js";
import { TaskExecutor } from "./tasks/executor.js";
import { CronScheduler } from "./cron.js";
import { type Channel, type InboundMessage, type OutboundMessage } from "./channels/types.js";
import { type LLMProvider, type Tool } from "./llm.js";

// ── Gateway event types ──

interface GatewayEvent {
  type: string;
  payload: Record<string, unknown>;
  timestamp: number;
}

interface GatewayClient {
  id: string;
  ws: WebSocket;
  subscribedEvents: Set<string>;
}

// ── Per-session message queue for concurrency control ──

class SessionQueue {
  private queues = new Map<string, Promise<void>>();

  /** Enqueue work for a session — ensures serial execution per session */
  async enqueue(sessionId: string, fn: () => Promise<void>): Promise<void> {
    const prev = this.queues.get(sessionId) ?? Promise.resolve();
    const next = prev.then(fn, fn); // run even if previous failed
    this.queues.set(sessionId, next);
    // Clean up after completion to avoid memory leak
    next.finally(() => {
      if (this.queues.get(sessionId) === next) {
        this.queues.delete(sessionId);
      }
    });
    return next;
  }
}

// ── Main Gateway class ──

export class Gateway {
  private wss: WebSocketServer | null = null;
  private clients = new Map<string, GatewayClient>();
  private channels = new Map<string, Channel>();
  private sessionQueue = new SessionQueue();

  readonly contextEngine: ContextEngine;
  readonly taskRegistry: TaskRegistry;
  readonly taskExecutor: TaskExecutor;
  readonly cronScheduler: CronScheduler;
  private llm: LLMProvider;
  private tools: Tool[];
  private systemPrompt: string;

  constructor(opts: {
    contextEngine: ContextEngine;
    taskRegistry: TaskRegistry;
    llm: LLMProvider;
    tools?: Tool[];
    systemPrompt?: string;
    cronDbPath: string;
  }) {
    this.contextEngine = opts.contextEngine;
    this.taskRegistry = opts.taskRegistry;
    this.llm = opts.llm;
    this.tools = opts.tools ?? [];
    this.systemPrompt =
      opts.systemPrompt ??
      "You are a helpful personal AI assistant. Be concise and accurate.";

    this.taskExecutor = new TaskExecutor(
      this.taskRegistry,
      this.llm,
      this.contextEngine,
      this.tools
    );
    this.cronScheduler = new CronScheduler(
      this.taskRegistry,
      this.taskExecutor,
      opts.cronDbPath
    );
  }

  // ── Channel management ──

  registerChannel(channel: Channel): void {
    this.channels.set(channel.type, channel);
    console.log(`[gateway] Channel registered: ${channel.type}`);
  }

  // ── WebSocket server ──

  async start(port: number): Promise<void> {
    // Start WebSocket server
    this.wss = new WebSocketServer({ port });

    this.wss.on("connection", (ws) => {
      const client: GatewayClient = {
        id: uuid(),
        ws,
        subscribedEvents: new Set(["*"]),
      };
      this.clients.set(client.id, client);
      console.log(`[gateway] Client connected: ${client.id}`);

      ws.on("message", (data) => this.handleWsMessage(client, data.toString()));
      ws.on("close", () => {
        this.clients.delete(client.id);
        console.log(`[gateway] Client disconnected: ${client.id}`);
      });

      // Send welcome
      this.sendToClient(client, {
        type: "connected",
        payload: { clientId: client.id },
        timestamp: Date.now(),
      });
    });

    // Start all channels
    for (const [type, channel] of this.channels) {
      await channel.start((msg) => this.handleInboundMessage(msg));
      console.log(`[gateway] Channel started: ${type}`);
    }

    console.log(`[gateway] Listening on ws://127.0.0.1:${port}`);
  }

  async stop(): Promise<void> {
    this.cronScheduler.stopAll();
    for (const [, channel] of this.channels) {
      await channel.stop();
    }
    this.wss?.close();
    console.log("[gateway] Stopped");
  }

  // ── Message handling (core routing logic) ──

  private async handleInboundMessage(msg: InboundMessage): Promise<void> {
    const sessionId = `${msg.channelType}:${msg.chatId}`;

    // Enqueue per-session to prevent concurrent processing race conditions
    await this.sessionQueue.enqueue(sessionId, async () => {
      // Broadcast event
      this.broadcast({
        type: "message.inbound",
        payload: { sessionId, message: msg },
        timestamp: Date.now(),
      });

      // Ingest into context
      this.contextEngine.ingest(sessionId, "user", msg.text, {
        channelType: msg.channelType,
        chatId: msg.chatId,
        senderId: msg.senderId,
        senderName: msg.senderName,
      });

      // Auto-compact if needed
      await this.contextEngine.autoCompact(sessionId);

      // Assemble context and get LLM response
      const assembled = this.contextEngine.assemble(sessionId, this.systemPrompt);

      const messages = assembled.messages.map((m) => ({
        role: m.role === "system" ? ("user" as const) : m.role,
        content: m.content,
      }));

      let responseText: string;

      try {
        // Always use completeWithTools — works fine with empty tools array
        const { response } = await this.llm.completeWithTools(
          this.systemPrompt,
          messages,
          this.tools
        );
        responseText = response;
      } catch (err) {
        responseText = `Sorry, I encountered an error: ${err instanceof Error ? err.message : String(err)}`;
      }

      // Ingest response into context
      this.contextEngine.ingest(sessionId, "assistant", responseText);

      // Send response through channel
      const channel = this.channels.get(msg.channelType);
      if (channel) {
        try {
          await channel.send({
            chatId: msg.chatId,
            text: responseText,
            replyTo: msg.channelMessageId,
          });
        } catch (sendErr) {
          console.error(
            `[gateway] Failed to send response via ${msg.channelType}:`,
            sendErr instanceof Error ? sendErr.message : sendErr
          );
        }
      }

      // Broadcast response event
      this.broadcast({
        type: "message.outbound",
        payload: { sessionId, text: responseText },
        timestamp: Date.now(),
      });
    });
  }

  // ── WebSocket message handling (control plane API) ──

  private async handleWsMessage(
    client: GatewayClient,
    raw: string
  ): Promise<void> {
    let msg: any;
    try {
      msg = JSON.parse(raw);
    } catch {
      this.sendToClient(client, {
        type: "error",
        payload: { error: "Invalid JSON" },
        timestamp: Date.now(),
      });
      return;
    }

    const { action, ...params } = msg;

    switch (action) {
      case "sessions.list": {
        const sessions = this.contextEngine.listSessions();
        this.sendToClient(client, {
          type: "sessions.list",
          payload: { sessions },
          timestamp: Date.now(),
        });
        break;
      }

      case "sessions.get": {
        const info = this.contextEngine.getSessionInfo(params.sessionId);
        this.sendToClient(client, {
          type: "sessions.get",
          payload: { session: info },
          timestamp: Date.now(),
        });
        break;
      }

      case "tasks.list": {
        const tasks = this.taskRegistry.listTasks();
        this.sendToClient(client, {
          type: "tasks.list",
          payload: { tasks },
          timestamp: Date.now(),
        });
        break;
      }

      case "tasks.create": {
        const task = this.taskRegistry.createTask(params);
        this.sendToClient(client, {
          type: "tasks.created",
          payload: { task },
          timestamp: Date.now(),
        });
        break;
      }

      case "tasks.execute": {
        const result = await this.taskExecutor.executeTask(params.taskId);
        this.sendToClient(client, {
          type: "tasks.executed",
          payload: { task: result },
          timestamp: Date.now(),
        });
        break;
      }

      case "flows.create": {
        const flow = this.taskRegistry.createFlow(params);
        this.sendToClient(client, {
          type: "flows.created",
          payload: { flow },
          timestamp: Date.now(),
        });
        break;
      }

      case "flows.execute": {
        const flow = await this.taskExecutor.executeFlow(params.flowId);
        this.sendToClient(client, {
          type: "flows.executed",
          payload: { flow },
          timestamp: Date.now(),
        });
        break;
      }

      case "cron.add": {
        const job = this.cronScheduler.addJob(
          params.name,
          params.schedule,
          params.taskTemplate
        );
        this.sendToClient(client, {
          type: "cron.added",
          payload: { job },
          timestamp: Date.now(),
        });
        break;
      }

      case "cron.list": {
        const jobs = this.cronScheduler.listJobs();
        this.sendToClient(client, {
          type: "cron.list",
          payload: { jobs },
          timestamp: Date.now(),
        });
        break;
      }

      case "cron.remove": {
        this.cronScheduler.removeJob(params.jobId);
        this.sendToClient(client, {
          type: "cron.removed",
          payload: { jobId: params.jobId },
          timestamp: Date.now(),
        });
        break;
      }

      case "subscribe": {
        if (Array.isArray(params.events)) {
          for (const e of params.events) client.subscribedEvents.add(e);
        }
        break;
      }

      default:
        this.sendToClient(client, {
          type: "error",
          payload: { error: `Unknown action: ${action}` },
          timestamp: Date.now(),
        });
    }
  }

  // ── Broadcasting ──

  private broadcast(event: GatewayEvent): void {
    const data = JSON.stringify(event);
    for (const [, client] of this.clients) {
      if (
        client.ws.readyState === WebSocket.OPEN &&
        (client.subscribedEvents.has("*") ||
          client.subscribedEvents.has(event.type))
      ) {
        client.ws.send(data);
      }
    }
  }

  private sendToClient(client: GatewayClient, event: GatewayEvent): void {
    if (client.ws.readyState === WebSocket.OPEN) {
      client.ws.send(JSON.stringify(event));
    }
  }
}
