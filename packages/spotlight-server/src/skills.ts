import {
  spotlightSkillToolNames,
  type FrontendToolDescriptorV1,
  type SpotlightSkill,
} from "@inupedia/spotlight-protocol";

const MAX_SKILLS_PER_RUN = 32;
const MAX_SKILL_BODY_CHARS = 12_000;
const MAX_SKILL_TOTAL_CHARS = 48_000;

function compact(value: string | undefined, max: number): string | undefined {
  const normalized = value?.trim();
  if (!normalized) return undefined;
  return normalized.length <= max
    ? normalized
    : `${normalized.slice(0, max - 1)}…`;
}

const BUILTIN_SERVER_TOOLS = new Set([
  "skill",
  "ask_user_question",
  "project_knowledge_search",
  "web_search",
  "user_memory_recall",
  "user_memory_save",
  "user_memory_forget",
]);

/** Validate consumer-owned Skills and bind their tool permissions to registered browser and server tools. */
export function prepareRunSkills(
  skills: SpotlightSkill[] | undefined,
  clientTools: FrontendToolDescriptorV1[],
  serverToolNames: readonly string[] = [],
): SpotlightSkill[] {
  const registeredTools = new Set([
    ...clientTools.map((tool) => tool.name),
    ...BUILTIN_SERVER_TOOLS,
    ...serverToolNames,
  ]);
  const result: SpotlightSkill[] = [];
  const seen = new Set<string>();
  let remainingChars = MAX_SKILL_TOTAL_CHARS;

  for (const raw of skills ?? []) {
    if (result.length >= MAX_SKILLS_PER_RUN || remainingChars <= 0) break;
    const name = compact(raw.name, 120);
    const description = compact(raw.description, 600);
    if (
      !name ||
      !description ||
      seen.has(name) ||
      raw.disableModelInvocation === true
    ) {
      continue;
    }
    seen.add(name);
    const bodyLimit = Math.min(MAX_SKILL_BODY_CHARS, remainingChars);
    const instruction = compact(raw.skillInstructionBody, bodyLimit);
    const appendixLimit = Math.min(
      4_000,
      Math.max(0, remainingChars - (instruction?.length ?? 0)),
    );
    const appendix = compact(raw.skillPackAppendix, appendixLimit);
    remainingChars -= (instruction?.length ?? 0) + (appendix?.length ?? 0);
    result.push({
      name,
      displayName: compact(raw.displayName, 120),
      description,
      whenToUse: compact(raw.whenToUse, 800),
      allowedTools: spotlightSkillToolNames(raw).filter((tool) =>
        registeredTools.has(tool),
      ),
      dependencies: raw.dependencies,
      policy: raw.policy,
      interface: raw.interface,
      capabilityExamples: raw.capabilityExamples
        ?.map((item) => item.trim())
        .filter(Boolean)
        .slice(0, 8),
      toolExamples: raw.toolExamples
        ?.map((item) => ({
          example: item.example.trim(),
          toolName: item.toolName.trim(),
        }))
        .filter(
          (item) =>
            item.example && item.toolName && registeredTools.has(item.toolName),
        )
        .slice(0, 32),
      responseStrategy: raw.responseStrategy,
      workflow: raw.workflow,
      skillInstructionBody: instruction,
      skillPackAppendix: appendix,
    });
  }
  return result;
}
