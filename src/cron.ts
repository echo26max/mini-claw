import cron from "node-cron";
import { Database } from "bun:sqlite";
import { v4 as uuid } from "uuid";

export interface CronJob {
  jobId: string;
  name: string;
  schedule: string;
  taskTemplate: { name: string; description: string; sessionId?: string };
  enabled: boolean;
  lastRunAt?: number;
  runCount: number;
  createdAt: number;
}

export interface CronExecutor {
  createAndExecuteTask(template: CronJob["taskTemplate"], cronJobId: string): Promise<void>;
}

export class CronScheduler {
  private jobs = new Map<string, CronJob>();
  private cronTasks = new Map<string, cron.ScheduledTask>();
  private db: Database;
  private executor: CronExecutor;

  constructor(dbPath: string, executor: CronExecutor) {
    this.executor = executor;
    this.db = new Database(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL");
    this.db.exec(
      `CREATE TABLE IF NOT EXISTS cron_jobs (
        job_id TEXT PRIMARY KEY, name TEXT NOT NULL, schedule TEXT NOT NULL,
        task_template TEXT NOT NULL DEFAULT '{}', enabled INTEGER NOT NULL DEFAULT 1,
        last_run_at INTEGER, run_count INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL)`
    );
    this.loadFromDisk();
  }

  private loadFromDisk(): void {
    for (const row of this.db.prepare("SELECT * FROM cron_jobs").all() as any[]) {
      const job: CronJob = {
        jobId: row.job_id, name: row.name, schedule: row.schedule,
        taskTemplate: JSON.parse(row.task_template), enabled: row.enabled === 1,
        lastRunAt: row.last_run_at ?? undefined, runCount: row.run_count, createdAt: row.created_at,
      };
      this.jobs.set(job.jobId, job);
      if (job.enabled) this.scheduleCronTask(job);
    }
  }

  private persistJob(job: CronJob): void {
    this.db.prepare(
      `INSERT OR REPLACE INTO cron_jobs (job_id,name,schedule,task_template,enabled,last_run_at,run_count,created_at)
       VALUES (?,?,?,?,?,?,?,?)`
    ).run(job.jobId, job.name, job.schedule, JSON.stringify(job.taskTemplate),
      job.enabled ? 1 : 0, job.lastRunAt ?? null, job.runCount, job.createdAt);
  }

  addJob(name: string, schedule: string, taskTemplate: CronJob["taskTemplate"]): CronJob {
    if (!cron.validate(schedule)) throw new Error(`Invalid cron expression: ${schedule}`);
    const job: CronJob = { jobId: uuid(), name, schedule, taskTemplate, enabled: true, runCount: 0, createdAt: Date.now() };
    this.jobs.set(job.jobId, job);
    this.persistJob(job);
    this.scheduleCronTask(job);
    return job;
  }

  removeJob(jobId: string): void {
    this.cronTasks.get(jobId)?.stop();
    this.cronTasks.delete(jobId);
    this.jobs.delete(jobId);
    this.db.prepare("DELETE FROM cron_jobs WHERE job_id = ?").run(jobId);
  }

  setEnabled(jobId: string, enabled: boolean): void {
    const job = this.jobs.get(jobId);
    if (!job) return;
    job.enabled = enabled;
    this.persistJob(job);
    const task = this.cronTasks.get(jobId);
    if (task) { if (enabled) task.start(); else task.stop(); }
  }

  listJobs(): CronJob[] { return [...this.jobs.values()]; }

  async triggerJob(jobId: string): Promise<void> {
    const job = this.jobs.get(jobId);
    if (!job) throw new Error(`Job not found: ${jobId}`);
    await this.executeJob(job);
  }

  stopAll(): void {
    for (const [, t] of this.cronTasks) t.stop();
    this.cronTasks.clear();
  }

  private scheduleCronTask(job: CronJob): void {
    const task = cron.schedule(job.schedule, async () => {
      if (!job.enabled) return;
      await this.executeJob(job);
    });
    this.cronTasks.set(job.jobId, task);
  }

  private async executeJob(job: CronJob): Promise<void> {
    job.lastRunAt = Date.now();
    job.runCount++;
    this.persistJob(job);
    await this.executor.createAndExecuteTask(job.taskTemplate, job.jobId);
  }

  close(): void { this.stopAll(); this.db.close(); }
}
