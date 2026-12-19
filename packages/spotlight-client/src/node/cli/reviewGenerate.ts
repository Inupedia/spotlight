import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, relative, resolve, sep } from "node:path";
import {
  scanProjectCapabilities,
  type ScannedCandidateAction,
} from "../scanner/projectScanner.js";

const MANAGED_START = "// <spotlight:managed-start>";
const MANAGED_END = "// <spotlight:managed-end>";

export interface ReviewGenerateOptions {
  projectRoot: string;
  /** Explicit list of candidate names approved during review (non-interactive selection). */
  selectedNames?: readonly string[];
  /** Target centralized config file (defaults to `spotlight.config.ts`). */
  configFile?: string;
  /** Preview only without writing when `dryRun: true`. */
  dryRun?: boolean;
}

export interface ReviewGenerateResult {
  configFile: string;
  groupedCandidates: Record<string, ScannedCandidateAction[]>;
  selectedTools: ScannedCandidateAction[];
  code: string;
  written: boolean;
}

function toImportSpecifier(fromFile: string, targetAbs: string): string {
  const rel = relative(dirname(fromFile), targetAbs)
    .split(sep)
    .join("/")
    .replace(/\.[cm]?[jt]sx?$/u, "");
  return rel.startsWith(".") ? rel : `./${rel}`;
}

/**
 * Implements `spotlight generate --review [--select a,b]` (T14):
 * Groups candidates by domain file and updates ONLY the managed block inside `spotlight.config.ts`,
 * keeping manual user bindings untouched.
 */
export function generateReviewedSpotlightConfig(
  options: ReviewGenerateOptions,
): ReviewGenerateResult {
  const projectRoot = resolve(options.projectRoot);
  const configAbs = resolve(
    projectRoot,
    options.configFile ?? "spotlight.config.ts",
  );
  const scan = scanProjectCapabilities({ projectRoot });

  const groupedCandidates: Record<string, ScannedCandidateAction[]> = {};
  for (const cand of scan.candidates) {
    const group = cand.file.split("/").slice(0, 3).join("/") || "root";
    const list = groupedCandidates[group] ?? [];
    list.push(cand);
    groupedCandidates[group] = list;
  }

  const selectedSet = new Set(
    (options.selectedNames ?? []).map((n) => n.trim()).filter(Boolean),
  );
  const selectedTools =
    selectedSet.size > 0
      ? scan.candidates.filter((c) => selectedSet.has(c.name))
      : [];

  const importsByFile = new Map<string, Set<string>>();
  const bindingLines: string[] = [];

  for (const cand of selectedTools) {
    const absFile = resolve(projectRoot, cand.file);
    const spec = toImportSpecifier(configAbs, absFile);
    const importSymbol =
      cand.sourceKind === "store" && cand.storeExportName
        ? cand.storeExportName
        : cand.name;
    const set = importsByFile.get(spec) ?? new Set<string>();
    set.add(importSymbol);
    importsByFile.set(spec, set);

    const confirmPart = cand.requiresConfirmation ? ", confirm: true" : "";
    const tierPart =
      cand.recommendedTier === "context"
        ? `, tier: "query"`
        : cand.recommendedTier === "navigate"
          ? `, tier: "navigate"`
          : `, tier: "mutate"`;
    const desc = JSON.stringify(
      cand.description?.trim() || `${cand.name} (${cand.file})`,
    );

    if (cand.sourceKind === "store" && cand.storeExportName) {
      bindingLines.push(
        `  ${cand.name}: { description: ${desc}, handler: (input: any) => ${cand.storeExportName}()[${JSON.stringify(cand.name)}](input)${tierPart}${confirmPart} },`,
      );
    } else {
      bindingLines.push(
        `  ${cand.name}: { description: ${desc}, fn: ${cand.name}${tierPart}${confirmPart} },`,
      );
    }
  }

  const managedLines: string[] = [MANAGED_START];
  for (const [spec, syms] of importsByFile.entries()) {
    managedLines.push(
      `import { ${[...syms].sort().join(", ")} } from ${JSON.stringify(spec)};`,
    );
  }
  managedLines.push(
    `export const reviewedSpotlightBindings = {`,
    ...bindingLines,
    `};`,
    MANAGED_END,
  );
  const managedBlock = managedLines.join("\n");

  let nextCode: string;
  if (existsSync(configAbs)) {
    const existing = readFileSync(configAbs, "utf8");
    const startIdx = existing.indexOf(MANAGED_START);
    const endIdx = existing.indexOf(MANAGED_END);
    if (startIdx >= 0 && endIdx > startIdx) {
      nextCode =
        existing.slice(0, startIdx) +
        managedBlock +
        existing.slice(endIdx + MANAGED_END.length);
    } else {
      nextCode = `${managedBlock}\n\n${existing}`;
    }
  } else {
    nextCode =
      `import { defineSpotlightBindings } from "@inupedia/spotlight/core";\n\n` +
      `${managedBlock}\n\n` +
      `export default defineSpotlightBindings({\n  ...reviewedSpotlightBindings,\n});\n`;
  }

  const written = !options.dryRun && selectedTools.length > 0;
  if (written) {
    writeFileSync(configAbs, nextCode, "utf8");
  }

  return {
    configFile: configAbs,
    groupedCandidates,
    selectedTools,
    code: nextCode,
    written,
  };
}
