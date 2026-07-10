import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runList } from "../src/commands/list.js";
import { createJob, getJob } from "../src/state/jobStore.js";
import { reconcileOrphans } from "../src/state/reconcile.js";
import { JobRecord } from "../src/state/schema.js";

let tmpDir: string;

// A PID that is virtually certain not to exist, so isProcessAlive() is false.
const DEAD_PID = 2_147_483_646;

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "cc-timer-recon-"));
  process.env.CC_TIMER_HOME = tmpDir;
  await fs.mkdir(path.join(tmpDir, "logs"), { recursive: true });
});

afterEach(async () => {
  delete process.env.CC_TIMER_HOME;
  await fs.rm(tmpDir, { recursive: true, force: true });
});

function fixture(overrides: Partial<JobRecord> = {}): JobRecord {
  const id = overrides.id ?? "ct_r1";
  return {
    id,
    status: "pending",
    createdAt: new Date(Date.now() - 3_600_000).toISOString(),
    dueAt: new Date(Date.now() - 600_000).toISOString(), // 10 min past due
    delaySeconds: 60,
    cwd: tmpDir,
    claudeBin: "claude",
    tasks: [`task-${id}`],
    schedulerToken: `tok-${id}`,
    logFile: path.join(tmpDir, "logs", `${id}.log`),
    ...overrides,
  };
}

async function writeLog(job: JobRecord, contents: string): Promise<void> {
  await fs.writeFile(job.logFile, contents, "utf8");
}

describe("reconcileOrphans", () => {
  it("marks a past-due pending job dispatched when its log shows a dispatch marker", async () => {
    const job = fixture({ id: "ct_disp", schedulerPid: DEAD_PID });
    await createJob(job);
    await writeLog(
      job,
      "\n--- dispatch 2026-07-08T02:41:18.432Z job=ct_disp ---\nbackgrounded · f2855477\n",
    );

    const res = await reconcileOrphans();
    expect(res.recovered).toContain("ct_disp");

    const healed = await getJob("ct_disp");
    expect(healed?.status).toBe("dispatched");
    expect(healed?.dispatchedAt).toBe("2026-07-08T02:41:18.432Z");
  });

  it("marks a past-due pending job failed when there is no dispatch marker", async () => {
    const job = fixture({ id: "ct_nolog", schedulerPid: DEAD_PID });
    await createJob(job); // no log file written

    const res = await reconcileOrphans();
    expect(res.failed).toContain("ct_nolog");

    const healed = await getJob("ct_nolog");
    expect(healed?.status).toBe("failed");
    expect(healed?.error).toMatch(/never launched/);
  });

  it("leaves a past-due pending job alone while its worker PID is still alive", async () => {
    const job = fixture({ id: "ct_alive", schedulerPid: process.pid });
    await createJob(job);
    await writeLog(
      job,
      "--- dispatch 2026-07-08T00:00:00.000Z job=ct_alive ---",
    );

    await reconcileOrphans();
    expect((await getJob("ct_alive"))?.status).toBe("pending");
  });

  it("leaves a not-yet-due pending job alone", async () => {
    const job = fixture({
      id: "ct_future",
      schedulerPid: DEAD_PID,
      dueAt: new Date(Date.now() + 600_000).toISOString(),
    });
    await createJob(job);

    await reconcileOrphans();
    expect((await getJob("ct_future"))?.status).toBe("pending");
  });

  it("respects the grace window just past due", async () => {
    const job = fixture({
      id: "ct_grace",
      schedulerPid: DEAD_PID,
      dueAt: new Date(Date.now() - 1_000).toISOString(), // 1s past due, within grace
    });
    await createJob(job);

    await reconcileOrphans();
    expect((await getJob("ct_grace"))?.status).toBe("pending");
  });

  it("does not touch already-terminal jobs", async () => {
    const done = fixture({
      id: "ct_done",
      status: "dispatched",
      schedulerPid: DEAD_PID,
    });
    await createJob(done);
    await reconcileOrphans();
    expect((await getJob("ct_done"))?.status).toBe("dispatched");
  });

  it("is idempotent", async () => {
    const job = fixture({ id: "ct_idem", schedulerPid: DEAD_PID });
    await createJob(job);
    await writeLog(
      job,
      "--- dispatch 2026-07-08T02:41:18.432Z job=ct_idem ---",
    );

    const first = await reconcileOrphans();
    const second = await reconcileOrphans();
    expect(first.recovered).toContain("ct_idem");
    expect(second.recovered).not.toContain("ct_idem");
    expect((await getJob("ct_idem"))?.status).toBe("dispatched");
  });

  it("runList heals orphans so they drop out of the default pending view", async () => {
    const orphan = fixture({ id: "ct_lorphan", schedulerPid: DEAD_PID });
    await createJob(orphan);
    await writeLog(
      orphan,
      "--- dispatch 2026-07-08T02:41:18.432Z job=ct_lorphan ---",
    );

    const out = await runList({ verbose: false, json: false, all: false });
    expect(out).toBe("[Info] No pending jobs.");
    expect((await getJob("ct_lorphan"))?.status).toBe("dispatched");
  });
});
