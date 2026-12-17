import {
  spotlightSkillToolNames,
  type FrontendToolDescriptorV1,
  type SpotlightSkill,
} from "@inupedia/spotlight-protocol";

export interface CapabilityDiagnostic {
  severity: "error" | "warning";
  code:
    | "DUPLICATE_SKILL_ID"
    | "SHADOWED_BUILTIN_SKILL"
    | "UNKNOWN_SKILL_TOOL"
    | "CAPABILITY_HELP_CONFLICT"
    | "ORPHAN_TOOL";
  message: string;
  target?: string;
}

export interface ValidateSpotlightCapabilitiesInput {
  tools: readonly Pick<FrontendToolDescriptorV1, "name" | "deferLoading">[];
  skills: readonly SpotlightSkill[];
  /** Known server-side tools (e.g. project_knowledge_search, web_search, custom server tools). */
  serverToolNames?: readonly string[];
  uiPrompts?: {
    capabilityHelpPatterns?: readonly string[];
    suggestionChips?: Record<string, readonly string[]>;
  };
}

export interface ValidateSpotlightCapabilitiesResult {
  valid: boolean;
  diagnostics: CapabilityDiagnostic[];
  errors: CapabilityDiagnostic[];
  warnings: CapabilityDiagnostic[];
}

const DEFAULT_SERVER_TOOL_NAMES = new Set([
  "project_knowledge_search",
  "web_search",
]);

const SERVER_OWNED_BUILTIN_SKILLS = new Set(["skill.spoken-briefing"]);

function normalizeText(value: string): string {
  return value.trim().toLowerCase();
}

function matchesPattern(prompt: string, pattern: string): boolean {
  const normalizedPrompt = normalizeText(prompt);
  const normalizedPattern = normalizeText(pattern);
  if (!normalizedPrompt || !normalizedPattern) return false;
  if (normalizedPrompt.includes(normalizedPattern)) return true;
  try {
    return new RegExp(pattern, "i").test(prompt);
  } catch {
    return false;
  }
}

/**
 * Static consistency validator for a consumer project's Tools, Skills, and UI Prompts.
 * Catches cross-layer drift in CI before deployment.
 */
export function validateSpotlightCapabilities(
  input: ValidateSpotlightCapabilitiesInput,
): ValidateSpotlightCapabilitiesResult {
  const diagnostics: CapabilityDiagnostic[] = [];
  const clientToolNames = new Set(input.tools.map((tool) => tool.name));
  const serverToolNames = new Set([
    ...DEFAULT_SERVER_TOOL_NAMES,
    ...(input.serverToolNames ?? []),
  ]);
  const referencedTools = new Set<string>();
  const seenSkills = new Set<string>();

  for (const skill of input.skills) {
    if (seenSkills.has(skill.name)) {
      diagnostics.push({
        severity: "error",
        code: "DUPLICATE_SKILL_ID",
        target: skill.name,
        message: `Duplicate skill id "${skill.name}"`,
      });
    }
    seenSkills.add(skill.name);

    if (SERVER_OWNED_BUILTIN_SKILLS.has(skill.name)) {
      diagnostics.push({
        severity: "warning",
        code: "SHADOWED_BUILTIN_SKILL",
        target: skill.name,
        message: `Skill "${skill.name}" shadows a server-owned built-in runtime skill and can be removed from the consumer repo`,
      });
    }

    for (const toolName of spotlightSkillToolNames(skill)) {
      referencedTools.add(toolName);
      if (!clientToolNames.has(toolName) && !serverToolNames.has(toolName)) {
        diagnostics.push({
          severity: "error",
          code: "UNKNOWN_SKILL_TOOL",
          target: `${skill.name}:${toolName}`,
          message: `Skill "${skill.name}" references unknown tool "${toolName}"`,
        });
      }
    }
  }

  for (const tool of input.tools) {
    if (!tool.deferLoading && !referencedTools.has(tool.name)) {
      diagnostics.push({
        severity: "warning",
        code: "ORPHAN_TOOL",
        target: tool.name,
        message: `Client tool "${tool.name}" is not referenced by any skill`,
      });
    }
  }

  const helpPatterns = input.uiPrompts?.capabilityHelpPatterns ?? [];
  if (helpPatterns.length > 0) {
    const chips = Object.entries(input.uiPrompts?.suggestionChips ?? {});
    for (const [bucket, items] of chips) {
      for (const chip of items ?? []) {
        // Explicit capability-help chips ("你能做什么" / "有哪些功能") are intentional.
        if (/你能做什么|有什么功能|可以做什么|有哪些功能|帮助/u.test(chip)) {
          continue;
        }
        const colliding = helpPatterns.find((pattern) =>
          matchesPattern(chip, pattern),
        );
        if (colliding) {
          diagnostics.push({
            severity: "error",
            code: "CAPABILITY_HELP_CONFLICT",
            target: `${bucket}:${chip}`,
            message: `Suggestion chip "${chip}" (${bucket}) collides with capabilityHelpPatterns "${colliding}" and will be hijacked into the capability help menu`,
          });
        }
      }
    }

    for (const skill of input.skills) {
      for (const example of skill.capabilityExamples ?? []) {
        const colliding = helpPatterns.find((pattern) =>
          matchesPattern(example, pattern),
        );
        if (colliding) {
          diagnostics.push({
            severity: "error",
            code: "CAPABILITY_HELP_CONFLICT",
            target: `${skill.name}:${example}`,
            message: `Skill "${skill.name}" capabilityExample "${example}" collides with capabilityHelpPatterns "${colliding}"`,
          });
        }
      }
    }
  }

  const errors = diagnostics.filter((item) => item.severity === "error");
  const warnings = diagnostics.filter((item) => item.severity === "warning");
  return {
    valid: errors.length === 0,
    diagnostics,
    errors,
    warnings,
  };
}
