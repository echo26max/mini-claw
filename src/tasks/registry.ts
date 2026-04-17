import { Database } from "bun:sqlite";
import { v4 as uuid } from "uuid";
import type { TaskRecord, FlowRecord, CreateTaskParams, CreateFlowParams, TaskStatus } from "./types";
import { TERMINAL_STATUSES } from "./types";

export class TaskRegistry {
  private db: Database;
  private tasks = new Map<string, TaskRecord>();
  private flows = new Map<string, FlowRecord>();
  private tasksByFlow = new Map<string, Set<string>>();
  private tasksBySession = new Map<string, Set<string>>();

  constructor(dbPath: string) {
    this.db = new Database(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL");
    this.migrate();
    this.loadFromDisk();
  }

  private migrate(): void {
    this.db.exec(
      `CREATE TABLE IF NOT EXISTS tasks (
        task_id TEXT PRIMARY KEY, flow_id TEXT, name TEXT NOT NULL, description TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'queued', session_id TEXT, agent_id TEXT,
        progress TEXT DEFAULT '[]', result TEXT, metadata TEXT DEFAULT '{}',
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        started_at INTEGER, completed_at INTEGER)`
    );
    this.db.exec(
      `CREATE TABLE IF NOT EXISTS flows (
        flow_id TEXT PRIMARY KEY, name TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'queued',
        task_ids TEXT DEFAULT '[]', current_index INTEGER DEFAULT 0,
        metadata TEXT DEFAULT '{}', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        completed_at INTEGER)`
    );
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_tasks_flow ON tasks(flow_id)");
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_tasks_session ON tasks(session_id)");
  }

  private loadFromDisk(): void {
    for (const row of this.db.prepare("SELECT * FROM tasks").all() as any[]) {
      const t = this.rowToTask(row);
      this.tasks.set(t.taskId, t);
      this.indexTask(t);
    }
    for (const row of this.db.prepare("SELECT * FROM flows").all() as any[]) {
      const f = this.rowToFlow(row);
      this.flows.set(f.flowId, f);
    }
  }

  private indexTask(t: TaskRecord): void {
    if (t.flowId) {
      if (!this.tasksByFlow.has(t.flowId)) this.tasksByFlow.set(t.flowId, new Set());
      this.tasksByFlow.get(t.flowId)!.add(t.taskId);
    }
    if (t.sessionId) {
      if (!this.tasksBySession.has(t.sessionId)) this.tasksBySession.set(t.sessionId, new Set());
      this.tasksBySession.get(t.sessionId)!.add(t.taskId);
    }
  }

  createTask(p: CreateTaskParams): TaskRecord {
    const now = Date.now();
    const t: TaskRecord = {
      taskId: uuid(), flowId: p.flowId, name: p.name, description: p.description,
      status: "queued", sessionId: p.sessionId, agentId: p.agentId,
      progress: [], metadata: p.metadata ?? {}, createdAt: now, updatedAt: now,
    };
    this.persistTask(t);
    this.tasks.set(t.taskId, t);
    this.indexTask(t);
    return t;
  }

  getTask(id: string): TaskRecord | undefined { return this.tasks.get(id); }

  getTasksByFlow(flowId: string): TaskRecord[] {
    return [...(this.tasksByFlow.get(flowId) ?? [])].map((id) => this.tasks.get(id)!).filter(Boolean);
  }

  getTasksBySession(sid: string): TaskRecord[] {
    return [...(this.tasksBySession.get(sid) ?? [])].map((id) => this.tasks.get(id)!).filter(Boolean);
  }

  getTasksByStatus(s: TaskStatus): TaskRecord[] {
    return [...this.tasks.values()].filter((t) => t.status === s);
  }

  listTasks(): TaskRecord[] {
    return [...this.tasks.values()].sort((a, b) => b.updatedAt - a.updatedAt);
  }

  updateTaskStatus(id: string, status: TaskStatus, result?: string): void {
    const t = this.tasks.get(id);
    if (!t) throw new Error(`Task not found: ${id}`);
    t.status = status;
    t.updatedAt = Date.now();
    if (result !== undefined) t.result = result;
    if (status === "running" && !t.startedAt) t.startedAt = Date.now();
    if (TERMINAL_STATUSES.includes(status)) t.completedAt = Date.now();
    this.persistTask(t);
  }

  addProgress(id: string, note: string): void {
    const t = this.tasks.get(id);
    if (!t) throw new Error(`Task not found: ${id}`);
    t.progress.push(`[${new Date().toISOString()}] ${note}`);
    t.updatedAt = Date.now();
    this.persistTask(t);
  }

  cancelTask(id: string, reason?: string): void {
    this.updateTaskStatus(id, "cancelled", reason ?? "Cancelled");
  }

  createFlow(p: CreateFlowParams): FlowRecord {
    const now = Date.now();
    const flowId = uuid();
    const taskIds: string[] = [];
    for (const tp of p.tasks) {
      taskIds.push(this.createTask({ ...tp, flowId }).taskId);
    }
    const f: FlowRecord = {
      flowId, name: p.name, status: "queued", taskIds, currentIndex: 0,
      metadata: p.metadata ?? {}, createdAt: now, updatedAt: now,
    };
    this.persistFlow(f);
    this.flows.set(f.flowId, f);
    return f;
  }

  getFlow(id: string): FlowRecord | undefined { return this.flows.get(id); }

  advanceFlow(flowId: string): TaskRecord | null {
    const f = this.flows.get(flowId);
    if (!f) throw new Error(`Flow not found: ${flowId}`);

    if (f.currentIndex < f.taskIds.length) {
      const cur = this.tasks.get(f.taskIds[f.currentIndex]);
      if (cur && TERMINAL_STATUSES.includes(cur.status)) {
        f.currentIndex++;
        f.updatedAt = Date.now();
        if (cur.status === "failed" || cur.status === "cancelled") {
          f.status = cur.status;
          f.completedAt = Date.now();
          this.persistFlow(f);
          return null;
        }
      }
    }

    if (f.currentIndex >= f.taskIds.length) {
      f.status = "succeeded";
      f.completedAt = Date.now();
      this.persistFlow(f);
      return null;
    }

    if (f.status === "queued") f.status = "running";
    f.updatedAt = Date.now();
    this.persistFlow(f);
    return this.tasks.get(f.taskIds[f.currentIndex])!;
  }

  cancelFlow(flowId: string, reason?: string): void {
    const f = this.flows.get(flowId);
    if (!f) return;
    for (const tid of f.taskIds) {
      const t = this.tasks.get(tid);
      if (t && !TERMINAL_STATUSES.includes(t.status)) this.cancelTask(tid, reason);
    }
    f.status = "cancelled";
    f.completedAt = Date.now();
    f.updatedAt = Date.now();
    this.persistFlow(f);
  }

  private persistTask(t: TaskRecord): void {
    this.db.prepare(
      `INSERT OR REPLACE INTO tasks (task_id,flow_id,name,description,status,session_id,agent_id,progress,result,metadata,created_at,updated_at,started_at,completed_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
    ).run(t.taskId, t.flowId ?? null, t.name, t.description, t.status,
      t.sessionId ?? null, t.agentId ?? null, JSON.stringify(t.progress),
      t.result ?? null, JSON.stringify(t.metadata), t.createdAt, t.updatedAt,
      t.startedAt ?? null, t.completedAt ?? null);
  }

  private persistFlow(f: FlowRecord): void {
    this.db.prepare(
      `INSERT OR REPLACE INTO flows (flow_id,name,status,task_ids,current_index,metadata,created_at,updated_at,completed_at)
       VALUES (?,?,?,?,?,?,?,?,?)`
    ).run(f.flowId, f.name, f.status, JSON.stringify(f.taskIds), f.currentIndex,
      JSON.stringify(f.metadata), f.createdAt, f.updatedAt, f.completedAt ?? null);
  }

  private rowToTask(r: any): TaskRecord {
    return {
      taskId: r.task_id, flowId: r.flow_id ?? undefined, name: r.name, description: r.description,
      status: r.status, sessionId: r.session_id ?? undefined, agentId: r.agent_id ?? undefined,
      progress: JSON.parse(r.progress || "[]"), result: r.result ?? undefined,
      metadata: JSON.parse(r.metadata || "{}"), createdAt: r.created_at, updatedAt: r.updated_at,
      startedAt: r.started_at ?? undefined, completedAt: r.completed_at ?? undefined,
    };
  }

  private rowToFlow(r: any): FlowRecord {
    return {
      flowId: r.flow_id, name: r.name, status: r.status,
      taskIds: JSON.parse(r.task_ids || "[]"), currentIndex: r.current_index,
      metadata: JSON.parse(r.metadata || "{}"), createdAt: r.created_at,
      updatedAt: r.updated_at, completedAt: r.completed_at ?? undefined,
    };
  }

  close(): void { this.db.close(); }
}
