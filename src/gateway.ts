import { v4 as uuid } from "uuid";
import { ContextEngine } from "./context-engine/engine";
import { TaskRegistry } from "./tasks/registry";
import { CronScheduler, type CronExecutor } from "./cron";
import type { Channel, InboundMessage } from "./channels/types";
import type { LLMProvider, Tool } from "./llm";

// Per-session serial queue — prevents concurrent processing races
class SessionQueue {
  private queues = new Map<string, Promise<void>>();
  async enqueue(sessionId: string, fn: () => Promise<void>): Promise<void> {
    const prev = this.queues.get(sessionId) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    this.queues.set(sessionId, next);
    next.finally(() => { if (this.queues.get(sessionId) === next) this.queues.delete(sessionId); });
    return next;
  }
}

interface GatewayEvent { type: string; payload: Record<string, unknown>; timestamp: number; }

export class Gateway {
  private channels = new Map<string, Channel>();
  private sessionQueue = new SessionQueue();
  readonly contextEngine: ContextEngine;
  readonly taskRegistry: TaskRegistry;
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
    this.systemPrompt = opts.systemPrompt ?? "You are a helpful personal AI assistant.";

    const executor: CronExecutor = {
      createAndExecuteTask: async (template, cronJobId) => {
        const task = this.taskRegistry.createTask({
          name: `[cron] ${template.name}`,
          description: template.description,
          sessionId: template.sessionId,
          metadata: { cronJobId, cronTrigger: true },
        });
        // Execute via LLM
        this.taskRegistry.updateTaskStatus(task.taskId, "running");
        try {
          const result = await this.llm.complete(
            "You are a task execution agent.",
            `Execute: ${template.name}\n${template.description}`
          );
          this.taskRegistry.updateTaskStatus(task.taskId, "succeeded", result);
        } catch (err) {
          this.taskRegistry.updateTaskStatus(task.taskId, "failed",
            err instanceof Error ? err.message : String(err));
        }
      },
    };
    this.cronScheduler = new CronScheduler(opts.cronDbPath, executor);
  }

  registerChannel(channel: Channel): void {
    this.channels.set(channel.type, channel);
  }

  async start(): Promise<void> {
    for (const [, channel] of this.channels) {
      await channel.start((msg) => this.handleInboundMessage(msg));
    }
    console.log("[gateway] Started");
  }

  async stop(): Promise<void> {
    this.cronScheduler.close();
    for (const [, channel] of this.channels) await channel.stop();
    console.log("[gateway] Stopped");
  }

  private async handleInboundMessage(msg: InboundMessage): Promise<void> {
    const sessionId = `${msg.channelType}:${msg.chatId}`;

    await this.sessionQueue.enqueue(sessionId, async () => {
      this.contextEngine.ingest(sessionId, "user", msg.text, {
        channelType: msg.channelType, chatId: msg.chatId,
        senderId: msg.senderId, senderName: msg.senderName,
      });

      await this.contextEngine.autoCompact(sessionId);

      const assembled = this.contextEngine.assemble(sessionId, this.systemPrompt);
      const messages = assembled.messages.map((m) => ({
        role: m.role === "system" ? ("user" as const) : m.role,
        content: m.content,
      }));

      let responseText: string;
      try {
        const { response } = await this.llm.completeWithTools(this.systemPrompt, messages, this.tools);
        responseText = response;
      } catch (err) {
        responseText = `Sorry, I encountered an error: ${err instanceof Error ? err.message : String(err)}`;
      }

      this.contextEngine.ingest(sessionId, "assistant", responseText);

      const channel = this.channels.get(msg.channelType);
      if (channel) {
        try { await channel.send({ chatId: msg.chatId, text: responseText, replyTo: msg.channelMessageId }); }
        catch (sendErr) { console.error(`[gateway] Send failed:`, sendErr); }
      }
    });
  }
}
