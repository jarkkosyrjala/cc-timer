import { promises as fs } from "node:fs";
import { isProcessAlive } from "../scheduler/process.js";
import { listJobs, updateJob } from "./jobStore.js";
import { JobRecord } from "./schema.js";

/**
 * A pending job counts as orphaned only once it is this far past its due time.
 * The grace window avoids racing a worker that is starting up (stamping its
 * PID) or mid-dispatch when the clock is only just past dueAt.
 */
const ORPHAN_GRACE_MS = 5_000;

const DISPATCH_MARKER = /--- dispatch (\S+) job=/g;

/** Timestamp of the last `--- dispatch <ts> job=... ---` marker, or null. */
async function lastDispatchTimestamp(logFile: string): Promise<string | null> {
  try {
    const txt = await fs.readFile(logFile, "utf8");
    let last: string | null = null;
    for (const m of txt.matchAll(DISPATCH_MARKER)) last = m[1];
    return last;
  } catch {
    return null;
  }
}

/**
 * A pending job whose worker is gone and whose due time has passed will never
 * progress on its own. The worker stamps its PID before sleeping, so a past-due
 * pending job with a *live* PID is a worker still running or dispatching and is
 * left untouched.
 */
function isOrphaned(job: JobRecord, now: number): boolean {
  if (job.status !== "pending") return false;
  const due = new Date(job.dueAt).getTime();
  if (Number.isNaN(due) || due > now - ORPHAN_GRACE_MS) return false;
  if (job.schedulerPid != null && isProcessAlive(job.schedulerPid))
    return false;
  return true;
}

export interface ReconcileResult {
  /** Ids that had a dispatch marker and were healed to "dispatched". */
  recovered: string[];
  /** Ids with no dispatch marker, marked "failed" (worker died pre-dispatch). */
  failed: string[];
}

/**
 * Heal jobs stranded at "pending" by a worker that exited before writing its
 * final status (machine sleep/reboot, crash, SIGKILL, or an update lost to the
 * pre-#1 write race). If the job's log shows a dispatch marker the agent was
 * launched, so the job is marked "dispatched"; otherwise the worker died before
 * dispatching and the job is marked "failed".
 *
 * Best-effort: any error is swallowed so callers (e.g. `list`) never fail
 * because of reconciliation. The status re-check inside the locked update keeps
 * it idempotent and safe against concurrent reconcilers.
 */
export async function reconcileOrphans(
  now: number = Date.now(),
): Promise<ReconcileResult> {
  const result: ReconcileResult = { recovered: [], failed: [] };
  let jobs: JobRecord[];
  try {
    jobs = await listJobs();
  } catch {
    return result;
  }

  for (const job of jobs) {
    if (!isOrphaned(job, now)) continue;
    const dispatchedAt = await lastDispatchTimestamp(job.logFile);
    try {
      if (dispatchedAt) {
        await updateJob(job.id, (j) =>
          j.status === "pending"
            ? {
                ...j,
                status: "dispatched",
                dispatchedAt,
                completedAt: dispatchedAt,
                error:
                  "recovered: dispatch was logged but the worker exited before writing status",
              }
            : j,
        );
        result.recovered.push(job.id);
      } else {
        await updateJob(job.id, (j) =>
          j.status === "pending"
            ? {
                ...j,
                status: "failed",
                completedAt: new Date(now).toISOString(),
                error:
                  "orphaned: scheduler worker exited before dispatching; agent was never launched",
              }
            : j,
        );
        result.failed.push(job.id);
      }
    } catch {
      // Best-effort: leave this job as-is and continue.
    }
  }
  return result;
}
