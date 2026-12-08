/** Split only the explicit history section; never truncate unknown Markdown.
 * Fenced examples containing the heading are content, not section boundaries. */
export function splitCardDescription(description: string | null): {
  current: string | null;
  history: string | null;
} {
  if (description === null) return { current: null, history: null };
  let fence: { marker: string; length: number } | null = null;
  let offset = 0;
  for (const line of description.split(/(?<=\n)/)) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)/.exec(line);
    if (fence) {
      if (
        marker &&
        marker[1]![0] === fence.marker &&
        marker[1]!.length >= fence.length &&
        !marker[2]!.trim()
      )
        fence = null;
    } else if (marker) {
      fence = { marker: marker[1]![0]!, length: marker[1]!.length };
    } else if (
      /^ {0,3}##[ \t]+(?:\u53d8\u66f4\u8bb0\u5f55|\u53d8\u66f4\u4e0e\u9a8c\u8bc1\u8bb0\u5f55|History|Changelog)[ \t]*(?:#+[ \t]*)?\r?\n?$/i.test(
        line,
      )
    ) {
      return { current: description.slice(0, offset), history: description.slice(offset) };
    }
    offset += line.length;
  }
  return { current: description, history: null };
}
