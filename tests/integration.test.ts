import { spawnSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runCancel } from "../src/commands/cancel.js";
import { ERROR_PRELUDE_LINES } from "../src/errors.js";
import { runMove } from "../src/commands/move.js";
import { runSchedule } from "../src/commands/schedule.js";
import { getJob, listJobs, updateJob } from "../src/state/jobStore.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

let tmpDir: string;
let fakeClaude: string;
let recordFile: string;

async function waitUntil(
  cond: () => Promise<boolean>,
  timeoutMs = 10_000,
  intervalMs = 50,
): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await cond()) return true;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return false;
}

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "cc-timer-int-"));
  process.env.CC_TIMER_HOME = tmpDir;

  recordFile = path.join(tmpDir, "invocations.log");

  // Fake claude: writes its full argv to recordFile.
  fakeClaude = path.join(
    tmpDir,
    process.platform === "win32" ? "fake-claude.cmd" : "fake-claude",
  );
  if (process.platform === "win32") {
    await fs.writeFile(
      fakeClaude,
      `@echo off\r\necho %* >> "${recordFile}"\r\n`,
      "utf8",
    );
  } else {
    const script = `#!/usr/bin/env node
const fs = require('fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(recordFile)}, JSON.stringify(args) + '\\n');
process.exit(0);
`;
    await fs.writeFile(fakeClaude, script, "utf8");
    await fs.chmod(fakeClaude, 0o755);
  }

  // Point CC_TIMER_WORKER at the built worker if available, else compile on demand.
  // Easiest: build now (idempotent) so the integration test can spawn a real worker.
  spawnSync("npx", ["tsc"], {
    cwd: path.resolve(__dirname, ".."),
    stdio: "ignore",
  });
  process.env.CC_TIMER_WORKER = path.resolve(
    __dirname,
    "..",
    "dist",
    "scheduler",
    "worker.js",
  );
});

afterEach(async () => {
  delete process.env.CC_TIMER_HOME;
  delete process.env.CC_TIMER_WORKER;
  await fs.rm(tmpDir, { recursive: true, force: true });
});

describe("integration", () => {
  it("prefixes CLI failures with a random parody prelude", () => {
    const cliPath = path.resolve(__dirname, "..", "dist", "cli.js");
    const res = spawnSync("node", [cliPath], {
      cwd: path.resolve(__dirname, ".."),
      env: process.env,
      encoding: "utf8",
    });

    expect(res.status).toBe(1);
    expect(res.stderr).toContain(
      '[Error] Missing delay. Provide a delay like "45m" or use --at "17:30".',
    );
    expect(ERROR_PRELUDE_LINES.some((line) => res.stderr.includes(line))).toBe(
      true,
    );
  });

  it("suggests a subcommand for a near-miss like `lst`", () => {
    const cliPath = path.resolve(__dirname, "..", "dist", "cli.js");
    const res = spawnSync("node", [cliPath, "lst"], {
      cwd: path.resolve(__dirname, ".."),
      env: process.env,
      encoding: "utf8",
    });

    expect(res.status).toBe(1);
    expect(res.stderr).toContain(
      '[Error] Unknown command "lst". Did you mean "list"?',
    );
    expect(ERROR_PRELUDE_LINES.some((line) => res.stderr.includes(line))).toBe(
      true,
    );
  });

  it("routes commander parse errors through the unified error format", () => {
    const cliPath = path.resolve(__dirname, "..", "dist", "cli.js");
    const res = spawnSync("node", [cliPath, "list", "--bogus"], {
      cwd: path.resolve(__dirname, ".."),
      env: process.env,
      encoding: "utf8",
    });

    expect(res.status).toBe(1);
    expect(res.stderr).toContain("[Error]");
    expect(res.stderr).toMatch(/unknown option/i);
    // No lowercase `error:` prefix and no usage dump.
    expect(res.stderr).not.toMatch(/^error:/m);
    expect(res.stderr).not.toContain("Usage:");
    expect(ERROR_PRELUDE_LINES.some((line) => res.stderr.includes(line))).toBe(
      true,
    );
  });

  it("treats bare positionals as tasks when --at is used", () => {
    const cliPath = path.resolve(__dirname, "..", "dist", "cli.js");
    const res = spawnSync(
      "node",
      [
        cliPath,
        "--at",
        "3",
        "debug if this is the real life",
        "--dry-run",
        "--json",
      ],
      {
        cwd: path.resolve(__dirname, ".."),
        env: process.env,
        encoding: "utf8",
      },
    );

    expect(res.status).toBe(0);
    const parsed = JSON.parse(res.stdout);
    expect(parsed.dryRun).toBe(true);
    expect(parsed.tasks).toEqual(["debug if this is the real life"]);
    expect(parsed.delaySeconds).toBeGreaterThan(0);
  });

  it("gives subcommands their own --json instead of the program's", () => {
    // The program and its subcommands share option names; commander credits a
    // shared flag to the program unless positional option parsing is on.
    const cliPath = path.resolve(__dirname, "..", "dist", "cli.js");
    const res = spawnSync("node", [cliPath, "list", "--json"], {
      cwd: path.resolve(__dirname, ".."),
      env: process.env,
      encoding: "utf8",
    });

    expect(res.status).toBe(0);
    expect(JSON.parse(res.stdout)).toEqual([]);
  });

  it("routes `move --all --at` to the move subcommand's own --at", () => {
    const cliPath = path.resolve(__dirname, "..", "dist", "cli.js");
    const res = spawnSync(
      "node",
      [cliPath, "move", "--all", "--at", "17:30", "--json"],
      {
        cwd: path.resolve(__dirname, ".."),
        env: process.env,
        encoding: "utf8",
      },
    );

    // No pending jobs here — the point is that --at was seen, so this is a
    // clean no-op rather than "Missing delay".
    expect(res.status).toBe(0);
    expect(JSON.parse(res.stdout)).toMatchObject({ moved: 0, action: "noop" });
  });

  it("rejects `move --all <id> <delay>`", () => {
    const cliPath = path.resolve(__dirname, "..", "dist", "cli.js");
    const res = spawnSync("node", [cliPath, "move", "--all", "ct_x", "1h"], {
      cwd: path.resolve(__dirname, ".."),
      env: process.env,
      encoding: "utf8",
    });

    expect(res.status).toBe(1);
    expect(res.stderr).toContain(
      "[Error] Pass either an id or --all, not both.",
    );
  });

  it("dispatches tasks after a short delay (sequential, in order)", async () => {
    const res = await runSchedule({
      delay: "2s",
      positional: ["alpha", "beta"],
      taskFlags: [],
      dryRun: false,
      claudeBin: fakeClaude,
      cwd: tmpDir,
      json: true,
    });
    const id = JSON.parse(res.output).id as string;

    const done = await waitUntil(async () => {
      const job = await getJob(id);
      return Boolean(
        job && (job.status === "dispatched" || job.status === "failed"),
      );
    }, 15_000);
    expect(done).toBe(true);

    const job = await getJob(id);
    expect(job?.status).toBe("dispatched");

    const recorded = (await fs.readFile(recordFile, "utf8")).trim().split("\n");
    expect(recorded).toHaveLength(2);
    expect(JSON.parse(recorded[0])).toEqual(["--bg", "alpha"]);
    expect(JSON.parse(recorded[1])).toEqual(["--bg", "beta"]);
  }, 20_000);

  it("forwards passthrough claudeArgs to the spawned claude process", async () => {
    const res = await runSchedule({
      delay: "2s",
      positional: ["alpha"],
      taskFlags: [],
      claudeArgs: ["--model", "opus", "--verbose"],
      dryRun: false,
      claudeBin: fakeClaude,
      cwd: tmpDir,
      json: true,
    });
    const id = JSON.parse(res.output).id as string;

    const done = await waitUntil(async () => {
      const job = await getJob(id);
      return Boolean(
        job && (job.status === "dispatched" || job.status === "failed"),
      );
    }, 15_000);
    expect(done).toBe(true);

    const recorded = (await fs.readFile(recordFile, "utf8")).trim().split("\n");
    expect(recorded).toHaveLength(1);
    expect(JSON.parse(recorded[0])).toEqual([
      "--model",
      "opus",
      "--verbose",
      "--bg",
      "alpha",
    ]);
  }, 20_000);

  it("canceled job does not dispatch", async () => {
    const res = await runSchedule({
      delay: "3s",
      positional: ["should-not-run"],
      taskFlags: [],
      dryRun: false,
      claudeBin: fakeClaude,
      cwd: tmpDir,
      json: true,
    });
    const id = JSON.parse(res.output).id as string;

    // Give the worker a moment to stamp its PID, then cancel.
    await waitUntil(async () => {
      const job = await getJob(id);
      return Boolean(job && job.schedulerPid);
    }, 5_000);

    const cancelRes = await runCancel({ id, json: false });
    expect(cancelRes.status).toBe("canceled");

    // Wait past the dispatch time.
    await new Promise((r) => setTimeout(r, 4_000));

    const job = await getJob(id);
    expect(job?.status).toBe("canceled");

    // Fake claude should never have been invoked.
    const exists = await fs
      .stat(recordFile)
      .then(() => true)
      .catch(() => false);
    if (exists) {
      const content = await fs.readFile(recordFile, "utf8");
      expect(content.trim()).toBe("");
    }
  }, 15_000);

  it("moved job dispatches at the new time, not the old one", async () => {
    const res = await runSchedule({
      delay: "2s",
      positional: ["moved-task"],
      taskFlags: [],
      dryRun: false,
      claudeBin: fakeClaude,
      cwd: tmpDir,
      json: true,
    });
    const id = JSON.parse(res.output).id as string;

    // Let the original worker stamp its PID before moving it.
    await waitUntil(async () => {
      const job = await getJob(id);
      return Boolean(job && job.schedulerPid);
    }, 5_000);

    const moved = await runMove({ id, delay: "6s", json: false });
    expect(moved.status).toBe("moved");

    // Well past the original dispatch time: nothing should have run yet.
    await new Promise((r) => setTimeout(r, 4_000));
    const midway = await getJob(id);
    expect(midway?.status).toBe("pending");
    const ranEarly = await fs
      .readFile(recordFile, "utf8")
      .catch(() => "")
      .then((c) => c.trim());
    expect(ranEarly).toBe("");

    // …and it still dispatches, once, at the new time.
    const done = await waitUntil(async () => {
      const job = await getJob(id);
      return Boolean(
        job && (job.status === "dispatched" || job.status === "failed"),
      );
    }, 15_000);
    expect(done).toBe(true);
    expect((await getJob(id))?.status).toBe("dispatched");

    const recorded = (await fs.readFile(recordFile, "utf8")).trim().split("\n");
    expect(recorded).toHaveLength(1);
    expect(JSON.parse(recorded[0])).toEqual(["--bg", "moved-task"]);
  }, 30_000);

  it("a stale worker that survives a move does not dispatch", async () => {
    const res = await runSchedule({
      delay: "3s",
      positional: ["should-not-run"],
      taskFlags: [],
      dryRun: false,
      claudeBin: fakeClaude,
      cwd: tmpDir,
      json: true,
    });
    const id = JSON.parse(res.output).id as string;

    await waitUntil(async () => {
      const job = await getJob(id);
      return Boolean(job && job.schedulerPid);
    }, 5_000);

    // Reproduce a move whose SIGTERM never landed: rotate the token and push
    // dueAt out, but leave the original worker running and the job pending.
    await updateJob(id, (j) => ({
      ...j,
      schedulerToken: "rotated-by-move",
      dueAt: new Date(Date.now() + 60_000).toISOString(),
      delaySeconds: 60,
    }));

    // Wait past the original dispatch time. The surviving worker wakes up,
    // re-validates its token, and must exit without dispatching.
    await new Promise((r) => setTimeout(r, 5_000));

    expect((await getJob(id))?.status).toBe("pending");
    const content = await fs.readFile(recordFile, "utf8").catch(() => "");
    expect(content.trim()).toBe("");
  }, 20_000);

  it("dry run creates no job and invokes no fake claude", async () => {
    await runSchedule({
      delay: "1s",
      positional: ["nope"],
      taskFlags: [],
      dryRun: true,
      claudeBin: fakeClaude,
      cwd: tmpDir,
      json: false,
    });
    expect(await listJobs()).toEqual([]);
    const exists = await fs
      .stat(recordFile)
      .then(() => true)
      .catch(() => false);
    expect(exists).toBe(false);
  });
});
