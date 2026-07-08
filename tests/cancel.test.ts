import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runCancel, runCancelAll } from "../src/commands/cancel.js";
import { createJob, getJob, updateJob } from "../src/state/jobStore.js";
import { JobRecord } from "../src/state/schema.js";

let tmpDir: string;

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "cc-timer-cancel-"));
  process.env.CC_TIMER_HOME = tmpDir;
});

afterEach(async () => {
  delete process.env.CC_TIMER_HOME;
  await fs.rm(tmpDir, { recursive: true, force: true });
});

function fixture(overrides: Partial<JobRecord> = {}): JobRecord {
  return {
    id: "ct_x",
    kind: "new-agent",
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

describe("runCancel", () => {
  it("cancels a pending job", async () => {
    await createJob(fixture());
    const res = await runCancel({ id: "ct_x", json: false });
    expect(res.status).toBe("canceled");
    expect((await getJob("ct_x"))?.status).toBe("canceled");
  });

  it("reports info for already-dispatched job", async () => {
    await createJob(fixture());
    await updateJob("ct_x", (j) => ({ ...j, status: "dispatched" }));
    const res = await runCancel({ id: "ct_x", json: false });
    expect(res.status).toBe("already-dispatched");
    expect(res.output).toMatch(/already dispatched/);
  });

  it("reports info for already-canceled job", async () => {
    await createJob(fixture({ status: "canceled" }));
    const res = await runCancel({ id: "ct_x", json: false });
    expect(res.status).toBe("already-canceled");
  });

  it("errors for unknown id", async () => {
    await expect(runCancel({ id: "nope", json: false })).rejects.toThrow(
      /Unknown job id/,
    );
  });
});

describe("runCancelAll", () => {
  it("cancels every pending job", async () => {
    await createJob(fixture({ id: "ct_1" }));
    await createJob(fixture({ id: "ct_2" }));
    const res = await runCancelAll({ json: false });
    expect(res.canceledIds.sort()).toEqual(["ct_1", "ct_2"]);
    expect(res.output).toMatch(/Canceled 2 pending jobs/);
    expect((await getJob("ct_1"))?.status).toBe("canceled");
    expect((await getJob("ct_2"))?.status).toBe("canceled");
  });

  it("leaves non-pending jobs untouched", async () => {
    await createJob(fixture({ id: "ct_pending" }));
    await createJob(fixture({ id: "ct_dispatched", status: "dispatched" }));
    const res = await runCancelAll({ json: false });
    expect(res.canceledIds).toEqual(["ct_pending"]);
    expect((await getJob("ct_dispatched"))?.status).toBe("dispatched");
  });

  it("uses singular wording for one job", async () => {
    await createJob(fixture({ id: "ct_1" }));
    const res = await runCancelAll({ json: false });
    expect(res.output).toMatch(/Canceled 1 pending job\./);
  });

  it("reports info when nothing is pending", async () => {
    const res = await runCancelAll({ json: false });
    expect(res.canceledIds).toEqual([]);
    expect(res.output).toMatch(/No pending jobs to cancel/);
  });

  it("emits JSON summary", async () => {
    await createJob(fixture({ id: "ct_1" }));
    const res = await runCancelAll({ json: true });
    const parsed = JSON.parse(res.output);
    expect(parsed).toMatchObject({ canceled: 1, ids: ["ct_1"] });
  });
});
