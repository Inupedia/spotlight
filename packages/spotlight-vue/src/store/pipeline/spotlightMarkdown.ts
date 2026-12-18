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

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function renderInlineMarkdown(escapedLine: string): string {
  // Protect inline code spans first
  const codeSpans: string[] = [];
  let text = escapedLine.replace(/`([^`]+)`/g, (_m, code: string) => {
    const idx = codeSpans.push(`<code>${code}</code>`) - 1;
    return `\u0000CODE_${idx}\u0000`;
  });

  // Safe http/https links
  text = text.replace(
    /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g,
    '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>',
  );
  // Bold & italic
  text = text.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  text = text.replace(/__([^_]+)__/g, "<strong>$1</strong>");
  text = text.replace(/(?<!\*)\*([^*\n]+)\*(?!\*)/g, "<em>$1</em>");

  return text.replace(
    /\u0000CODE_(\d+)\u0000/g,
    (_m, idxStr: string) => codeSpans[Number(idxStr)] ?? "",
  );
}

/**
 * Zero-dependency, XSS-safe GFM Markdown-to-HTML renderer for Spotlight Lite & Full HUD.
 * Eliminates the ~600 KB `md-editor-v3` bundle and mandatory peer dependency.
 */
export function renderSpotlightMarkdownHtml(rawText: string): string {
  const normalized = preprocessKnowledgeMarkdown(rawText || "");
  if (!normalized) return "";

  const lines = normalized.split("\n");
  const html: string[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    const trimmed = line.trim();

    if (!trimmed) {
      i += 1;
      continue;
    }

    // Fenced code block
    const fenceMatch = /^```([a-zA-Z0-9_-]*)\s*$/.exec(trimmed);
    if (fenceMatch) {
      const lang = escapeHtml(fenceMatch[1] || "");
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !/^```\s*$/.test(lines[i]!.trim())) {
        codeLines.push(escapeHtml(lines[i]!));
        i += 1;
      }
      if (i < lines.length) i += 1;
      const langAttr = lang ? ` data-lang="${lang}"` : "";
      html.push(`<pre${langAttr}><code>${codeLines.join("\n")}</code></pre>`);
      continue;
    }

    // Heading
    const headingMatch = /^(#{1,6})\s+(.+)$/.exec(trimmed);
    if (headingMatch) {
      const level = headingMatch[1]!.length;
      const body = renderInlineMarkdown(escapeHtml(headingMatch[2]!));
      html.push(`<h${level}>${body}</h${level}>`);
      i += 1;
      continue;
    }

    // Horizontal rule
    if (/^(?:---|\*\*\*|___)\s*$/.test(trimmed)) {
      html.push("<hr />");
      i += 1;
      continue;
    }

    // GFM Pipe Table
    if (
      /^\|.*\|$/.test(trimmed) &&
      i + 1 < lines.length &&
      /^\|[\s|:-]+\|$/.test(lines[i + 1]!.trim())
    ) {
      const parseRow = (rowLine: string) =>
        rowLine
          .trim()
          .replace(/^\|/, "")
          .replace(/\|$/, "")
          .split("|")
          .map((cell) => renderInlineMarkdown(escapeHtml(cell.trim())));
      const headers = parseRow(trimmed);
      i += 2;
      const bodyRows: string[][] = [];
      while (i < lines.length && /^\|.*\|$/.test(lines[i]!.trim())) {
        bodyRows.push(parseRow(lines[i]!));
        i += 1;
      }
      const thead = `<thead><tr>${headers.map((h) => `<th>${h}</th>`).join("")}</tr></thead>`;
      const tbody = bodyRows.length
        ? `<tbody>${bodyRows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join("")}</tr>`).join("")}</tbody>`
        : "";
      html.push(
        `<div class="spotlight-md-table-wrap"><table>${thead}${tbody}</table></div>`,
      );
      continue;
    }

    // Blockquote
    if (trimmed.startsWith(">")) {
      const quoteLines: string[] = [];
      while (i < lines.length && lines[i]!.trim().startsWith(">")) {
        quoteLines.push(
          renderInlineMarkdown(
            escapeHtml(lines[i]!.trim().replace(/^>\s?/, "")),
          ),
        );
        i += 1;
      }
      html.push(`<blockquote>${quoteLines.join("<br />")}</blockquote>`);
      continue;
    }

    // Unordered list
    if (/^[-*+]\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^[-*+]\s+/.test(lines[i]!.trim())) {
        items.push(
          `<li>${renderInlineMarkdown(escapeHtml(lines[i]!.trim().replace(/^[-*+]\s+/, "")))}</li>`,
        );
        i += 1;
      }
      html.push(`<ul>${items.join("")}</ul>`);
      continue;
    }

    // Ordered list
    if (/^\d+[.)]\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^\d+[.)]\s+/.test(lines[i]!.trim())) {
        items.push(
          `<li>${renderInlineMarkdown(escapeHtml(lines[i]!.trim().replace(/^\d+[.)]\s+/, "")))}</li>`,
        );
        i += 1;
      }
      html.push(`<ol>${items.join("")}</ol>`);
      continue;
    }

    // Paragraph
    const paraLines: string[] = [];
    while (
      i < lines.length &&
      lines[i]!.trim() !== "" &&
      !/^(#{1,6}\s+|```|[-*+]\s+|\d+[.)]\s+|>\s?|\|.*\|$)/.test(
        lines[i]!.trim(),
      )
    ) {
      paraLines.push(renderInlineMarkdown(escapeHtml(lines[i]!.trim())));
      i += 1;
    }
    html.push(`<p>${paraLines.join("<br />")}</p>`);
  }

  return html.join("\n");
}

let customMarkdownComponent: unknown = null;

/**
 * Optional Markdown renderer hook.
 * By default Spotlight uses its built-in zero-dependency GFM renderer; pass a custom Vue
 * component (e.g. `MdPreview`) only if your host wants custom rich-markdown extensions.
 */
export function initSpotlightMarkdownPreview(customComponent?: unknown): void {
  if (customComponent) {
    customMarkdownComponent = customComponent;
  }
}

export function getCustomSpotlightMarkdownComponent(): unknown {
  return customMarkdownComponent;
}
