import { describe, it, expect, beforeEach, afterEach, mock } from "bun:test";
import { existsSync, unlinkSync } from "node:fs";
import { CronScheduler, type CronExecutor } from "./cron";

let TEST_DB: string;

describe("CronScheduler", () => {
  let scheduler: CronScheduler;
  let executor: CronExecutor;

  beforeEach(() => {
    TEST_DB = `/tmp/mini-claw-v2-cron-${Date.now()}-${Math.random().toString(36).slice(2)}.db`;
    executor = { createAndExecuteTask: mock(() => Promise.resolve()) as any };
    scheduler = new CronScheduler(TEST_DB, executor);
  });

  afterEach(() => {
    scheduler.close();
    for (const s of ["", "-wal", "-shm"]) {
      const f = TEST_DB + s;
      if (existsSync(f)) unlinkSync(f);
    }
  });

  it("addJob creates and persists", () => {
    const j = scheduler.addJob("test", "* * * * *", { name: "t", description: "d" });
    expect(j.jobId).toBeTruthy();
    expect(j.enabled).toBe(true);
    expect(j.runCount).toBe(0);
  });

  it("rejects invalid cron", () => {
    expect(() => scheduler.addJob("bad", "nope", { name: "t", description: "d" })).toThrow("Invalid cron");
  });

  it("listJobs returns all", () => {
    scheduler.addJob("j1", "0 9 * * *", { name: "t1", description: "d1" });
    scheduler.addJob("j2", "0 18 * * *", { name: "t2", description: "d2" });
    expect(scheduler.listJobs()).toHaveLength(2);
  });

  it("removeJob deletes", () => {
    const j = scheduler.addJob("j1", "0 9 * * *", { name: "t", description: "d" });
    scheduler.removeJob(j.jobId);
    expect(scheduler.listJobs()).toHaveLength(0);
  });

  it("setEnabled toggles", () => {
    const j = scheduler.addJob("j1", "0 9 * * *", { name: "t", description: "d" });
    scheduler.setEnabled(j.jobId, false);
    expect(scheduler.listJobs().find((x) => x.jobId === j.jobId)!.enabled).toBe(false);
  });

  it("triggerJob executes", async () => {
    const j = scheduler.addJob("j1", "0 9 * * *", { name: "trigger", description: "test" });
    await scheduler.triggerJob(j.jobId);
    expect(executor.createAndExecuteTask).toHaveBeenCalled();
    expect(scheduler.listJobs().find((x) => x.jobId === j.jobId)!.runCount).toBe(1);
  });

  it("triggerJob throws for missing", () => {
    expect(scheduler.triggerJob("nope")).rejects.toThrow("Job not found");
  });

  it("jobs survive restart", () => {
    scheduler.addJob("persist", "30 8 * * 1-5", { name: "weekday", description: "morning" });
    scheduler.close();
    const s2 = new CronScheduler(TEST_DB, executor);
    expect(s2.listJobs()).toHaveLength(1);
    expect(s2.listJobs()[0].name).toBe("persist");
    s2.close();
  });
});
