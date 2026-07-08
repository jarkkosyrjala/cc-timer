import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createJob, listJobs, updateJob } from "../src/state/jobStore.js";
import { getJobsFile } from "../src/state/paths.js";
import { JobRecord } from "../src/state/schema.js";

let tmpDir: string;

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "cc-timer-conc-"));
  process.env.CC_TIMER_HOME = tmpDir;
});

afterEach(async () => {
  delete process.env.CC_TIMER_HOME;
  await fs.rm(tmpDir, { recursive: true, force: true });
});

function fixture(id: string): JobRecord {
  return {
    id,
    status: "pending",
    createdAt: new Date().toISOString(),
    dueAt: new Date(Date.now() + 60_000).toISOString(),
    delaySeconds: 60,
    cwd: tmpDir,
    claudeBin: "claude",
    tasks: [`task-${id}`],
    schedulerToken: `tok-${id}`,
    logFile: path.join(tmpDir, "logs", `${id}.log`),
  };
}

describe("jobStore concurrency", () => {
  // Regression: workers whose jobs share a dispatch time all wake at once and
  // race to flip their own record to "dispatched". Before locking, the last
  // atomic rename clobbered every other update, stranding jobs at "pending".
  it("does not lose updates when many jobs are updated concurrently", async () => {
    const ids = Array.from({ length: 12 }, (_, i) => `ct_c${i}`);
    for (const id of ids) await createJob(fixture(id));

    await Promise.all(
      ids.map((id) =>
        updateJob(id, (j) => ({
          ...j,
          status: "dispatched",
          dispatchedAt: new Date().toISOString(),
        })),
      ),
    );

    const jobs = await listJobs();
    const stillPending = jobs.filter((j) => j.status === "pending");
    expect(stillPending).toEqual([]);
    expect(jobs.filter((j) => j.status === "dispatched")).toHaveLength(
      ids.length,
    );
  });

  it("does not lose jobs when many are created concurrently", async () => {
    const ids = Array.from({ length: 12 }, (_, i) => `ct_n${i}`);
    await Promise.all(ids.map((id) => createJob(fixture(id))));

    const jobs = await listJobs();
    expect(new Set(jobs.map((j) => j.id))).toEqual(new Set(ids));
  });

  it("removes the lock file after operations complete", async () => {
    await createJob(fixture("ct_lock1"));
    await updateJob("ct_lock1", (j) => ({ ...j, status: "dispatched" }));
    const dir = path.dirname(getJobsFile());
    const entries = await fs.readdir(dir);
    expect(entries.filter((e) => e.endsWith(".lock"))).toEqual([]);
  });
});
