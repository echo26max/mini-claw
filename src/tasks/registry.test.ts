import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { existsSync, unlinkSync } from "node:fs";
import { TaskRegistry } from "./registry.js";

const TEST_DB = "/tmp/mini-claw-registry-test.db";

describe("TaskRegistry", () => {
  let registry: TaskRegistry;

  beforeEach(() => {
    if (existsSync(TEST_DB)) unlinkSync(TEST_DB);
    registry = new TaskRegistry(TEST_DB);
  });

  afterEach(() => {
    registry.close();
    if (existsSync(TEST_DB)) unlinkSync(TEST_DB);
  });

  // ── Task CRUD ──

  describe("createTask", () => {
    it("creates a task with queued status", () => {
      const task = registry.createTask({
        name: "test task",
        description: "do something",
      });
      expect(task.taskId).toBeDefined();
      expect(task.status).toBe("queued");
      expect(task.name).toBe("test task");
      expect(task.progress).toEqual([]);
    });

    it("assigns sessionId and agentId", () => {
      const task = registry.createTask({
        name: "t1",
        description: "d1",
        sessionId: "s1",
        agentId: "a1",
      });
      expect(task.sessionId).toBe("s1");
      expect(task.agentId).toBe("a1");
    });

    it("stores metadata", () => {
      const task = registry.createTask({
        name: "t1",
        description: "d1",
        metadata: { priority: "high" },
      });
      expect(task.metadata).toEqual({ priority: "high" });
    });
  });

  describe("getTask", () => {
    it("returns undefined for nonexistent task", () => {
      expect(registry.getTask("nope")).toBeUndefined();
    });

    it("returns the task by id", () => {
      const task = registry.createTask({ name: "t1", description: "d1" });
      const retrieved = registry.getTask(task.taskId);
      expect(retrieved).toBeDefined();
      expect(retrieved!.name).toBe("t1");
    });
  });

  describe("updateTaskStatus", () => {
    it("transitions from queued to running", () => {
      const task = registry.createTask({ name: "t1", description: "d1" });
      registry.updateTaskStatus(task.taskId, "running");
      const updated = registry.getTask(task.taskId)!;
      expect(updated.status).toBe("running");
      expect(updated.startedAt).toBeDefined();
    });

    it("sets result on terminal status", () => {
      const task = registry.createTask({ name: "t1", description: "d1" });
      registry.updateTaskStatus(task.taskId, "succeeded", "done!");
      const updated = registry.getTask(task.taskId)!;
      expect(updated.status).toBe("succeeded");
      expect(updated.result).toBe("done!");
      expect(updated.completedAt).toBeDefined();
    });

    it("throws for nonexistent task", () => {
      expect(() => registry.updateTaskStatus("nope", "running")).toThrow(
        "Task not found"
      );
    });
  });

  describe("addProgress", () => {
    it("appends timestamped progress notes", () => {
      const task = registry.createTask({ name: "t1", description: "d1" });
      registry.addProgress(task.taskId, "step 1 done");
      registry.addProgress(task.taskId, "step 2 done");
      const updated = registry.getTask(task.taskId)!;
      expect(updated.progress).toHaveLength(2);
      expect(updated.progress[0]).toContain("step 1 done");
      expect(updated.progress[1]).toContain("step 2 done");
    });
  });

  describe("cancelTask", () => {
    it("sets status to cancelled with reason", () => {
      const task = registry.createTask({ name: "t1", description: "d1" });
      registry.cancelTask(task.taskId, "user cancelled");
      const updated = registry.getTask(task.taskId)!;
      expect(updated.status).toBe("cancelled");
      expect(updated.result).toBe("user cancelled");
    });
  });

  // ── Indexes ──

  describe("indexes", () => {
    it("getTasksBySession returns tasks for a session", () => {
      registry.createTask({
        name: "t1",
        description: "d1",
        sessionId: "s1",
      });
      registry.createTask({
        name: "t2",
        description: "d2",
        sessionId: "s1",
      });
      registry.createTask({
        name: "t3",
        description: "d3",
        sessionId: "s2",
      });

      expect(registry.getTasksBySession("s1")).toHaveLength(2);
      expect(registry.getTasksBySession("s2")).toHaveLength(1);
      expect(registry.getTasksBySession("s3")).toHaveLength(0);
    });

    it("getTasksByStatus filters by status", () => {
      const t1 = registry.createTask({ name: "t1", description: "d1" });
      const t2 = registry.createTask({ name: "t2", description: "d2" });
      registry.updateTaskStatus(t1.taskId, "running");

      expect(registry.getTasksByStatus("queued")).toHaveLength(1);
      expect(registry.getTasksByStatus("running")).toHaveLength(1);
    });

    it("listTasks returns all tasks", () => {
      registry.createTask({ name: "first", description: "d1" });
      registry.createTask({ name: "second", description: "d2" });

      const all = registry.listTasks();
      expect(all).toHaveLength(2);
      const names = all.map((t) => t.name);
      expect(names).toContain("first");
      expect(names).toContain("second");
    });
  });

  // ── Flow management ──

  describe("createFlow", () => {
    it("creates a flow with child tasks", () => {
      const flow = registry.createFlow({
        name: "test flow",
        tasks: [
          { name: "step 1", description: "first step" },
          { name: "step 2", description: "second step" },
          { name: "step 3", description: "third step" },
        ],
      });

      expect(flow.flowId).toBeDefined();
      expect(flow.status).toBe("queued");
      expect(flow.taskIds).toHaveLength(3);
      expect(flow.currentIndex).toBe(0);

      // All child tasks should exist and be linked
      for (const taskId of flow.taskIds) {
        const task = registry.getTask(taskId)!;
        expect(task.flowId).toBe(flow.flowId);
        expect(task.status).toBe("queued");
      }
    });

    it("getTasksByFlow returns flow's tasks", () => {
      const flow = registry.createFlow({
        name: "f1",
        tasks: [
          { name: "s1", description: "d1" },
          { name: "s2", description: "d2" },
        ],
      });

      expect(registry.getTasksByFlow(flow.flowId)).toHaveLength(2);
    });
  });

  describe("advanceFlow", () => {
    it("returns first task on initial advance", () => {
      const flow = registry.createFlow({
        name: "f1",
        tasks: [
          { name: "s1", description: "d1" },
          { name: "s2", description: "d2" },
        ],
      });

      const next = registry.advanceFlow(flow.flowId);
      expect(next).not.toBeNull();
      expect(next!.name).toBe("s1");
      expect(registry.getFlow(flow.flowId)!.status).toBe("running");
    });

    it("advances to next task when current completes", () => {
      const flow = registry.createFlow({
        name: "f1",
        tasks: [
          { name: "s1", description: "d1" },
          { name: "s2", description: "d2" },
        ],
      });

      const first = registry.advanceFlow(flow.flowId)!;
      registry.updateTaskStatus(first.taskId, "succeeded");
      const second = registry.advanceFlow(flow.flowId);
      expect(second).not.toBeNull();
      expect(second!.name).toBe("s2");
    });

    it("returns null when all tasks complete", () => {
      const flow = registry.createFlow({
        name: "f1",
        tasks: [{ name: "s1", description: "d1" }],
      });

      const task = registry.advanceFlow(flow.flowId)!;
      registry.updateTaskStatus(task.taskId, "succeeded");
      const next = registry.advanceFlow(flow.flowId);
      expect(next).toBeNull();
      expect(registry.getFlow(flow.flowId)!.status).toBe("succeeded");
    });

    it("stops flow on task failure", () => {
      const flow = registry.createFlow({
        name: "f1",
        tasks: [
          { name: "s1", description: "d1" },
          { name: "s2", description: "d2" },
        ],
      });

      const first = registry.advanceFlow(flow.flowId)!;
      registry.updateTaskStatus(first.taskId, "failed", "boom");
      const next = registry.advanceFlow(flow.flowId);
      expect(next).toBeNull();
      expect(registry.getFlow(flow.flowId)!.status).toBe("failed");
    });
  });

  describe("cancelFlow", () => {
    it("cancels all non-terminal tasks in a flow", () => {
      const flow = registry.createFlow({
        name: "f1",
        tasks: [
          { name: "s1", description: "d1" },
          { name: "s2", description: "d2" },
          { name: "s3", description: "d3" },
        ],
      });

      // Complete first task
      const first = registry.advanceFlow(flow.flowId)!;
      registry.updateTaskStatus(first.taskId, "succeeded");

      registry.cancelFlow(flow.flowId, "abort");

      const tasks = registry.getTasksByFlow(flow.flowId);
      expect(tasks[0].status).toBe("succeeded"); // already done
      expect(tasks[1].status).toBe("cancelled");
      expect(tasks[2].status).toBe("cancelled");
      expect(registry.getFlow(flow.flowId)!.status).toBe("cancelled");
    });
  });

  // ── Persistence ──

  describe("persistence", () => {
    it("tasks survive restart", () => {
      const task = registry.createTask({ name: "persist me", description: "d1" });
      registry.updateTaskStatus(task.taskId, "running");
      registry.addProgress(task.taskId, "halfway there");
      registry.close();

      // Reload
      const registry2 = new TaskRegistry(TEST_DB);
      const loaded = registry2.getTask(task.taskId)!;
      expect(loaded.name).toBe("persist me");
      expect(loaded.status).toBe("running");
      expect(loaded.progress).toHaveLength(1);
      registry2.close();
    });

    it("flows survive restart", () => {
      const flow = registry.createFlow({
        name: "persist flow",
        tasks: [{ name: "s1", description: "d1" }],
      });
      registry.close();

      const registry2 = new TaskRegistry(TEST_DB);
      const loaded = registry2.getFlow(flow.flowId)!;
      expect(loaded.name).toBe("persist flow");
      expect(loaded.taskIds).toHaveLength(1);
      registry2.close();
    });
  });
});
