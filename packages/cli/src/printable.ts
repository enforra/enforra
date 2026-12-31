/** Names in a manifest or a log can come from somebody else. With a line break, one could forge a line of a report. */
export function printable(text: string): string {
  return text.replace(
    /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu,
    (character) => `\\u{${character.codePointAt(0)?.toString(16) ?? ""}}`
  );
}

/** For Markdown. Inside of backticks, links, HTML and @names are only text. */
export function asCode(text: string): string {
  return `\`${printable(text).replaceAll("`", "'")}\``;
}
