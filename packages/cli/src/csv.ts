const columns = [
  "timestamp",
  "agent",
  "tool",
  "decision",
  "observedDecision",
  "matchedPolicyId",
  "status",
  "reason"
] as const;

type CsvEvent = Partial<Record<(typeof columns)[number], string>>;

/** One line for each event, with a header. Lines end with \r\n, as RFC 4180 has it. */
export function formatEventsCsv(events: CsvEvent[]): string {
  return [
    columns.join(","),
    ...events.map((event) => columns.map((c) => cell(event[c])).join(","))
  ].join("\r\n");
}

/** A value can come from outside. A spreadsheet runs a cell that starts with = + - @ tab or CR, so a ' goes first. */
function cell(value: string | undefined): string {
  if (value === undefined) {
    return "";
  }
  const safe = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  return /[",\r\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
}
