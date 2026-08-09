import { CcTimerError } from "../errors.js";
import { Label } from "../labels.js";
import { parseAt } from "./parseAt.js";
import { parseDelay } from "./parseDelay.js";

export interface DueTimeInput {
  /** Relative delay, e.g. "2h10m". Mutually exclusive with {@link at}. */
  delay?: string;
  /** Absolute local time, e.g. "17:30". Mutually exclusive with {@link delay}. */
  at?: string;
  now?: Date;
}

export interface ResolvedDueTime {
  dueAt: Date;
  delaySeconds: number;
  source: "delay" | "at";
  /** The normalized user input, kept for messages. */
  input: string;
}

/**
 * Turn a delay-or-`--at` pair into an absolute dispatch time, always relative to
 * `now`. Shared by `schedule` and `move` so both accept exactly the same two
 * time forms and reject the same ambiguous combinations with the same wording.
 */
export function resolveDueTime(opts: DueTimeInput): ResolvedDueTime {
  if (opts.delay && opts.at) {
    throw new CcTimerError(
      `${Label.Error} Use either a positional delay or --at, not both.`,
    );
  }
  if (!opts.delay && !opts.at) {
    throw new CcTimerError(
      `${Label.Error} Missing delay. Provide a delay like "45m" or use --at "17:30".`,
    );
  }

  const now = opts.now ?? new Date();
  if (opts.delay) {
    const parsed = parseDelay(opts.delay);
    return {
      dueAt: new Date(now.getTime() + parsed.ms),
      delaySeconds: parsed.seconds,
      source: "delay",
      input: parsed.input,
    };
  }

  const parsed = parseAt(opts.at!, now);
  return {
    dueAt: parsed.dueAt,
    delaySeconds: Math.round((parsed.dueAt.getTime() - now.getTime()) / 1000),
    source: "at",
    input: parsed.input,
  };
}
