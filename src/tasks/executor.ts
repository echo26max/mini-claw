// Task Executor — runs tasks with LLM + tools, manages flow progression
// Mirrors OpenClaw's task-executor: picks queued tasks, executes with agent, reports progress

import { type LLMProvider, type Tool } from "../llm.js";
import { type ContextEngine } from "../context-engine/engine.js";
import { TaskRegistry } from "./registry.js";
import { type TaskRecord, type FlowRecord, TERMINAL_STATUSES } from "./types.js";

export interface ExecutorConfig {
  /** System prompt for task execution */
  systemPrompt: string;
  /** Max concurrent task executions */
  concurrency: number;
  /** Timeout per task in ms (default: 5 min) */
  taskTimeout: number;
}

const DEFAULT_EXECUTOR_CONFIG: ExecutorConfig = {
  systemPrompt:
    "You are a task execution agent. Complete the given task accurately and concisely. Report your progress and final result.",
  concurrency: 3,
  taskTimeout: 5 * 60 * 1000,
};

export class TaskExecutor {
  private registry: TaskRegistry;
  private llm: LLMProvider;
  private contextEngine: ContextEngine;
  private tools: Tool[];
  private config: ExecutorConfig;
  private running = new Set<string>();

  constructor(
    registry: TaskRegistry,
    llm: LLMProvider,
    contextEngine: ContextEngine,
    tools: Tool[] = [],
    config?: Partial<ExecutorConfig>
  ) {
    this.registry = registry;
    this.llm = llm;
    this.contextEngine = contextEngine;
    this.tools = tools;
    this.config = { ...DEFAULT_EXECUTOR_CONFIG, ...config };
  }

  /** Execute a single task */
  async executeTask(taskId: string): Promise<TaskRecord> {
    const task = this.registry.getTask(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);

    if (this.running.has(taskId)) {
      throw new Error(`Task already running: ${taskId}`);
    }

    this.running.add(taskId);
    this.registry.updateTaskStatus(taskId, "running");
    this.registry.addProgress(taskId, "Execution started");

    try {
      const result = await this.runWithTimeout(task);
      this.registry.updateTaskStatus(taskId, "succeeded", result);
      this.registry.addProgress(taskId, "Execution completed successfully");

      // Ingest result into context if session-bound
      if (task.sessionId) {
        this.contextEngine.ingest(
          task.sessionId,
          "assistant",
          `[Task "${task.name}" completed] ${result}`,
          { taskId: task.taskId }
        );
      }

      return this.registry.getTask(taskId)!;
    } catch (err) {
      const errorMsg =
        err instanceof Error ? err.message : String(err);
      this.registry.updateTaskStatus(taskId, "failed", errorMsg);
      this.registry.addProgress(taskId, `Execution failed: ${errorMsg}`);
      return this.registry.getTask(taskId)!;
    } finally {
      this.running.delete(taskId);
    }
  }

  /** Execute a flow — runs tasks sequentially, advancing on completion */
  async executeFlow(flowId: string): Promise<FlowRecord> {
    const flow = this.registry.getFlow(flowId);
    if (!flow) throw new Error(`Flow not found: ${flowId}`);

    let nextTask = this.registry.advanceFlow(flowId);

    while (nextTask) {
      await this.executeTask(nextTask.taskId);

      const updatedTask = this.registry.getTask(nextTask.taskId);
      if (updatedTask && updatedTask.status === "failed") {
        // Flow stops on failure
        break;
      }

      nextTask = this.registry.advanceFlow(flowId);
    }

    return this.registry.getFlow(flowId)!;
  }

  /** Process all queued tasks (up to concurrency limit) */
  async processQueue(): Promise<TaskRecord[]> {
    const queued = this.registry.getTasksByStatus("queued");
    const toRun = queued
      .filter((t) => !t.flowId) // Only standalone tasks (flows manage their own)
      .slice(0, this.config.concurrency - this.running.size);

    const results = await Promise.allSettled(
      toRun.map((t) => this.executeTask(t.taskId))
    );

    return results
      .filter((r) => r.status === "fulfilled")
      .map((r) => (r as PromiseFulfilledResult<TaskRecord>).value);
  }

  private async runWithTimeout(task: TaskRecord): Promise<string> {
    // Build prompt from task + context
    const sessionId = task.sessionId ?? `task-${task.taskId}`;
    const assembled = this.contextEngine.assemble(sessionId);

    const messages: Array<{ role: "user" | "assistant"; content: string }> =
      assembled.messages.map((m) => ({
        role: m.role === "system" ? "user" : m.role,
        content: m.content,
      }));

    // Add task instruction as final user message
    messages.push({
      role: "user",
      content: `Execute this task:\nName: ${task.name}\nDescription: ${task.description}`,
    });

    // Use Promise.race for real timeout enforcement
    const llmPromise = this.llm.completeWithTools(
      this.config.systemPrompt,
      messages,
      this.tools
    );

    const timeoutPromise = new Promise<never>((_, reject) => {
      setTimeout(
        () => reject(new Error(`Task timed out after ${this.config.taskTimeout}ms`)),
        this.config.taskTimeout
      );
    });

    const { response } = await Promise.race([llmPromise, timeoutPromise]);
    return response;
  }

  get runningCount(): number {
    return this.running.size;
  }
}
