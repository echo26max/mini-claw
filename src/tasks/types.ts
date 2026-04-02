// Task system types — mirrors OpenClaw's task registry + flow model

export type TaskStatus =
  | "queued"
  | "running"
  | "succeeded"
  | "failed"
  | "timed_out"
  | "cancelled";

export const TERMINAL_STATUSES: TaskStatus[] = [
  "succeeded",
  "failed",
  "timed_out",
  "cancelled",
];

export interface TaskRecord {
  taskId: string;
  /** Parent flow ID, if this task belongs to a flow */
  flowId?: string;
  /** Human-readable name */
  name: string;
  /** Task description / instructions */
  description: string;
  status: TaskStatus;
  /** Session this task is bound to */
  sessionId?: string;
  /** Agent responsible for execution */
  agentId?: string;
  /** Progress notes from execution */
  progress: string[];
  /** Final result or error message */
  result?: string;
  /** Arbitrary metadata */
  metadata: Record<string, unknown>;
  createdAt: number;
  updatedAt: number;
  /** When execution started */
  startedAt?: number;
  /** When task reached terminal state */
  completedAt?: number;
}

export interface FlowRecord {
  flowId: string;
  name: string;
  status: TaskStatus;
  /** Ordered list of task IDs in this flow */
  taskIds: string[];
  /** Current task index being executed */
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
