/** True when the last non-empty line, outside code fences and quotes, ends in `?`. */
export function endsWithProseQuestion(text: string): boolean {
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
  // Trailing Markdown emphasis or code marks (`**Which one?**`) still end a question.
  return (lines.at(-1) ?? "").replace(/[*_`~)\]]+$/, "").endsWith("?");
}
