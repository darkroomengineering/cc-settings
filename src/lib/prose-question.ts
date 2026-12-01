/** The last non-empty line outside code fences and quotes, when it ends in `?`;
 *  null otherwise. Detection and display both use this line, so what is shown
 *  is always the line that made the text count as a question. */
export function proseQuestionLine(text: string): string | null {
  let inFence = false;
  const lines: string[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line.startsWith("```")) {
      inFence = !inFence;
      continue;
    }
    if (inFence || line.startsWith(">") || line === "") continue;
    lines.push(line);
  }
  const last = lines.at(-1) ?? "";
  // Trailing Markdown emphasis or code marks (`**Which one?**`) still end a question.
  return last.replace(/[*_`~)\]]+$/, "").endsWith("?") ? last : null;
}

/** True when the last non-empty line, outside code fences and quotes, ends in `?`. */
export function endsWithProseQuestion(text: string): boolean {
  return proseQuestionLine(text) !== null;
}
