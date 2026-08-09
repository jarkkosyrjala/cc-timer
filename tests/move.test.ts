import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runMove, runMoveAll } from "../src/commands/move.js";
import { createJob, getJob } from "../src/state/jobStore.js";
import { reconcileOrphans } from "../src/state/reconcile.js";
import { JobRecord } from "../src/state/schema.js";

let tmpDir: string;

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "cc-timer-move-"));
  process.env.CC_TIMER_HOME = tmpDir;
  // A worker that exits immediately is enough: these tests assert on the stored
  // record, never on a dispatch.
  const noopWorker = path.join(tmpDir, "noop-worker.cjs");
  await fs.writeFile(noopWorker, "// no-op worker\nprocess.exit(0);\n");
  process.env.CC_TIMER_WORKER = noopWorker;
});

afterEach(async () => {
  delete process.env.CC_TIMER_HOME;
  delete process.env.CC_TIMER_WORKER;
  await fs.rm(tmpDir, { recursive: true, force: true });
});

function fixture(overrides: Partial<JobRecord> = {}): JobRecord {
  return {
    id: "ct_x",
    status: "pending",
    createdAt: new Date().toISOString(),
    dueAt: new Date(Date.now() + 10_000).toISOString(),
    delaySeconds: 10,
    cwd: tmpDir,
    claudeBin: "claude",
    tasks: ["a"],
    schedulerToken: "tok",
    logFile: path.join(tmpDir, "logs", "ct_x.log"),
    ...overrides,
  };
}

describe("runMove", () => {
  it("rewrites dueAt/delaySeconds and rotates the scheduler token", async () => {
    await createJob(fixture());
    const before = await getJob("ct_x");

    const res = await runMove({ id: "ct_x", delay: "2h", json: false });
    expect(res.status).toBe("moved");

    const after = await getJob("ct_x");
    expect(after?.delaySeconds).toBe(7200);
    expect(new Date(after!.dueAt).getTime()).toBeGreaterThan(
      new Date(before!.dueAt).getTime(),
    );
    expect(after?.schedulerToken).not.toBe("tok");
    expect(after?.status).toBe("pending");
    expect(res.output).toMatch(
      /\[Success\] Moved job ct_x to run in 2 hours \(7,200 seconds\)\./,
    );
    expect(res.output).toMatch(/Dispatch time: .+ local time/);
  });

  it("keeps id, tasks, args, cwd, claudeBin, and logFile untouched", async () => {
    await createJob(
      fixture({
        tasks: ["one", "two"],
        claudeArgs: ["--model", "opus"],
        claudeBin: "/custom/claude",
      }),
    );

    const createdAt = (await getJob("ct_x"))!.createdAt;
    await runMove({ id: "ct_x", delay: "30m", json: false });

    const after = await getJob("ct_x");
    expect(after?.id).toBe("ct_x");
    expect(after?.tasks).toEqual(["one", "two"]);
    expect(after?.claudeArgs).toEqual(["--model", "opus"]);
    expect(after?.cwd).toBe(tmpDir);
    expect(after?.claudeBin).toBe("/custom/claude");
    expect(after?.logFile).toBe(path.join(tmpDir, "logs", "ct_x.log"));
    expect(after?.createdAt).toBe(createdAt);
  });

  it("starts a replacement worker and records its PID", async () => {
    await createJob(fixture({ schedulerPid: 999_999 }));
    const res = await runMove({ id: "ct_x", delay: "1h", json: false });
    expect(res.job?.schedulerPid).toBeGreaterThan(0);
    expect(res.job?.schedulerPid).not.toBe(999_999);
    expect((await getJob("ct_x"))?.schedulerPid).toBe(res.job?.schedulerPid);
  });

  it("moves to an absolute local time with --at", async () => {
    await createJob(fixture());
    const now = new Date(2026, 4, 18, 10, 0, 0);
    const res = await runMove({ id: "ct_x", at: "17:30", json: true, now });
    const parsed = JSON.parse(res.output);
    const due = new Date(parsed.dueAt);
    expect(due.getHours()).toBe(17);
    expect(due.getMinutes()).toBe(30);
    expect(due.getDate()).toBe(18);
    expect(parsed).toMatchObject({ id: "ct_x", status: "pending" });
  });

  it("rolls --at to tomorrow when the time already passed today", async () => {
    await createJob(fixture());
    const now = new Date(2026, 4, 18, 20, 0, 0);
    const res = await runMove({ id: "ct_x", at: "09:00", json: true, now });
    const due = new Date(JSON.parse(res.output).dueAt);
    expect(due.getDate()).toBe(19);
    expect(due.getHours()).toBe(9);
  });

  it("computes the new time from now, not from the old dueAt", async () => {
    const oldDue = new Date(Date.now() + 86_400_000);
    await createJob(
      fixture({ dueAt: oldDue.toISOString(), delaySeconds: 86400 }),
    );

    const beforeMove = Date.now();
    await runMove({ id: "ct_x", delay: "1h", json: false });

    const after = await getJob("ct_x");
    const newDue = new Date(after!.dueAt).getTime();
    // ~1h from now, not 25h (1h past the old dueAt).
    expect(newDue - beforeMove).toBeGreaterThanOrEqual(3_600_000 - 5_000);
    expect(newDue - beforeMove).toBeLessThan(3_600_000 + 5_000);
  });

  it("a move to an imminent time is not reaped as an orphan", async () => {
    await createJob(fixture());
    await runMove({ id: "ct_x", delay: "1s", json: false });
    const due = new Date((await getJob("ct_x"))!.dueAt).getTime();

    // Right after the move, and again just past the new dueAt but inside the
    // reconciler's grace window: the fresh worker owns this job either way.
    await reconcileOrphans(Date.now());
    expect((await getJob("ct_x"))?.status).toBe("pending");
    await reconcileOrphans(due + 3_000);
    expect((await getJob("ct_x"))?.status).toBe("pending");
  });

  it("errors for an unknown id", async () => {
    await expect(
      runMove({ id: "nope", delay: "1h", json: false }),
    ).rejects.toThrow(/Unknown job id/);
  });

  it("errors when both a delay and --at are given", async () => {
    await createJob(fixture());
    await expect(
      runMove({ id: "ct_x", delay: "1h", at: "17:30", json: false }),
    ).rejects.toThrow(/either a positional delay or --at/);
  });

  it("errors when neither a delay nor --at is given", async () => {
    await createJob(fixture());
    await expect(runMove({ id: "ct_x", json: false })).rejects.toThrow(
      /Missing delay/,
    );
  });

  it("rejects an invalid delay", async () => {
    await createJob(fixture());
    await expect(
      runMove({ id: "ct_x", delay: "soon", json: false }),
    ).rejects.toThrow(/Invalid delay/);
  });

  for (const status of ["dispatched", "canceled", "failed"] as const) {
    it(`no-ops on an already-${status} job`, async () => {
      await createJob(fixture({ status }));
      const before = await getJob("ct_x");

      const res = await runMove({ id: "ct_x", delay: "1h", json: false });
      expect(res.status).toBe(`already-${status}`);
      expect(res.output).toMatch(
        new RegExp(`already ${status}; nothing to move`),
      );

      const after = await getJob("ct_x");
      expect(after).toEqual(before);
    });
  }

  it("emits a JSON no-op for a terminal job", async () => {
    await createJob(fixture({ status: "dispatched" }));
    const res = await runMove({ id: "ct_x", delay: "1h", json: true });
    expect(JSON.parse(res.output)).toEqual({
      id: "ct_x",
      status: "dispatched",
      action: "noop",
    });
  });

  it("refuses to move a job its worker has claimed for dispatch", async () => {
    // `dispatchingAt` means agents are being launched right now: the record is
    // still "pending", but reporting a successful move would be a lie.
    await createJob(fixture({ dispatchingAt: new Date().toISOString() }));
    const before = await getJob("ct_x");

    const res = await runMove({ id: "ct_x", delay: "1h", json: false });
    expect(res.status).toBe("dispatching");
    expect(res.output).toMatch(/is dispatching right now; nothing to move/);
    expect(await getJob("ct_x")).toEqual(before);
  });

  it("leaves the job untouched when the replacement worker cannot start", async () => {
    // A log path whose parent is a regular file: `startWorker` cannot open it.
    const blocker = path.join(tmpDir, "blocker");
    await fs.writeFile(blocker, "not a directory");
    await createJob(fixture({ logFile: path.join(blocker, "ct_x.log") }));
    const before = await getJob("ct_x");

    await expect(
      runMove({ id: "ct_x", delay: "1h", json: false }),
    ).rejects.toThrow();

    // Still scheduled at its original time, with its original worker.
    expect(await getJob("ct_x")).toEqual(before);
  });
});

describe("runMoveAll", () => {
  it("moves every pending job to the same new dispatch time", async () => {
    await createJob(fixture({ id: "ct_1" }));
    await createJob(
      fixture({ id: "ct_2", logFile: path.join(tmpDir, "logs", "ct_2.log") }),
    );

    const res = await runMoveAll({ delay: "1h", json: false });
    expect(res.movedIds.sort()).toEqual(["ct_1", "ct_2"]);
    expect(res.failures).toEqual([]);
    expect(res.output).toMatch(
      /\[Success\] Moved 2 pending jobs\. New dispatch time: .+ local time/,
    );

    const a = await getJob("ct_1");
    const b = await getJob("ct_2");
    expect(a?.dueAt).toBe(b?.dueAt);
    expect(a?.delaySeconds).toBe(3600);
  });

  it("leaves non-pending jobs untouched", async () => {
    await createJob(fixture({ id: "ct_pending" }));
    await createJob(fixture({ id: "ct_dispatched", status: "dispatched" }));

    const before = await getJob("ct_dispatched");
    const res = await runMoveAll({ delay: "1h", json: false });

    expect(res.movedIds).toEqual(["ct_pending"]);
    expect(await getJob("ct_dispatched")).toEqual(before);
  });

  it("skips a job that is mid-dispatch", async () => {
    await createJob(fixture({ id: "ct_pending" }));
    await createJob(
      fixture({ id: "ct_busy", dispatchingAt: new Date().toISOString() }),
    );

    const before = await getJob("ct_busy");
    const res = await runMoveAll({ delay: "1h", json: false });

    expect(res.movedIds).toEqual(["ct_pending"]);
    expect(res.failures).toEqual([]);
    expect(await getJob("ct_busy")).toEqual(before);
  });

  it("uses singular wording for one job", async () => {
    await createJob(fixture({ id: "ct_1" }));
    const res = await runMoveAll({ delay: "1h", json: false });
    expect(res.output).toMatch(/Moved 1 pending job\./);
  });

  it("reports info when nothing is pending", async () => {
    const res = await runMoveAll({ delay: "1h", json: false });
    expect(res.movedIds).toEqual([]);
    expect(res.output).toMatch(/No pending jobs to move/);
  });

  it("validates the time source before touching any job", async () => {
    await createJob(fixture({ id: "ct_1" }));
    await expect(
      runMoveAll({ delay: "1h", at: "17:30", json: false }),
    ).rejects.toThrow(/either a positional delay or --at/);
    expect((await getJob("ct_1"))?.delaySeconds).toBe(10);
  });

  it("keeps moving the rest when one job fails", async () => {
    // Pointing one job's log dir at an existing *file* makes its respawn fail
    // without affecting the other job.
    const blocker = path.join(tmpDir, "blocker");
    await fs.writeFile(blocker, "not a directory");

    await createJob(fixture({ id: "ct_ok" }));
    await createJob(
      fixture({ id: "ct_bad", logFile: path.join(blocker, "ct_bad.log") }),
    );
    const badBefore = await getJob("ct_bad");

    const res = await runMoveAll({ delay: "1h", json: false });
    expect(res.movedIds).toEqual(["ct_ok"]);
    expect(res.failures).toHaveLength(1);
    expect(res.failures[0].id).toBe("ct_bad");
    expect(res.output).toMatch(/Moved 1 pending job\./);
    expect(res.output).toMatch(/1 job could not be moved:/);
    expect(res.output).toMatch(/- ct_bad: /);
    expect((await getJob("ct_ok"))?.delaySeconds).toBe(3600);
    // The failed job keeps its original schedule and worker.
    expect(await getJob("ct_bad")).toEqual(badBefore);
  });

  it("emits a JSON summary", async () => {
    await createJob(fixture({ id: "ct_1" }));
    const res = await runMoveAll({ delay: "1h", json: true });
    const parsed = JSON.parse(res.output);
    expect(parsed).toMatchObject({
      moved: 1,
      ids: ["ct_1"],
      delaySeconds: 3600,
      action: "moved",
    });
    expect(parsed.jobs[0]).toMatchObject({ id: "ct_1", status: "pending" });
  });
});
