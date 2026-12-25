export function demoteMarkdownHeadings(markdown: string): string {
  return mapMarkdownLines(markdown, (line, inFence) => {
    if (inFence) {
      return line;
    }
    const heading = line.match(/^( {0,3})(#{1,6})([ \t]+.*)?$/);
    if (!heading) {
      return line;
    }
    const indent = heading[1] ?? "";
    const hashes = heading[2] ?? "";
    const rest = heading[3] ?? "";
    const nextLevel = hashes.length === 1 ? 4 : hashes.length === 2 ? 5 : 6;
    return `${indent}${"#".repeat(nextLevel)}${rest}`;
  });
}

export function stripFencedCodeBlocks(markdown: string): string {
  return mapMarkdownLines(markdown, (line, inFence) => (inFence ? "" : line));
}

function mapMarkdownLines(
  markdown: string,
  mapLine: (line: string, inFence: boolean) => string,
): string {
  const lines = markdown.split("\n");
  let fence: { marker: string; length: number } | undefined;
  return lines
    .map((line) => {
      const fenceMatch = line.match(/^ {0,3}(`{3,}|~{3,})/);
      if (fence) {
        const mapped = mapLine(line, true);
        if (
          fenceMatch?.[1] &&
          fenceMatch[1][0] === fence.marker &&
          fenceMatch[1].length >= fence.length
        ) {
          fence = undefined;
        }
        return mapped;
      }
      if (fenceMatch?.[1]) {
        fence = { marker: fenceMatch[1][0] ?? "`", length: fenceMatch[1].length };
        return mapLine(line, true);
      }
      return mapLine(line, false);
    })
    .join("\n");
}
