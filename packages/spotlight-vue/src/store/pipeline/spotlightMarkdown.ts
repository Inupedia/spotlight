/**
 * Pure-JS Markdown preprocessor and lightweight formatter for LLM knowledge answers.
 * Avoids pulling Prettier standalone (~2MB+) into browser bundles while repairing
 * common LLM glue issues (inline headings, glued lists, shattered tables).
 */
export function preprocessKnowledgeMarkdown(text: string): string {
  if (!text.trim()) return text;

  const normalized = text.replace(/\r\n/g, "\n");
  // Split around fenced code blocks so code contents are never altered.
  const segments = normalized.split(/(```[\s\S]*?```)/g);
  const processed = segments.map((segment, index) => {
    if (index % 2 === 1) return segment;
    return preprocessProseSegment(segment);
  });

  return processed.join("").replace(/\n{3,}/g, "\n\n").trim();
}

function preprocessProseSegment(segment: string): string {
  let output = segment;

  output = output.replace(/(#{1,6}\s+[^\n#|]+?)(#{1,6}\s)/g, "$1\n\n$2");
  output = output.replace(/([\u4e00-\u9fa5）】>])(#{1,6})(?=\S)/g, "$1\n\n$2");
  output = output.replace(/^(#{1,6})(\d+[.)、])/gm, "$1 $2");
  output = output.replace(/^(#{1,6})([^\s#])/gm, "$1 $2");
  output = output.replace(/^-(?![-])(\S)/gm, "- $1");
  output = output.replace(
    /(?<=[\d.km座处）%)kW#])-(?=[\u4e00-\u9fa5])/g,
    "\n- ",
  );

  output = output
    .split("\n")
    .map((line) => splitGluedTablePrefix(line))
    .join("\n");

  output = repairShatteredTableSeparators(output);
  output = normalizeBlockSpacing(output);

  return output;
}

function normalizeBlockSpacing(text: string): string {
  const lines = text.split("\n");
  const out: string[] = [];

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const trimmed = line.trim();
    const prev = out.length > 0 ? out[out.length - 1]!.trim() : "";

    // Ensure a blank line before headings when preceded by prose.
    if (/^#{1,6}\s/.test(trimmed) && prev !== "" && !/^#{1,6}\s/.test(prev)) {
      out.push("");
    }

    // Ensure a blank line before a markdown table starts when preceded by prose.
    if (
      /^\|.*\|$/.test(trimmed) &&
      prev !== "" &&
      !/^\|.*\|$/.test(prev)
    ) {
      out.push("");
    }

    out.push(line.replace(/[ \t]+$/g, ""));

    // Ensure a blank line after headings if next line is non-empty.
    const next = i + 1 < lines.length ? lines[i + 1]!.trim() : "";
    if (/^#{1,6}\s/.test(trimmed) && next !== "") {
      out.push("");
    }
  }

  return out.join("\n");
}

function splitGluedTablePrefix(line: string): string {
  const trimmed = line.trim();
  if (!trimmed.includes("|")) return line;
  if (/^\|/.test(trimmed)) return line;
  if (/^\|[-\s|:]+\|/.test(trimmed.replace(/\s/g, ""))) return line;

  const pipeIdx = trimmed.indexOf("|");
  const before = trimmed.slice(0, pipeIdx).trimEnd();
  const after = trimmed.slice(pipeIdx).trimStart();
  if (!before || !after) return line;
  if (!after.includes("|") && !after.startsWith("|")) return line;
  return `${before}\n\n${after}`;
}

/** 修复历史/误处理留下的碎裂表头分隔行（勿对含 | 的行做 --- 水平线拆分）。 */
function repairShatteredTableSeparators(text: string): string {
  const lines = text.split("\n");
  const out: string[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!isTableFragmentLine(trimmed)) {
      out.push(line);
      continue;
    }

    const fragments: string[] = [];
    while (i < lines.length) {
      const current = lines[i].trim();
      if (!current) {
        i++;
        continue;
      }
      if (!isTableFragmentLine(current)) break;
      fragments.push(current);
      i++;
    }
    i--;

    const merged = mergeTableSeparatorFragments(fragments);
    if (merged.length) out.push(...merged);
  }

  return out.join("\n");
}

function isTableFragmentLine(line: string): boolean {
  if (!line) return false;
  if (/^\|.*\|$/.test(line) && /[|:-]/.test(line)) return true;
  return /^[\s|:-]+$/.test(line);
}

function mergeTableSeparatorFragments(fragments: string[]): string[] {
  if (!fragments.length) return [];

  const separatorOnly = fragments.every((line) =>
    /^[\s|:-]+$/.test(line.replace(/[^|:\-\s]/g, "")),
  );
  if (!separatorOnly) return fragments;

  const merged = fragments
    .join("")
    .replace(/\s+/g, "")
    .replace(/\|+/g, "|")
    .replace(/^\|/, "|")
    .replace(/\|$/, "|");

  if (/^\|[-:|]+\|$/.test(merged)) return [merged];
  return fragments;
}

export async function formatSpotlightKnowledgeMarkdown(
  text: string,
): Promise<string> {
  const preprocessed = preprocessKnowledgeMarkdown(text);
  return preprocessed ? preprocessed.trim() : "";
}

/** 保留入口：预览统一走 SpotlightMarkdownPreview，无需重复挂 markdown-it 规则。 */
export function initSpotlightMarkdownPreview(): void {
  // no-op
}
