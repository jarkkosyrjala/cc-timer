import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runList } from "../src/commands/list.js";
import { createJob } from "../src/state/jobStore.js";
import { stringWidth } from "../src/util/textWidth.js";

let tmpDir: string;

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "cc-timer-list-"));
  process.env.CC_TIMER_HOME = tmpDir;
});

afterEach(async () => {
  delete process.env.CC_TIMER_HOME;
  await fs.rm(tmpDir, { recursive: true, force: true });
});

describe("runList", () => {
  it("includes a message preview in the default table", async () => {
    await createJob({
      id: "ct_single",
      status: "pending",
      createdAt: "2026-05-18T12:00:00.000Z",
      dueAt: "2026-05-18T13:00:00.000Z",
      delaySeconds: 3600,
      cwd: tmpDir,
      claudeBin: "claude",
      tasks: ["Investigate the auth timeout regression"],
      schedulerToken: "token-single",
      logFile: path.join(tmpDir, "single.log"),
    });
    await createJob({
      id: "ct_multi",
      status: "pending",
      createdAt: "2026-05-18T12:05:00.000Z",
      dueAt: "2026-05-18T13:05:00.000Z",
      delaySeconds: 3900,
      cwd: tmpDir,
      claudeBin: "claude",
      tasks: ["Open the deploy logs", "Check retry metrics"],
      schedulerToken: "token-multi",
      logFile: path.join(tmpDir, "multi.log"),
    });

    const output = await runList({
      verbose: false,
      json: false,
      all: false,
      now: new Date("2026-05-18T12:00:00.000Z"),
    });

    expect(output).toContain("Message");
    expect(output).toContain("Investigate the auth timeout regression");
    expect(output).toContain("Open the deploy logs (+1 more)");
  });

  it("truncates long message previews in the default table", async () => {
    await createJob({
      id: "ct_long",
      status: "pending",
      createdAt: "2026-05-18T12:00:00.000Z",
      dueAt: "2026-05-18T13:00:00.000Z",
      delaySeconds: 3600,
      cwd: tmpDir,
      claudeBin: "claude",
      tasks: [
        "Trace the deeply nested failure path through the job scheduler and summarize each transition",
        "Capture the related stack traces for comparison",
      ],
      schedulerToken: "token-long",
      logFile: path.join(tmpDir, "long.log"),
    });

    const output = await runList({
      verbose: false,
      json: false,
      all: false,
      now: new Date("2026-05-18T12:00:00.000Z"),
    });

    expect(output).toContain("Trace the deeply nested failure path… (+1 more)");
  });

  it("aligns columns using display width for wide characters", async () => {
    await createJob({
      id: "ct_wide",
      status: "pending",
      createdAt: "2026-05-18T12:00:00.000Z",
      dueAt: "2026-05-18T13:00:00.000Z",
      delaySeconds: 3600,
      cwd: tmpDir,
      claudeBin: "claude",
      tasks: ["日本語のタスク"],
      schedulerToken: "token-wide",
      logFile: path.join(tmpDir, "wide.log"),
    });

    const output = await runList({
      verbose: false,
      json: false,
      all: false,
      now: new Date("2026-05-18T12:00:00.000Z"),
    });

    const lines = output.split("\n");
    // The "Status" column must start at the same *display* column on the header
    // and data rows (code-unit offsets differ because CJK glyphs are 2 wide).
    const headerCol = stringWidth(
      lines[0].slice(0, lines[0].indexOf("Status")),
    );
    const dataCol = stringWidth(lines[1].slice(0, lines[1].indexOf("pending")));
    expect(dataCol).toBe(headerCol);
  });

  it("collapses embedded newlines so a task stays on one row", async () => {
    await createJob({
      id: "ct_nl",
      status: "pending",
      createdAt: "2026-05-18T12:00:00.000Z",
      dueAt: "2026-05-18T13:00:00.000Z",
      delaySeconds: 3600,
      cwd: tmpDir,
      claudeBin: "claude",
      tasks: ["line one\nline two"],
      schedulerToken: "token-nl",
      logFile: path.join(tmpDir, "nl.log"),
    });

    const output = await runList({
      verbose: false,
      json: false,
      all: false,
      now: new Date("2026-05-18T12:00:00.000Z"),
    });

    expect(output).toContain("line one line two");
    // Exactly one data row (plus the header).
    expect(output.split("\n")).toHaveLength(2);
  });

  it("verbose view includes a Due in countdown", async () => {
    await createJob({
      id: "ct_v",
      status: "pending",
      createdAt: "2026-05-18T12:00:00.000Z",
      dueAt: "2026-05-18T13:00:00.000Z",
      delaySeconds: 3600,
      cwd: tmpDir,
      claudeBin: "claude",
      tasks: ["do the thing"],
      schedulerToken: "token-v",
      logFile: path.join(tmpDir, "v.log"),
    });

    const output = await runList({
      verbose: true,
      json: false,
      all: false,
      now: new Date("2026-05-18T12:00:00.000Z"),
    });

    expect(output).toContain("Due in: 1h");
  });

  it("keeps a first-task preview even with an enormous task count", async () => {
    const tasks = Array.from({ length: 1000 }, (_, i) => `task ${i}`);
    await createJob({
      id: "ct_many",
      status: "pending",
      createdAt: "2026-05-18T12:00:00.000Z",
      dueAt: "2026-05-18T13:00:00.000Z",
      delaySeconds: 3600,
      cwd: tmpDir,
      claudeBin: "claude",
      tasks,
      schedulerToken: "token-many",
      logFile: path.join(tmpDir, "many.log"),
    });

    const output = await runList({
      verbose: false,
      json: false,
      all: false,
      now: new Date("2026-05-18T12:00:00.000Z"),
    });

    expect(output).toContain("task 0");
    expect(output).toContain("(+999 more)");
  });

  it("labels the empty state consistently", async () => {
    const output = await runList({
      verbose: false,
      json: false,
      all: false,
      now: new Date("2026-05-18T12:00:00.000Z"),
    });
    expect(output).toBe("[Info] No pending jobs.");
  });
});
