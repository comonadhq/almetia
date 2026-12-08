export interface ClozeSegment {
  readonly kind: "text" | "cloze";
  readonly text: string;
}

const CLOZE_OPEN_RE = /\{\{c\d+::/g;

export function parseClozeFront(input: string): readonly ClozeSegment[] {
  const segments: ClozeSegment[] = [];
  let cursor = 0;
  while (cursor < input.length) {
    CLOZE_OPEN_RE.lastIndex = cursor;
    const openMatch = CLOZE_OPEN_RE.exec(input);
    if (openMatch === null) {
      break;
    }
    const openStart = openMatch.index;
    const contentStart = openStart + openMatch[0].length;
    const closeIdx = input.indexOf("}}", contentStart);
    if (closeIdx === -1) {
      break;
    }
    if (openStart > cursor) {
      segments.push({ kind: "text", text: input.slice(cursor, openStart) });
    }
    segments.push({
      kind: "cloze",
      text: input.slice(contentStart, closeIdx),
    });
    cursor = closeIdx + 2;
  }
  if (cursor < input.length) {
    segments.push({ kind: "text", text: input.slice(cursor) });
  }
  return segments;
}
