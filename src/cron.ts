// Cron Scheduler — lightweight scheduled task execution with SQLite persistence
// Mirrors OpenClaw's cron system: schedule expressions, isolated execution, run logging

import cron from "node-cron";
import Database from "better-sqlite3";
import { v4 as uuid } from "uuid";
import { TaskRegistry } from "./tasks/registry.js";
import { TaskExecutor } from "./tasks/executor.js";

export interface CronJob {
  jobId: string;
  name: string;
  /** Cron expression (e.g., "0 9 * * *" for daily at 9am) */
  schedule: string;
  /** Task template to create on each trigger */
  taskTemplate: {
    name: string;
    description: string;
    sessionId?: string;
  };
  enabled: boolean;
  lastRunAt?: number;
  nextRunAt?: number;
  runCount: number;
  createdAt: number;
}

export class CronScheduler {
  private jobs = new Map<string, CronJob>();
  private cronTasks = new Map<string, cron.ScheduledTask>();
  private registry: TaskRegistry;
  private executor: TaskExecutor;
  private db: Database.Database;

  constructor(registry: TaskRegistry, executor: TaskExecutor, dbPath: string) {
    this.registry = registry;
    this.executor = executor;
    this.db = new Database(dbPath);
    this.db.pragma("journal_mode = WAL");
    this.migrate();
    this.loadFromDisk();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS cron_jobs (
        job_id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        schedule TEXT NOT NULL,
        task_template TEXT NOT NULL DEFAULT '{}',
        enabled INTEGER NOT NULL DEFAULT 1,
        last_run_at INTEGER,
        run_count INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );
    `);
  }

  private loadFromDisk(): void {
    const rows = this.db.prepare("SELECT * FROM cron_jobs").all() as any[];
    for (const row of rows) {
      const job: CronJob = {
        jobId: row.job_id,
        name: row.name,
        schedule: row.schedule,
        taskTemplate: JSON.parse(row.task_template),
        enabled: row.enabled === 1,
        lastRunAt: row.last_run_at ?? undefined,
        runCount: row.run_count,
        createdAt: row.created_at,
      };
      this.jobs.set(job.jobId, job);
      if (job.enabled) {
        this.scheduleCronTask(job);
      }
    }
    if (rows.length > 0) {
      console.log(`[cron] Loaded ${rows.length} job(s) from disk`);
    }
  }

  private persistJob(job: CronJob): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO cron_jobs
         (job_id, name, schedule, task_template, enabled, last_run_at, run_count, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        job.jobId,
        job.name,
        job.schedule,
        JSON.stringify(job.taskTemplate),
        job.enabled ? 1 : 0,
        job.lastRunAt ?? null,
        job.runCount,
        job.createdAt
      );
  }

  /** Register a new cron job */
  addJob(
    name: string,
    schedule: string,
    taskTemplate: CronJob["taskTemplate"]
  ): CronJob {
    if (!cron.validate(schedule)) {
      throw new Error(`Invalid cron expression: ${schedule}`);
    }

    const job: CronJob = {
      jobId: uuid(),
      name,
      schedule,
      taskTemplate,
      enabled: true,
      runCount: 0,
      createdAt: Date.now(),
    };

    this.jobs.set(job.jobId, job);
    this.persistJob(job);
    this.scheduleCronTask(job);
    console.log(`[cron] Job "${name}" scheduled: ${schedule}`);
    return job;
  }

  /** Remove a cron job */
  removeJob(jobId: string): void {
    const task = this.cronTasks.get(jobId);
    if (task) {
      task.stop();
      this.cronTasks.delete(jobId);
    }
    this.jobs.delete(jobId);
    this.db.prepare("DELETE FROM cron_jobs WHERE job_id = ?").run(jobId);
  }

  /** Enable/disable a job */
  setEnabled(jobId: string, enabled: boolean): void {
    const job = this.jobs.get(jobId);
    if (!job) return;

    job.enabled = enabled;
    this.persistJob(job);
    const task = this.cronTasks.get(jobId);
    if (task) {
      if (enabled) task.start();
      else task.stop();
    }
  }

  /** List all jobs */
  listJobs(): CronJob[] {
    return [...this.jobs.values()];
  }

  /** Manually trigger a job */
  async triggerJob(jobId: string): Promise<void> {
    const job = this.jobs.get(jobId);
    if (!job) throw new Error(`Job not found: ${jobId}`);
    await this.executeJob(job);
  }

  /** Stop all cron jobs */
  stopAll(): void {
    for (const [, task] of this.cronTasks) {
      task.stop();
    }
    this.cronTasks.clear();
    console.log("[cron] All jobs stopped");
  }

  private scheduleCronTask(job: CronJob): void {
    const task = cron.schedule(job.schedule, async () => {
      if (!job.enabled) return;
      await this.executeJob(job);
    });
    this.cronTasks.set(job.jobId, task);
  }

  private async executeJob(job: CronJob): Promise<void> {
    console.log(`[cron] Triggering job "${job.name}"`);
    job.lastRunAt = Date.now();
    job.runCount++;
    this.persistJob(job);

    try {
      const task = this.registry.createTask({
        name: `[cron] ${job.taskTemplate.name}`,
        description: job.taskTemplate.description,
        sessionId: job.taskTemplate.sessionId,
        metadata: { cronJobId: job.jobId, cronTrigger: true },
      });

      await this.executor.executeTask(task.taskId);
    } catch (err) {
      console.error(
        `[cron] Job "${job.name}" failed:`,
        err instanceof Error ? err.message : err
      );
    }
  }

  close(): void {
    this.stopAll();
    this.db.close();
  }
}
