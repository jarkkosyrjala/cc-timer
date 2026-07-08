#!/usr/bin/env node
import { Command, Option } from "commander";
import { createRequire } from "node:module";
import { runCancel, runCancelAll } from "./commands/cancel.js";
import { runList } from "./commands/list.js";
import { runSchedule } from "./commands/schedule.js";
import { CcTimerError, formatCliError } from "./errors.js";

const require = createRequire(import.meta.url);
const packageJson = require("../package.json") as { version: string };

function die(err: unknown): never {
  process.stderr.write(`${formatCliError(err)}\n`);
  process.exit(1);
}

/**
 * Split argv at the first standalone `--` separator. Everything after is
 * collected as passthrough args for the underlying `claude` invocation.
 * Commander would otherwise consume `--` and stuff the tail into positional
 * args, which collides with our [tasks...] argument.
 */
function splitPassthrough(argv: string[]): {
  head: string[];
  claudeArgs: string[];
} {
  const idx = argv.indexOf("--");
  if (idx === -1) return { head: argv, claudeArgs: [] };
  return { head: argv.slice(0, idx), claudeArgs: argv.slice(idx + 1) };
}

function buildProgram(claudeArgs: string[]): Command {
  const program = new Command();
  program
    .name("cc-timer")
    .description(
      "Schedule Claude Code background agents after a delay or at a specific time.",
    )
    .version(packageJson.version)
    .showHelpAfterError();

  // Default action: schedule new agents.
  program
    .argument(
      "[items...]",
      "Delay followed by tasks, or just tasks when using --at",
    )
    .option(
      "--task <text>",
      "Add one task (repeatable)",
      (val: string, prev: string[]) => {
        prev.push(val);
        return prev;
      },
      [] as string[],
    )
    .option("--file <path>", "Read tasks from a text file")
    .option(
      "--at <time>",
      'Schedule at an exact local time, e.g. "17:30" or "2026-05-19 09:00"',
    )
    .option(
      "--dry-run",
      "Show the planned schedule without creating a job",
      false,
    )
    .option(
      "--claude-bin <path-or-name>",
      "Claude CLI executable name or path",
      "claude",
    )
    .option(
      "--cwd <path>",
      "Working directory for dispatched commands",
      process.cwd(),
    )
    .option("--log-file <path>", "Explicit log output file")
    .option("--json", "Machine-readable JSON output", false)
    .action(async (items: string[], options) => {
      try {
        const scheduleItems = items ?? [];
        const delay = options.at ? undefined : scheduleItems[0];
        const positional = options.at ? scheduleItems : scheduleItems.slice(1);
        const res = await runSchedule({
          delay,
          at: options.at,
          positional,
          taskFlags: options.task ?? [],
          file: options.file,
          dryRun: Boolean(options.dryRun),
          claudeBin: options.claudeBin,
          claudeArgs,
          cwd: options.cwd,
          logFile: options.logFile,
          json: Boolean(options.json),
        });
        process.stdout.write(res.output + "\n");
      } catch (err) {
        die(err);
      }
    });

  program
    .command("list")
    .description("List pending jobs.")
    .option("--verbose", "Show task text, PID, and dispatch details", false)
    .option("--json", "Machine-readable JSON output", false)
    .option("--all", "Include dispatched/canceled history", false)
    .action(async (options) => {
      try {
        const out = await runList({
          verbose: Boolean(options.verbose),
          json: Boolean(options.json),
          all: Boolean(options.all),
        });
        process.stdout.write(out + "\n");
      } catch (err) {
        die(err);
      }
    });

  program
    .command("cancel [id]")
    .description("Cancel a pending job, or all pending jobs with --all.")
    .option("--all", "Cancel every pending job", false)
    .option("--json", "Machine-readable JSON output", false)
    .action(async (id: string | undefined, options) => {
      try {
        const all = Boolean(options.all);
        if (all && id) {
          throw new CcTimerError(
            "[Error] Pass either an id or --all, not both.",
          );
        }
        if (!all && !id) {
          throw new CcTimerError(
            "[Error] Provide a job id or use --all to cancel every pending job.",
          );
        }
        const res = all
          ? await runCancelAll({ json: Boolean(options.json) })
          : await runCancel({ id: id!, json: Boolean(options.json) });
        process.stdout.write(res.output + "\n");
      } catch (err) {
        die(err);
      }
    });

  // Use Option marker for noisier `--task` defaults so commander treats it as an array.
  void Option;
  return program;
}

const { head, claudeArgs } = splitPassthrough(process.argv);
const program = buildProgram(claudeArgs);
program.parseAsync(head).catch(die);
