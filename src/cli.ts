#!/usr/bin/env node
import { Command, CommanderError, Option } from "commander";
import { createRequire } from "node:module";
import { runCancel, runCancelAll } from "./commands/cancel.js";
import { runList } from "./commands/list.js";
import { runMove, runMoveAll } from "./commands/move.js";
import { runSchedule } from "./commands/schedule.js";
import { CcTimerError, formatCliError } from "./errors.js";
import { Label } from "./labels.js";

const require = createRequire(import.meta.url);
const packageJson = require("../package.json") as { version: string };

const SUBCOMMANDS = ["list", "cancel", "move"] as const;

function die(err: unknown): never {
  process.stderr.write(`${formatCliError(err)}\n`);
  process.exit(1);
}

/**
 * Route commander's own parse errors (unknown option, invalid argument, …)
 * through the same `[Error]` + prelude rendering as everything else, instead of
 * commander's lowercase `error: …` + usage dump. Help/version output has already
 * been printed at this point and carries exit code 0, so we exit cleanly.
 */
function handleParseError(err: unknown): never {
  if (err instanceof CommanderError) {
    if (err.exitCode === 0) process.exit(0);
    const message = err.message.replace(/^error:\s*/i, "");
    process.stderr.write(`${formatCliError(message)}\n`);
    process.exit(err.exitCode || 1);
  }
  die(err);
}

/** Levenshtein distance, used to spot mistyped subcommands. */
function editDistance(a: string, b: string): number {
  const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0];
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = prev[j];
      prev[j] =
        a[i - 1] === b[j - 1] ? diag : 1 + Math.min(prev[j], prev[j - 1], diag);
      diag = tmp;
    }
  }
  return prev[b.length];
}

/**
 * The default action owns `[items...]`, so a mistyped subcommand like `lst` is
 * parsed as a delay and fails with a confusing "Invalid delay". Detect a
 * near-miss against the real subcommands and suggest it instead.
 */
function suggestSubcommand(token: string): string | undefined {
  const word = token.toLowerCase();
  if (word.includes(" ")) return undefined;
  return SUBCOMMANDS.find((cmd) => editDistance(word, cmd) <= 2);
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
  // Set before adding subcommands so they inherit these settings and their
  // parse errors flow through handleParseError too.
  program.exitOverride();
  program.configureOutput({ writeErr: () => {} });
  // The default action shares option names with the subcommands (`--json`,
  // `--at`). Without positional parsing commander credits those flags to the
  // program wherever they appear, so `list --json` and `move --all --at 17:30`
  // silently fall back to the program's defaults. Positional parsing binds an
  // option to whichever command precedes it.
  program.enablePositionalOptions();
  program
    .name("cc-timer")
    .description(
      "Schedule Claude Code background agents after a delay or at a specific local time.",
    )
    .version(packageJson.version);

  // Default action: schedule new agents.
  program
    .argument(
      "[items...]",
      "Delay followed by tasks, or just tasks when using --at.",
    )
    .option(
      "--task <text>",
      "Add one task. Repeatable.",
      (val: string, prev: string[]) => {
        prev.push(val);
        return prev;
      },
      [] as string[],
    )
    .option("--file <path>", "Read tasks from a text file, one per line.")
    .option(
      "--at <time>",
      'Schedule at an exact local time, e.g. "17:30" or "2026-05-19 09:00".',
    )
    .option(
      "--dry-run",
      "Show the planned schedule without creating a job.",
      false,
    )
    .option(
      "--claude-bin <path-or-name>",
      "Override the claude executable. Default: claude.",
      "claude",
    )
    .option(
      "--cwd <path>",
      "Working directory for dispatched commands. Default: current dir.",
      process.cwd(),
    )
    .option("--log-file <path>", "Explicit log output file.")
    .option("--json", "Machine-readable JSON output.", false)
    .action(async (items: string[], options) => {
      try {
        const scheduleItems = items ?? [];
        if (!options.at && scheduleItems.length > 0) {
          const suggestion = suggestSubcommand(scheduleItems[0]);
          if (suggestion) {
            throw new CcTimerError(
              `${Label.Error} Unknown command "${scheduleItems[0]}". Did you mean "${suggestion}"?`,
            );
          }
        }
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
    .option("--verbose", "Show task text, PID, and dispatch details.", false)
    .option("--json", "Machine-readable JSON output.", false)
    .option("--all", "Include dispatched/canceled history.", false)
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
    .option("--all", "Cancel every pending job.", false)
    .option("--json", "Machine-readable JSON output.", false)
    .action(async (id: string | undefined, options) => {
      try {
        const all = Boolean(options.all);
        if (all && id) {
          throw new CcTimerError(
            `${Label.Error} Pass either an id or --all, not both.`,
          );
        }
        if (!all && !id) {
          throw new CcTimerError(
            `${Label.Error} Provide a job id or use --all to cancel every pending job.`,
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

  program
    .command("move [id] [delay]")
    .description(
      "Reschedule a pending job, or all pending jobs with --all, to a new time.",
    )
    .option("--all", "Move every pending job.", false)
    .option(
      "--at <time>",
      'Move to an exact local time, e.g. "17:30" or "2026-05-19 09:00".',
    )
    .option("--json", "Machine-readable JSON output.", false)
    .action(
      async (
        first: string | undefined,
        second: string | undefined,
        options,
      ) => {
        try {
          const all = Boolean(options.all);
          const json = Boolean(options.json);
          // With --all there is no id, so the single positional commander
          // parked in `[id]` is really the delay: `move --all 1h`.
          if (all) {
            if (second) {
              throw new CcTimerError(
                `${Label.Error} Pass either an id or --all, not both.`,
              );
            }
            const res = await runMoveAll({
              delay: first,
              at: options.at,
              json,
            });
            process.stdout.write(res.output + "\n");
            return;
          }
          if (!first) {
            throw new CcTimerError(
              `${Label.Error} Provide a job id or use --all to move every pending job.`,
            );
          }
          const res = await runMove({
            id: first,
            delay: second,
            at: options.at,
            json,
          });
          process.stdout.write(res.output + "\n");
        } catch (err) {
          die(err);
        }
      },
    );

  // Use Option marker for noisier `--task` defaults so commander treats it as an array.
  void Option;
  return program;
}

const { head, claudeArgs } = splitPassthrough(process.argv);
const program = buildProgram(claudeArgs);
program.parseAsync(head).catch(handleParseError);
