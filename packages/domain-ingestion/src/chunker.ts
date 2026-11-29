export interface TextChunk {
  readonly chunkIndex: number;
  readonly content: string;
  readonly anchor: {
    readonly heading: string | null;
    readonly charStart: number;
    readonly charEnd: number;
  };
}

export function chunkMarkdown(markdown: string, maxChars = 1200): TextChunk[] {
  const normalized = markdown.replace(/\r\n/g, "\n").trim();
  if (normalized.length === 0) return [];

  const blocks = normalized.split(/\n{2,}/);
  const chunks: TextChunk[] = [];
  let currentHeading: string | null = null;
  let buffer = "";
  let bufferStart = 0;
  let cursor = 0;

  const flush = (endPos: number) => {
    const trimmed = buffer.trim();
    if (trimmed.length === 0) return;
    chunks.push({
      chunkIndex: chunks.length,
      content: trimmed,
      anchor: {
        heading: currentHeading,
        charStart: bufferStart,
        charEnd: endPos,
      },
    });
    buffer = "";
  };

  for (const block of blocks) {
    const pos = normalized.indexOf(block, cursor);
    const start = pos === -1 ? cursor : pos;
    const end = start + block.length;
    cursor = end;

    const headingMatch = /^#{1,6}\s+(.+)$/.exec(block.trim());
    if (headingMatch?.[1] !== undefined) {
      flush(start);
      currentHeading = headingMatch[1].trim();
      bufferStart = start;
      buffer = block;
      continue;
    }

    if (buffer.length === 0) {
      bufferStart = start;
      buffer = block;
    } else if (buffer.length + block.length + 2 <= maxChars) {
      buffer = `${buffer}\n\n${block}`;
    } else {
      flush(start);
      bufferStart = start;
      buffer = block;
    }
  }

  flush(normalized.length);
  return chunks;
}
