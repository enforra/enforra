const relativeDuration = /^(\d+)([mhd])$/;
const durationUnitsMs = {
  m: 60_000,
  h: 60 * 60_000,
  d: 24 * 60 * 60_000
} as const;

const invalidSinceMessage =
  "--since must be a valid ISO date or timestamp, such as 2026-06-12 or 2026-06-12T10:30:00Z, or a relative duration such as 30m, 24h or 7d";

export function parseSince(input: string, now: Date): Date {
  const match = relativeDuration.exec(input);
  if (match !== null) {
    const amount = Number(match[1]);
    const unit = match[2] as keyof typeof durationUnitsMs;
    const date = new Date(now.getTime() - amount * durationUnitsMs[unit]);
    if (!Number.isNaN(date.getTime())) {
      return date;
    }
    throw new Error(invalidSinceMessage);
  }

  return parseIsoDate(input);
}

/** `Date` also takes "12/06/2026" and "last week 3", and makes something else of them than one means. */
export function parseIsoDate(input: string): Date {
  const day =
    /^(\d{4}-\d{2}-\d{2})(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})?)?$/.exec(
      input
    )?.[1];
  const date = new Date(input);
  const dayExists = day !== undefined && isoDay(new Date(`${day}T00:00:00Z`)) === day;
  if (!dayExists || Number.isNaN(date.getTime())) {
    throw new Error(invalidSinceMessage);
  }

  return date;
}

function isoDay(date: Date): string | undefined {
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString().slice(0, 10);
}
