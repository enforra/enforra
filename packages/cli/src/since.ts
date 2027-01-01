const relativeDuration = /^(\d+)([mhd])$/;
const dayMs = 24 * 60 * 60_000;
const durationUnitsMs = {
  m: 60_000,
  h: 60 * 60_000,
  d: 24 * 60 * 60_000
} as const;

function invalidMessage(option: string): string {
  return `${option} must be a valid ISO date or timestamp, such as 2026-06-12 or 2026-06-12T10:30:00Z, or a relative duration such as 30m, 24h or 7d`;
}

export function parseSince(input: string, now: Date, option = "--since"): Date {
  const match = relativeDuration.exec(input);
  if (match !== null) {
    const amount = Number(match[1]);
    const unit = match[2] as keyof typeof durationUnitsMs;
    const date = new Date(now.getTime() - amount * durationUnitsMs[unit]);
    if (!Number.isNaN(date.getTime())) {
      return date;
    }
    throw new Error(invalidMessage(option));
  }

  return parseIsoDate(input, option);
}

/** `Date` also takes "12/06/2026" and "last week 3", and makes something else of them than one means. */
export function parseIsoDate(input: string, option = "--since"): Date {
  const day =
    /^(\d{4}-\d{2}-\d{2})(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})?)?$/.exec(
      input
    )?.[1];
  const date = new Date(input);
  const dayExists = day !== undefined && isoDay(new Date(`${day}T00:00:00Z`)) === day;
  if (!dayExists || Number.isNaN(date.getTime())) {
    throw new Error(invalidMessage(option));
  }

  return date;
}

/**
 * The end of a report window. Takes the same forms as `--since`, and a date without a time
 * means the whole day in UTC, so the window ends with the last millisecond of that day.
 */
export function parseUntil(input: string, now: Date): Date {
  const date = parseSince(input, now, "--until");
  return /^\d{4}-\d{2}-\d{2}$/.test(input) ? new Date(date.getTime() + dayMs - 1) : date;
}

function isoDay(date: Date): string | undefined {
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString().slice(0, 10);
}
