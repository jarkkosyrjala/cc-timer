import { promises as fs } from "node:fs";
import path from "node:path";
import { getAppDir, getJobsFile, getLogsDir } from "./paths.js";
import { JobRecord, JobsFile, JobsFileSchema } from "./schema.js";

async function ensureDirs(): Promise<void> {
  await fs.mkdir(getAppDir(), { recursive: true });
  await fs.mkdir(getLogsDir(), { recursive: true });
}

/** Max time to wait to acquire the jobs-file lock before giving up. */
const LOCK_TIMEOUT_MS = 10_000;
/** A held lock older than this is assumed abandoned (holder crashed). */
const LOCK_STALE_MS = 30_000;

function getLockFile(): string {
  return `${getJobsFile()}.lock`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means the process exists but is owned by someone else.
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

/**
 * Delete the lock file if the process that created it is gone or the lock is
 * older than {@link LOCK_STALE_MS}. Returns true when the caller should retry
 * acquiring the lock. Guards against reclaiming a lock that is only a few
 * microseconds old (a writer between open() and its metadata write) by
 * requiring an unparseable lock to also be stale by mtime.
 */
async function reclaimIfStale(lockFile: string): Promise<boolean> {
  let stat: import("node:fs").Stats;
  try {
    stat = await fs.stat(lockFile);
  } catch {
    return true; // Already gone — retry immediately.
  }
  try {
    const { pid, ts } = JSON.parse(await fs.readFile(lockFile, "utf8")) as {
      pid?: number;
      ts?: number;
    };
    const holderDead = typeof pid === "number" && !isPidAlive(pid);
    const expired = typeof ts === "number" && Date.now() - ts > LOCK_STALE_MS;
    if (holderDead || expired) {
      await fs.rm(lockFile, { force: true }).catch(() => {});
      return true;
    }
    return false;
  } catch {
    // Corrupt/partial lock: reclaim only once it is old enough that it cannot
    // be an in-flight acquisition.
    if (Date.now() - stat.mtimeMs > LOCK_STALE_MS) {
      await fs.rm(lockFile, { force: true }).catch(() => {});
      return true;
    }
    return false;
  }
}

/**
 * Serialize a read-modify-write against jobs.json across processes. Without
 * this, concurrent writers — e.g. several detached workers whose jobs share a
 * dispatch time — each read the file, mutate their own record, and race to
 * write it back; the last atomic rename wins and silently discards the other
 * updates, stranding already-dispatched jobs at "pending". The lock is a
 * best-effort advisory lockfile with stale-lock recovery, adequate for the
 * handful of local processes cc-timer coordinates.
 */
async function withLock<T>(fn: () => Promise<T>): Promise<T> {
  await ensureDirs();
  const lockFile = getLockFile();
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  for (;;) {
    try {
      const handle = await fs.open(lockFile, "wx");
      try {
        await handle.writeFile(
          JSON.stringify({ pid: process.pid, ts: Date.now() }),
          "utf8",
        );
      } finally {
        await handle.close();
      }
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "EEXIST") throw err;
      if (await reclaimIfStale(lockFile)) continue;
      if (Date.now() >= deadline) {
        throw new Error(
          `Timed out acquiring lock on ${lockFile}. If no cc-timer process is running, remove it manually.`,
        );
      }
      await sleep(20 + Math.floor(Math.random() * 30));
    }
  }
  try {
    return await fn();
  } finally {
    await fs.rm(lockFile, { force: true }).catch(() => {});
  }
}

async function readFile(): Promise<JobsFile> {
  const file = getJobsFile();
  try {
    const raw = await fs.readFile(file, "utf8");
    const parsed = JSON.parse(raw);
    return JobsFileSchema.parse(parsed);
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") {
      return { version: 1, jobs: [] };
    }
    throw err;
  }
}

async function atomicWrite(data: JobsFile): Promise<void> {
  await ensureDirs();
  const file = getJobsFile();
  const tmp = path.join(
    path.dirname(file),
    `.jobs.${process.pid}.${Date.now()}.tmp`,
  );
  const payload = JSON.stringify(data, null, 2);
  const handle = await fs.open(tmp, "w");
  try {
    await handle.writeFile(payload, "utf8");
    try {
      await handle.sync();
    } catch {
      /* sync best-effort */
    }
  } finally {
    await handle.close();
  }
  await fs.rename(tmp, file);
}

export async function listJobs(): Promise<JobRecord[]> {
  const f = await readFile();
  return f.jobs;
}

export async function getJob(id: string): Promise<JobRecord | undefined> {
  const jobs = await listJobs();
  return jobs.find((j) => j.id === id);
}

export async function createJob(job: JobRecord): Promise<void> {
  await withLock(async () => {
    const f = await readFile();
    if (f.jobs.some((j) => j.id === job.id)) {
      throw new Error(`Job ${job.id} already exists`);
    }
    f.jobs.push(job);
    await atomicWrite(f);
  });
}

export type JobUpdater = (job: JobRecord) => JobRecord;

export async function updateJob(
  id: string,
  updater: JobUpdater,
): Promise<JobRecord> {
  return withLock(async () => {
    const f = await readFile();
    const idx = f.jobs.findIndex((j) => j.id === id);
    if (idx === -1) {
      throw new Error(`Job ${id} not found`);
    }
    const next = updater({ ...f.jobs[idx] });
    f.jobs[idx] = next;
    await atomicWrite(f);
    return next;
  });
}

export async function listPending(): Promise<JobRecord[]> {
  const jobs = await listJobs();
  return jobs.filter((j) => j.status === "pending");
}
