import { CcTimerError } from "../errors.js";
import { isProcessAlive, terminateProcess } from "../scheduler/process.js";
import { getJob, listPending, updateJob } from "../state/jobStore.js";
import { JobRecord } from "../state/schema.js";
import { Label } from "../labels.js";

export interface CancelOptions {
  id: string;
  json: boolean;
}

export interface CancelResult {
  output: string;
  status:
    | "canceled"
    | "already-dispatched"
    | "already-canceled"
    | "already-failed";
}

export interface CancelAllOptions {
  json: boolean;
}

export interface CancelAllResult {
  output: string;
  /** IDs of jobs transitioned from pending to canceled in this run. */
  canceledIds: string[];
}

/**
 * Mark a single job canceled and, if its worker is still alive, terminate it.
 * Marking state before termination means a wake-up racing the cancel still
 * observes the canceled state and skips dispatch.
 */
async function cancelJob(job: JobRecord): Promise<void> {
  const updated = await updateJob(job.id, (j) => ({
    ...j,
    status: "canceled",
    completedAt: new Date().toISOString(),
  }));
  if (updated.schedulerPid && isProcessAlive(updated.schedulerPid)) {
    await terminateProcess(updated.schedulerPid);
  }
}

export async function runCancel(opts: CancelOptions): Promise<CancelResult> {
  const job = await getJob(opts.id);
  if (!job) {
    throw new CcTimerError(`${Label.Error} Unknown job id "${opts.id}".`);
  }

  // Terminal states share one structurally parallel phrasing:
  // "Job <id> already <state>; nothing to cancel."
  const terminal: Record<string, CancelResult["status"]> = {
    dispatched: "already-dispatched",
    canceled: "already-canceled",
    failed: "already-failed",
  };
  if (job.status in terminal) {
    const suffix =
      job.status === "dispatched"
        ? " Any created Claude agents must be managed separately."
        : "";
    const msg = `${Label.Info} Job ${job.id} already ${job.status}; nothing to cancel.${suffix}`;
    return {
      output: opts.json
        ? JSON.stringify(
            { id: job.id, status: job.status, action: "noop" },
            null,
            2,
          )
        : msg,
      status: terminal[job.status],
    };
  }

  // Mark canceled before attempting termination so a racing wake-up sees the new state.
  await cancelJob(job);

  const msg = `${Label.Success} Canceled job ${job.id}.`;
  return {
    output: opts.json
      ? JSON.stringify(
          { id: job.id, status: "canceled", action: "canceled" },
          null,
          2,
        )
      : msg,
    status: "canceled",
  };
}

/** Cancel every currently pending job. */
export async function runCancelAll(
  opts: CancelAllOptions,
): Promise<CancelAllResult> {
  const pending = await listPending();

  if (pending.length === 0) {
    return {
      output: opts.json
        ? JSON.stringify({ canceled: 0, ids: [], action: "noop" }, null, 2)
        : `${Label.Info} No pending jobs to cancel.`,
      canceledIds: [],
    };
  }

  const canceledIds: string[] = [];
  for (const job of pending) {
    // Re-check status: another process may have dispatched/canceled this job
    // between listPending and now.
    const current = await getJob(job.id);
    if (!current || current.status !== "pending") continue;
    await cancelJob(current);
    canceledIds.push(current.id);
  }

  const msg = `[Success] Canceled ${canceledIds.length} pending job${
    canceledIds.length === 1 ? "" : "s"
  }.`;
  return {
    output: opts.json
      ? JSON.stringify(
          {
            canceled: canceledIds.length,
            ids: canceledIds,
            action: "canceled",
          },
          null,
          2,
        )
      : msg,
    canceledIds,
  };
}
