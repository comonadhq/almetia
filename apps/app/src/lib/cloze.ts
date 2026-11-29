export interface ClozeSegment {
  readonly kind: "text" | "cloze";
  readonly text: string;
}

const CLOZE_RE = /\{\{c\d+::([^}]+)\}\}/g;

export function parseClozeFront(input: string): readonly ClozeSegment[] {
  const segments: ClozeSegment[] = [];
  let lastIndex = 0;
  for (const match of input.matchAll(CLOZE_RE)) {
    const start = match.index ?? 0;
    if (start > lastIndex) {
      segments.push({ kind: "text", text: input.slice(lastIndex, start) });
    }
    const answer = match[1] ?? "";
    segments.push({ kind: "cloze", text: answer });
    lastIndex = start + match[0].length;
  }
  if (lastIndex < input.length) {
    segments.push({ kind: "text", text: input.slice(lastIndex) });
  }
  return segments;
}
