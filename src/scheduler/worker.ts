/**
 * Detached worker entrypoint. Sleeps until a job's dueAt, then dispatches.
 * Invoked by `startWorker` as: node worker.js <jobId> <schedulerToken>
 */
import { dispatchJob } from "./dispatch.js";
import { formatWorkerError } from "../errors.js";
import { getJob, updateJob } from "../state/jobStore.js";

const MAX_TIMEOUT_MS = 2_147_000_000; // just under setTimeout's signed-32-bit cap

function sleepChunked(
  totalMs: number,
  shouldStop: () => Promise<boolean>,
): Promise<void> {
  return new Promise((resolve) => {
    let remaining = Math.max(0, totalMs);
    const tick = async () => {
      if (remaining <= 0) return resolve();
      if (await shouldStop()) return resolve();
      const slice = Math.min(remaining, MAX_TIMEOUT_MS, 60_000);
      remaining -= slice;
      setTimeout(tick, slice);
    };
    void tick();
  });
}

async function main(): Promise<void> {
  const [, , jobId, token] = process.argv;
  if (!jobId || !token) {
    process.stderr.write(
      `${formatWorkerError("worker: missing jobId or token")}\n`,
    );
    process.exit(2);
  }

  const initial = await getJob(jobId);
  if (!initial) {
    process.stderr.write(
      `${formatWorkerError(`worker: job ${jobId} not found`)}\n`,
    );
    process.exit(2);
  }
  if (initial.schedulerToken !== token) {
    process.stderr.write(
      `${formatWorkerError(`worker: token mismatch for ${jobId}`)}\n`,
    );
    process.exit(2);
  }

  // Stamp the PID into the job so cancel can find us. Guarded by the token so a
  // worker that outlived a `move` cannot overwrite its successor's PID.
  await updateJob(jobId, (j) =>
    j.schedulerToken === token ? { ...j, schedulerPid: process.pid } : j,
  );

  // `dueAt` is read once here and never again — a `move` therefore rotates the
  // token to retire this worker rather than expecting it to notice a new time.
  const dueMs = new Date(initial.dueAt).getTime() - Date.now();
  await sleepChunked(dueMs, async () => {
    const cur = await getJob(jobId);
    return !cur || cur.status !== "pending" || cur.schedulerToken !== token;
  });

  // Claim the job under the store lock: re-validate status *and* token, and
  // stamp `dispatchingAt` in the same atomic update. A bare check followed by a
  // dispatch would leave a window in which `move` rotates the token and reports
  // success while this worker is already launching agents at the old time —
  // `move` refuses to touch a claimed job instead. A worker retired by a move
  // (or whose SIGTERM never landed) fails the claim and exits without
  // dispatching, which is what prevents a double dispatch.
  let claimed = false;
  const current = await updateJob(jobId, (j) => {
    if (j.status !== "pending" || j.schedulerToken !== token) return j;
    claimed = true;
    return { ...j, dispatchingAt: new Date().toISOString() };
  }).catch(() => null);
  if (!current || !claimed) {
    process.exit(0);
  }

  try {
    const results = await dispatchJob(current);
    const errors = results.filter(
      (r) => r.error || (r.exitCode !== 0 && r.exitCode !== null),
    );
    await updateJob(jobId, (j) => ({
      ...j,
      status: errors.length ? "failed" : "dispatched",
      dispatchedAt: new Date().toISOString(),
      completedAt: new Date().toISOString(),
      error: errors.length
        ? errors
            .map(
              (e) =>
                e.error ??
                `exit ${e.exitCode}${e.signal ? ` signal ${e.signal}` : ""}`,
            )
            .join("; ")
        : undefined,
    }));
  } catch (err) {
    await updateJob(jobId, (j) => ({
      ...j,
      status: "failed",
      completedAt: new Date().toISOString(),
      error: err instanceof Error ? err.message : String(err),
    }));
    process.exit(1);
  }
}

main().catch((err) => {
  process.stderr.write(
    `${formatWorkerError(
      `worker: ${err instanceof Error ? err.message : String(err)}`,
    )}\n`,
  );
  process.exit(1);
});
