import { listJobs } from "../state/jobStore.js";
import { reconcileOrphans } from "../state/reconcile.js";
import {
  formatDurationShort,
  formatLocalTimestamp,
} from "../time/formatDuration.js";
import {
  padWidth,
  sanitizeCell,
  stringWidth,
  truncateWidth,
} from "../util/textWidth.js";
import { Label } from "../labels.js";

export interface ListOptions {
  verbose: boolean;
  json: boolean;
  all: boolean;
  now?: Date;
}

const MESSAGE_PREVIEW_MAX = 48;
// Always keep at least this many columns for the first task so a huge task
// count can't collapse the preview to a bare ellipsis.
const MESSAGE_PREVIEW_MIN = 8;

function formatMessagePreview(tasks: string[]): string {
  const [firstTask = "", ...rest] = tasks;
  if (!firstTask) return "";

  const suffix = rest.length > 0 ? ` (+${rest.length} more)` : "";
  const budget = Math.max(
    MESSAGE_PREVIEW_MIN,
    MESSAGE_PREVIEW_MAX - stringWidth(suffix),
  );
  return `${truncateWidth(sanitizeCell(firstTask), budget)}${suffix}`;
}

function dueIn(dueAt: string, now: number): string {
  const dueInSec = Math.round((new Date(dueAt).getTime() - now) / 1000);
  return dueInSec > 0 ? formatDurationShort(dueInSec) : "now";
}

export async function runList(opts: ListOptions): Promise<string> {
  const now = (opts.now ?? new Date()).getTime();
  // Heal jobs stranded at "pending" by a worker that died before writing its
  // final status, so they stop showing as pending forever.
  await reconcileOrphans(now);
  const all = await listJobs();
  const filtered = opts.all ? all : all.filter((j) => j.status === "pending");

  if (opts.json) {
    return JSON.stringify(
      filtered.map((j) => ({
        id: j.id,
        status: j.status,
        dueAt: j.dueAt,
        dueInSeconds: Math.max(
          0,
          Math.round((new Date(j.dueAt).getTime() - now) / 1000),
        ),
        tasks: j.tasks,
        schedulerPid: j.schedulerPid,
      })),
      null,
      2,
    );
  }

  if (filtered.length === 0) {
    return opts.all
      ? `${Label.Info} No jobs.`
      : `${Label.Info} No pending jobs.`;
  }

  if (opts.verbose) {
    const blocks: string[] = [];
    for (const j of filtered) {
      const lines: string[] = [];
      lines.push(j.id);
      lines.push(`  Status: ${j.status}`);
      lines.push(`  Due in: ${dueIn(j.dueAt, now)}`);
      if (j.schedulerPid != null) lines.push(`  PID: ${j.schedulerPid}`);
      lines.push(
        `  Dispatch time: ${formatLocalTimestamp(new Date(j.dueAt))} local time`,
      );
      lines.push("  Tasks:");
      for (const t of j.tasks) lines.push(`  - ${sanitizeCell(t)}`);
      if (j.error) lines.push(`  Error: ${sanitizeCell(j.error)}`);
      blocks.push(lines.join("\n"));
    }
    return blocks.join("\n\n");
  }

  const header = [
    "ID",
    "Due in",
    "Dispatch time",
    "Message",
    "Tasks",
    "Status",
  ];
  const rows = filtered.map((j) => [
    j.id,
    dueIn(j.dueAt, now),
    formatLocalTimestamp(new Date(j.dueAt)),
    formatMessagePreview(j.tasks),
    String(j.tasks.length),
    j.status,
  ]);

  const widths = header.map((h, i) =>
    Math.max(stringWidth(h), ...rows.map((r) => stringWidth(r[i]))),
  );
  const fmt = (cells: string[]) =>
    cells
      .map((c, i) => padWidth(c, widths[i]))
      .join("  ")
      .trimEnd();

  return [fmt(header), ...rows.map(fmt)].join("\n");
}
