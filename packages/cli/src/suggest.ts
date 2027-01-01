/** Count insertions, deletions, substitutions and adjacent swaps. */
function distance(input: string, word: string): number {
  const rows = [Array.from({ length: word.length + 1 }, (_, j) => j)];
  for (let i = 1; i <= input.length; i++) {
    const previous = rows[i - 1]!;
    const row = [i];
    for (let j = 1; j <= word.length; j++) {
      let cost = Math.min(
        previous[j]! + 1,
        row[j - 1]! + 1,
        previous[j - 1]! + (input[i - 1] === word[j - 1] ? 0 : 1)
      );
      if (i > 1 && j > 1 && input[i - 1] === word[j - 2] && input[i - 2] === word[j - 1]) {
        cost = Math.min(cost, rows[i - 2]![j - 2]! + 1);
      }
      row.push(cost);
    }
    rows.push(row);
  }
  return rows[input.length]![word.length]!;
}

export function suggest(input: string, choices: string[]): string | undefined {
  const limit = input.replace(/^-+/, "").length <= 4 ? 1 : 2;
  let best = limit + 1;
  let match: string | undefined;
  for (const choice of choices) {
    // Avoid allocating a table for long arguments that cannot possibly match.
    if (Math.abs(input.length - choice.length) >= best) continue;
    const edits = distance(input, choice);
    if (edits < best) {
      best = edits;
      match = choice;
    }
  }
  return match;
}
