import { nanoid } from "nanoid";
import { CcTimerError } from "../errors.js";
import { Label } from "../labels.js";
import {
  isProcessAlive,
  startWorker,
  terminateProcess,
} from "../scheduler/process.js";
import { getJob, listPending, updateJob } from "../state/jobStore.js";
import { JobRecord } from "../state/schema.js";
import { formatLocalTimestamp, formatRunIn } from "../time/formatDuration.js";
import { resolveDueTime } from "../time/resolveDueTime.js";

export interface MoveOptions {
  id: string;
  delay?: string;
  at?: string;
  json: boolean;
  now?: Date;
}

export interface MoveAllOptions {
  delay?: string;
  at?: string;
  json: boolean;
  now?: Date;
}

export interface MoveResult {
  output: string;
  status:
    | "moved"
    | "already-dispatched"
    | "already-canceled"
    | "already-failed";
  job?: JobRecord;
}

export interface MoveFailure {
  id: string;
  error: string;
}

export interface MoveAllResult {
  output: string;
  /** IDs of jobs actually rescheduled in this run. */
  movedIds: string[];
  /** Jobs that were pending but could not be moved (e.g. worker respawn error). */
  failures: MoveFailure[];
}

/** Terminal states share one phrasing: "Job <id> already <state>; nothing to move." */
const TERMINAL: Record<string, MoveResult["status"]> = {
  dispatched: "already-dispatched",
  canceled: "already-canceled",
  failed: "already-failed",
};

function terminalResult(job: JobRecord, json: boolean): MoveResult {
  const suffix =
    job.status === "dispatched"
      ? " Any created Claude agents must be managed separately."
      : "";
  return {
    output: json
      ? JSON.stringify(
          { id: job.id, status: job.status, action: "noop" },
          null,
          2,
        )
      : `${Label.Info} Job ${job.id} already ${job.status}; nothing to move.${suffix}`,
    status: TERMINAL[job.status],
  };
}

/**
 * Reschedule one pending job and hand it a fresh worker.
 *
 * The detached worker captures its sleep duration once at startup and never
 * re-reads `dueAt`, so rewriting the record alone would leave the old worker
 * firing at the old time. Rotating `schedulerToken` inside the same locked
 * update invalidates that worker (it re-validates the token before dispatch),
 * which makes the subsequent best-effort `terminateProcess` a cleanup rather
 * than the safety mechanism.
 *
 * Returns `null` when the job left "pending" between the caller's read and the
 * lock — the caller reports it as a no-op instead of moving a dispatched job.
 */
async function moveJob(
  job: JobRecord,
  dueAt: Date,
  delaySeconds: number,
): Promise<JobRecord | null> {
  const schedulerToken = nanoid(16);
  let previousPid: number | undefined;
  let moved = false;

  const updated = await updateJob(job.id, (j) => {
    // Re-check inside the lock: a worker may have dispatched, or `cancel` may
    // have canceled, since the caller read this record.
    if (j.status !== "pending") return j;
    previousPid = j.schedulerPid;
    moved = true;
    return {
      ...j,
      dueAt: dueAt.toISOString(),
      delaySeconds,
      schedulerToken,
      // Cleared so a racing `cancel` cannot signal the outgoing worker's PID
      // (possibly recycled by then); the incoming worker stamps its own.
      schedulerPid: undefined,
    };
  });
  if (!moved) return null;

  if (previousPid != null && isProcessAlive(previousPid)) {
    await terminateProcess(previousPid);
  }

  const { pid } = await startWorker({
    jobId: job.id,
    schedulerToken,
    logFile: updated.logFile,
  });
  // The new worker stamps its own PID too; writing it here removes the window
  // where `cancel` would find no PID to signal. Guarded by the token so a later
  // move's worker is never overwritten.
  await updateJob(job.id, (j) =>
    j.schedulerToken === schedulerToken ? { ...j, schedulerPid: pid } : j,
  );

  return { ...updated, schedulerPid: pid };
}

function buildMoveOutput(job: JobRecord, delaySeconds: number): string {
  return [
    `${Label.Success} Moved job ${job.id} ${formatRunIn(delaySeconds)}.`,
    `Dispatch time: ${formatLocalTimestamp(new Date(job.dueAt))} local time`,
  ].join("\n");
}

/** Reschedule a single pending job to a new dispatch time. */
export async function runMove(opts: MoveOptions): Promise<MoveResult> {
  const { dueAt, delaySeconds } = resolveDueTime({
    delay: opts.delay,
    at: opts.at,
    now: opts.now,
  });

  const job = await getJob(opts.id);
  if (!job) {
    throw new CcTimerError(`${Label.Error} Unknown job id "${opts.id}".`);
  }
  if (job.status in TERMINAL) {
    return terminalResult(job, opts.json);
  }

  const updated = await moveJob(job, dueAt, delaySeconds);
  if (!updated) {
    // Lost the race inside the lock: report the state it actually reached.
    const current = (await getJob(opts.id)) ?? job;
    return terminalResult(current, opts.json);
  }

  return {
    output: opts.json
      ? JSON.stringify(
          {
            id: updated.id,
            dueAt: updated.dueAt,
            delaySeconds: updated.delaySeconds,
            status: updated.status,
            schedulerPid: updated.schedulerPid,
            action: "moved",
          },
          null,
          2,
        )
      : buildMoveOutput(updated, delaySeconds),
    status: "moved",
    job: updated,
  };
}

/**
 * Reschedule every currently pending job to the same new dispatch time.
 * Non-pending jobs are skipped silently; one job failing to move does not abort
 * the rest.
 */
export async function runMoveAll(opts: MoveAllOptions): Promise<MoveAllResult> {
  const { dueAt, delaySeconds } = resolveDueTime({
    delay: opts.delay,
    at: opts.at,
    now: opts.now,
  });

  const pending = await listPending();
  if (pending.length === 0) {
    return {
      output: opts.json
        ? JSON.stringify({ moved: 0, ids: [], action: "noop" }, null, 2)
        : `${Label.Info} No pending jobs to move.`,
      movedIds: [],
      failures: [],
    };
  }

  const moved: JobRecord[] = [];
  const failures: MoveFailure[] = [];
  for (const job of pending) {
    try {
      const current = await getJob(job.id);
      if (!current || current.status !== "pending") continue;
      const updated = await moveJob(current, dueAt, delaySeconds);
      if (updated) moved.push(updated);
    } catch (err) {
      failures.push({
        id: job.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const movedIds = moved.map((j) => j.id);
  if (opts.json) {
    return {
      output: JSON.stringify(
        {
          moved: movedIds.length,
          ids: movedIds,
          dueAt: dueAt.toISOString(),
          delaySeconds,
          jobs: moved.map((j) => ({
            id: j.id,
            dueAt: j.dueAt,
            delaySeconds: j.delaySeconds,
            status: j.status,
            schedulerPid: j.schedulerPid,
          })),
          failures,
          action: movedIds.length > 0 ? "moved" : "noop",
        },
        null,
        2,
      ),
      movedIds,
      failures,
    };
  }

  const dueLocal = formatLocalTimestamp(dueAt);
  const lines: string[] = [];
  lines.push(
    movedIds.length > 0
      ? `${Label.Success} Moved ${movedIds.length} pending job${
          movedIds.length === 1 ? "" : "s"
        }. New dispatch time: ${dueLocal} local time`
      : `${Label.Info} No pending jobs were moved.`,
  );
  if (failures.length > 0) {
    lines.push(
      `${Label.Info} ${failures.length} job${
        failures.length === 1 ? "" : "s"
      } could not be moved:`,
    );
    for (const f of failures) lines.push(`- ${f.id}: ${f.error}`);
  }

  return { output: lines.join("\n"), movedIds, failures };
}
