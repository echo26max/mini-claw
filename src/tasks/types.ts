export type TaskStatus = "queued" | "running" | "succeeded" | "failed" | "timed_out" | "cancelled";
export const TERMINAL_STATUSES: TaskStatus[] = ["succeeded", "failed", "timed_out", "cancelled"];

export interface TaskRecord {
  taskId: string;
  flowId?: string;
  name: string;
  description: string;
  status: TaskStatus;
  sessionId?: string;
  agentId?: string;
  progress: string[];
  result?: string;
  metadata: Record<string, unknown>;
  createdAt: number;
  updatedAt: number;
  startedAt?: number;
  completedAt?: number;
}

export interface FlowRecord {
  flowId: string;
  name: string;
  status: TaskStatus;
  taskIds: string[];
  currentIndex: number;
  metadata: Record<string, unknown>;
  createdAt: number;
  updatedAt: number;
  completedAt?: number;
}

export interface CreateTaskParams {
  name: string;
  description: string;
  sessionId?: string;
  agentId?: string;
  flowId?: string;
  metadata?: Record<string, unknown>;
}

export interface CreateFlowParams {
  name: string;
  tasks: CreateTaskParams[];
  metadata?: Record<string, unknown>;
}
