import { normalizeLineEndings } from "@zhi/core";

export interface TextChunk {
  index: number;
  heading: string;
  content: string;
}

export function extractTitle(body: string, fallback: string): string {
  const normalized = normalizeLineEndings(body);
  for (const line of normalized.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.startsWith("# ")) {
      const title = trimmed.slice(2).trim();
      if (title) return title;
    }
  }
  return fallback;
}

export function extractSummary(body: string, maxChars: number = 220): string {
  const normalized = normalizeLineEndings(body)
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/```[\s\S]*?```/g, "[code]")
    .trim();

  const lines = normalized
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith("#"));

  const joined = lines.join(" ").replace(/\s+/g, " ").trim();
  if (!joined) return "";
  if (joined.length <= maxChars) return joined;
  return `${joined.slice(0, maxChars - 1).trimEnd()}…`;
}

export function chunkMarkdown(
  body: string,
  maxChunkChars: number = 700,
): TextChunk[] {
  const normalized = normalizeLineEndings(body).trim();
  if (!normalized) {
    return [{ index: 0, heading: "", content: "" }];
  }

  const lines = normalized.split("\n");
  const sections: Array<{ heading: string; lines: string[] }> = [];
  let currentHeading = "";
  let currentLines: string[] = [];

  for (const line of lines) {
    const headingMatch = /^(#{1,4})\s+(.+)$/.exec(line.trim());
    if (headingMatch) {
      if (currentLines.length > 0) {
        sections.push({ heading: currentHeading, lines: currentLines });
      }
      currentHeading = headingMatch[2]!.trim();
      currentLines = [line];
    } else {
      currentLines.push(line);
    }
  }
  if (currentLines.length > 0) {
    sections.push({ heading: currentHeading, lines: currentLines });
  }

  const chunks: TextChunk[] = [];
  let chunkIndex = 0;

  for (const section of sections) {
    const text = section.lines.join("\n").trim();
    if (!text) continue;

    if (text.length <= maxChunkChars) {
      chunks.push({
        index: chunkIndex++,
        heading: section.heading,
        content: text,
      });
      continue;
    }

    // Split long sections on paragraph boundaries
    const paragraphs = text.split(/\n{2,}/);
    let buffer = "";

    for (const para of paragraphs) {
      const trimmed = para.trim();
      if (!trimmed) continue;

      if (buffer.length > 0 && buffer.length + trimmed.length + 2 > maxChunkChars) {
        chunks.push({
          index: chunkIndex++,
          heading: section.heading,
          content: buffer,
        });
        buffer = "";
      }

      if (trimmed.length > maxChunkChars) {
        for (let offset = 0; offset < trimmed.length; offset += maxChunkChars) {
          chunks.push({
            index: chunkIndex++,
            heading: section.heading,
            content: trimmed.slice(offset, offset + maxChunkChars),
          });
        }
      } else {
        buffer = buffer ? `${buffer}\n\n${trimmed}` : trimmed;
      }
    }

    if (buffer) {
      chunks.push({
        index: chunkIndex++,
        heading: section.heading,
        content: buffer,
      });
    }
  }

  return chunks.length > 0
    ? chunks
    : [{ index: 0, heading: "", content: normalized }];
}
