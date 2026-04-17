import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { existsSync, unlinkSync } from "node:fs";
import { TaskRegistry } from "./registry";

let TEST_DB: string;

describe("TaskRegistry", () => {
  let reg: TaskRegistry;

  beforeEach(() => {
    TEST_DB = `/tmp/mini-claw-v2-reg-${Date.now()}-${Math.random().toString(36).slice(2)}.db`;
    reg = new TaskRegistry(TEST_DB);
  });

  afterEach(() => {
    reg.close();
    for (const s of ["", "-wal", "-shm"]) {
      const f = TEST_DB + s;
      if (existsSync(f)) unlinkSync(f);
    }
  });

  describe("tasks", () => {
    it("creates with queued status", () => {
      const t = reg.createTask({ name: "t1", description: "d1" });
      expect(t.status).toBe("queued");
      expect(t.taskId).toBeTruthy();
    });

    it("assigns sessionId and agentId", () => {
      const t = reg.createTask({ name: "t1", description: "d1", sessionId: "s1", agentId: "a1" });
      expect(t.sessionId).toBe("s1");
      expect(t.agentId).toBe("a1");
    });

    it("getTask returns undefined for missing", () => {
      expect(reg.getTask("nope")).toBeUndefined();
    });

    it("updateTaskStatus transitions", () => {
      const t = reg.createTask({ name: "t1", description: "d1" });
      reg.updateTaskStatus(t.taskId, "running");
      expect(reg.getTask(t.taskId)!.status).toBe("running");
      expect(reg.getTask(t.taskId)!.startedAt).toBeDefined();
    });

    it("sets result on terminal", () => {
      const t = reg.createTask({ name: "t1", description: "d1" });
      reg.updateTaskStatus(t.taskId, "succeeded", "done!");
      const u = reg.getTask(t.taskId)!;
      expect(u.result).toBe("done!");
      expect(u.completedAt).toBeDefined();
    });

    it("addProgress appends", () => {
      const t = reg.createTask({ name: "t1", description: "d1" });
      reg.addProgress(t.taskId, "step 1");
      reg.addProgress(t.taskId, "step 2");
      expect(reg.getTask(t.taskId)!.progress).toHaveLength(2);
    });

    it("cancelTask sets cancelled", () => {
      const t = reg.createTask({ name: "t1", description: "d1" });
      reg.cancelTask(t.taskId, "abort");
      expect(reg.getTask(t.taskId)!.status).toBe("cancelled");
    });

    it("getTasksBySession", () => {
      reg.createTask({ name: "t1", description: "d1", sessionId: "s1" });
      reg.createTask({ name: "t2", description: "d2", sessionId: "s1" });
      reg.createTask({ name: "t3", description: "d3", sessionId: "s2" });
      expect(reg.getTasksBySession("s1")).toHaveLength(2);
    });

    it("getTasksByStatus", () => {
      const t1 = reg.createTask({ name: "t1", description: "d1" });
      reg.createTask({ name: "t2", description: "d2" });
      reg.updateTaskStatus(t1.taskId, "running");
      expect(reg.getTasksByStatus("queued")).toHaveLength(1);
      expect(reg.getTasksByStatus("running")).toHaveLength(1);
    });
  });

  describe("flows", () => {
    it("creates with child tasks", () => {
      const f = reg.createFlow({
        name: "f1",
        tasks: [
          { name: "s1", description: "d1" },
          { name: "s2", description: "d2" },
        ],
      });
      expect(f.taskIds).toHaveLength(2);
      expect(f.status).toBe("queued");
    });

    it("advanceFlow returns first task", () => {
      const f = reg.createFlow({ name: "f1", tasks: [{ name: "s1", description: "d1" }, { name: "s2", description: "d2" }] });
      const next = reg.advanceFlow(f.flowId);
      expect(next).not.toBeNull();
      expect(next!.name).toBe("s1");
    });

    it("advances after task completes", () => {
      const f = reg.createFlow({ name: "f1", tasks: [{ name: "s1", description: "d1" }, { name: "s2", description: "d2" }] });
      const first = reg.advanceFlow(f.flowId)!;
      reg.updateTaskStatus(first.taskId, "succeeded");
      const second = reg.advanceFlow(f.flowId);
      expect(second!.name).toBe("s2");
    });

    it("returns null when all done", () => {
      const f = reg.createFlow({ name: "f1", tasks: [{ name: "s1", description: "d1" }] });
      const t = reg.advanceFlow(f.flowId)!;
      reg.updateTaskStatus(t.taskId, "succeeded");
      expect(reg.advanceFlow(f.flowId)).toBeNull();
      expect(reg.getFlow(f.flowId)!.status).toBe("succeeded");
    });

    it("stops on failure", () => {
      const f = reg.createFlow({ name: "f1", tasks: [{ name: "s1", description: "d1" }, { name: "s2", description: "d2" }] });
      const first = reg.advanceFlow(f.flowId)!;
      reg.updateTaskStatus(first.taskId, "failed", "boom");
      expect(reg.advanceFlow(f.flowId)).toBeNull();
      expect(reg.getFlow(f.flowId)!.status).toBe("failed");
    });

    it("cancelFlow cascades", () => {
      const f = reg.createFlow({ name: "f1", tasks: [{ name: "s1", description: "d1" }, { name: "s2", description: "d2" }] });
      reg.cancelFlow(f.flowId, "abort");
      const tasks = reg.getTasksByFlow(f.flowId);
      expect(tasks.every((t) => t.status === "cancelled")).toBe(true);
    });
  });

  describe("persistence", () => {
    it("tasks survive restart", () => {
      const t = reg.createTask({ name: "persist", description: "d1" });
      reg.updateTaskStatus(t.taskId, "running");
      reg.close();
      const reg2 = new TaskRegistry(TEST_DB);
      expect(reg2.getTask(t.taskId)!.status).toBe("running");
      reg2.close();
    });

    it("flows survive restart", () => {
      const f = reg.createFlow({ name: "pf", tasks: [{ name: "s1", description: "d1" }] });
      reg.close();
      const reg2 = new TaskRegistry(TEST_DB);
      expect(reg2.getFlow(f.flowId)!.name).toBe("pf");
      reg2.close();
    });
  });
});
