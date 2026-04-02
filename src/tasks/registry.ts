// Task Registry — CRUD + multi-index lookup + SQLite persistence
// Mirrors OpenClaw's task-registry with in-memory indexes and persistent store

import Database from "better-sqlite3";
import { v4 as uuid } from "uuid";
import {
  type TaskRecord,
  type FlowRecord,
  type CreateTaskParams,
  type CreateFlowParams,
  type TaskStatus,
  TERMINAL_STATUSES,
} from "./types.js";

export class TaskRegistry {
  private db: Database.Database;

  // In-memory indexes for fast lookup
  private tasks = new Map<string, TaskRecord>();
  private flows = new Map<string, FlowRecord>();
  private tasksByFlow = new Map<string, Set<string>>();
  private tasksBySession = new Map<string, Set<string>>();

  constructor(dbPath: string) {
    this.db = new Database(dbPath);
    this.db.pragma("journal_mode = WAL");
    this.migrate();
    this.loadFromDisk();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS tasks (
        task_id TEXT PRIMARY KEY,
        flow_id TEXT,
        name TEXT NOT NULL,
        description TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'queued',
        session_id TEXT,
        agent_id TEXT,
        progress TEXT DEFAULT '[]',
        result TEXT,
        metadata TEXT DEFAULT '{}',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        started_at INTEGER,
        completed_at INTEGER
      );

      CREATE TABLE IF NOT EXISTS flows (
        flow_id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'queued',
        task_ids TEXT DEFAULT '[]',
        current_index INTEGER DEFAULT 0,
        metadata TEXT DEFAULT '{}',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        completed_at INTEGER
      );

      CREATE INDEX IF NOT EXISTS idx_tasks_flow ON tasks(flow_id);
      CREATE INDEX IF NOT EXISTS idx_tasks_session ON tasks(session_id);
      CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status);
    `);
  }

  private loadFromDisk(): void {
    const taskRows = this.db.prepare("SELECT * FROM tasks").all() as any[];
    for (const row of taskRows) {
      const task = this.rowToTask(row);
      this.tasks.set(task.taskId, task);
      this.indexTask(task);
    }

    const flowRows = this.db.prepare("SELECT * FROM flows").all() as any[];
    for (const row of flowRows) {
      const flow = this.rowToFlow(row);
      this.flows.set(flow.flowId, flow);
    }
  }

  private indexTask(task: TaskRecord): void {
    if (task.flowId) {
      if (!this.tasksByFlow.has(task.flowId))
        this.tasksByFlow.set(task.flowId, new Set());
      this.tasksByFlow.get(task.flowId)!.add(task.taskId);
    }
    if (task.sessionId) {
      if (!this.tasksBySession.has(task.sessionId))
        this.tasksBySession.set(task.sessionId, new Set());
      this.tasksBySession.get(task.sessionId)!.add(task.taskId);
    }
  }

  // ── Task CRUD ──

  createTask(params: CreateTaskParams): TaskRecord {
    const now = Date.now();
    const task: TaskRecord = {
      taskId: uuid(),
      flowId: params.flowId,
      name: params.name,
      description: params.description,
      status: "queued",
      sessionId: params.sessionId,
      agentId: params.agentId,
      progress: [],
      metadata: params.metadata ?? {},
      createdAt: now,
      updatedAt: now,
    };

    this.persistTask(task);
    this.tasks.set(task.taskId, task);
    this.indexTask(task);
    return task;
  }

  getTask(taskId: string): TaskRecord | undefined {
    return this.tasks.get(taskId);
  }

  getTasksByFlow(flowId: string): TaskRecord[] {
    const ids = this.tasksByFlow.get(flowId);
    if (!ids) return [];
    return [...ids].map((id) => this.tasks.get(id)!).filter(Boolean);
  }

  getTasksBySession(sessionId: string): TaskRecord[] {
    const ids = this.tasksBySession.get(sessionId);
    if (!ids) return [];
    return [...ids].map((id) => this.tasks.get(id)!).filter(Boolean);
  }

  getTasksByStatus(status: TaskStatus): TaskRecord[] {
    return [...this.tasks.values()].filter((t) => t.status === status);
  }

  listTasks(): TaskRecord[] {
    return [...this.tasks.values()].sort((a, b) => b.updatedAt - a.updatedAt);
  }

  updateTaskStatus(taskId: string, status: TaskStatus, result?: string): void {
    const task = this.tasks.get(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);

    task.status = status;
    task.updatedAt = Date.now();
    if (result !== undefined) task.result = result;
    if (status === "running" && !task.startedAt) task.startedAt = Date.now();
    if (TERMINAL_STATUSES.includes(status)) task.completedAt = Date.now();

    this.persistTask(task);
  }

  addProgress(taskId: string, note: string): void {
    const task = this.tasks.get(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);

    task.progress.push(`[${new Date().toISOString()}] ${note}`);
    task.updatedAt = Date.now();
    this.persistTask(task);
  }

  cancelTask(taskId: string, reason?: string): void {
    this.updateTaskStatus(taskId, "cancelled", reason ?? "Cancelled by user");
  }

  // ── Flow management ──

  createFlow(params: CreateFlowParams): FlowRecord {
    const now = Date.now();
    const flowId = uuid();

    // Create child tasks
    const taskIds: string[] = [];
    for (const taskParams of params.tasks) {
      const task = this.createTask({ ...taskParams, flowId });
      taskIds.push(task.taskId);
    }

    const flow: FlowRecord = {
      flowId,
      name: params.name,
      status: "queued",
      taskIds,
      currentIndex: 0,
      metadata: params.metadata ?? {},
      createdAt: now,
      updatedAt: now,
    };

    this.persistFlow(flow);
    this.flows.set(flow.flowId, flow);
    return flow;
  }

  getFlow(flowId: string): FlowRecord | undefined {
    return this.flows.get(flowId);
  }

  listFlows(): FlowRecord[] {
    return [...this.flows.values()].sort((a, b) => b.updatedAt - a.updatedAt);
  }

  /** Advance flow to next task. Returns the next task or null if done. */
  advanceFlow(flowId: string): TaskRecord | null {
    const flow = this.flows.get(flowId);
    if (!flow) throw new Error(`Flow not found: ${flowId}`);

    // Check current task status
    if (flow.currentIndex < flow.taskIds.length) {
      const currentTaskId = flow.taskIds[flow.currentIndex];
      const currentTask = this.tasks.get(currentTaskId);

      if (currentTask && TERMINAL_STATUSES.includes(currentTask.status)) {
        // Current task is done, advance
        flow.currentIndex++;
        flow.updatedAt = Date.now();

        if (currentTask.status === "failed" || currentTask.status === "cancelled") {
          // Flow fails if any task fails
          flow.status = currentTask.status;
          flow.completedAt = Date.now();
          this.persistFlow(flow);
          return null;
        }
      }
    }

    if (flow.currentIndex >= flow.taskIds.length) {
      // All tasks complete
      flow.status = "succeeded";
      flow.completedAt = Date.now();
      this.persistFlow(flow);
      return null;
    }

    // Return next task to execute
    const nextTaskId = flow.taskIds[flow.currentIndex];
    const nextTask = this.tasks.get(nextTaskId)!;

    if (flow.status === "queued") {
      flow.status = "running";
    }
    flow.updatedAt = Date.now();
    this.persistFlow(flow);

    return nextTask;
  }

  /** Cancel all tasks in a flow */
  cancelFlow(flowId: string, reason?: string): void {
    const flow = this.flows.get(flowId);
    if (!flow) return;

    for (const taskId of flow.taskIds) {
      const task = this.tasks.get(taskId);
      if (task && !TERMINAL_STATUSES.includes(task.status)) {
        this.cancelTask(taskId, reason);
      }
    }

    flow.status = "cancelled";
    flow.completedAt = Date.now();
    flow.updatedAt = Date.now();
    this.persistFlow(flow);
  }

  // ── Persistence ──

  private persistTask(task: TaskRecord): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO tasks
         (task_id, flow_id, name, description, status, session_id, agent_id,
          progress, result, metadata, created_at, updated_at, started_at, completed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        task.taskId,
        task.flowId ?? null,
        task.name,
        task.description,
        task.status,
        task.sessionId ?? null,
        task.agentId ?? null,
        JSON.stringify(task.progress),
        task.result ?? null,
        JSON.stringify(task.metadata),
        task.createdAt,
        task.updatedAt,
        task.startedAt ?? null,
        task.completedAt ?? null
      );
  }

  private persistFlow(flow: FlowRecord): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO flows
         (flow_id, name, status, task_ids, current_index, metadata, created_at, updated_at, completed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        flow.flowId,
        flow.name,
        flow.status,
        JSON.stringify(flow.taskIds),
        flow.currentIndex,
        JSON.stringify(flow.metadata),
        flow.createdAt,
        flow.updatedAt,
        flow.completedAt ?? null
      );
  }

  private rowToTask(row: any): TaskRecord {
    return {
      taskId: row.task_id,
      flowId: row.flow_id ?? undefined,
      name: row.name,
      description: row.description,
      status: row.status,
      sessionId: row.session_id ?? undefined,
      agentId: row.agent_id ?? undefined,
      progress: JSON.parse(row.progress || "[]"),
      result: row.result ?? undefined,
      metadata: JSON.parse(row.metadata || "{}"),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      startedAt: row.started_at ?? undefined,
      completedAt: row.completed_at ?? undefined,
    };
  }

  private rowToFlow(row: any): FlowRecord {
    return {
      flowId: row.flow_id,
      name: row.name,
      status: row.status,
      taskIds: JSON.parse(row.task_ids || "[]"),
      currentIndex: row.current_index,
      metadata: JSON.parse(row.metadata || "{}"),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      completedAt: row.completed_at ?? undefined,
    };
  }

  close(): void {
    this.db.close();
  }
}
