import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import type {
  SpotlightDiagnosticV1,
  SpotlightSkill,
} from "@inupedia/spotlight-protocol";
import { spotlightSkillToolNames } from "@inupedia/spotlight-protocol";
import { parseSpotlightSkillMarkdown } from "../../skills.js";

/**
 * Default browser-facing application skill directories (T09).
 * Deliberately excludes `.agents/skills`, `.claude/skills`, and repo `skills/`
 * so developer-assistant skills never leak into production browser bundles.
 */
export const APP_SKILL_DEFAULT_ROOTS = [
  ".spotlight/skills",
  ".inupedia/skills",
] as const;

export interface CompileProjectSkillsOptions {
  projectRoot: string;
  /** Override skill directories relative to `projectRoot` (defaults to `.spotlight/skills` & `.inupedia/skills`). */
  skillRoots?: readonly string[];
  /** Optional known tool names to validate skill tool references at build time. */
  knownToolNames?: ReadonlySet<string>;
}

export interface CompiledProjectSkillsResult {
  skills: SpotlightSkill[];
  /** SHA-256 digest covering all frontmatter AND Markdown body contents (invalidates cache on body-only edits). */
  skillVersion: string;
  diagnostics: SpotlightDiagnosticV1[];
  sourceFiles: string[];
}

function toPosix(p: string): string {
  return p.split(sep).join("/");
}

function normalizeSkillName(name: string): string {
  return name.trim().toLowerCase().replace(/[\s_]+/gu, "-");
}

function collectSkillMarkdownFiles(
  projectRoot: string,
  relRoot: string,
): Array<{ absPath: string; relPath: string; skillRoot: string }> {
  const absRoot = resolve(projectRoot, relRoot);
  if (!existsSync(absRoot)) return [];
  const results: Array<{ absPath: string; relPath: string; skillRoot: string }> =
    [];

  const walk = (dir: string) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.name === "SKILL.md" && statSync(full).isFile()) {
        results.push({
          absPath: full,
          relPath: toPosix(relative(projectRoot, full)),
          skillRoot: toPosix(relative(projectRoot, dir)),
        });
      }
    }
  };
  walk(absRoot);
  return results;
}

/**
 * Node-side build-time Skill compiler (T09):
 * - Parses YAML frontmatter in Node (zero runtime YAML parser in browser bundle)
 * - Detects normalized name collisions across roots
 * - Validates referenced tool names against known manifest tools
 * - Computes a deterministic `skillVersion` hash over both metadata and Markdown body
 */
export function compileProjectSkills(
  options: CompileProjectSkillsOptions,
): CompiledProjectSkillsResult {
  const projectRoot = resolve(options.projectRoot);
  const roots = options.skillRoots ?? APP_SKILL_DEFAULT_ROOTS;
  const diagnostics: SpotlightDiagnosticV1[] = [];
  const selectedByNorm = new Map<
    string,
    { skill: SpotlightSkill; relPath: string }
  >();
  const sourceFiles: string[] = [];
  const hash = createHash("sha256");

  for (const root of roots) {
    const files = collectSkillMarkdownFiles(projectRoot, root);
    for (const file of files) {
      let raw = "";
      try {
        raw = readFileSync(file.absPath, "utf8");
      } catch (error) {
        diagnostics.push({
          code: "SKILL_READ_FAILED",
          severity: "error",
          source: file.relPath,
          reason: `Could not read skill file: ${error instanceof Error ? error.message : String(error)}`,
        });
        continue;
      }

      const parsed = parseSpotlightSkillMarkdown(raw, file.relPath);
      if (parsed) {
        parsed.loadedFrom = file.relPath;
        parsed.sourcePath = file.relPath;
        parsed.skillRoot = file.skillRoot;
      }
      if (!parsed) {
        diagnostics.push({
          code: "SKILL_FRONTMATTER_INVALID",
          severity: "error",
          source: file.relPath,
          reason:
            "Skill markdown is missing valid YAML frontmatter with required name and description.",
          remedy:
            "Ensure SKILL.md starts with --- YAML frontmatter containing name and description.",
        });
        continue;
      }

      const norm = normalizeSkillName(parsed.name);
      const existing = selectedByNorm.get(norm);
      if (existing) {
        diagnostics.push({
          code: "SKILL_NAME_COLLISION",
          severity: "warn",
          source: file.relPath,
          reason: `Skill "${parsed.name}" collides with "${existing.skill.name}" from ${existing.relPath}; keeping first definition.`,
          remedy: "Rename or remove the duplicate SKILL.md.",
        });
        continue;
      }

      if (options.knownToolNames && options.knownToolNames.size > 0) {
        const referencedTools = spotlightSkillToolNames(parsed);
        const missingTools = referencedTools.filter(
          (toolName) =>
            !toolName.startsWith("knowledge.") &&
            !toolName.startsWith("skill.") &&
            !options.knownToolNames!.has(toolName),
        );
        if (missingTools.length > 0) {
          diagnostics.push({
            code: "SKILL_UNKNOWN_TOOL_REF",
            severity: "warn",
            source: file.relPath,
            reason: `Skill "${parsed.name}" references tool(s) not present in compiled manifest: ${missingTools.join(", ")}.`,
            remedy:
              "Bind the referenced tool(s) or remove stale names from allowedTools / dependencies.tools.",
          });
        }
      }

      sourceFiles.push(file.absPath);
      selectedByNorm.set(norm, { skill: parsed, relPath: file.relPath });
      hash.update(`${file.relPath}\0${raw}\0`);
    }
  }

  const skills = [...selectedByNorm.values()].map((entry) => entry.skill);
  const skillVersion = `sha256:${hash.digest("hex")}`;

  return {
    skills,
    skillVersion,
    diagnostics,
    sourceFiles,
  };
}

/** Generates zero-YAML ESM source code for `virtual:spotlight/skills`. */
export function emitPrecompiledSkillsModule(
  compiled: CompiledProjectSkillsResult,
): string {
  return [
    `export const spotlightSkills = ${JSON.stringify(compiled.skills)};`,
    `export const spotlightSkillVersion = ${JSON.stringify(compiled.skillVersion)};`,
    `export const spotlightSkillDiagnostics = ${JSON.stringify(compiled.diagnostics)};`,
    `export default spotlightSkills;`,
  ].join("\n") + "\n";
}
