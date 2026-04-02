import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { existsSync, unlinkSync } from "node:fs";
import { CronScheduler } from "./cron.js";
import { TaskRegistry } from "./tasks/registry.js";
import { TaskExecutor } from "./tasks/executor.js";
import type { ContextEngine } from "./context-engine/engine.js";
import type { LLMProvider } from "./llm.js";

const TASK_DB = "/tmp/mini-claw-cron-task-test.db";
const CRON_DB = "/tmp/mini-claw-cron-test.db";

function cleanup() {
  for (const f of [TASK_DB, CRON_DB]) {
    if (existsSync(f)) unlinkSync(f);
  }
}

describe("CronScheduler", () => {
  let registry: TaskRegistry;
  let scheduler: CronScheduler;

  beforeEach(() => {
    cleanup();
    registry = new TaskRegistry(TASK_DB);

    const mockLLM: LLMProvider = {
      complete: vi.fn().mockResolvedValue("done"),
      completeWithTools: vi
        .fn()
        .mockResolvedValue({ response: "done", toolCalls: [] }),
    };

    const mockContextEngine = {
      ingest: vi.fn(),
      assemble: vi.fn().mockReturnValue({
        messages: [],
        estimatedTokens: 0,
        trimmedCount: 0,
      }),
      autoCompact: vi.fn().mockResolvedValue({ compacted: false }),
    } as unknown as ContextEngine;

    const executor = new TaskExecutor(registry, mockLLM, mockContextEngine);
    scheduler = new CronScheduler(registry, executor, CRON_DB);
  });

  afterEach(() => {
    scheduler.close();
    registry.close();
    cleanup();
  });

  it("addJob creates and persists a job", () => {
    const job = scheduler.addJob("test", "* * * * *", {
      name: "test task",
      description: "do something",
    });

    expect(job.jobId).toBeDefined();
    expect(job.name).toBe("test");
    expect(job.schedule).toBe("* * * * *");
    expect(job.enabled).toBe(true);
    expect(job.runCount).toBe(0);
  });

  it("rejects invalid cron expression", () => {
    expect(() =>
      scheduler.addJob("bad", "not a cron", { name: "t", description: "d" })
    ).toThrow("Invalid cron expression");
  });

  it("listJobs returns all jobs", () => {
    scheduler.addJob("j1", "0 9 * * *", { name: "t1", description: "d1" });
    scheduler.addJob("j2", "0 18 * * *", { name: "t2", description: "d2" });
    expect(scheduler.listJobs()).toHaveLength(2);
  });

  it("removeJob deletes the job", () => {
    const job = scheduler.addJob("j1", "0 9 * * *", {
      name: "t1",
      description: "d1",
    });
    scheduler.removeJob(job.jobId);
    expect(scheduler.listJobs()).toHaveLength(0);
  });

  it("setEnabled toggles job state", () => {
    const job = scheduler.addJob("j1", "0 9 * * *", {
      name: "t1",
      description: "d1",
    });
    scheduler.setEnabled(job.jobId, false);
    const updated = scheduler.listJobs().find((j) => j.jobId === job.jobId)!;
    expect(updated.enabled).toBe(false);
  });

  it("triggerJob creates and executes a task", async () => {
    const job = scheduler.addJob("j1", "0 9 * * *", {
      name: "manual trigger",
      description: "test execution",
    });

    await scheduler.triggerJob(job.jobId);

    const tasks = registry.listTasks();
    expect(tasks).toHaveLength(1);
    expect(tasks[0].name).toBe("[cron] manual trigger");
    // Job run count should increment
    const updated = scheduler.listJobs().find((j) => j.jobId === job.jobId)!;
    expect(updated.runCount).toBe(1);
    expect(updated.lastRunAt).toBeDefined();
  });

  it("triggerJob throws for nonexistent job", async () => {
    await expect(scheduler.triggerJob("nope")).rejects.toThrow("Job not found");
  });

  // ── Persistence ──

  it("jobs survive restart", () => {
    scheduler.addJob("persist me", "30 8 * * 1-5", {
      name: "weekday task",
      description: "weekday morning",
    });
    scheduler.close();

    // Reload — need new executor too
    const mockLLM: LLMProvider = {
      complete: vi.fn().mockResolvedValue("done"),
      completeWithTools: vi
        .fn()
        .mockResolvedValue({ response: "done", toolCalls: [] }),
    };
    const mockContextEngine = {
      ingest: vi.fn(),
      assemble: vi.fn().mockReturnValue({
        messages: [],
        estimatedTokens: 0,
        trimmedCount: 0,
      }),
      autoCompact: vi.fn().mockResolvedValue({ compacted: false }),
    } as unknown as ContextEngine;
    const executor2 = new TaskExecutor(registry, mockLLM, mockContextEngine);
    const scheduler2 = new CronScheduler(registry, executor2, CRON_DB);

    const jobs = scheduler2.listJobs();
    expect(jobs).toHaveLength(1);
    expect(jobs[0].name).toBe("persist me");
    expect(jobs[0].schedule).toBe("30 8 * * 1-5");

    scheduler2.close();
  });
});
